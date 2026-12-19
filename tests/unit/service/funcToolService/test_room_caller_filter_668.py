"""#668 单元测试：`get_room_info` / `room ls` 的**列表**只返回调用者自己所在的房间。

来源：Operator 2026-12-20 02:41「按自己所在的房间进行过滤，因为查到自己不在的房间，没有意义」；
03:03 口径更正：按 id / name 单查是精确查找，**照旧返回（包括自己不在的房间），不加拒绝**，
过滤只作用于列表分支（含带 member / tag 过滤的列表调用）。

## 判据分组（各自会单独漂移，所以分开钉）

1. **列表范围**：不传过滤 ⇒ 只返回调用者是其成员的房间；自己不在一律不出现
   （不论房间人数 / 角色 / 类型，含 OPERATOR 房与 DEPT 房）。
2. **与既有过滤是「同时满足」**：`member_names` / `member_ids` / `match` / `tag` 语义不变，
   但只在「自己所在」这个范围内生效 —— 样本里放了「成员过滤命中但调用者不在」的房间，
   否则「交集」会退化成「只看成员过滤」也照样绿。
3. **单查不受限**（Operator 03:03）：按 id / name 单查自己不在的房间照旧返回该房间
   （不拒绝、不报错），也不需要调用者身份。
4. **列表缺调用者身份必须失败**：列表分支缺 `agent_id` ⇒ `missing_context`
   （没身份判不出「自己是否在房间里」，静默返回全部房间会把别人的房间漏出去）。
5. **空数组语义不变**：`member_ids=[]` / `member_names=[]` 仍 ⇒ `rooms: []`。

## 恒真风险与对策

若样本里所有房间都含调用者，「只返回自己的房间」这条就永远绿。样本刻意放了
`other_control`（别人的控制房）与 `others_group`（调用者不在的部门群）作为必须被排除的对照，
并用它们做第 3 组「单查照旧返回」的输入（确保单查与列表确实走了两条口径）。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import service.roomService as roomService
import toolResult
from constants import EmployStatus, RoomTag, RoomType, SpecialAgent
from service.funcToolService import tools
from service.roomService import ToolCallContext

TEAM_ID = 1
SELF_ID = 1
OTHER_ID = 2
THIRD_ID = 3
OUTSIDER_ID = 4  # 团队成员，但不在任何房间里
OPERATOR_ID = int(SpecialAgent.OPERATOR.value)


def _ctx(agent_id: int | None = SELF_ID, *, team_id: int = TEAM_ID) -> ToolCallContext:
    return ToolCallContext(
        agent_id=agent_id, team_id=team_id, tool_name="get_room_info"
    )


def _agent(agent_id: int, name: str) -> SimpleNamespace:
    return SimpleNamespace(
        id=agent_id,
        name=name,
        display_name=name,
        employ_status=EmployStatus.ON_BOARD,
    )


def _room(
    room_id: int,
    name: str,
    agent_ids: list[int],
    *,
    tags: list[str] | None = None,
    room_type: RoomType = RoomType.PRIVATE,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=room_id,
        team_id=TEAM_ID,
        name=name,
        type=room_type,
        agent_ids=list(agent_ids),
        tags=list(tags or []),
        initial_topic="",
        max_rounds=None,
        i18n={},
    )


def _sample() -> tuple[list[SimpleNamespace], list[SimpleNamespace]]:
    """样本说明（调用者 `SELF_ID`）：

    - `self_control`：自己的控制房（含 OPERATOR）——**应出现**；
    - `other_control`：别人的控制房（`SELF_ID` 不在）——**列表必须被排除**，单查照旧返回；
    - `self_dm`、`dept_room`：自己在其中的普通房 / DEPT 房（dept 房还有 bob、carol）——**应出现**；
    - `others_group`：DEPT 房但 `SELF_ID` 不在（bob、carol 在）——**列表必须被排除**，
      它同时是「成员过滤 / tag 过滤命中但调用者不在」的对照组。
    """
    rooms = [
        _room(101, "self_control", [OPERATOR_ID, SELF_ID], tags=[RoomTag.CONTROL.value]),
        _room(102, "other_control", [OPERATOR_ID, OTHER_ID], tags=[RoomTag.CONTROL.value]),
        _room(103, "self_dm", [SELF_ID, OTHER_ID]),
        _room(
            104,
            "dept_room",
            [SELF_ID, OTHER_ID, THIRD_ID],
            tags=[RoomTag.DEPT.value],
            room_type=RoomType.GROUP,
        ),
        _room(
            105,
            "others_group",
            [OTHER_ID, THIRD_ID],
            tags=[RoomTag.DEPT.value],
            room_type=RoomType.GROUP,
        ),
    ]
    agents = [
        _agent(SELF_ID, "self"),
        _agent(OTHER_ID, "other"),
        _agent(THIRD_ID, "third"),
        _agent(OUTSIDER_ID, "outsider"),
    ]
    return rooms, agents


def _patch(monkeypatch, rooms: list[SimpleNamespace], agents: list[SimpleNamespace]) -> None:
    """房间/成员查询与运行态换成替身（运行态不建：`state` 走 INIT 分支）。"""

    async def _by_id(room_id: int):
        return next((room for room in rooms if room.id == room_id), None)

    monkeypatch.setattr(tools.gtRoomManager, "get_rooms_by_team", AsyncMock(return_value=rooms))
    monkeypatch.setattr(tools.gtRoomManager, "get_room_by_id", AsyncMock(side_effect=_by_id))
    monkeypatch.setattr(
        tools.gtRoomManager,
        "get_room_by_team_and_name",
        AsyncMock(side_effect=lambda team_id, name: next((r for r in rooms if r.name == name), None)),
    )
    monkeypatch.setattr(roomService, "get_room", lambda room_id: None)
    monkeypatch.setattr(tools.gtRoomMessageManager, "count_room_messages", AsyncMock(return_value=0))
    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=agents))
    monkeypatch.setattr(tools.gtAgentManager, "get_agents_by_ids", AsyncMock(return_value=[]))


# --------------------------------------------------------------------------- #
# ① 列表范围：只返回调用者自己所在的房间
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_list_only_returns_rooms_caller_is_member_of(monkeypatch) -> None:
    """不传任何过滤 ⇒ 只列调用者所在的 3 间房；别人的控制房 / 不在的部门群不得出现。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(_context=_ctx(SELF_ID))

    assert res["success"] is True, res
    names = [room["room_name"] for room in res["rooms"]]
    assert names == ["self_control", "self_dm", "dept_room"], names
    assert "other_control" not in names and "others_group" not in names
    # 各类房间同口径：OPERATOR 房（控制房）与 DEPT 房都在内，没有被区别对待。
    assert res["rooms"][0]["members"] == ["OPERATOR", "self"], res["rooms"][0]
    assert RoomTag.DEPT.value in res["rooms"][2]["tags"], res["rooms"][2]


@pytest.mark.asyncio
async def test_team_member_without_any_room_gets_empty_list(monkeypatch) -> None:
    """团队成员但不在任何房间 ⇒ 空列表（`success: true`），不是「团队全部房间」。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(_context=_ctx(OUTSIDER_ID))

    assert res["success"] is True, res
    assert res["rooms"] == [], [r["room_name"] for r in res["rooms"]]


@pytest.mark.asyncio
async def test_other_caller_sees_only_their_own_rooms(monkeypatch) -> None:
    """换一个调用者，结果是**他的**房间集合（排除不是写死给某个 id 的）。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(_context=_ctx(OTHER_ID))

    names = sorted(room["room_name"] for room in res["rooms"])
    assert names == ["dept_room", "other_control", "others_group", "self_dm"], names


# --------------------------------------------------------------------------- #
# ② 与既有过滤「同时满足」
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_member_filter_is_intersected_with_caller_scope(monkeypatch) -> None:
    """按成员过滤只在「自己所在」范围内生效：`others_group` 含 other 但调用者不在 ⇒ 不出现。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(member_names=["other"], _context=_ctx(SELF_ID))

    assert res["success"] is True, res
    names = [room["room_name"] for room in res["rooms"]]
    # 单看成员过滤：103、104、105 都含 other；加上「自己所在」后 105 必须出局。
    assert names == ["self_dm", "dept_room"], names


@pytest.mark.asyncio
async def test_match_all_does_not_bypass_caller_scope(monkeypatch) -> None:
    """`match="all"` 同样不越过「自己所在」：`others_group` 含 other+third 但调用者不在。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(
        member_names=["other", "third"], match="all", _context=_ctx(SELF_ID)
    )

    assert res["success"] is True, res
    assert [room["room_name"] for room in res["rooms"]] == ["dept_room"], res


@pytest.mark.asyncio
async def test_tag_filter_is_intersected_with_caller_scope(monkeypatch) -> None:
    """`tag="DEPT"` 只在自己所在范围内生效：`others_group` 也带 DEPT 标签，但调用者不在。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(tag=RoomTag.DEPT.value, _context=_ctx(SELF_ID))

    assert res["success"] is True, res
    assert [room["room_name"] for room in res["rooms"]] == ["dept_room"], res


@pytest.mark.asyncio
async def test_empty_member_list_still_matches_zero_rooms(monkeypatch) -> None:
    """空数组语义不变（#467）：`member_ids=[]` 仍是「匹配 0 个成员」⇒ `rooms: []`。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(member_ids=[], _context=_ctx(SELF_ID))

    assert res["success"] is True, res
    assert set(res) == {"success", "rooms"}, sorted(res)
    assert res["rooms"] == []


# --------------------------------------------------------------------------- #
# ③ 单查不受调用者过滤限制（Operator 03:03 口径更正）
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_single_lookup_by_id_of_foreign_room_still_returns_it(monkeypatch) -> None:
    """按 id 单查自己不在的房间：精确查找照旧返回（不拒绝、不报错）。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(room_id=102, _context=_ctx(SELF_ID))

    assert res["success"] is True, res
    assert res["room"]["room_id"] == 102
    assert res["room"]["room_name"] == "other_control"


@pytest.mark.asyncio
async def test_single_lookup_by_name_of_foreign_room_still_returns_it(monkeypatch) -> None:
    """按 name 单查自己不在的房间：同样照旧返回。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(name="others_group", _context=_ctx(SELF_ID))

    assert res["success"] is True, res
    assert res["room"]["room_id"] == 105
    assert res["room"]["room_name"] == "others_group"


@pytest.mark.asyncio
async def test_single_lookup_does_not_require_caller_identity(monkeypatch) -> None:
    """单查不需要调用者身份（只有列表要靠身份判「自己是否在房间里」）。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(room_id=103, _context=_ctx(None))

    assert res["success"] is True, res
    assert res["room"]["room_name"] == "self_dm"


@pytest.mark.asyncio
async def test_own_room_single_lookup_still_succeeds(monkeypatch) -> None:
    """自己所在房间的单查正常（id 与 name 两条通道）。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    by_id = await tools.get_room_info(room_id=103, _context=_ctx(SELF_ID))
    by_name = await tools.get_room_info(name="dept_room", _context=_ctx(SELF_ID))

    assert by_id["success"] is True, by_id
    assert by_id["room"]["room_name"] == "self_dm"
    assert by_name["success"] is True, by_name
    assert by_name["room"]["room_id"] == 104
    assert by_name["room"]["room_name"] == "dept_room"


# --------------------------------------------------------------------------- #
# ④ 列表分支缺调用者身份 / 团队上下文
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
@pytest.mark.parametrize("agent_id", [None, 0, -1])
async def test_list_without_caller_identity_is_rejected(monkeypatch, agent_id) -> None:
    """列表分支没有可用的调用者身份 ⇒ `missing_context`，且不返回任何房间数据。

    没身份就判不出「自己是否在房间里」，静默返回全部房间会把别人的房间漏出去。
    """
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    res = await tools.get_room_info(_context=_ctx(agent_id))

    assert res["success"] is False, (agent_id, res)
    assert res["error_code"] == toolResult.MISSING_CONTEXT, (agent_id, res)
    assert "rooms" not in res and "room" not in res, (agent_id, res)


@pytest.mark.asyncio
async def test_missing_team_context_is_still_rejected(monkeypatch) -> None:
    """团队上下文缺失仍按原口径报 `missing_context`（既有行为不放宽）。"""
    rooms, agents = _sample()
    _patch(monkeypatch, rooms, agents)

    listed = await tools.get_room_info(_context=_ctx(SELF_ID, team_id=0))
    detail = await tools.get_room_info(room_id=103, _context=_ctx(SELF_ID, team_id=0))

    for res in (listed, detail):
        assert res["success"] is False, res
        assert res["error_code"] == toolResult.MISSING_CONTEXT, res
