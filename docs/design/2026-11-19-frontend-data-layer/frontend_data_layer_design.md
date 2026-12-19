# 前端数据层设计

日期：2026-11-19；状态：设计草案，尚未实施。

## 1. 核心方案

新增 `frontend/src/data/`，统一负责**响应式存储、HTTP 查询、WS 更新和历史分页**。页面通过同一个接口读取数据，并声明自己需要哪段数据。

与现状的区别有两点。其一是收敛数据源：现状把活动分散成两份缓存——翻页 HTTP 结果（组件内 `loadedActivities`）与 WS 实时结果（store 的扁平数组），在页面组件里 `merge` 去重；新层改为**实体按 ID 规范化存一份、每个 Agent 的列表只存 ID，查询/分页/实时更新都内聚到数据层**，页面不再自己合并两份数据。

其二、也是本设计的核心——**需求驱动（控制反转）**：页面不再调用"加载最新 / 加载更早 / 刷新 / 重置"这类命令，而是**向数据层声明"我当前需要哪段数据"**，并在不再需要时撤销声明。具体加载什么、何时翻页、重连后如何补齐、哪些数据可以回收，全部由数据层根据"所有消费者当前需求覆盖的范围"自行决定。页面只读结果、只表达意图，不感知游标、分页和加载时机。

设计可扩展到活动、任务事件、房间消息；先实现活动，再根据实际复用提取公共机制。展示、滚动和 CSS 单独设计。

**术语约定**（全文通用）：

- **dataQuery**：页面调用 `useAgentActivityQuery(agentId)` 拿到的那个对象。页面通过它声明"我需要哪段数据"、读活动数据。一个 dataQuery 对应一个 Agent 的活动列表（有过滤/排序条件时对应一个 `(agentId, 条件)` 列表，见 §3）；用法见 §5。命名对标 React Query 的 `useQuery`——"声明要什么 → 拿到结果"，不是向数据层发加载命令。
- **需求（demand）**：页面通过 dataQuery 声明的"我当前需要哪段数据"。每个 dataQuery 任一时刻持有一条需求（见 §5 `set`）；数据层把所有消费者的当前需求合起来看，据此自驱动加载与回收。组件销毁时需求自动清空。
- **list / 列表**：某个 Agent 的活动 ID 序列及其内部加载状态（见 §3 `ActivityListState`）。
- **`loadedActivities`**：旧实现中页面组件自存的翻页缓存，本设计要消除的对象之一。
- **代次（generation）**：数据层为每次"可丢弃历史"的事件（显式重置、认证会话变化、后端变化）分配的递增序号，用于拒绝归属已失效的过期响应。
- **`agent_state`**：一种活动类型，表示 Agent 状态快照；当前活动列表固定排除它（见 §3）。

## 2. 三层结构

箭头只表示依赖关系：

```mermaid
flowchart TD
    UI["页面层：展示、声明需求、读结果"] --> D["数据层：响应式存储、需求调和、分页、实时更新"]
    D --> T["通信层：HTTP 客户端、WS 客户端"]
```

| 层 | 职责 |
|---|---|
| 页面层 | 读取只读响应式数据；声明需要哪段数据，关闭时撤销声明 |
| 数据层 | 保存记录和列表状态；把所有消费者的需求覆盖范围落实为加载动作；处理 HTTP/WS 结果、请求协调和缓存 |
| 通信层 | 请求发送、协议解析、WS 鉴权与重连；返回响应或分发事件 |

数据层对外是**只读响应式数据 + 需求声明方法**。内部的状态存储、游标分页和加载调度可以分文件，但对页面来说就是一个 dataQuery 对象，不是额外的架构层。数据层订阅通信层事件并更新自己的状态；加载时机由需求驱动，页面不再调用加载命令，也不再另存 `loadedActivities`。

## 3. 数据结构

**活动内容按 ID 存一份，每个 Agent 的列表只存活动 ID 和加载状态。** 当前活动列表固定排除 `agent_state`，按 ID 升序展示。

以下为 `data/activities/` 内部结构示例。**这些字段都是数据层内部状态，页面不直接读写**（游标、加载方向等概念不出现在对外接口上）：

```ts
import { reactive, shallowReactive } from 'vue';
import type { AgentActivity } from '../../types';

type CoveredRange = {
  afterId: number | null;  // 区间下界（不含）；null = 已到最早头（hasEarlier=false）
  beforeId: number | null; // 区间上界（不含）；null = 接通最新边
};

type ActivityListState = {
  ids: number[];              // 已加载 ID，去重、升序
  beforeId: number | null;    // 最新段内部游标：连续最新段的最早边界，用于向更早翻页
  coveredRanges: CoveredRange[]; // 已加载的连续区间集合（用于识别 window 与 latest 间的空洞）
  hasEarlier: boolean | null; // 是否还有更早（更小 ID）的数据；null = 未初始化
  loading: 'idle' | 'latest' | 'earlier' | 'window'; // 内部加载方向，不对外暴露
  error: string | null;
  needsRefresh: boolean;      // 缓存可能漏了更新，需要重新拉取服务器数据
};

// shallowReactive 避免对每条记录及其嵌套 metadata（工具输出、大文本等）做深层 Proxy
const activitiesById = shallowReactive(new Map<number, AgentActivity>());
const listsByAgent = reactive(new Map<number, ActivityListState>());
```

每个列表还关联**当前活跃的需求**（见 §5）：数据层对比"所有消费者需求覆盖的范围"与"`ids` 已覆盖的范围"，缺口驱动它去翻页或跟随最新；无任何需求覆盖的数据可被回收。需求由数据层内部维护，同样不进入 `ActivityListState` 的记录字段。

`activitiesById.get(100)` 是活动 100；`listsByAgent.get(7)` 是 Agent 7 的列表。多个消费者共用这些数据；对外只暴露只读数据和方法，不暴露可写 Map。

新列表从 `ids=[]、beforeId=null、coveredRanges=[]、hasEarlier=null、loading='idle'、error=null、needsRefresh=true` 开始。

**`needsRefresh` 的完整生命周期**（唯一定义，§4/§7 只引用）：

- **置 true**：尚未加载、WS 断线或停止订阅——这些情况下缓存可能漏掉了更新。
- **清除为 false**：必须完成三件事后才清除——重新查询最新数据、补齐漏掉的记录、在回扫上限内重新查询已加载但未结束活动的当前状态。
- **不清除**：加载中或失败时保持原值；单次"加载更早"或区间查询成功不清除它（那只扩展历史，不保证最新侧无遗漏）；仅存在 `realtime` 需求时不触发 HTTP 补齐，也不清除它。

更早历史是否还有数据由 `hasEarlier` 表示，与 `needsRefresh` 无关。首次查询成功后，即使结果为空，列表也已初始化。

当前活跃需求、正在执行的 Promise、请求代次由数据层内部维护，不混入活动记录。

**范围与条件是两个正交的轴**，不要混为一谈：

| 轴 | 是什么 | 落在哪 |
|---|---|---|
| 范围 | `latest` / `window`——同一个列表里取哪一段 | `dataQuery.set(...)`（见 §5.1） |
| 条件 | 过滤 / 排序——筛出的是**另一个列表** | 列表身份（`agentId + 条件`），dataQuery 创建时绑定 |

`set` 只换同一列表里的切片；换条件换的是整个列表，因此条件不进 `set`，而是和 `agentId` 一样在创建 dataQuery 时传入。后续增加不同过滤/排序条件时，列表 key 由 `agentId` 扩展为 `agentId + 条件`：不同条件各维护一条 ID 列表，但**底层 `activitiesById` 实体仍共享一份**（实体与条件无关）。

## 4. 加载与实时更新

数据层不暴露加载命令。它维护一个**调和循环**：每当"所有消费者需求覆盖的范围"或"已加载数据"发生变化，就检查需求是否已被满足，未满足则发起加载。所有加载动作（首屏、向更早翻页、重连补齐）都是同一件事的不同触发——**让已加载范围覆盖住被需要的范围**。

所有记录先经过相同的校验和归一化：已有 ID 就地更新字段，新 ID 才加入仓库。先提交记录，再提交引用它的列表 ID，避免索引指向不存在的记录。

### 4.1 调和：需求如何变成加载动作

| 触发 | 数据层的动作 |
|---|---|
| 出现首个 `latest` / `window` 需求，或需求扩大 | 对比 `coveredRanges`：若需求未完全覆盖，对 `latest` 按内部游标向更早翻页，对 `window` 按区间缺口发起 `after_id` + `before_id` 查询，直到覆盖或 `hasEarlier=false` |
| 需求包含"跟随最新"（`latest`） | 保持最新边订阅 WS；`needsRefresh=true` 时先查询最新页补齐 |
| 仅存在 `realtime` 需求 | 保持 WS 订阅、接纳新记录与就地更新；**不触发**任何 HTTP 首屏拉取、历史翻页或重连回扫 |
| WS 更新已有记录 | 就地更新内容；不重建 ID 列表，不动游标 |
| WS 出现新记录 | 已初始化且连接连续（或处于 `realtime` 订阅）时，将符合条件的最新记录加入列表；未知旧记录不直接插入，由查询获取 |
| 重连 | 存在 `latest` 需求时保留历史，从最新页向前扫描，直到接上断线前的已知范围（并在回扫上限内重查未结束活动）；未接上保持 `needsRefresh=true` |
| 需求缩小 / 全部撤销 | 停止为已无需求的范围加载；无任何需求覆盖的数据在宽限期后进入可回收集合（见 §7） |

> "WS 出现新记录"与"WS 更新已有记录"分开处理，专门修复了一个历史问题：旧实现里 WS 两跳广播（STARTED 占位 → SUCCESS 补 metadata），SUCCESS 走原地更新分支、不触发列表裁剪，导致巨型条目无法被挤出（详见卡顿分析 §3.8）。新规则下未知旧记录只能由查询进入列表，堵住该路径。

### 4.2 游标、区间查询与边界（数据层内部）

- 向更早翻页使用内部游标 `beforeId`；页面不感知游标的存在。
- **服务端区间查询能力**：后端 `GET /agents/{agent_id}/activities.json` 需在现有 `before_id` + `limit`（上限 100）基础上补齐 `after_id` 参数，支持 `after_id < id < before_id` 区间查询，并明确排序方向与 `has_more` 语义，供 `window` 需求按缺口直接拉取，避免从最新页一路扫描。
- **区间覆盖与空洞**：每次 HTTP 查询成功后把覆盖区间合并进 `coveredRanges`；当 `latest` 与中段 `window` 之间或回收后存在未覆盖空洞时，后续需求落入空洞会触发补齐，不误判为已加载。
- 重连/刷新的补齐使用请求内临时游标，**不覆盖** `beforeId`，也不改已有最早边界和 `hasEarlier`。
- 活动 ID 是全局主键，不要求相邻数字连续。
- **未结束活动重查上限**：重连/刷新时对已加载但未结束活动的状态重查设页数/条数上限（例如最近 2～3 页 / 100～150 条），避免很早以前异常滞留在未结束状态的记录导致每次重连全量翻页。

### 4.3 请求与连接的不变量

- **串行与去重**：同一列表的 HTTP 加载串行，重复请求复用同一 Promise；WS 更新不受影响，继续接收。
- **失败处理与重试**：失败保留旧数据、游标和 `hasEarlier`，通过 `error` 暴露；不做后台定时轮询。恢复路径有二：(1) 用户在错误提示上主动调用 `dataQuery.retry()`；(2) WS 重连恢复时由调和循环自动重试一次。
- **分页终止**：历史页非空时推进游标；`hasEarlier=false` 确认到头。空页却 `hasEarlier=true`、或游标不前进，属于协议异常，停止该轮翻页，避免无限请求。
- **全局单连**：WS 只连接一次。首个需求（含 `realtime`）在发起查询前先建立订阅；无任何需求时不持续接纳新明细，标记 `needsRefresh=true`，下次出现 `latest` 需求时重新拉取。撤销一个需求只影响它自己覆盖的范围，不清空其他需求仍需要的数据。

## 5. 页面使用与响应式粒度

页面只做两件事：**声明当前需要哪段数据**、**读只读结果**。加载、翻页、补齐、回收都在数据层内部，页面接口上没有任何加载命令。

```ts
// 1. 创建：绑定到某个 Agent。切 Agent 由外层 :key 重建组件，故 agentId 直接传静态值即可。
const dataQuery = useAgentActivityQuery(props.agentId);

// 2. 声明 / 撤销需求：一个 dataQuery 只有一条"当前需求"，整体 set 覆盖。
//    首屏默认 depth 对齐后端单页大小（≤ 50，如 PC 50 / Mobile 20），避免首屏触发多次串行 HTTP 请求。
//    常驻组件（如 v-show 弹窗）关闭时可显式 clear()（等价 set(null)）撤销需求；
//    组件作用域销毁时需求也会自动清空（onScopeDispose）。
dataQuery.set({ kind: 'latest', depth: 50 });  // 坐标形态见 §5.1
dataQuery.set({ kind: 'latest', depth: 100 }); // 改需求：整体覆盖，声明新的"我需要什么"，不是"立即加载"命令
dataQuery.clear();                             // 显式撤销需求（等价 dataQuery.set(null)）
dataQuery.retry();                             // 仅用于 error 态手动重试当前需求

// 3. 读：只读响应式投影，直接用在模板 / computed / watch 里。
dataQuery.items;    // 当前满足需求的记录（升序、已排除 agent_state）
dataQuery.status;   // { loading, error, hasEarlier, needsRefresh } —— 只读状态，非命令
```

```html
<!-- 模板里直接消费，status 驱动三态，items 驱动列表 -->
<Spinner v-if="dataQuery.status.loading === 'latest' && !dataQuery.items.length" />
<ErrorBar v-else-if="dataQuery.status.error" :msg="dataQuery.status.error" @retry="dataQuery.retry()" />
<ActivityRow v-for="a in dataQuery.items" :key="a.id" :activity="a" />
```

- **一条当前需求**：`dataQuery` 任一时刻只持有一条需求——"当前需要哪段" = 最后一次 `set` 的值。没有句柄、没有需求集合、没有并集；换一段就整体 `set` 覆盖，不需要时调用 `clear()`（等价 `set(null)`）。
- **切 Agent 靠重建，开关弹窗靠 `clear()`**：`dataQuery` 绑定创建时的静态 `agentId`，不随 `props.agentId` 变化切换。切 Agent 由外层给组件加 `:key="agentId"`（如在 `AgentActivityDialog.vue` 中给 `AgentActivityPanel` 加 `:key="agentId"`）重建组件——新 Agent = 新组件 = 干净的新 `dataQuery`，旧需求随旧组件销毁自然清掉；弹窗使用 `v-show` 隐藏时，调用 `dataQuery.clear()` 显式撤销需求即可。
- **更新即显式，仅保留错误恢复 `retry()`**：需求变化（滚动改变 depth、跳转改变锚点）由页面在事件里显式 `set(新值)`，不靠 getter 隐式追踪——想知道需求在哪里变，搜 `dataQuery.set` 即可。数据层不暴露 `loadEarlier()`/`refresh()` 等加载命令，唯一允许的动作是 `retry()`，仅在 `status.error` 非空时重新触发一次当前需求的调和。
- **撤销即生命周期**：需求随组件作用域自动清空（`onScopeDispose`），也可由 `clear()` / `set(null)` 显式撤销——需求消失后，数据层自行停止加载、并在宽限期后把无人需要的历史纳入回收。
- **多消费者 / 多条件**：同一 Agent 的多个页面各自 `useAgentActivityQuery` 拿**各自**的 dataQuery、各自 `set` 自己的需求；数据层在底层共享同一份记录与列表，一个消费者的需求变化不影响另一个。**需要多个过滤/排序条件同时存在时也是这个办法**——条件不塞进 `set`，而是一个条件一个 dataQuery：

  ```ts
  // 左边看全部，右边只看错误——两个条件 = 两个 dataQuery
  const all    = useAgentActivityQuery(props.agentId);
  const errors = useAgentActivityQuery(props.agentId, { status: 'error' });
  all.set({ kind: 'latest', depth: 50 });
  errors.set({ kind: 'latest', depth: 50 });
  // 底层 activitiesById 实体共享一份，每个条件各维护一条 ID 列表
  ```

  换条件（如筛选下拉变化）和切 Agent 同一招：给组件 `:key="agentId + ':' + filterKey"` 重建。实体已在 `activitiesById` 里，重建只重新派生该条件的 ID 列表并补缺口，不重拉实体。
- **读写分离**：`items`/`status` 是只读投影；想要更多数据就 `set` 一段更大的范围，而不是调用加载方法。向上翻页后的滚动锚点恢复仍归页面/展示层，通过监听列表头部变化（而非请求回调）完成。

### 5.1 `set(...)` 的坐标形态

需求坐标用**判别式联合**，两种锚定方式各带自己最小的字段：

```ts
type ActivityDemand =
  // ① 跟随最新：锁定最新边，向更早至少保留 depth 条（首屏默认 ≤ 50，对齐单页大小）；新活动到达自动纳入
  | { kind: 'latest'; depth: number }
  // ② 锚定一段历史：取 afterId < id < beforeId 的记录；不跟随最新（由后端 after_id + before_id 区间接口支撑）
  | { kind: 'window'; afterId: number; beforeId: number }
  // ③ 仅实时（passive）：只接纳 WS 推送的最新活动，不触发任何 HTTP 首屏/翻页/重连回扫
  | { kind: 'realtime' };
```

| kind | 锚点 | 跟随最新 | 触发 HTTP | 典型场景 |
|---|---|---|---|---|
| `latest` | 最新边，向更早保留 `depth` 条 | 是 | 是 | 活动面板贴底跟随、聊天流默认态 |
| `window` | `afterId`、`beforeId` 两个端点 | 否 | 是 | 跳转看某条上下文、虚拟滚动取中段 |
| `realtime` | 无（仅最新 WS 推送） | 是（被动） | 否 | 聊天页工作状态指示条（`ChatWorkingIndicator`） |

三种典型需求的写法（坐标都是普通值；需求变化靠再次 `set`，撤销靠 `clear()` 或 `set(null)`）：

```ts
// 一直订阅最新（贴底跟随，首屏 depth 对齐单页大小 ≤ 50）
dataQuery.set({ kind: 'latest', depth: 50 });

// 锚定一段历史（跳转 / 深链到某条上下文，或虚拟滚动滚到中部）
dataQuery.set({ kind: 'window', afterId: A, beforeId: B });

// 仅听 WS 实时活动，不发 HTTP 拉取历史（如 ChatWorkingIndicator）
dataQuery.set({ kind: 'realtime' });
```

需求随交互变化时，在事件里显式 `set`——滚动、跳转本就是命令式事件，不绕响应式：

```ts
function onScroll() {
  // 页面把滚动位置换算成新 depth/窗口（这步本来就只有页面能做），直接声明新需求
  dataQuery.set({ kind: 'latest', depth: computeDepthFromScroll() });
}
```

- **三种 kind 边界清晰**：`latest` 跟着最新边走且需要 HTTP 补齐；`window` 钉在一段历史上；`realtime` 仅被动接收 WS 实时事件、绝不触发 HTTP 请求（避免聊天页多 Agent 指示条引发 HTTP 风暴）。不设"锚定历史的同时跟随最新"这种混合——真要"看历史时提示有新消息"，由展示层处理。
- **坐标传普通值，不传 getter**：`set` 只收普通范围对象。需求何时改变由页面显式决定（再 `set` 一次），不靠 getter 隐式追踪响应式依赖——"需求在哪变"始终可见、可搜。需求来自本就响应式的状态（路由参数、选中项）时，页面自己加一行 `watch(src, v => dataQuery.set(...))` 即可，代价是显式的一行。
- **为什么判别式联合而非扁平结构**：两种锚定各带自己需要的字段——"跟随最新"无锚点 id 只需 `depth`，"锚定历史"需两个端点无需 `depth`；分 `kind` 后读的人一眼看出当前需求锁的是哪头。
- **`beforeId`/`afterId` 与内部游标同构**：§3 的 `beforeId`、§4.2 的"向更早翻页"本就是 id 游标，两种 kind 直接喂入，页面不换算。`beforeId` = 早于此 id（不含），`afterId` = 晚于此 id（不含）。
- **`depth` 是"至少保留"而非"精确等于"**：`latest` 已加载范围 ≥ depth 即满足需求；WS 刚推进来的更新条不算违约。回收时只回收 depth 之外或窗口之外、且当前需求不覆盖的部分。
- **不用位置下标**：`{ start, endExclusive }` 这类位置坐标在"头部 prepend 更早数据"时会整体平移，且"要第 50~100 行"在只加载 50 行时无法表达；锚定 id 用稳定主键，两个问题都不存在。

读结果的部分，范围投影直接读取 ID 和选中记录，不依赖整表实体投影：先按当前需求范围从列表 `ids` 切出可见 ID，再映射到 `activitiesById` 取记录。`items`/`status` 是只读响应式投影，随需求（`set`）和底层数据变化自动更新；切 Agent 时组件重建，新 `dataQuery` 读取新 Agent 的列表。

两处关键的响应式粒度要求（实现时落到选择器内部，不属于本文档的设计决策）：

- **ID 选择器按值 memo**：范围成员未变时返回上一次的 ID 数组引用，避免范围无关的内容更新触发下游重算。
- **记录映射保持对象身份**：已有实体不因纯内容更新被整体替换，使用其字段的组件由 Vue 精确更新。

WS 写入后，使用该记录字段的组件由 Vue 自动更新；纯内容更新不替换整个 Map 或重建列表。

| 100 条记录，需求覆盖位置 0～9 | 结果 |
|---|---|
| 位置 39 的正文或进度更新，成员/顺序不变 | 范围选择器和范围内行不因它重算 |
| 位置 3 的字段更新，成员/顺序不变 | 对应行自动更新，ID 选择器不重算 |
| 插入或筛选使范围成员变化 | 必要时重新计算并更新选中记录 |

`computed` 根据实际读取的依赖触发。范围如何从滚动位置确定由页面负责，但页面只把结果作为需求交给数据层，不触碰加载过程。

## 6. 扩展到其他对象

共用单份记录、列表状态、需求声明、请求协调和范围投影；各领域定义身份、排序、分页与事件规则。

| 对象 | 必须保留的领域规则 |
|---|---|
| 活动 | 按 ID 升序展示；同一记录持续更新状态和进度 |
| 任务事件 | 按任务查询，遵循事件接口的排序和分页，主要处理新增事件 |
| 房间消息 | 按房间查询、按 seq 排序；临时消息身份、已读游标单独管理 |

不同的 WS 推送模式分别处理，它们共享数据管理机制，但不强行共用活动的游标或合并规则：

- **完整记录推送**：一次推全量字段，直接归一化入库（房间消息常见）。
- **补丁推送**：对已有记录增量更新（活动的 STARTED→SUCCESS 两跳即此类）。
- **仅通知后查询**：WS 只带信号，由数据层触发查询补齐（避免信任不完整的实时数据）。

## 7. 正确性与缓存

- **记录新旧**：当前接口没有统一版本号，流式进度还可能未落库。先保护请求期间收到的 WS 更新；任意快照的严格新旧判断需要统一版本契约，不能用“最后返回”或 updated_at 冒充。
- **请求归属**：响应写回发起时的 Agent。切换 Agent 不改变在途请求的归属；代次变化（显式重置、认证会话或后端变化）时，用对应代次拒绝过期响应。
- **数据完整性**：`needsRefresh` 的置位与清除见 §3 定义，此处不重述。要点：断线或漏数据时为 true，仅在重新拉取并在回扫上限内补齐后清除，单次向更早翻页、区间查询或 `realtime` 订阅不清除它。
- **缓存回收与容量保护**：回收由需求驱动——无任何活跃需求覆盖的列表与记录在**短宽限期 / LRU 缓冲**后释放（避免弹窗关了又开白白重拉）；不静默删掉仍被需要的历史。容量超预算时采用**保最新、裁最旧**策略：优先淘汰最老的历史（头部裁剪并同步收缩 `coveredRanges` / `beforeId`），保证最新侧 WS 活动始终能进入，不拒绝最新数据；只有无法继续淘汰且仍超限时才暴露 `error` 并置 `needsRefresh=true`。页面侧 `set` 一段更小的范围、`clear()` 或组件销毁使需求清空，即可让数据层回收对应历史。条数/字节预算在实施前确定。

> **待决：单条字段体积由谁负责?** 本设计覆盖了"条数有界"（缓存回收、容量预算），但**未规定单条记录内字段的体积上限**。配套卡顿分析（`2026-11-19-app-activity-list-lag-analysis.md`）表明单桶/规范化只治"条数与结构"，治不了"单条 488KB base64 进 DOM"的布局税——两条界缺一不可。本数据层对单条体积是否负责当前**无人认领**，候选归属有三：(a) 后端序列化脱敏（分析方案 3），数据层不感知大字段；(b) 数据层在 §4 归一化步骤截断/占位；(c) 完全归展示层处理。**此处不下结论**，留待作者/Operator 拍板后再补入正文；但无论选哪个，都需确保 488KB 级字段不原样进入响应式 `activitiesById`（否则徒增响应式代理开销）。

## 8. 实施与验收

先把活动的 HTTP、WS 和页面数据统一迁入，删除旧双缓存；验证后扩展其他对象。实施顺序和核心测试见 [任务表](./step3_tasks.md)。

验收锚点（与任务表 §核心验收对齐）：

- 迁移后 `AgentActivityPanel.vue`、`MobileAgentActivityPanel.vue` 不再有组件内 `loadedActivities` 与两份缓存的 merge（`AgentActivityDialog.vue` 为 `AgentActivityPanel` 加 `:key="agentId"`，开关弹窗用 `clear()`）；`ChatWorkingIndicator.vue` 使用 `realtime` 需求且不触发 HTTP 拉取。
- 后端 `GET /agents/{agent_id}/activities.json` 支持 `after_id` + `before_id` 区间查询；前端正确追踪 `coveredRanges` 空洞。
- 初次查询（首屏 `depth ≤ 50`）/ 空列表 / 失败三态可区分，支持 `retry()` 手动重试；历史游标来自响应，刷新不破坏历史边界；请求期间的 WS 新状态不被旧响应覆盖。
- 多消费者不互相清空；漏数据时 `needsRefresh=true`，补齐（含上限内未结束活动重查）后才清除；容量超限时保最新裁最旧，需求撤销后有宽限期回收。
- 单条体积相关的回归项，待 §7 待决项定案后补入。
