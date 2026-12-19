# 移动端（Mobile）UI 与开发规范

本文档沉淀 TogoSpace 移动端（`frontend/src/mobile/`）的设计与工程规范，面向所有手机端页面、设置面板与复用组件开发。

---

## 1. 核心原则

1. **遵循 iOS Human Interface Guidelines（iOS HIG）**：手机端是独立 UI 树（`MobileApp.vue` + `mobile/styles/`），视觉与交互对齐 iOS 原生设置与列表风格。
2. **严禁把 PC 控件/布局硬塞进手机端**：
   - **跨端复用逻辑**：`composables/`、`api/`、`types/`、纯数据推导模型（如 `taskStatusRing.ts`、`useAuthSettings.ts`、`useModelFormState.ts`）跨端共享。
   - **各自保留外壳**：PC 端弹窗、桌面表格、下划线 Tab 栏、圆角描边输入框等桌面形态不得直接搬到手机端。

---

## 2. 导航与信息架构

### 2.1 多级下钻而非页内 Tab 切页
- 当设置项包含多个独立子模块时，**不要**在手机端设置页顶部放置 PC 风格的横向 Tab 栏或胶囊切换器（`mx-segmented` 仅用于统计维度/时间范围切换或技能详情等轻量内容切换）。
- 应采用 **iOS 多级下钻菜单**：
  - 一级列表用 `SettingsRow`（带 `>` 箭头）作为入口；
  - 点击进入二级页面，通过 `@subpage-title` 更新顶部导航栏标题，并暴露 `defineExpose({ handleBack })` 供 `MobileSettingsPage.vue` 统一接管 `<` 返回。

### 2.2 设置首页与列表行规范
- **行内只放必要信息**：图标 + 标题（`--text-strong`）+（可选简短状态值）+ `>` 箭头。
  - 不要把长句说明（如 `模型服务与调用策略`、`MCP 注册表登记与启停`）放进菜单行右侧。
  - 不要同时放置「管理入口行」和「只读状态行」造成重复（例如 `大模型服务管理` 与 `模型服务`）。
- **字号对齐 iOS 标准**：
  - 行标题 `.mx-set-row` 使用 `1.0625rem`（`17px`），`color: var(--text-strong)`。
  - 右侧状态值 `.mx-set-row__value` 使用 `1rem`（`16px`）。
- **分隔线不压左侧图标**：
  - 多行列表之间使用 `::before` 绘制分隔线，左缩进至标题起始位置（`left: 56px; right: 14px;`），不要用贯穿整行的 `border-top` 压过左侧图标。
- **交互语义一致**：
  - 可点进二级页的行用 `<button>` 并带 `>` 箭头；
  - 只读信息行（如「当前版本」）用 `<div>` 且**不画** `>` 箭头；
  - 整页跳转（如切换 PC 版 `/?view=pc`）用原生 `<a href>`。

---

## 3. 表单与输入控件（iOS 标准样式）

### 3.1 无边框键值行（`mx-kv-row`）
- **禁止**在分组卡片（`.mx-panel-block`）内再套一层带边框/灰底的圆角输入框（`.mx-input`）。
- 统一使用 `mx-kv-row` + `mx-kv-row__label`（左对齐标签） + `mx-kv-row__input`（右对齐、透明底、无边框输入框）。
- 校验提示（如空口令、非法端口）以紧贴该行的轻量错误行（`.mx-auth-warn-row`）展示；分组级别的说明放在 `SettingsSection :hint="..."`（卡片下方）。

### 3.2 输入框字号 ≥ 16px（防 iOS 自动放大）
- 所有作用在 `<input>` / `<textarea>` / `<select>` 上的 `font-size` **换算后必须 ≥ `16px`（`1rem`）**，防止 iOS Safari 聚焦输入框时强制缩放页面。
- **禁止**修改 `:root` / `html` / `body` 的根 `font-size`。

### 3.3 密码 / 口令输入与脏状态保护
- 敏感口令复用 `PasswordInput`（默认掩码 `type="password"`）：
  - 明文可见时显示**睁眼**图标，掩码隐藏时显示**斜杠闭眼**图标。
  - 功能开关关闭时，隐藏下方的密码输入区与相关按钮；去掉冗余的「明文显示/保存才生效」提示语。
- **未修改禁用保存**：
  - 表单维护初始快照（`isDirty`），未修改时「保存」按钮置灰禁用（`:disabled="!canSave || !isDirty"`），且隐藏「取消」按钮；
  - 仅在发生修改时启用「保存」并展示「取消」。
- 留空回退全局配置的数值项（如模型上下文配置），占位符标明「空」（`Empty`），并在分组底部加 `:hint` 说明「留空使用全局配置」。

---

## 4. 按钮、开关与行布局规范

### 4.1 卡片内动作按钮（`mx-cell-action`）
- 分组卡片内的操作按钮（「保存」、「取消」、「复制」、「生成随机口令」、「删除」、「新增模型」等）统一使用 iOS 无边框居中行按钮 `.mx-cell-action`：
  - 主操作：`.mx-cell-action.mx-cell-action--primary`
  - 危险操作：`.mx-cell-action.mx-cell-action--danger`（删除需两步内联确认）
- **不要**在卡片里放 PC 风格的圆角描边小按钮（`.mx-btn`）。

### 4.2 列表行操作与编辑/删除分离
- 列表行上的启用/禁用状态优先使用 `SettingsToggle`（iOS 开关），不要用只读胶囊标签代替可切换开关。
- **禁止**在同一行里并排塞「编辑 删除」两个操作链接；列表行应为整行可点的导航行（带 `›`），点击进入编辑子页后在页面底部提供删除操作。

### 4.3 Split Row（左侧点击进详情 + 右侧开关）布局要点
- **禁止嵌套 `<button>`**：外层必须用 `<div class="mx-menu-row mx-menu-row--split">`，内部左侧用 `<button class="mx-menu-row__nav">`，右侧放 `<SettingsToggle>` + `›` 箭头。
- **必须显式 `box-sizing: border-box`**：`div` 默认为 `content-box`，若叠加 `width: 100%` 与左右 `padding`，总宽会溢出把右侧开关/箭头顶出卡片边界。
- **右侧容器禁止抢占中间点击区**：`.mx-menu-row--split .mx-menu-row__right` 必须设 `flex: 0 0 auto`，确保 `.mx-menu-row__nav`（`flex: 1 1 auto`）覆盖整个左侧与中间空白区域，避免「点横条中间没反应」。

### 4.4 右侧值自适应截断
- `.mx-menu-row__value` **不要**写死固定 `max-width`（如 `max-width: 190px`）。
- 应让左侧标签 `flex: 0 0 auto`，右侧容器 `.mx-menu-row__right` 使用 `flex: 1 1 auto; min-width: 0; justify-content: flex-end;`，`.mx-menu-row__value` 使用 `flex: 0 1 auto; min-width: 0;`，优先完整展示，仅在窄屏真正放不下时再省略。

---

## 5. 模型与状态展示统一

- **模型模态标记**：模型列表与选择器中不拼接冗长的协议与输入文本（如 `openai · text / image`），统一在模型名称旁使用与 PC 端一致的 `T` / `I` / `A` / `V` 彩色小标（`.modality-mini-badge`）。
- **状态指示环**：PC 看板与手机任务行共用 `TaskStatusRing.vue` 与 `taskStatusRing.ts`（同一套进度口径与配色，不各画一套）。

---

## 6. CSS 变量、安全区与触控热区守卫

1. **CSS 变量白名单**：手机端入口仅加载 `theme/tokens.css`、`mobile/styles/mobile.css`、`mobile/styles/panels.css`（**不加载** `theme/legacy-aliases.css`）。复用 PC 组件或样式时，禁止使用未在移动端定义/别名化的变量（例如使用 `var(--surface-panel)` 而非 `var(--panel-bg)`）。
2. **横屏左右安全区**：全屏页面与固定覆盖层必须使用 `env(safe-area-inset-left, 0px)` 与 `env(safe-area-inset-right, 0px)`。
3. **触控热区**：可交互按钮保证 ≥ `44×44px` 命中区（小图标按钮通过 `::after` 扩大命中区）。

---

## 7. 必跑自动化守卫测试

修改 `frontend/src/mobile/` 下代码后，需运行对应单测与静态守卫：

```bash
cd frontend
# 三条移动端专项守卫（HIG P0 字号与安全区 / 触控热区 / 复用 PC 样式变量）
npx vitest run src/mobile/__tests__/ios-hig-p0.test.ts src/mobile/__tests__/higTouchTargets.test.ts src/mobile/__tests__/reused-pc-styles.test.ts

# 移动端全量测试
npx vitest run src/mobile/__tests__/
```
