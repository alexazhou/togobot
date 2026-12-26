# 前端 PC / 手机「单入口 + 设备分流」设计方案

> [!NOTE]
> **状态：已落地 / 历史归档**
> - **已落地核心内容**：`src/util/deviceRouting.py` 设备判定与 `src/route.py` `_SPAHandler` 同 URL 动态分流（`?view=` + `tg_view` Cookie + `302` 洗参数、`Vary` / `X-Device-Target` 响应头）及 PC / 手机设置页手动切换入口均已实现。
> - 以下正文保留作设计归档参考。

> 日期：2026-12-13 | 状态：**已落地**
> 关联文档：[frontend_pc_mobile_consolidation_plan.md](./frontend_pc_mobile_consolidation_plan.md) · [frontend_architecture_optimization.md](./frontend_architecture_optimization.md)
> 关联单：#479（手机端独立入口）、#493 / #494（壳文件缓存与 PWA 形态）

---

## 一、背景与目标

### 1.1 现状

当前前端采用 Vite 多入口构建，产出两套完全隔离的 UI 入口（`index.html` 与 `mobile.html`，样式与路由互不共享），生产环境由 Tornado 的 `_SPAHandler` 统一从 `assets/frontend/` 提供服务：

| 维度 | 现状 | 代码位置 |
|---|---|---|
| 双端入口 | PC：`index.html` → `src/main.ts`；手机：`mobile.html` → `src/mobile/main.ts` | `frontend/vite.config.ts:68-74` |
| 前端路由 | 双端均为 Hash 路由（`createWebHashHistory`），内部跳转与刷新请求的后端路径恒为 `/` | `frontend/src/router.ts:10`、`frontend/src/mobile/router.ts:14` |
| 后端托管 | 所有静态文件与 SPA fallback 均由 `_SPAHandler` 处理，404 固定回退 `index.html` | `src/route.py:12-50, 172` |
| 壳文件缓存 | `index.html`、`mobile.html`、`manifest.webmanifest` 已强制 `no-store` | `src/route.py:22, 39-50` |
| PWA | `start_url=/mobile.html`、`scope=/`、`display=standalone`，无 Service Worker | `frontend/public/manifest.webmanifest` |
| Tauri 桌面壳 | dev 指向 Vite `http://127.0.0.1:8181`，主窗口显式加载 `WebviewUrl::App("index.html")`；生产读本地 `frontend/dist` | `tauri/src-tauri/tauri.conf.json:7-8`、`tauri/src-tauri/src/lib.rs:124` |

现状痛点：PC 与手机需要记两个不同地址（`/` 与 `/mobile.html`），对外分享和访问不够统一。

### 1.2 目标与非目标

**目标**：
1. 对外统一访问根路径 `/`：桌面浏览器进 PC 版、手机浏览器进手机版，地址栏保持 `/` 且无跳转闪烁。
2. 支持用户主动覆盖设备判定并持久记住，且在无地址栏的 PWA 模式下也能自助切换。
3. 不影响 Tauri 桌面端、PWA 主屏启动及现有构建/缓存策略。

**非目标**：
- 不合并两套前端 UI 树（不做响应式单站点或 `v-if="isMobile"`）。
- 不改动 Vite 多入口构建产物与 `assets/**` 哈希资源的缓存策略。
- 不引入第三方 UA 解析库，不做客户端 JS 跳转纠错。

---

## 二、方案选型

| 方案 | 结论 | 原因 |
|---|---|---|
| 响应式单站点（RWD） | ❌ 不选 | PC 工作台与移动触屏交互范式不同，违背双端 UI 隔离铁律 |
| 子路径 / 子域名（`/m`、`m.`） | ❌ 不选 | 与「统一入口地址」目标相悖 |
| 客户端 JS 跳转 | ❌ 不选 | 需先加载 PC 页再跳走，存在首屏闪烁，且 JS 异常即失效 |
| **服务端同 URL 动态分发** | ✅ **采用** | Tornado `_SPAHandler` 已是唯一入口，按请求直接返回对应 HTML，零闪烁、零重构成本 |

---

## 三、核心设计

### 3.1 设备判定规则

判定按以下优先级执行，命中即停：

1. **Cookie 记忆**：读取 `tg_view`（值为 `pc` 或 `mobile`），命中则直接采用。
2. **Client Hints（可选前置）**：读取请求头 `Sec-CH-UA-Mobile`，`?1` → `mobile`，`?0` → `pc`；缺失则跳过（局域网 HTTP 非安全上下文下浏览器可能不下发，自然落入下一级）。
3. **标准库 UA 正则**：匹配常见手机端标识（`iPhone`、`iPod`、`Android.*Mobile`、`Windows Phone`、`Mobile Safari`、`BlackBerry`、`IEMobile`、`Opera Mini`、`HarmonyOS.*Phone` 等，不匹配 `iPad` 与非 Mobile 的 Android 平板）。
4. **兜底**：默认 `pc`。

> **为何不引入 `ua-parser`**：此处仅需 `pc / mobile` 二分类，标准库正则零依赖、规则透明、启动零开销，且可避免第三方库的外部正则数据文件在 PyInstaller 打包（`scripts/togo_desktop.spec`）时漏打导致运行时报错。

### 3.2 同 URL 请求分发与响应头

```text
GET /  ──► Tornado _SPAHandler
              ├─ 判定为 mobile ──► 返回 assets/frontend/mobile.html（URL 保持 "/"）
              └─ 判定为 pc     ──► 返回 assets/frontend/index.html（URL 保持 "/"）
```

- **根路径与 404 兜底统一判定**：`/` 与不存在路径的 SPA fallback 均走同一判定函数（尽管当前双端均为 Hash 路由，内部导航不会触发 404，此举可同时兜底将来直接访问子路径的场景）。
- **显式入口与静态资源绕过判定**：`/index.html`、`/mobile.html`、`/splash.html` 以及 `/assets/*`、`/pwa/*`、`/avatars/*` 直接按原路径返回。
- **响应头**：动态分流返回的壳文件继续保留强 `no-store`，并统一附加：
  - `Vary: User-Agent, Sec-CH-UA-Mobile`（防止前置代理或网关串缓存）
  - `X-Device-Target: pc|mobile`（方便排障时直接确认命中结果）

### 3.3 手动切换机制（`?view=` + Cookie + `302`）

**前端路由与页面无需携带 `view` 参数**。`?view=` 仅作为一次性切换触发器，通过 Cookie 持久记忆并由后端 `302` 立即洗掉参数，避免污染书签和分享链接：

1. **触发切换**：用户点击设置页中的切换链接（如 `<a href="/?view=pc">` 或 `<a href="/?view=mobile">`），或手动访问 `/?view=auto`。
2. **后端写/清 Cookie 并 `302` 洗参数**：
   - `view=pc` / `view=mobile`：设置 `Set-Cookie: tg_view=<value>; Path=/; Max-Age=31536000; SameSite=Lax`。
   - `view=auto`：清除 `tg_view` Cookie（`Max-Age=0`），恢复自动判定。
   - 返回 `302 Found`，`Location` 为移除 `view` 后的原路径（保留其他 query 参数，hash 由浏览器自动保留）。
3. **后续访问自动生效**：浏览器跳回干净的 `/` 后，后续刷新、路由跳转或重开标签页均会自动携带 `tg_view` Cookie，后端据此直接返回对应端页面。

### 3.4 关键场景口径

| 场景 | 决策 | 说明 |
|---|---|---|
| **平板（iPad / Android 平板）** | 默认走 PC，支持手动切手机 | iPadOS 默认伪装 `Macintosh` UA，大屏更适合 PC 工作台；不做客户端 JS 纠错，避免与手动覆盖 Cookie 冲突 |
| **PWA 主屏启动** | `manifest.webmanifest` 的 `start_url` 保持 `/mobile.html` | 「添加到主屏幕」仅在手机端触发；Android Chrome 下浏览器与 PWA 共享 Cookie，保持 `/mobile.html` 可防止浏览器切过 PC 版导致主屏图标误进 PC 版 |
| **Tauri 桌面壳** | 天然不受影响，不做 UA 特判 | dev 模式走 Vite `:8181`，生产读本地 `frontend/dist`，且主窗口显式打开 `index.html`，均不经过 Tornado `/` 分流 |
| **显式路径 `/index.html`、`/mobile.html`** | 保留直达 | Tauri、本地热更新调试及线上排障均需直达入口 |
| **本地开发态（Vite `:8181`）** | 不改造 Vite dev server | 测单入口分流访问后端 `:8180/`；在 `:8181` 测手机端热更新继续直达 `:8181/mobile.html` |

---

## 四、实现落点

### 4.1 后端（约 50 行核心代码，零新依赖）

1. **新增纯函数模块 `src/util/deviceRouting.py`**（不耦合 Tornado 请求对象，便于单测）：
   - `parse_view_override(query_view: str | None) -> Literal["pc", "mobile", "auto"] | None`
   - `resolve_device_target(user_agent: str, ch_mobile: str | None = None, cookie_view: str | None = None) -> Literal["pc", "mobile"]`
   - `strip_view_query(uri: str) -> str`（构造 `302` 干净跳转目标）
2. **改造 `src/route.py` 的 `_SPAHandler`**：
   - `get()`：优先检查 `?view=` 合法值 → 写/删 `tg_view` Cookie 并 `302`；否则对 `""` / `"/"` 及 404 回退统一计算目标壳文件（`index.html` 或 `mobile.html`）并调用 `await super().get(target, include_body)`。
   - `set_extra_headers(path)`：对壳文件保持 `no-store`，同时写入 `Vary` 与 `X-Device-Target`（覆盖 `GET`、`HEAD` 与 404 回退路径）。

### 4.2 前端（极简改动）

- 仅在 **PC 端设置页** 与 **手机端设置页** 各增加一个切换入口（普通 `<a>` 链接，分别指向 `/?view=mobile` 与 `/?view=pc`），确保 PWA 无地址栏或误判时用户可一键切换。
- 不改动 `index.html`、`mobile.html`、`manifest.webmanifest` 及双端路由配置。

---

## 五、测试与验收

### 5.1 自动化测试

- **纯函数单测**（`tests/unit/`）：覆盖 `Sec-CH-UA-Mobile`、桌面 / iPhone / Android 手机 / iPad / Android 平板 / 微信 WebView UA、Cookie 优先级、非法参数兜底、`strip_view_query` 保留其他 query 参数。
- **路由行为测试**（`tests/unit/` 或 `tests/integration/`）：覆盖 `_SPAHandler` 的 `/` 分流、`?view=pc|mobile|auto` 的 `Set-Cookie` 与 `302` 重定向、显式 `/index.html` 与 `/mobile.html` 直达、404 兜底同判定、`HEAD` 请求、以及 `no-store` / `Vary` / `X-Device-Target` 响应头。

### 5.2 端到端验收

1. 访问 `/`：桌面浏览器进 PC 界面、手机浏览器进手机界面，地址栏保持 `/` 无闪烁。
2. 访问 `/?view=pc` / `/?view=mobile`：`302` 回到干净 `/` 且跨会话记住；`/?view=auto` 清除覆盖恢复自动判定。
3. 双端设置页切换链接可用（含 PWA standalone 无地址栏场景）。
4. PWA 主屏图标启动始终进手机端；Tauri 桌面壳（dev / 打包）始终进 PC 端。
5. 手机端访问任意不存在子路径（如 `/foo/bar`）兜底仍返回手机端界面。
6. 既有前端检查（`vitest`、`vue-tsc`、`vite build`）与后端测试全量通过。

### 5.3 工作量与边界

- **工作量**：后端判定模块 + `_SPAHandler` 改造 + 测试约 2 小时；前端双端设置页切换入口 < 0.5 小时。
- **与重构路线正交**：本方案只负责入口分发，不触碰业务组件与双端合并重构（[frontend_pc_mobile_consolidation_plan.md](./frontend_pc_mobile_consolidation_plan.md)），可随时独立合入。
