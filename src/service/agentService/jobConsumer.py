"""JobConsumer: 调度任务管道 — 按未完成队列循环驱动 `run_queue_turn`。

取 job 与认领归 Agent 的 `claim_job`、标完成归 `confirm_job`（step2_technical.md §1）；
消费循环只负责「队列非空就开一轮行动」，取消/异常作用于当前 `RUNNING` job。
"""
from __future__ import annotations

import asyncio
import logging

from typing import Awaitable, Callable

from constants import ScheduleJobStatus, AgentStatus, AgentActivityType, AgentActivityStatus, MessageBusTopic, ScheduleJobType
from model.dbModel.gtAgent import GtAgent
from dal.db import gtAgentTaskManager, gtScheduleJobManager
from service import messageBus, agentActivityService
from service.agentService.agentTurnRunner import AgentTurnRunner
from service.agentService.driver import AgentDriverConfig
from util import asyncUtil

logger = logging.getLogger(__name__)

#: 等待「手动 compact」结束时消费协程的轮询间隔。
#: compact 的耗时主体是一次 LLM 摘要调用（秒级），50ms 的轮询在延迟与空转间取中；
#: 这里刻意不用事件/条件变量：compact 是低频操作，多等 ≤50ms 无感知，而条件变量
#: 一旦漏掉 notify（异常路径）会让消费协程永久卡死，代价不对称。
_COMPACTING_POLL_INTERVAL_SECONDS = 0.05


class JobConsumer:
    """调度任务管道：认领 → 执行 → 状态流转。合并了原 AgentTaskExecutor 的职责。

    自行构建 AgentTurnRunner，对外只暴露任务消费接口。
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

    @property
    def agent_workdir(self) -> str:
        return self._turn_runner.agent_workdir

    async def _set_status(self, status: AgentStatus, error_message: str | None = None) -> None:
        """统一处理 Agent 状态切换：更新运行时状态、广播事件并记录活动。"""
        if self.status == status:
            return
        self.status = status
        messageBus.publish(MessageBusTopic.AGENT_STATUS_CHANGED, gt_agent=self.gt_agent, status=status)
        await agentActivityService.add_activity(
            gt_agent=self.gt_agent, activity_type=AgentActivityType.AGENT_STATE,
            status=AgentActivityStatus.SUCCEEDED, detail=status.name, error_message=error_message,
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

    def cancel_current_turn(self) -> bool:
        """人工停止当前 turn。返回 True 表示已发出取消信号，False 表示当前不可取消。"""
        if self.status != AgentStatus.ACTIVE:
            logger.info(f"取消请求被忽略（非 ACTIVE 状态）: {self.gt_agent.name}(agent_id={self.gt_agent.id}), status={self.status.name}")
            return False
        task = self._aio_consumer_task
        if task is None or task.done():
            logger.info(f"取消请求被忽略（消费协程不存在或已结束）: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
            return False
        self._cancel_requested = True
        task.cancel()
        logger.info(f"已发出取消信号: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
        return True

    async def _check_and_schedule_collaboration_tasks(self) -> None:
        """兜底扫描：本人有活跃协作任务时经 `ensure_job` 补建 job（进程崩溃丢事件时的保险）。

        去重与拉起都归 `schedulerService.ensure_job`（唯一入口）：这里只负责「有没有该建的 job」，
        不再自己判断是否已有未认领 job / 自己 `create_job`。
        """
        agent_task = await gtAgentTaskManager.get_first_active_task(self.gt_agent.id)
        if agent_task is None:
            return

        # 局部 import：schedulerService 依赖 agentService（本模块被 agentService 间接触发），
        # 模块级 import 会成环。
        from service import schedulerService
        await schedulerService.ensure_job(
            self.gt_agent.id,
            ScheduleJobType.TODO_TASK,
            {"agent_task_id": agent_task.id},
        )

    # ─── 消费循环 ─────────────────────────────────────────────
    async def consume(self) -> None:
        """队列非空就开一轮行动（`run_queue_turn`），直到队列清空 / 人工停止 / 异常。

        取 job、认领、标完成都不在这里：认领归 Agent 的 `claim_job`，标完成归 `confirm_job`。
        这里只按 `has_unfinished_job`（PENDING / NOTIFIED / RUNNING / FAILED 统一口径）循环。
        """
        self._cancel_requested = False  # 防御性重置

        current_consumer = asyncio.current_task()
        if current_consumer is not None and self._aio_consumer_task not in (None, current_consumer):
            existing = self._aio_consumer_task
            assert existing is None or existing.done(), (
                f"消费协程重入: {self.gt_agent.name}(agent_id={self.gt_agent.id}), "
                f"existing_task={id(existing)}, current_task={id(current_consumer)}"
            )

        cancelled_by_user = False
        while True:
            # 与「手动 compact」互斥：compact 会 `reload_from_db()` 整体覆盖 `_items`，
            # 这期间若开跑 turn，turn 在内存里 append 的消息会被旧快照抹掉（并进而
            # 让 `_next_seq()` 与库里已占用的 seq 撞号、以及两次 compact 算出同一个
            # `insert_seq` 后互相覆盖）。
            #
            # 等待放在 `_set_status(ACTIVE)` **之前**：此刻并没有 turn 在跑，状态就该
            # 如实保持 IDLE，不让面板显示「忙碌」。这段窗口里点「停止」会拿到
            # `agent_not_active`——与基线里「job 已落库但 turn 尚未开始」同构，
            # 不是新引入的语义。
            # 用 `is True` 而不是真值判断：runner 被替身/Mock 顶替时属性是任意对象，
            # 真值判断会把它当「一直在压缩」而死等。
            while self._turn_runner.is_compacting is True:
                await asyncio.sleep(_COMPACTING_POLL_INTERVAL_SECONDS)

            await self._set_status(AgentStatus.ACTIVE)

            if not await gtScheduleJobManager.has_unfinished_job(self.gt_agent.id):
                logger.info(f"无未完成任务，退出消费循环: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
                break

            logger.info(f"开始队列行动: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
            try:
                await self._turn_runner.run_queue_turn()
            except asyncio.CancelledError:
                if not self._cancel_requested:
                    raise  # 非人工停止（hot reload / 服务关闭），保持原有穿透行为
                self._cancel_requested = False
                cancelled_by_user = True
                logger.info(f"Agent 任务被人工停止: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
                await self._turn_runner.handle_cancel_turn()
                running_jobs = await gtScheduleJobManager.get_running_jobs(self.gt_agent.id)
                for job in running_jobs:
                    await gtScheduleJobManager.update_job_status(
                        job.id, ScheduleJobStatus.CANCELLED, error_message="cancelled by user",
                    )
                await agentActivityService.add_activity(
                    gt_agent=self.gt_agent, activity_type=AgentActivityType.AGENT_STATE,
                    status=AgentActivityStatus.CANCELLED, detail="Turn 被操作者停止",
                )
                break
            except Exception as e:
                logger.error(f"Agent 队列行动执行失败: {self.gt_agent.name}(agent_id={self.gt_agent.id}), error={e}")
                for job in await gtScheduleJobManager.get_running_jobs(self.gt_agent.id):
                    await gtScheduleJobManager.update_job_status(job.id, ScheduleJobStatus.FAILED, error_message=str(e))
                await self._set_status(AgentStatus.FAILED, str(e))
                break

            logger.info(f"队列行动结束: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
            await self._check_and_schedule_collaboration_tasks()

        # 清理逻辑
        if self.status != AgentStatus.FAILED:
            await self._set_status(AgentStatus.IDLE)
            logger.info(f"消费循环结束，状态回到 IDLE: {self.gt_agent.name}(agent_id={self.gt_agent.id})")

        if self._aio_consumer_task is current_consumer:
            self._aio_consumer_task = None
            # 人工停止退出时**不**自动续起：否则操作者点了「停止」，队列里还有别的
            # PENDING / NOTIFIED job，就会立刻原地重启。
            if self.status != AgentStatus.FAILED and not cancelled_by_user:
                has_unfinished = await gtScheduleJobManager.has_unfinished_job(self.gt_agent.id)
                if has_unfinished:
                    logger.info(f"Agent 任务收尾时检测到未完成任务，自动续起消费: {self.gt_agent.name}(agent_id={self.gt_agent.id})")
                    self.start()
