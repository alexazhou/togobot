"""`tests/mock_llm_server.py` 的默认响应与 `tool_call.id` 唯一性单测（#504）。

**为什么必须单钉这一格**：产品侧 `AgentHistoryStore.find_tool_result_by_call_id()` 是
**全历史**按 id 匹配（不按 turn 划域），而回合循环只无条件执行 `tool_calls[0]`，其余靠
`get_first_pending_tool_call()` 按 id 判断是否待执行。mock 只要跨轮复用 id，后续那条
工具的调用就会被判「已执行」⇒ 回合永不结束 ⇒ 房间不收尾（#498 实测：12.8s 62 条
消息仍在涨、从未 IDLE；id 唯一后 1s 内 IDLE）。

所以这条断言的价值是**单独可打红**：把 `_new_tool_call_id` 换回字面量
`"call_mock_001"` / `"call_mock_002"`，下面的用例必须红（而不是靠 api 层「房间不收敛」
这种多跳、慢、还依赖回合进度的现象去间接暴露）。

#661（T6）：`finish_action` 兼容壳已删除，mock 的默认响应**只剩队列驱动一种形态**
（`claim_job` / `send_chat_msg` / `confirm_job`）。这里同时钉住「mock 不再产出
`finish_action`」——它已不在工具表里，产出它只会让模型调一个不存在的工具。
"""

from __future__ import annotations

import json

from mock_llm_server import (
    _default_anthropic_response,
    _default_openai_response,
    _new_tool_call_id,
    _queue_job_state,
)


def _tool_calls(response: dict) -> list[dict]:
    return response["choices"][0]["message"]["tool_calls"]


def test_new_tool_call_id_is_unique_and_prefixed():
    """工厂产出：非空、带前缀、连续多次互不相同。"""
    ids = [_new_tool_call_id("call_mock") for _ in range(200)]

    assert all(i.startswith("call_mock_") for i in ids)
    assert all(len(i) > len("call_mock_") for i in ids)
    assert len(set(ids)) == len(ids), "同一进程内出现重复 tool_call.id"


def test_openai_default_response_ids_differ_across_rounds():
    """**核心格**：同一剧本、同一房间，连续两轮默认响应的 tool_call.id 不得相同。

    这正是 #498 的根因：旧实现每轮都回 `call_mock_001` / `call_mock_002`。
    """
    for action, job_id in (("claim", None), ("send", None), ("confirm", 7)):
        first = _default_openai_response("alice_private", action=action, job_id=job_id)
        second = _default_openai_response("alice_private", action=action, job_id=job_id)

        first_ids = [tc["id"] for tc in _tool_calls(first)]
        second_ids = [tc["id"] for tc in _tool_calls(second)]

        assert len(first_ids) == 1, first_ids
        assert not (set(first_ids) & set(second_ids)), f"跨轮复用 id：{first_ids} vs {second_ids}"


def test_openai_default_response_is_queue_driven_only():
    """三种动作各自产出对应工具；**任何分支都不再产出 `finish_action`**。"""
    cases = {
        "claim": ("claim_job", {}),
        "send": ("send_chat_msg", {"room_name": "alice_private", "msg": "Mock LLM 在 alice_private 的回复"}),
        "confirm": ("confirm_job", {"job_id": 7}),
        None: ("claim_job", {}),  # 推不出动作时按 claim（行动开头总有可认领的 job）
    }
    for action, (expected_name, expected_args) in cases.items():
        tcs = _tool_calls(_default_openai_response("alice_private", action=action, job_id=7))
        assert len(tcs) == 1, tcs
        assert tcs[0]["function"]["name"] == expected_name, action
        assert json.loads(tcs[0]["function"]["arguments"]) == expected_args, action
        assert tcs[0]["function"]["name"] != "finish_action"

    with_need = _tool_calls(
        _default_openai_response("alice_private", action="confirm", job_id=7, confirm_no_need_talk=True)
    )
    assert json.loads(with_need[0]["function"]["arguments"]) == {"job_id": 7, "confirm_no_need_talk": True}

    for response_text in (_default_openai_response(), _default_openai_response("alice_private")):
        names = [tc["function"]["name"] for tc in _tool_calls(response_text)]
        assert "finish_action" not in names, names


def test_anthropic_default_response_ids_differ_across_rounds():
    """Anthropic 协议的 `tool_use.id` 同样不得跨轮复用（口径一致，避免另一条协议复发）。"""
    first = _default_anthropic_response("alice_private")
    second = _default_anthropic_response("alice_private")

    first_ids = [block["id"] for block in first["content"] if block.get("type") == "tool_use"]
    second_ids = [block["id"] for block in second["content"] if block.get("type") == "tool_use"]

    assert first_ids and second_ids
    assert not (set(first_ids) & set(second_ids)), f"跨轮复用 id：{first_ids} vs {second_ids}"


# --------------------------------------------------------------------------- #
# 队列状态反推（`_queue_job_state`）：mock 只按工具结果决定下一步
# --------------------------------------------------------------------------- #

_QUEUE_PROMPT = (
    "当前轮到你行动。你名下的未完成 job 队列如下（按到达先后排列）：\n\n```yaml\n"
    "jobs:\n  - id: 1\n    job_type: ROOM_MESSAGE\n    status: PENDING\n```\n"
)


def _claim_result(payload: dict) -> list[dict]:
    return [
        {"role": "user", "content": _QUEUE_PROMPT},
        {
            "role": "assistant", "content": None,
            "tool_calls": [{"id": "tc_claim", "function": {"name": "claim_job", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "tc_claim", "content": json.dumps(payload, ensure_ascii=False)},
    ]


def test_queue_job_state_confirms_running_job_when_claim_rejected():
    """claim 被「已有一条 RUNNING」拒 ⇒ 转去 confirm 那条 job（带 confirm_no_need_talk）。

    #661（T6）现场：mock 曾在这里回退到旧式 `send_chat_msg + finish_action`，而
    `finish_action` 已不在工具表里 ⇒ 模型调了个不存在的工具。这条钉住新出口。
    """
    messages = _claim_result({
        "success": False,
        "error_code": "invalid_state",
        "message": "你当前已有一条处理中（RUNNING）的 job #1（ROOM_MESSAGE），同一时刻只能处理一条。"
                   "请先完成并调用 confirm_job(job_id=1)，再认领下一条。",
    })

    assert _queue_job_state(messages, with_send=True) == ("confirm", 1, True)


def test_queue_job_state_after_claim_success_speaks_or_confirms():
    """claim 成功：`with_send=True` 时先发言，`with_send=False` 时直接确认（口径不变）。"""
    messages = _claim_result({"success": True, "job_id": 1, "job_type": "ROOM_MESSAGE"})

    assert _queue_job_state(messages, with_send=True) == ("send", 1, False)
    assert _queue_job_state(messages, with_send=False) == ("confirm", 1, True)


def test_queue_job_state_ignores_messages_without_queue_prompt():
    """没有队列提示（旧式请求）⇒ 交给 `_default_openai_response` 兜底按 claim 处理。"""
    assert _queue_job_state([{"role": "user", "content": "普通消息"}], with_send=True) == (None, None, False)
