# 任务视图改造（目录树 + 任务看板）— 开发任务表（Step 3）

> **日期**：2026-12-13  
> **关联文档**：[step1_product.md](./step1_product.md) · [step2_technical.md](./step2_technical.md)

---

## 1. 依赖关系与实施顺序

```text
T1 模型与迁移 ──► T2 目录树 DAL/Service ──► T3 接口与 WS 广播 ──► T4 Agent 工具协同
                                                │
                                                ▼
                                         T5 前端 API/Store 与纯逻辑层
                                           ├──► T6 左侧目录树组件
                                           └──► T7 右侧看板与详情目录选择
                                                     │
                                                     ▼
                                              T8 ConsolePage 集成、i18n 与清理
```

- **Phase 1（后端底座）**：`T1` → `T2` → `T3` → `T4` 按序推进，完成后可独立跑通后端单测与生命周期迁移测试。
- **Phase 2（前端数据与纯逻辑）**：`T5` 依赖 `T3` 接口与 WS 事件契约，完成后 `T6`（目录侧边栏）与 `T7`（看板与卡片）可并行开发。
- **Phase 3（集成收尾）**：`T8` 在 `ConsolePage.vue` 接入全宽任务视图、补齐中英文 i18n 并执行前后端测试验收。

---

## 2. 开发任务拆分

| 编号 | 任务 | 涉及文件 / 模块 | 关键交付物 | 依赖 |
|------|------|----------------|------------|------|
| **T1** | 数据模型与 SQL 迁移 | `assets/migrate/0030_add_task_folders.sql`、`src/model/dbModel/gtTaskFolder.py`、`src/model/dbModel/gtAgentTask.py` | 新增 `task_folders` 表（`team_id` / `name` / `parent_id`）及索引；`agent_tasks` 新增可空 `folder_id` 及索引；`GtAgentTask` 自动序列化包含 `folder_id` | — |
| **T2** | 目录树 DAL/Service 与任务归类服务 | `src/dal/db/gtTaskFolderManager.py`、`src/dal/db/gtAgentTaskManager.py`、`src/dal/db/gtAgentTaskStageManager.py`、`src/dal/db/gtAgentTaskEventManager.py`、`src/service/taskFolderService.py`、`src/service/taskService.py` | 目录 CRUD（深度 ≤ 4、同级不重名、移动防成环）；删除目录单事务级联删除子树、任务及关联 `stages`/`events`（外部残留 `parent_id` 置 `NULL`）；`taskService.move_task_folder` 与创建子任务默认继承父目录 | T1 |
| **T3** | HTTP 接口与 WebSocket 同步 | `src/controller/taskFolderController.py`、`src/controller/taskController.py`、`src/route.py`、`src/constants.py`、`src/controller/wsController.py` | 目录增删改查接口与单任务改目录接口；新增 `MessageBusTopic.TASK_FOLDER_CHANGED` → WS `task_folder_changed`；任务改目录复用 `TASK_CHANGED` 广播 | T2 |
| **T4** | Agent 侧工具协同 | `src/service/funcToolService/tools.py` | 新增 `list_task_folders`（BASIC 权限）；`create_task` / `update_task` 增加可选 `folder_id` 参数（向后兼容） | T2 |
| **T5** | 前端类型、API、Store 与纯逻辑层 | `frontend/src/types/`、`frontend/src/api/types/raw.ts`、`frontend/src/api/normalizers/task.ts`、`frontend/src/api/taskFolders.ts`、`frontend/src/realtime/eventNormalizer.ts`、`frontend/src/realtime/runtimeStore.ts`、`frontend/src/utils/taskBoard.ts` | `AgentTask` 透传 `folder_id`；`TaskFolder` 类型与 API 封装；`runtimeStore` 缓存 `taskFoldersByTeam` 并消费 `task_folder_changed`；`taskBoard.ts` 纯函数（构树、子树聚合、活跃计数、8 状态分列与「显示已取消」开关、列内排序、多维筛选、父子进度 Map） | T3 |
| **T6** | 左侧目录树侧边栏组件 | `frontend/src/components/console/tasks/TaskFolderSidebar.vue`、`TaskFolderTreeNode.vue` | 系统视图（「全部任务」「未归类」）+ 自定义递归目录树 + 活跃计数徽标；新建/重命名/移动/删除（删除前弹出危险确认框提示子目录数与任务数）；目录与「未归类」作为拖拽落点接收卡片归类 | T5 |
| **T7** | 右侧看板、卡片与详情目录选择 | `frontend/src/components/console/tasks/TaskKanbanToolbar.vue`、`TaskKanbanBoard.vue`、`TaskKanbanColumn.vue`、`TaskKanbanCard.vue`、`frontend/src/components/agent/AgentTaskDetailModal.vue` | 顶部面包屑、汇总、搜索/成员/优先级筛选与「显示已取消」开关；默认 4 列 + 开启开关后追加第 5 列「已取消」；横向滚动保底列宽 + 列内独立纵向滚动 + 终态列分批加载（每批 30 条）；卡片拖拽与轻量父子角标；详情弹窗新增「所属目录」选择器 | T5 |
| **T8** | ConsolePage 全宽集成、i18n 与旧组件清理 | `frontend/src/components/console/tasks/ConsoleTaskBoardView.vue`、`frontend/src/pages/ConsolePage.vue`、`frontend/src/locales/zh-CN.json`、`frontend/src/locales/en.json` | `ConsolePage` 在 `view === 'tasks'` 时隐藏 `ConsoleSidebarPanel` 全宽展示看板（切回 `chat` 恢复原状态）；窄屏目录抽屉适配；补齐中英文文案；移除被替换的 `ConsoleTaskTreePanel.vue` / `ConsoleTaskTreeNode.vue` | T6, T7 |

---

## 3. 复用说明

1. **任务列表与详情链路**：直接复用既有 `GET /teams/<id>/tasks.json`、`GET /tasks/<id>.json`、`GET /tasks/<id>/events.json` 以及 `AgentTaskDetailModal.vue`，仅增量透传 `folder_id` 并在详情弹窗补充目录选择。
2. **实时推送通道**：任务状态变更与任务改目录均复用现有 `TASK_CHANGED` → `task_changed` 链路；断线重连复用 `ConsolePage.vue` 既有的 `useWsReconnectRefresh`。
3. **卡片视觉语言**：`TaskKanbanCard.vue` 复用现有 `AgentTaskCard.vue` 的 CSS token、优先级与状态徽标配色，保持与 Agent 详情面板内的任务列表风格统一。
4. **通用 UI 组件**：删除目录确认框、错误提示条与操作反馈分别复用现有 `ModalDialog.vue`、`ErrorBanner.vue` 与 `GlobalToastOverlay`。

---

## 4. 测试检查清单

### 4.1 后端测试（`./scripts/run_tests.sh`）
- [ ] **数据库迁移（`tests/lifecycle/`）**：空库与存量库执行 `0030_add_task_folders.sql` 幂等通过；存量任务 `folder_id` 为 `NULL` 且查询正常。
- [ ] **目录约束校验（`tests/unit/`）**：超过 4 层深度拦截、同级重名拦截（跨父目录允许同名）、移动目录防成环与超深拦截、跨团队越权拦截。
- [ ] **级联删除原子性（`tests/unit/`）**：删除含子目录与任务的目录后，目标子树、归属任务及对应 `agent_task_stages` / `agent_task_events` 全部清除，外部指向被删任务的 `parent_id` 置 `NULL`，同团队其他目录与未归类任务不受影响。
- [ ] **任务归类与继承（`tests/unit/`）**：`move_task_folder` 正常更新 `folder_id` 并广播 `TASK_CHANGED`（不改动任务状态）；创建子任务未传 `folder_id` 时自动继承父任务目录；`list_task_folders` 工具返回当前团队目录路径。

### 4.2 前端测试（`cd frontend && npx vue-tsc --noEmit && npm run test:run`）
- [ ] **纯逻辑单测（`taskBoard.ts`）**：8 个状态到 4+1 列映射正确、`showCancelled` 开关控制第 5 列显隐、各列排序规则正确、父目录聚合子目录任务与活跃计数准确、搜索/成员/优先级过滤与父子进度 Map 准确。
- [ ] **视图切换与布局**：`ConsolePage` 切换到 `tasks` 视图时隐藏左侧对话列表并全宽展示看板；切回 `chat` 视图恢复对话列表与原选中房间。
- [ ] **目录管理与删除确认**：新建/重命名/移动/删除目录流程正常；删除前弹出确认框并展示准确的子目录数与任务数；删除当前选中目录后自动回退到父目录或「全部任务」，若详情弹窗正查看被删任务则自动关闭。
- [ ] **看板交互与实时同步**：卡片拖拽到左侧目录与「未归类」成功归类；详情弹窗切换目录成功同步；「已完成」「已取消」列分批加载正常；收到 WS `task_changed` / `task_folder_changed` 时列表与计数实时更新。
