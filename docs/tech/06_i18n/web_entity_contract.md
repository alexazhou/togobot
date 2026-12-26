# Web 实体 i18n 下放前端方案

> 状态：已落地 / 生效
> 适用范围：Web 前端消费的实体数据
> 非目标：历史消息发送者展示名快照

## 1. 背景与原则

仓库中 `GtTeam` / `GtAgent` / `GtRoom` / `GtRoleTemplate` 等实体均持有原始 `i18n` 字段，Preset 导入流程会将原始多语言数据写入数据库。

为避免后端承担 Web 展示层的语言选择职责，本仓库实行 **Web 实体 i18n 下放前端** 契约：

1. **稳定标识与展示字段分离**：`name` 是稳定业务标识，不参与翻译；展示名称、房间初始主题、部门名称/职责等从 `i18n` 解析。模型名、协议名、厂商名、API enum、JSON key、Header 名称等同样保持原始值。
2. **后端只传原始数据**：Web API 与 WebSocket 运行态快照直接返回实体稳定业务字段与原始 `i18n` 字典，不在 Controller 层根据 `setting.language` 预解析 Web 展示字段。
3. **前端统一解析**：前端通过统一 helper 基于当前 `vue-i18n` locale 实时解析展示文案，切换语言后本地响应式重渲染，无需重新请求接口。
4. **后端自产生文案保留后端翻译**：系统通知、建房欢迎语、私聊初始主题、Agent 工具内部提示语、托盘文案等后端自身生成的文本继续通过 `i18nUtil` 在后端处理。

## 2. 数据模型约定

### 2.1 统一的 i18n 结构

实体中的 `i18n` 使用两层字典结构：

```json
{
  "display_name": {
    "zh-CN": "默认团队",
    "en": "Default Team"
  },
  "initial_topic": {
    "zh-CN": "这里是默认房间",
    "en": "This is the default room"
  }
}
```

- 第一层 key：业务字段名（如 `display_name`、`initial_topic`、`dept_name`、`responsibility`）
- 第二层 key：语言代码（如 `zh-CN`、`en`）
- value：对应语言文本

### 2.2 字段归属规则

| 字段 | 归属 | 说明 |
|------|------|------|
| `name` | 稳定业务字段 | 不翻译，不随语言切换变化 |
| `i18n.display_name` | 展示字段 | 用于前端展示名称 |
| `initial_topic` | 业务兜底字段 | 兼容旧数据或无 `i18n` 的用户自建房间 |
| `i18n.initial_topic` | 展示字段 | 用于前端按语言展示房间介绍 |
| `i18n.dept_name` | 展示字段 | 部门显示名 |
| `i18n.responsibility` | 展示字段 | 部门职责文案 |

## 3. 接口契约

### 3.1 Team / Agent / Room / RoleTemplate

Web 前端消费的实体接口返回稳定字段与原始 `i18n`：

```json
{
  "id": 1,
  "name": "default_team",
  "i18n": {
    "display_name": {
      "zh-CN": "默认团队",
      "en": "Default Team"
    }
  }
}
```

### 3.2 Room 示例

```json
{
  "id": 10,
  "team_id": 1,
  "name": "general",
  "type": "GROUP",
  "initial_topic": "这里是默认房间",
  "max_turns": 100,
  "agent_ids": [1, 2],
  "biz_id": null,
  "tags": [],
  "i18n": {
    "display_name": {
      "zh-CN": "大厅",
      "en": "General"
    },
    "initial_topic": {
      "zh-CN": "这里是默认房间",
      "en": "This is the default room"
    }
  }
}
```

`initial_topic` 保留作为旧数据及无 `i18n` 数据的业务兜底字段，前端展示时优先读 `i18n.initial_topic`。

### 3.3 WebSocket / runtime 快照

实时事件与运行态快照同样携带稳定字段与原始 `i18n`（如 `gt_room.i18n`、`current_turn_agent.i18n` 等），由前端事件归一化层透传。

## 4. 现行实现

### 4.1 后端边界

- `src/controller/` 已不再调用 `extract_i18n_str`，Web API 直接返回实体的稳定字段与原始 `i18n` 数据。
- `src/util/i18nUtil.py` 中的 `t()` 与 `extract_i18n_str()` 仅用于后端内部场景：
  - 系统消息与欢迎语生成（`src/service/roomService/chatRoom.py`、`src/service/roomService/core.py`）
  - Preset 导入时生成业务兜底字段（`src/service/presetService.py`）
  - Agent 工具输出与统计汇总的后端文本展示（`src/service/funcToolService/tools.py`、`src/service/tokenUsageService.py`、`src/model/dbModel/gtAgent.py`、`src/model/dbModel/gtRoleTemplate.py`）

### 4.2 前端类型层

`frontend/src/types/index.ts` 定义统一的多语言类型：

```ts
export type I18nText = Record<string, string>;
export type EntityI18n = Record<string, I18nText>;
```

Team / Agent / Room / RoleTemplate / DeptTreeNode 等实体类型均携带 `i18n: EntityI18n`（或可选 `EntityI18n`）。

### 4.3 前端解析 Helper

`frontend/src/utils/index.ts` 提供统一解析方法，按 `当前 locale -> zh-CN -> fallback` 顺序回退：

```ts
export function i18nText(i18nData: EntityI18n, field: string, fallback: string): string {
  const locale = i18n.global.locale.value;
  const textMap = i18nData[field];
  return textMap?.[locale]?.trim()
    || textMap?.['zh-CN']?.trim()
    || fallback;
}

export function displayName(entity: { name: string; i18n: EntityI18n }): string {
  return i18nText(entity.i18n, 'display_name', entity.name);
}
```

### 4.4 前端归一化层

- **HTTP API 归一化**：位于 `frontend/src/api/normalizers/`（按领域拆分：`agent.ts`、`room.ts`、`team.ts`、`task.ts`、`common.ts` 等），统一透传并归一化各实体的 `i18n` 字段。
- **实时事件归一化**：位于 `frontend/src/realtime/eventNormalizer.ts`，透传运行态实体快照中的 `i18n`。

### 4.5 Special Agent 规则

`SYSTEM` / `OPERATOR` 等特殊成员不属于用户配置实体，Web 前端直接通过前端 locale key 翻译展示，不依赖后端实体 `i18n`。

## 5. 已知取舍

1. **保留 `initial_topic`**：`initial_topic` 既是展示内容，也是无 `i18n` 房间与旧数据的业务兜底字段，因此继续保留在实体结构中。
2. **不包含历史消息发送者快照**：历史消息发送者展示名是否随当前语言切换或固化为发送时快照属于独立问题，不在本契约覆盖范围内。
