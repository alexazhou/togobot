# Console 配置管理（`config` 命令组，Phase 1 只读版）— 开发任务表（Step 3）

> **日期**：2026-12-20  
> **关联文档**：[step1_product.md](./step1_product.md) · [step2_technical.md](./step2_technical.md)

---

## 1. 依赖关系与实施顺序

```text
T1 configService 只读查询、路径解析与脱敏底座
        │
        ├──► T2 校验与 LLM 测试逻辑下沉 + Controller 委托复用
        │             │
        │             ▼
        └────► T3 Console 只读命令接入（configTool + 注册表 + Help）
                      │
                      ▼
               T4 单元测试与 Console 集成测试
                      │
                      ▼
               T5 基线快照同步与全量回归验收
```

- **第一阶段（服务底座与逻辑复用）**：`T1` 先落地 `configService.py` 的分段映射、默认值比对、路径解析与脱敏；`T2` 将散落在三个 Controller 的校验与 LLM 测试逻辑下沉至 `configService` 并保持 HTTP 接口零回归。
- **第二阶段（Console 接入）**：`T3` 声明 4 个 `CONSOLE_ONLY` 工具并接入 `consoleRegistry` 与 `consoleTool` 帮助文档。
- **第三阶段（测试与验收）**：`T4` 补齐单测与 console 集成测试；`T5` 核对工具可见性基线 / `test_console_meta` 等既有测试并跑通全量 `./scripts/run_tests.sh`。

---

## 2. 开发任务拆分

| 编号 | 任务 | 涉及文件 / 模块 | 关键交付物 | 依赖 |
|------|------|----------------|------------|------|
| **T1** | `configService` 只读查询、路径解析与脱敏底座 | `src/service/configService.py` | 1. 基于 `SettingConfig.model_fields` 动态反射的分段映射（8 个独立对象/列表段 + 顶层标量 `general` 聚合视图，支持 `--section` 传分段名或顶层字段名）；<br>2. 自定义值 vs 默认值判定（与 `SettingConfig()` 及 `LlmProviderConfig` / `LlmModelConfig` 字段默认值比对，输出 `custom` / `default`）；<br>3. 路径词法解析与导航 `parse_config_path` / `resolve_config_path`（支持点号与 `models["glm-5.4"]` 单双引号下标及转义，非法语法与缺失路径抛结构化 `ConfigPathError`）；<br>4. 集中式敏感路径脱敏（`llm_providers[*].api_key`、`third_party_services.*.api_key`、`auth.token`、`extra_headers`）、复合对象递归脱敏与异常文本敏感值替换兜底 `sanitize_error_message`；<br>5. 预留 Phase 2 扩展结构（`READONLY_CONFIG_PATHS`、字段生效时机元数据、`setting` 入参抽象） | — |
| **T2** | 校验与 LLM 测试逻辑下沉及 Controller 委托复用 | `src/service/configService.py`、`src/controller/settingController.py`、`src/controller/thirdPartyController.py`、`src/controller/systemController.py` | 1. `configService` 实现细粒度校验函数（`validate_model_slot_refs`、`validate_language`、`validate_third_party_services`、`validate_network_bind`、`validate_auth_config`）与全量聚合校验 `validate_setting(setting)`（补齐重名检查、`max_resource_size_mb > 0` 与 Pydantic schema 校验，一次返回全部 `ConfigValidationIssue`）；<br>2. 将 `settingController._test_llm_service` 下沉为 `configService.test_llm_service`，并实现 `test_llm_target(setting, target)`（支持 `model@provider` 按最后一个 `@` 切分，以及 `llm_providers.<name>` 自动选首个启用模型、无启用模型报错）；<br>3. 三个 Controller 改为委托调用 `configService`，保持原有 HTTP 路由、入参、`error_code`、`error_desc` 与返回结构 100% 不变 | T1 |
| **T3** | Console 只读命令接入 | `src/service/funcToolService/configTool.py`、`src/service/funcToolService/tools.py`、`src/service/funcToolService/consoleRegistry.py`、`src/service/funcToolService/consoleTool.py` | 1. 新建 `configTool.py`，声明 `config_ls`（`--section` / `--json`）、`config_get`（`<path>`）、`config_validate`、`config_test`（`<target>`）四个 `ToolVisibility.CONSOLE_ONLY` 工具（均不触发 `self_interrupt`），格式化文本与 JSON 输出并映射标准错误码；<br>2. 在 `tools.py` 导入 `configTool` 触发 `@tool` 注册；<br>3. `consoleRegistry.RESOURCE_ORDER` 加入 `"config"`（排在 `"time"` 后、`"reload"` 前）；<br>4. 更新 `consoleTool._HELP_OVERLAY` 与 `console` 工具 docstring 资源列表 | T1, T2 |
| **T4** | 单元测试与 Console 集成测试 | `tests/unit/service/test_config_service.py`、`tests/unit/service/funcToolService/test_console_config.py` | 补齐 `configService` 路径解析、默认/自定义判定、脱敏与异常兜底、全量校验、LLM 测试 Mock 单测，以及经由 `console()` 入口的端到端只读命令、help 与错误码测试 | T3 |
| **T5** | 基线快照同步与全量回归验收 | `tests/unit/` 相关基线/元数据测试（如 `test_tool_visibility_baseline.py`、`test_console_meta.py`、`tests/fixtures/tool_schema_snapshot.json`） | 按需同步工具可见性基线与 schema 快照（确认 `config_*` 为 `CONSOLE_ONLY`，不膨胀顶层 tool schema）；运行 `./scripts/run_tests.sh` 全量通过，确认 HTTP 配置接口与设置页相关测试无回归 | T4 |

---

## 3. 复用说明

1. **数据模型与默认值来源**：直接复用 `util.configUtil.configTypes` 中的 `SettingConfig`、`LlmProviderConfig`、`LlmModelConfig` 等 Pydantic 模型及 `configUtil.get_app_config().setting`，不新造配置数据结构，不改动 `util/configUtil/core.py`。
2. **既有业务校验与测试逻辑**：将 `settingController.validate_model_slot_refs`、`_test_llm_service`、`_SUPPORTED_LANGUAGES`，`thirdPartyController` 的三方服务密钥校验，以及 `systemController` 的 `bind_host`/`bind_port` 和 `auth` 校验下沉至 `configService`，HTTP Controller 与 Console 共用同一套实现，避免双份逻辑漂移。
3. **Console 命令框架**：复用 `@tool(visibility=ToolVisibility.CONSOLE_ONLY, console=ConsoleCommand(...))` 声明式注册、`consoleRegistry` 命令表与 help 派生机制、以及 `consoleParsing` 选项与错误码体系，不新增硬分派解析器。

---

## 4. 测试检查清单

### 4.1 单元测试（`./scripts/run_tests.sh tests/unit/service/test_config_service.py`）
- [ ] **分段映射与反射**：`list_config` 覆盖 `SettingConfig.model_fields` 全部字段；`--section` 支持对象/列表段名、`general` 及具体顶层标量字段名；未知分段返回 `unknown_config_section` 并附合法分段列表。
- [ ] **自定义 vs 默认值判定**：未修改字段标 `default`，偏离默认值字段标 `custom`；列表项必填字段（`name`/`type`/`protocol`/`api_key`）标 `custom`，可选字段（`enable`/`enabled`/`input`/`temperature`/`context_config` 等）与子模型默认值比对准确。
- [ ] **路径解析器**：常规点号路径、单/双引号下标路径（`llm_providers.default.models["glm-5.4"].protocol`、`llm_providers['my.prov'].urls.openai`）、引号转义均正确解析；空路径、连续点号、未闭合括号/引号返回 `invalid_config_path`；未知字段或不存在的供应商/模型返回 `config_path_not_found`。
- [ ] **脱敏与防泄露**：`config ls`（文本与 `--json`）、`config get`（直接取密钥、取父级 provider/model/auth/third_party_services 对象）均不泄露 `api_key`、`auth.token`、`extra_headers` 明文；`sanitize_error_message` 在异常包含真实密钥时替换为 `***`。
- [ ] **全量校验**：合法配置返回 `valid=True` 且 `issues=[]`；非法模型槽位引用、重名供应商/模型、启用三方服务缺 key、非法端口/空 host、非法 language、启用 auth 缺 token、`max_resource_size_mb <= 0` 均可检出并在单次调用中汇总返回全部问题。
- [ ] **LLM 测试**：Mock `llmApiUtil.send_request_stream`，验证 `model@provider` 成功返回耗时与预览、失败返回脱敏错误；`llm_providers.<name>` 自动选用首个启用模型；无启用模型返回 `no_enabled_model`；非法目标格式返回 `invalid_test_target`。

### 4.2 Console 集成与基线测试（`./scripts/run_tests.sh tests/unit/service/funcToolService/`）
- [ ] **Console 路由与输出（`test_console_config.py`）**：通过 `console("config ls")`、`console("config ls --section llm_providers --json")`、`console("config get ...")`、`console("config validate")`、`console("config test ...")` 验证完整调用链、错误码与脱敏输出。
- [ ] **Help 与自中断**：`help` 摘要包含 `config`；`help config` 与 `config get --help` 正确渲染；所有 `config` 命令的 `console_triggers_self_interrupt` 均为 `False`。
- [ ] **只读不变性**：执行全部 `config` 命令前后，`setting.json` 文件内容与内存 `AppConfig.setting` 均无任何变更。
- [ ] **元数据与基线测试**：既有 `test_console_meta`、`test_console_usability_pack`、`test_tool_visibility_baseline`、`test_tool_schema_snapshot` 全部通过。

### 4.3 Controller 复用与全量回归
- [ ] 既有 `settingController`、`thirdPartyController`、`systemController` 相关单测/集成测试全部通过，HTTP 接口无任何行为变化。
- [ ] 运行 `./scripts/run_tests.sh` 全量通过（unit + integration + lifecycle）。
