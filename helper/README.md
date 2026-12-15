# DSH 字段读取助手（可选 AccessibilityService 辅助 App）

这是 `dsh-android-control` 的**可选**手机端组件，用来替代 `uiautomator dump`
读取当前焦点输入框。它不占用 UiAutomation，因此可以和 GKD 等常驻无障碍/自动化
应用同时运行。

- 包名：`com.magiccrazyman.dsh.fieldhelper`
- 随插件分发的 APK：`plugin/assets/dsh-field-helper.apk`
- 最低 Android 8.0（API 26），目标 Android 14（API 34）
- 不需要 root；不申请悬浮窗、不抓屏、不监听按键、不保存输入内容

## 为什么需要它

`uiautomator dump` 底层使用的 `UiAutomation` 在同一用户/显示下只能有一个客户端。
GKD 的自动化/Shizuku 模式会占用 UiAutomation（实测 GKD 1.13.2 + Shizuku 时
`uiautomator dump` 报 `UiAutomationService ... already registered!`）。本助手使用
普通 `AccessibilityService`，多个无障碍服务可以同时启用，所以能与 GKD 共存。

## 安装与启用

```bash
# 安装（可重复安装覆盖旧版本）
adb install -r plugin/assets/dsh-field-helper.apk

# 打开 App（也可以直接在手机上点图标）
adb shell monkey -p com.magiccrazyman.dsh.fieldhelper -c android.intent.category.LAUNCHER 1
```

1. 打开 「DSH 字段读取助手」。
2. 点「打开无障碍设置」，找到 **DSH 字段读取服务** 并开启。
3. 回到 App 确认状态显示：
   - 无障碍服务：已开启并连接
   - 本地服务：运行中 · 127.0.0.1:17321
   - 面板配对：等待 DSH 插件配置（插件第一次读取时会通过 adb 自动配置 token，
     之后显示“已配置”）

> ColorOS 的“未验证应用/安装增强防护”可能会在 `adb install` 时要求输入密码或
> 完成滑块的系统安全验证；这是系统安装安全流程，请按手机屏幕提示完成。APK 使用
> 自签名 debug 证书，因此会显示“开发者身份未验证”。

## ColorOS 低电量限制（重要）

**ColorOS 在低电量、省电模式或后台清理时可能自动停止无障碍应用**，本助手被停止
后，DSH 面板的 `/android/field` 会读取失败并回退到 `uiautomator dump` / 兼容输入
（已有内容无法预填，但快速输入顺序仍正常）。

建议：

- 点击 App 主页的「电池优化设置」，将本应用设为 **不优化 / 允许后台运行**；
- 点击「应用信息」→ 电池，允许完全后台行为/自启动（不同 ColorOS 版本名称略有
  差异）；
- 从最近任务里锁定本应用（可选）；
- 如果面板读取失败：回到本 App 查看状态；若显示“已启用但进程未连接”或“未开启”，
  重新开关一次无障碍服务或重新打开本 App，然后重试 DSH 面板输入条。

App 主页内有醒目的橙色提醒卡片，明确写出这个限制。

## 它如何工作

```
DSH Host ──adb forward tcp:0 tcp:17321──▶ 手机 127.0.0.1:17321
          (HTTP + X-DSH-Token)              │
                                            ├─ GET /health
                                            └─ GET /field  ──▶ AccessibilityService
                                                                 getRootInActiveWindow()
                                                                 findFocus(FOCUS_INPUT)
```

- 配对 token 由 DSH Host 每次进程启动随机生成，通过
  `adb shell am broadcast -a com.magiccrazyman.dsh.fieldhelper.SET_TOKEN -p ... --es token ...`
  发送；`ConfigReceiver` 声明了 `android.permission.DUMP` 发送方权限（adb shell
  持有该权限，普通 App 无法重配 token）。
- `/field` 返回 JSON：`found`、`editable`、`masked`、`text`、`hint`、
  `selectionStart`、`selectionEnd`、`packageName`、`className`、`resourceId`、
  `windowId`、`bounds`、`fieldKey`。
- 密码框（`isPassword()`）或掩码文本只返回 `masked: true` 和空 `text`。
- Host 的读取优先级：**helper → uiautomator dump → 兼容输入**。helper 未安装、
  未启用、被系统停止或端口失败时会在 3 秒内快速回退。
- helper 只负责**读取**；写入仍走插件现有 `/android/input` 的 scrcpy/adb 原子
  编辑路径。

## 权限与隐私

- `BIND_ACCESSIBILITY_SERVICE`：读取当前焦点可编辑节点的文本/选区。
- `INTERNET`：仅用于绑定手机本机 `127.0.0.1` HTTP 端口；不对外网监听。
- 只响应带正确 token 的 `/field` 请求；不抓屏、不记录按键、不持久化输入文本，
  不保存屏幕内容。
- 可在系统无障碍设置中随时关闭。

## 已知限制

- 与 `uiautomator dump` 一样依赖 App 的无障碍节点实现：部分 App（自绘界面、
  某些 WebView/游戏、节点混淆的界面）可能读不到字段；此时插件会回退。
- 选区/光标 API 在部分 App 返回 `-1`；插件当前仍会在准备输入时把光标移到末尾
  （按已有产品约定）。
- 写入若需要 `ACTION_SET_TEXT`/`ACTION_SET_SELECTION` 精确替换尚未实现（可选
  后续增强）。
- 低电量/ROM 后台策略可能杀掉无障碍服务（见上）。
- 未安装/未启用本 App 时插件行为与原来完全一致。

## 构建

需要 Android SDK（platform 34 + build-tools，例如 build-tools 34.0.0）和 JDK。

```bash
ANDROID_HOME=/path/to/android-sdk bash helper/build.sh
# 或显式指定：
ANDROID_BUILD_TOOLS=/path/to/build-tools/34.0.0 \
ANDROID_PLATFORM_JAR=/path/to/platforms/android-34/android.jar \
OUT=plugin/assets/dsh-field-helper.apk \
bash helper/build.sh
```

构建脚本直接调用 `aapt2`、`javac`、`d8`、`zipalign`、`apksigner`，不依赖 Gradle。
签名密钥保存在 `helper/.signing/debug.keystore`（已 gitignore；首次构建自动生成，
保留该文件可让后续版本覆盖安装签名一致）。

## 与插件的衔接

- Host 端客户端在 `plugin/lib/field-helper.js`：负责 `adb forward`、token 配置、
  `GET /health`/`GET /field` 和 3 秒负缓存，失败返回 `null` 回退。
- `plugin/index.js` 的 `POST /android/field` 准备流程优先使用 helper，响应里带
  `reader: "helper" | "uiautomator"`；字段读取成功后仍进入现有
  `InputSessionStore` 的全量目标文本 + revision 同步流程。
- 相关设计调研见 `docs/field-reader.md`（在 `docs/field-reader` 分支）。

## 真机验证记录（OnePlus 8T / Android 14 / ColorOS）

- 只启用 helper（GKD 关闭）：`POST /android/field` 返回
  `reader: "helper"`，读取已有文本/空占位字段正常；`POST /android/input`
  的全量文本 + revision 同步与 stale 丢弃通过。
- **GKD 1.13.2 + Shizuku 同时开启**：`dumpsys accessibility` 显示
  `Ui Automation[...]` 被 GKD 占用，`uiautomator dump` 失败（exit 137），
  但 helper 无障碍服务与 GKD 伴生服务同时启用时：
  - helper `/field` 正常读取焦点输入框（包括 Settings 搜索框的空字段/已有文本）；
  - `POST /android/field` 返回 `reader: "helper"`，`/android/input` 写入与清空均成功；
  - GKD 进程与自动化服务保持运行。
- 注意：重新启用 GKD 时 ColorOS 可能把已启用的无障碍服务列表重置为只有 GKD，
  需要到「设置 → 无障碍 → 已下载的应用」再次打开 **DSH 字段读取服务**，确认两者
  同时显示“已开启”。这与 App 内 ColorOS 低电量提醒一并注意。
- 空字段占位符：ColorOS Settings 的 AutoCompleteTextView 会把 hint 作为 text
  暴露；helper 已比较 `hint` 并把相同内容视为空字符串，避免把占位提示填入面板。
