---
name: cloud-admin-ui
description: Design and implementation specification for 星序画布 cloud-server admin console (apps/cloud-server/admin/). Use whenever modifying, beautifying, refactoring, or adding any page, form, table, chart, drawer, or modal inside apps/cloud-server/admin/.
---

# 云服务管理后台 UI 与交互规范（cloud-server /admin/）

本 Skill 约束 `apps/cloud-server/admin/` 下的全部管理后台页面（登录页、所有菜单页、新增页面、抽屉与弹窗）。它与创作工作台（React / Tailwind / shadcn/ui）完全独立，后台使用原生 HTML + CSS + ES Module，不引入任何前端框架、打包器或外部 CDN 依赖。

新增或修改后台页面时，必须先阅读 `apps/cloud-server/admin/index.html`、`style.css`、`ui.js` 和对应业务 JS 模块，沿用现有令牌、组件类与交互模式。

## 1. 强约束（CSP 与安全边界）

`apps/cloud-server/src/admin.mjs` 为 `/admin` 下发了严格 CSP：

```text
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'
```

开发时必须遵守：
- **禁止**内联 `<script>`、内联事件处理器（`onclick=` 等）和内联 `style="..."` 属性（JS 中也不要用 `el.setAttribute("style", ...)` 或依赖 `el.style.width` 控制动态进度）。
- **禁止**在 CSS 中使用 `data:image/svg+xml,...`（会被 `img-src` 拦截导致空白）。复选框勾号、开关圆点、单选圆点、下拉箭头统一用纯 CSS 几何图形（边框旋转、渐变三角、伪元素）绘制。
- **禁止**引入网络字体（Google Fonts 等）或外站图标/图表库；图标使用内联 `<svg class="icon">`，图表使用 `document.createElementNS("http://www.w3.org/2000/svg", ...)` 绘制原生 SVG（通过属性控制尺寸与颜色），进度条使用原生 `<progress class="meter">` 元素。
- 远程/本地图片预览统一通过 `blob:` URL（参考 `prompt-previews.js` 和 `call-scripts.js` 的 `dataUrlToBlobUrl`）。
- 不要为了外观放宽后台 CSP。

## 2. 视觉风格与主题令牌

整体采用「**深邃曜石色品牌侧栏 + 粘性毛玻璃面包屑顶栏 + 高对比中性色卡片工作区**」，支持跟随系统（默认）和手动切换「浅色 / 深色」（`document.documentElement.dataset.theme`，持久化在 `localStorage` 的 `cloud-admin-theme`）。

禁止在页面 CSS 或 JS 中硬编码散落的颜色值，统一引用 `style.css` 中已定义的 CSS 变量：

| 类别 | 变量名 | 亮色 / 深色取值 |
| --- | --- | --- |
| 品牌侧栏 | `--rail-bg` / `--rail-text` / `--rail-muted` / `--rail-active` / `--rail-accent` | `#10141f` / `#090c14`、`#e9ecf5`、`#8e98b2`、`rgb(118 112 255 / 19%)`、`#9fa0ff` |
| 主表面 | `--bg` / `--surface` / `--subtle` / `--inset` / `--topbar-bg` | `#f4f5f9 / #0d111a`、`#ffffff / #141925`、`#f7f8fb / #1a2030`、`#eef0f6 / #20273a`、半透明毛玻璃 |
| 文字层级 | `--text` / `--text-2` / `--muted` | `#141824 / #eef1f8`、`#414a5e / #bdc6d8`、`#6c768a / #8c97ae` |
| 边框 | `--line` / `--line-soft` / `--field` / `--field-hover` | `#e4e8f0 / #232b3d`、`#eef1f6 / #1d2434`、`#cfd6e3 / #313b52`、`#aab4c7 / #475473` |
| 按钮与品牌 | `--primary` / `--on-primary` / `--accent` / `--accent-soft` / `--accent-line` / `--focus` | `#171b2b / #eff2f9`、`#ffffff / #111521`、`#5046e5 / #9193ff`、`#eff0ff / rgb(135 138 255 / 15%)`、`#c7cbff / rgb(135 138 255 / 35%)`、`#5b53eb / #a7a9ff` |
| 语义状态 | `--ok` / `--warn` / `--danger`（及配套 `*-bg`、`*-line`） | 绿 `#127045 / #6fe3a5`、琥珀 `#945d00 / #fcd265`、红 `#bf2638 / #ff919c` |
| 代码编辑区 | `--code-bg` / `--code-text` / `--code-border` | `#111521 / #0b0e17`、`#e6ebf5`、`#252b3d` |
| 平台专属色 | `--plat-web` / `--plat-desktop` / `--plat-android` / `--plat-harmony` / `--plat-cli` | `#5b53eb`、`#0ea5e9`、`#10b981`、`#f43f5e`、`#f59e0b` |

尺度与字体：
- 字体栈：`--font`（中文系统黑体优先）、`--mono`（等宽数字、日期、版本、ID、URL、代码统一用等宽或 `tabular-nums`）。
- 圆角：控件 `--r: 8px`、卡片 `--panel-r: 14px`、徽章/开关/筛选芯片 `--pill-r: 999px`。
- 间距：区块间距 `--gap: 16px`，侧栏宽 `--rail: 238px`（960px 以下 `204px`，760px 以下折叠为顶部菜单按钮），顶栏高 `--topbar-h: 56px`。
- 阴影：卡片 `--shadow-sm`、悬浮强调 `--shadow-md`、弹窗/抽屉/Toast `--shadow-pop`。

## 3. 全局工具模块（`admin/ui.js`）

所有页面模块优先复用 `apps/cloud-server/admin/ui.js` 导出的公共工具：
- `showToast(text, kind)`：浮层通知（`kind` 支持 `"info"` / `"ok"` / `"error"`）。保存、发布、撤回、删除、复制等用户主动操作完成或失败时必须弹出 Toast；加载中提示只更新页内 `.message`，不要弹 Toast 刷屏。
- `copyText(text, label)`：复制文本到剪贴板并自动弹 Toast 反馈。ID、下载地址、存储路径、注册码等只读值应提供复制按钮。
- `openDialog(dialog)` / `closeDialog(dialog)` / `bindDialogDismiss(dialog, onClose)`：统一驱动原生 `<dialog class="drawer">`（右侧滑出抽屉）与 `<dialog class="modal">`（居中弹窗），自带遮罩模糊、Esc 关闭和焦点管理。
- `createMeter(value, max, tone)`：创建纯原生 `<progress class="meter meter-<tone>">`，支持 `accent` / `ok` / `warn` / `danger` / `web` / `desktop` / `android` / `harmony` / `cli`。
- `setupSubTabs(container, onChange)`：页内子标签切换（`[data-subtab]` + `[data-subpanel]`）。
- `setBreadcrumb(group, title)`：由 `main.js` 在切页时根据导航按钮 `data-group` 自动联动更新顶部面包屑。
- `setupThemeToggle()`：初始化浅/深/跟随系统三态切换。

## 4. 页面骨架与交互设计准则

新增或重构任何页面时，先想清楚**「管理员进来第一眼要看什么、最常点什么」**，再决定布局，禁止把多个大表单简单竖向堆叠成超长页面：

1. **首屏优先展示高频主视图**：像「用户管理」一样，同时包含高频列表和低频配置时，使用 `.subtabs` 拆成子标签页，默认打开核心列表，配置类拆到独立子页（左右双栏 `.two-col-grid` 或三栏 `.three-col-grid`）。
2. **新增/编辑表单优先走抽屉或弹窗**：不要在列表上方展开巨型内联表单把表格顶出屏幕。复杂配置（渠道、额度与流水）用右侧 `<dialog class="drawer">`，轻量单值调整（空间配额）用居中 `<dialog class="modal">`。
3. **单一对象编辑禁止双卡重复展示**：如果后端只存一条当前生效记录（如「公告管理」），使用「**左侧唯一编辑区 + 右侧客户端实时预览**」并显式提供「新建」按钮与模式提示，不要放一张「当前内容」卡和一张长一样的「发布新内容」卡。
4. **统计与监控页要有清晰的数据层级**：
   - 顶层用 **Hero 深色主 KPI 卡（`.usage-hero-card`）+ 环图/堆叠条副卡（`.usage-kpi-card`）** 取代一排单调平铺小方块；
   - 中层放 **SVG 趋势/对比柱状图** + **可点击联动的排行列表**；
   - 底层明细表提供筛选芯片、版本号/关键字搜索与记录数徽章；
   - **指标口径必须诚实**：例如跨日轮换匿名 `dailyId` 不能伪称「跨日去重总装机量」，应标注「按日去重累加人次」。
5. **表格保持克制、易扫读**：
   - 使用 `.panel.panel-tight` 包裹 `.table-wrap`，表头与内容无缝贴合卡片圆角；
   - 主体信息用 `.cell-stack` 做两行主次排版，日期/版本/ID/地址用 `.cell-mono`，数字用 `.cell-num`，状态用 `.badge`（含文字+色点，不只靠颜色）；
   - 行尾操作超过 2 个时，保留最常用的 1–2 个 `.secondary.btn-sm` 按钮，其余收进原生 `<details class="row-menu">` 的 `⋯` 更多菜单，危险操作用 `.row-menu-sep` 分隔并标红 + `window.confirm` 二次确认。
6. **主次按钮层级清晰**：
   - 同一区域只突出一个主要行动（页面级主创建/发布用 `.primary.primary-accent`，常规确认用 `.primary`）；刷新、返回、取消、筛选用 `.secondary`；删除、撤回、清理用 `.secondary.danger`。
   - 按钮文字用明确动词（如「发布并替换」「撤下公告」「保存配置」），不要只写含糊的「确定」。
7. **即时反馈与空态**：
   - 所有只读 ID、地址、路径提供一键复制按钮；
   - 长表单配置页底部使用 `.sticky-save-bar`；
   - 切换菜单时使用 `heading.focus({ focusVisible: false })`（兜底 `heading.focus()`），保留无障碍焦点同时避免进入页面就框住 `<h1>` 标题。

## 5. 新增菜单页标准步骤

1. 在 `apps/cloud-server/admin/index.html` 的 `<nav id="admin-nav">` 对应分组（「运行与账号」或「发布与内容」）添加 `<button type="button" data-screen="<id>" data-group="<分组名>">` 与 18px 线性 `<svg class="icon">`。
2. 在 `<main id="admin-main">` 中新增 `<section id="<id>" aria-labelledby="<id>-title" hidden>`，包含 `.section-head`（`h1[tabindex="-1"]` + 一句说明 + 右侧主操作）和主体内容。
3. 如逻辑较复杂，在 `apps/cloud-server/admin/` 新建 `<id>.js`，导出 `setup<Name>Admin(request, getSession)`（返回 `{ open, reset }`），在 `main.js` 中注册并在 `screen()` 点击及 `logout()` 中调用。
4. 在 `apps/cloud-server/scripts/preview-admin.mjs` 同步补充该页面的纯内存模拟接口数据，确保无 PostgreSQL 时也能直接本地预览。
5. 若调整了共享 CSS 变量、基础组件或设计约定，同步更新 `apps/docs/content/docs/development/cloud-admin-ui.mdx`。

## 6. 历史踩坑清单（改动前必查）

- **复选框/单选框被拉宽**：全局表单控件样式必须排除 `input[type="checkbox"]` 与 `input[type="radio"]`；布尔开关统一用 `.toggle`（滑块），多选列表场景（如 `.plugin-clients .toggle`、`.prompt-candidate .toggle`）保持 16px 圆角方框。
- **`.panel-head` 里的工具栏被强制竖排**：标题组使用 `.panel-head > div:not(.inline-toolbar):not(.chip-group)`，切勿写裸 `.panel-head > div { display: grid }`，否则会把 `.inline-toolbar` / `.chip-group` 里的芯片和搜索框拆成两行拉伸。
- **`<dialog>` 外置提交按钮**：当 submit 按钮放在 `.dialog-foot` 中并通过 `form="<formId>"` 关联表单时，`form.querySelector("[type=submit]")` 会返回 `null`，必须改用 `document.querySelector('button[form="<formId>"][type="submit"]')`。
- **表格末尾行 `⋯` 菜单被裁切**：带 `.row-menu` 的 `.table-wrap` 需要保留足够 `min-height`（参考 `div[data-subpanel="list"] .table-wrap`），并对 `tbody tr:last-child:not(:first-child) .row-menu-list` 向上弹出。
- **动态长列表无限撑高页面**：双栏/卡片内的动态列表（如 `.user-invite-list`、`.feedback-list`）必须设置 `max-height` + `overflow-y: auto` + `align-content: start`，保持左右两栏视觉平衡。
- **裸按钮**：所有 `<button>` 必须显式指定 `.primary`、`.secondary`、`.chip`、`.dialog-close`、`.toast-close` 等组件类，避免退化为系统原生灰按钮。

## 7. 本地预览与验收

- 无 PostgreSQL 时启动纯内存模拟预览服务：
  ```bash
  pnpm --filter @infinite-canvas/cloud-server preview:admin
  ```
  访问 `http://127.0.0.1:8181/admin/`，输入任意非空令牌（如 `demo`）登录。修改 CSS/JS 后强刷（`Ctrl+Shift+R`）。
- 验收时逐项检查：
  - 亮色 / 深色 / 跟随系统三态均可读，无硬编码色块；
  - `1440px`、`768px`、`390px` 宽窄屏无意外横向滚动；
  - 所有操作都有明确反馈（Toast + 页内状态）与二次确认（危险动作）；
  - 浏览器控制台无 CSP 报错，键盘 Tab 焦点清晰可见、`Esc` 可关闭抽屉/弹窗/移动端菜单；
  - 涉及后台用户可见改动时同步更新 `CHANGELOG.md`（`Unreleased`）与 `apps/docs/content/docs/progress/pending-test.mdx`。
