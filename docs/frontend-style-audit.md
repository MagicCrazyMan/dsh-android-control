# 前端样式现状调研（2026-12-16）

范围：`plugin/client.js`（Web 面板 / 虚拟键盘 / 详细信息浮窗）、`helper/`（Android 辅助 App）、
`plugin/icon.webp` 与插件元数据，并对照 `dsh-android-control` 所运行的 DSH Web 设计系统。
结论先行：项目里同时存在 **4 套独立视觉语言 + 1 个半套子体系**，图标来自 **5 种不同渠道**，
且 Web 面板完全没有接入 DSH 宿主的主题 token。

---

## 1. 结论速览

| 体系 | 位置 | 主题 | 主强调色 | 圆角 | 图标来源 |
|---|---|---|---|---|---|
| A. DSH 宿主设计系统（参照系，面板未接入） | DSH `ui-theme` / `ui-primitives` / `app-cast` | 日/夜 token 自动切换 | `#4176E6`（日）/ `#7AAAFF`（夜） | 4 / 8 / 12 / 16 / 20 / 28 | DSH 轮廓图标组件、0.5px 细描边 |
| B. Web 面板手写内联深色风 | `plugin/client.js` 596–632、3740–4232 | 仅深色，硬编码 | `#60a5fa`（Tailwind blue-400） | 5 / 6 / 7 / 8 / 10 / 14 / 26 | 内联 `icon.webp` data URL、Lucide 1.8 内联 SVG、手写 2.0 SVG、Unicode 字形 |
| C. Web 虚拟键盘"键帽"子风格 | `plugin/client.js` 1086–1136、1625–1808 | 仅深色 | 同上 | 5 | 3 个 Lucide 1.8 SVG + 键帽文字/Unicode |
| D. Android helper 原生 Material 日夜风 | `helper/res/` | `values` / `values-night` | `#3B6EF6`（日）/ `#7AA2FF`（夜） | 12dp / 16dp | 单个蓝色键盘方块矢量 `ic_logo` |

同一 Web 面板内部还分裂出多个未复用的控件实现：`ToolButton`、`headerButtonStyle`、
详情窗口的关闭/缩放按钮、设备行按钮、输入条、键帽各写各的样式（详见 §4）。

---

## 2. Web 面板（`plugin/client.js`）

### 2.1 实现方式

- 纯 `React.createElement`，**89 处 `style: { ... }` 内联样式对象 + 1 个注入的 `<style>` 块**
  （`KEYBOARD_KEY_CSS`，`.dsh-android-key`，用于键盘 `!important` 覆盖，client.js:1115–1136）。
- 没有任何 CSS 变量、`prefers-color-scheme` 或 DSH token；所有颜色写死。
- 共 **94 个颜色字面量、39 个不同取值**；圆角出现 7 种数值（5/6/7/8/10/14/26）+ 圆形；
  字号 9/10/11/12/13/15px；字体全部写死
  `system-ui, -apple-system, "Segoe UI", sans-serif`（client.js:631、1066、1099 等）。
- 三个 `shell.overlay` 注册：主面板 order 90、虚拟键盘 91、详细信息 92（client.js:4237–4253）。

### 2.2 调色板（硬编码）

- 表面：面板 `rgba(18,20,24,0.96)`、tooltip `rgba(18,20,24,0.98)`、输入框 `#121212`、
  键帽 `#2a303b` / 功能键 `#20252e`、视频区 `#000`、受保护提示 `rgba(0,0,0,0.62)`。
- 浮动按钮是唯一浅色元素：`#eaf4ff` 背景 + `2px solid rgba(255,255,255,0.75)` 白边 +
  `0 8px 24px rgba(20,60,120,0.35)` 阴影（client.js:596–614），与深色面板明显不同族。
- 文字：`#e8e8e8`、`#d8d8d8`、`#c8c8c8`、`#e6e6e6`、`#e0e0e0`、`#dbeafe`、`#bfdbfe`、
  `#9ecbff`、`#93c5fd`、`#8a8a8a`、`#fcd34d`、`#fca5a5`、`#86efac`（13 种近似灰/彩色）。
- 描边：白色透明 0.12 / 0.14 / 0.16 / 0.18 / 0.2 / 0.22 / 0.75；蓝色 0.6 或实心 `#60a5fa`；
  捕获态 `rgba(251,191,36,0.55)`。
- 强调蓝：`#60a5fa` + 透明底 0.18 / 0.25 / 0.28 / 0.35，高亮文字 `#bfdbfe` / `#dbeafe`。
  是 Tailwind blue 色阶风格（blue-400/200/100/300），与 helper/DSH 的品牌蓝不同值。
- 阴影：`0 12px 40px rgba(0,0,0,0.45)`、`0 8px 24px rgba(0,0,0,0.45)`。

### 2.3 控件风格（各自为政）

| 控件 | 圆角 | 边框 | 背景 | 字号 | 位置 |
|---|---|---|---|---|---|
| `ToolButton` | 7 | 1px `rgba(255,255,255,0.18)` | 白 0.06；激活蓝 0.25 | 11px | client.js:634–657 |
| 主面板标题栏图标按钮（24×24） | 6 | 无 | 透明；激活/展开蓝 0.25 | 图标 13–14px | client.js:3762–4047 |
| 键盘标题栏按钮（`headerButtonStyle`） | 6 | 1px 白 0.16 | 白 0.06；选中蓝 0.28 | 10px | client.js:1625–1633 |
| 详情关闭按钮 | 6 | 1px 白 0.16 | 白 0.06 | 10px | client.js:1913–1927 |
| 详情缩放 ± 按钮（20×20） | 5 | 1px 白 0.2 | 白 0.06 | 12px | client.js:1936–1983 |
| 详情文本开关（编码/休眠/日志） | 无 | 无 | 透明，链接色 `#9ecbff`/`#8a8a8a` | 11px | client.js:1984–2039 |
| 设备行按钮 | 6 | 1px 白 0.16 / 蓝 0.6 | 白 0.04 / 蓝 0.18 | 11px | client.js:3703–3727 |
| 输入框 | 6 | 1px 白 0.22 | `#121212` | 11px/1.6 | client.js:1058–1069 |
| 虚拟键帽 | 5 | 1px 白 0.12 | `#2a303b` / `#20252e` | 9–10px | client.js:1086–1136 |

- 无 `:hover`、`focus-visible` 或 `prefers-reduced-motion` 处理（悬停只有版本 tooltip 的显示逻辑）；
  禁用态仅 `ToolButton` 用 `opacity: 0.45` 表达，其余按钮无禁用视觉。
- 键盘键帽用 CSS 类 + `!important` 覆盖焦点描边，且 `tabIndex=-1`、`onFocus` 强制 `blur()`
  （client.js:1793–1805）。
- z-index 直接写 70（悬浮按钮/主面板）、71（键盘）、72（详情）、5（tooltip 局部）；
  DSH 宿主 z-index 约定为：右侧浮动面板 60、app-cast 65、窄窗抽屉/遮罩 70/71、菜单 70、
  hover card 100、弹窗 1000、菜单/tooltip/toast 1100。**70–72 与宿主抽屉/菜单区间冲突**。

### 2.4 图标来源（5 种混用）

1. **品牌插画**：`plugin/icon.webp`（256×256 WebP，21,162 字节，蓝发女仆看手机 Q 版插画）。
   `client.js:101` 以 base64 内联为 `ICON_DATA_URL`，已核对与 `icon.webp` 字节完全一致
   （SHA-256 `6bec4767…f14cf`）。用于悬浮按钮 52px（client.js:3688）和面板标题 18px（3760）。
   插件清单同样通过 `package.json` 的 `./icon` 导出它。
2. **`UiIcon` 内联 SVG**（client.js:674–718）：注释写明 Lucide 风格（Lucide ISC），
   24 viewBox、`strokeWidth 1.8`、`currentColor`、默认 14px；仅 3 个：`arrow-left`、`home`、
   `recent`。注意 `recent` 实际画的是 Lucide `copy` 路径（两个叠放圆角矩形），
   注释也写的是 "arrow-left, house, copy"。
3. **标题栏手写内联 SVG**（5 个，每个按钮重复写出 `svg` 属性）：唤醒=太阳、刷新=旋转箭头、
   设备=手机、版本=info、键盘=键盘矩形，`strokeWidth 2`、13/14px。与 `UiIcon` 同属线性风格
   但机制不同、线宽不同（1.8 vs 2）。
4. **Unicode / 文本字形图标**：输入按钮 `⌨`（client.js:3899，且与虚拟键盘的 SVG 键盘图标
   语义重复）、关闭 `✕`（1683、1927、4047）与 `×`（1078）两种叉、缩放 `−`/`+`（1951/1983）；
   键帽内文字 `⌫`、`↵`、`↑↓←→` 等。
5. **加载动画 / 手势层**：加载 spinner 为自带 SMIL `animateTransform` 的内联 SVG，
   描边写死 `#60a5fa`（4054–4071，不受 reduced-motion 控制）；手势轨迹为独立 SVG
   （4131–4145），点击标记为 CSS 圆环（4146–4159）。

以上图标均未走任何统一注册表，`label` 文本按钮（回控/切换流/详细信息等）与图标按钮混排。

### 2.5 细节浮窗 / 虚拟键盘与主面板的关系

- `AndroidKeyboard`（client.js:1608–1808）与 `AndroidDetails`（1885–2042）都 `...panelStyle`
  复用主面板底色/边框/字体，因此"看起来像"同一套；但标题栏、关闭按钮、控件半径与字号
  分别重写，视觉上只是近似。
- 虚拟键盘窗口宽度来自布局：104 键 760px、84 键 560px（布局定义 909–925 附近），
  普通面板宽度固定 288px（`PANEL_WIDTH`，client.js:19）。
- 输入条 `InputBarView` 在主面板与键盘窗口共用（1015–1084），是少数被复用的控件。
- 设备列表 `renderDeviceOptions`（3691–3729）和 tooltip（3990–4029）各自独立成块。

---

## 3. Android helper（`helper/`）

### 3.1 主题与资源

- 原生 XML 布局 `res/layout/activity_main.xml`，Material 主题：
  `Theme.Material.Light.NoActionBar`（日）/ `Theme.Material.NoActionBar`（夜），
  状态栏/导航栏随页面背景，夜间关闭 `windowLightStatusBar`。
- 圆角形状全部用 drawable：卡片/警告 16dp、主/次按钮 12dp、状态点椭圆 10dp。
- 字体走 Android 默认 sans，`sp` 字号：22（标题）/15（状态）/14（按钮/小标题）/
  13（辅助状态）/12（正文/按钮）/11（页脚）。
- 页面节奏：左右 20dp、上下 28dp，卡片内边距 16dp，卡片间距 14dp。

### 3.2 日 / 夜调色板（`values/colors.xml` vs `values-night/colors.xml`）

| 语义 | 日间 | 夜间 |
|---|---|---|
| page_bg | `#F3F5FA` | `#0F1218` |
| card_bg | `#FFFFFF` | `#181C24` |
| card_stroke | `#E4E8F0` | `#2A313D` |
| text_primary | `#1B1F27` | `#E8ECF3` |
| text_secondary | `#6B7482` | `#9AA4B5` |
| accent | `#3B6EF6` | `#7AA2FF` |
| button_primary_text | `#FFFFFF` | `#0A1020` |
| button_secondary_bg / text | `#EEF1F7` / `#2D3543` | `#232A35` / `#D8DFEC` |
| warning_bg / title / text | `#FFF6E5` / `#945A00` / `#70501F` | `#33260F` / `#FFD28A` / `#E6C38C` |
| status_green / red / amber / gray | `#22C55E` / `#EF4444` / `#F59E0B` / `#9CA3AF` | `#4ADE80` / `#F87171` / `#FBBF24` / `#6B7280` |
| icon_bg | `#3B6EF6` | `#3B6EF6`（不随夜间变化） |

- 与 DSH 宿主相比：暗色页面 `#0F1218` 与宿主深色底 `#151517` 同属蓝黑系，夜间强调色
  `#7AA2FF` 接近 DSH `deepseek-400` `#7AAAFF`（差一个通道），日间 `#3B6EF6` 与宿主
  `#4176E6` 不同值；仍属于"手写近似"而非共享 token。
- **日夜缺陷**：`bg_button_primary.xml` 的按下态写死 `#2F58CC`、
  `bg_button_secondary.xml` 的按下态写死 `#DDE4F0`，夜间模式下不会切换（主按钮夜间
  常态是 `#7AA2FF`，按下反而变深蓝；次按钮夜间常态是 `#232A35`，按下变浅灰），
  且按钮没有 ripple/`foreground`，只有按下 selector。

### 3.3 图标与运行时着色

- 唯一图标：`res/drawable/ic_logo.xml`，48dp 矢量：蓝色圆角方块（`@color/icon_bg`）+
  白色圆角矩形 + 蓝色键盘按键孔；同时作为桌面图标（`AndroidManifest.xml:9`）和页头
  56dp Logo（`activity_main.xml:27`）。
- 状态点为 `bg_dot.xml` 椭圆，由 `MainActivity` 运行时 `setTint` 成绿/琥珀/红/灰；
  服务状态文字按结果设为绿/次级/红（`MainActivity.java:115–150`）。
- 页面没有其他图标按钮；所有操作都是文字按钮。与 Web 面板的线性图标/插画图标不是同一来源。

---

## 4. 对照：DSH 宿主设计系统（面板运行时所在环境）

- Token 定义于 DSH `packages/client/ui-theme/src/styles/design-platform.css`，通过
  `body[data-ds-dark-theme]` 切换深色；面板使用的 `rgba(...)`、`#...` 均未引用这些变量。
- 关键别名：
  - 背景 `--dsw-alias-bg-base`（日 `#FFFFFF` / 夜 `#151517`）、`--dsw-alias-bg-layer-1/2/3`；
  - 文字 `--dsw-alias-label-primary/secondary/tertiary`；
  - 描边 `--dsw-alias-border-l1/l2/l3/l4`（暗色为白色 0.06/0.12/0.16/0.2，**0.5px 细线**）；
  - 状态 `--dsw-alias-state-business-primary`（日 `#4176E6` / 夜 `#7AAAFF`）、
    `state-warn/error/success-*`；
  - 圆角 `--dsw-radius-xs/sm/md/lg/xl/panel` = 4/8/12/16/20/28；
  - 字体 `--dsw-font-family`（带用户可配字体）、`--dsw-elevation-panel/prominent/soft`、
    动效 `--ds-ease-in-out`、`--ds-transition-duration-*`。
- 图标来自 `@deepseek-ai/dsh-client-ui-primitives` 轮廓图标组件（如 `IconCloseOutlineRegular`、
  `IconLoadingOutlineRegular`），配合 CSS Modules；AppCast 浮层使用 `--dsw-radius-panel`、
  `--dsw-alias-bg-layer-2`、`--dsw-elevation-prominent`，并尊重 `prefers-reduced-motion`。
- 宿主浮层的层叠区间为 60/65/70/71/100/1000/1100（见 DSH `FloatLayer.module.css` 注释），
  本插件 70–72 落在宿主抽屉/菜单附近。

---

## 5. 明确的不一致清单

1. **强调色三套**：Web `#60a5fa`（+ `#bfdbfe/#dbeafe` 家族）vs helper `#3B6EF6/#7AA2FF`
   vs DSH `#4176E6/#7AAAFF`。
2. **表面色 / 文字灰**：Web 面板自定义 13 种近似灰，helper 与 DSH 各有自己的日/夜体系；
   Web 只有深色，没有浅色主题，也未接宿主变量。
3. **圆角 7 档**（5/6/7/8/10/14/26）无 token；宿主是 4/8/12/16/20/28，helper 是 12/16。
4. **边框口径**：Web 1px/2px 白色透明层；宿主 0.5px hairline token；helper 1dp 描边。
5. **字体**：Web 全部写死 `system-ui`，未使用宿主品牌字体 token；helper 用 sp 系统字体。
6. **同一面板 4 套按钮实现**：`ToolButton`（7px 圆角/11px 字）、标题栏图标按钮（6px/24×24）、
   键盘标题按钮（6px/10px 字）、详情按钮（5px/12px 字 + 透明链接按钮）。
7. **图标 5 套来源**：Q 版插画（Web 品牌 + helper 是另一套蓝色键盘方块矢量）、Lucide 1.8
   `UiIcon`、标题栏手写 2.0 SVG、Unicode 字形（`⌨`、`✕`/`×`、`−/+`）、helper `ic_logo`。
8. **语义重复图标**：`⌨` 文本与键盘 SVG 都表示键盘；`✕`/`×` 两种关闭符号；`recent` 名称
   实际使用 Lucide `copy` 路径。
9. **浮动按钮是浅色**（`#eaf4ff` 白边圆形），面板是深色——像两套组件拼在一起。
10. **helper 夜间按下态**仍为日间色（`#2F58CC`、`#DDE4F0`）。
11. **z-index 70/71/72** 与宿主抽屉/菜单区间重叠。
12. **`ICON_DATA_URL` 与 `icon.webp` 手工同步**：当前一致，但 `tools/validate.mjs` 只校验
    `CLIENT_VERSION`，图标改版时容易漏改 client.js。
13. **交互状态缺失**：Web 内联样式无 hover/focus-visible/reduced-motion；禁用态仅一处有透明度；
    键盘用 `!important` 全局类覆盖，加载动画不响应 reduced-motion。

---

## 6. 整理建议（尚未实施）

### 6.1 统一原则

- **Web 面板以 DSH token 为准**：样式改为 `var(--dsw-..., fallback)`，让面板随宿主日/夜主题
  切换（视频/画面区域可继续固定黑底）；如果刻意保留深色，也应先建立一层本地语义 token
  （`--ac-bg`、`--ac-text`、`--ac-accent`…）集中定义，而不是散落 94 个字面量。
- **一套控件原语**：抽出 `Button`（primary/secondary/ghost/icon/toggle，含 hover/focus/
  disabled/active）、`IconButton`（24×24）、`Field`、`Card`、`Keycap`；统一圆角/字号/间距。
  推荐映射：圆角 `--dsw-radius-sm`（8，常规模块）/ `--dsw-radius-md`（12，容器）/
  `--dsw-radius-lg`（16，浮窗），字号 11（caption）/12（小字）/13（正文）；边框
  `--dsw-alias-border-l2/l3`；底部文字色 `--dsw-alias-label-primary/secondary/tertiary`；
  强调 `--dsw-alias-state-business-primary` 或保留品牌蓝但只留一个变量。
- **一套图标注册表**：集中一个 `UiIcon`（统一 24 viewBox、`strokeWidth 2`、24px 图标源的
  Lucide 路径表；或直接复用 DSH 图标组件，如果插件运行时能拿到 `require` 入口），
  覆盖 sun/refresh/smartphone/info/keyboard/arrow-left/home/recents/close/plus/minus/input。
  删除手写重复 SVG，删除按钮里的 Unicode 字形图标（键帽文字 `⌫/↵/方向键` 属于键帽标签，
  可以保留为文本）；把 `Icon` 重命名为 `BrandIcon` 以区分图片与线性图标。
- **品牌图标单一来源**：`icon.webp` 与 client.js 内联数据由脚本生成/校验；helper 的
  `ic_logo.xml` 要么改成与 `icon.webp` 同一品牌符号，要么明确它是独立 App 图标（并在文档
  中写明），不要出现"桌面 Q 版插画、Web 面板 Q 版插画、helper 蓝色键盘方块"三种识别。
- **z-index 避让**：从 70–72 调整到宿主约定中的空档（例如 66–68，或与宿主确认 overlay
  专属段位），避免被抽屉/菜单遮住或反向遮挡。
- **helper**：保持 Material XML 日夜体系，补齐 `button_primary_pressed` /
  `button_secondary_pressed` 到 `values` + `values-night`；把 accent 与 `icon_bg` 收口到
  同一组品牌 token，若追求跨端一致则对齐 DSH/Web 最终选定的品牌蓝（例如浅色 `#4176E6`
  / 深色 `#7AAAFF`，或统一 Web 的 `#60a5fa` 方案，需先定品牌色）。
- **校验**：在 `tools/validate.mjs` 增加 `ICON_DATA_URL` 解码后与 `plugin/icon.webp` 比对；
  可再加一条检查 client.js 不出现未列入白名单的裸色值（轻量 lint）。

### 6.2 建议顺序

- **P0（低风险、直接可见）**
  - 修 helper 夜间按下态颜色；
  - 消除 `⌨`/SVG 键盘重复、`✕`/`×` 混用、`recent` 用错 `copy` 路径；
  - 给标题栏图标按钮统一一个 helper（样式合并），去掉重复内联 SVG；
  - 给 `ICON_DATA_URL` 加校验；
  - 核对/调整 z-index。
- **P1（统一 Web 面板视觉）**
  - 建立本地 token 表并接入 DSH CSS 变量回退，统一圆角/字号/边框/灰阶/强调色；
  - 抽出 `Button`/`IconButton`/`Card` 原语，替换 4 套按钮实现；
  - 补 hover/focus-visible/disabled/reduced-motion；
  - 浮动按钮改深色或跟随 token，与面板成一套。
- **P2（跨端品牌统一）**
  - 统一 Web/helper 品牌图标与强调色，helper 日夜 token 对齐；
  - 将上述规范写成 `docs/style-guide.md` 并在新控件实现时引用。

---

## 7. 关键文件索引

- `plugin/client.js:19` 面板宽度；`101` 内联品牌图；`596–632` 按钮/面板基样式；
  `634–718` ToolButton/Icon/UiIcon；`1015–1136` 输入条与键帽样式；`1625–1808` 键盘窗口；
  `1885–2042` 详情浮窗；`3691–3729` 设备列表；`3740–4232` 主面板/底部操作栏/图标按钮；
  `4235–4253` 三个 overlay 注册。
- `helper/res/values/colors.xml`、`values-night/colors.xml`、`values/themes.xml`、
  `values-night/themes.xml`、`layout/activity_main.xml`、`drawable/*.xml`；
  `helper/src/.../MainActivity.java:115–150`。
- `plugin/icon.webp`、`plugin/package.json`（`./icon` 导出）、`tools/validate.mjs`（当前无图标校验）。
- DSH 侧参照：`packages/client/ui-theme/src/styles/design-platform.css`、
  `packages/client/ui-theme/src/styles/base.css`、`packages/computer-use/app-cast/src/client/FloatLayer.module.css`。

---

## 8. P0 实施记录（2026-12-16，分支 `fix/ui-p0-style`）

> 上文 §1–§7 保留为改动前的调研快照。P0 已完成项：

- **图标收口**：`client.js` 新增统一 `UI_ICON_SHAPES` + `UiIcon`（24 viewBox、2px 描边）
  与 `IconButton`（24×24 标题栏图标按钮）；移除 5 个重复内联标题栏 SVG 和
  `⌨`/`✕`/`×`/`−`/`+` 字形图标；输入按钮改用文本图标 `type`，最近任务改用卡片堆叠
  图标 `recents`，关闭按钮统一为线性 `x`；加载 spinner 与手势轨迹保持独立 SVG。
- **品牌图命名**：`Icon` 重命名为 `BrandIcon`（仍为内联 `ICON_DATA_URL` 图片）。
- **图标校验**：`tools/validate.mjs` 解码 `ICON_DATA_URL` 并与 `plugin/icon.webp`
  字节比较，不一致直接失败。
- **层级**：抽出 `Z_INDEX = { mirror: 66, keyboard: 67, details: 68 }`。补充发现：
  DSH 把 `shell.overlay` 挂在宿主自己的 `z-index: 20` 堆叠上下文里，因此这些数值实际
  只决定插件自身浮窗之间的顺序（同时避免在数值上占用宿主的 60/65/70/71 档位）。
- **helper 夜间按下态**：按下态改用 `@color/button_primary_pressed` /
  `@color/button_secondary_pressed`，`values` 与 `values-night` 各一套色值。
  **注意**：当前机器没有 Android SDK build-tools，`plugin/assets/dsh-field-helper.apk`
  尚未重建；发布前需在有 SDK 的环境执行 `bash helper/build.sh` 覆盖该 APK。

---

## 9. P1 实施记录（分支 `feat/ui-p1-style`）

- **共享样式表与语义 token**：`client.js` 新增 `PANEL_CSS`（通过 `ensurePanelStyles()`
  注入/更新 `<style id="dsh-android-panel-styles">`），`.dsh-android-ui` 上定义
  `--ac-*` 语义 token，优先引用 DSH `--dsw-*` 变量（深色值兜底）：
  surface/control/hover/border/text/accent/danger/warn/success/focus/shadow、
  radius xs/sm/md/lg、字号 11/12/13 与 keycap 10、动效时长/缓动。面板、虚拟键盘、
  详细信息浮窗和悬浮按钮因此跟随宿主日/夜主题与品牌字体。
- **控件原语**：
  - `Button`：`default` / `link` / `row` / `square` 变体 + `active`（输出
    `aria-pressed` 与 `.is-active`）+ `disabled`（原生 `disabled`）；替换原
    `ToolButton`、键盘标题按钮、详情缩放/链接按钮与设备行按钮。
  - `IconButton`：24×24 标题栏图标按钮，统一 hover/active/focus/disabled。
  - `Card`：浮窗表面（固定定位、圆角、描边、阴影、背景、字体），由主面板、
    虚拟键盘、详细信息浮窗共用；`is-capturing` 描边警示。
  - `BrandIcon` 保持品牌插画图片；`UiIcon` 保持线性 SVG。
- **交互与动效**：按钮/图标按钮/键帽/输入框补 hover、focus-visible（输入框为
  focus）、disabled；`prefers-reduced-motion` 关闭过渡与 spinner 动画；
  LOADING spinner 由 SMIL 改为 CSS keyframes；键帽移除 `!important` 覆盖。
- **浮动按钮**：`.dsh-android-fab` 从浅色 `#eaf4ff` 改为 `var(--ac-surface)` +
  token 描边/阴影/hover 强调色/focus-visible，与浮窗成一套。
- **文档**：`docs/architecture.md` 同步说明 `PANEL_CSS`、token 与控件原语。

---

## 10. P2 实施记录（分支 `feat/ui-p2-style`）

- **品牌图标统一**：helper 的独立蓝色键盘矢量 `helper/res/drawable/ic_logo.xml` 删除，
  改用与 Web 相同的品牌插画 `helper/res/drawable-nodpi/ic_logo.webp`（字节拷贝
  `plugin/icon.webp`），同时作为启动器图标与页头 Logo；`tools/validate.mjs` 增加
  helper 图标与 `plugin/icon.webp` 字节一致性校验。
- **强调色与日夜 token 对齐**：helper 强调色改为 DSH `state-business-primary`
  日 `#4176E6` / 夜 `#7AAAFF`；页面底、卡片、边框、主/次文字与状态色对齐 DSH
  `bg-module-platform` / `bg-layer-2` / `border-l3` / `label-*` / `state-*` 值；
  移除 `icon_bg`，`button_secondary_pressed` 夜间改为 `#4E5055` 以适配新的次按钮底色。
  Web `--ac-accent` 的回退值也改为 `#4176E6`（DSH 变量优先）。
- **规范文档**：新增 `docs/style-guide.md`，固化 token、字体、圆角、层级、控件原语、
  图标来源与实现检查清单。
- **注意**：helper 资源改动后需要再次执行 `helper/build.sh` 重建
  `plugin/assets/dsh-field-helper.apk`；当前工作区的 APK 是 P0/P1 时期的构建，尚未包含
  P2 的图标/配色。
