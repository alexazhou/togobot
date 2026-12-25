"""AI Team Agent — 装配根（Composition Root）、状态机与单 Job 执行器。"""
from __future__ import annotations

import asyncio
import logging
from typing import Awaitable, Callable, List, Optional

from constants import (
    AgentActivityStatus,
    AgentActivityType,
    AgentStatus,
    ContainerState,
    MessageBusTopic,
)
from model.coreModel.agentModel import AgentContextUsage, ExecEnvState
from model.coreModel.containerModel import ContainerTarget
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtAgentHistory import GtAgentHistory
from model.dbModel.gtScheduleJob import GtScheduleJob
from service import agentActivityService, messageBus
from service.agentService.agentTurnRunner import AgentTurnRunner
from service.agentService.driver import AgentDriver, AgentDriverConfig

logger = logging.getLogger(__name__)


class Agent:
    """AI Team Agent — 装配根、自管状态机与单 Job 执行器。

    职责：
    - 生命周期管理（`startup` / `close`）与组件装配（`_turn_runner`）
    - 自管运行时状态机（`IDLE` / `ACTIVE` / `FAILED` / `CLOSED`，对外只读）
    - 单次 Job 执行（`process_job` / `abort_execution`），内部自主管理 `_job_task` 与手动 compact 互斥
    - 执行环境接口转发（`enter_container` / `exit_to_host` 委托给 Driver）
    - 手动上下文压缩互斥入口（`compact_context`）
    """

    # ─── 生命周期与装配 ────────────────────────────────────────

    def __init__(
        self,
        gt_agent: GtAgent,
        system_prompt: str,
        driver_config: Optional[AgentDriverConfig] = None,
        agent_workdir: str = "",
        is_root_leader: bool = False,
        prompt_refresh_fn: Optional[Callable[[], Awaitable[str]]] = None,
    ):
        self.gt_agent: GtAgent = gt_agent
        self.system_prompt: str = system_prompt
        self.is_root_leader: bool = is_root_leader
        self._turn_runner: AgentTurnRunner = AgentTurnRunner(
            gt_agent=gt_agent,
            system_prompt=system_prompt,
            agent_workdir=agent_workdir,
            driver_config=driver_config,
            prompt_refresh_fn=prompt_refresh_fn,
        )
        self._status: AgentStatus = AgentStatus.IDLE
        self._job_task: asyncio.Task | None = None

    @property
    def status(self) -> AgentStatus:
        """只读运行时状态（IDLE / ACTIVE / FAILED / CLOSED），由 Agent 内部维护。"""
        return self._status

    def _restore_initial_status(self, status: AgentStatus) -> None:
        """同包内部无广播状态恢复入口（仅由 `agentService.core._restore_agent_runtime_state` 调用）。"""
        self._status = status

    @property
    def driver(self) -> AgentDriver:
        return self._turn_runner.driver

    @property
    def agent_workdir(self) -> str:
        """Agent 在宿主上的私有工作目录（容器内对应 `/workspace/self`）。"""
        return self._turn_runner.agent_workdir

    @property
    def is_active(self) -> bool:
        """检查 Agent 是否活跃。"""
        return self._status == AgentStatus.ACTIVE

    @property
    def is_closed(self) -> bool:
        """检查 Agent 是否已关闭（CLOSED）。`_status` 会被并发改动，需复检处统一走本属性。"""
        return self._status == AgentStatus.CLOSED

    @property
    def host_managed_turn_loop(self) -> bool:
        """是否使用 host-managed turn loop（支持运行中即时消息插入）。"""
        return self.driver.host_managed_turn_loop

    def has_interrupted_turn(self) -> bool:
        """当前 History 中是否存在上次未执行完（被异常或重启打断）的活跃 Turn。"""
        return self._turn_runner.has_active_turn()

    async def startup(self) -> None:
        await self.driver.startup()

    async def _cancel_job_task(self) -> None:
        """取消并无超时等待当前 `_job_task` 彻底退出。"""
        task = self._job_task
        self._job_task = None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def close(self) -> None:
        """关闭 Agent：先同步置 CLOSED → 取消并等待 `_job_task` 彻底退出 → 关闭 driver → 清空工具表。"""
        self._status = AgentStatus.CLOSED
        await self._cancel_job_task()
        await self.driver.shutdown()
        self._turn_runner.tool_registry.clear()

    def inject_history_messages(self, items: List[GtAgentHistory]) -> None:
        self._turn_runner._history.replace(items)

    # ─── 上下文用量与手动压缩 ──────────────────────────────────

    def snapshot_context_usage(self) -> AgentContextUsage | None:
        """当前上下文占用快照；算不出来时 `None`（前端整条不渲染）。"""
        return self._turn_runner.snapshot_context_usage()

    @property
    def is_compacting(self) -> bool:
        """是否正在执行手动 compact（接口层据此拒绝重复请求）。"""
        return self._turn_runner.is_compacting

    async def compact_context(self) -> AgentContextUsage | None:
        """手动压缩：执行 compact 并返回压缩后的新用量。"""
        return await self._turn_runner.compact_context()

    # ─── 执行环境 ──────────────────────────────────────────────

    def get_exec_env_state(self) -> ExecEnvState:
        """读取当前执行环境；不支持容器的驱动恒为宿主。"""
        return self.driver.get_exec_env()

    async def enter_container(self, container_id: str) -> tuple[ContainerTarget, ContainerState]:
        """把 Agent 的执行环境切换到指定容器，返回 `(目标, 进入前状态)`。"""
        return await self.driver.enter_container(container_id)

    async def exit_to_host(self, keep_alive: bool = False) -> bool:
        """把 Agent 的执行环境切回宿主（§5.2）；具体切换由 Driver 负责。"""
        return await self.driver.exit_to_host(keep_alive=keep_alive)

    # ─── 单 Job 执行与中断收尾 ──────────────────────────────────

    async def _set_status(self, status: AgentStatus, error_message: str | None = None) -> None:
        """内部状态切换：更新运行时状态、广播事件并记录活动。"""
        if self._status == status:
            return
        self._status = status
        messageBus.publish(MessageBusTopic.AGENT_STATUS_CHANGED, gt_agent=self.gt_agent, status=status)
        await agentActivityService.add_activity(
            gt_agent=self.gt_agent,
            activity_type=AgentActivityType.AGENT_STATE,
            status=AgentActivityStatus.SUCCEEDED,
            detail=status.name,
            error_message=error_message,
        )

    async def process_job(self, job: GtScheduleJob) -> bool:
        """执行单次 Job 回合（新单与失败续跑统一传入对应的 RUNNING GtScheduleJob）。

        返回 True 表示已执行，返回 False 表示因 Agent 已 CLOSED 早退未执行。
        """
        if self.is_closed:
            return False

        # 内部等待手动 compact 结束（不对外暴露 compact 互斥细节）
        await self._turn_runner.wait_compact_idle()
        # 等待期间可能被并发 close()，必须复检
        if self.is_closed:
            return False

        await self._set_status(AgentStatus.ACTIVE)
        task = asyncio.create_task(self._turn_runner.process_job(job))
        self._job_task = task
        try:
            await task
        except asyncio.CancelledError:
            # 必须等子任务彻底退出后再上抛，避免与后续 abort_execution 并发写 _history
            await self._cancel_job_task()
            raise
        except Exception as exc:
            if self._job_task is task:
                self._job_task = None
            logger.error(f"Agent Job 执行失败: {self.gt_agent.name}(agent_id={self.gt_agent.id}), error={exc}")
            await self._set_status(AgentStatus.FAILED, str(exc))
            raise
        else:
            if self._job_task is task:
                self._job_task = None
            if self._status not in (AgentStatus.FAILED, AgentStatus.CLOSED):
                await self._set_status(AgentStatus.IDLE)
            return True

    async def abort_execution(self, *, is_user_cancel: bool) -> None:
        """中断并收尾当前执行。

        - 先确保 `_job_task` 已彻底退出；
        - `is_user_cancel=True`：停止 driver、收尾 History 并将开始状态活动标为失败；
        - `is_user_cancel=False`：不触碰 `driver.cancel_turn()`（避免与 `close()` 的 `driver.shutdown()` 并发）；
        - 非 `FAILED` / `CLOSED` 时内部将状态切回 `IDLE`。
        """
        await self._cancel_job_task()
        await self._turn_runner.abort_execution(is_user_cancel=is_user_cancel)
        if self._status not in (AgentStatus.FAILED, AgentStatus.CLOSED):
            await self._set_status(AgentStatus.IDLE)
