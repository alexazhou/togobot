"""#596：下发给模型的工具 schema 不得再带 `x-gtsp-strict-integer` 扩展关键字。

## 缺陷与口径

`x-gtsp-strict-integer` 是 gtsp 给整数字段打的标（gtsp 侧按它要求「十进制整数字面量」），
它经 TSP 的 `input_schema` 原封不动进了我们的 `OpenAIFunctionParameter.properties`，
又被 `client.py` 的 `model_dump(mode="json", exclude_none=True)` 原封不动下发给了模型。
模型侧（OpenAI / Anthropic 的工具 schema）不认 `x-` 扩展键 ⇒ 纯噪声，要剥。

## 判据与用例（每条计数=0 都配正向对照，防恒真）

- 缺陷复现（改前会红）：`test_fixture_raw_schema_carries_keyword`、
  `test_load_tsp_tools_payload_has_no_keyword`（同一批输入，改前 payload 命中 2 处）。
- 修复：`test_tsp_payload_equals_raw_schema_minus_keyword_only` —— 11 个真实 gtsp 工具逐个
  「除该键外逐键相等」（期望值用测试侧**独立**实现的剥离器算，不复用被测函数），
  并断言 fixture 里命中的字段数 > 0（否则空遍历恒真）。
- 两侧同源（#334 / C-03②）：`test_validation_side_schema_equals_payload` ——
  校验侧 `get_remote_tool_parameters_schema` 与下发 payload 逐键相等，且两处都 0 命中。
- 本地工具：`test_local_tool_payloads_have_no_keyword` —— 55 个本地工具全遍历 0 命中，
  并断言遍历面里确实有整数字段（本地 schema 由 pydantic TypeAdapter 现造，本来就没有
  该关键字，所以必须补这条正向对照）。
- 校验语义：`test_strip_does_not_change_local_validation_verdicts` —— 同一批参数在
  「带关键字的原始 schema」与「剥离后的 payload」上判定一致（★严格整数校验在 gtsp 侧，
  本仓本来就不认这个关键字，见 `src/api/schema_validation.go`（TSP 仓））。
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from service.funcToolService import core as funcCore
from service.funcToolService import toolArgsValidation
from util import llmApiUtil

_REPO_ROOT = Path(__file__).resolve().parents[4]
_FIXTURE = _REPO_ROOT / "tests" / "fixtures" / "gtsp_tool_schema.json"

KEYWORD = "x-gtsp-strict-integer"

#: `OpenAIFunctionParameter` 的字段 —— payload 只由这四个键构成（其余键是 pydantic
#: 默认 `extra="ignore"` 丢掉的，例如 `input_schema` 里的 `$schema`），所以期望值也只比
#: 这四个。
_MODEL_FIELDS = ("type", "properties", "required", "additionalProperties")

#: 本地工具注册面（与 `test_tool_args_validation.py` 同口径，写死防抽样）。
#: #652：`create_task_folder` / `modify_task_folder` 进默认组 ⇒ 49 → 51（合 51+6=57）。
#: #665：console `config` 四工具（`config_ls` / `config_get` / `config_validate` /
#:   `config_test`）进默认组 ⇒ 51 → 55（合 55+6=61）。
#: #658：`list_jobs` / `claim_job` / `confirm_job` 进默认组 ⇒ 55 → 58（合 58+6=64）。
#: #661（T6）：`finish_action` 兼容壳删除 ⇒ 57 → 57（合 57+6=63）。
# 下线 `claim_job` ⇒ 56（合 56+6=62）。
DEFAULT_TOOL_COUNT = 56
CONTAINER_TOOL_COUNT = 6


# --------------------------------------------------------------------------- #
# 工具函数
# --------------------------------------------------------------------------- #


def _hits(node: Any, path: str = "") -> list[str]:
    """递归列出所有 `KEYWORD` 出现的位置路径（空列表 = 0 命中）。"""

    found: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            child = f"{path}.{key}" if path else key
            if key == KEYWORD:
                found.append(child)
            found.extend(_hits(value, child))
    elif isinstance(node, list):
        for index, value in enumerate(node):
            found.extend(_hits(value, f"{path}[{index}]"))
    return found


def _strip_by_hand(node: Any) -> Any:
    """测试侧**独立**的剥离实现：拿它算期望值，不复用被测函数（避免恒真）。"""

    if isinstance(node, dict):
        return {key: _strip_by_hand(value) for key, value in node.items() if key != KEYWORD}
    if isinstance(node, list):
        return [_strip_by_hand(item) for item in node]
    return node


@pytest.fixture(scope="module")
def gtsp_tools() -> list[dict[str, Any]]:
    payload = json.loads(_FIXTURE.read_text(encoding="utf-8"))
    tools = payload["tools"]
    assert isinstance(tools, list) and len(tools) == 11, len(tools)
    return tools


@pytest.fixture(scope="module")
def gtsp_schemas(gtsp_tools: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {tool["name"]: tool["input_schema"] for tool in gtsp_tools}


@pytest.fixture(autouse=True)
def _loaded_local_tools():
    """本地工具注册面（与 `test_tool_args_validation.py` 同一条装载路径）。"""

    funcCore.load_func_tools()
    funcCore.load_container_func_tools()
    toolArgsValidation.clear_schema_cache()
    yield
    toolArgsValidation.clear_schema_cache()


# --------------------------------------------------------------------------- #
# 缺陷复现的锚点：原始快照里这个关键字必须还在
# --------------------------------------------------------------------------- #


def test_fixture_raw_schema_carries_keyword(gtsp_schemas: dict[str, dict[str, Any]]) -> None:
    """正向对照：gtsp 原始 `input_schema` 里这个关键字**本来就有**（不是我们造的）。

    若哪天 gtsp 不再输出它，下面那些「payload 0 命中」的断言就恒真了 —— 这条会先红，
    提醒重新评估这组判据还有没有必要。
    """

    assert _hits(gtsp_schemas["read_file"]) == [
        f"properties.end_line.{KEYWORD}",
        f"properties.start_line.{KEYWORD}",
    ]
    all_hits = {name: _hits(schema) for name, schema in gtsp_schemas.items()}
    assert sum(len(v) for v in all_hits.values()) > 0, all_hits


# --------------------------------------------------------------------------- #
# 下发侧：payload 里 0 命中，且除该键外逐键相等
# --------------------------------------------------------------------------- #


def test_tsp_payload_equals_raw_schema_minus_keyword_only(
    gtsp_tools: list[dict[str, Any]],
) -> None:
    """11 个真实 gtsp 工具逐个比：payload == 原始 schema **只少**该关键字。

    改前读数：payload 里 `read_file` 命中 `['properties.end_line','properties.start_line']`
    （探针 `shared/596-证据-阿张/探针读数-改前基线2aad130c.txt`）。
    """

    keyword_fields_seen = 0
    for tool in gtsp_tools:
        name = tool["name"]
        raw = tool["input_schema"]

        payload = llmApiUtil.OpenAIFunctionParameter(**raw).model_dump()

        assert _hits(payload) == [], name
        assert set(payload) <= set(_MODEL_FIELDS), (name, sorted(payload))
        for field in _MODEL_FIELDS:
            if field not in raw:
                continue
            expected = _strip_by_hand(raw[field])
            assert payload[field] == expected, (name, field)
            keyword_fields_seen += len(_hits(raw[field]))

    # 正向对照：确实有字段带过这个关键字，循环不是在「谁都没有」的样本上空跑。
    assert keyword_fields_seen > 0


def test_load_tsp_tools_payload_has_no_keyword(gtsp_tools: list[dict[str, Any]]) -> None:
    """走真实装载路径 `TspAgentDriver._load_tsp_tools`：最终 payload 里 0 命中。"""

    from service.agentService.driver.tspDriver import TspAgentDriver

    driver: Any = SimpleNamespace(_tsp_tools={})
    TspAgentDriver._load_tsp_tools(
        driver,
        [
            SimpleNamespace(
                name=tool["name"],
                description=tool.get("description", ""),
                input_schema=tool["input_schema"],
            )
            for tool in gtsp_tools
        ],
    )
    assert sorted(driver._tsp_tools) == sorted(t["name"] for t in gtsp_tools)

    payload = driver._tsp_tools["read_file"].function.parameters.model_dump()
    assert _hits(payload) == []
    start_line = payload["properties"]["start_line"]
    assert start_line == {"description": start_line["description"], "type": ["integer", "null"]}


# --------------------------------------------------------------------------- #
# 校验侧与下发侧同源（#334 / C-03② 的等值判据不能被这次改动打破）
# --------------------------------------------------------------------------- #


def test_validation_side_schema_equals_payload(gtsp_tools: list[dict[str, Any]]) -> None:
    """校验侧取到的 schema == 下发给模型的 payload，且两处都 0 命中。

    剥的是 `OpenAIFunctionParameter.properties`（schema 的生成点）⇒ 两侧同源不变；
    若有人改去「只在下发侧过滤」，这条会红。
    """

    for tool in gtsp_tools:
        name = tool["name"]
        openai_tool = llmApiUtil.OpenAITool(
            function=llmApiUtil.OpenAIFunction(
                name=name,
                description=tool.get("description", ""),
                parameters=llmApiUtil.OpenAIFunctionParameter(**tool["input_schema"]),
            )
        )
        payload = openai_tool.function.parameters.model_dump()
        used_by_validation = toolArgsValidation.get_remote_tool_parameters_schema(
            name, openai_tool
        )

        assert used_by_validation == payload, name
        assert _hits(used_by_validation) == [], name


# --------------------------------------------------------------------------- #
# 本地工具：64 个全遍历 0 命中（配「确实有整数字段」的正向对照）
# --------------------------------------------------------------------------- #


def test_local_tool_payloads_have_no_keyword() -> None:
    """本地工具 64 个逐个看 payload：0 命中；并证明遍历面里确实存在整数字段。

    本地 schema 由 `funcToolType.get_function_metadata` 现造（pydantic TypeAdapter），
    本来就不产出 `x-` 扩展键 ⇒ 这条是**守卫**：将来谁往本地 schema 里塞校验用关键字，
    这里的 0 命中会先拦住，而不必等模型那头看不懂。
    """

    names = [tool.function.name for tool in funcCore.get_all_tools(include_container_tools=True)]
    assert len(names) == DEFAULT_TOOL_COUNT + CONTAINER_TOOL_COUNT == 62, names

    integer_fields: list[str] = []
    for name in names:
        func_tool = funcCore.get_func_tool(name)
        assert func_tool is not None, name
        payload = func_tool.to_openai_tool().function.parameters.model_dump()

        assert _hits(payload) == [], name
        for prop_name, prop in payload["properties"].items():
            declared = prop.get("type")
            types = declared if isinstance(declared, list) else [declared]
            if "integer" in types:
                integer_fields.append(f"{name}.{prop_name}")

    assert integer_fields, "遍历面里一个整数字段都没有 —— 这条判据会恒真"
    assert "get_dept_info.dept_id" in integer_fields


# --------------------------------------------------------------------------- #
# 校验语义不变：剥这个键不影响本地校验的判定
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "args",
    [
        {"path": "x"},  # 合法最小参数（正控：必须有能被放行的案例）
        {"path": "x", "start_line": 2},
        {"path": "x", "start_line": 2.0},
        {"path": "x", "start_line": "2"},  # 错类型 ⇒ 应被拦（正控）
        {"path": "x", "start_line": None},
        {"start_line": 1},  # 缺必填 path ⇒ 应被拦
    ],
)
def test_strip_does_not_change_local_validation_verdicts(
    args: dict[str, Any], gtsp_schemas: dict[str, dict[str, Any]]
) -> None:
    """同一批参数：原始 schema（带关键字）与剥离后 payload 的判定必须一致。

    本仓的 `jsonschema.Draft202012Validator` 不识别 `x-` 扩展键（无插件）⇒ 剥与不剥
    本地判定一致；**真正的严格整数校验在 gtsp 侧**，与本仓 schema 无关。
    """

    raw = gtsp_schemas["read_file"]
    payload = llmApiUtil.OpenAIFunctionParameter(**raw).model_dump()

    verdict_raw = toolArgsValidation.validate_tool_args("read_file", args, schema=raw)
    verdict_stripped = toolArgsValidation.validate_tool_args("read_file", args, schema=payload)

    assert (verdict_raw is None) == (verdict_stripped is None), (args, verdict_raw, verdict_stripped)
    if verdict_raw is not None:
        assert verdict_raw.get("error_code") == toolArgsValidation.INVALID_TOOL_ARGS
