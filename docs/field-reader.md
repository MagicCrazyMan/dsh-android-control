# 与 GKD 共存的字段读取长期方案调研

> 分支：`docs/field-reader`（基于 `docs/virtual-keyboard`）  
> 关联：[input-sync.md](input-sync.md)、[virtual-keyboard.md](virtual-keyboard.md)  
> 问题：GKD 常开时 `uiautomator dump` 报 `uiAutomationService ... already registered!`，
> 面板无法读取手机焦点输入框已有内容；需要一个长期不依赖独占 UiAutomation 的
> 字段读取方案。

## 结论摘要

1. **根因是 UiAutomation 独占，不是内存**：
   - GKD 1.13.2（设备上安装的 `li.songe.gkd`）包含 `AutomationService.kt`、
     `registerUiTestAutomationService`、`UiAutomation`/`UiAutomationConnection` 和
     Shizuku 调用；设备上同时安装了 Shizuku（`moe.shizuku.privileged.api`），
     GKD 持有 `DUMP` / `WRITE_SECURE_SETTINGS` / `GET_APP_OPS_STATS` 权限。
   - 设备实测：GKD 运行、无障碍伴生服务启用时，`dumpsys accessibility` 有活动的
     `Ui Automation[...]`；`uiautomator dump` 的 logcat 报
     `IllegalStateException: UiAutomationService ... already registered!` 并退出
     137（`Killed`）。用 `pm disable-user --user 0 li.songe.gkd` 停掉 GKD 后，
     `Ui Automation` 消失，`uiautomator dump` 立即成功（生成 11259 字节 XML）。
   - Android 的 UiAutomation 是单实例系统资源，不能与 GKD 自动化模式“共享”。
2. **首选零代码尝试：让 GKD 放弃 Shizuku/自动化模式，只用普通无障碍模式**：
   - GKD 公开讨论和版本说明表明它有“无障碍”和“自动化（Shizuku 特权服务）”两类
     工作方式；UiAutomation 相关代码在 `li.gkd.app.priv.AutomationService`，属于
     特权/自动化链路。
   - 如果关闭 GKD 的 Shizuku 授权/自动化模式后 GKD 仍能正常跳过广告，则
     `uiautomator dump` 可继续作为默认读取通道，无需新增 APK 或改插件架构。
   - 这需要实测 GKD 当前版本的具体设置项；且 GKD 升级或用户重新授权 Shizuku
     后冲突可能回归。
3. **长期稳健方案（推荐备选）：新增一个轻量 AccessibilityService 辅助 APK**：
   - 普通 `AccessibilityService` 可以和 GKD 的无障碍服务同时启用，不占用
     UiAutomation，也不依赖当前输入法；可读取焦点可编辑节点的文本、hint、
     光标/选区、包名/资源 id/窗口身份，响应毫秒级、无常驻高内存 `app_process`。
   - 插件通过 `adb forward` + 本地 socket/HTTP 与 helper 通信，读取优先级：
     helper → `uiautomator dump` → 兼容输入；helper 未安装/未启用时行为不变。
   - 代价：需要安装一次小 APK 并在无障碍设置里启用（本机 ColorOS 拒绝 shell 写
     `settings put secure enabled_accessibility_services`，所以不能像 `ime set`
     那样全自动启用，需要用户手动点一次）；仓库从“端上不装组件”变成“可选辅助
     组件”（ADBKeyboard 已是先例）；需要 Android APK 构建工具链（当前机器有
     JDK 21，但只有 Android platform-tools，没有 platform/build-tools）。
4. **备选实现：增强 ADBKeyboard / 专用 IME helper**：
   - 通过 `InputMethodService.getCurrentInputConnection()` 读取焦点文本/选区，
     也能 `setSelection` / `deleteSurroundingText` / `commitText`，光标信息更精确；
   - 可与 GKD 共存（不占 UiAutomation），且 `adb shell ime set` 可脚本化切换；
   - 但需要把当前 IME 切到 helper（可能打断正在使用的拼音/软键盘；返回时需恢复），
     且同样要安装/维护 APK；作为“无障碍树读不到字段”时的备选更合适。
5. **不推荐**：
   - 继续用 `uiautomator dump` 并期待和 GKD 自动化模式共享（框架限制，做不到）；
   - 截屏 OCR 读取输入框（无法可靠定位光标/选区、隐私/延迟/密码问题）；
   - 通过 Shizuku 自己再注册 UiAutomation（一样冲突）；
   - 依赖 GKD 的内部接口/HTTP 服务（非公开契约、版本耦合、隐私风险）。

## 1. 现场证据

### 1.1 GKD 与 Shizuku

- 设备安装包：`li.songe.gkd`，版本 1.13.2；`moe.shizuku.privileged.api` 已安装。
- GKD 的 APK dex 中包含：
  - `li.gkd.app.priv.AutomationService` / `AutomationService.kt`
  - `registerUiTestAutomationService` / `unregisterUiTestAutomationService`
  - `Landroid/app/UiAutomation;` / `Landroid/app/IUiAutomationConnection;`
  - `Shizuku` / `moe.shizuku.server.*` / `PrivilegeShizukuStartService`
  - 进程名 `pk-...-li.songe.gkd:priv-server` 曾以特权服务进程存在。
- GKD 权限：`WRITE_SECURE_SETTINGS`、`DUMP`、`GET_APP_OPS_STATS` 等已授予，
  与“通过 Shizuku/特权服务做自动化”的链路一致。

### 1.2 冲突与验证

GKD 启用时：

```
Ui Automation[eventTypes=[TYPE_WINDOW_STATE_CHANGED, TYPE_WINDOW_CONTENT_CHANGED], ...]
```

且 `uiautomator dump` 的 logcat 为：

```
java.lang.IllegalStateException: UiAutomationService ... already registered!
    at android.app.UiAutomationConnection.registerUiTestAutomationServiceLocked(...)
    at com.android.uiautomator.core.UiAutomationShellWrapper.connect(...)
```

`pm disable-user --user 0 li.songe.gkd` 后：

- `dumpsys accessibility` 中 `Ui Automation`/GKD 无障碍绑定消失；
- `uiautomator dump /data/local/tmp/dsh-test.xml` 退出码 0，正常输出 XML；
- 插件 `focusedFieldText()` 不再返回 `error`；当前停在桌面没有输入焦点时
  返回 `found: false`，属正常。

补充：GKD 被 `am force-stop` 后会因为无障碍设置仍启用而自动重启，必须真正停用
无障碍服务/应用，才能释放 UiAutomation。ColorOS 拦截 shell 的 `settings put
secure` 写入；普通 `pm disable-user` 组件也受 Shell 权限限制，最终只有停用整个
应用包成功。

### 1.3 外部资料

- Android `UiAutomationManager` 源码注释明确 “Only one may be registered at a
  time”。
- 社区工具排查文档把 GKD、自动记账、Shizuku、自动点击器列为常见 UiAutomation/
  无障碍冲突源，处理方式是停用其中一个。
- UiAutomator 相关库文档也提示 UiAutomation 同一时间只能被一个应用使用。
- GKD 讨论区提到 GKD 有无障碍模式与 Shizuku/自动化模式之分；Shizuku 用于高权限
  API（界面/模拟点击）；其 APK 中 `AutomationService` 是特权自动化链路。

## 2. 长期方案的约束与评估维度

1. **必须与 GKD（含其无障碍/自动化模式）同时运行**；不能要求 GKD 永久关闭。
2. **无需 root**，尽量不引入常驻高耗电/高内存进程。
3. **能读焦点字段**：已有全文、hint/占位、光标与选区（若 API 允许）、可编辑性、
   密码判定、字段身份（包名/资源 id/窗口/预览），并能可靠判断字段切换。
4. **读取延迟与稳定性**：不能每键启动 2–3 秒的 `app_process`；失败要有明确原因。
5. **与现有同步协议兼容**：helper 只替换 `/android/field` 的准备读取（及后续
   重读），写入仍可由现有 scrcpy/adb 原子编辑完成；未来可用 helper 增强全文
   替换/选区操作。
6. **隐私安全**：helper 只能读当前焦点可编辑字段，不能成为全局键盘记录器/屏幕
   抓取器；本地通信需鉴权，不暴露 LAN 端口。
7. **安装/启用成本**：可接受一次性安装 APK（ADBKeyboard 已是先例），启用步骤
   越少越好；需说明 ColorOS 手动启用无障碍的限制。
8. **可维护性**：APK 源码、签名、minSdk/targetSdk、打包分发、升级、与插件版本
   兼容，不能依赖未公开的第三方 App 内部接口。

## 3. 方案对比

| 方案 | 与 GKD 共存 | 能力 | 权限/安装 | 延迟/资源 | 结论 |
|---|---|---|---|---|---|
| **0. GKD 改用无障碍模式，关闭 Shizuku/自动化** | 无障碍模式不占 UiAutomation，可共存（需实测） | 仍用当前 uiautomator 读取 | 0 安装；改 GKD 设置/撤销 Shizuku 授权 | 同现状（2–3s dump） | **先试，零代码**；若 GKD 仍能用则最省事 |
| **1. 自研 AccessibilityService helper APK** | 多个无障碍服务可共存；不占 UiAutomation | 读 node 文本/选区/身份；可选 ACTION_SET_TEXT/SELECTION | 安装 APK + 手动启用无障碍一次（ColorOS 不可脚本写 settings） | 毫秒级，无常驻大进程 | **长期推荐** |
| **2. 增强 ADBKeyboard / 专用 IME helper APK** | IME 不占 UiAutomation，可共存 | InputConnection 读全文/选区，可 setSelection/commit/delete | 安装 APK；需切换当前 IME（可 `ime set` 脚本化，可能打断输入） | 毫秒级；IME 常驻绑定 | 备选，适合无障碍读不到字段/需要精确选区写入 |
| 3. 保持 uiautomator + 兼容输入 | 不能与 GKD 自动化共存，只能退回兼容输入 | 无法预填已有内容 | 无 | 2–3s；失败后输入仍可用 | 现状兜底，不算替换 |
| 4. 截屏 OCR 读输入框 | 可共存（不占 UiAutomation） | 定位输入框/光标/选区/密码不可靠 | 无 | 慢；隐私/误识别 | 不推荐 |
| 5. 通过 Shizuku 自己注册 UiAutomation | 与 GKD 自动化模式冲突 | 同 uiautomator | 需 Shizuku | — | 不可行 |
| 6. 调用 GKD 内部接口 | 耦合 GKD | 未知 | 非公开契约/隐私 | — | 不可行 |

## 4. 方案 0：GKD 设置调整（先验证）

目标：让 GKD 只使用普通无障碍服务，不启动 Shizuku 特权自动化服务。

验证步骤（用户确认后可执行）：

1. 重新启用 GKD：`adb shell pm enable li.songe.gkd`，打开 GKD。
2. 在 GKD 设置中查找工作模式/自动化/Shizuku/特权服务相关项：
   - 关闭“自动化模式”/断开 Shizuku/撤销 GKD 的 Shizuku 授权（或停止 Shizuku
     服务），保留“无障碍模式/伴生无障碍”；
   - 不同版本菜单名称可能不同，可结合 GKD 设置页与日志确认。
3. 检查：
   - `dumpsys accessibility | grep -i "Ui Automation"` 应为空；
   - GKD 无障碍服务仍处于 Enabled/Bound（广告仍能跳过）；
   - `uiautomator dump /data/local/tmp/x.xml` 成功。
4. 若成功：插件可继续使用 uiautomator；可增加冲突诊断（见 5.4），用户无需安装
   新 APK。
5. 若关闭自动化模式后 GKD 无法满足去广告需求，或 GKD 升级后重新占用
   UiAutomation，则进入方案 1/2。

优点：零开发、零安装、无额外隐私面。  
缺点：受 GKD 版本/设置行为约束；不能保证未来版本；uiautomator 仍是 2–3s 慢读；
其他自动化工具（Appium/uiautodev 等）同样会冲突。

## 5. 方案 1：轻量 AccessibilityService helper（长期推荐）

### 5.1 形态

- 一个独立的可选辅助 APK（名称/包名待定，如
  `com.magiccrazyman.dsh.androidcontrol`），不属于插件强制依赖；未安装/未启用
  时插件自动回退到当前 `uiautomator dump`，再失败则兼容输入。
- 只声明一个 `AccessibilityService`，不申请无障碍模拟点击、不抓屏、不做悬浮窗、
  不监听全局按键。权限尽可能少：`BIND_ACCESSIBILITY_SERVICE`；
  本地 IPC 若用 loopback socket 需 `INTERNET`（或改用抽象 Unix socket，待验证
  是否可不申请 INTERNET）。
- 用户安装后在 “设置 → 无障碍” 手动启用（本机 ColorOS 拦截 shell 写
  `enabled_accessibility_services`；`adb install` 可自动安装，但启用需手点，
  与 ADBKeyboard 的手动步骤类似）。

### 5.2 读取能力

在 `AccessibilityService` 内：

- `getRootInActiveWindow()` 或 `findFocus(AccessibilityNodeInfo.FOCUS_INPUT)`；
- 节点属性：
  - `getText()`、`getHintText()`、`isEditable()`、`isPassword()`；
  - `getTextSelectionStart()` / `getTextSelectionEnd()`（API 18+，需在目标机型
    验证对 EditText/Compose/WebView 的返回值）；
  - `getPackageName()`、`getClassName()`、`getViewIdResourceName()`、
    `getWindowId()`、`getBoundsInScreen()` → 组合成字段 `fieldKey`；
  - 可选：`getExtractedText` 等辅助（Accessibility API 不直接提供）。
- 节点文本屏蔽规则：`isPassword()` 为真或文本为掩码（`•·*`）时不返回实际内容；
  提示/占位文本（hint）与真实内容分开返回，由插件决定是否载入。
- 与 uiautomator 同样基于无障碍节点树：**能读到的字段范围相近**（微信等可能
  对节点做混淆/屏蔽；Compose/WebView/自绘控件取决于 App 无障碍实现）；但不受
  UiAutomation 单实例限制，且不需要启动重量级 `app_process`。

### 5.3 可选写入增强（后续）

- `AccessibilityNodeInfo.performAction(ACTION_SET_TEXT, Bundle(...))` 和
  `ACTION_SET_SELECTION` 在部分 App 可直接替换文本/设置选区；可让全量重同步
  更快，也可保留/获取中间光标。
- 但不能假设所有 EditText/Compose/WebView 都支持；首版 helper 只做**读取**，
  写继续走现有 `ScrcpyControl.applyTextEdit` / adb 原子路径，风险最小；后续在
  真机测试通过后再做“helper 写路径”。

### 5.4 与插件通信

推荐本机 socket + `adb forward`（与 scrcpy 本地抽象 socket/forward 模式一致，
不开放 LAN 端口）：

```
Host plugin ──adb forward tcp:0 -> localabstract|tcp:port──▶ helper app
     │                                                       ├── AccessibilityService
     └── GET /field  (带 token，小 body)                      └── getRootInActiveWindow/findFocus
```

- helper 侧提供本地 HTTP（127.0.0.1，随机/固定端口）+ 简单 JSON，例如：
  ```
  GET /health                -> { ok: true, version }
  GET /field                 -> { found, editable, masked, text, hint,
                                  selectionStart, selectionEnd, package,
                                  class, resourceId, fieldKey, windowId }
  ```
  或使用 `LocalServerSocket` 抽象 socket + `adb forward tcp:0 localabstract:...`
  （若确认 App 创建抽象 socket 不需要 INTERNET 权限，可进一步减少权限）。
- **鉴权**：只绑定 loopback 还不够（手机上任意 App 都能访问 127.0.0.1）；
  helper 与 Host 共享随机 token（host 生成并随请求发送/安装时写入 helper 配置），
  无 token 拒绝请求；helper 不记录/不上报字段文本日志。
- Host 侧新增字段读取适配层（如 `plugin/lib/field-reader.js`）：
  1. 探测 helper 可用性（安装/无障碍已启用/端口 alive），结果缓存；
  2. 优先调用 helper 的 `/field`（超时 300–500 ms，失败重试一次）；
  3. helper 不可用时回退到现有 `controller.focusedFieldText()`（uiautomator）；
  4. 两者都失败 → 客户端兼容输入 + 明确原因提示；
  5. `/android/status` 或 `/android/field` 返回 `reader: 'helper'|'uiautomator'|'none'`。
- 字段身份：helper 直接返回 `package + resourceId + class + windowId + bounds`
  作为 `fieldKey`，比 uiautomator 更好判断焦点/字段切换。
- 与现有输入同步协议衔接：helper 只替换 `prepareInputField` 的“读字段”阶段；
  读取成功后仍建立 `InputSessionStore`（`appliedText`/`revision`），写入仍走
  `POST /android/input` 的原子 diff。

### 5.5 服务配置与共存性

- `accessibility-service` 配置建议：
  - `accessibilityEventTypes`：最小化（如 `typeWindowStateChanged|typeViewFocused`
    或仅在请求时读根节点不需要常驻事件；需验证无事件时 `getRootInActiveWindow`
    是否可用）；
  - `accessibilityFeedbackType="feedbackGeneric"`；
  - `notificationTimeout` 可设 100；
  - `canRetrieveWindowContent="true"`（必需）；
  - `accessibilityFlags`：`flagReportViewIds`、必要时
    `flagRetrieveInteractiveWindows`；不开启 `flagRequestFilterKeyEvents`；
  - 不设置 `packageNames`（需要读取任意 App 焦点字段）；会收到其他 App 事件，
    但只需轻量处理，不阻塞主线程；
  - `android:description` 清楚说明用途（只响应本机调试面板请求读取焦点输入框）。
- 多无障碍服务共存：Android 支持同时启用多个 `AccessibilityService`；
  GKD 的无障碍服务和 helper 可同时存在（无需二选一）。需要真机验证：
  GKD + helper 同时开启时 GKD 跳广告正常、helper 读取正常、UiAutomation 冲突
  不影响 helper（helper 不用 UiAutomation）。
- 注意：本机实测 GKD 自动化模式占 UiAutomation；但 helper 走的是普通无障碍服务，
  不应受 UiAutomation 独占影响，这是相对 uiautomator 的核心优势。

### 5.6 构建与分发

- 当前机器有 JDK 21，但没有 Android platform/build-tools（`/usr/lib/android-sdk`
  只有 platform-tools）；需要安装 Android command-line tools + platform 34 +
  build-tools 才能产出 APK；或用其他带 Android SDK 的环境构建。
- 建议：
  - helper 源码放在仓库（例如 `helper/` 或 `android-helper/`），只依赖 Android
    SDK，无第三方库；minSdk 23+，targetSdk 34；APK 体积预期几十 KB；
  - 构建产物作为可选资产随插件分发（或让用户自行安装），插件只通过 `adb install`
    或文档引导安装；不自动启用无障碍（ColorOS 也拦 shell 设置）；
  - 许可证需与仓库 GPL-3.0-or-later 兼容；自研代码可直接 GPL。

### 5.7 风险与限制

- 无障碍树覆盖：和 uiautomator 一样，部分 App 可能不暴露节点文本/密码框屏蔽/
  节点混淆；overlay/游戏/Minecraft 等自绘界面无法读取；需要多 App 实测。
- 隐私：无障碍服务具备读取界面内容的系统级能力；必须做到不常驻抓取、只响应
  Host 请求、token 鉴权、不落盘日志；用户可随时在设置中关闭。
- 系统/ROM：ColorOS 可能杀后台或要求重新启用无障碍；helper 被绑定后通常由系统
  拉起；需检测断连并回退 uiautomator。
- 额外 APK 与系统设置步骤增加安装成本；需要文档/安装向导。

## 6. 方案 2：增强 ADBKeyboard / 专用 IME helper（备选）

### 6.1 原理

- 基于 `InputMethodService`：
  - 读取：`getCurrentInputConnection()` 的 `getExtractedText` /
    `getTextBeforeCursor` / `getTextAfterCursor` / `getSelectedText`；
  - 写入（可选）：`commitText`、`deleteSurroundingText`、
    `setSelection`、`performEditorAction`；
  - 需作为当前 IME 才能获得 InputConnection；插件可在打开输入条/准备读取时
    `ime set` 切到 helper，关闭时恢复原 IME（现有插件已经会切 ADBKeyboard）。
- 现有 ADBKeyboard v2.0 只有广播输入，没有读取/查询接口；可以 fork 或新写一个
  最小 IME helper，并加本地 socket/HTTP 查询接口（或在广播响应通道上扩展）。
- 与 GKD 共存：IME 与无障碍/UiAutomation 独立；不占 UiAutomation，也不会被
  GKD 自动化模式阻塞。

### 6.2 优缺点

优点：
- InputConnection 的光标/选区/全文比无障碍节点更精确，直接支持精确编辑；
- 可通过 `ime set` 脚本化切换，启用成本可能比“手动启用无障碍”低（取决于
  `ime enable` 权限和用户是否接受换输入法）；
- 同样能读取文本，不受 GKD 影响。

缺点：
- 切换当前 IME 会影响手机输入法状态（隐藏用户拼音/软键盘），关闭后需恢复；
  有些 App 在 IME 切换时重建 InputConnection 或丢失焦点；
- InputConnection 的 `getTextBeforeCursor/AfterCursor` 可能受 App 限制/截断；
- 需要安装/维护自己的 IME APK；ADBKeyboard 是第三方项目（需确认许可证并
  fork 维护），或者从零写最小 IME；
- 隐私面与现有 ADBKeyboard 相同（IME 可读取输入）；需要用户明确知情。

### 6.3 与方案 1 的选择

- 默认推荐方案 1（无障碍 helper）：不用切 IME、可和任意输入法共存；
- 若目标 App 无障碍树读不到字段（如某些自绘/WebView）但 InputConnection 能读到，
  或需要精确选区/全量替换，则方案 2 更合适，可作为第二阶段补充或替代。

## 7. 推荐实施路线

1. **P0（马上可验证，零代码）**：用户恢复 GKD 后尝试关闭其自动化/Shizuku 特权
   模式，只保留普通无障碍；验证 GKD 仍能去广告且 `Ui Automation` 消失、
   `uiautomator dump` 正常。若成立，长期可直接保留当前读取方式，仅补一个冲突
   诊断提示。
2. **P1（插件侧小改进）**：`/android/field` 失败时区分原因：
   - helper 不可用；
   - uiautomator dump 失败且 `dumpsys accessibility` 存在 `Ui Automation` →
     提示“UiAutomation 被 GKD/其他自动化占用”；
   - 无焦点字段；
   - 密码字段；
   让面板状态区给出可操作提示，而不是笼统 `uiautomator dump failed`。
3. **P2（长期推荐）**：实现可选 AccessibilityService helper APK + Host 字段读取
   适配层（helper → uiautomator → 兼容回退）；先只做读取，写入沿用现有原子
   同步协议。
4. **P3（按需）**：若无障碍树覆盖不足，评估 IME helper（增强 ADBKeyboard）或
   在 helper 中加入 `ACTION_SET_TEXT`/`ACTION_SET_SELECTION` 写增强。

## 8. 验证清单

- GKD 保持运行（无障碍 + 自动化/Shizuku 模式）时启用 helper：
  - GKD 跳广告功能仍正常；
  - `uiautomator dump` 仍因 UiAutomation 被 GKD 占用而失败（预期），但 helper
    读取 `/android/field` 正常；
  - 面板输入条无延迟（helper 读取 <100ms 目标）且不出现 `uiautomator dump failed`。
- GKD 关闭/未安装 helper 时：回退 uiautomator；再失败回退兼容输入。
- 多 App 字段读取：QQ、设置搜索框、浏览器/WebView、Compose 应用、多行输入框、
  密码框、空输入框、已有长文本、带选区文本。
- 字段切换：在手机镜像点击另一个输入框后，helper 返回新字段 `fieldKey`，旧会话
  失效并重新读取。
- helper 权限/通信：无 token 请求被拒绝；helper 不提供写/不记录文本；仅焦点字段。
- 健壮性：helper 进程被杀/无障碍被系统关闭/手机重启后重新绑定；adb 断线重连；
  多设备切换（helper 是单设备本机组件，每个设备分别安装/启用）。
- 现有输入同步测试矩阵（[input-sync.md](input-sync.md)）在 helper 模式下全部重跑。

## 9. 参考

- Android `UiAutomationManager`（单实例限制）：
  https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/accessibility/java/com/android/server/accessibility/UiAutomationManager.java
- Snippet UiAutomator（UiAutomation 只能一个客户端）：
  https://fuchsia.googlesource.com/third_party/github.com/google/snippet-uiautomator/+/refs/heads/main
- 读屏失败与常见报错排查（GKD/自动记账/Shizuku 冲突）：
  https://www.androidadcleaner.com/guides/troubleshooting
- GKD 讨论：Shizuku 在 GKD 中的作用 / 无障碍与自动化模式：
  https://github.com/orgs/gkd-kit/discussions/594
  https://github.com/orgs/gkd-kit/discussions/1338
  https://github.com/orgs/gkd-kit/discussions/1069
- GKD Releases（1.12/1.13 自动化模式、伴生无障碍、触摸优化）：
  https://github.com/gkd-kit/gkd/releases
- 本机设备探针：GKD 1.13.2 + Shizuku 安装；`uiautomator dump` 失败 logcat
  `UiAutomationService ... already registered!`；停用 GKD 后 dump 成功产出
  11259 字节 XML。
