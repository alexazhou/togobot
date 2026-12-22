from __future__ import annotations

from dataclasses import InitVar, dataclass

from util.llmApiUtil import OpenAIUsage

CompactStage = str
_VALID_COMPACT_STAGES = {"none", "pre", "post"}


@dataclass
class HistoryUsage:
    estimated_prompt_tokens: int | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    compact_stage: CompactStage = "none"
    overflow_retry: bool = False
    #: 本次推理实际使用的模型标识（`model@provider`）；历史行可能为 None
    model: str | None = None
    usage: InitVar[OpenAIUsage | None] = None

    def __post_init__(self, usage: OpenAIUsage | None) -> None:
        if self.compact_stage not in _VALID_COMPACT_STAGES:
            raise ValueError(f"invalid compact_stage: {self.compact_stage}")
        if usage is not None:
            if self.prompt_tokens is None:
                self.prompt_tokens = usage.prompt_tokens
            if self.completion_tokens is None:
                self.completion_tokens = usage.completion_tokens
            if self.total_tokens is None:
                self.total_tokens = usage.total_tokens

    def to_json(self) -> dict:
        """仅输出显式有值的字段，保持存储 payload 简洁。"""
        result: dict = {}
        for key, value in self.__dict__.items():
            if value is not None:
                result[key] = value
        return result
