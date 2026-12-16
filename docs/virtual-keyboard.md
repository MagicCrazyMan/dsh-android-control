# 虚拟键盘独立窗口调研

> 调研分支：`docs/virtual-keyboard`（已合并到 `main`）
> 对象：`dsh-android-control`（当前版本 `0.12.6`）  
> 目标：新增虚拟键盘功能，且虚拟键盘作为**单独的窗口**存在  
> 本文件记录调研与设计；实现状态见下方“实现状态”。
> 2026-12-15 已按用户反馈更新：确认窗口形态、输入条互斥迁移、104/84
> 标准布局、允许自动切换 ADBKeyboard；另附输入框同步问题专项（见
> [input-sync.md](input-sync.md) 与第 9 节）。

## 实现状态

已按本设计在 `feat/virtual-keyboard` 分支实现（随后合并到 `main`）：

- 第二个 `shell.overlay` 条目 `android-keyboard`、独立拖动/位置记忆、104/84 键布局切换（默认 104）；
- 按后续反馈，收起主面板会同时关闭虚拟键盘窗口并恢复输入法（覆盖下方早期
  “收起镜像面板不会带走它”的调研结论）；
- 工具栏返回/主页/最近任务键，粘性 Shift/Ctrl/Alt/Win、本地 CapsLock；
- 输入条与镜像面板互斥移动，`keyboardUi` 共享输入状态；点击手机输入框只弹输入条；
- 打开键盘窗口时保存并切换 ADBKeyboard，关闭时恢复（备份为 Host 进程内按序列号保存）；
- `POST /android/key`（scrcpy `keyWithMeta` + adb `input keycombination`/`keyevent` 回退）与
  `POST /android/ime`；输入条就绪时可打印字符/退格/回车优先走 `/android/input`
  的完整文本 + revision 同步，而不是逐个 `/android/text`。
- 后续 P1 捕获模式：工具栏「捕获」把电脑键盘 `event.code` 映射为 Android 按键并经
  `/android/key` 发送，支持修饰键/CapsLock/NumLock 合成、按键按下高亮/松开熄灭、输入条互斥关闭与
  点击外部/失焦自动退出；详见 `docs/keyboard-capture.md`（`docs/keyboard-capture` 分支）。
- 虚拟键盘按钮点击为按下高亮、松开恢复，并移除点击后的白色焦点描边。
- P2：捕获开启时自动检测并尝试 `navigator.keyboard.lock`（不请求全屏）；不支持时直接
  提示不支持，成功显示完整捕获状态，失败提示原因并保留基础捕获，退出时 unlock。

首版简化：按键不支持长按连发；数字小键盘固定按数字/运算符发送，NumLock 仅发送系统
NumLock 键；宿主 IME 备份不跨插件重载持久化。

## 结论摘要

1. **“单独窗口”建议落在 DSH Web 页面内的独立悬浮窗口**：在 `shell.overlay`
   注册第二个条目 `android-keyboard`，与现有镜像窗口 `android-mirror` 平级。
   它有独立的显示/关闭、拖动位置、层级和生命周期；收起镜像面板不会带走它。
   DSH 没有“插件专用浏览器窗口”的受支持接口，也不建议由 Host 提供 HTML 页面
   再嵌入（会失去主题/语言和布局一致性）。
2. **输入条与虚拟键盘互斥并“随窗口移动”**：虚拟键盘未打开时，使用镜像面板
   原有的输入条；虚拟键盘打开时，输入条隐藏并从镜像面板移动到虚拟键盘窗口顶部
   （同一份输入状态，不复制两套）。输入条继续负责宿主输入法（中文/emoji），
   可点击键盘负责标准物理键盘的全部按键。
3. **输入通道复用现状 + 新增一个按键接口**：
   - 可打印字符、退格、回车继续走现有 `POST /android/text`；
   - 新增 `POST /android/key`，负责 Tab/Esc/方向键/Del/Home/End/系统导航键和
     Ctrl/Alt/Shift 组合键；
   - 有 scrcpy 视频会话时走控制通道（毫秒级，现有
     `encodeKeycode(action, keycode, repeat, metaState)` 已具备 metaState/repeat
     字段）；没有控制通道时回退 adb `input keyevent`，组合键回退
     `input keycombination`（Android 14 可用，旧版本需降级提示）。
4. **中文输入不做“屏幕上的拼音键盘”**：v1 用宿主输入法在文本条里输入中文/emoji，
   继续走 `/android/text` → ADBKeyboard 广播；虚拟键盘按键只发送确定字符和按键。
   屏幕拼音键盘需要词典/候选词/手机 IME 差异处理，投入大且收益有限，不建议首版做。
5. **键盘布局只提供 104 / 84 两套可切换预设**（ANSI 标准布局）：104 是带数字
   小键盘的标准全尺寸，84 是不带数字小键盘的紧凑布局。不提供 87、108 等其它
   配列，也不再提供 108 的右上角额外 4 键。两套布局的键数、分区和键位映射见 4.2 节。
6. **允许自动切换到 ADBKeyboard 隐藏手机软键盘**：打开虚拟键盘时保存当前 IME
   并切到 ADBKeyboard，关闭时恢复（仅在仍为 ADBKeyboard 时恢复，避免覆盖用户
   中途手动切换）。非 ASCII 文本输入同样走 ADBKeyboard。
7. **无视频流时的延迟是主要体验风险**：键盘窗口独立存在，镜像关闭或切到图片流后
   scrcpy control 不可用，逐键走 adb 大约 100–200 ms/次。实测 bundled
   scrcpy-server 可以 `video=false control=true` 单独起一个控制会话（见第 8 节），
   可作为后续优化；v1 先保证正确回退，不把控制会话改造绑死在首版里。
8. **现有输入条的内容不同步/乱序问题**单独调研见 [input-sync.md](input-sync.md)。
   用户已确认采用该方案：用“全量目标文本 + 单调 revision”替代客户端增量基线，
   Host 侧维护 last-applied 文本并做原子 diff 应用；初始同步要等待并重试手机
   字段读取。不建议每次按键都对手机做“全量清空重写”，时间戳本身也不足以解决
   手机侧修改。

## 1. 需求理解与范围

“虚拟键盘”在远程控制语境下有两种常见理解，本调研以第一种为主：

| 理解 | 说明 | 结论 |
|---|---|---|
| A. 控制端（DSH Web）的屏幕虚拟键盘，独立窗口 | 用户在浏览器里点击按键，按键注入到手机焦点 | **推荐，按此设计** |
| B. 浏览器级弹窗（`window.open`） | 键盘成为操作系统级独立浏览器窗口 | 不作为首版；DSH 无插件专用窗口路由，独立 HTML 与 DSH UI/鉴权/主题约定冲突 |
| C. 手机端悬浮键盘/自定义 IME | 手机上出现一个浮窗键盘 | 与仓库“无 root、端上不常驻 agent、纯 adb”的定位冲突；如确实需要需单独立项 |

“单独窗口”在 DSH 里的准确落点是 `shell.overlay` 浮层：它本来就是 frame-wide
的浮层，现有手机画面面板就是其中一个条目。再注册一个条目，就是与镜像面板并列、
互不隶属的第二个窗口。

## 2. 现状盘点

### 2.1 现有输入链路

```
镜像面板输入条（client.js 内嵌 <input>）
  └─ 30 ms 防抖增量 → POST /android/text
       ├─ ASCII 且 scrcpy control 就绪 → ScrcpyControl.text/key(67|66)
       └─ 否则 → adb：input keyevent 退格 / ADBKeyboard B64 广播 / input keyevent 66
```

关键代码位置：

| 位置 | 现状 |
|---|---|
| `plugin/client.js:1958-1970` | 只注册了一个 `shell.overlay` 条目 `android-mirror` |
| `plugin/client.js:876-982` | 输入条开关、输入框预填、IME 轮询、文本增量同步 |
| `plugin/client.js:1872-1927` | 输入条嵌在镜像面板底部 |
| `plugin/index.js:466-495` | `GET /android/ime`：`dumpsys input_method` 解析编辑器状态 |
| `plugin/index.js:529-548` | `GET /android/field`：读取焦点输入框内容（密码/占位符不载入） |
| `plugin/index.js:762-812` | `POST /android/text`：退格 / ASCII 文本 / 回车 |
| `plugin/lib/control.js:98-106` | `encodeKeycode(action, keycode, repeat, metaState)` 已支持 metaState 与 repeat |
| `plugin/lib/control.js:399-415` | `text()` 与 `key()`；`key()` 目前固定 metaState=0 |
| `plugin/lib/scrcpy.js:452-461` | scrcpy-server 只随视频流启动，`control=true` 与视频绑定 |
| `plugin/lib/scrcpy.js:514-520` | 控制通道只在一个视频流会话内 attach；流停止即失效 |
| `plugin/lib/scrcpy.js:496` | 控制 socket 必须紧跟视频 socket 连接（视频流模式下） |
| `plugin/lib/device.js:24-58` | `KEY_CODES`：工具层已有 home/back/enter/delete/tab/escape/方向键等映射 |
| `plugin/lib/device.js:1162-1204` | `inputText()`：ADBKeyboard 检测/切换、Unicode 广播、`input text` 回退 |

现状结论：

- 面板**没有任何独立按键按钮**，只能通过文本输入条打字；Back/Home/Tab/方向键等
  只能由模型工具 `android_key` 或 `android_shell` 触发。
- 输入能力与视频流强绑定：视频流关闭/失败时只剩余 adb 输入通道，键盘功能若要做
  “独立窗口”必须接受 adb 回退或额外做控制会话。
- 输入条状态（`sentTextRef` 基线）只存在于镜像面板组件内；任何第二输入源直接往
  手机焦点打字都会让它失步。

### 2.2 DSH 客户端窗口能力

通过 `cordis_inspect` 读取当前运行实例的 `Slots.listSubTree` / `Service`：

- `shell.overlay` 是 root 作用域的 **list** 槽位：可以注册多个条目，按 `id` 区分，
  每个条目有独立组件实例和生命周期；当前条目 id 是 `android-mirror`。
- `ui-layout` 的 `AppFrame.module.css` 里 `.overlayLayer` 是
  `position:absolute; inset:0; pointer-events:none`，子条目需自己设置
  `pointer-events:auto`（现有面板已通过 `panelStyle/buttonStyle` 做到）。
- 多个条目的 DOM 顺序决定同 `z-index` 时的叠放；需要时可用浮层内自己的层级值。
  `app-cast` 插件就是 `shell.overlay` 里 portal 到 `document.body` 渲染多个浮窗，
  并自行维护位置、缩放与叠放次序的现成参考。
- DSH 没有给插件提供“打开独立浏览器窗口”的受支持 API；官方实践要求 UI 走 slot，
  不建议 Host 返回 HTML 再 iframe。若强行 `window.open` 打开同一 DSH 页面，会加载
  整套应用外壳，无法只保留键盘窗口。

因此“另一个窗口”在当前架构下的自然实现就是第二个 `shell.overlay` 条目
（或同一浮层管理器里的第二个窗口，见 3.1）。

### 2.3 设备与输入法实测

本机已连接 OnePlus 8T（Android 14 / SDK 34，Wi-Fi）：

- 当前 IME 为 `com.google.android.inputmethod.pinyin/.PinyinIME`；
  `com.android.adbkeyboard` 已安装（versionName 2.0）。
- `adb shell input` 支持 `keyevent`、`text`、`keycombination`、`draganddrop` 等；
  `input keyevent` **不支持** metaState 参数；`keycombination` 在 Android 14 可用，
  旧版本不保证存在。
- ADBKeyboard v2.0 广播动作：`ADB_INPUT_TEXT`、`ADB_INPUT_B64`、`ADB_INPUT_CHARS`、
  `ADB_INPUT_CODE`、`ADB_INPUT_MCODE`、`ADB_EDITOR_CODE`、`ADB_CLEAR_TEXT`。
  从公开源码看按键类广播通过 `InputConnection.sendKeyEvent` 发出，且只发
  `ACTION_DOWN`（设备上 v2.0 的具体 extras 未逐一实测）；因此不适合作为完整键盘
  事件通道，它适合提交 Unicode 文本与 IME 动作（沿用现有 `/android/text` 用法即可）。
- 现有 `/android/text` 的 scrcpy 路径对 ASCII 用 `TEXT`，对控制字符用 `KEYCODE`；
  adb 路径对 Unicode 走 ADBKeyboard B64 广播。

## 3. 方案对比

### 3.1 窗口形态

| 方案 | 做法 | 优点 | 代价/风险 |
|---|---|---|---|
| **A. 第二个 `shell.overlay` 条目（推荐）** | 新增 `android-keyboard` 组件注册到同一 list 槽 | 与镜像窗口平级、独立挂载/关闭/拖动；符合 DSH slot 规则；不动现有窗口结构 | 两个组件需通过模块级 store/localStorage 共享开合状态；输入逻辑需从镜像组件抽出来 |
| B. 单条目内自建浮窗管理器 | 镜像组件内部同时渲染镜像窗 + 键盘窗 | 共享状态最简单，可统一叠放顺序 | 现有 1900 行组件继续膨胀；键盘生命周期被镜像组件绑架；与“独立窗口”语义弱 |
| C. 浏览器弹窗 | `window.open` 打开单独页面 | 真正 OS 级独立窗口，可拖到另一显示器 | DSH 无受支持插件窗口页面；独立 HTML 失去主题/locale/鉴权便利；违反 DSH UI 实践 |
| D. 手机端悬浮键盘 | 自研 IME/悬浮窗 APK | 手机本地可用 | 需要安装/维护 APK、与仓库“无 root、端上不常驻”定位冲突；超出本次 UI 功能范围 |

**推荐 A**。用第二个 `shell.overlay` 条目实现独立窗口，视觉和交互上都是两个互不
隶属的浮窗；共享状态只保留一个很小的模块级 external store（开合状态，并可持久化
位置）。

### 3.2 按键注入通道

| 通道 | 能力 | 延迟 | 依赖 | 建议 |
|---|---|---|---|---|
| scrcpy control `KEYCODE` (type 0) | 任意 Android keycode，带 `metaState`、`repeat`；14 字节消息 | 毫秒级 | 存在视频流会话且 `control.ready` | **特殊键/组合键快路径** |
| scrcpy control `TEXT` (type 1) | ASCII 文本，按 KeyCharacterMap 事件注入；每条 ≤300B | 毫秒级 | 同上 | **可打印 ASCII 快路径**（已有路由） |
| adb `input keyevent` | 系统/导航键、Tab、Enter、方向键等；支持 `--longpress` | 约 100–200ms/次 | 永远可用（只需 adb） | **无控制通道时回退** |
| adb `input keycombination` | 组合键（Android 14+） | 约 100–200ms/次 | Android 14+ | 无控制通道时的组合键回退；旧版降级/提示 |
| ADBKeyboard 广播 | Unicode 文本、编辑器动作；按键事件仅 DOWN 且依赖输入连接 | 约 100–200ms/次 | 已安装且为当前 IME | **仅用于中文/emoji 文本与 IME action** |
| 手机自身 IME | 用户手机上的拼音/手写等 | 取决于手机 | 当前 IME 可见 | 不作为虚拟键盘实现基础；避免与宿主键盘争抢 |

重要细节：

- `ScrcpyControl.encodeKeycode` **已经支持** `metaState` 与 `repeat`，只是
  `ScrcpyControl.key()` 目前只传 0。新增一个带 metaState/repeat 的按键方法即可，
  不需要改 scrcpy 线协议。
- scrcpy control 的 `KEYCODE` 队列已通过 `#enqueue` 串行化；但 HTTP 请求的到达
  顺序不保证等于点击顺序，**客户端必须串行发送按键请求**，或 Host 端提供批量/
  序列化接口。
- `/android/text` 目前是“增量语义”：请求里的 `backspaces` 表示先删 N 个再追加
  `text`。虚拟键盘若直接发单字符请求（`backspaces:0, text:'a'`）本身不依赖基线，
  但镜像面板输入条的 `sentTextRef` 会因此失步；见 3.3。
- 系统键（Back/Home/Recents/Power/音量）不适合走 `TEXT`/ADBKeyboard，统一走
  `KEYCODE` 或 adb `input keyevent`。

### 3.3 与现有面板输入条的关系

现状输入条在镜像面板内部（`client.js:1872-1927`），且点击手机输入框会自动弹出
（`refreshIme` → `openInputBar(true)`）。

**用户已确认：互斥 + 移动。**

- 虚拟键盘**未打开**：使用镜像面板里原有的输入条（行为不变）。
- 虚拟键盘**打开**：镜像面板输入条隐藏，输入条“移动到”虚拟键盘窗口顶部
  （同一组件、同一状态）；虚拟键盘关闭后，输入条回到镜像面板。
- 实现要点：
  - 输入状态（`inputOpen`、`inputValue`、已发送基线/revision、`imeState`、
    IME 组合态、自动弹出标记、同步队列）从 `AndroidMirror` 组件内部提升到
    模块级 shared store（或由浮窗管理器统一持有）；
  - 镜像面板和 `AndroidKeyboard` 都订阅同一份 store，并都只渲染一个
    `InputBar` 组件；`keyboardOpen ? 镜像不渲染 : 键盘窗口不渲染`，避免两个
    `<input>` 同时存在；
  - 移动 UI 时保留草稿内容与输入状态；如需保持焦点/光标位置，可让同一个
    `InputBar` 通过 portal 切换父容器，或简单接受一次聚焦重建（值为空时影响小）；
  - 自动弹出逻辑只有一个目标：`keyboardOpen` 时弹出键盘窗口内的输入条，
    否则弹出镜像面板输入条；手机输入框获得焦点/点击后触发的检测继续复用。
- 屏幕上的标准键盘按键（字母/数字/F 区/编辑区/小键盘）直接往手机发送确定的
  字符或按键；文本条仍承载宿主 IME（中文/emoji）的增量/全量同步。

### 3.4 无视频流时的独立控制会话（可选增强）

键盘窗口独立于镜像窗口，用户可能收起镜像后继续用键盘；也可能在图片流模式下
使用键盘。此时 `ScrcpyStream.control` 为 `null`，只能回退 adb。

已在设备上做了协议探针（详见第 8 节）：bundled `scrcpy-server` 以
`audio=false video=false control=true` 启动时：

- 只绑定并接受 **一个** socket；
- 该 socket 先收到 1 字节 dummy + 64 字节设备名（无 codec id/视频流）；
- 之后同一 socket 直接接收控制消息（发送非法 type 99 触发
  `ControlProtocolException`，服务端日志证实）。

这说明可以做“纯控制 scrcpy 会话”：镜像流未运行时，键盘打开期间按需启动，
关闭键盘且无镜像时停止，从而保持毫秒级按键延迟且不启动视频编码。需要新增/
拆分 `ScrcpyStream` 的会话管理（当前 `#runSession` 假定视频握手 + 第二个控制
socket），并处理端口转发/进程清理/断线重连。建议作为 Phase 2 优化，不在 v1
强制依赖。

## 4. 推荐设计（v1）

### 4.1 窗口与注册

- 在 `client.js` 的 `apply()` 中注册两个 `shell.overlay` 条目：
  - `android-mirror`（现有，order 90）；
  - `android-keyboard`（新增，order 91，独立组件 `AndroidKeyboard`）。
  参考 `session-log-export` 的两次 `ctx.slots.inject('shell.overlay', ...)` 写法。
- 共享状态用模块级 external store（`open`），或把 `open` 存在 localStorage；
  位置单独用 `KEYBOARD_POS_KEY` 持久化，避免与镜像面板位置混淆。
- 输入条的共享状态（`inputOpen`、`inputValue`、同步 revision/基线、`imeState`、
  自动弹出标记）也放在同一个模块 store 中：镜像面板和键盘窗口只渲染同一个
  `InputBar`，按 `keyboardOpen` 二选一挂载（互斥移动，见 3.3）。
- 窗口外观与交互：
  - 标题栏：图标/标题“虚拟键盘”、设备标识（可选）、拖动区域、最小化/收起、
    关闭、布局切换（104/84 键）；
  - 独立拖动与位置持久化，窗口尺寸变化和 viewport resize 时 clamp 在视口内；
  - `position: fixed` / overlay 内，`pointerEvents: 'auto'`，不拦截底层页面点击；
  - 镜像面板标题栏新增一个独立的“虚拟键盘”按钮（与现有 ⌨ 输入条按钮区分）
    开关键盘窗口；键盘窗口关闭/收起不关闭镜像；镜像面板收起不卸载键盘窗口
    （键盘组件独立挂载）。
- 启动/发现入口：
  - 镜像面板原有 ⌨ 按钮：虚拟键盘关闭时开关镜像面板内嵌输入条；可另加/复用
    一个明确的“虚拟键盘”按钮（或标题栏布局/键盘图标）开关独立键盘窗口；
    两者需要区分：点击手机输入框自动弹出的是**输入条**，不强制展开整个虚拟
    键盘窗口，避免每次点输入框都弹出大键盘。
  - 若镜像面板未打开、键盘也关闭，仍先打开镜像面板再用 ⌨ 打开键盘（避免额外
    常驻悬浮按钮；如用户要求真正独立入口，可再加一个小悬浮 ⌨ 按钮）。
- 设备状态：
  - 键盘窗口复用 active device（`/android/ime`、`/android/info` 或 `/android/devices`），
    显示“已连接/未连接/输入框未聚焦”等简要状态；
  - 切换设备由镜像面板的设备列表负责，键盘窗口自动跟随活动设备。
- 虚拟键盘窗口打开时保存当前 IME 并切到 ADBKeyboard（若已安装），关闭时恢复；
  详见 4.5。该自动切换仅由**虚拟键盘窗口**开合触发，镜像面板内嵌输入条的
  现有按需切换逻辑不变。

### 4.2 键盘布局与按键行为

**按用户确认：只提供 104 键、84 键两套标准 ANSI 布局，可切换；本质是“有小键盘”
与“无小键盘”两个版本。** 不提供 87、108 等其它配列，也不提供非标准紧凑配列；
“标准布局”指常见美式 ANSI 物理键盘键位，不是手机软键盘的字母分页布局。两套都
在窗口内按实际比例渲染，切换入口放在
虚拟键盘窗口标题栏（例如 `104键 | 84键` 分段按钮），选择写入
localStorage（`dsh-android-control-keyboard-layout`，默认 104 键，可改）。

#### 两套标准布局定义

| 预设 | 键数构成 | 区域 | 说明 |
|---|---|---|---|
| **104 键**（ANSI 全尺寸） | 104 | 功能行 16（Esc+F1–F12+PrtSc/ScrollLock/Pause）+ 主键区 61 + 编辑区 6（Ins/Home/PgUp/Del/End/PgDn）+ 方向键 4 + 小键盘 17 | 标准美式 ANSI 104 键；**不增加 108 的右上角 4 个额外键** |
| **84 键**（75% 紧凑 ANSI，无小键盘） | 104 − 17（数字小键盘）− 3（ScrollLock/Insert/Menu）= 84 | 104 的全部功能区（F 区、编辑区、方向键）压缩重排：F 区紧贴主区，右侧一列放 Del/Home/PgUp/PgDn/End，方向键嵌在右下 | 不带数字小键盘；去掉 `ScrollLock`、`Insert`、`Menu`（Context Menu）三键并压缩键间距；保留 F 区和方向/常用编辑键。不同品牌 84 配列细节略有差异，首版采用这一常见标准 |

说明：

- 两套布局的**按键标签和键位**按 ANSI 标准绘制，不额外塞入 Android 导航键
  （Back/Home/Recents 不属于标准 104/84 配列）。用户已确认可以加入，因此
  放在**虚拟键盘窗口工具栏**（独立于键位区），不修改标准布局本身：
  `◁ Back(4)`、`○ Home(3)`、`□ Recents(187)`，走 `/android/key`。
- 104 键就是标准全尺寸（带小键盘），没有任何右上角额外键；不再实现 108 的
  媒体/音量键。
- 窗口尺寸：104 键最宽、84 键最窄；窗口默认宽度按当前布局计算并允许用户调整
  （或按视口缩放键帽），窗口 resize 时键帽等比缩放并保持可点击；两套布局切换时
  重新计算窗口宽度/clamp 在视口内。移动端窄屏优先保证点击可用，可退化为横向
  滚动或更小键帽。

#### 按键行为

1. **可打印字符**（字母、数字、符号、小键盘数字/运算符）：按当前 Shift/CapsLock
   状态换算成最终字符，走 `POST /android/text`（确定字符，不依赖手机 IME 的
   拼音/键盘映射）。Shift 采用 sticky（点一次作用于下一键，双击锁大写）；
   CapsLock 为本地开关；再点取消。
2. **修饰键**：`Ctrl`/`Alt`（104 有左右两份，84 紧凑布局至少保留左侧/右侧
   各一份，按实际键位渲染）采用 sticky，作用于下一键；组合键走 `POST /android/key` 带
   modifiers（Host 转 metaState），例如 Ctrl+A/C/V/X/Z、Ctrl+Shift+Z。
   `Win`/`Meta` 键按 Android KEYCODE_META_LEFT/RIGHT 或 META_META_ON 映射，
   行为取决于目标 App；`Menu`（仅 104 有）发 KEYCODE_MENU。
3. **编辑/功能键**：`Backspace`、`Delete`、`Enter`、`Tab`、`Esc`、`Insert`、
   `Home`、`End`、`PgUp`、`PgDn`、方向键、`F1–F12`、`PrtSc/SysRq`、
   `ScrollLock`、`Pause/Break` 走 `POST /android/key`（编辑类 Backspace 可继续
   用 `/android/text` 的 backspaces）。`Fn` 不属于标准 104/84 物理键，不做。
4. **小键盘**：数字/`+ - * / .` 作为文本字符发送（NumLock 本地状态，关时按标准
   映射为方向/Home/End 等也可，首版可简化为 NumLock 常开）；Numpad Enter 走
   Enter。若后续需要计算器类 App，再评估发送 Android NUMPAD_* keycode。
5. **工具栏 Android 导航键**：`Back(4)`、`Home(3)`、`Recents(187)` 走
   `/android/key`；位于窗口工具栏（键位区之外），两套布局都可用。
6. **长按重复**：Backspace、Delete、方向键支持按住重复（客户端定时器循环，或
   Host `repeat`），v1 客户端控制节奏、Host 限制上限。
7. **文本条**：仍在虚拟键盘窗口顶部（互斥移动，见 3.3），负责中文/emoji 与宿主
   IME；可点击键盘不提供拼音输入层。
8. **光标归一化**：用户已允许在输入条打开/建立字段会话时发送
   `KEYCODE_MOVE_END`，将手机光标移到末尾，使面板的“末尾追加/退格”模型与手机
   一致；随后再读取字段文本（若先读到选区/中间光标，仍以移动后的末尾状态为
   准），并在状态区说明“按末尾编辑”。

客户端发语义键名/修饰键，Host 维护 Android keycode 表，避免两端常量漂移。
参考映射（Android `KeyEvent` 常量）：

| 虚拟键/类别 | 发送方式 | Android keycode / 备注 |
|---|---|---|
| 可打印字符（字母/数字/符号/小键盘字符） | `/android/text { backspaces:0, text }` | 复用 scrcpy TEXT / ADBKeyboard 快路径；无需 keycode |
| Backspace | `/android/text { backspaces:1 }` 或 `/android/key` | KEYCODE_DEL = 67；`/android/text` 已有路径 |
| Enter | `/android/text { submit:true }` 或 key | KEYCODE_ENTER = 66 |
| Tab / Esc / Space | `/android/key` 或 text `' '` | 61 / 111 / 62（空格建议 text） |
| Delete（向前删） | `/android/key` | KEYCODE_FORWARD_DEL = 112 |
| Insert | `/android/key` | KEYCODE_INSERT = 124 |
| 方向键 | `/android/key` | UP=19 DOWN=20 LEFT=21 RIGHT=22 |
| Home / End（编辑） | `/android/key` | KEYCODE_MOVE_HOME=122、MOVE_END=123（不是系统 Home=3） |
| PageUp / PageDown | `/android/key` | 92 / 93 |
| F1–F12 | `/android/key` | 131–142 |
| PrintScreen/SysRq | `/android/key` | KEYCODE_SYSRQ=120 |
| ScrollLock | `/android/key` | KEYCODE_SCROLL_LOCK=116 |
| Pause / Break | `/android/key` | KEYCODE_BREAK=121 |
| Menu / Context Menu | `/android/key` | KEYCODE_MENU=82 |
| Win/Meta | `/android/key` 或 modifier | KEYCODE_META_LEFT=117 / RIGHT=118；组合时用 META_META_ON |
| CapsLock / NumLock | 本地状态为主 | KEYCODE_CAPS_LOCK=115 / NUM_LOCK=143（视需要发送） |
| Ctrl/Alt/Shift 组合 | `/android/key` 带 modifiers | scrcpy control 用 metaState；adb 回退 `input keycombination`；字母组合使用 KEYCODE_A=29…Z=54 等 |
| Android 系统导航 | 工具栏按钮（非布局键） | Back=4、Home=3、Recents=187；走 `/android/key`，不能走 InputConnection |

> 注：F 区、PrintScreen、ScrollLock、Pause、Win、Menu 等键在 Android 上并非所有
> App 都响应（多数普通 EditText 忽略），但键位仍需按标准布局呈现并发送对应
> keycode；应用无响应属于目标 App 行为，不是键盘错误。`KEYCODE_HOME=3` 是系统
> Home，不是编辑用的行首。

### 4.3 Host 接口设计

#### 新增 `POST /android/key`

请求（JSON，小 body，限制 4KB）：

```json
{ "key": "back", "modifiers": ["ctrl", "shift"], "repeat": 1 }
```

或允许数字 keycode（受白名单/范围校验）：

```json
{ "keycode": 61 }
```

- `key` 复用/扩展 `device.js` 的 `KEY_CODES` 命名；必须拒绝未知名/越界 keycode。
- `modifiers` 仅允许 `shift|ctrl|alt|meta`，Host 映射为 Android metaState
  （`META_SHIFT_ON=0x1`、`META_ALT_ON=0x2`、`META_CTRL_ON=0x1000` 等；组合键通常
  需要同时带 LEFT 位，需对照 Android KeyEvent 常量测试）。
- `repeat` 限制在合理范围（例如 1–50；按键长按仍主要靠客户端）。
- 执行逻辑：
  1. `scrcpy.control?.ready` 为真：调用 `control.keyWithMeta(keycode, metaState, repeat)`
     （或 down/up 方法），与现有手势/文本队列共享 `#enqueue`；
  2. 否则 `controller.exclusive` 内 resolve + `ensureAwake` + adb：
     - 单键：`input keyevent [--longpress] <code>`；
     - 带 modifiers：优先 `input keycombination -t <ms> <modCodes...> <code>`（需
       探测 Android 版本/命令是否存在），否则返回明确错误；
  3. 返回 `{ ok: true, via: 'scrcpy'|'adb', latencyMs }`。
- 不新增模型工具，不改 `android_key`/`android_text` 对 Agent 的行为；新接口只供
  面板客户端使用，仍由 DSH carrier 统一鉴权。

#### 复用现有接口

- `POST /android/text`：可打印字符、退格、回车。客户端对快速连续输入做串行队列，
  可在 15–30ms 窗口内合并连续可打印字符减少请求数；遇到功能/导航键前先 flush
  队列，保证事件顺序。
- `GET /android/ime`、`GET /android/field`：键盘窗口显示输入框状态、自动预填、
  判断 `confirmable`；可扩展返回 `adbKeyboardInstalled`/`currentIme` 以便 UI
  提示中文输入依赖（或复用 `/android/info`）。
- 不需要新增浏览器端口/路由鉴权逻辑，继续用 `ctx.inject(['webServer','connection'], ...)`
  内的 `register`。

#### Host 代码改动点

- `plugin/lib/control.js`：新增 `keyWithMeta`/`keyDown`/`keyUp`（发送
  `encodeKeycode(action, keycode, repeat, metaState)`），保持现有 `key()` 兼容；
  另加事务级 `applyTextEdit`（把退格/文本/回车放在同一个 `#enqueue` 任务内），
  作为输入同步修复的一部分（见 [input-sync.md](input-sync.md)）。
- `plugin/lib/device.js`：扩展 key 名称表（`move_home`/`move_end`/`insert`/
  `forward_del`/`break` 等），新增 adb key 注入方法与 `keycombination` 探测/
  回退；改进 `focusedFieldText`；新增当前 IME 保存/切换/恢复辅助。
- `plugin/index.js`：注册 `KEY_PATH = '/android/key'` 路由、校验请求、选择
  scrcpy/adb 路径；必要时把 `TEXT_PATH` 的公共部分抽成函数；新增 stateful
  输入同步路由（`POST /android/input` 或扩展 `/android/text`）与
  `POST /android/ime`（`use-adb-keyboard | restore`）。
- 不需要改 `lib/scrcpy.js` 的协议解析（除非后续做 control-only 会话）。

### 4.4 客户端结构

- `plugin/client.js`（当前 1971 行、单文件 bundle）：
  - 抽出窗口位置/拖动/clamp 等已有辅助函数供两个窗口复用；
  - 新增 `AndroidKeyboard` 组件 + 小型模块级 store（`keyboardOpen` 与输入条
    `inputOpen/inputValue/revision/imeState` 等共享状态与订阅）；
  - 注册第二个 `shell.overlay` 条目 `android-keyboard`；
  - 按“互斥 + 移动”实现：把原输入条的 `inputOpen/inputValue/imeState/
    sentTextRef/syncTimer/composition` 逻辑从 `AndroidMirror` 抽到共享
    `InputBar` 组件/hook；`keyboardOpen` 为真时只在 `AndroidKeyboard` 渲染，
    为假时只在 `AndroidMirror` 渲染；草稿和同步状态在移动时保持；
  - 输入条与虚拟键盘的同步协议按 [input-sync.md](input-sync.md) 改造：
    全量目标文本 + 单调 revision、客户端 single-flight、Host 原子应用，不再
    依赖乐观增量基线与失败回滚；
  - 保持 DSH 客户端插件约束：不导入其他 Harness 包、不改 `document.body`、
    定时器/监听在卸载时清理、样式继续用内联或组件局部样式。
- 输入顺序与错误处理：
  - 所有输入请求客户端 single-flight 串行；输入状态每次变化递增 revision，
    只发送最新状态；功能键前 flush 文本队列；
  - 展示最近一次发送结果/延迟（沿用现有 `status` 风格）；手机离线或无焦点时
    给出可读提示，不静默失败。
- 状态持久化：
  - 键盘窗口位置 `dsh-android-control-keyboard-pos`；
  - 键盘布局 `dsh-android-control-keyboard-layout`（`104`/`84`，默认 104）；
  - 是否记住开合状态可选（建议至少记住位置；开合可选，避免刷新后意外弹出）；
  - Shift/Ctrl 状态仅会话内保持，不持久化。

### 4.5 中文/Unicode 与 IME 策略

- 文本条输入（宿主 IME 组合完成后）走全量目标文本 + revision 同步（见
  [input-sync.md](input-sync.md)）；中文/emoji 由 Host 走 ADBKeyboard B64 广播
  （现有 `inputText` 路径扩展）。没有 ADBKeyboard 时，Unicode 会失败并返回现有
  安装提示；键盘窗口应在状态区提示 `adbKeyboardInstalled`。
- 可点击键盘的字母/数字/符号直接按确定字符发送（`/android/text`），**不依赖
  手机当前 IME 把字母组合成拼音**；这样手机装什么输入法都不影响虚拟键盘的
  字符输入，中文统一交给文本条。
- **用户已允许自动切换到 ADBKeyboard 隐藏手机软键盘**，行为约定：
  - 打开虚拟键盘窗口时：Host 先读取并保存当前 IME，再确认 ADBKeyboard 已安装
    且可启用；保存成功且当前不是 ADBKeyboard 时执行
    `ime set com.android.adbkeyboard/.AdbIME`，等待切换生效；切换失败不阻断
    键盘窗口，只提示状态。
  - 关闭虚拟键盘窗口时：仅当当前 IME 仍是 ADBKeyboard 且之前保存过不同的原 IME
    时恢复原 IME；若用户中途手动切换过 IME，不覆盖用户选择，只清理保存值。
  - 需要新增 Host 接口（例如 `POST /android/ime` 的 `action: use-adb-keyboard |
    restore`）保存/恢复每台手机的 `previousIme`；插件卸载/页面关闭时尽量恢复
    （浏览器崩溃/断线无法保证，文档注明）。
  - 仅由**虚拟键盘窗口**开合触发自动切换；镜像面板内嵌输入条的按需切换逻辑
    保持现状（例如发送非 ASCII 文本时 `inputText` 仍会切 ADBKeyboard，但不会
    因为打开内嵌输入条就切换整个手机的 IME）。
  - 未安装 ADBKeyboard 时：不切换，键盘窗口提示“未安装 ADBKeyboard，中文/emoji
    不可用”；可点击键盘的 ASCII/功能键仍可用。
  - 手机软键盘被隐藏后，镜像里不再出现手机键盘；如果切换未生效，仍按当前 IME
    行为处理并在状态区说明。

### 4.6 可选的后续增强

- 控制-only scrcpy 会话（3.4 已实测可行）：镜像不在时保持低延迟按键，退出时清理
  服务进程/forward。
- 按键 WebSocket 通道或 Host 批量序列接口，降低远程/高延迟网络下的逐键 HTTP
  开销。
- 长按重复、双指/滑动输入、剪贴板按钮、常用短语、emoji 面板。
- 物理键盘事件在键盘窗口聚焦时透传转发（注意别与宿主页面快捷键冲突）。
- 主题 token / 多语言（client 目前硬编码中文与深色样式，保持现状还是升级需确认）。
- 若运行在 DSH Desktop（无边框窗口），自定义浮层需按 DSH 窗口区域规则补充
  `data-window-drag-exclude` 等属性，避免拖动浮窗时带动整个应用窗口。

## 5. 风险与限制

1. **输入状态同步/竞态**：现有增量同步在已有内容、快速输入、连续删除时存在
   基线失步和请求交错问题（详见 [input-sync.md](input-sync.md)）；键盘窗口与
   镜像面板的输入条互斥迁移后共享同一份状态，仍需按新协议修复乱序与初始同步。
2. **焦点/IME 依赖**：手机没有可编辑焦点时，`/android/text` 的输入和按键可能
   无效；导航键仍可用，但 UI 需要提示“未检测到输入框”。
3. **ADBKeyboard 依赖与差异**：Unicode 需要 ADBKeyboard 已安装且可切换为当前 IME；
   设备上版本 v2.0，部分 `CODE/MCODE` 广播只发 ACTION_DOWN，不能作为主按键通道；
   某些 WebView/应用对广播输入不响应（现有已知限制）。
4. **手机软键盘/IME 恢复**：已允许打开虚拟键盘时自动切 ADBKeyboard 隐藏手机
   软键盘；但浏览器崩溃/断线/插件异常卸载时可能无法恢复原 IME，且需要处理
   “用户中途手动改 IME”的情况，避免关闭窗口时强行覆盖。
5. **无视频流延迟**：镜像关闭/图片流模式下逐键 adb 注入约 100–200ms/次，
   连续打字体验明显下降；需要 Phase 2 控制-only 会话或接受该限制。
6. **旧 Android 版本**：`input keycombination` 在 Android 14 实测可用，旧版本可能
   没有；组合键回退需要能力探测和明确降级提示。
7. **多实例/窗口层级**：两个 overlay 条目同 z-index 时由 DOM 顺序决定；需要设计
   点击置顶/焦点层级，避免键盘被镜像面板遮挡或反过来。
8. **插件单文件与浏览器缓存**：`client.js` 修改需浏览器强制刷新（Ctrl+F5）；
   插件卸载/重载时需清理键盘窗口的定时器、指向手机的请求与事件监听。
9. **安全与权限**：新路由沿用 DSH web carrier 的会话/Origin 鉴权，不新增端口；
   keycode/修饰键/重复次数必须白名单化，避免变成任意 `input` 注入口。

## 6. 实施拆分与验证

已按功能分支 `feat/virtual-keyboard` 实现（实现状态见文档开头）。

### 阶段

| 阶段 | 内容 | 涉及文件 |
|---|---|---|
| P0 | 已确认：DSH 独立浮窗、输入条互斥移动、104/84 两套标准布局（有/无小键盘）、允许自动切 ADBKeyboard、工具栏加入 Back/Home/Recents、按末尾编辑、采用全量目标+revision 同步 | `docs/` |
| P1 | Host 按键能力：`ScrcpyControl.keyWithMeta`、`inputKey` adb 回退、`POST /android/key` | `lib/control.js`、`lib/device.js`、`index.js` |
| P2 | 独立键盘窗口：第二个 `shell.overlay` 条目、窗口 chrome/拖动/位置持久化、共享 store | `client.js` |
| P3 | 104/84 两套标准键盘 UI 与切换、按键映射、输入条互斥移动、文本条共享状态 | `client.js`、`index.js` |
| P4 | 输入同步修复（全量目标+revision、Host 原子应用、初始字段读取、IME 自动切换/恢复） | `client.js`、`index.js`、`lib/device.js`、`lib/control.js` |
| P5 | 体验与健壮性：长按重复、组合键回退、错误提示；可选 control-only 会话、批量/WebSocket | `client.js`、`index.js`、`lib/scrcpy.js` |
| P6 | 文档与验证：更新 README/架构文档、人工验证清单 | `README.md`、`docs/` |

### 开发期检查

```bash
node --check plugin/index.js
node --check plugin/lib/control.js
node --check plugin/lib/device.js
node --check plugin/client.js
node tools/validate.mjs
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 node tools/smoke.mjs
```

修改 `client.js` 后需浏览器 Ctrl+F5；只改 Host 时可禁用/启用
`include:android-control` 重载插件。

### 人工验证清单（OnePlus 8T / Android 14）

- 打开镜像，聚焦一个文本输入框，确认**输入条**自动/手动打开（虚拟键盘窗口
  不会因此自动展开）；手动打开虚拟键盘窗口后键盘仍在、关闭镜像后键盘仍在；
  重新打开镜像正常。
- 两套布局 104/84 可切换、键数/键位正确、切换后窗口尺寸/clamp 正常、刷新保留选择。
- 点击字母、Shift/CapsLock 大写、数字/符号、空格、退格、回车、Tab、Esc、
  F1–F12、编辑区、方向键、小键盘（104），行为符合映射。
- 工具栏 Back/Home/Recents 生效；标准键位区不出现这三个非标准键。
- 输入条互斥移动：虚拟键盘关闭时在镜像面板显示，打开时移动到键盘窗口；草稿/
  光标状态不丢；点击手机输入框只弹出输入条，不强制打开整个虚拟键盘窗口。
- IME 自动切换：打开虚拟键盘切到 ADBKeyboard、镜像中手机软键盘消失；关闭恢复
  原 IME；用户中途手动切 IME 时关闭不覆盖；未安装 ADBKeyboard 时提示且不崩溃。
- Ctrl+A/C/V/X/Z 等组合键在 scrcpy 视频流模式和图片流/无流模式下分别验证；
  不支持时给出提示而不是静默失败。
- 中文/emoji 经文本条输入成功（ADBKeyboard 已启用）；未安装 ADBKeyboard 时提示。
- 镜像关闭、视频流断开、图片流模式下键盘仍可操作（adb 回退）；延迟符合预期。
- 切到另一台手机或拔掉设备后，键盘窗口显示未连接且失败提示清晰；设备恢复后可用。
- 拖动键盘、关闭/重开、缩放浏览器/窗口大小变化时位置 clamp 正常；刷新后位置保留。
- 输入框同步专项按 [input-sync.md](input-sync.md) 的测试矩阵验证（已有内容预填、
  快速输入/删除、失败重试、手机侧修改等）。
- 插件卸载/重载后无残留定时器、无重复注册的 `android-keyboard` 条目。

## 7. 待确认问题

已在 2026-12-15 确认：

1. “单独窗口” = DSH 页面内独立悬浮窗。
2. 输入条互斥，随虚拟键盘窗口移动。
3. 键盘布局只做 104/84 两套标准布局（有/无数字小键盘）；104 不含 108 的右上角
   4 个额外键。
4. 允许自动切换到 ADBKeyboard 隐藏手机软键盘。
5. 工具栏加入 Android Back/Home/Recents（不进入标准键位区）。
6. 点击手机输入框只自动弹出输入条，不展开整个虚拟键盘窗口。
7. 允许输入条打开时把手机光标移到末尾（`KEYCODE_MOVE_END`）。
8. 采用 [input-sync.md](input-sync.md) 的全量目标文本 + revision + Host 原子 diff。

仍需确认/实现时决定：

1. 目标运行环境是 Web GUI 还是也包含 DSH Desktop（涉及窗口拖动区域属性）？
2. 输入同步的多浏览器窗口 writer 策略：后写覆盖、拒绝旧 writer，还是要求重新
   同步？首版可以先只保证单面板/输入条 + 虚拟键盘共享一个 writer。
3. IME 切换成功/失败是否需要在窗口状态区做明显提示（建议做，但保留最终确认）。

## 8. 本机验证记录与未验证点

已做（只读/可回滚探针，未改动运行时代码）：

- 读取当前仓库代码与文档，确认现有输入链路与 `shell.overlay` 单条目注册。
- `cordis_inspect` 查询 client `Slots.listSubTree`：确认 `shell.overlay` 为
  root 作用域 list，可注册多条目；确认 DSH 无插件专用浏览器窗口 API。
- 设备 `adb shell` 查询：Android 14/SDK34、ADBKeyboard v2.0 已安装、
  `input` 命令支持 `keyevent/keycombination`、`input keyevent` 无 meta 参数。
- scrcpy-server v5.0.1 控制-only 探针（唯一 scid，测试后已清理进程/forward/临时 jar）：
  `audio=false video=false control=true tunnel_forward=true ...` 启动后只绑定一个
  `@scrcpy_<scid>`，客户端连接先收到 1B dummy + 64B 设备名，随后发送控制消息；
  发送非法 control type 99 时服务端立即报
  `ControlProtocolException: Unknown event type: 99`，确认该 socket 是控制通道。
- 探针过程中未改变手机默认 IME、未关闭已有镜像流；已确认测试产生的临时进程和
  socket 已消失。

未验证（实现阶段需补测）：

- scrcpy `KEYCODE` 携带 `metaState` 在目标 App（尤其输入法/WebView）中的组合键
  实际行为（现有 `encodeKeycode` 已具备字段，但未做端到端按键注入测试）。
- adb `input keycombination` 的 metaState 传播细节与旧版 Android 可用性。
- 手机当前为拼音 IME 时，scrcpy `TEXT` / `KEYCODE` 与手机软键盘的共同行为。
- ADBKeyboard v2.0 的 `ADB_INPUT_MCODE` 实际参数格式（主按键通道不会依赖它）。
- 第二个 `shell.overlay` 条目与现有镜像窗口同时显示时的 z-index/点击穿透/
  DSH Desktop 窗口拖动区域表现（需在真实页面验证）。
- 键盘窗口 UI 的视觉、移动端触摸、无障碍/多语言/主题细节。

## 9. 输入框内容同步问题（专项摘要）

现有面板输入条存在“手机输入框已有内容不同步到面板”和“快速输入/删除时字符
顺序错乱（后输入的字符跑到新字符之前）”的问题。完整调研见
[input-sync.md](input-sync.md)，核心结论：

- 根因不只是增量算法，还有：初始字段读取只做一次且依赖较慢/不稳定的
  `uiautomator dump` 与过窄的字段识别；客户端多个 `/android/text` 请求可并发，
  服务端 scrcpy 路径的退格/文本调用逐条 `await` 入队，**并发请求会在多次控制
  消息之间交错**；`sentTextRef` 乐观更新和失败回滚也会产生旧基线覆盖新状态。
- 建议把同步协议改为：客户端维护**完整目标文本 + 单调 revision**，single-flight
  只发最新状态；Host 为每个设备/字段维护 last-applied 文本与 revision，丢弃
  过期 revision，计算最小 diff 并在一个原子操作里注入手机；不再用旧基线回滚。
- **全量更新 + 时间戳**在“请求排序/幂等/失败恢复”上比当前增量更可靠，但不建议
  每次按键都清空重写整个手机字段（慢、破坏光标/选区/撤销/自动补全）；应把它
  作为 Host 侧的同步语义和异常时的重同步兜底，实际设备侧仍只做最小原子编辑。
  客户端时间戳本身不够，需单调 revision/字段 generation，并处理手机侧修改导致的
  基线失效（重读/标记 unknown/重新同步）。
- 初始同步要等待字段读取完成（loading 态、重试、扩大可编辑字段识别、避免过宽
  的占位符过滤），并处理光标/选区不在末尾的问题。

## 参考

- `plugin/client.js`：面板与输入条实现、`shell.overlay` 注册。
- `plugin/index.js`：`/android/text`、`/android/ime`、`/android/field` 等路由。
- `plugin/lib/control.js`：scrcpy control 帧编码与队列。
- `plugin/lib/scrcpy.js`：scrcpy-server 生命周期、视频/控制 socket 握手。
- `plugin/lib/device.js`：`KEY_CODES`、`inputText` 与 adb 原语。
- `docs/architecture.md`：现有连接、镜像、控制通道与已知坑。
- DSH `packages/client/ui-layout`：`shell.overlay` 声明与点击穿透浮层。
- DSH `packages/computer-use/app-cast`：`shell.overlay` 多浮窗/叠放实现参考。
- [input-sync.md](input-sync.md)：输入框内容同步/乱序/全量更新方案专项调研。
- 布局参考（外部资料，仅用于键数/分区核对）：
  - [键盘布局与键数（太平洋科技）](https://www.pconline.com.cn/zhizao/article/300011.html#1)
  - [主流配列对照（键位图检测）](https://jhkh.net/check/keyboard.html#1)
  - [104/84 配列说明（超能网）](https://www.expreview.com/82577.html#1)
  - [RK84 84 键差异（TechPowerUp）](https://www.techpowerup.com/review/royal-kludge-rk84-keyboard/3.html#1)
