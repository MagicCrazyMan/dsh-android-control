# 虚拟键盘捕获模式调研

> 调研分支：`docs/keyboard-capture`
> 对象：`dsh-android-control` 虚拟键盘窗口（`plugin/client.js`、`plugin/index.js`）
> 目标：在虚拟键盘窗口新增“捕获模式”，把电脑键盘的输入直接映射并发送到手机，用于 Termux 等终端场景完整模拟物理键盘。

## 结论摘要

**可行，推荐分两阶段实现：基础捕获 + 可选 Keyboard Lock 键盘锁定（不主动进入全屏）。**

1. **基础捕获**监听 `window` 的 `keydown` / `keyup`（捕获阶段），用 `KeyboardEvent.code`
   映射成 Android keycode，把 `shift/ctrl/alt/meta` 转成 metaState，复用现有
   `POST /android/key` 发送；同时高亮虚拟键盘上对应按键。无需改动 Host 协议，
   可覆盖 Termux 常用的字母、数字、符号、Tab、Esc、方向键、Home/End、PgUp/PgDn、
   Backspace/Delete、F1–F12、Ctrl/Alt 组合键。
2. **浏览器保留快捷键是主要限制**：普通页面无法可靠拦截 Ctrl+W/T/N/L/R、Ctrl+Tab、
   F5、Ctrl+U、部分 F 键等浏览器级快捷键。Termux 重度使用的 Ctrl+W/T/N/L/R 正好在
   其中。第二阶段计划使用 **Keyboard Lock API**（`navigator.keyboard.lock()`）尝试
   捕获这些按键；按最新需求**不实现全屏模式**，若浏览器不支持
   `navigator.keyboard.lock` 则直接提示不支持。即使启用，Alt+Tab、Win/Command、
   Alt+F4、Ctrl+Alt+Del 等操作系统级快捷键仍无法被网页拦截。
3. **现有 `/android/key` 已在 OnePlus 8T / Android 14 / Termux 上验证**：
   - 走 scrcpy 控制通道（`ScrcpyControl.keyWithMeta`）时约 **20 ms/键**，Shift 大小写、
     Shift+数字符号、Ctrl+C 均正常；
   - 走 adb 回退（`input keycombination` / `input keyevent`）时约 **200–470 ms/键**，
     功能正确（含 Tab 补全、Ctrl+C），但连续输入和长按连发会明显排队；
   - 单独注入 `KEYCODE_CAPS_LOCK` 不会让 Termux 后续字母变大写，需要客户端根据浏览器
     CapsLock 状态把 Shift 合成到每个字母事件的 metaState 里；
   - 手机软键盘显示时，硬件按键事件仍能到达 Termux；捕获模式只需隐藏/禁用输入条，
     不需要字段读取助手或 uiautomator。
4. **捕获模式与输入条互斥**：开启捕获时隐藏或禁用输入条（保存原开合状态），键盘输入
   不再走 `/android/input` 的文本同步，而是逐键走 `/android/key`；否则输入条 `<input>`
   会抢走字符并产生重复/错位。退出捕获后再恢复输入条或保持关闭。
5. **首版建议只做按键 tap + metaState**（按下/重复各发一次 tap），不实现独立修饰键的
   down/up 和长按原生重复；Termux 已验证足够。若后续要支持游戏/需要真实 keydown/keyup
   的应用，再扩展 `/android/key` 的 `action: down|up` 和 scrcpy 控制帧。

## 1. 现状梳理

当前虚拟键盘（`feat/virtual-keyboard` 合并后的 `main`）：

- 键盘窗口是第二个 `shell.overlay` 条目 `android-keyboard`（order 91），渲染在
  `AndroidKeyboard`；布局 104/84 键，可由标题栏切换。
- 按键点击由 `handleKeyDef` 处理：
  - 输入条就绪时，可打印字符/退格/回车通过 `InputBarView` 状态走
    `POST /android/input`（整段文本 + revision，带 Host 端最小 diff）；
  - 其它 keys 通过 `sendAndroidKey` -> `POST /android/key`。
- Host `POST /android/key`（`plugin/index.js`）：
  - 接收 `keycode`（1–400）或 key 名字、`modifiers`（`shift|ctrl|alt|meta`）、
    `repeat`（1–20）；
  - scrcpy 控制通道可用时调用 `ScrcpyControl.keyWithMeta(keycode, metaState, repeat)`；
  - 否则在 `controller.exclusive` 中回退 adb：无修饰键用 `input keyevent`，有修饰键用
    `input keycombination -t 50 <modifier keycodes> <keycode>`；
  - 非安全键会 `inputSessions.invalidate(serial)`，但捕获模式本来就不使用输入条会话，
    影响可忽略。
- 键盘窗口打开时自动切换 ADBKeyboard、关闭时恢复（与本次捕获模式无冲突；捕获模式下
  输入条隐藏，硬件按键事件与手机 IME 是否显示无关）。

## 2. 浏览器键盘捕获可行性

### 2.1 基础事件捕获

- 在 `keydown` / `keyup` 上监听捕获阶段（`window.addEventListener(..., true)`），
  当捕获模式开启且焦点位于键盘窗口/捕获表面时，对事件调用
  `preventDefault()` 与 `stopPropagation()`，阻止页面快捷键和输入条接收字符。
- 使用 `KeyboardEvent.code`（物理键位，如 `KeyA`、`Digit1`、`ShiftLeft`、`NumpadEnter`、
  `ArrowUp`）而不是 `event.key`：`code` 不受键盘布局和大小写影响，与 Android keycode
  映射稳定；`event.key` 在 Ctrl 组合或浏览器保留键上会变成控制字符/Process，不适合映射。
- 修饰键直接读取每个事件的 `event.shiftKey` / `ctrlKey` / `altKey` / `metaKey`；
  `event.getModifierState('CapsLock')`、`getModifierState('NumLock')` 读取锁定状态。
  单独按修饰键不发送 Android keycode（避免注入 Meta 键意外触发系统助手），只更新
  虚拟键盘的高亮和状态；按下的修饰键组合到下一个非修饰键事件的 metaState 中。
- 长按：浏览器以 `event.repeat === true` 连续触发 `keydown`；捕获模式对每个重复事件
  发送一次 tap（或按队列合并），Termux 会逐字符处理。需要客户端 FIFO 队列保证顺序：
  当前 `sendAndroidKey` 是独立的 `fetch`，并发请求在 Host 端虽被 `exclusive` 串行化，
  但浏览器可能乱序发出，捕获模式必须逐键 await/排队。
- 焦点安全：监听器只在捕获模式且焦点在键盘窗口内生效；`window.blur`、`visibilitychange`、
  键盘窗口关闭或主面板收起时自动退出捕获并清空按下的修饰键状态，避免“粘键”。

### 2.2 浏览器与系统保留快捷键

网页不能覆盖浏览器主进程和操作系统级别的快捷键，这是需求“完全模拟”的硬边界：

- 常规 `keydown` 无法拦截或根本收不到：Ctrl+W/T/N、Ctrl+Shift+W/T/N、Ctrl+Tab、
  Ctrl+L、F11、Alt+F4、Alt+Tab、Win/Command 组合等；不同浏览器略有差异。
- `preventDefault()` 对一部分快捷键有效（如页面内 Tab、方向键、Esc 等），但不能阻止
  浏览器 UI 级快捷键。Termux 常用的 **Ctrl+W**（删除前一个词）、**Ctrl+T**（交换字符）、
  **Ctrl+N**（下一条历史）、**Ctrl+L**（清屏）、**Ctrl+R**（反向搜索）都受影响。
- **Keyboard Lock API**（Chrome/Edge 等支持，Firefox 目前不支持；按最新需求不实现全屏）：
  ```js
  if (!('keyboard' in navigator) || typeof navigator.keyboard.lock !== 'function') {
    // 直接提示：当前浏览器不支持键盘锁定/完整捕获
    return
  }
  await navigator.keyboard.lock() // 或 lock(['KeyW', ...])
  // 退出：navigator.keyboard.unlock()
  ```
  - **不调用 `requestFullscreen` / `exitFullscreen`，不自动进入或退出全屏。**
  - 不支持 `navigator.keyboard.lock` 时直接提示“不支持键盘锁定/完整捕获”，
    不尝试全屏，也不静默降级为“完整捕获”。
  - 浏览器规范中 Keyboard Lock 通常要求 JS 主动全屏，且 Chrome 130+ 需要权限确认；
    在“不主动全屏”的产品约束下，`lock()` 可能被拒绝或不可用。此时直接提示
    “当前浏览器/页面状态无法锁定键盘”，保留基础捕获能力即可（是否同时开启基础捕获
    由 UI 决定，但不能自动进入全屏）。
  - 只能锁定“浏览器和宿主 OS 允许网页访问的键”；Alt+Tab、Win/Command、Alt+F4、
    Ctrl+Alt+Del、锁屏/系统音量等 OS 级快捷键仍不可捕获。
  - Esc 在 Termux 中是需要的键；退出捕获必须有一个始终可用、可鼠标点击的按钮/开关，
    不把 Esc 作为退出键。
- 实现策略：
  - **基础捕获（默认）**：不涉及全屏/键盘锁，覆盖大多数 Termux 输入；状态区提示
    “部分浏览器快捷键（Ctrl+W/T/N/L/R 等）未捕获”。
  - **完整捕获（可选按钮/开关）**：先检测 `'keyboard' in navigator && typeof navigator.keyboard.lock === 'function'`；
    不支持时**直接提示不支持**；支持时调用 `navigator.keyboard.lock()`，失败/被拒绝时
    提示原因；不请求全屏；退出时仅 `navigator.keyboard.unlock()`。

### 2.3 焦点、IME 与输入条

- 捕获模式必须隐藏或禁用输入条 `<input>`，并把焦点移到键盘窗口的可聚焦捕获表面
  （如 `tabIndex={0}` 的根 div 或专用覆盖条）；输入条若保持可编辑，会吞掉字符并触发
  `/android/input` 同步，且与 `/android/key` 重复发送。
- 捕获表面是非编辑元素，可避免大多数浏览器输入法组合输入；但电脑端中文输入法仍可能
  影响部分按键的 `keydown`（尤其非 US 布局/输入法转换态）。建议捕获模式提示用户切换到
  英文/美式布局，事件处理只依赖 `event.code` 和修饰键标志。
- 手机端 IME：打开键盘窗口时的 ADBKeyboard 自动切换可以保留（能收起手机软键盘，给
  Termux 更多显示空间）；但注入硬件按键事件本身不依赖 ADBKeyboard，普通拼音 IME 显示时
  也能到达 Termux（已实测）。
- 不应把捕获模式当作“文本输入”使用：Termux 中可能没有可编辑输入框或字段读取助手无法
  读取终端画面，捕获模式绕过 `/android/field`、`/android/input` 和 helper。

## 3. Android / Termux 注入验证

测试环境：OnePlus 8T（Android 14 / ColorOS），Termux
`com.termux` versionName `googleplay.2026.10.09`（versionCode 142），焦点在 Termux
终端提示符。

### 3.1 实测结果

| 测试项 | 路径 | 结果 |
|---|---|---|
| Shift+A、a、Shift+1 | adb `/android/key` -> `input keycombination` | 终端显示 `A`、`a`、`!`，约 200–470 ms/键 |
| 连续字母 E/F/C/H/O | 同上 | 终端显示 `efcho` |
| Ctrl+C | 同上 | 终端打印 `^C` 并出现新提示符 |
| `ec` + Tab + 空格 | 同上 | Tab 补全为 `echo ` |
| Shift+A、a、Shift+1、E/F/C/H/O、空格、Shift+A | scrcpy 控制通道 `keyWithMeta` | 终端显示 `Aa!efcho A`，稳定约 **20 ms/键**（含本地排队），控制层延迟约 21 ms |
| Ctrl+C（清行） | scrcpy 控制通道 | 正常清行/新提示符 |
| CapsLock(115) + A | adb `input keyevent` | 输出小写 `a`，说明单独注入 CapsLock 不会改变后续按键大小写 |
| Tab 补全/PgUp 等 | Termux 源码 | `TerminalView` 读取 `metaState` / `isCtrlPressed()` / `isShiftPressed()` / `isAltPressed()`，按 KeyHandler 转成终端序列；硬件按键与软键盘可同时工作 |

关键结论：

1. `/android/key` 现有协议和 keycode 数值已足够覆盖 Termux；**不需要新增按键协议**即可做
   基础捕获。
2. scrcpy 控制通道下延迟约 20 ms/键，适合捕获和长按连发；adb 回退约 200–470 ms/键
   （每次请求包含 `controller.resolve()` + adb shell），只适合低频按键；捕获模式状态区
   应显示当前路径，未建立视频流/控制通道时提示“按键延迟较高，请打开视频流”。
3. CapsLock 必须由客户端处理：从 `event.getModifierState('CapsLock')` 与 `event.shiftKey`
   计算字母的 Shift metaState（CapsLock 与 Shift 异或），符号/数字沿用 shiftKey。
   不发送物理 CapsLock 键本身（对应虚拟 CapsLock 只做本地状态高亮）。
4. Numpad 类似：Termux 使用 `event.isNumLockOn()` 判断小键盘语义；浏览器
   `getModifierState('NumLock')` 可读。若需要用小键盘输入数字，建议在 Host metaState
   中补充 `capslock` / `numlock` 位（`META_CAPS_LOCK_ON = 0x100000`、
   `META_NUM_LOCK_ON = 0x200000`），或首版将小键盘数字按主键盘数字 keycode 发送并说明。

### 3.2 当前 `/android/key` 的适配点

- 已有 `repeat` 字段（1–20）；捕获模式主要每次 `repeat=1` 发送 keydown/重复事件。
- 若后续需要真实按住/松开，可扩展 body：`action: 'down'|'up'|'tap'`，scrcpy 控制协议
  支持分别发送 `KEY_ACTION_DOWN/UP`；adb 回退没有跨命令持有按键的能力，只能对带修饰键
  组合使用 `input keycombination` 或降级。
- Host 每个 `/android/key` 请求都会 `controller.resolve()` 并调用
  `inputSessions.invalidate`；捕获模式没有输入条会话，失效无副作用。高频连发时 scrcpy
  路径足够快；如果后续要降低请求开销，可在 Host 增加按 SN 缓存/会话参数，但非首版必需。

## 4. 交互与映射设计

### 4.1 捕获开关与状态

- 在键盘窗口工具栏/标题栏加一个“捕获”切换按钮（建议工具栏右侧，与「输入框」并列，
  或标题栏图标按钮）。激活时高亮，文案/提示为“键盘捕获：开/关”。
- 激活流程：
  1. 记录 `inputOpen` 原状态，关闭/隐藏输入条，禁用输入条交互；
  2. 把焦点放到键盘窗口捕获表面（`tabIndex=0`，聚焦样式）；
  3. 清空虚拟键盘原有粘性修饰键 `mods`，进入捕获修饰键状态；
  4. （完整模式）feature detect `navigator.keyboard.lock`：不存在则直接提示“当前浏览器
     不支持键盘锁定/完整捕获”；存在则调用 `navigator.keyboard.lock()`（不请求全屏）；
     被拒绝/失败时提示原因；
  5. 在状态行显示“键盘捕获中 · 按键走 scrcpy/adb · 点击按钮退出”。
- 退出流程：移除/禁用监听、清空按下的键与修饰键、`keyboard.unlock()`（不操作全屏）、
  恢复输入条原状态（若原为打开则重新显示，需要时重新准备字段会话）。
- 打开捕获不默认持久化到 localStorage（刷新/重开默认关闭，避免用户忘记捕获导致无法操作
  页面）。键盘窗口关闭、主面板收起、组件卸载、window blur、visibilitychange 都强制退出。
- 捕获模式下输入条隐藏时，仍可在工具栏保留“输入框”按钮？建议捕获模式下该按钮禁用并
  显示提示，避免用鼠标切回输入条导致捕获监听停止或双重输入。

### 4.2 键位映射表（`event.code` -> Android keycode）

| 分类 | `KeyboardEvent.code` | Android keycode |
|---|---|---|
| 字母 | `KeyA`–`KeyZ` | 29–54 |
| 数字 | `Digit1`–`Digit9`, `Digit0` | 8–16, 7 |
| 符号 | Backquote, Minus, Equal, BracketLeft, BracketRight, Backslash, Semicolon, Quote, Comma, Period, Slash, Space | 68, 69, 70, 71, 72, 73, 74, 55, 56, 76, 62 |
| 编辑/导航 | Escape 111, Tab 61, CapsLock 115, Backspace 67, Enter 66, Insert 124, Delete 112, Home 122, End 123, PageUp 92, PageDown 93 | 同左 |
| 方向 | ArrowUp/Down/Left/Right | 19/20/21/22 |
| 功能键 | F1–F12 131–142, PrintScreen 120, ScrollLock 116, Pause 121 | 同左 |
| 小键盘 | Numpad0–9 144–153, Divide 154, Multiply 155, Subtract 156, Add 157, Decimal 158, Comma 159, Enter 160, NumLock 143 | 同左 |
| 修饰/菜单 | ShiftLeft/Right 59/60, ControlLeft/Right 113/114, AltLeft/Right 57/58, MetaLeft/Right 117/118, ContextMenu 82 | 同左 |

说明：

- 字母按键的 Shift 由 `(event.shiftKey !== capsLock)` 计算（CapsLock 与 Shift 异或），
  其它键使用 `event.shiftKey`；`ctrlKey`/`altKey`/`metaKey` 直接映射为
  `['ctrl','alt','meta']` 修饰符。
- 修饰键本身只更新状态，不发送 keycode；`CapsLock` / `NumLock` 建议只更新本地状态并
  高亮虚拟键（不发送；若需要把小键盘 NumLock 状态告诉 Termux，见 3.1 的 metaState 扩展）。
- 首版按美式 ANSI 物理布局（`event.code`）映射，与虚拟键盘 104/84 键一致；德语
  QWERTZ、法语 AZERTY 等非 US 布局的字符输出可能不符合用户预期。后续可选按
  `event.key` 的字符映射或提供布局选择，但 Enter/Tab/Ctrl 组合仍应走物理 code。
- `PrintScreen`、`Pause`、部分 Fn 组合可能被浏览器/OS 吞掉；无法捕获的键在状态栏记录
  “未捕获”或静默忽略，不阻断其余按键。

### 4.3 虚拟键盘高亮与视觉反馈

- 给布局按键增加物理 code 元数据（或在客户端维护 keycode ↔ code 映射），捕获模式按下的
  物理键高亮对应虚拟键盘按钮（修过键帽的 `Shift` 左右键、`Ctrl` 等修饰键按类型高亮）。
  84 键布局没有小键盘/Menu 等键时，这些物理键仍可正常发送到手机，只是没有对应按钮高亮。
- 按键 `keydown` 高亮，`keyup` 取消；自动重复时保持高亮。窗口失焦/退出捕获时清空。
- 建议状态行显示捕获模式、最近一次按键、当前注入通道（`scrcpy` / `adb`）和错误信息。

### 4.4 队列与重复

- 捕获模式维护一个 FIFO Promise 队列，按物理按下顺序逐个调用
  `actions.sendKey(keycode, modifiers)`；避免多个并发 `fetch` 导致终端字符乱序。
- 重复 keydown（`event.repeat`）也进入队列；adb 回退慢时队列会积压，应在状态中显示
  积压/延迟提示，避免用户以为键盘无响应。可选在队列过长时合并同键重复，但首版优先
  保证不丢字符/不错序。
- 不发送修饰键单独 tap，避免 Android 把 Meta/Win 当成系统助手快捷键。

## 5. 分阶段实现建议

### P1：基础捕获（不改 Host 协议）

涉及 `plugin/client.js`：

- `AndroidKeyboard` 增加 `captureActive`、`capturePressed`（Set of codes/codes）、
  `captureMods` 状态；捕获开关按钮；
- 捕获表面 + 捕获阶段 window `keydown` / `keyup` 监听，`preventDefault` /
  `stopPropagation`；焦点限制、blur/visibilitychange/关闭时清理；
- `CAPTURE_CODE_MAP`（`code -> keycode`）与 CapsLock/Shift metaState 计算；
- 捕获模式隐藏输入条、记录并恢复原 `inputOpen`，清空粘性修饰键；
- 物理键按下高亮布局按钮（布局数据补 `code`/`keycode` 映射）；
- 队列调用 `actions.sendKey`，按键错误/通道显示在状态行；
- 无 Host/Android 端改动；复用 `/android/key` 与 scrcpy/adb 两条注入路径。

### P2：完整捕获（Keyboard Lock，不主动全屏）

涉及 `plugin/client.js`（可选 `plugin/index.js` 小调整）：

- 捕获开关增加“完整捕获”逻辑：feature detect `navigator.keyboard.lock`；不支持时
  **直接提示不支持**，不请求全屏；支持时调用 `navigator.keyboard.lock()`，权限拒绝/
  失败时提示原因；退出时仅 `navigator.keyboard.unlock()`；
- **不实现全屏模式**：不调用 `requestFullscreen`/`exitFullscreen`，不监听/驱动
  `fullscreenchange`；
- 验证 Chrome/Edge 下 Ctrl+W/T/N/L/R、F5、Ctrl+Tab、Esc 等是否到达 Termux；
  记录在浏览器要求全屏时 `lock()` 是否可用，不可用时按上述提示处理；
- 可选扩展 `/android/key` 的 `capslock`/`numlock` metaState 位以及 `action: down|up`。

### P3（按需）

- 真实 keydown/keyup 长按/释放与 scrcpy 控制帧直通（游戏/需要 modifier 按住的应用）；
- 非 US 键盘布局支持；
- 捕获模式按键自定义映射/禁用键；
- 将捕获状态持久化或记忆（默认仍建议关闭）。

## 6. 验收测试清单

在 OnePlus 8T + Android 14 + Termux（另可加 Settings 搜索框验证文本字段）上：

1. 打开虚拟键盘窗口，点“捕获”，在电脑键盘按 a/A、1/!、;、空格：Termux 输出正确，
   对应虚拟键帽高亮，退出后高亮/修饰态清空。
2. Tab 补全命令、Backspace/Delete、Enter 执行命令、Esc、方向键、Home/End、PgUp/PgDn、
   F1–F12、Insert/Del 均到达 Termux；输入条不显示、不同步、无重复字符。
3. Ctrl+C/D/Z/A/E/K/U/W/L/R、Alt+B/F/D、Ctrl+方向键、Shift+Tab 等组合键在基础模式和
   完整模式下的到达情况；记录基础模式被浏览器拦截的键，完整模式在 Chrome/Edge 下
   对比通过；不支持 `navigator.keyboard.lock` 的浏览器直接显示不支持提示。
4. CapsLock 开启后字母为大写，CapsLock+Shift 为小写；NumLock 小键盘行为符合预期。
5. 长按字母/退格触发重复，字符顺序正确；无视频流时状态提示 adb 高延迟。
6. 切换虚拟键盘 104/84 键布局不影响捕获映射；对应键高亮正确。
7. 关闭捕获、关闭键盘窗口、收起主面板、窗口失焦、切换页面时捕获自动结束、
   键盘解锁、修饰键状态清空、原输入条状态恢复。
8. 检查真实按键不进入 DSH 页面输入框/聊天框，不触发浏览器快捷键（基础模式允许的
   浏览器保留键除外）。

## 7. 风险与限制

- **无法保证 100% 键盘捕获**：浏览器/OS 级快捷键（Alt+Tab、Win/Command、Alt+F4 等）
  即使启用 Keyboard Lock 下也可能不可达；Firefox/Safari 不支持 Keyboard Lock。
- **Keyboard Lock 支持与权限**：Chrome/Edge 支持但通常要求 JS 全屏且 Chrome 130+
  需要权限提示；按最新需求不实现全屏模式，因此 `navigator.keyboard.lock` 不存在或
  `lock()` 被拒绝时，直接提示不支持/不可用，不自动进入全屏。
- **焦点丢失**：用户切到其他窗口或点击 DSH 聊天输入框时，必须自动结束捕获，否则会出现
  “按键被隐藏窗口吞掉”或粘键；用焦点限制 + blur 处理。
- **输入法**：电脑中文输入法可能拦截/转换按键；捕获模式提示使用英文/美式布局，不保证
  非 US 布局字符；输入条必须禁用。
- **性能**：无 scrcpy 控制通道时 adb 回退约 200–470 ms/键，只适合低频操作；长按重复和
  快速输入需要 scrcpy 控制通道（打开视频流，而非图片流）。客户端队列需防止乱序和无限
  积压。
- **CapsLock/NumLock**：不能依赖注入 CapsLock 键切换 Android 状态（已实测无效）；
  需客户端计算 Shift metaState；NumLock 需扩展 metaState 或约定小键盘映射。
- **安全**：捕获模式仅发送标准键盘码到 `/android/key`，不新增任意文本注入；用户必须
  能通过可见按钮退出；关闭插件/主面板/窗口时清理监听和锁，避免残留捕获。

## 8. 参考

- Chrome for Developers — [Capture keys with the Keyboard Lock API](https://developer.chrome.com/docs/capabilities/web-apis/keyboard-lock)
- Chrome for Developers — [Keyboard Lock API（中文）](https://developer.chrome.google.cn/docs/capabilities/web-apis/keyboard-lock)
- MDN — [Keyboard: lock() method](https://developer.mozilla.org/en-US/docs/Web/API/Keyboard/lock)
- Termux — [TerminalView.java (v0.118.0)](https://github.com/termux/termux-app/blob/v0.118.0/terminal-view/src/main/java/com/termux/view/TerminalView.java)
- scrcpy — [Control protocol](https://github.com/Genymobile/scrcpy/blob/master/doc/control.md)
