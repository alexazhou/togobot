"""AI Team Agent — 装配根（Composition Root）、生命周期与后台消费循环。"""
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
    ScheduleJobStatus,
)
from model.coreModel.agentModel import AgentContextUsage, ExecEnvState
from model.coreModel.containerModel import ContainerTarget
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtAgentHistory import GtAgentHistory
from service import agentActivityService, scheduleJobService, messageBus
from service.agentService.agentTurnRunner import AgentTurnRunner
from service.agentService.driver import AgentDriver, AgentDriverConfig
from util import asyncUtil

logger = logging.getLogger(__name__)


class Agent:
    """AI Team Agent — 装配根、状态机与后台消费循环。

    职责：
    - 生命周期管理（`startup` / `close`）与组件装配（`_turn_runner`）
    - Agent 运行状态机（`IDLE` / `ACTIVE` / `FAILED` / `CLOSED`）与消费循环（`consume`）
    - 执行环境接口转发（`enter_container` / `exit_to_host` 委托给 Driver）
    - 手动上下文压缩互斥入口（`compact_context`）

    为兼容既有调用方与测试，`self.job_consumer = self` 保留自引用别名（`start` / `stop` /
    `_turn_runner` / `_aio_consumer_task` / `status`）。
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
        self.status: AgentStatus = AgentStatus.IDLE
        self._aio_consumer_task: asyncio.Task | None = None
        self._cancel_requested: bool = False
        # 兼容别名：既有调用方与测试通过 agent.job_consumer 访问消费状态与 _turn_runner
        self.job_consumer: Agent = self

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
        return self.status == AgentStatus.ACTIVE

    @property
    def host_managed_turn_loop(self) -> bool:
        """是否使用 host-managed turn loop（支持运行中即时消息插入）。"""
        return self.driver.host_managed_turn_loop

    async def startup(self) -> None:
        await self.driver.startup()

    async def close(self) -> None:
        # 并发不变式 1：先置 CLOSED 再停消费协程，防止 consume() finally 把状态写回 IDLE
        self.status = AgentStatus.CLOSED
        self.stop_consumer_task()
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

    # ─── 后台消费协程管理 ──────────────────────────────────────

    async def _set_status(self, status: AgentStatus, error_message: str | None = None) -> None:
        """统一处理 Agent 状态切换：更新运行时状态、广播事件并记录活动。"""
        if self.status == status:
            return
        self.status = status
        messageBus.publish(MessageBusTopic.AGENT_STATUS_CHANGED, gt_agent=self.gt_agent, status=status)
        await agentActivityService.add_activity(
            gt_agent=self.gt_agent,
            activity_type=AgentActivityType.AGENT_STATE,
            status=AgentActivityStatus.SUCCEEDED,
            detail=status.name,
            error_message=error_message,
        )

    def start(self) -> None:
        """如果没有消费协程在运行，则启动一个。"""
        existing = self._aio_consumer_task
        if existing is not None and not existing.done():
            logger.debug(f"消费协程已在运行，跳过启动: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
            return
        logger.info(f"启动消费协程: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
        self._aio_consumer_task = asyncio.create_task(self.consume())

    def stop(self) -> None:
        """停止消费协程。"""
        task = self._aio_consumer_task
        self._aio_consumer_task = None
        if task is not None:
            logger.info(f"停止消费协程: {self.gt_agent.name}(agent_id={self.gt_agent.id}), task_done={task.done()}")
        asyncUtil.cancel_task_safely(task)

    def start_consumer_task(self) -> None:
        """如果没有消费协程在运行，则启动一个（已关闭的 Agent 忽略唤醒）。"""
        if self.status == AgentStatus.CLOSED:
            logger.info(f"Agent {self.gt_agent.name}(agent_id={self.gt_agent.id}) 已经被关闭，忽略调度唤醒")
            return
        self.start()

    def stop_consumer_task(self) -> None:
        """停止当前 Agent 的消费协程。"""
        self.stop()

    def cancel_current_turn(self) -> bool:
        """人工停止当前 turn。返回 True 表示已发出取消信号，False 表示当前不可取消。"""
        if self.status != AgentStatus.ACTIVE:
            logger.info(
                f"取消请求被忽略（非 ACTIVE 状态）: {self.gt_agent.name}(agent_id={self.gt_agent.id}), "
                f"status={self.status.name}"
            )
            return False
        task = self._aio_consumer_task
        if task is None or task.done():
            logger.info(f"取消请求被忽略（消费协程不存在或已结束）: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
            return False
        self._cancel_requested = True
        task.cancel()
        logger.info(f"已发出取消信号: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
        return True

    async def _handle_user_cancel(self) -> None:
        """人工停止当前 turn：回滚未完成态并取消当前 RUNNING job。"""
        logger.info(f"Agent 任务被人工停止: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
        await self._turn_runner.handle_cancel_turn()
        await scheduleJobService.transition_agent_jobs_status(
            [self.gt_agent.id], [ScheduleJobStatus.RUNNING], ScheduleJobStatus.CANCELLED,
            error_message="cancelled by user",
        )
        await agentActivityService.add_activity(
            gt_agent=self.gt_agent,
            activity_type=AgentActivityType.AGENT_STATE,
            status=AgentActivityStatus.CANCELLED,
            detail="Turn 被操作者停止",
        )

    async def _handle_turn_failure(self, error: Exception) -> None:
        """turn 执行异常：将当前 RUNNING job 置 FAILED 并切换 Agent 状态。"""
        logger.error(f"Agent 队列行动执行失败: {self.gt_agent.name}(agent_id={self.gt_agent.id}), error={error}")
        await scheduleJobService.transition_agent_jobs_status(
            [self.gt_agent.id], [ScheduleJobStatus.RUNNING], ScheduleJobStatus.FAILED,
            error_message=str(error),
        )
        await self._set_status(AgentStatus.FAILED, str(error))

    async def consume(self) -> None:
        """队列非空就开一轮行动（`run_queue_turn`），直到队列清空 / 人工停止 / 异常。"""
        self._cancel_requested = False  # 防御性重置

        current_consumer = asyncio.current_task()
        if current_consumer is not None and self._aio_consumer_task not in (None, current_consumer):
            existing = self._aio_consumer_task
            assert existing is None or existing.done(), (
                f"消费协程重入: {self.gt_agent.name}(agent_id={self.gt_agent.id}), "
                f"existing_task={id(existing)}, current_task={id(current_consumer)}"
            )

        # 退出原因标记：只有「队列自然清空」这条路径允许收尾复查后自动续起。
        # 人工停止（CancelledError + `_cancel_requested`）、异常（FAILED）、
        # 非人工取消（re-raise）都不续起——人工停止否则会因队列里还有别的 job 而原地重启，
        # 异常再续起只会把同一个错误立刻重放一遍。
        queue_drained = False

        try:
            while True:
                # 并发不变式 3：等待手动 compact 完成放在 `_set_status(ACTIVE)` 之前
                await self._turn_runner.wait_compact_idle()

                if not await scheduleJobService.has_unfinished(self.gt_agent.id):
                    logger.info(f"无未完成任务，退出消费循环: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
                    queue_drained = True
                    break

                await self._set_status(AgentStatus.ACTIVE)
                logger.info(f"开始队列行动: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
                await self._turn_runner.run_queue_turn()
                logger.info(f"队列行动结束: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
        except asyncio.CancelledError:
            if not self._cancel_requested:
                raise  # 非人工停止（hot reload / 服务关闭），保持原有穿透行为
            self._cancel_requested = False
            await self._handle_user_cancel()
        except Exception as e:
            await self._handle_turn_failure(e)
        finally:
            # 并发不变式 2：必须在 `_set_status(IDLE)` 之前置 None
            if self._aio_consumer_task is current_consumer:
                self._aio_consumer_task = None
            # 并发不变式 1：FAILED / CLOSED 不回写 IDLE
            if self.status not in (AgentStatus.FAILED, AgentStatus.CLOSED):
                await self._set_status(AgentStatus.IDLE)
                logger.info(f"消费循环结束，状态回到 IDLE: {self.gt_agent.name}(agent_id={self.gt_agent.id})")

            # 收尾复查（lock-free drain-then-recheck）：从上面那次 `has_unfinished()==False`
            # 到 `_aio_consumer_task` 置 None 之间有 `await` 让出事件循环，这期间
            # `schedulerService.ensure_job` 可能新建了一条 PENDING job，而它那一刻的拉起判定
            # 看到的还是「消费协程在跑」（本协程尚未退出），会跳过拉起。不复查，这条 job
            # 就无人消费，直到下一次事件或重启。（#682 的语义，新结构上补回）
            # 不加锁：`start_consumer_task()` → `start()` 自带
            # `existing is not None and not existing.done()` 幂等判断，与别处并发调最多
            # 多起一个立刻自退的协程，不会双开消费；它自己还会再挡一次 CLOSED。
            if queue_drained and self.status not in (AgentStatus.FAILED, AgentStatus.CLOSED):
                if await scheduleJobService.has_unfinished(self.gt_agent.id):
                    logger.info(
                        f"Agent 任务收尾时检测到未完成任务，自动续起消费: "
                        f"{self.gt_agent.name}(agent_id={self.gt_agent.id})"
                    )
                    self.start_consumer_task()
