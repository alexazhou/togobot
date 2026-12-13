# 任务视图改造（目录树 + 任务看板）— 技术方案（Step 2）

> **日期**：2026-12-13  
> **关联产品方案**：[step1_product.md](./step1_product.md)  
> **关联已有方案**：[Agent Task 系统 v3 技术方案](../2026-11-14-agent-task-system-v3/step2_technical.md)

---

## 1. 总体方案

在现有 Task v3 体系之上增量引入**任务文件夹（`TaskFolder`）**，不改动现有任务单棒接力状态机（`agent_task_stages`）与 8 个 `TaskStatus`：

```text
ConsolePage（view=tasks 时隐藏对话侧边栏，主区全宽）
  ├── 左侧：目录树（系统视图「全部任务 / 未归类」+ 团队自定义目录）
  │         └── 目录 CRUD + 接收看板卡片拖放归类
  └── 右侧：多列看板（默认 4 列 + 开关控制「已取消」第 5 列）
            └── 纯前端按 status 分列、排序、过滤与终态分批渲染
```

**三个核心技术原则**：
1. **复用现有数据与序列化**：`agent_tasks` 仅增一列可空 `folder_id`，存量任务自动为 `NULL`（归入「未归类」）；响应与 WS 推送直接复用模型 `to_json()`。
2. **复用实时推送链路**：任务归类变更复用现有 `TASK_CHANGED` 事件；仅新增一个 `TASK_FOLDER_CHANGED` 同步目录树变动。
3. **前端纯函数派生**：目录树构建、父目录子树聚合、活跃计数、8 状态分列与排序全部收口到纯函数层，切换目录与筛选零网络延迟。

---

## 2. 数据模型与迁移

新增数据库迁移 `assets/migrate/0030_add_task_folders.sql`：

1. **新增 `task_folders` 表（模型 `GtTaskFolder`）**
   - 字段：`team_id`、`name`、`parent_id`（可空，根级为 `NULL`），另继承 `DbModelBase` 自带 `id` / `created_at` / `updated_at`。
   - 索引：`(team_id, parent_id)`；同级目录统一按 `id ASC` 排序。
2. **扩展 `agent_tasks` 表（模型 `GtAgentTask`）**
   - 新增可空列 `folder_id` 及索引 `(team_id, folder_id)`。

---

## 3. 后端技术方案

严格遵守 `controller -> service -> dal -> model -> util` 四层架构：

1. **目录树服务（`taskFolderService` + `gtTaskFolderManager` + `taskFolderController`）**
   - 提供团队级目录的查询、创建、重命名/移动、删除能力，全部校验 `team_id` 隔离。
   - **约束校验**：目录最大深度 4 层；同一父目录下不允许重名；移动目录时校验防成环（不能移入自身或后代）与移动后子树不超深。
   - **级联删除（单事务原子执行）**：收集目标目录及所有后代子目录 ID、查询其下全部任务 ID，在同一事务内依次清理关联的 `agent_task_stages`、`agent_task_events`、`agent_tasks`（外部残留 `parent_id` 置 `NULL`）及 `task_folders`，不留孤儿数据。
2. **任务归类与 Agent 协同（`taskService` + `taskController` + `funcToolService`）**
   - 新增面向用户的任务归类入口：校验任务与目标目录同属一个 Team 后，仅更新 `folder_id`（不触碰状态与工作流），并复用 `_publish_task_changed` 广播 `TASK_CHANGED`。
   - Agent 侧新增目录查询工具 `list_task_folders`；`create_task` / `update_task` 增加可选 `folder_id` 参数，创建子任务未指定目录时默认继承父任务的 `folder_id`。
3. **WebSocket 同步（`constants.py` + `wsController.py`）**
   - 新增 `MessageBusTopic.TASK_FOLDER_CHANGED`（前端事件 `task_folder_changed`），目录新增/更新/删除后广播给在线客户端；删除事件携带被删目录 ID 与任务 ID 列表，供前端直接清理本地缓存。

---

## 4. 前端技术方案

1. **全宽布局切换（`ConsolePage.vue`）**
   - PC/桌面端当 `currentConsoleView === 'tasks'` 时隐藏 `ConsoleSidebarPanel`，将 `.workspace-grid` 切换为单列全宽，渲染新任务看板容器；切回 `chat` 时无缝恢复原对话列表与选中房间。
2. **数据缓存与实时同步（`runtimeStore.ts` + `eventNormalizer.ts`）**
   - 新增按 Team 隔离的目录缓存 `taskFoldersByTeam`，消费 `task_folder_changed` 更新目录树并在删除时同步移除对应目录与任务卡片。
   - 现有 `tasksByTeam` 与 `task_created` / `task_changed` 透传 `folder_id`，任务归类与状态流转自动响应。
3. **纯逻辑层（`frontend/src/utils/taskBoard.ts`）**
   - **构树与聚合**：从平铺目录构树、收集选中父目录的子树 ID 集合、计算各目录活跃任务数及主任务的子任务进度角标。
   - **状态分列与开关**：
     - 待开始（`TODO` / `PENDING`）、进行中（`IN_PROGRESS` / `ON_HOLD`）、检查中（`WAIT_REVIEW` / `REVIEWING`）、已完成（`DONE`）默认常驻；
     - 顶栏「显示已取消」开关开启时，在最右侧追加第 5 列「已取消」（`CANCELLED`）。
   - **列内排序与筛选**：按状态优先级与时间排序；支持目录 + 关键词 + 成员 + 优先级组合过滤。
4. **核心组件与交互**
   - **目录侧边栏**：展示系统视图 + 递归目录树；支持新建/重命名/移动/删除（删除前弹出危险确认框，提示将被永久删除的子目录数与任务数）；目录节点与「未归类」作为 HTML5 Drag & Drop 落点接收卡片归类。
   - **看板区与卡片**：单列保持最小可读宽度（约 `268px`），横向空间不足时出现横向滚动条，列内独立纵向滚动；终态列（已完成 / 已取消）默认渲染前 30 条 + 「加载更多」防卡顿；卡片点击仍复用现有 `AgentTaskDetailModal`（并在弹窗内补充「所属目录」选择器）。
   - **删除态兜底**：当前选中目录被删时自动回退到原父目录或「全部任务」；若详情弹窗正查看被删任务则自动关闭。

---

## 5. 验证重点

- **后端**：`0030` 迁移在空库/存量库幂等通过；目录深度/重名/防成环校验；级联删除单事务原子性（无残留 stages/events/tasks）与跨团队隔离。
- **前端**：`taskBoard.ts` 分列映射、排序、子树聚合与筛选单测；切换 `tasks` 视图隐藏对话栏、「显示已取消」开关显隐第 5 列、拖拽归类与删除目录二次确认交互验证。
