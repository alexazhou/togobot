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
        "send": ("send_chat_msg", {"room_name": "alice_private", "msg": "Mock LLM 在 alice_private 的回复"}),
        "finish": ("finish_job", {"job_id": 7}),
        None: ("list_jobs", {}),
    }
    for action, (expected_name, expected_args) in cases.items():
        tcs = _tool_calls(_default_openai_response("alice_private", action=action, job_id=7))
        assert len(tcs) == 1, tcs
        assert tcs[0]["function"]["name"] == expected_name, action
        assert json.loads(tcs[0]["function"]["arguments"]) == expected_args, action
        assert tcs[0]["function"]["name"] != "finish_action"

    with_need = _tool_calls(
        _default_openai_response("alice_private", action="finish", job_id=7, confirm_no_need_talk=True)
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
    "job #1：处理房间【alice_private】的消息，新消息如下：\n\n```yaml\n"
    "roomName: alice_private\nmessages:\n  - sender: 操作者\n    content: hi\n```\n"
)


def test_queue_job_state_retries_finish_with_no_need_talk_when_failed():
    """finish_job 失败 ⇒ 带 confirm_no_need_talk=True 重试。"""
    messages = [
        {"role": "user", "content": _QUEUE_PROMPT},
        {
            "role": "assistant", "content": None,
            "tool_calls": [{"id": "tc_finish", "function": {"name": "finish_job", "arguments": '{"job_id": 1}'}}],
        },
        {
            "role": "tool", "tool_call_id": "tc_finish",
            "content": json.dumps({"success": False, "error_code": "invalid_state", "message": "未发言"}, ensure_ascii=False),
        },
    ]

    assert _queue_job_state(messages, with_send=True) == ("finish", 1, True)


def test_queue_job_state_auto_claimed_speaks_or_finishes():
    """系统自动推送 job 后：`with_send=True` 先发言，`with_send=False` 直接结束。"""
    messages = [{"role": "user", "content": _QUEUE_PROMPT}]

    assert _queue_job_state(messages, with_send=True) == ("send", 1, False)
    assert _queue_job_state(messages, with_send=False) == ("finish", 1, True)


def test_queue_job_state_ignores_pending_job_notifications():
    """`job_notification.j2` / 队列列表里的**别的**待处理 job 不得覆盖当前 job id。

    实测（room_controller 两条 flaky）：turn 安全边界注入的通知 `- job #3：…` 被当成当前 job
    ⇒ `finish_job(job_id=3)` 打在 NOTIFIED 的 job 上被拒 ⇒ 重试 3 次 ⇒ agent 置 FAILED ⇒
    房间停在 SCHEDULING 且无未完成 job 可推进（15s / 20s 窗口等满）。
    """
    messages = [
        {
            "role": "user",
            "content": _QUEUE_PROMPT
            + "\n队列中还有 1 条待处理 job（结束当前 job 后将自动推送）：\n"
            + "- job #2：处理房间【public_group】的消息：系统提",
        },
        {
            "role": "user",
            "content": "有新的 job 到达（结束当前 job 后将自动推送）：\n"
            + "- job #3：处理房间【测试组】的消息：系统提醒：系统提示: 测试组 房间已经创建",
        },
    ]

    assert _queue_job_state(messages, with_send=False) == ("finish", 1, True)
    assert _queue_job_state(messages, with_send=True) == ("send", 1, False)


def test_queue_job_state_ignores_messages_without_queue_prompt():
    """没有队列提示（旧式请求）⇒ 交给 `_default_openai_response` 兜底按 claim 处理。"""
    assert _queue_job_state([{"role": "user", "content": "普通消息"}], with_send=True) == (None, None, False)
