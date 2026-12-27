# 国际化（i18n）设计方案

> 状态：已落地 / 生效

## 1. 背景与目标

TogoSpace 支持多语言界面（当前内置简体中文 `zh-CN` 与英文 `en`，并保留扩展其他语言的能力）：

1. **后端**：负责持久化用户语言偏好、提供后端系统文案翻译与多语言实体原始数据透传。
2. **Web 前端（PC + Mobile）**：基于 `vue-i18n` 实现全部界面文案与实体展示字段的本地化与实时切换。
3. **TUI 前端**：已停止维护，不再单独演进 i18n 能力。

Web 实体（Team / Agent / Room / RoleTemplate 等）的多语言下放契约另见 [web_entity_contract.md](./web_entity_contract.md)。

## 2. 现行架构与文件组织

### 2.1 后端

| 路径 | 职责 |
|------|------|
| `src/util/i18nUtil.py` | 通用文案翻译 `t(key, **kwargs)` 与实体字段提取 `extract_i18n_str(i18n_dict, default, lang)` |
| `assets/i18n/zh-CN.json` | 后端默认中文文案（系统通知、建房欢迎语、私聊初始主题、托盘/状态文案等） |
| `assets/i18n/en.json` | 后端英文文案 |
| `src/util/configUtil/configTypes.py` | `SettingConfig.language: str = "zh-CN"`（持久化于 `STORAGE_ROOT/setting.json`，开发模式为 `dev_storage_root/setting.json`，打包/桌面模式为 `~/.togospace/setting.json`） |
| `src/controller/systemController.py` | `GET /system/status.json` 返回当前 `language` |
| `src/controller/settingController.py` | `POST /config/language.json` 校验并更新 `setting.language` |

### 2.2 Web 前端

| 路径 | 职责 |
|------|------|
| `frontend/src/i18n.ts` | `vue-i18n` 初始化、独立 `t()`、`supportedLocales`、`syncLanguageFromBackend()` |
| `frontend/src/locales/zh-CN.json` | Web 前端中文语言包 |
| `frontend/src/locales/en.json` | Web 前端英文语言包 |
| `frontend/src/utils/index.ts` | 实体多语言解析 `i18nText()` 与 `displayName()` |
| `frontend/src/main.ts` / `frontend/src/mobile/main.ts` | 应用启动时注册 `i18n` 插件并调用 `syncLanguageFromBackend()` |

## 3. 后端实现

### 3.1 `src/util/i18nUtil.py`

```python
DEFAULT_LANG = "zh-CN"

def t(key: str, **kwargs) -> str:
    """通用文案翻译，从 assets/i18n/{lang}.json 加载，缺省回退 zh-CN。"""

def extract_i18n_str(
    i18n_dict: dict | None,
    default: str | None = None,
    lang: str | None = None,
) -> str | None:
    """从 {lang: text} 结构提取指定语言的字符串，按 effective_lang -> zh-CN -> default 回退。"""
```

- 语言包按需从 `appPaths.ASSETS_DIR/i18n/{lang}.json` 加载并缓存于内存 `_i18n_cache`。
- 当前语言通过 `configUtil.get_language()` 读取（配置未加载时回退到 `DEFAULT_LANG = "zh-CN"`）。
- 占位符采用 Python `str.format(**kwargs)` 语法（`{key}`），与 `vue-i18n` 保持一致。

### 3.2 语言配置与接口

`src/util/configUtil/configTypes.py` 中 `SettingConfig` 定义：

```python
class SettingConfig(BaseModel):
    language: str = "zh-CN"  # 界面语言，默认中文
```

- `GET /system/status.json` 返回 `"language": configUtil.get_language()`。
- `POST /config/language.json` 接收 `{"language": "zh-CN" | "en"}`，经 `configService.validate_language(lang)` 校验后写入 `setting.json`。

## 4. Web 前端实现

### 4.1 `frontend/src/i18n.ts`

```typescript
import { createI18n } from 'vue-i18n';
import { getSystemStatus } from './api';
import zhCN from './locales/zh-CN.json';
import en from './locales/en.json';

export const supportedLocales = ['zh-CN', 'en'] as const;
export type AppLocale = (typeof supportedLocales)[number];

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN' as AppLocale,
  fallbackLocale: 'zh-CN' as AppLocale,
  messages: { 'zh-CN': zhCN, en },
});

export default i18n;

export function t(key: string, params?: Record<string, string | number>): string {
  return i18n.global.t(key, params ?? {}) as string;
}

export async function syncLanguageFromBackend(): Promise<void> {
  try {
    const data = await getSystemStatus();
    if (data.language && isAppLocale(data.language)) {
      i18n.global.locale.value = data.language;
    }
    setGlobalRequestErrorAutoDismiss(data.development_mode ? null : 5000);
  } catch {
    // silently fall back to default language
  }
}
```

### 4.2 语言同步与切换机制

1. **启动同步**：`frontend/src/main.ts`（桌面/PC 端）和 `frontend/src/mobile/main.ts`（移动端）在启动阶段调用 `syncLanguageFromBackend()`，从 `GET /system/status.json` 同步后端 `setting.json` 中的语言配置到 `i18n.global.locale.value`。
2. **用户切换**：用户在前端切换语言时，调用 `POST /config/language.json` 持久化到后端配置并更新 `i18n.global.locale.value`，所有组件和实体展示文案通过 Vue 响应式实时重渲染；刷新页面后由 `syncLanguageFromBackend()` 读回。

### 4.3 Web 前端不需要 i18n 的内容

i18n 只处理面向用户的自然语言文案。以下内容保持原始值，不写入 locale 文件，也不要通过 `t()` 渲染：

| 类型 | 示例 | 说明 |
|------|------|------|
| 模型、协议、厂商等稳定名称 | `GPT-5.4`、`gpt-5.4-mini`、`OpenAI`、`Anthropic`、`DashScope` | 产品名、协议名或用户配置的模型标识，应原样展示，方便和 API 文档、日志、配置文件对应 |
| API enum / 配置枚举值 | `minimal`、`low`、`medium`、`high`、`xhigh`、`none` | 会写入请求参数，展示时保持 API 原始值 |
| JSON key / path / header 名称 | `reasoning.effort`、`extra_body`、`X-Custom-Header`、`Authorization` | 配置结构或协议字段，不属于自然语言文案 |
| 用户或外部系统输入 | 用户填写的 Agent 名称、Room 名称、自定义模型名、自定义请求头 | 除非数据本身提供了 `i18n` 字段，否则前端不主动翻译 |
| 稳定业务标识 | `name`、`id`、`provider`、`protocol` | 用于引用、调试、持久化或接口联动，不随语言切换变化 |

实现约定：

1. 只对按钮、标题、提示、说明、错误消息等自然语言界面文案使用 `t()`。
2. 对模型名、API enum、JSON 字段、Header 名称等原始值，直接渲染原始字段。
3. 下拉选项如果写入的是 API enum，展示 label 默认也使用原始 enum 值，不额外增加翻译 key。
4. 配置编辑器中的可视化配置只翻译周边说明（如“启用思考”“思考强度”），实际写入 JSON 的 key 和 value 保持原样。

## 5. 新增语言扩展步骤

1. **后端语言包**：在 `assets/i18n/` 下新增 `<locale>.json`（参考 `zh-CN.json` 与 `en.json`），并在 `configService.validate_language` 中加入新语言代码。
2. **前端语言包**：在 `frontend/src/locales/` 下新增 `<locale>.json`。
3. **前端注册**：在 `frontend/src/i18n.ts` 的 `supportedLocales` 与 `messages` 中注册新语言，并在设置页语言选择器中添加选项。
4. **Preset 实体翻译**（可选）：在 `assets/preset/` 的各实体 `i18n` 字段中补充对应语言条目。
