# 前端样式规范（Web 面板 + Android helper）

本文是 `dsh-android-control` 的样式单一说明，适用于 `plugin/client.js` 的 Web 浮层，
以及 `helper/`（DSH 字段读取助手）的原生界面与新控件。当前规范来自 2026-12-16 的
样式调研与 P0–P2 整理，历史快照见 `docs/frontend-style-audit.md`。

## 1. 单一来源（必须遵守）

| 内容 | 唯一来源 | 说明 |
|---|---|---|
| Web 颜色/圆角/字号/动效 token | `plugin/client.js` 的 `PANEL_CSS` → `.dsh-android-ui` 上的 `--ac-*` | 值优先引用 DSH 宿主 `--dsw-*` 变量，括号内是深色回退值 |
| helper 颜色 token | `helper/res/values/colors.xml` + `values-night/colors.xml` | 日/夜必须同名成对；语义值与 DSH token 对齐 |
| 品牌图标 | `plugin/icon.webp` | `client.js` 内联 `ICON_DATA_URL` 与 `helper/res/drawable-nodpi/ic_logo.webp` 必须是它的字节级拷贝，由 `tools/validate.mjs` 强制校验 |
| UI 线性图标 | `client.js` 的 `UI_ICON_SHAPES` + `UiIcon` | Lucide 路径数据，24 viewBox、2px 描边、`currentColor`、`aria-hidden` |
| helper 状态点图标 | `helper/res/drawable/bg_dot.xml` | 由 `MainActivity` 运行时按状态着色 |

不要在组件里写新的裸色值、第二套 CSS、新图标来源或新的按钮实现。

## 2. 颜色 Token

### 2.1 品牌与语义色

| 语义 | Web token（DSH 来源） | 日间 | 夜间 | helper 资源 |
|---|---|---|---|---|
| 品牌强调色 | `--ac-accent` ← `--dsw-alias-state-business-primary` | `#4176E6` | `#7AAAFF` | `accent` |
| 浮窗表面 | `--ac-surface` ← `--dsw-alias-bg-layer-2` | `#FFFFFF` | `#2C2C2E` | `card_bg`（页面底用 `page_bg`：`#F5F6F7` / `#151517`） |
| 抬高表面 | `--ac-surface-raised` ← `--dsw-alias-bg-layer-3` | `#FFFFFF` | `#353638` | — |
| 控件填充 | `--ac-control-bg` ← `--dsw-alias-bg-module-platform` | `#F5F6F7` | `#353638` | `button_secondary_bg`（`#EBEEF2` / `#43454A`） |
| 悬停填充 | `--ac-hover` ← `--dsw-alias-interactive-bg-hover` | `rgba(38,49,72,0.06)` | `rgba(255,255,255,0.08)` | —（Material 按下 selector） |
| 主文字 | `--ac-text` ← `--dsw-alias-label-primary` | `#0F1115` | `#F9FAFB` | `text_primary` |
| 次文字 | `--ac-text-secondary` ← `--dsw-alias-label-secondary` | `#61666B` | `#CFD3D6` | `text_secondary` |
| 弱文字/占位 | `--ac-text-tertiary` ← `--dsw-alias-label-tertiary` | `#81858C` | `#ADB2B8` | — |
| 描边 | `--ac-border` ← `--dsw-alias-border-l2` | `rgba(0,0,0,0.10)` | `rgba(255,255,255,0.12)` | `card_stroke` 取 `border-l3`：`#1F000000` / `#29FFFFFF` |
| 强描边 | `--ac-border-strong` ← `--dsw-alias-border-l3` | `rgba(0,0,0,0.12)` | `rgba(255,255,255,0.16)` | — |
| 危险 | `--ac-danger` ← `--dsw-alias-state-error-primary` | `#EC1313` | `#F25A5A` | `status_red` |
| 警告文字 | `--ac-warn` ← `--dsw-alias-state-warn-label` | `#DD8629` | `#DD8629` | `status_amber`（`#F59E0B` / `#F7AD31`）、`warning_title/text/bg` 为可读性本地派生 |
| 成功 | `--ac-success` ← `--dsw-alias-state-success-primary` | `#22C55E` | `#22C55E` | `status_green`（夜间取 `success-secondary` `#4ED17E`） |
| 焦点环 | `--ac-focus` ← `--dsw-focus-ring-color`，回退 `--ac-accent` | 随主题 | 随主题 | Material 系统焦点 |
| 阴影 | `--ac-shadow` ← `--dsw-elevation-prominent`；tooltip 用 `elevation-panel` | 随主题 | 随主题 | — |

补充：
- Web 的括号回退值是宿主变量不可用时的兜底（以深色面板为基准）；在 DSH 中始终以
  `--dsw-*` 解析结果为准，所以会随宿主日/夜主题切换。
- helper 的页面/卡片/文字/边框/状态色对应 DSH 的 `bg-module-platform` /
  `bg-layer-2` / `label-primary` / `label-secondary` / `border-l3` /
  `state-*-primary` 等 token；`button_primary_text` 夜间用 `#0A1020` 以保证在
  `#7AAAFF` 上的对比度（此处不照搬 DSH 白色 on-color）。
- `warning_*` 在 helper 中是本地可读性 token（浅色 `#945A00`/`#70501F`、夜间
  `#FFD28A`/`#E6C38C`，背景 `#FEF5E7`/`#27241F`），不与 Web 的 `--ac-warn` 混用。
- CSS 中允许的固定值仅限媒体/覆盖层：`.dsh-android-viewport` 黑底 `#000`、
  `.dsh-android-secure` 的半透明黑遮罩和浅色文字（永远覆盖在视频上，不随主题变化）。

### 2.2 按钮状态色（helper）

| 资源 | 日间 | 夜间 |
|---|---|---|
| `button_primary_pressed` | `#2F58CC` | `#6590F2` |
| `button_secondary_pressed` | `#DDE4F0` | `#4E5055` |

drawable（`bg_button_primary.xml` / `bg_button_secondary.xml`）只能引用 `@color/...`，
禁止在 selector 中写死色值。新增语义色时必须在 `values` 与 `values-night` 同时添加同名资源。

## 3. 字体与字号

- Web：`font-family: var(--ac-font)` = `var(--dsw-font-family, system-ui, …)`。
  统一字号 token：`--ac-font-caption: 11px`（提示/状态/小按钮）、
  `--ac-font-small: 12px`（面板正文/输入框/详情行）、`--ac-font-body: 13px`（预留）、
  `--ac-font-key: 10px`（键盘键帽；宽键内联 9px 属于键帽密度例外）。
  新组件使用这些 token 或对应 class（`.dsh-android-caption` 等），不得写裸 `font:` 简写。
- helper：Android 默认无衬线字体，`sp` 字号层级 22 / 15 / 14 / 13 / 12 / 11；
  间距节奏 20dp 边距、28dp 上下、16dp 卡片内边距、14dp 卡片间距。

## 4. 圆角、边框、层级

- Web 圆角只用 DSH 圆角阶梯：`--ac-radius-xs` 4px（键帽、square 按钮）、
  `--ac-radius-sm` 8px（按钮、图标按钮、输入框、设备行、tooltip）、
  `--ac-radius-md` 12px（视频视口、受保护提示）、`--ac-radius-lg` 16px（浮窗 Card）。
  允许圆形：悬浮按钮、手势点击标记（`border-radius: 50%`）。
- helper：按钮 12dp，卡片/警告 16dp，状态点 10dp 圆形。
- 边框：优先 DSH token（1px 或 0.5px hairline），不再用 0.12/0.14/0.16 等随手透明度。
- 层级：Web 浮窗使用 `Z_INDEX = { mirror: 66, keyboard: 67, details: 68 }`。注意
  DSH 把 `shell.overlay` 挂在宿主自己的 `z-index: 20` 堆叠上下文里，这些值只决定插件
  浮窗之间顺序；不要占用宿主的 60 / 65 / 70 / 71 / 100 / 1000 / 1100 档位。

## 5. 控件与原语（Web）

全部在 `plugin/client.js`，样式在 `PANEL_CSS`：

| 原语 / 类 | 用法 |
|---|---|
| `Card` | 加载/选设备卡片与独立浮窗外壳（虚拟键盘、详细信息、文件传输、剪贴板同步）：`dsh-android-ui dsh-android-card`，`padding: 10px`、`radius: lg`、`max-height: calc(100vh - 16px)`、可滚动；就绪态镜像主面板不再使用 `Card` |
| `Button` | `variant`: `default`（描边/填充）、`link`（详情内联开关/数字）、`row`（设备行）、`square`（20×20 图标按钮）；`active` 输出 `aria-pressed` + `.is-active`；`disabled` 用原生属性；可加 `className`: `is-accent`（强调链接） |
| `IconButton` | 24×24 透明图标按钮（卡片标题栏、浮窗与侧栏按钮基座），`name` 取 `UI_ICON_SHAPES` 的键；`active` 切换高亮；`buttonRef` 可直接取得真实 `<button>` 的矩形（用于 fixed 弹层与拖拽定位） |
| `BrandIcon` | 内联 `ICON_DATA_URL` 品牌插画（悬浮按钮 52px、标题栏 18px） |
| `UiIcon` | 线性图标渲染器（默认 14px） |
| `.dsh-android-key` | 虚拟键帽（`is-fn` 功能键、`is-active` 按下/捕获高亮）；键盘专用，不包裹 `Button` |
| `.dsh-android-input` | 输入条输入框 |
| `.dsh-android-viewport` | 视频/图片画面容器（黑底、`radius: md`）；在 `.dsh-android-panel` 内覆盖为填满面板、`radius: lg`、`z-index: 1` |
| `.dsh-android-panel` / `.dsh-android-panel-rail` | 无边框就绪态面板根（fixed、无边框/内边距/背景，按 `--ac-radius-lg` 圆角投 `--ac-shadow` 浮窗阴影，透明底上仅阴影可见）与贴右边缘的侧栏容器（在画面下层居中于右边界，外伸 38px，不建立自己的 stacking context，便于 fixed 弹层盖在画面上）；几何常量 `SIDEBAR_*` 与 CSS 中的 38/16/22/40/56px 一一对应 |
| `.dsh-android-railbtn` | 侧栏圆形按钮（覆盖 `IconButton` 尺寸/圆形/描边/背景/阴影）；默认仅左侧 40% 被画面遮盖（基准 `translateX(3.2px)`，常量 `SIDEBAR_HIDDEN_RATIO=0.4` / `SIDEBAR_BASE_OFFSET=3.2`），`:hover`/`:focus-visible` 时 `translateX(16px)` 完整滑出，`.is-expanded` 时 `translateX(22px)` 与画面留出 6px 间距（焦点环用负 offset 内描边，避免被画面层遮住）；激活高亮底色使用 `color-mix(in srgb, var(--ac-accent) 18%, var(--ac-surface))` 保持不透明，且 `.is-active:hover` 仍保留高亮，不退回 `--ac-accent-soft`；`.is-close:hover` 图标与边框使用 `--ac-danger` 红色；禁用、录制红色态沿用 token |
| `.dsh-android-rail-list` / `.dsh-android-rail-top` / `.dsh-android-rail-bottom` / `.dsh-android-rail-collapse` | 展开态 14 项滚动列表（flex 列、`overflow-y: auto`、隐藏滚动条、`overscroll-behavior: contain`，`pointer-events: none` 仅按钮可点；首项 `margin-top: auto` 使内容不足时向下对齐「收起」按钮、溢出时正常从顶部滚动）、顶部关闭、默认底部常驻组与展开态收起按钮；隐藏组用 `opacity` + `visibility: hidden` 移出交互与 Tab 顺序 |
| `.dsh-android-panel-inputbar` | 画面底部半透明输入浮层（`left: 8px; right: 28px; bottom: 8px`，避让缩放手柄，阻止指针/滚轮事件冒泡到回控层） |
| `.dsh-android-resize-handle` / `.dsh-android-resize-hit` | 画面右下角缩放手柄：按钮 18×18 以 `right: -2px; bottom: -2px` 贴角、`pointer-events: none`，内部 24×24 深色图标（固定 `#3b3b3b80`、无背景、无 hover 变色/背景规则）；`.dsh-android-resize-hit` 为绝对铺满按钮的透明命中层（`pointer-events: auto; clip-path: polygon(100% 0, 100% 100%, 0 100%)`），仅右下半个三角形接收指针，其余圆角区域仍可点击/回控；键盘 `:focus-visible` 保留焦点环 |
| `.dsh-android-rail-popover` | 锚定侧栏按钮的 fixed 弹层修饰类（关于/设备列表），与 `.dsh-android-popup` 组合使用，`z-index: 8` |
| `.dsh-android-panel-dragzone` / `.dsh-android-panel-draghandle` | 主面板顶部中央悬浮拖动条：96×20 透明悬停/聚焦区（`top: 0; left: 50%; z-index: 4; overflow: hidden`），内部 80×8 加长收窄的半透明胶囊（`rgba(18,18,20,0.42)` + `backdrop-filter` + 1px 浅色描边，无内部握线）；默认 `opacity: 0; transform: translateY(-20px)`（被悬停区裁掉），`:hover` / `.is-dragging` / 按钮 `:focus-visible` 时 `translateY(0)` + `opacity: 1`（`--ac-rail-duration` 过渡）；按住拖动移动面板、方向键微调，焦点环用负 offset 内描边避免被裁切 |
| `.dsh-android-tooltip` | 版本信息浮层（加载/选设备卡片标题栏的 ⓘ hover/focus/点击） |
| `.dsh-android-popup` | 可交互锚定浮层（设备列表、关于、输入模式菜单；与 tooltip 同样式，支持滚动）；与 `.dsh-android-rail-popover` 组合时为 fixed 定位 |
| `.dsh-android-secure` | FLAG_SECURE 蒙层 |
| `.dsh-android-spinner` | CSS keyframes 加载动画 |
| `.dsh-android-caption` + `-warn/-danger/-success/-accent` | 正文/状态文字层级 |
| `.dsh-android-messages` / `.dsh-android-message` + `.is-info/.is-warning/.is-error` | 镜像画面容器内右上角的绝对定位消息队列（3 秒自动消失、随画面裁剪）；按 Info/Warning/Error 着色 |
| `.dsh-android-island` | 录制视频时镜像画面容器内顶部居中的灵动岛胶囊（绝对定位、录制图标 + 时长） |

状态要求：
- 可交互控件必须有 `hover`、`active`、`focus-visible`（输入框用 `focus`）与 `disabled`
  样式；禁用用原生 `disabled`。
- 所有过渡/动画必须被 `@media (prefers-reduced-motion: reduce)` 关闭（含侧栏按钮滑出、
  列表/常驻组显隐、顶部拖动条滑出、输入模式菜单与消息动画）。新增动效时长统一取 `.dsh-android-ui` 的
  `--ac-rail-duration`（0.16s）或宿主 `--ac-duration` / `--ds-transition-duration-*`。
- 媒体覆盖层（无边框面板上固定深色的缩放手柄图标 `#3b3b3b80`、顶部半透明拖动条、画面黑底、受保护提示、录制灵动岛）允许
  固定颜色以保证在任意视频画面上可读；普通控件仍只用 `--ac-*` / `--dsw-*` token。
- 键盘键帽保持 `tabIndex=-1` 且 `onFocus` 即失，不显示焦点描边（避免打断按键输入）。
- 不允许在内联 `style` 中写颜色、圆角、字号和字体；`style` 只放定位、尺寸、flex/grid、
  间距等布局值（键帽动态 `fontSize` 与动态宽度属例外）。

helper 控件：
- 主按钮用 `bg_button_primary`、次按钮用 `bg_button_secondary`，均为按下 selector +
  圆角 12dp；状态点用 `bg_dot` 并在 Java 中 `setTint`；操作按钮全部为文字按钮，不引入
  新图标按钮体系。

## 6. 图标规范

1. **品牌图标**：唯一来源 `plugin/icon.webp`（256×256 RGBA WebP）。
   - Web：`client.js` 内联为 `ICON_DATA_URL`（base64 data URL，避免额外请求）。
   - helper：`helper/res/drawable-nodpi/ic_logo.webp` 作为启动器图标和页头 56dp Logo。
   - 三者必须字节一致；`node tools/validate.mjs` 会检查。更新图标时同步替换这三处。
2. **Web 线性图标**：统一加进 `UI_ICON_SHAPES`（name → 标签/属性数组），通过 `UiIcon`
   或 `IconButton` 使用。规则：
   - 24×24 viewBox，`fill: none`，`stroke: currentColor`，`strokeWidth: 2`，圆头圆角；
   - 颜色跟随文字颜色（`--ac-text-secondary` / `--ac-accent`），不写死颜色；
   - `aria-hidden`，可访问名称由按钮的 `title` / `aria-label` 提供。
   - 禁止：每个按钮手写一份 `<svg>`、用 Unicode/emoji 当图标（`⌨`、`✕`、`×`、`−`、`+`
     等）、引入图标字体。键帽上的 `⌫`、`↵`、方向箭头是键帽标签，可保留为文本。
3. **避免重复语义**：输入文本用 `type`，虚拟键盘用 `keyboard`，最近任务用 `recents`，
   回控用 `pointer`，切换视图按目标模式用 `image` / `video`，详细信息用 `details`；
   关闭统一用 `x`，侧栏展开/收起用 `chevron-right` / `chevron-left`，不要新增第二套同义图标。
4. **helper**：只保留状态点 `bg_dot.xml`（运行时着色）；品牌图用 WebP 拷贝，不再维护
   独立的蓝色键盘矢量图标。

## 7. 新组件实现清单

- [ ] 使用现有原语（`Card` / `Button` / `IconButton` / `UiIcon`）或对应 helper drawable；
      不新增按钮样式体系。
- [ ] 颜色/圆角/字号取自 token；无裸色值或 `font:` 简写。
- [ ] 补齐 hover / active / focus-visible / disabled / reduced-motion。
- [ ] 新图标加入 `UI_ICON_SHAPES`，命名与语义一致；若涉及品牌图标，三处拷贝同步。
- [ ] 更新 `CHANGELOG.md` 的 `[未发布]` 小节。
- [ ] 运行 `node --check plugin/client.js` 与 `node tools/validate.mjs`。
- [ ] Web 改动：重载插件并 Ctrl+F5 实机验证（浅色 + 深色主题各看一次）。
- [ ] helper 资源改动：在有 Android SDK 的机器执行 `bash helper/build.sh` 重新打包
      `plugin/assets/dsh-field-helper.apk`，再验证日/夜界面。

## 8. 参考

- 调研快照：`docs/frontend-style-audit.md`
- Web 样式与组件：`plugin/client.js`（`PANEL_CSS`、`Button`、`IconButton`、`Card`、
  `BrandIcon`、`UiIcon`、`UI_ICON_SHAPES`）
- helper 资源：`helper/res/values/`、`helper/res/values-night/`、`helper/res/drawable/`
- 校验：`tools/validate.mjs`（版本、`ICON_DATA_URL`、helper 图标一致性）
- DSH 宿主 token 参照：DSH `packages/client/ui-theme/src/styles/design-platform.css`
