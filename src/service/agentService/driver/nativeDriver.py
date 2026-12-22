from .base import AgentDriver, AgentTurnSetup

_RUN_CHAT_TURN_HINT = (
    "你必须通过调用工具来行动。处理完当前推送的 job 后请调用 finish_job(job_id=...) 结束；"
    "如无需发言，直接调用 finish_job（房间消息 job 传 confirm_no_need_talk=True）。"
)
_RUN_CHAT_TURN_MAX_RETRIES = 3


class NativeAgentDriver(AgentDriver):
    @property
    def host_managed_turn_loop(self) -> bool:
        return True

    async def startup(self) -> None:
        await super().startup()
        self.host.tool_registry.clear()
        self.host.tool_registry.register_standard_local_tools()
        self.host.tool_registry.apply_runtime_tool_policy(
            self.config.options,
            allow_local_tool_names=False,
        )

    @property
    def turn_setup(self) -> AgentTurnSetup:
        return AgentTurnSetup(
            max_retries=_RUN_CHAT_TURN_MAX_RETRIES,
            hint_prompt=_RUN_CHAT_TURN_HINT,
        )

    async def run_queue_turn(self, turn_prompt: str) -> None:
        raise RuntimeError("NativeAgentDriver 不再直接执行 run_queue_turn，请使用 AgentTurnRunner.run_queue_turn")
