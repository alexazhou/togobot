"""AgentTurnRunner: Turn 内部逻辑 — 消息同步、host loop、推理、工具调用编排。

同时实现 AgentDriverHost 协议，作为 Driver 的宿主。
"""
from __future__ import annotations

import json
import logging
from typing import Any, Awaitable, Callable, List

from constants import (
    AgentActivityStatus, AgentActivityType,
    AgentHistoryStatus, AgentHistoryTag,
    DriverType, OpenaiApiRole, RoomType,
    ScheduleJobStatus, ScheduleJobType, TurnStepResult,
)
from dal.db import gtAgentTaskManager, gtScheduleJobManager
from dal.db.gtScheduleJobManager import job_agent_task_id, job_room_id
from model.coreModel.agentModel import AgentContextUsage
from model.coreModel.jobModel import ClaimedJob, ClaimedJobKind
from model.dbModel.gtRoomMessage import GtRoomMessage
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtAgentHistory import GtAgentHistory
from model.dbModel.gtScheduleJob import GtScheduleJob
from model.dbModel.agentMessage import AgentMessage
from service import agentActivityService, roomService, scheduleJobService, taskService
from service.agentActivityService import AgentActivityMeta, build_activity_metadata
from service.agentService.agentHistoryStore import AgentHistoryStore, HistoryTokenSnapshot
from service.agentService.agentInferEngine import AgentInferEngine
from service.agentService import promptBuilder
from service.agentService.driver import AgentDriverConfig, AgentTurnSetup
from service.agentService.driver.factory import build_agent_driver
from service.agentService.toolRegistry import AgentToolRegistry, RegisteredTool, ToolExecutionResult
from service.roomService import ChatRoom, ToolCallContext
from util import configUtil, llmApiUtil

logger = logging.getLogger(__name__)


def _detect_json_tool_call_in_content(content: str | None) -> bool:
    """检测 LLM 是否将工具调用以 JSON 对象形式写入了 content 字段（而非 tool_calls）。"""
    if not content or not isinstance(content, str):
        return False
    stripped = content.strip()
    if not (stripped.startswith("{") and stripped.endswith("}")):
        return False
    try:
        data = json.loads(stripped)
        return isinstance(data, dict)
    except (json.JSONDecodeError, ValueError):
        return False


class AgentTurnRunner:
    """负责 Turn 内部逻辑：消息同步、host loop 执行、推理、工具调用编排。

    同时实现 AgentDriverHost 协议，是 Driver 的宿主（host）。
    自行构建 driver / tool_registry / history，不持有 Agent 引用。
    """

    def __init__(
        self,
        *,
        gt_agent: GtAgent,
        system_prompt: str,
        agent_workdir: str = "",
        driver_config: AgentDriverConfig | None = None,
        prompt_refresh_fn: Callable[[], Awaitable[str]] | None = None,
    ):
        self.gt_agent: GtAgent = gt_agent
        self.agent_workdir: str = agent_workdir
        history = AgentHistoryStore(gt_agent.id or 0)
        self.tool_registry: AgentToolRegistry = AgentToolRegistry()
        self._infer_engine: AgentInferEngine = AgentInferEngine(
            gt_agent=gt_agent,
            system_prompt=system_prompt,
            history=history,
            tool_registry=self.tool_registry,
            prompt_refresh_fn=prompt_refresh_fn,
        )
        self.driver = build_agent_driver(self, driver_config or AgentDriverConfig(driver_type=DriverType.TSP))
        # 活动记录 metadata 的 `task_room_id`：当前 RUNNING job 的房间（无则 None）。
        self._current_task_room_id: int | None = None
        # 当前回合正在处理的 job id：由 `process_job(job)` 注入，供工具上下文
        # （`ToolCallContext.current_job_id`）使用——框架本来就知道当前是哪条 job，
        # 不让工具再按 `agent_id` 查 DB 猜。
        self._current_job_id: int | None = None

    @property
    def _history(self) -> AgentHistoryStore:
        return self._infer_engine._history

    @_history.setter
    def _history(self, value: AgentHistoryStore) -> None:
        self._infer_engine._history = value

    @property
    def system_prompt(self) -> str:
        return self._infer_engine.system_prompt

    @system_prompt.setter
    def system_prompt(self, value: str) -> None:
        self._infer_engine.system_prompt = value

    @property
    def is_compacting(self) -> bool:
        return self._infer_engine.is_compacting

    def has_active_turn(self) -> bool:
        return self._history.has_active_turn()

    async def wait_compact_idle(self) -> None:
        await self._infer_engine.wait_compact_idle()

    def snapshot_context_usage(self) -> AgentContextUsage | None:
        return self._infer_engine.snapshot_context_usage()

    async def compact_context(self) -> AgentContextUsage | None:
        return await self._infer_engine.compact_context(
            task_room_id=self._current_task_room_id,
            exec_env=self.driver.get_exec_env(),
        )

    async def _refresh_current_task_room_id(self) -> None:
        """刷新 `_current_task_room_id`：取当前 RUNNING job 的房间（无则 None）。"""
        self._current_task_room_id = await gtScheduleJobManager.get_running_room_id(self.gt_agent.id)

    def _base_metadata(self, **extra) -> AgentActivityMeta:
        return build_activity_metadata(
            task_room_id=self._current_task_room_id,
            exec_env=self.driver.get_exec_env(),
            **extra,
        )

    def _extract_tool_command(self, tool_call: llmApiUtil.OpenAIToolCall) -> str | None:
        if tool_call.function_name != "execute_bash":
            return None
        try:
            parsed_args = json.loads(tool_call.function_args)
        except Exception:
            return None
        command = parsed_args.get("command")
        if not isinstance(command, str):
            return None
        command = command.strip()
        return command if len(command) > 0 else None

    def _extract_tool_arguments(self, tool_call: llmApiUtil.OpenAIToolCall):
        raw_args = tool_call.function_args.strip()
        if not raw_args:
            return None
        try:
            return json.loads(raw_args)
        except Exception:
            return raw_args

    async def _finish_activity(
        self,
        activity_id: int | None,
        *,
        status: AgentActivityStatus,
        detail: str | None = None,
        error_message: str | None = None,
        metadata_patch: AgentActivityMeta | None = None,
    ) -> None:
        await agentActivityService.finish_activity(
            activity_id,
            status=status,
            exec_env=self.driver.get_exec_env(),
            detail=detail,
            error_message=error_message,
            metadata_patch=metadata_patch,
        )

    # ─── Turn 运行方法 ──────────────────────────────────────

    async def abort_execution(self, *, is_user_cancel: bool) -> None:
        """中断并收尾当前 Turn（不碰 schedule_jobs 表，也不碰 ChatRoom 状态）。

        - `is_user_cancel=True`：停止 driver、将未完成历史项标为 CANCELLED、失败进行中活动；
        - `is_user_cancel=False`（停团队/关闭）：不触碰 `driver.cancel_turn()`，仅复位 `_current_task_room_id`。
        """
        if is_user_cancel:
            await self.driver.cancel_turn()
            await self._history.finalize_cancel_turn()
            await agentActivityService.fail_started_activities(
                self.gt_agent.id, error_message="cancelled by user",
            )
        self._current_task_room_id = None
        self._current_job_id = None

    async def process_job(self, job: GtScheduleJob) -> None:
        """执行单次已认领的 Job 回合（新单与失败续跑统一传入对应的 RUNNING GtScheduleJob）。

        - 续跑（`has_active_turn()` 为 True）：不重复注入队列概览，直接基于现有 History 继续推理；
        - 新单（`has_active_turn()` 为 False）：先将剩余 PENDING 迁 NOTIFIED，再装载房间未读/任务详情、
          渲染 `job_queue.j2` 写入 History（带 `ROOM_TURN_BEGIN`），随后运行推理与工具循环。
        """
        await self.wait_compact_idle()
        try:
            # 本回合正在处理的 job：工具上下文据此拿到 `current_job_id`（回合结束即清）。
            self._current_job_id = job.id
            if self._history.has_active_turn():
                self._current_task_room_id = job_room_id(job)
                turn_prompt = ""
            else:
                turn_prompt = await self._inject_claimed_job(job)
                if not turn_prompt:
                    logger.info(f"Job 载荷不可用，跳过本轮: {self.gt_agent.name}(agent_id={self.gt_agent.id}, job_id={job.id})")
                    return

            if self.driver.host_managed_turn_loop:
                assert self.driver.started is True, f"driver 尚未启动: agent_id={self.gt_agent.id}"
                # 本轮消息已注入 history、尚未开始推理：此刻广播一次，
                # 让面板在「推理前的等待时间」里就能看到上下文涨了。
                self._infer_engine.publish_context_usage()
                await self._run_turn_loop()
            else:
                await self.driver.run_queue_turn(turn_prompt)
        finally:
            self._current_task_room_id = None
            self._current_job_id = None

    async def _load_claimed_job(self, job: GtScheduleJob) -> ClaimedJob | None:
        """按已认领的 Job 装载业务载荷（房间未读消息或协作任务详情）。"""
        if job.job_type == ScheduleJobType.TODO_TASK:
            task_id = job_agent_task_id(job)
            task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
            if task is None:
                return None
            return await self._load_claimed_task_job(job, task)

        room_id = job_room_id(job)
        room = roomService.get_room(room_id) if room_id is not None else None
        if room is None:
            return None
        return await self._load_claimed_room_job(job, room)

    async def _load_claimed_room_job(self, job: GtScheduleJob, room: ChatRoom) -> ClaimedJob:
        agent_id = self.gt_agent.id
        new_msgs = await room.get_unread_messages(agent_id)
        room.mark_turn_baseline(agent_id)
        if new_msgs:
            room.publish_read_status()
        others = [m for m in new_msgs if m.sender_id != agent_id]
        logger.info(
            "自动推送收取房间消息: agent_id=%s, job_id=%s, room=%s, raw=%s, others=%s",
            agent_id, job.id, room.name, len(new_msgs), len(others),
        )
        if not others:
            return ClaimedJob(
                job_id=job.id,
                job_type=job.job_type.name,
                kind=ClaimedJobKind.ROOM_EMPTY,
                room_id=room.room_id,
                room_name=room.name,
                agent_id=agent_id,
            )
        return ClaimedJob(
            job_id=job.id,
            job_type=job.job_type.name,
            kind=ClaimedJobKind.ROOM_MESSAGES,
            room_id=room.room_id,
            room_name=room.name,
            messages=list(new_msgs),
            agent_id=agent_id,
        )

    async def _load_claimed_task_job(self, job: GtScheduleJob, task) -> ClaimedJob:
        agent_id = self.gt_agent.id
        if taskService.needs_task_attention(task, agent_id):
            try:
                await taskService.claim_task(agent_id, task.id)
            except Exception as exc:  # noqa: BLE001 —— 认领置位失败不阻断本回合
                logger.warning(
                    "协作任务认领置位失败（不影响本次推送）: agent_id=%s, agent_task_id=%s, error=%s",
                    agent_id, task.id, exc,
                )
        else:
            # 终态创建人通知：任务已进终态，不得再写 CLAIM 事件或改动节点状态
            logger.info(
                "终态创建人通知：跳过任务认领置位: agent_id=%s, agent_task_id=%s, status=%s",
                agent_id, task.id, task.status.value,
            )
        refreshed = await gtAgentTaskManager.get_task(task.id) or task
        return ClaimedJob(
            job_id=job.id,
            job_type=job.job_type.name,
            kind=ClaimedJobKind.TASK_DETAIL,
            agent_task_id=refreshed.id,
            task_title=refreshed.title,
            task_description=refreshed.description,
            task_status_value=refreshed.status.value,
            stage_context=await taskService.build_task_stage_context(refreshed),
            can_cancel=await taskService.can_cancel(refreshed, agent_id),
            latest_event=await taskService.get_latest_non_claim_task_event(
                refreshed.id, team_id=refreshed.team_id
            ),
            # 任务自身附件（`agent_tasks.resource_ids`）：唤醒通知里让 Agent 直接看到材料清单
            task_attachments=await taskService.resolve_attachments(
                refreshed.team_id, getattr(refreshed, "resource_ids", None)
            ),
        )

    async def _inject_claimed_job(self, job: GtScheduleJob) -> str:
        """新行动开始（方式 A：1 job = 1 turn）：先将剩余 PENDING 迁 NOTIFIED，再装载当前 job 业务载荷
        并推送正文与其余待处理 job 的紧凑单行预览。
        """
        remaining_jobs = await scheduleJobService.mark_remaining_notified(
            self.gt_agent.id, exclude_job_id=job.id,
        )
        claimed = await self._load_claimed_job(job)
        if claimed is None:
            return ""

        await self._record_claimed_job_activity(claimed)
        claimed_payload = promptBuilder.build_claimed_job_payload(claimed)
        remaining_rows = [await promptBuilder.build_job_row(item) for item in remaining_jobs]
        prompt = promptBuilder.build_job_queue_prompt(remaining_rows, claimed_job=claimed_payload)
        await self._history.append_history_message(GtAgentHistory.build(
            AgentMessage(role=OpenaiApiRole.USER, content=prompt),
            tags=[AgentHistoryTag.ROOM_TURN_BEGIN],
        ))
        self._current_task_room_id = job_room_id(job)
        return prompt

    @staticmethod
    def _serialize_received_messages(messages: list[GtRoomMessage]) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for m in messages:
            entry: dict[str, Any] = {"sender": m.sender_display_name, "content": m.content}
            attachments = getattr(m, "attachments", None)
            if isinstance(attachments, list) and attachments:
                entry["attachments"] = [dict(a) if isinstance(a, dict) else a for a in attachments]
            items.append(entry)
        return items

    async def _record_claimed_job_activity(self, claimed: ClaimedJob) -> None:
        """记录 Agent 收取消息 / 协作任务的观测活动（失败只记日志，不阻断回合）。"""
        try:
            if claimed.kind == ClaimedJobKind.ROOM_MESSAGES:
                others = [m for m in claimed.messages if m.sender_id != self.gt_agent.id]
                await agentActivityService.add_activity(
                    gt_agent=self.gt_agent,
                    activity_type=AgentActivityType.MESSAGE_RECEIVED,
                    status=AgentActivityStatus.SUCCEEDED,
                    metadata=AgentActivityMeta(
                        task_room_id=claimed.room_id,
                        messages=self._serialize_received_messages(others),
                    ),
                )
            elif claimed.kind == ClaimedJobKind.TASK_DETAIL:
                await agentActivityService.add_activity(
                    gt_agent=self.gt_agent,
                    activity_type=AgentActivityType.TASK_RECEIVED,
                    status=AgentActivityStatus.SUCCEEDED,
                    detail=claimed.task_title,
                )
        except Exception:  # noqa: BLE001 —— 活动记录只是观测数据，不得阻断认领
            logger.warning(
                "写入收取任务活动记录失败（不影响回合）: agent_id=%s, job_id=%s, kind=%s",
                self.gt_agent.id, claimed.job_id, claimed.kind, exc_info=True,
            )

    async def _notify_pending_jobs(self) -> None:
        """安全边界：拉取运行中新增的 `PENDING` job 并以 `job_notification.j2` 告知 Agent。"""
        pending_jobs = await scheduleJobService.consume_pending_notifications(self.gt_agent.id)
        if not pending_jobs:
            return
        rows = [await promptBuilder.build_job_row(job) for job in pending_jobs]
        prompt = promptBuilder.build_job_notification_prompt(rows)
        await self._history.append_history_message(GtAgentHistory.build(
            AgentMessage(role=OpenaiApiRole.USER, content=prompt),
        ))

    async def _inject_immediate_messages(self, room: ChatRoom) -> int:
        """安全边界插话：把该房间当前所有未读消息 **按 seq 顺序一次性**交给 Agent。

        不是「只取 immediate 那几条」——触发源是 immediate，但收取范围是全部未读。
        否则会出现「先发的普通消息 M1 被跳过、后发的 immediate M2 先被读到」，
        正是本次要消灭的乱序。

        构造「更新」prompt（`turn_update.j2`），**不带** `ROOM_TURN_BEGIN` 标签，
        避免把一次中途插话伪装成又一个 turn 开始。
        返回 1 表示「追加了条目」，0 表示「没有他人消息」（游标照常推进）。
        """
        new_msgs: List[GtRoomMessage] = await room.get_unread_messages(self.gt_agent.id)

        # 游标已推进，先把最新读游标广播出去：前端据此把消息从浮动待读区移入主流。
        # 放在「有无他人消息」判断之前，因为即便全是自己的消息，游标也确实前进了。
        if new_msgs:
            room.publish_read_status()

        own_count = sum(1 for msg in new_msgs if msg.sender_id == self.gt_agent.id)
        logger.info(f"同步房间消息: agent={self.gt_agent.name}(agent_id={self.gt_agent.id}), room={room.name}, raw={len(new_msgs)}, own={own_count}, others={len(new_msgs) - own_count}")

        others = [m for m in new_msgs if m.sender_id != self.gt_agent.id]
        if not others:
            return 0

        prompt = promptBuilder.build_turn_update_prompt(room.name, new_msgs, self.gt_agent.id)
        await self._history.append_history_message(
            GtAgentHistory.build(AgentMessage(role=OpenaiApiRole.USER, content=prompt))
        )

        meta = self._base_metadata(messages=self._serialize_received_messages(others))
        await agentActivityService.add_activity(
            gt_agent=self.gt_agent,
            activity_type=AgentActivityType.MESSAGE_RECEIVED,
            status=AgentActivityStatus.SUCCEEDED,
            metadata=meta,
        )
        return 1

    async def _run_turn_loop(self) -> None:
        """基于 history 状态推进的统一循环（一次行动清空整个队列）。"""
        tools = self.tool_registry.export_openai_tools()
        turn_setup: AgentTurnSetup = self.driver.turn_setup
        failed_action_count = 0
        next_tool_choice: str | None = None

        while True:
            # 安全边界：只在「当前批次已完成」时插入新消息（不打断执行中的工具调用）。
            # 1) 运行中新增的 PENDING job → `job_notification.j2` 并迁 NOTIFIED；
            # 2) 单聊房间（含 Operator 控制房，在 get_private_rooms_for_agent 里排首位）的
            #    立即注入消息：触发条件只看 immediate（'什么时候读'），但
            #    _inject_immediate_messages 收取的是该房间的全部未读（'读哪些'）。
            if self._history.is_safe_for_immediate_insert():
                await self._notify_pending_jobs()
                for priv_room in roomService.get_private_rooms_for_agent(self.gt_agent.team_id, self.gt_agent.id):
                    if await priv_room.has_unread_immediate_messages_from_other(self.gt_agent.id):
                        await self._inject_immediate_messages(priv_room)

            result = await self._advance_step(tools, tool_choice=next_tool_choice)
            next_tool_choice = None

            if result == TurnStepResult.TURN_DONE:
                return

            if result == TurnStepResult.TOOL_EXECUTE_SUCCESS:
                failed_action_count = 0
                continue

            if result == TurnStepResult.LLM_OUTPUT_TOOL_CALLS:
                # 推理成功生成了 tool_calls，但尚未执行，不重置计数器
                continue

            if result == TurnStepResult.LLM_OUTPUT_NO_ACTION:
                failed_action_count += 1
                failure_kind = "no_action"
                if len(turn_setup.hint_prompt) > 0 and failed_action_count <= turn_setup.max_retries:
                    logger.warning(f"检测到失败行动，准备重试: agent_id={self.gt_agent.id}, kind={failure_kind}, retry={failed_action_count}/{turn_setup.max_retries}")
                    await self._history.append_history_message(GtAgentHistory.build(
                        AgentMessage(role=OpenaiApiRole.USER, content=turn_setup.hint_prompt),
                    ))
                    continue
                raise RuntimeError(
                    f"达到失败行动重试上限仍未完成行动: agent_id={self.gt_agent.id}, "
                    f"kind={failure_kind}, failed_actions={failed_action_count}, max_retries={turn_setup.max_retries}"
                )

            if result == TurnStepResult.LLM_OUTPUT_ERROR:
                failed_action_count += 1
                hint = turn_setup.hint_prompt_error_action or turn_setup.hint_prompt
                if len(hint) > 0 and failed_action_count <= turn_setup.max_retries:
                    logger.warning(f"检测到 JSON 写入 content 异常，准备重试: agent_id={self.gt_agent.id}, retry={failed_action_count}/{turn_setup.max_retries}")
                    await self._history.append_history_message(GtAgentHistory.build(
                        AgentMessage(role=OpenaiApiRole.USER, content=hint),
                    ))
                    next_tool_choice = "required"
                    continue
                raise RuntimeError(
                    f"达到 ERROR_ACTION 重试上限: agent_id={self.gt_agent.id}, "
                    f"failed_actions={failed_action_count}, max_retries={turn_setup.max_retries}"
                )

            if result == TurnStepResult.TOOL_EXECUTE_FAILED_FINISH:
                failed_action_count += 1
                if failed_action_count <= turn_setup.max_retries:
                    logger.warning(f"finish 类工具执行失败，准备重试: agent_id={self.gt_agent.id}, retry={failed_action_count}/{turn_setup.max_retries}")
                    # 不注入 hint：tool_result 已包含具体失败原因，LLM 可直接据此调整行为
                    next_tool_choice = "required"
                    continue
                raise RuntimeError(
                    f"达到 finish 失败重试上限: agent_id={self.gt_agent.id}, "
                    f"failed_actions={failed_action_count}, max_retries={turn_setup.max_retries}"
                )

    async def _advance_step(self, tools: list[llmApiUtil.OpenAITool], tool_choice: str | None = None) -> TurnStepResult:
        """根据当前 history 状态推进一个 step。

        返回:
            `TURN_DONE`：行动已结束（finish 类工具成功 / 队列已清空的 `confirm_job` 成功）
            `TOOL_EXECUTE_SUCCESS`：普通工具执行成功，turn 继续推进
            `TOOL_EXECUTE_FAILED_FINISH`：finish 类工具或 `confirm_job` 执行失败
            `LLM_OUTPUT_NO_ACTION`：模型输出纯文本，无工具调用
            `LLM_OUTPUT_ERROR`：模型输出格式异常（如将 tool call 写入 content 字段）
            `LLM_OUTPUT_TOOL_CALLS`：模型生成了 tool_calls，待执行
        """
        last_item = self._history.last()
        if last_item is None:
            raise RuntimeError(f"history 为空，无法推进: agent_id={self.gt_agent.id}")

        role, status = last_item.role, last_item.status

        if role == OpenaiApiRole.ASSISTANT:
            if status == AgentHistoryStatus.SUCCESS:
                first_tc = (last_item.tool_calls or [None])[0]
                if first_tc is None:
                    return TurnStepResult.LLM_OUTPUT_NO_ACTION
                output_item = await self._history.append_history_init_item(
                    role=OpenaiApiRole.TOOL,
                    tool_call_id=first_tc.id,
                )
                return await self._run_tool_to_item(first_tc, output_item)
            elif status in (AgentHistoryStatus.INIT, AgentHistoryStatus.FAILED):
                return await self._infer_and_classify(last_item, tools, tool_choice=tool_choice)
            else:
                raise RuntimeError(f"无法推进: agent_id={self.gt_agent.id}, role={role}, status={status}")

        elif role == OpenaiApiRole.TOOL:
            if status == AgentHistoryStatus.INIT:
                tool_call = self._history.find_tool_call_by_id(last_item.tool_call_id)
                if tool_call is None:
                    raise RuntimeError(f"工具调用不存在: agent_id={self.gt_agent.id}, tool_call_id={last_item.tool_call_id}")
                return await self._run_tool_to_item(tool_call, last_item)
            elif status in (
                AgentHistoryStatus.SUCCESS,
                AgentHistoryStatus.FAILED,
                AgentHistoryStatus.CANCELLED,
            ):
                # SUCCESS 继续下一个 pending tool call；FAILED/CANCELLED 不重试，同样跳过并检查下一个
                pending_tc = self._history.get_first_pending_tool_call()
                if pending_tc is not None:
                    await self._history.append_history_init_item(
                        role=OpenaiApiRole.TOOL,
                        tool_call_id=pending_tc.id,
                    )
                    return TurnStepResult.TOOL_EXECUTE_SUCCESS
                # 本批 tool_call 已全部收尾（pending 为 None）：若其中 finish_job 已成功
                # （例如崩溃/重启后续跑，或同批 finish_job 之后还有别的 tool 且最后一条不是
                # finish_job），本轮在 finish_job 成功时即已结束，不得再进入推理。
                if await self._tag_turn_finish_if_finish_job_succeeded():
                    return TurnStepResult.TURN_DONE
                output_item = await self._history.append_history_init_item(role=OpenaiApiRole.ASSISTANT)
                return await self._infer_and_classify(output_item, tools, tool_choice=tool_choice)
            else:
                raise RuntimeError(f"无法推进: agent_id={self.gt_agent.id}, role={role}, status={status}")

        elif role in (OpenaiApiRole.USER, OpenaiApiRole.SYSTEM):
            output_item = await self._history.append_history_init_item(role=OpenaiApiRole.ASSISTANT)
            return await self._infer_and_classify(output_item, tools, tool_choice=tool_choice)

        else:
            raise RuntimeError(f"无法推进: agent_id={self.gt_agent.id}, role={role}, status={status}")

    async def _infer_and_classify(
        self,
        output_item: GtAgentHistory,
        tools: list[llmApiUtil.OpenAITool],
        tool_choice: str | None = None,
    ) -> TurnStepResult:
        """执行推理并按结果分类返回。"""
        assistant_message = await self._infer_to_item(output_item, tools, tool_choice=tool_choice)
        if _detect_json_tool_call_in_content(assistant_message.text_content()):
            for tc in (assistant_message.tool_calls or []):
                await self._history.append_history_message(GtAgentHistory.build(
                    AgentMessage.tool_result(tc.id, '{"success": false, "message": "工具调用被跳过：模型输出格式异常"}'),
                    status=AgentHistoryStatus.FAILED,
                    error_message="工具调用被跳过：模型输出格式异常",
                ))
            return TurnStepResult.LLM_OUTPUT_ERROR
        elif assistant_message.tool_calls:
            return TurnStepResult.LLM_OUTPUT_TOOL_CALLS
        else:
            return TurnStepResult.LLM_OUTPUT_NO_ACTION

    async def _infer_to_item(
        self,
        output_item: GtAgentHistory,
        tools: list[llmApiUtil.OpenAITool],
        tool_choice: str | None = None,
    ) -> llmApiUtil.OpenAIMessage:
        """委托 `AgentInferEngine` 执行单次推理（传入当前 `task_room_id` 与 `exec_env`）。"""
        return await self._infer_engine.infer_to_item(
            output_item,
            tools,
            tool_choice=tool_choice,
            task_room_id=self._current_task_room_id,
            exec_env=self.driver.get_exec_env(),
        )

    def _find_succeeded_finish_job_item(self) -> GtAgentHistory | None:
        """在当前 active turn 内查找已成功执行的 `finish_job` 的 TOOL 记录。"""
        start_idx = self._history.get_current_turn_start_index()
        if start_idx is None:
            return None
        for item in reversed(self._history[start_idx:]):
            if item.role != OpenaiApiRole.TOOL or item.status != AgentHistoryStatus.SUCCESS:
                continue
            if not item.tool_call_id:
                continue
            tool_call = self._history.find_tool_call_by_id(item.tool_call_id)
            if tool_call is not None and tool_call.function_name == "finish_job":
                return item
        return None

    async def _tag_turn_finish_if_finish_job_succeeded(self) -> bool:
        """本轮 `finish_job` 已成功时给其 TOOL 记录补 `ROOM_TURN_FINISH`，返回是否已收尾。

        调用前提：本批 tool_call 已全部收尾（`get_first_pending_tool_call()` 为 None）。
        一回合内 `finish_job` 与其他工具同批调用时，`finish_job` 成功后剩余工具仍须执行
        （否则悬空 tool_call_id）；但最后一条工具跑完后本轮必须立即收尾——否则会再次进入
        推理，而此时 job 已 COMPLETED，模型只能反复调用失败的 `finish_job`（无 RUNNING job）
        → 触发重试上限 → Agent FAILED。
        """
        done_item = self._find_succeeded_finish_job_item()
        if done_item is None:
            return False
        await self._history.add_history_tag(done_item.id, AgentHistoryTag.ROOM_TURN_FINISH)
        return True

    async def _run_tool_to_item(self, tool_call: llmApiUtil.OpenAIToolCall, output_item: GtAgentHistory) -> TurnStepResult:
        """执行单个工具调用，结果写入 output_item。

        返回：
            `TURN_DONE`：行动结束（成功 `finish_job` 且整批 tool 执行完毕时，
                给该条 TOOL 记录补 `ROOM_TURN_FINISH`）。
            `TOOL_EXECUTE_FAILED_FINISH`：`finish_job` 执行失败，触发 failed_action_count
                计数（防止死循环）。
            `TOOL_EXECUTE_SUCCESS`：其余情况（普通工具，或 `finish_job` 成功但
                本批还有未执行的 tool_call），继续下一步。
        """
        tool_name = tool_call.function_name
        tool_metadata = self._base_metadata(
            tool_name=tool_name,
            tool_arguments=self._extract_tool_arguments(tool_call),
            tool_call_id=tool_call.id,
            command=self._extract_tool_command(tool_call),
        )
        tool_activity = await agentActivityService.add_activity(
            gt_agent=self.gt_agent, activity_type=AgentActivityType.TOOL_CALL,
            detail=tool_name, metadata=tool_metadata,
        )
        registered_tool: RegisteredTool | None = self.tool_registry.get_registered_tool(tool_name)
        if registered_tool is None:
            error_msg = f"工具 '{tool_name}' 未找到，请使用已有工具完成行动。"
            logger.warning("tool not registered: agent_id=%d, tool=%s", self.gt_agent.id, tool_name)

            final_message = AgentMessage.tool_result(
                output_item.tool_call_id,
                json.dumps({"success": False, "message": error_msg}, ensure_ascii=False),
            )

            await self._history.finalize_history_item(
                history_id=output_item.id, message=final_message, status=AgentHistoryStatus.FAILED, error_message=error_msg
            )
            await self._finish_activity(tool_activity.id, status=AgentActivityStatus.FAILED, error_message=error_msg)
            return TurnStepResult.TOOL_EXECUTE_FAILED_FINISH

        # 判定「本次调用是否会自中断」：静态标志（如 `reload_team`）与动态判定器
        # （如 `console` 只有路由到 reload 子命令才自中断）统一走 `triggers_self_interrupt`。
        # **必须在 handler 执行前判定**：handler 触发中断后本协程就被取消了，
        # 中断标记这时还没写库就等于丢失，重启后会被重放成第二次 reload。
        if registered_tool.triggers_self_interrupt(tool_call):
            if AgentHistoryTag.SELF_INTERRUPT in output_item.tags:
                # 重启后：output_item 已有 SELF_INTERRUPT tag，说明上次已触发过，直接自动成功。
                logger.info(
                    "[self-interrupt] 重启后自动完成自中断工具: agent_id=%d, tool=%s",
                    self.gt_agent.id, tool_name,
                )
                auto_result = {"success": True, "message": f"已完成重启，并恢复原历史任务运行"}
                final_message = AgentMessage.tool_result(
                    output_item.tool_call_id,
                    json.dumps(auto_result, ensure_ascii=False),
                )
                await self._history.finalize_history_item(
                    history_id=output_item.id,
                    message=final_message,
                    status=AgentHistoryStatus.SUCCESS,
                )
                await self._finish_activity(
                    tool_activity.id,
                    status=AgentActivityStatus.SUCCEEDED,
                    metadata_patch=AgentActivityMeta(tool_result=auto_result),
                )
                return TurnStepResult.TOOL_EXECUTE_SUCCESS
            else:
                # 第一次执行：写入 tag 后继续执行 handler。
                # handler 会触发 agent 中断（CancelledError），item 以 INIT+tag 留在 DB。
                await self._history.add_history_tag(output_item.id, AgentHistoryTag.SELF_INTERRUPT)

        context = ToolCallContext(
            agent_id=self.gt_agent.id,
            team_id=self.gt_agent.team_id,
            current_job_id=self._current_job_id,
        )
        exec_result:ToolExecutionResult = await self.tool_registry.execute_tool_call(tool_call, context)

        # finish_job 会改变「当前 RUNNING job」：刷新活动 metadata 用的 task_room_id 缓存。
        if tool_name == "finish_job":
            await self._refresh_current_task_room_id()

        # ── 工具结果写入历史（read_image 图片挂附件，拆分/排序由 llmService 发送时处理）──
        # AgentMessage.from_tool_result() 把结果转成一条 TOOL 消息；图片结果把图片挂到
        # attachments 上（content 剥离 base64）。turn runner 只负责写入，不做拆分。
        final_message = AgentMessage.from_tool_result(exec_result.tool_call_id, exec_result.result)
        await self._history.finalize_history_item(
            history_id=output_item.id,
            message=final_message,
            status=AgentHistoryStatus.SUCCESS if exec_result.success else AgentHistoryStatus.FAILED,
            error_message=exec_result.error_message,
        )
        if final_message.attachments:
            logger.info(
                "read_image 图片结果已记录: agent_id=%d, tool=%s, mime=%s, file=%s",
                self.gt_agent.id, tool_name, final_message.attachments[0].mime_type, exec_result.result.get("file_path"),
            )

        # 活动记录：TOOL_CALL SUCCEEDED / FAILED
        await self._finish_activity(
            tool_activity.id,
            status=AgentActivityStatus.SUCCEEDED if exec_result.success else AgentActivityStatus.FAILED,
            error_message=exec_result.error_message,
            metadata_patch=AgentActivityMeta(tool_result=exec_result.result),
        )

        if tool_name == "finish_job":
            if not exec_result.success:
                # finish_job 失败同样按 finish 类失败计入重试上限
                return TurnStepResult.TOOL_EXECUTE_FAILED_FINISH
            # 方式 A（1 job = 1 turn）：finish_job 成功且本批已无待执行 tool_call 即结束本轮，
            # 若队列还有未完成 job，JobConsumer 消费循环会自动开启下一轮并推送下一条。
            if self._history.get_first_pending_tool_call() is None:
                await self._history.add_history_tag(output_item.id, AgentHistoryTag.ROOM_TURN_FINISH)
                return TurnStepResult.TURN_DONE
        # 同批的 finish_job 之前已成功、当前是最后一条剩余 tool_call：跑完即收尾，不再进入推理。
        if (
            self._history.get_first_pending_tool_call() is None
            and await self._tag_turn_finish_if_finish_job_succeeded()
        ):
            return TurnStepResult.TURN_DONE
        return TurnStepResult.TOOL_EXECUTE_SUCCESS

    # ─── AgentDriverHost 协议方法 ──────────────────────────

    async def execute_pending_tools(self) -> None:
        """执行最后一条 assistant 消息中的所有 tool calls（AgentDriverHost 协议方法，由 driver 调用）。"""
        last_msg: llmApiUtil.OpenAIMessage | None = self._history.get_last_assistant_message()
        if last_msg is None or last_msg.tool_calls is None or len(last_msg.tool_calls) == 0:
            return

        for tool_call in last_msg.tool_calls:
            output_item = await self._history.append_history_init_item(
                role=OpenaiApiRole.TOOL,
                tool_call_id=tool_call.id,
            )
            await self._run_tool_to_item(tool_call, output_item)
