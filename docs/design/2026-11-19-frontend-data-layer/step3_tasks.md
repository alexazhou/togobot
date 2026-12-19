# 前端数据层实施任务

状态：待实施。设计依据：[前端数据层设计](./frontend_data_layer_design.md)。

| 顺序 | 任务 | 完成标准 |
|---|---|---|
| 1 | 后端区间查询能力 + 活动仓库、列表区间状态与范围选择器 | 后端支持 `after_id` + `before_id` 区间查询；前端 `shallowReactive` 单份记录、`coveredRanges`、明确排序、范围依赖隔离 |
| 2 | 统一 HTTP/WS 更新、需求调和（`latest`/`window`/`realtime`）与重试 | 请求去重、响应归属、游标和失败处理（`retry()` + 重连重试）一致；`realtime` 不发 HTTP |
| 3 | 活动面板与指示条迁入，旧导出委托新层或删除 | `AgentActivityPanel`（弹窗加 `:key="agentId"` + `clear()`）、`MobileAgentActivityPanel` 无 `loadedActivities`/merge；`ChatWorkingIndicator` 切 `realtime` |
| 4 | 重连回扫上限、生命周期与缓存回收 | 多消费者不互相清空；漏掉的记录能补齐且未结束活动重查有上限；容量超限保最新裁最旧、需求清空后宽限期回收 |
| 后续 | 版本契约、任务事件与房间消息 | 根据领域规则和实际复用扩展 |

核心验收：

- [ ] 后端 `GET /agents/{agent_id}/activities.json` 支持 `after_id` + `before_id` 区间查询，前端 `coveredRanges` 能正确识别并补齐 `window` 与 `latest` 之间的空洞。
- [ ] 初次查询（首屏 `depth ≤ 50`）/ 空列表 / 失败状态可区分，支持 `retry()` 手动重试；历史游标来自响应，刷新不破坏历史边界。
- [ ] `realtime` 需求仅接收 WS 更新、不触发任何 HTTP 拉取；与 `latest` 消费者共存时互不干扰。
- [ ] 请求期间的 WS 新状态不被旧响应覆盖；未落库进度的版本限制如实保留。
- [ ] `shallowReactive` 存储下，100 条记录读取 0～9，位置 39 纯内容更新不增加范围 getter/行 effect 次数；位置 3 自动更新。
- [ ] 索引变化但选中 ID 相同可复用结果；切 Agent 靠 `:key` 重建、开关弹窗调用 `clear()` / `set(null)` 撤销需求。
- [ ] 刷新/重连补齐多页数据，并在上限内重新查询未结束活动；未完成或失败时保持 `needsRefresh=true`。
- [ ] 共享订阅释放、宽限期/LRU 回收、后端/认证代次变化、容量超限「保最新裁最旧」行为符合设计。

实施时运行对应 Vitest 用例，迁移完成后执行前端回归和构建校验。
