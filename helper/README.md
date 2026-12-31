# DSH Android 助手（可选字段读取与 APP 连接组件）

这是 `dsh-android-control` 的**可选**手机端组件，有两个用途：

1. **字段读取**：替代 `uiautomator dump` 读取当前焦点输入框，不占用 UiAutomation，因此可以和 GKD 等常驻无障碍/自动化应用同时运行。
2. **APP 连接**：通过一次性邀请与 DSH 所有者配对，主动建立出站 HTTPS/WSS 通道，在不需要 adb 的情况下执行本机接受、DSH 批准的观察、输入、文件、定位、通知推送、通知读取或 shell 操作。配对、设备通道、当前支持的 scope、面板能力与安全边界见 [docs/app-connection.md](../docs/app-connection.md)。APP 模式采用**原生优先、Shizuku 可选**：定位、Agent 通知推送、通知读取、无障碍 UI 树/字段、文本替换、单指手势、导航/音量、应用列表与启动、设备尺寸、原生截图（Android 11+）和共享存储文件由 App 原生实现，不要求 Shizuku；scrcpy H.264/H.265 视频、Opus 音频与控制流、剪贴板同步、键盘输入、ADBKeyboard、强制停止、电源/亮度/常亮控制、非共享存储文件与 shell 仍需要已授权的 Shizuku。未授权 Shizuku 时 App 仍可连接 DSH 并使用原生能力；DSH 插件会禁用当前不可用的入口并给出提示。

> **安全警告**：不要连接不信任或来源不明的 DSH 服务（包括来源不明的地址、配对码或邀请链接）。APP 连接在你批准并授予能力后，可让 DSH 读取屏幕、无障碍界面、输入文本、剪贴板、文件和手机位置，并可能通过 shell 执行设备命令；不受信任的 DSH 会造成隐私泄露和设备被远程控制的风险。只连接你本人部署或明确信任的主机，核对 HTTPS 地址、服务器证书指纹/证书公钥指纹（自签监听时）与主机身份指纹，并谨慎授予 `shell` 等高风险能力。自签证书和私钥由你自行生成、保管和续期。

- 包名：`com.magiccrazyman.dsh.androidcontrol`（debug 变体使用 `.dev` 后缀，可与正式版并存）
- 正式版与 debug 版共用同一源码；正式发布必须使用仓库之外的长期签名密钥，不要使用 debug 签名分发
- 随 npm 插件分发的 APK：发布时由 GitHub Actions 注入 `plugin/assets/dsh-android-control-helper.apk`；
  该文件和各版本 APK 不提交到 git，签名 APK 与 `helper-manifest.json` 归档在 GitHub Release 的 `helper-v<版本>` 中
- 最低 Android 8.0（API 26），目标 Android 15（API 35），编译 Android 16（API 36）
- 不需要 root；不申请悬浮窗、不抓屏、不监听按键、不保存输入内容；仅在用户授予定位权限并接受 `location` 能力时按需读取位置，不后台持续定位、不保存或上传位置

> 包名迁移：早期内部试用包使用 `com.magiccrazyman.dsh.fieldhelper`（debug 变体
> `com.magiccrazyman.dsh.fieldhelper.dev`）；现已改为
> `com.magiccrazyman.dsh.androidcontrol`（debug 变体 `.dev` 后缀）。旧包与新包不共享应用数据、
> Keystore 配对、无障碍启用状态、Shizuku 授权或电池优化白名单。首次安装新包前请卸载旧包，
> 然后重新授予 Shizuku、启用无障碍并完成配对。

## 为什么需要它

`uiautomator dump` 底层使用的 `UiAutomation` 在同一用户/显示下只能有一个客户端。
GKD 的自动化/Shizuku 模式会占用 UiAutomation（实测 GKD 1.13.2 + Shizuku 时
`uiautomator dump` 报 `UiAutomationService ... already registered!`）。本助手使用
普通 `AccessibilityService`，多个无障碍服务可以同时启用，所以能与 GKD 共存。

## 安装与启用

```bash
# 安装（可重复安装覆盖旧版本）
adb install -r path/to/plugin/assets/dsh-android-control-helper.apk

# 打开 App（也可以直接在手机上点图标）
adb shell monkey -p com.magiccrazyman.dsh.androidcontrol -c android.intent.category.LAUNCHER 1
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
  `adb shell am broadcast -a com.magiccrazyman.dsh.androidcontrol.SET_TOKEN -p ... --es token ...`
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
- 只响应带正确 token 的 `/field` 请求或已配对 DSH 的按需请求；不持续抓屏、不记录按键、
  不持久化输入文本，不保存屏幕内容或文件内容。
- 可在系统无障碍设置中随时关闭。
- `ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION`（可选）：仅用于 `location` scope 的按需定位。App 内“授权定位权限”按钮同时请求精确与粗略权限，用户可只授予粗略位置；不申请 `ACCESS_BACKGROUND_LOCATION`。常驻服务声明 `specialUse|location` 前台服务类型（`FOREGROUND_SERVICE_LOCATION`），仅在已授予定位权限且本机接受 `location` 时使用 location 类型；撤销权限后定位请求返回明确错误。
- `POST_NOTIFICATIONS`（Android 13+ 运行时权限，可选）：用于启用常驻服务通知以及 `notify` scope（“推送通知”）的 Agent 通知推送。App 内显示“推送通知权限”状态与“授权推送通知权限”按钮；未授予、应用通知被关闭或「DSH 代理通知」渠道被关闭时，`notify.post` 上报不可用（原因 `notification-permission-required`）并拒绝执行。Agent 通知使用独立的 `dsh_agent_notifications` 渠道（默认重要性、可展开 BigText、锁屏默认隐藏正文、可点击打开 App），不使用 Toast，也不写入日志或存储。
- `POST_PROMOTED_NOTIFICATIONS`（Android 16+ 普通权限，非运行时权限）：用于在视频流/图片流观察时把合并后的常驻观察提醒请求提升为 Live Updates；在 ColorOS 16/17 上以流体云（状态栏胶囊、通知中心与锁屏卡片）显示。是否实际显示为流体云还取决于系统/ColorOS 为本应用开启「流体云显示实时活动」，helper 页面显示该状态并提供打开设置入口；Android 15 及以下或未开启时保持普通常驻通知。
- 通知使用权（系统设置，非运行时权限；可选，仅 `notifications` scope 使用）：声明 `AppNotificationListenerService`（`BIND_NOTIFICATION_LISTENER_SERVICE`），由用户在系统“通知使用权”页面手动开启；App 内显示状态与“打开通知使用权设置”按钮。开启后，`notifications.read` 可读取当前活跃通知，连接期间新通知通过 `notifications.posted` 事件发给已配对 DSH。未开启/服务未连接时 `notifications.read` 上报不可用（原因 `notification-access-required`）。`notify` 与 `notifications` 是两个独立 scope，互不影响；读取到的通知内容不写入磁盘或日志，Android 15 起系统可能隐藏被标记为敏感的通知正文（标记 `contentMayBeRedacted`），可由下一条的授权显式解除。按需通过 `notifications.image` 二进制 RPC 返回小图标、大图标和标准大图的有界缩略图（仅当前仍活跃的通知）；自定义 RemoteViews 与 MessagingStyle 内嵌图片不在标准 extras 中，无法提取。
- 敏感通知正文授权（Android 15+，可选，需要 Shizuku）：系统默认只向受信任的通知监听器提供被标记为敏感的通知正文。helper 在 Android 15+ 显示“敏感通知读取”状态；Shizuku 已授权（ADB shell 身份）时显示“允许读取敏感通知”按钮，没有 Shizuku 时不显示按钮，Android 15 以下不显示该状态和按钮。点击按钮后先展示风险警告，再进行第二次确认，确认后由 Shizuku 执行系统 AppOps `RECEIVE_SENSITIVE_NOTIFICATIONS=allow` 并重连通知监听；已允许时显示“撤销敏感通知读取”。该授权仅对当前 helper 包生效，不新增 DSH scope，但会让 helper 读取所有被系统标记为敏感的通知正文（银行交易、验证码等）；如果你已在 DSH 中授权通知读取或配置自动化，这些正文会发送给 DSH 并可能记录在自动化会话中。App 不申请 `RECEIVE_SENSITIVE_NOTIFICATIONS` 权限（保护级别为 `signature|role`，普通应用无法获得）；授权可在 App 内撤销（恢复 AppOps 默认），重装应用、更换设备或某些系统更新后可能需要重新授权。
- `QUERY_ALL_PACKAGES`：用于原生列出已安装应用（与 adb `pm list packages` 语义一致）。
- `MODIFY_AUDIO_SETTINGS`：用于原生调整媒体音量。
- `MANAGE_EXTERNAL_STORAGE`（Android 11+ 特殊访问权限，可选）：仅在用户于 App 内点击
  “授予所有文件访问权限”后启用共享存储内的原生文件浏览/传输；其他路径仍需要 Shizuku。
- 无障碍服务额外声明单指手势、截图和界面内容读取能力：用于按需手势、Android 11+ 原生截图、
  界面树/字段读取与文本替换，不持续抓屏。

## 操作提示（Toast 与常驻通知）

APP 连接模式下，helper 会告知你 DSH 当前在手机上触发了什么行为（adb 传输不经过 helper，
不会出现这些提示）：

- **一次性操作走 Toast**：截图（包括 `android-control` skill 触发的 `android_screenshot`）、
  UI 树读取、应用列表/启动/停止、shell 命令、文件目录浏览与读写、位置读取、屏幕唤醒/关闭/解锁、
  亮度与充电保持唤醒设置、headless 进入/恢复等会显示一条短暂的 Toast，例如
  `DSH：触发截图`、`DSH：启动应用 com.example.app`；相同文案在 1.5 秒内重复触发只显示
  一次。
- **持续性流合并为一条观察通知**：视频流（`scrcpy.start` 到 `scrcpy.stop`，含面板视频流、
  `android_stream` 无头缓冲流及基于该缓冲的截图）与图片流（面板 MJPEG）会合并为一条常驻观察通知：
  观察期间状态栏流体云胶囊显示应用图标与观察计时器（Android 16+）。
  所有 Android 版本统一使用 Standard 通知（仅使用 smallIcon 作为图标，不设置 largeIcon）：仅视频流时标题
  「DSH 视频流进行中」并附编码、分辨率、帧率与是否含音频；仅图片流时「DSH 图片流进行中」；
  两者同时显示「DSH 正在观察屏幕」。正文不再包含「停止后自动消失」文案，末尾追加观察计时
  （如 `H.264 · 1080p · 15fps · 00:12`）；多路视频流会合并显示数量。
  ColorOS 17 实测胶囊文字颜色由系统决定（`setColor` 不作用于胶囊），胶囊计时器为系统默认白色。
  流关闭、TTL 到期、连接停止或解除配对后自动消失。Host 通过 `screen.mirror` RPC 精确通知
  图片流开始与结束；旧版 Host 未发送该信号时，helper 会把 1 秒内连续 3 次及以上的截图请求
  推断为图片流，并在 3 秒无新截图后清除图片流部分（仍有视频流时保留视频流提醒）。
  Android 16+ 上会在满足条件时请求提升为 Live Updates；在 ColorOS 16/17 且用户已开启本应用的
  「流体云显示实时活动」时以流体云形式展示，否则（或 Android 15 及以下）保持普通常驻通知。
  helper 页面显示「流体云实时活动」状态，并提供「打开实时活动设置」入口。
- **经常性回控保持静默**：点击、长按、滑动、按键、文本输入、scrcpy 控制流、自动
  `input.wake` 唤醒以及 `device.status` / `device.size` / 文件路径探测等内部查询不发 Toast，
  也不建立常驻通知。
- **Agent 通知**：仅在 DSH 与手机都授予 `notify` scope 且手机允许通知时，`notify.post`
  会向通知栏发送 Agent 指定的标题与正文（默认标题「DSH 通知」），点击通知打开 App，
  由用户手动清除；不会额外显示 Toast，也不会在通知或日志中写入未授权内容。

常驻通知使用独立的「DSH 操作与流提醒」低重要性通知渠道（无提示音、无振动、不显示角标），
需要系统通知权限（Android 13+ 在启用常驻服务时请求）；Android 16+ 的 Live Updates/流体云
还需要 `POST_PROMOTED_NOTIFICATIONS` 权限（普通权限，安装即授予）以及用户在系统设置中开启
本应用的实时活动/流体云开关。未授予通知权限时 Toast 仍可显示，但常驻通知不会出现在通知中心。
部分 ROM 的后台策略可能限制 Toast 展示，建议按上文完成电池优化设置。

## 已知限制

- 与 `uiautomator dump` 一样依赖 App 的无障碍节点实现：部分 App（自绘界面、
  某些 WebView/游戏、节点混淆的界面）可能读不到字段；此时插件会回退。
- 选区/光标 API 在部分 App 返回 `-1`；插件当前仍会在准备输入时把光标移到末尾
  （按已有产品约定）。
- 写入若需要 `ACTION_SET_TEXT`/`ACTION_SET_SELECTION` 精确替换尚未实现（可选
  后续增强）。
- 低电量/ROM 后台策略可能杀掉无障碍服务（见上）。
- 未安装/未启用本 App 时插件行为与原来完全一致。

## 配对式 APP 连接（基础能力）

配对入口在 DSH 的 `设置 → Android 设备`。手机侧在本 App 的卡片里填写 DSH HTTPS 根地址和一次性配对码，核对主机指纹并提交；DSH 所有者批准后，手机还要在本地选择接受的能力并启用常驻服务。首次授权 Shizuku、启用无障碍、推送通知权限和系统通知使用权都必须由用户在手机上完成。

配对完成后，已配对卡片中提供「管理本机权限」：可以随时修改本机接受的能力，显示每项能力当前是“已生效 / Host 已批准本机未接受 / 等待 DSH 授权”。Host 侧在 DSH「Android 设备」中独立修改批准范围，两边修改都不需要重新配对，实际生效权限取交集；保存本机权限后会重连常驻服务。App 升级新增的能力默认不勾选，不会自动加入已配对的本机接受列表。

如果 DSH 没有公网域名（包括桌面端），DSH 所有者可以在插件配置页开启“独立 HTTPS 设备监听”。此时在手机卡片的“APP 远程连接”区域填写 DSH 设置页显示的监听地址（`https://IP:端口`）和可选字段“服务器证书公钥指纹（64 位十六进制 SHA-256，可带冒号分隔）”。该指纹固定的是服务器叶证书的 SPKI SHA-256，与 DSH 设置页显示的“服务器证书公钥指纹（SHA-256，SPKI）”一致；留空时继续使用系统 CA 校验（适用于原有公网证书服务）。配置了指纹后，配对、状态查询、会话和 WebSocket 都要求服务器证书匹配；不匹配会在发送配对码前失败。提交前的确认对话框会显示 TLS 证书指纹、证书公钥指纹、证书主题/SAN/有效期和 DSH 主机身份指纹，必须手动勾选确认才能提交；提交后仍需 DSH 所有者核对设备公钥指纹并批准。App 不提供忽略证书错误、信任所有证书或自动信任用户安装 CA 的开关。证书同密钥续期无需改手机；更换密钥需先解除配对再重新配对并核对新指纹；运行期证书不匹配会进入配置错误并提示解除配对后重配，不会无限重试。详细安全边界与证书要求见 [docs/app-connection.md](../docs/app-connection.md)。

当前能力分为两类：

- **原生能力（不需要 Shizuku 或 adb）**：按需定位（App 系统定位权限）、Agent 通知推送（`notify` scope 与通知权限）、通知读取（`notifications` scope 与系统通知使用权，可读取当前活跃通知并发送连接期间的新通知事件）、无障碍界面树与焦点字段读取、当前焦点字段文本替换/输入法动作、单指点击/滑动、系统导航动作、媒体音量、应用列表/前台应用/启动、设备尺寸、Android 11+ 无障碍截图、共享存储内文件浏览/上传/下载（需用户授予所有文件访问）。无障碍相关能力需要用户开启本 App 的无障碍服务，定位、推送通知、通知使用权和文件访问各自需要对应系统权限。
- **可选 Shizuku 后端**：scrcpy-server 视频/音频/控制流（随 APK 打包）、剪贴板同步、键盘输入与修饰键注入、ADBKeyboard 路径、`ime.set`、应用强制停止、屏幕唤醒/休眠/解锁、充电常亮/亮度/headless 控制、非共享存储文件路径与 raw shell。通过 Shizuku 官方 UserService 以 ADB shell 身份（UID 2000）执行；App 拒绝 root 身份启动的 Shizuku。

能力是否可用由手机本地权限/服务状态决定并通过配对通道上报；DSH 批准并且本机接受的 scope 仍是授权上限，Shizuku 授权只会在这些 scope 内解锁其专属功能，不会扩大 scope。旧版配对无需因为能力上报更新而重新配对即可使用原生能力；需要某能力时仍需在 DSH 与本机授予相应 scope。构建产物在 `helper/build/outputs/apk/debug/dsh-field-helper-debug.apk`；签名 release APK 由 GitHub Actions 构建并作为 GitHub Release 资产上传，随后由插件发布 workflow 注入 npm 包，不要把 debug 包作为发布资产分发。

需求 `JDK 17+`、Android SDK Platform 36 与 Build Tools 35.0.0。构建使用 Gradle Wrapper：

```bash
export ANDROID_HOME=/path/to/android-sdk
./helper/gradlew -p helper testDebugUnitTest assembleDebug

# 只有带完整发布签名时才生成正式变体；密钥与密码不要提交到仓库
DSH_HELPER_KEYSTORE=/secure/path/release.keystore \
DSH_HELPER_KEYSTORE_PASSWORD=... \
DSH_HELPER_KEY_ALIAS=... \
DSH_HELPER_KEY_PASSWORD=... \
./helper/gradlew -p helper assembleRelease
```

没有 `ANDROID_HOME` 时可设置 `ANDROID_SDK_ROOT` 或 `helper/local.properties` 的 `sdk.dir`。旧的 `helper/build.sh` 仅作为兼容入口，会调用 Gradle 构建 debug 变体，不再直接调用 aapt2/d8，也不覆盖随插件分发的 APK。debug 变体优先使用已有的 `helper/.signing/debug.keystore`（已 gitignore），不存在时使用标准 debug 签名。

### 生成正式签名密钥（一次性）

正式发布必须使用独立于 debug 的长期签名密钥。建议在可信离线环境用 JDK 17 的 `keytool` 生成，
并把 keystore 与密码分别备份到密码管理器和离线介质；不要使用 `-storepass` / `-keypass`
命令行参数，避免密码进入 shell 历史或进程列表：

```bash
mkdir -p "$HOME/.config/dsh/helper-release"
chmod 700 "$HOME/.config/dsh/helper-release"

keytool -genkeypair -v \
  -keystore "$HOME/.config/dsh/helper-release/dsh-helper-release.p12" \
  -storetype PKCS12 \
  -alias dsh-helper \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=DSH Android Helper"

chmod 600 "$HOME/.config/dsh/helper-release/dsh-helper-release.p12"
```

- `keytool` 会交互式询问 keystore 密码与 key 密码；建议使用同一个高强度随机密码，并保存在
  密码管理器中。PKCS12 通常要求 key 密码与 store 密码一致，`DSH_HELPER_KEY_PASSWORD` 填同一值。
- `-validity 10000` 约 27 年，保证已发布 App 能长期原地升级；丢失密钥或密码后，已发布 App
  无法再以同一签名升级。
- 生成后可用 `keytool -list -v -keystore ... -alias dsh-helper` 核对别名和证书（会安全提示输入密码）。
- 签名密钥只应放在仓库之外（例如 `~/.config/dsh/helper-release/`，权限 0700/0600）；
  `*.jks`、`*.keystore`、`*.p12`、`*.pfx` 与 `.dsh-secrets/` 已由 `.gitignore` 忽略，但不要依赖忽略规则兜底。

### 在发版流程中安全提供密钥

本机签名构建：用 `read -rsp` 从终端读取密码（不回显、不进入命令参数/历史），只在当前构建进程
环境里导出变量，完成后立即 `unset`；使用 `--no-daemon`，不要在共享登录账号或不可信 shell 中执行：

```bash
cd /path/to/dsh-android-control
export DSH_HELPER_KEYSTORE="$HOME/.config/dsh/helper-release/dsh-helper-release.p12"
export DSH_HELPER_KEY_ALIAS="dsh-helper"
read -rsp "Keystore password: " DSH_HELPER_KEYSTORE_PASSWORD; echo
read -rsp "Key password: " DSH_HELPER_KEY_PASSWORD; echo
export DSH_HELPER_KEYSTORE_PASSWORD DSH_HELPER_KEY_PASSWORD

./helper/gradlew -p helper clean testDebugUnitTest assembleRelease --no-daemon

unset DSH_HELPER_KEYSTORE_PASSWORD DSH_HELPER_KEY_PASSWORD
```

- 环境变量对同一构建进程的子进程可见；在受信任本机会话中运行，避免把密码写进仓库内的
  `.env`、`gradle.properties`、README、聊天消息或 CI 日志。若必须用本机环境文件，放在仓库外
  且权限 0600，并只让当前 shell 临时 `source`，构建后删除/关闭会话。
- CI（例如 GitHub Actions）应把 keystore 的 base64 与两项密码保存为受保护的 secret/environment
  secret，仅在签名 job 的构建步骤注入，解码到 `$RUNNER_TEMP` 的 0600 临时文件并在 `trap` 中删除；
  不要启用 `set -x`，不要在日志中打印环境变量或 secret：

```yaml
- name: Build signed helper
  env:
    KEYSTORE_B64: ${{ secrets.DSH_HELPER_KEYSTORE_B64 }}
    DSH_HELPER_KEYSTORE_PASSWORD: ${{ secrets.DSH_HELPER_KEYSTORE_PASSWORD }}
    DSH_HELPER_KEY_PASSWORD: ${{ secrets.DSH_HELPER_KEY_PASSWORD }}
    DSH_HELPER_KEY_ALIAS: dsh-helper
  run: |
    umask 077
    export DSH_HELPER_KEYSTORE="$RUNNER_TEMP/helper-release.p12"
    trap 'rm -f "$DSH_HELPER_KEYSTORE"' EXIT
    printf '%s' "$KEYSTORE_B64" | base64 -d > "$DSH_HELPER_KEYSTORE"
    ./helper/gradlew -p helper clean testDebugUnitTest assembleRelease --no-daemon
```

正式发布由 GitHub Actions 完成（推荐，见 [docs/release.md](../docs/release.md)）。缺少
`DSH_HELPER_KEYSTORE*` 时本地只能得到
`helper/build/outputs/apk/release/dsh-field-helper-release-unsigned.apk`，它和 debug 包都
不能作为发布资产；不要手工把它复制到 `plugin/assets/`：

```bash
export ANDROID_HOME=/path/to/android-sdk
export DSH_HELPER_KEYSTORE=/secure/path/release.keystore
export DSH_HELPER_KEYSTORE_PASSWORD=...
export DSH_HELPER_KEY_ALIAS=...
export DSH_HELPER_KEY_PASSWORD=...
./helper/gradlew -p helper clean testDebugUnitTest assembleRelease

# 确认输出是正式签名且包名不带 .dev
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --verbose --print-certs \
  helper/build/outputs/apk/release/dsh-field-helper-release.apk
"$ANDROID_HOME/build-tools/35.0.0/aapt" dump badging \
  helper/build/outputs/apk/release/dsh-field-helper-release.apk | head -n 3
```

签名验证、版本/CHANGELOG 更新和真机验证都通过后，推送 `helper-v<版本>` tag 触发
`Release Helper APK` workflow，由它创建 GitHub Release 并上传签名的
`dsh-android-control-helper-<版本>.apk`、`helper-manifest.json` 和 `SHA256SUMS`。随后推送
插件 `v<版本>` tag，`Release Plugin` workflow 会下载并校验与当前 helper 版本匹配的发布资产，
再注入 npm 包并发布。签名密码不要写入仓库、命令历史或文档。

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
- APP 模式输入条/虚拟键盘链路：KB2000（Android 14 / ColorOS，debug 包 0.3.0-dev）经
  APP 连接后，`/android/ime` 返回当前编辑器状态，`/android/field` 经 `ui.field` 返回
  `reader:"helper"` 并读取焦点字段，`/android/input` 写入与回读、`/android/text` 退格及
  `/android/ime` 的 ADBKeyboard 切换/恢复均通过，不再触发 adb-only 的 shell 错误。
  临时正式签名 release APK（`0.3.1-temp` / versionCode 4）亦在 PJZ110（Android 17）
  验证虚拟键盘可正常触发。
