"""模型维度「槽位穿透 + 四态归属」判据（#548）。

背景：`agents.model` 可能存的是**槽位串**（`primary@system`），而槽位只是配置里的位置，
不是模型。旧实现直接把它当模型名当榜单一格展示，于是同一个底层模型会按槽位裂成好几格，
且槽位事后改指向时历史行会「跟着变」。本文件锁定改造后的口径：

- 槽位用**当前**配置解析成 `model@provider`（`ModelKeyResolver`），但必须标 `inferred`（推算）；
- 解析不出来 ⇒ `__unresolved__:<原值>`（`unresolved`），**不许把槽位名当模型**；
- 行内无 model 且 agent 已删/无 model ⇒ `__unattributable__`（`unattributable`），**不许冒充模型**；
- 行内自带 model ⇒ 原样精确（`exact`），与 agent 是否还存在无关；
- 对账不变式不破：`sum(items.total_tokens) == total.total_tokens`、
  `sum(items.legacy_count) == total.legacy_count`。

纯函数层（`aggregate_token_usage`），不碰数据库；真 SQL 路径见
`tests/api/test_stats_controller/`。
"""

from __future__ import annotations

import pytest

from service.tokenUsageService import (
    MODEL_STATUS_EXACT,
    MODEL_STATUS_INFERRED,
    MODEL_STATUS_MIXED,
    MODEL_STATUS_UNATTRIBUTABLE,
    MODEL_STATUS_UNRESOLVED,
    UNATTRIBUTABLE_MODEL_KEY,
    UNRESOLVED_MODEL_PREFIX,
    AgentMeta,
    ModelKeyResolver,
    UsageBucket,
    UsageRow,
    aggregate_token_usage,
    model_status_for,
    parse_usage_tokens,
)

SLOT_TO_PRECISE = {
    "primary": "deepseek-v4.1-flash@aigateway",
    "advanced": "claude-sonnet-4.5@aigateway",
}


def _lookup(slot: str) -> str:
    return SLOT_TO_PRECISE.get(slot, "")


def _agent(agent_id: int = 1, *, model: str) -> AgentMeta:
    return AgentMeta(agent_id=agent_id, team_id=1, display_name=f"agent{agent_id}", model=model)


def _row(*, agent: AgentMeta | None, usage: str, seq: int = 1) -> UsageRow:
    return UsageRow(agent_id=1 if agent is None else agent.agent_id,
                    created_at=f"2026-12-10 09:00:{seq:02d}", usage=usage, agent=agent)


def _by_key(result: dict) -> dict[str, dict]:
    return {item["key"]: item for item in result["items"]}


def _aggregate(rows, *, resolver: ModelKeyResolver | None = None) -> dict:
    return aggregate_token_usage(rows, group_by="model", team_labels={}, model_keys=resolver)


# ---------------------------------------------------------------------------
# 一、槽位穿透：能解析 ⇒ 落到具体模型，但标成「推算」
# ---------------------------------------------------------------------------

def test_slot_falls_back_to_precise_model_marked_inferred():
    rows = [_row(agent=_agent(model="primary@system"), usage='{"total_tokens": 100}')]
    item = _by_key(_aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup)))[
        "deepseek-v4.1-flash@aigateway"
    ]

    assert item["total_tokens"] == 100
    assert item["status"] == MODEL_STATUS_INFERRED, "槽位映射用的是当前配置，不能声称精确"
    assert item["legacy_count"] == 1, "推算行必须计入 legacy_count，界面据此加标记"


def test_two_slots_pointing_to_same_model_merge_into_one_row():
    """`primary` 与 `advanced` 现在都指向同一个模型时，历史行应合成**一格**而不是两格。

    这正是 Operator 报障的形态：榜上按槽位裂开，看不出真实用量集中在哪个模型。
    """
    same = {"primary": "deepseek-v4.1-flash@aigateway", "advanced": "deepseek-v4.1-flash@aigateway"}
    rows = [
        _row(agent=_agent(1, model="primary@system"), usage='{"total_tokens": 100}', seq=1),
        _row(agent=_agent(2, model="advanced@system"), usage='{"total_tokens": 23}', seq=2),
    ]
    items = _aggregate(rows, resolver=ModelKeyResolver(slot_lookup=same.get))["items"]

    assert len(items) == 1, items
    assert items[0]["key"] == "deepseek-v4.1-flash@aigateway"
    assert items[0]["total_tokens"] == 123
    assert items[0]["count"] == 2
    assert items[0]["legacy_count"] == 2
    assert items[0]["status"] == MODEL_STATUS_INFERRED


def test_non_slot_fallback_value_is_used_as_is():
    """历史 `agents.model` 也可能直接是 `model@provider`：原样使用，仍算推算（没有行内 model）。"""
    rows = [_row(agent=_agent(model="legacy-model@svc"), usage='{"total_tokens": 5}')]
    item = _by_key(_aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup)))["legacy-model@svc"]

    assert item["status"] == MODEL_STATUS_INFERRED
    assert item["legacy_count"] == 1


# ---------------------------------------------------------------------------
# 二、精确值压制推算：行内 model 优先
# ---------------------------------------------------------------------------

def test_precise_usage_model_wins_over_slot_fallback():
    row = _row(agent=_agent(model="primary@system"),
               usage='{"total_tokens": 9, "model": "explicit-model@svc"}')
    by_key = _by_key(_aggregate([row], resolver=ModelKeyResolver(slot_lookup=_lookup)))

    assert set(by_key) == {"explicit-model@svc"}, "有行内 model 就不该去看槽位"
    assert by_key["explicit-model@svc"]["status"] == MODEL_STATUS_EXACT
    assert by_key["explicit-model@svc"]["legacy_count"] == 0


def test_mixed_rows_for_same_model_are_distinguishable():
    """同一个模型既有精确行、又有槽位推算行 ⇒ `mixed`，且换算比例可从两个计数读出来。"""
    rows = [
        _row(agent=_agent(1, model="primary@system"),
             usage='{"total_tokens": 10, "model": "deepseek-v4.1-flash@aigateway"}', seq=1),
        _row(agent=_agent(2, model="primary@system"), usage='{"total_tokens": 20}', seq=2),
    ]
    item = _by_key(_aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup)))[
        "deepseek-v4.1-flash@aigateway"
    ]

    assert item["count"] == 2
    assert item["total_tokens"] == 30
    assert item["legacy_count"] == 1
    assert item["status"] == MODEL_STATUS_MIXED


# ---------------------------------------------------------------------------
# 三、解析失败：标「无法解析」，不退回槽位名、不丢行
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "slot",
    ["vision", "deleted_slot", ""],
    ids=["slot-not-configured", "slot-deleted", "empty-slot"],
)
def test_unresolvable_slot_is_marked_unresolved_not_shown_as_model(slot):
    raw = f"{slot}@system" if slot else "@system"
    rows = [_row(agent=_agent(model=raw), usage='{"total_tokens": 42}')]
    by_key = _by_key(_aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup)))

    assert set(by_key) == {f"{UNRESOLVED_MODEL_PREFIX}{raw}"}, by_key
    item = by_key[f"{UNRESOLVED_MODEL_PREFIX}{raw}"]
    assert item["status"] == MODEL_STATUS_UNRESOLVED
    assert item["total_tokens"] == 42, "不许静默丢行"
    assert item["label"].startswith("无法解析"), item["label"]
    assert item["key"].endswith("@system"), "原值留在 key 里便于排障"


def test_without_resolver_slots_are_unresolved_not_passed_through():
    """没有配置可读时，默认解析器必须把槽位标成「无法解析」，而不是把槽位名当模型。"""
    rows = [_row(agent=_agent(model="primary@system"), usage='{"total_tokens": 7}')]
    by_key = _by_key(_aggregate(rows))

    assert set(by_key) == {f"{UNRESOLVED_MODEL_PREFIX}primary@system"}, by_key
    assert by_key[f"{UNRESOLVED_MODEL_PREFIX}primary@system"]["status"] == MODEL_STATUS_UNRESOLVED


# ---------------------------------------------------------------------------
# 四、不可归属：不冒充模型
# ---------------------------------------------------------------------------

def test_deleted_agent_without_model_is_unattributable():
    row = _row(agent=None, usage='{"total_tokens": 3}')
    item = _by_key(_aggregate([row], resolver=ModelKeyResolver(slot_lookup=_lookup)))[
        UNATTRIBUTABLE_MODEL_KEY
    ]

    assert item["status"] == MODEL_STATUS_UNATTRIBUTABLE
    assert item["count"] == 1
    assert item["label"].startswith("不可归属")


def test_live_agent_without_configured_model_falls_back_to_primary_inferred():
    """成员还在、但没配模型（`agents.model` 为空）：按 `resolve_model("")` 的默认规则归到
    primary 指向的具体模型，**只能标推算**（#549）。

    判据要卡住两件事：
    1. 不许再落 `__unattributable__`（当前库 0 行孤儿，那格本来就是错标）；
    2. 不许标成 `exact`——当年 primary 指向谁没有记录，是推算的推算。
    """
    rows = [_row(agent=_agent(model=""), usage='{"total_tokens": 4}')]
    by_key = _by_key(_aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup)))

    assert set(by_key) == {"deepseek-v4.1-flash@aigateway"}, by_key
    item = by_key["deepseek-v4.1-flash@aigateway"]
    assert item["total_tokens"] == 4
    assert item["status"] == MODEL_STATUS_INFERRED
    assert item["legacy_count"] == 1


def test_live_agent_without_model_merges_into_primary_agents_bucket():
    """空 model 与显式 `primary@system` 是同一批「落在 primary」的行：必须合成一格。"""
    rows = [
        _row(agent=_agent(1, model="primary@system"), usage='{"total_tokens": 10}', seq=1),
        _row(agent=_agent(2, model=""), usage='{"total_tokens": 6}', seq=2),
    ]
    items = _aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup))["items"]

    assert len(items) == 1, items
    assert items[0]["key"] == "deepseek-v4.1-flash@aigateway"
    assert items[0]["count"] == 2
    assert items[0]["legacy_count"] == 2
    assert items[0]["status"] == MODEL_STATUS_INFERRED


def test_live_agent_without_model_and_unreadable_config_is_unresolved():
    """空 model 落到默认槽位后同样可能解析不出来：这时标「无法解析」，不许退回不可归属。"""
    rows = [_row(agent=_agent(model=""), usage='{"total_tokens": 4}')]
    by_key = _by_key(_aggregate(rows))  # 默认解析器：无配置可读

    assert set(by_key) == {f"{UNRESOLVED_MODEL_PREFIX}primary@system"}, by_key
    assert by_key[f"{UNRESOLVED_MODEL_PREFIX}primary@system"]["status"] == MODEL_STATUS_UNRESOLVED
    assert by_key[f"{UNRESOLVED_MODEL_PREFIX}primary@system"]["total_tokens"] == 4


@pytest.mark.parametrize("empty_model", ["", "   "], ids=["empty", "blank"])
def test_blank_usage_model_is_normalized_to_none_at_parse_layer(empty_model):
    """行内 `usage.model` 是空串/空白 = 「没记下模型」，必须在解析层就归一成 `None`。

    这条卡的是**解析层**：若哪天有人把 `parse_usage_tokens` 的 `strip` 归一去掉，
    空串会一路带着「不是 None」的身份走到 `legacy_count` 判定里 ⇒ 既宣称没有精确模型、
    又标 `exact`（两个信号打架）。所以断言落点必须在 `ParsedUsage.model` 与最终 `status` 两处。
    """
    parsed, skip_reason = parse_usage_tokens(f'{{"total_tokens": 8, "model": "{empty_model}"}}')
    assert skip_reason is None
    assert parsed is not None and parsed.model is None

    rows = [_row(agent=_agent(model="primary@system"), usage=f'{{"total_tokens": 8, "model": "{empty_model}"}}')]
    item = _by_key(_aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup)))[
        "deepseek-v4.1-flash@aigateway"
    ]

    assert item["status"] == MODEL_STATUS_INFERRED
    assert item["legacy_count"] == 1


def test_no_empty_shell_bucket_when_all_rows_are_attributable():
    """归并后「不可归属」桶若一条行都没有，就不许出现 0 token 的空壳格（#549 第 3 条）。"""
    rows = [
        _row(agent=_agent(1, model=""), usage='{"total_tokens": 4}', seq=1),
        _row(agent=_agent(2, model="primary@system"), usage='{"total_tokens": 6}', seq=2),
    ]
    result = _aggregate(rows, resolver=ModelKeyResolver(slot_lookup=_lookup))

    assert UNATTRIBUTABLE_MODEL_KEY not in _by_key(result), result["items"]
    assert all(item["count"] > 0 for item in result["items"]), result["items"]


# ---------------------------------------------------------------------------
# 五、对账不变式 + 「不再出现槽位名当模型」
# ---------------------------------------------------------------------------

def _mixed_dataset() -> list[UsageRow]:
    return [
        _row(agent=_agent(1, model="primary@system"),
             usage='{"total_tokens": 100, "model": "deepseek-v4.1-flash@aigateway"}', seq=1),
        _row(agent=_agent(2, model="primary@system"), usage='{"total_tokens": 50}', seq=2),
        _row(agent=_agent(3, model="vision@system"), usage='{"total_tokens": 7}', seq=3),
        _row(agent=_agent(4, model="advanced@system"), usage='{"total_tokens": 23}', seq=4),
        _row(agent=None, usage='{"total_tokens": 11}', seq=5),
        _row(agent=_agent(6, model=""), usage='{"total_tokens": 5}', seq=6),
    ]


def test_reconciliation_invariants_hold_after_resolution():
    result = _aggregate(_mixed_dataset(), resolver=ModelKeyResolver(slot_lookup=_lookup))

    assert result["total"]["total_tokens"] == 196
    assert sum(item["total_tokens"] for item in result["items"]) == result["total"]["total_tokens"]
    assert sum(item["count"] for item in result["items"]) == result["total"]["count"]
    assert (
        sum(item["legacy_count"] for item in result["items"]) == result["total"]["legacy_count"]
    ), "legacy 记账必须与总计对得上（原有不变式不能破）"


def test_no_slot_name_is_ever_used_as_a_model_bucket():
    """扫一遍所有格子：`key` 不能以 `@system` 结尾（槽位名冒充模型），
    `label` 里的 `@system` 只允许出现在「无法解析」那种明确标注的格子里。"""
    result = _aggregate(_mixed_dataset(), resolver=ModelKeyResolver(slot_lookup=_lookup))
    for item in result["items"]:
        assert not str(item["key"]).endswith("@system") or item["key"].startswith(
            UNRESOLVED_MODEL_PREFIX
        ), item
        if "@system" in str(item["label"]):
            assert item["label"].startswith("无法解析"), item


def test_status_only_present_on_model_dimension():
    """`status` 是模型维度专用：其它维度的 `legacy_count` 语义不同，不能套同一个标记。"""
    rows = _mixed_dataset()
    for group_by in ("day", "team", "agent"):
        result = aggregate_token_usage(
            rows, group_by=group_by, team_labels={1: "一队"},
            model_keys=ModelKeyResolver(slot_lookup=_lookup),
        )
        for item in result["items"]:
            assert "status" not in item, (group_by, item)


# ---------------------------------------------------------------------------
# 六、status 推导本身
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "count,legacy,expected",
    [
        (1, 0, MODEL_STATUS_EXACT),
        (1, 1, MODEL_STATUS_INFERRED),
        (3, 2, MODEL_STATUS_MIXED),
        (3, 3, MODEL_STATUS_INFERRED),
    ],
)
def test_model_status_derivation(count, legacy, expected):
    bucket = UsageBucket(count=count, legacy_count=legacy)
    assert model_status_for("some-model@svc", bucket) == expected


def test_model_status_for_special_keys_ignores_counts():
    assert model_status_for(UNATTRIBUTABLE_MODEL_KEY, UsageBucket(count=5, legacy_count=0)) == (
        MODEL_STATUS_UNATTRIBUTABLE
    )
    assert model_status_for(f"{UNRESOLVED_MODEL_PREFIX}primary@system",
                            UsageBucket(count=5, legacy_count=0)) == MODEL_STATUS_UNRESOLVED
