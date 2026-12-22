"""AgentInferEngine: 单次 LLM 推理、上下文压缩、视觉回填与用量统计。

单向依赖：`AgentTurnRunner -> AgentInferEngine -> AgentHistoryStore`。
不反向持有 `Agent` 或 `AgentTurnRunner`，`task_room_id` 与 `exec_env` 作为方法入参直传。
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable

from constants import (
    AgentActivityStatus,
    AgentActivityType,
    AgentHistoryStatus,
    ModelInput,
    OpenaiApiRole,
)
from dal.db import gtAgentHistoryManager
from model.coreModel.agentModel import AgentContextUsage, ExecEnvState
from model.coreModel.gtCoreChatModel import GtCoreAgentDialogContext
from model.dbModel.agentMessage import AgentMessage, MessageAttachment
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtAgentHistory import GtAgentHistory
from model.dbModel.historyUsage import CompactStage, HistoryUsage
from service import agentActivityService, llmService
from service.agentActivityService import AgentActivityMeta, build_activity_metadata, finish_activity
from service.agentService import compact
from service.agentService.agentHistoryStore import AgentHistoryStore, HistoryTokenSnapshot
from service.agentService.toolRegistry import AgentToolRegistry
from service.llmService.core import resolve_model
from util import configUtil, llmApiUtil, sessionUtil

logger = logging.getLogger(__name__)

# 流式 token 进度的写库节流：每 200ms 或每 10 个 chunk 更新一次活动记录。
# 推理与上下文压缩共用同一套节流参数。
_PROGRESS_THROTTLE_INTERVAL_SECONDS = 0.2
_PROGRESS_THROTTLE_CHUNK_COUNT = 10


_VISION_CAPTION_MAX_CHARS = 500  # 识别结果截断，避免污染主模型上下文
_VISION_SYSTEM_PROMPT = "你是一个图片识别助手，请根据图片内容回答。"
VISION_RECOGNIZE_PROMPT = "请描述这张图片的内容，包括文字、图表、界面元素等关键信息，供 agent 后续决策使用。"


def _truncate_caption(text: str) -> str:
    """截断识别结果到约 500 字摘要。"""
    text = (text or "").strip()
    if len(text) <= _VISION_CAPTION_MAX_CHARS:
        return text
    return text[:_VISION_CAPTION_MAX_CHARS].rstrip() + "...(已截断)"


async def recognize_image(att: MessageAttachment, *, session_id: str) -> str:
    """用视觉模型识别单张图片，返回纯文本描述。失败抛异常由调用方捕获降级。"""
    resolve_model("vision@system")

    recog_msg = AgentMessage(
        role=OpenaiApiRole.USER,
        content=VISION_RECOGNIZE_PROMPT,
        attachments=[att],
    )
    ctx = GtCoreAgentDialogContext(
        system_prompt=_VISION_SYSTEM_PROMPT,
        messages=[recog_msg],
        session_id=session_id,
    )
    result = await llmService.infer("vision@system", ctx)

    if not result.ok or result.response is None:
        raise RuntimeError(result.error_message or "vision recognize failed")

    text = (result.response.choices[0].message.text_content() or "").strip()

    if not text:
        raise RuntimeError("vision recognize returned empty text")

    return _truncate_caption(text)


@dataclass(eq=False)
class _ProgressTracker:
    """流式 token 进度回调（可调用对象）：节流广播 + 记住最新估算值。"""

    activity_id: int
    last_completion_tokens: int | None = None
    _last_progress_time: float = field(default_factory=lambda: time.monotonic())
    _chunk_count_since_update: int = 0

    async def __call__(self, progress: llmService.InferStreamProgress) -> None:
        if progress.estimated_completion_tokens is not None:
            self.last_completion_tokens = progress.estimated_completion_tokens
        self._chunk_count_since_update += 1
        now = time.monotonic()
        if (
            self._chunk_count_since_update >= _PROGRESS_THROTTLE_CHUNK_COUNT
            or (now - self._last_progress_time) >= _PROGRESS_THROTTLE_INTERVAL_SECONDS
        ):
            patch = AgentActivityMeta()
            patch.apply_progress(progress)
            await agentActivityService.update_activity_progress(self.activity_id, metadata_patch=patch, persist=False)
            self._last_progress_time = now
            self._chunk_count_since_update = 0


class AgentInferEngine:
    """单次 LLM 推理与上下文压缩引擎。"""

    def __init__(
        self,
        *,
        gt_agent: GtAgent,
        system_prompt: str,
        history: AgentHistoryStore,
        tool_registry: AgentToolRegistry,
        prompt_refresh_fn: Callable[[], Awaitable[str]] | None = None,
    ):
        self.gt_agent: GtAgent = gt_agent
        self.system_prompt: str = system_prompt
        self._history: AgentHistoryStore = history
        self.tool_registry: AgentToolRegistry = tool_registry
        self._prompt_refresh_fn: Callable[[], Awaitable[str]] | None = prompt_refresh_fn

        # 手动 compact 互斥事件：set 表示空闲，clear 表示压缩进行中。
        self._compact_idle_event: asyncio.Event = asyncio.Event()
        self._compact_idle_event.set()

    # ─── 手动 Compact 互斥 ─────────────────────────────────────

    @property
    def is_compacting(self) -> bool:
        return not self._compact_idle_event.is_set()

    async def wait_compact_idle(self) -> None:
        """等待手动 compact 结束（未在压缩时立即返回）。"""
        await self._compact_idle_event.wait()

    def try_acquire_manual_compact(self) -> bool:
        """同步检查并占用「手动 compact」临界区；已被占用返回 False。"""
        if not self._compact_idle_event.is_set():
            return False
        self._compact_idle_event.clear()
        return True

    def release_manual_compact(self) -> None:
        """释放临界区（幂等）。"""
        self._compact_idle_event.set()

    # ─── 内部状态与活动打点 ─────────────────────────────────────

    @property
    def _session_id(self) -> str:
        """当前 session 的 id；compact 成功后自动切换到新 session。"""
        first_message_id = self._history.current_session_first_message_id
        assert self.gt_agent.id is not None, "生成 session id 时 agent 尚未落库"
        assert first_message_id is not None, "生成 session id 时 history 为空或首条消息未落库"
        return sessionUtil.build_agent_session_id(self.gt_agent.id, first_message_id)

    async def _refresh_system_prompt(self) -> None:
        """从数据库重建 System Prompt（只在 compact 切新 session 后调用）。"""
        if self._prompt_refresh_fn is None:
            return
        try:
            refreshed = await self._prompt_refresh_fn()
        except Exception:
            logger.warning(
                "刷新 System Prompt 失败，本轮沿用旧快照: agent_id=%s", self.gt_agent.id, exc_info=True,
            )
            return
        if refreshed:
            self.system_prompt = refreshed
            logger.info(
                "[memory-refresh] System Prompt 已按最新星标快照重建: agent_id=%s, chars=%d",
                self.gt_agent.id, len(refreshed),
            )

    def _make_progress_callback(self, activity_id: int) -> _ProgressTracker:
        return _ProgressTracker(activity_id=activity_id)

    async def _finish_activity(
        self,
        activity_id: int | None,
        *,
        status: AgentActivityStatus,
        exec_env: ExecEnvState | None = None,
        detail: str | None = None,
        error_message: str | None = None,
        metadata_patch: AgentActivityMeta | None = None,
    ) -> None:
        await finish_activity(
            activity_id,
            status=status,
            exec_env=exec_env,
            detail=detail,
            error_message=error_message,
            metadata_patch=metadata_patch,
            activity_service=agentActivityService,
        )

    def _token_snapshot(self) -> HistoryTokenSnapshot:
        """当前 history 的 token 口径（估算 + 真值锚点 + 缓存）。"""
        return self._history.token_snapshot(
            self.gt_agent.model,
            self.system_prompt,
            tools=self.tool_registry.export_openai_tools(),
        )

    @staticmethod
    def _build_usage(
        *,
        estimated_prompt_tokens: int | None = None,
        prompt_tokens: int | None = None,
        completion_tokens: int | None = None,
        total_tokens: int | None = None,
        compact_stage: CompactStage = "none",
        overflow_retry: bool = False,
        model: str = "",
    ) -> HistoryUsage:
        return HistoryUsage(
            estimated_prompt_tokens=estimated_prompt_tokens,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
            compact_stage=compact_stage,
            overflow_retry=overflow_retry,
            model=model or None,
        )

    # ─── 视觉回填 ─────────────────────────────────────────────

    async def _vision_fallback_recognize(
        self,
        history: AgentHistoryStore,
        *,
        supports_vision: bool,
    ) -> None:
        """视觉兜底：主模型不支持视觉时，为无 caption 的图片附件识别并写 caption（含持久化）。"""
        if supports_vision:
            return
        setting = configUtil.get_app_config().setting
        if not setting.auto_vision_fallback:
            return
        if not setting.default_models.vision:
            return
        mutated = False
        for history_id, msg in history.get_messages_since_compact():
            for att in (getattr(msg, "attachments", None) or []):
                if att.kind != "image":
                    continue
                if att.recognition and att.recognition.strip():
                    continue
                try:
                    att.recognition = await recognize_image(att, session_id=self._session_id)
                except Exception:
                    logger.exception("vision fallback recognize failed, 保持 recognition 为空（降级处理）")
                    continue
                mutated = True
                if history_id is not None:
                    await gtAgentHistoryManager.update_agent_history_by_id(history_id, message=msg)
                logger.info(
                    "vision fallback recognize ok: history_id=%s, mime_type=%s, recognition_len=%d",
                    history_id, att.mime_type, len(att.recognition or ""),
                )
        if mutated:
            history.invalidate_token_cache()

    # ─── 单次 LLM 推理 ─────────────────────────────────────────

    @staticmethod
    def _build_retry_terminal_meta(retry_state: dict[str, bool | int | str | None]) -> AgentActivityMeta | None:
        if retry_state["seen"] is not True:
            return None
        return AgentActivityMeta(
            request_state="",
            retry_delay_seconds=0,
            retry_attempt=int(retry_state["attempt"]) if retry_state["attempt"] is not None else 0,
            retry_max_attempts=int(retry_state["max_attempts"]) if retry_state["max_attempts"] is not None else 0,
            last_retry_error=str(retry_state["last_retry_error"]) if retry_state["last_retry_error"] is not None else "",
        )

    @staticmethod
    def _apply_retry_meta(target: AgentActivityMeta, retry_meta: AgentActivityMeta | None) -> None:
        if retry_meta is None:
            return
        target.request_state = retry_meta.request_state
        target.retry_attempt = retry_meta.retry_attempt
        target.retry_max_attempts = retry_meta.retry_max_attempts
        target.retry_delay_seconds = retry_meta.retry_delay_seconds
        target.last_retry_error = retry_meta.last_retry_error

    async def _run_single_infer_attempt(
        self,
        *,
        messages: list[llmApiUtil.OpenAIMessage],
        tools: list[llmApiUtil.OpenAITool],
        tool_choice: str | None,
        model_display: str,
        estimated_tokens: int,
        task_room_id: int | None,
        exec_env: ExecEnvState | None,
        overflow_retry: bool,
        attempt_state: dict[str, Any],
    ) -> tuple[llmService.InferResult, int, _ProgressTracker, dict[str, bool | int | str | None]]:
        """执行单次流式 LLM 请求（新建独立活动 + 全新闭包绑定，满足 T1/T2 护栏）。"""
        retry_state: dict[str, bool | int | str | None] = {
            "seen": False,
            "attempt": None,
            "max_attempts": None,
            "last_retry_error": None,
        }
        metadata = build_activity_metadata(
            task_room_id=task_room_id,
            exec_env=exec_env,
            model=model_display,
            estimated_prompt_tokens=estimated_tokens,
            **({"overflow_retry": True} if overflow_retry else {}),
        )
        activity = await agentActivityService.add_activity(
            gt_agent=self.gt_agent,
            activity_type=AgentActivityType.LLM_INFER,
            detail="overflow 重试" if overflow_retry else "",
            metadata=metadata,
        )
        activity_id = activity.id
        attempt_state["activity_id"] = activity_id
        attempt_state["retry_state"] = retry_state

        on_progress = self._make_progress_callback(activity_id)

        async def _on_status_event(event: llmService.InferRequestStatusEvent) -> None:
            retry_state["seen"] = True
            retry_state["attempt"] = event.attempt
            retry_state["max_attempts"] = event.max_attempts
            retry_state["last_retry_error"] = event.error_message
            patch = AgentActivityMeta()
            patch.apply_request_status_event(event)
            await agentActivityService.update_activity_progress(activity_id, metadata_patch=patch)

        ctx = GtCoreAgentDialogContext(
            system_prompt=self.system_prompt,
            messages=messages,
            tools=tools,
            tool_choice=tool_choice,
            session_id=self._session_id,
        )
        infer_result: llmService.InferResult = await llmService.infer_stream(
            self.gt_agent.model, ctx, on_progress=on_progress, on_status_event=_on_status_event,
        )
        return infer_result, activity_id, on_progress, retry_state

    async def _finalize_item(
        self,
        *,
        output_item: GtAgentHistory,
        message: AgentMessage | None,
        status: AgentHistoryStatus,
        estimated_prompt_tokens: int | None,
        usage: llmApiUtil.OpenAIUsage | None,
        compact_stage: CompactStage,
        overflow_retry: bool,
        model_display: str,
        error_message: str | None = None,
    ) -> None:
        usage_data = self._build_usage(
            estimated_prompt_tokens=estimated_prompt_tokens,
            prompt_tokens=usage.prompt_tokens if usage else None,
            completion_tokens=usage.completion_tokens if usage else None,
            total_tokens=usage.total_tokens if usage else None,
            compact_stage=compact_stage,
            overflow_retry=overflow_retry,
            model=model_display,
        )
        await self._history.finalize_history_item(
            history_id=output_item.id,
            message=message,
            status=status,
            error_message=error_message,
            usage=usage_data,
        )

    async def infer_to_item(
        self,
        output_item: GtAgentHistory,
        tools: list[llmApiUtil.OpenAITool],
        tool_choice: str | None = None,
        *,
        task_room_id: int | None = None,
        exec_env: ExecEnvState | None = None,
    ) -> llmApiUtil.OpenAIMessage:
        """执行单次推理，结果写入 output_item。"""
        history = self._history
        assert history.is_infer_ready(), (
            f"[agent_id={self.gt_agent.id}] infer 前历史状态非法，"
            f"末尾角色: {history._last_role() or 'empty'}"
        )

        provider_config, merged_llm_config = resolve_model(self.gt_agent.model)
        trigger_tokens = compact.calc_compact_trigger_tokens(merged_llm_config)
        hard_limit_tokens = compact.calc_hard_limit_tokens(merged_llm_config)
        estimated_tokens = 0
        compact_stage: CompactStage = "none"
        overflow_retry = False
        usage: llmApiUtil.OpenAIUsage | None = None
        assistant_committed = False
        attempt_state: dict[str, Any] = {"activity_id": None, "retry_state": {"seen": False}}

        model_display = f"{merged_llm_config.name}@{provider_config.name}"
        supports_vision = ModelInput.IMAGE in (merged_llm_config.input or [])

        try:
            snapshot, pre_compact_triggered = await self._check_compact(
                check_stage="pre-check", task_room_id=task_room_id, exec_env=exec_env,
            )
            estimated_tokens = snapshot.current_tokens
            messages = history.build_infer_messages()
            if pre_compact_triggered:
                compact_stage = "pre"

            await self._vision_fallback_recognize(history, supports_vision=supports_vision)

            infer_result, activity_id, on_progress, retry_state = await self._run_single_infer_attempt(
                messages=messages,
                tools=tools,
                tool_choice=tool_choice,
                model_display=model_display,
                estimated_tokens=estimated_tokens,
                task_room_id=task_room_id,
                exec_env=exec_env,
                overflow_retry=False,
                attempt_state=attempt_state,
            )

            if infer_result.ok is False or infer_result.response is None:
                error = infer_result.error
                if (
                    error is not None
                    and compact.is_context_overflow_error(error)
                    and compact_stage != "pre"
                ):
                    logger.info(
                        f"overflow retry 触发: {self.gt_agent.name}(agent_id={self.gt_agent.id}), "
                        f"error={infer_result.error_message}"
                    )
                    overflow_retry = True

                    overflow_meta = AgentActivityMeta(error_kind="context_overflow")
                    self._apply_retry_meta(overflow_meta, self._build_retry_terminal_meta(retry_state))
                    await self._finish_activity(
                        activity_id,
                        status=AgentActivityStatus.FAILED,
                        exec_env=exec_env,
                        error_message=infer_result.error_message,
                        metadata_patch=overflow_meta,
                    )
                    attempt_state["activity_id"] = None

                    snapshot = await self._execute_compact(
                        pre_snapshot=snapshot, task_room_id=task_room_id, exec_env=exec_env,
                    )
                    estimated_tokens = snapshot.current_tokens
                    messages = history.build_infer_messages()
                    if estimated_tokens >= hard_limit_tokens:
                        raise RuntimeError(f"overflow compact 后仍超限: agent_id={self.gt_agent.id}") from error

                    infer_result, activity_id, on_progress, retry_state = await self._run_single_infer_attempt(
                        messages=messages,
                        tools=tools,
                        tool_choice=tool_choice,
                        model_display=model_display,
                        estimated_tokens=estimated_tokens,
                        task_room_id=task_room_id,
                        exec_env=exec_env,
                        overflow_retry=True,
                        attempt_state=attempt_state,
                    )

            if infer_result.ok is False or infer_result.response is None:
                error_message = infer_result.error_message or "unknown inference error"
                raise RuntimeError(error_message) from infer_result.error

            usage = infer_result.usage
            choice = infer_result.response.choices[0]
            if choice.finish_reason == "length":
                raise RuntimeError(
                    f"LLM 输出被截断（finish_reason=length），max_tokens 不足以完成本次推理: "
                    f"agent_id={self.gt_agent.id}, completion_tokens={usage.completion_tokens if usage else '?'}"
                )
            assistant_message = choice.message
            await self._finalize_item(
                output_item=output_item,
                message=AgentMessage.from_openai(assistant_message),
                status=AgentHistoryStatus.SUCCESS,
                estimated_prompt_tokens=estimated_tokens,
                usage=usage,
                compact_stage=compact_stage,
                overflow_retry=overflow_retry,
                model_display=model_display,
            )
            assistant_committed = True

            final_meta = AgentActivityMeta()
            final_meta.apply_usage(usage)
            if usage is None and on_progress.last_completion_tokens is not None:
                final_meta.estimated_completion_tokens = on_progress.last_completion_tokens
            self._apply_retry_meta(final_meta, self._build_retry_terminal_meta(retry_state))
            await self._finish_activity(
                activity_id,
                status=AgentActivityStatus.SUCCEEDED,
                exec_env=exec_env,
                metadata_patch=final_meta,
            )

            self.publish_context_usage()

            if assistant_message.reasoning_content and assistant_message.reasoning_content.strip():
                await agentActivityService.add_activity(
                    gt_agent=self.gt_agent,
                    activity_type=AgentActivityType.REASONING,
                    status=AgentActivityStatus.SUCCEEDED,
                    detail=assistant_message.reasoning_content,
                    metadata=build_activity_metadata(
                        task_room_id=task_room_id, exec_env=exec_env,
                    ),
                )
            assistant_text = assistant_message.text_content()
            if assistant_text and assistant_text.strip():
                await agentActivityService.add_activity(
                    gt_agent=self.gt_agent,
                    activity_type=AgentActivityType.CHAT_REPLY,
                    status=AgentActivityStatus.SUCCEEDED,
                    detail=assistant_text,
                    metadata=build_activity_metadata(
                        task_room_id=task_room_id, exec_env=exec_env,
                    ),
                )

            _, post_check_triggered = await self._check_compact(
                check_stage="post-check", task_room_id=task_room_id, exec_env=exec_env,
            )
            if post_check_triggered and compact_stage == "none":
                compact_stage = "post"
                await self._finalize_item(
                    output_item=output_item,
                    message=None,
                    status=AgentHistoryStatus.SUCCESS,
                    estimated_prompt_tokens=estimated_tokens,
                    usage=usage,
                    compact_stage=compact_stage,
                    overflow_retry=overflow_retry,
                    model_display=model_display,
                )
            return assistant_message
        except Exception as e:
            if assistant_committed:
                if compact_stage == "none" and usage and usage.prompt_tokens is not None and usage.prompt_tokens >= trigger_tokens:
                    compact_stage = "post"
                    await self._finalize_item(
                        output_item=output_item,
                        message=None,
                        status=AgentHistoryStatus.SUCCESS,
                        estimated_prompt_tokens=estimated_tokens,
                        usage=usage,
                        compact_stage=compact_stage,
                        overflow_retry=overflow_retry,
                        model_display=model_display,
                    )
                raise

            await self._finalize_item(
                output_item=output_item,
                message=None,
                status=AgentHistoryStatus.FAILED,
                estimated_prompt_tokens=estimated_tokens or None,
                usage=usage,
                compact_stage=compact_stage,
                overflow_retry=overflow_retry,
                model_display=model_display,
                error_message=str(e),
            )
            active_activity_id = attempt_state["activity_id"]
            if active_activity_id is not None:
                await self._finish_activity(
                    active_activity_id,
                    status=AgentActivityStatus.FAILED,
                    exec_env=exec_env,
                    error_message=str(e),
                    metadata_patch=self._build_retry_terminal_meta(attempt_state["retry_state"]),
                )
            raise

    # ─── 上下文压缩 ───────────────────────────────────────────

    async def _check_compact(
        self,
        *,
        check_stage: str,
        task_room_id: int | None = None,
        exec_env: ExecEnvState | None = None,
    ) -> tuple[HistoryTokenSnapshot, bool]:
        """在指定检查阶段检测当前上下文长度，必要时执行 compact。"""
        _, merged_llm_config = resolve_model(self.gt_agent.model)
        trigger_tokens = compact.calc_compact_trigger_tokens(merged_llm_config)
        hard_limit_tokens = compact.calc_hard_limit_tokens(merged_llm_config)
        snapshot = self._token_snapshot()
        if snapshot.current_tokens < trigger_tokens:
            return snapshot, False

        logger.info(
            f"{check_stage} compact 触发: {self.gt_agent.name}(agent_id={self.gt_agent.id}), "
            f"current_tokens={snapshot.current_tokens}, trigger={trigger_tokens}"
        )
        post_snapshot = await self._execute_compact(
            pre_snapshot=snapshot, task_room_id=task_room_id, exec_env=exec_env,
        )

        messages = self._history.build_infer_messages()
        msg_summary = ", ".join(f"{m.role}:{len(m.content or '') if not m.tool_calls else 'TC'}" for m in messages)
        logger.info(
            "[compact-recheck] agent_id=%d, message_count=%d, messages=[%s]",
            self.gt_agent.id, len(messages), msg_summary,
        )
        if post_snapshot.current_tokens >= hard_limit_tokens:
            raise RuntimeError(
                f"{check_stage} compact 后仍超限: agent_id={self.gt_agent.id}, "
                f"current_tokens={post_snapshot.current_tokens}, hard_limit={hard_limit_tokens}"
            )

        self.publish_context_usage(post_snapshot)
        return post_snapshot, True

    async def _execute_compact(
        self,
        *,
        pre_snapshot: HistoryTokenSnapshot | None = None,
        task_room_id: int | None = None,
        exec_env: ExecEnvState | None = None,
    ) -> HistoryTokenSnapshot:
        """执行一次 compact：生成摘要 → 插入 COMPACT_SUMMARY → 内存裁剪。"""
        _, merged_llm_config = resolve_model(self.gt_agent.model)

        if pre_snapshot is None:
            pre_snapshot = self._token_snapshot()
        pre_compact_tokens = pre_snapshot.current_tokens

        compact_activity = await agentActivityService.add_activity(
            gt_agent=self.gt_agent,
            activity_type=AgentActivityType.COMPACT,
            metadata=build_activity_metadata(
                task_room_id=task_room_id,
                exec_env=exec_env,
                context_tokens_before=pre_compact_tokens,
            ),
        )

        compact_plan = self._history.build_compact_plan()
        if compact_plan is None:
            logger.warning("compact 跳过：无可压缩消息, agent_id=%d", self.gt_agent.id)
            await self._finish_activity(
                compact_activity.id,
                status=AgentActivityStatus.FAILED,
                exec_env=exec_env,
                error_message="无可压缩消息",
            )
            raise compact.NoCompactableHistoryError("compact 跳过：无可压缩消息")

        compact_max_tokens = max(1, int(merged_llm_config.context_config.context_window_tokens * 0.1))
        try:
            summary_text = await compact.compact_messages(
                messages=compact_plan.source_messages,
                system_prompt=self.system_prompt,
                model=self.gt_agent.model,
                tools=self.tool_registry.export_openai_tools(),
                max_tokens=compact_max_tokens,
                session_id=self._session_id,
                on_progress=self._make_progress_callback(compact_activity.id),
            )
        except Exception as e:
            error_detail = str(e)
            logger.warning("compact 失败: %s, agent_id=%d", error_detail, self.gt_agent.id)
            await self._finish_activity(
                compact_activity.id,
                status=AgentActivityStatus.FAILED,
                exec_env=exec_env,
                error_message=error_detail,
            )
            raise

        await self._history.insert_compact_summary(
            AgentMessage(role=OpenaiApiRole.USER, content=summary_text),
            seq=compact_plan.insert_seq,
        )

        await self._refresh_system_prompt()

        post_snapshot = self._token_snapshot()
        post_compact_tokens = post_snapshot.current_tokens

        await self._finish_activity(
            compact_activity.id,
            status=AgentActivityStatus.SUCCEEDED,
            exec_env=exec_env,
            metadata_patch=AgentActivityMeta(context_tokens_after=post_compact_tokens),
        )
        return post_snapshot

    # ─── 上下文用量 ────────────────────────────────────────────

    def snapshot_context_usage(self) -> AgentContextUsage | None:
        """按内存态未压缩历史算一份占用快照；算不出来时 `None`。"""
        return compact.calc_context_usage(
            model_name=self.gt_agent.model,
            used_tokens=self._token_snapshot().current_tokens,
        )

    def publish_context_usage(self, snapshot: HistoryTokenSnapshot | None = None) -> None:
        """算一次并广播；`snapshot` 给定时跳过重算直接用它。"""
        try:
            snapshot = snapshot or self._token_snapshot()
            usage = compact.calc_context_usage(
                model_name=self.gt_agent.model,
                used_tokens=snapshot.current_tokens,
            )
            compact.publish_context_usage(
                team_id=self.gt_agent.team_id,
                agent_id=self.gt_agent.id,
                usage=usage,
            )
        except Exception as e:
            logger.warning("[context-usage] 广播失败（不影响主流程）: agent_id=%s, error=%s", self.gt_agent.id, e)

    async def execute_manual_compact(
        self,
        *,
        task_room_id: int | None = None,
        exec_env: ExecEnvState | None = None,
    ) -> AgentContextUsage | None:
        """手动压缩入口：执行 compact 并返回压缩后的新用量；临界区由 `Agent.compact_context()` 占。"""
        if not self.is_compacting:
            raise RuntimeError(
                f"execute_manual_compact 必须在 _compact_idle_event 临界区内调用: agent_id={self.gt_agent.id}。"
                "绕过临界区会与 turn / 另一次 compact 争抢同一份 _history"
                "（reload_from_db 整体覆盖 _items）。"
            )
        await self._history.reload_from_db()
        post_snapshot = await self._execute_compact(task_room_id=task_room_id, exec_env=exec_env)

        usage = compact.calc_context_usage(
            model_name=self.gt_agent.model,
            used_tokens=post_snapshot.current_tokens,
        )
        compact.publish_context_usage(
            team_id=self.gt_agent.team_id,
            agent_id=self.gt_agent.id,
            usage=usage,
        )
        return usage
