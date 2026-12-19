from service import funcToolService
from service.agentService import toolRegistry

from .base import AgentDriver, AgentTurnSetup

_RUN_CHAT_TURN_HINT = (
    "你必须通过调用工具来行动。请用 list_jobs 查看未完成的 job 队列，用 claim_job 认领一条 job"
    "（工具会返回该 job 的内容），处理完后用 confirm_job 确认；队列中所有 job 都确认后行动自动结束。"
    "如无需发言，认领后直接调用 confirm_job（房间消息 job 传 confirm_no_need_talk=True）。"
)
_RUN_CHAT_TURN_MAX_RETRIES = 3


class NativeAgentDriver(AgentDriver):
    @property
    def host_managed_turn_loop(self) -> bool:
        return True

    async def startup(self) -> None:
        await super().startup()
        self.host.tool_registry.clear()
        # 注册面用全量工具（#166-A）：暴露面由 registry 按 `tool_visible` 过滤。
        tools = funcToolService.get_all_tools()
        for tool in tools:
            function_name = tool.function.name
            self.host.tool_registry.register(
                tool,
                funcToolService.run_tool_call,
                self_interrupt=function_name == "reload_team",
                # `console` 只有路由到 reload 子命令才自中断，靠参数判定（#154 D6）。
                self_interrupt_predicate=funcToolService.get_self_interrupt_predicate(function_name),
            )
        effective_specs = toolRegistry.build_runtime_allow_specs(
            self.config.options.get("tool_allow_specs"),
            is_root_leader=bool(self.config.options.get("is_root_leader")),
        )
        self.host.tool_registry.apply_tool_allow_specs(effective_specs)

    @property
    def turn_setup(self) -> AgentTurnSetup:
        return AgentTurnSetup(
            max_retries=_RUN_CHAT_TURN_MAX_RETRIES,
            hint_prompt=_RUN_CHAT_TURN_HINT,
        )

    async def run_queue_turn(self, turn_prompt: str) -> None:
        raise RuntimeError("NativeAgentDriver 不再直接执行 run_queue_turn，请使用 AgentTurnRunner.run_queue_turn")
