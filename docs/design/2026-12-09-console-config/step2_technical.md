# Console 配置管理（`config` 命令组，Phase 1 只读版） - 技术文档

> **里程碑**：规划中（Phase 1 只读版）  
> **关联文档**：[产品文档（step1_product.md）](./step1_product.md)

## 1. 架构概览与分层边界

### 1.1 四层架构约束

遵循项目 `controller -> service -> dal -> model -> util` 四层依赖规则：

- 当前配置校验与 LLM 测试逻辑分散在 `controller` 层（`settingController.py`、`thirdPartyController.py`、`systemController.py`）。`funcToolService` 位于 `service` 层，**不得反向 import `controller`**。
- 因此新建 `src/service/configService.py` 作为系统配置的统一业务层，承接只读查询、脱敏、路径解析、全量校验与 LLM 连通性测试；各 `controller` 委托调用 `configService`，保证 HTTP 接口行为与返回结构零变更。

```mermaid
flowchart TD
    HTTP["HTTP Controllers\n(settingController / thirdPartyController / systemController)"]
    Console["funcToolService\n(consoleTool -> consoleRegistry -> configTools)"]
    ConfigSvc["service/configService.py\n(查询 / 脱敏 / 路径解析 / 校验 / LLM 测试)"]
    ConfigUtil["util/configUtil\n(AppConfig / SettingConfig)"]
    LlmUtil["service/llmService + util/llmApiUtil\n(get_provider_url / probe 请求)"]

    HTTP --> ConfigSvc
    Console --> ConfigSvc
    ConfigSvc --> ConfigUtil
    ConfigSvc --> LlmUtil
```

### 1.2 模块划分

| 模块 | 职责 | 改动类型 |
|------|------|---------|
| `src/service/configService.py` | 核心配置服务：分段与字段映射、自定义/默认判定、路径解析器、敏感字段脱敏、全量校验、LLM 连通性测试 | 新增 |
| `src/service/funcToolService/configTool.py` | 声明 `config_ls` / `config_get` / `config_validate` / `config_test` 四个 `@tool(visibility=CONSOLE_ONLY, console=ConsoleCommand(...))`，由 `tools.py` 导入触发注册 | 新增 |
| `src/service/funcToolService/consoleRegistry.py` | 将 `"config"` 加入 `RESOURCE_ORDER` 固定 help 摘要顺序 | 增量修改 |
| `src/service/funcToolService/consoleTool.py` | 补充 `_HELP_OVERLAY` 命令级说明与 docstring 中的资源清单 | 增量修改 |
| `src/controller/settingController.py` | `validate_model_slot_refs`、`_test_llm_service`、`_SUPPORTED_LANGUAGES` 下沉至 `configService`，原处委托调用 | 重构复用 |
| `src/controller/thirdPartyController.py` | 三方服务启用态 API Key 校验下沉至 `configService`，原处委托调用 | 重构复用 |
| `src/controller/systemController.py` | `bind_host` / `bind_port` 与 `auth` 校验下沉至 `configService`，原处委托调用 | 重构复用 |

---

## 2. 配置模型与分段映射

完全对齐 `SettingConfig`（`src/util/configUtil/configTypes.py`）的顶层字段与结构，不另造映射层。

### 2.1 顶层分段与字段清单

| 分段名（`--section`） | 类型 | 对应 `SettingConfig` 字段 | 备注 |
|----------------------|------|--------------------------|------|
| `llm_providers` | list[object] | `llm_providers` | 列表项按 `name` 定位；子列表 `models` 按 `name` 定位 |
| `default_models` | object | `default_models` | `primary` / `lite` / `vision` / `advanced` |
| `context_config` | object | `context_config` | `context_window_tokens` / `reserve_output_tokens` / `compact_trigger_ratio` / `compact_summary_max_tokens` |
| `availability_config` | object | `availability_config` | `retry_count` |
| `third_party_services` | object | `third_party_services` | `default_service.search`、`deepseek.{enabled,api_key}`、`xiaomi_mimo.{enabled,api_key}` |
| `auth` | object | `auth` | `enabled`、`token` |
| `demo_mode` | object | `demo_mode` | `enabled`、`freeze_data`、`hide_sensitive_info` |
| `dev` | object | `dev` | `latest_release` |
| `general`（顶层标量聚合视图） | scalars | `version`、`language`、`bind_host`、`bind_port`、`auto_check_update`、`auto_vision_fallback`、`default_room_max_rounds`、`max_resource_size_mb`、`light_theme`、`dark_theme`、`db_path`、`workspace_root`、`development_mode` | `config ls` 展示顶层标量项；`--section` 同时支持传具体顶层字段名（如 `--section language`）或 `general` |

> **约束**：若后续 `SettingConfig` 新增顶层字段，`configService` 通过 `SettingConfig.model_fields` 动态反射覆盖，确保不会漏字段；任何未归入独立对象/列表分段的标量字段自动归入顶层标量展示。

### 2.2 自定义值 vs 系统默认值的判定

采用「**当前生效值是否偏离系统默认值**」口径，不额外读取磁盘原始 JSON（也避免受 `_save_setting_to_file()` 的 `exclude_defaults=True` 裁剪与模板预填影响）：

1. **顶层字段与嵌套对象**：将当前内存中的 `setting`（`configUtil.get_app_config().setting`）与默认实例 `SettingConfig()` 逐字段比对：
   - `effective_value != default_value` → `source = "custom"`（已自定义）；
   - `effective_value == default_value` → `source = "default"`（系统默认值）。
2. **列表项（`llm_providers` / `models`）**：
   - 无默认值的必填字段（如 `name`、`type`、`protocol`、`api_key`）统一标为 `source = "custom"`；
   - 有默认值的可选字段（如 `enable`、`enabled`、`input`、`temperature`、`extra_params`、`extra_headers`、`context_config`、`thinking_default`）与对应模型字段默认值（`LlmProviderConfig.model_fields` / `LlmModelConfig.model_fields`）比对，相等为 `"default"`，不等为 `"custom"`。

---

## 3. 路径解析器设计

### 3.1 路径语法

配置路径直接映射 `setting.json` 的结构，支持两类段（segment）：

1. **点号段**：`foo.bar.baz`（适用于不含 `.`、`[`、`]` 的字段名或列表项名称）。
2. **下标段**：`models["glm-5.4"]` 或 `models['glm-5.4']`（用于名称中包含 `.`、空格或特殊字符的列表项或字典键）。

合法示例：

- `default_models.primary`
- `language`
- `llm_providers.default.urls.openai`
- `llm_providers.default.models["glm-5.4"].protocol`
- `llm_providers["my.provider"].models["claude-3.5-sonnet"].context_config.context_window_tokens`
- `third_party_services.deepseek.api_key`

### 3.2 解析与导航算法

```python
@dataclass(frozen=True)
class PathSegment:
    key: str
    quoted: bool = False
```

1. **词法解析 `parse_config_path(path: str) -> list[PathSegment]`**：
   - 空路径、连续点号（`a..b`）、首尾点号（`.a` / `a.`）、未闭合括号或引号 → 抛出 `ConfigPathError(code="invalid_config_path")`。
   - 支持双引号与单引号内部转义（`\"`、`\'`、`\\`）。
2. **逐层导航 `resolve_config_path(setting, segments)`**：
   - 当前节点为 `BaseModel`：按 `model_fields` 查找 `seg.key`，不存在则抛出 `ConfigPathError(code="config_path_not_found")`。
   - 当前节点为 `dict`：按 `seg.key` 查键；若为 `urls` / `extra_params` / `extra_headers` 等字典，不存在则报 `config_path_not_found`。
   - 当前节点为 `list`（仅 `llm_providers` 与 `models`）：按元素 `item.name == seg.key` 精确匹配；找不到时在错误信息中提示可用名称列表（不包含敏感值）。
   - 当前节点为标量但路径仍有剩余段：报 `config_path_not_found`。

---

## 4. 敏感字段脱敏与防泄露

### 4.1 敏感路径清单

集中维护在 `configService.py` 中，作为唯一脱敏来源：

| 匹配路径模式 | 脱敏规则（文本模式） | 脱敏规则（`--json` 模式） |
|-------------|---------------------|--------------------------|
| `llm_providers[*].api_key` | 非空显示 `<已设置>`，空显示 `<未设置>` | `{"sensitive": true, "is_set": bool}` |
| `third_party_services.deepseek.api_key` | 非空显示 `<已设置>`，空显示 `<未设置>` | `{"sensitive": true, "is_set": bool}` |
| `third_party_services.xiaomi_mimo.api_key` | 非空显示 `<已设置>`，空显示 `<未设置>` | `{"sensitive": true, "is_set": bool}` |
| `auth.token` | 非空显示 `<已设置>`，空显示 `<未设置>` | `{"sensitive": true, "is_set": bool}` |
| `llm_providers[*].models[*].extra_headers` | 非空显示 `<已设置（N 项：Key1, Key2）>`，空显示 `<未设置>` | `{"sensitive": true, "is_set": bool, "keys": [...]}` |
| `llm_providers[*].models[*].extra_headers.<key>` | 非空显示 `<已设置>` | `{"sensitive": true, "is_set": true}` |

### 4.2 输出与异常兜底脱敏

- **对象级脱敏**：`config get llm_providers.default` 或 `config ls --json` 返回复合对象时，递归对其内部全部敏感路径执行脱敏，确保查询父节点不会顺带吐出子节点密钥。
- **异常文本脱敏**：`config test` 捕获网络/SDK 异常时，先收集当前配置中所有非空敏感值（长度 ≥ 6），对错误消息做子串替换为 `***` 后再返回与写日志，防止第三方 SDK 将 `api_key` 或 `Authorization` 头拼进异常字符串。

---

## 5. 校验与 LLM 测试逻辑下沉

### 5.1 统一校验 `configService.validate_setting(setting: SettingConfig)`

返回结构化问题列表 `list[ConfigValidationIssue]`（每项包含 `path`、`code`、`message`），收集**全部**问题而非遇错即停，便于调用方一次看全：

| 校验项 | 复用来源 | 规则说明 |
|--------|---------|---------|
| 模型基础 schema | `SettingConfig.model_validate` | 字段类型、数值范围（如 `retry_count` 0..20、`compact_trigger_ratio` 0..1、`extra_params` 保留字禁止覆盖、`workspace_root` 非 null） |
| 供应商与模型重名检查 | 新增通用一致性校验 | `llm_providers` 中 `name` 不重复；同一供应商下 `models` 中 `name` 不重复 |
| 默认模型槽位引用 | 下沉自 `settingController.validate_model_slot_refs` | `default_models.{primary,lite,vision,advanced}` 非空时，必须匹配 `llm_providers` 中存在的 `模型名@供应商名` |
| 语言枚举 | 下沉自 `settingController._SUPPORTED_LANGUAGES` | `language` 必须属于 `{"zh-CN", "en"}` |
| 三方搜索服务密钥 | 下沉自 `thirdPartyController.ThirdPartyServicesConfigHandler` | `deepseek.enabled` 或 `xiaomi_mimo.enabled` 为 `True` 时，对应 `api_key.strip()` 非空 |
| 监听地址与端口 | 下沉自 `systemController.UpdateConfigHandler` | `bind_host.strip()` 非空；`bind_port` 为 `1..65535` 整数 |
| 访问认证口令 | 下沉自 `systemController.AuthSettingHandler` | `auth.enabled` 为 `True` 时，`auth.token.strip()` 非空 |
| 资源大小上限 | 对齐 `SettingConfig` 注释约定 | `max_resource_size_mb > 0` |

**Controller 复用方式**：

- `settingController`、`thirdPartyController`、`systemController` 的原有 POST 接口改为调用 `configService` 中对应的细粒度校验函数（如 `validate_model_slot_refs`、`validate_third_party_services`、`validate_network_bind`、`validate_auth_config`、`validate_language`），保持原有 `error_code` 与 `error_desc` 完全一致，设置页既有测试零修改通过。

### 5.2 统一 LLM 测试 `configService.test_llm_service(...)`

1. 将 `settingController._test_llm_service(provider, model, protocol)` 原样下沉至 `configService.test_llm_service`，`LlmTestHandler` 改为直接调用它。
2. `config test <target>` 的目标解析规则：
   - **形态 A：`<模型名>@<供应商名>`**（按最后一个 `@` 切分，兼容模型名中可能含 `@`）：
     - 查找 `setting.find_provider(provider_name)` → 找不到报 `provider_not_found`；
     - 查找 `provider.find_model(model_name)` → 找不到报 `model_not_found`；
     - 调用 `test_llm_service(provider, model, model.protocol.value)`。
   - **形态 B：`llm_providers.<供应商名>` 或 `llm_providers["<供应商名>"]`**：
     - 通过路径解析器定位到对应 `LlmProviderConfig`；
     - 选取该供应商下第一个 `model.enabled == True` 的模型；
     - 若无启用模型，返回 `no_enabled_model`，提示「该供应商下没有启用的模型，请改用 `config test <模型名>@<供应商名>` 指定模型」。
   - 其他格式返回 `invalid_test_target`，提示两种合法写法。
3. **返回内容**：
   - 成功：`success=True`，包含 `provider`、`model`、`protocol`、`duration_ms`、`response_preview`（脱敏且截断）、`usage`、`auto_selected_model`（形态 B 时标明选用的模型）。
   - 失败：`success=False`，`error_code="llm_test_failed"`，`message`（经敏感值兜底脱敏后的失败原因，与设置页 `LlmTestHandler` 口径一致）。

---

## 6. Console 命令接入设计

### 6.1 声明式工具注册

在 `src/service/funcToolService/configTool.py` 中声明 4 个 `ToolVisibility.CONSOLE_ONLY` 工具（在 `tools.py` 导入触发 `@tool` 注册），自动接入 `consoleRegistry`（不写硬分派分支，不触发 `self_interrupt`）：

| 命令 | 工具函数 | 参数与选项 | 说明 |
|------|---------|-----------|------|
| `config ls` | `config_ls` | `--section <str>`（可选）、`--json`（bool，alias `json`） | 列出全部或指定分段的生效配置，标注 `[custom]` / `[default]` |
| `config get <path>` | `config_get` | 位置参数 `path: str` | 查询单个配置路径的生效值与来源（`custom` / `default`） |
| `config validate` | `config_validate` | 无参数 | 检查当前已保存配置的合法性，返回 `valid: bool` 与 `issues: list` |
| `config test <target>` | `config_test` | 位置参数 `target: str` | 测试指定模型或供应商的 LLM 连通性 |

注册表与帮助文档集成：

- `consoleRegistry.RESOURCE_ORDER` 中加入 `"config"`（放在 `"time"` 之后、`"reload"` 之前）。
- `consoleTool._HELP_OVERLAY` 为 `config get` / `config test` 补充简短用法提示（含点号名称用 `models["..."]`、`test` 的两种目标形态）。
- 更新 `console` 工具 docstring 中的资源名列表，补上 `config(系统配置)`。

### 6.2 输出格式设计

- **`config ls`（默认文本输出）**：按 `setting.json` 顶层分段分组，每行展示 `<路径> = <脱敏值>  [custom|default]`；列表型分段（`llm_providers`）按供应商与模型缩进展开，清晰可读。
- **`config ls --json`**：返回结构化 JSON，包含 `sections`（每项含 `value` 与 `source: "custom" | "default"`，敏感字段为脱敏对象），便于程序化解析。
- **`config get <path>`**：返回 `path`、`value`（已脱敏）、`source`（`"custom"` 或 `"default"`），复合对象同样递归脱敏。
- **错误码规范**：
  - `unknown_config_section`：`--section` 传入不存在的分段名（附合法分段列表）
  - `invalid_config_path`：路径语法非法
  - `config_path_not_found`：路径不存在
  - `provider_not_found` / `model_not_found` / `no_enabled_model` / `invalid_test_target` / `llm_test_failed`：`config test` 相关错误

---

## 7. Phase 2 扩展预留设计

Phase 1 在结构上为 Phase 2（读写与草稿版）留好清晰扩展点，避免后续推翻重来：

1. **自定义只读清单**：在 `configService` 中预留 `READONLY_CONFIG_PATHS: tuple[str, ...]`（如默认包含 `("version",)`，支持扩展为可配置路径模式列表），Phase 2 写入路径统一校验该清单，同时校验 `configUtil.get_app_config().setting.demo_mode.read_only`。
2. **字段元数据注册表**：`configService` 的字段描述结构预留 `effective_timing` 字段（枚举：`immediate` / `next_use` / `reload_required` / `restart_required`），Phase 2 `config save` 直接按改动路径汇总需 `reload` 或需重启后端的字段。
3. **草稿层抽象**：Phase 1 所有查询/校验/测试函数均接受 `setting: SettingConfig` 作为入参（默认取当前已保存配置），Phase 2 只需叠加 Agent 隔离的补丁草稿（`apply_draft_patch(base_setting, draft_patch)`），即可无痛为 `ls` / `get` / `validate` / `test` 统一挂上 `--draft` 开关。
4. **批量写入与密钥文件**：Phase 2 `config set` 批量输入直接复用 `ConsoleCommand(payload=True)` 的 `--from payload` 约定；密钥设置通过独立 `--from-file` 通道读入后走同一敏感路径判定拦截明文直传。

---

## 8. 测试策略

遵循项目测试分层规范，Phase 1 测试全部落在 `tests/unit` 与 `tests/integration`（无需真实外网 LLM）：

1. **单元测试（`tests/unit/test_config_service.py`）**：
   - 路径解析器：常规点号、双引号/单引号下标（`models["glm-5.4"]`）、转义字符、非法语法（`a..b`、未闭合括号）、不存在路径。
   - 自定义 vs 默认判定：修改部分字段后，`custom` 与 `default` 标注准确；列表项必填字段标 `custom`，可选字段与默认值比对无误。
   - 敏感脱敏：全量 `ls`、单点 `get`、父对象 `get`、`--json`、异常消息兜底替换，断言输出中**绝不出现**真实密钥或 `extra_headers` 值。
   - 校验逻辑：合法配置通过；非法模型槽位、重复供应商/模型名、启用三方服务无 key、非法端口、非法语言、启用 auth 无 token、非法 `max_resource_size_mb` 均被检出且返回多条问题。
   - `config test`：Mock `llmApiUtil.send_request_stream`，覆盖 `model@provider` 成功/失败、`llm_providers.<name>` 自动选首个启用模型、无启用模型报错、异常消息脱敏。
2. **Console 集成与元数据测试（`tests/unit/test_console_config.py` + 既有 `test_console_meta`）**：
   - 验证 `config ls` / `get` / `validate` / `test` 经由 `console` 入口的完整路由、参数解析、`--help` 生成、不触发 `self_interrupt`。
   - 确认新增工具后既有 `test_console_meta` / `test_console_usability_pack` 与 controller 相关测试全部通过，HTTP 接口无回归。
