# Changelog

## [未发布]

## [0.31.0] - 2026-12-31

### Added

- **配套 helper APK 0.8.0**：包含 App 模式视频流/图片流观察提醒的 Android 16+ Live Updates / ColorOS 流体云支持、状态栏胶囊与正文观察计时、应用图标及统一 Standard 通知改版；需升级 helper APK 使用新的流体云提醒与「流体云实时活动」设置入口，升级后沿用现有配对。
- **helper 流体云观察提醒（Android 16+ Live Updates）**：APP 模式使用视频流或图片流观察时（含 `android_stream` 视频帧缓冲及基于该缓冲的 `android_screenshot`），helper 将观察提醒请求提升为 Android Live Updates；在 ColorOS 16/17 且用户为本应用开启「流体云显示实时活动」后，以流体云状态栏胶囊、通知中心与锁屏卡片展示，最后一路观察结束后自动消失。helper 页面新增「流体云实时活动」状态与「打开实时活动设置」入口；Android 15 及以下或未开启时保持普通常驻通知。构建改用 Android SDK Platform 36 并声明 `POST_PROMOTED_NOTIFICATIONS`；需升级 helper APK。

### Changed

- **helper 观察提醒合并**：视频流与图片流常驻通知合并为一条聚合观察通知（仅视频/仅图片沿用原本文案，两者同时显示「DSH 正在观察屏幕」），多路视频流仍合并计数；从旧版 helper 升级时会清理遗留的两条旧通知。
- **helper 观察通知图标**：APP 模式视频流/图片流观察通知的小图标由通用远程图标改为应用图标（`ic_logo`）；ColorOS 流体云胶囊与通知中心卡片同步显示该图标。
- **helper 流体云展示改版**：观察期间状态栏胶囊改为显示应用图标 + 观察计时器；所有 Android 版本统一使用 Standard 通知（仅使用 smallIcon 作为图标，不设置 largeIcon），正文移除「停止后自动消失」文案，并在末尾追加观察计时（如 `H.264 · 1080p · 15fps · 00:12`）；通知通过每秒更新 `setShortCriticalText` 在胶囊显示观察计时器（避免系统 chronometer 占用 ColorOS 卡片正文），并设置通知强调色（`setColor`）。ColorOS 17 实测胶囊文字颜色由系统决定，`setColor` 不改变胶囊文字，胶囊计时器为系统默认白色。

### Fixed

- **helper 通知监听自愈**：当系统通知使用权已开启但 `AppNotificationListenerService` 未连接（例如应用被停止、更新后或系统未重新绑定）时，helper 会在常驻服务启动、10 秒能力刷新周期、打开 helper 页面及点击“刷新状态”时主动调用 `NotificationListenerService.requestRebind`（15 秒节流），无需用户手动关闭再开启通知使用权；监听恢复后下一次能力刷新会把 `notifications.read` 重新上报给 Host。需升级 helper APK 生效。
- **APP 设备 helper 版本刷新**：helper 重新连接并在 `hello` 中上报新的 `appVersion` 时，Host 会写回已配对设备记录并持久化；设备在线期间设备列表、通知 `deviceInfo` 等优先使用当前连接上报的版本，无需重新配对或升级后仍有旧版本显示。版本未变化时不写盘，持久化失败也不阻塞连接。

## [0.30.0] - 2026-12-31

### Added

- **配套 helper APK 0.7.0**：新增 Android 15+ 敏感通知读取授权与撤销按钮（风险警告与二次确认），旧 helper 需升级后才能在手机上管理敏感通知授权；升级后沿用现有配对。
- **helper 敏感通知读取授权（Android 15+）**：Android 15 起系统会对未受信任的通知监听器隐藏敏感通知正文。helper 现在在 Android 15+ 显示“敏感通知读取”状态，并在 Shizuku 可用时提供“允许读取敏感通知”按钮；授权前展示风险警告并二次确认，经 Shizuku 写入当前 helper 包的 `RECEIVE_SENSITIVE_NOTIFICATIONS` AppOps 后自动重连通知监听，已允许时可在 App 内撤销。该能力不新增 DSH scope，仅影响当前 helper 包的通知正文读取；Android 15 以下不显示该状态和按钮。

## [0.29.0] - 2026-12-30

### Added

- **配套 helper APK 0.6.0**：包含权限与配对解耦、读取通知、通知图片与 `hostScopes` 支持；旧 helper 需升级后才能在手机侧使用新 scope，升级后可沿用配对记录。
- **权限与配对解耦**：已配对设备的 Host 批准权限与手机本机接受权限现在是两个独立集合，生效权限始终取交集；Host 在「设置 → Android 设备」修改权限、helper 在已配对卡片点击「管理本机权限」修改本机权限，都不需要重新配对，也不会更换 `deviceId`。helper 显示每项权限当前是“已生效 / Host 已批准本机未接受 / 等待 DSH 授权”，保存后重连常驻服务。
- **`hello-ack.hostScopes` 可选字段**：Host 在会话确认中额外返回完整批准集合，helper 用于更新并展示 Host 授权状态；协议版本保持 1，旧 helper 忽略未知字段，旧 Host 不提供该字段时 helper 仍可管理本地权限。
- **默认拒绝新权限**：App 升级只扩充本机支持列表，不会自动接受新 scope；Host 插件升级不修改已有设备的批准集合；必须两边分别明确启用后才会生效。
- **APP 模式读取手机通知（`notifications` scope / `android_notifications`）**：helper 新增
  `NotificationListenerService`（需用户在系统「通知使用权」页面手动开启），可上报当前活跃
  通知（含监听开启前仍在通知栏的通知）并在连接期间发送 `notifications.posted` 事件；Host
  校验字段上限后只保存在进程内 100 条/15 分钟缓冲，不落盘、不写日志。新增独立
  `notifications` scope（展示名「读取通知」）与 `notifications.read` 原生能力，无法获得
  通知使用权时上报 `notification-access-required`；支持 `list`（内存缓冲）与 `active`
  （当前通知栏快照），adb 模式明确不支持。通知项带 `images` 类型列表（`smallIcon`/
  `largeIcon`/`picture`），工具默认按需通过二进制 RPC `notifications.image` 取回有界缩略图
  并作为 DSH 图像附件返回（`includeImages`/`imageLimit` 可调）；只支持标准通知 extras，
  RemoteViews/MessagingStyle 内嵌图片不可提取。已清除的历史通知和断线期间的通知不可获取。
- **通知触发自动化（`android_notification_watch`）**：在 Schedule 服务可用时注册
  `android_notification_watch`，用包名与可选标题/正文子串、ongoing、正文开关和最小间隔
  匹配通知，并通过 `ctx.schedule.submit` 把观察结果投递到已有活跃 Schedule 任务。规则只
  保存匹配条件、设备 id 与任务 id（0600 文件），不保存通知正文；仅连接期间的新事件触发，
  不重放启动快照；`SOURCE_TASK_BUSY` 保留最新一条退避重试。
- **通知来源设备信息**：`android_notifications` 顶层结果新增 `deviceInfo`（配对名称、型号、
  厂商、Android/helper 版本、在线状态），自动化观察新增 `device` 对象，均为 Host 配对记录
  中的可信设备身份，便于多设备时确定通知来源。
- **通知规则可视化界面**：在「设置 → Android 设备」新增「通知规则」区块，展示规则名称/说明、
  来源设备、包名（含已观察到的应用名）、标题/正文子串、常驻通知/正文开关、最短间隔、目标
  自动化任务及其提示词、上次匹配/投递时间与错误、累计投递次数；支持暂停/启用、删除和通过
  表单新建规则。规则新增 `name`/`description`/`enabled` 字段，旧规则默认启用。新增所有者
  接口用于列出、创建、更新和删除规则，只返回配置/任务摘要和运行计数，不返回通知正文。
- **配对展示更名**：保留既有 `notify` scope id、`notify.post` 能力与推送行为不变，仅把
  用户可见展示名从「通知」改为「推送通知」（helper 权限行同步改为「推送通知权限」）。
  兼容性：既有配对升级 helper/Host 后可在两边权限设置中补授 `notifications`，不需要重新
  配对；仅授予 `notify` 不会获得读取能力，反之亦然。

### Changed

- `PairedHost` 不再要求本机接受集合必须是 Host 批准集合的子集；Host 撤销某项权限时只缩小交集，不迫使手机删除本地接受记录，之后 Host 重新批准即可恢复。
- helper 的 `RemoteSessionClient` 增加 Host 授权集合监听并在重连前验证 `scopes ⊆ hostScopes`；新增 `ACTION_REFRESH_SESSION` 用于保存本地权限后重连。
- 通知读取与推送共享同一设备事件通道但各自独立授权；Host 仅在 `device-events` feature
  协商成功且有效 scope 含 `notifications` 时接收 `notifications.posted`。helper 过滤自身
  通知、截断字段并忽略图标/图片/PendingIntent/原始 extras；Android 15 起可能收到系统
  替换后的 OTP 占位正文并标记 `contentMayBeRedacted`。
- 新增离线测试 `tools/app-notifications-test.mjs` 和 helper `NotificationPayloadTest`，
  覆盖 scope/能力目录、事件/缓冲边界、规则匹配/节流/重试/持久化与工具路由。

## [0.28.0] - 2026-12-29

### Added

- **APP 模式 Agent 通知推送（`android_notify` / `notify` scope，配套 helper APK 0.5.0）**：新增
  `android_notify` 工具，允许 Agent 在 APP 连接模式下向手机通知栏推送标题与正文
  （`title` 可选，默认「DSH 通知」，≤120 字符；`text` 必填，≤2000 字符），使用独立
  `notify` scope（默认不启用）和 `notify.post` 原生能力，不经过 Shizuku 或 adb shell；
  adb 模式不支持并给出明确错误。helper 通过独立渠道「DSH 代理通知」发送可展开的
  BigText 通知，点击打开 helper；Android 13+ 使用 `POST_NOTIFICATIONS`，并检查应用及
  渠道通知开关。helper App 新增通知权限状态与「授权通知权限」按钮，权限变化时上报
  `notification-permission-required` 原因；Host 在配对设备页、能力目录与工具报错中
  提示 `notify` scope 或通知权限缺失，旧版 helper/配对需升级并重新配对。通知内容不写入
  日志或 `state.json`。

## [0.27.0] - 2026-12-28

### Added

- **APP 模式原生能力与可选 Shizuku（配套 helper APK 0.4.0）**：helper 改为原生优先、Shizuku 可选，无需 Shizuku 即可连接并使用定位、无障碍 UI 树/字段、当前焦点字段文本替换与输入法动作、单指点击/滑动、系统导航与媒体音量、应用列表/前台/启动、设备尺寸、Android 11+ 无障碍截图和共享存储内文件（需 Android 11+ 且用户授予所有文件访问）。Shizuku 仅在已授权时作为可选后端解锁 scrcpy 视频/音频/控制与剪贴板、键盘输入/ADBKeyboard、`ime.set`、强制停止应用、电源/亮度/常亮/headless、非共享存储文件和 shell，不会扩大已批准的 scope。
- **APP 模式能力状态与插件禁用提示**：设备通道在 `hello` 中新增可选的 `operationStates`/`backendStates`，并在 `hello-ack` 的 `features: ["capability-update"]` 协商后支持实时 `capability-update`；Host 按在线状态、scope、本地权限与 Shizuku 状态计算每个入口可用性并返回具体原因。Web 面板、虚拟键盘、文件、剪贴板、详情和配对设备页对当前不可用的功能禁用，并在可悬停的 `title` 中说明需开启无障碍、授予定位/文件权限或授权 Shizuku 等处理方式；协议版本保持 1，旧 helper 继续按 `capabilities` 回退，旧 Host 忽略新增字段。
- **helper 原生文件与原生输入**：新增共享存储原生文件浏览/读取/分块写入/改名/删除（`MANAGE_EXTERNAL_STORAGE`，仅 Android 11+、仅共享存储白名单并继续使用 `O_NOFOLLOW`）；补充 `ui.field.setText`、`ui.field.imeAction`、`input.global`、`input.volume` RPC，以及 `QUERY_ALL_PACKAGES`、`MODIFY_AUDIO_SETTINGS` 权限和无障碍手势/截图配置。
- **设备定位工具与 skill**：新增 `android_location` 工具与独立 `android-location`
  skill，按需返回手机物理位置（WGS84 经纬度、精度、年龄、provider、是否 mock），默认
  使用缓存位置，无缓存或 `fresh: true` 时请求新定位并支持 1000–30000 ms 超时；fresh
  失败但有缓存时返回缓存并附 `freshError`。APP 模式通过 helper App 自身的 Android 定位
  权限（精确或粗略）与 `LocationManager` 读取，新增独立 `location` scope 与 `location.get`
  能力，不经过 Shizuku 或 adb shell，不需要 `shell` scope；helper 常驻服务声明
  `specialUse|location` 前台服务类型、提供“授权定位权限”按钮并在权限变更后刷新前台类型。
  adb 模式使用随包分发的 `dsh-location-probe.jar` 通过 `app_process` 读取 LocationManager
  （ColorOS 14 的 `dumpsys location` 会脱敏坐标）。Host 校验并规范化结果、保留 mock 标记，
  不在日志或 `state.json` 保存坐标；旧版 helper 与既有配对需更新 helper APK 并重新配对后
  才能授予 `location` 能力。

### Changed

- **APP 模式启动与提醒**：helper 常驻服务不再因缺少 Shizuku 或无可用能力而拒绝启动；配对 scope 只作为授权上限，本机未授予的权限只影响对应能力的可用性。Shizuku 授权弹窗与状态改为可选增强说明（明确列出剪贴板同步、键盘输入、电源/亮度控制等需要 Shizuku 的功能），新增原生能力状态、所有文件访问授权入口和无障碍/定位状态展示；`android_status` 与面板详细信息展示原生可用功能。Shizuku 唤醒不再强制阻塞原生动作，未授权时由用户点亮屏幕。
- **输入、截图与文件路径**：APP 模式的输入条/虚拟键盘在无障碍可用时使用整字段替换与输入法动作，不需要 ADBKeyboard 或 Shizuku；返回/主页/最近任务和音量键优先走原生能力。键盘输入、修饰键、ADBKeyboard 和 IME 切换仍明确需要 Shizuku；无 Shizuku 时仅原生可用的按键保持可用，其余禁用并提示。截图优先使用 Android 11+ 无障碍截图并在旧版本/不可用时回退 Shizuku；图片流由原生截图驱动，视频流仍需要 Shizuku。文件界面按根目录显示原生或 Shizuku 可用性并禁用不可用根目录的上传/下载。
- **APP 配对权限提示**：权限选择器把除“观察”外的能力（控制、文件、定位、剪贴板）
  标为“敏感”，`shell` 保留“高风险”标记；观察不带警告标签。

### Fixed

- **APP 模式能力缺失与剪贴板门控**：旧 helper 缺少能力时仍提示升级 helper APK；新 helper 会给出无障碍未开启、定位/文件权限缺失、Shizuku 未安装/未运行/未授权/身份不支持等具体原因，而不是统一要求 Shizuku。新 helper 连接旧 Host 时仍可工作。剪贴板按钮、浮窗快捷同步、手动同步与静默同步在 Shizuku 能力不可用时禁用并显示原因，静默同步自动停止并清除本地开启状态；Host 剪贴板接口同时拒绝不可用设备。
- **APP 连接模式下的输入条与虚拟键盘**：helper 新增 `ui.field`（无障碍读取当前焦点
  输入框）、`ime.get` / `ime.set`（解析 IME 编辑器状态、切换/恢复 ADBKeyboard）与
  `input.key` 的 `repeat` 支持；Host 在 APP 模式下将字段读取、IME 查询/切换、退格、
  回车和光标移动路由到 APP RPC，不再触发 `Generic shell access through the adb path`
  并落入兼容输入。未启用无障碍或旧版 helper 时给出升级提示并回退兼容输入；非 ASCII
  文本仍依赖 ADBKeyboard。已在 KB2000（dev 包）与 PJZ110（正式签名临时 release 包
  `0.3.1-temp` / versionCode 4）真机验证。

## [0.26.0] - 2026-12-28

### Added

- **独立 HTTPS 设备监听（无公网域名 / 桌面端 DSH）**：插件配置页新增监听开关
  （`listenerEnabled`，首次安装与既有安装默认关闭）、最多 16 个明确的监听地址与端口
  （仅接受 IPv4/IPv6 字面量，拒绝 `0.0.0.0`、`::` 等通配地址与主机名）以及 PEM 证书
  （`tlsCertPath`）与无口令私钥（`tlsKeyPath`）绝对路径。监听器强制 HTTPS，校验证书
  有效期、密钥强度、SAN 覆盖每个绑定地址与 POSIX 私钥 0600 权限；只暴露现有六个
  `/android/device/*` 设备接口，不暴露 DSH 页面或 `/android/app/*` 所有者接口，并执行
  Host/Origin/Sec-Fetch-Site 栅栏、每来源限流、并发连接与超时限制。支持证书热重载、
  `EADDRNOTAVAIL` 退避重试与无效更新保留旧监听。配置页与“Android 设备”设置页显示监听
  状态、证书 SAN/有效期、证书 DER SHA-256 与可复制的 SPKI SHA-256 指纹，新增所有者接口
  `GET /android/app/listener` 与 `POST /android/app/listener/reload`。
- **Helper 服务器证书公钥指纹固定**：Helper 的 APP 配对区新增可选的“服务器证书公钥
  指纹（SHA-256，SPKI）”输入；留空时保持原有系统 CA 校验，填写后配对、状态轮询、
  会话挑战/票据和 WebSocket 全部要求叶证书 SPKI 匹配，并校验有效期与 serverAuth
  EKU、保持严格主机名校验，不提供忽略证书错误或信任所有证书的选项。配对确认对话框
  显示 TLS 证书指纹、证书公钥指纹、主题/SAN/有效期与 DSH 主机身份指纹，必须手动勾选
  确认才能提交；指纹随 pending/paired 记录加密保存，存储字段损坏时失败关闭。证书同
  密钥续期无需重新配对，更换密钥需解除配对后重新核对；运行期指纹不匹配给出终止性
  配置错误并提示解除配对。
- **Helper APK 操作提示与流常驻通知**：APP 连接模式下，截图（含通过 `android-control`
  skill 触发的截图）、UI 树、应用列表/启动/停止、shell、文件浏览/读写和屏幕控制等
  一次性操作会显示简短 Toast（如 `DSH：触发截图`）；视频流（`scrcpy.start` 到
  `scrcpy.stop`）与图片流在通知中心显示“DSH 视频流进行中”/“DSH 图片流进行中”常驻
  通知，直至流关闭或连接停止；点击、滑动、按键、文本输入等回控与自动唤醒保持静默。
  新增 `screen.mirror` 设备能力：Host 的 MJPEG 图片流建立/关闭时通知 helper 精确显示与
  清除常驻通知；旧版 Host 连续截图时 helper 也会推断为图片流，避免 Toast 刷屏。
- **插件设置面板自定义 adb / ffmpeg 路径**：在 DSH 插件页的 `dsh-android-control` →
  `android-control` 行配置新增 `adbPath` 与 `ffmpegPath` 两个输入（默认留空）。设置优先于
  环境变量；留空时回退到 `DSH_ANDROID_ADB` / `DSH_FFMPEG`，再回退到 `config.json` 与
  `PATH` 中的 `adb` / `ffmpeg`，保存后热生效。缓冲截图解码、镜像 ffmpeg 兜底编码、
  scrcpy 与字段助手均使用解析后的路径；调试开关持久化时不再把运行时路径写回
  `config.json`。

### Fixed

- **设备切换面板 APP 标签显示配对名称**：切换设备面板及加载/选择设备卡片中的 APP
  设备分组标题、条目和切换状态提示改用配对面板填写的显示名称（未设置时回退为
  `app:<deviceId>`），不再直接显示 `app:` 开头的内部设备 ID。

### Changed

- **视频流失败不再自动回退图片流**：视频流连接或解码最终失败后停留在视频流视图，
  画面提示「视频流失败」并在详细信息与顶部消息保留完整原因；用户可点「刷新」重试或
  手动切换到图片流。APP 设备未提供 scrcpy 视频能力时也不再自动切到图片流。

## [0.25.0] - 2026-12-27

### Added

- **APP 设备 scrcpy H.265 视频**：helper 通过 MediaCodec 检测 HEVC 编码器并在可用时上报
  `scrcpy.h265`，`scrcpy.start` 接受 `codec=h264|h265` 并传递给 scrcpy-server；
  `/android/info` 在 APP 模式返回真实的 `hevcHardwareEncoder`，面板沿用既有 HEVC 协商。
  真机验证 `/android/live.ws?codec=h265` 返回 `hvc1.1.6.L120.B0`、486×1080、hvcC 配置与
  HEVC 帧，H.265 + Opus 同时开流及 scrcpy 控制通道均正常。
- **APP 设备 scrcpy Opus 音频流**：Android 10+ 的 helper 上报 `scrcpy.audio`，
  `scrcpy.start` 可按请求启用 `audio_codec=opus audio_source=output`（48 kHz 双声道），
  `/android/info` 据此返回 `audioCaptureSupported:true`。Host 在 APP 模式通过 `DSB2`
  打开音频 socket 并复用现有 `AudioStreamParser`，面板的 `/android/live.ws?audio=opus`
  可收到 `audio-meta`、`audio-packet` 与 `audio-error`；音频失败不影响 H.264 视频。
- **APP 设备文件传输**：通过 DSH 配对的 APP 设备在 `files` scope 下支持文件浏览、上传、
  下载和覆盖发布。helper UserService 新增文件路径/状态/列表、分块读写、改名与清理原语，
  以 `O_NOFOLLOW` 拒绝跟随最终符号链接；Host 继续在配置根目录内校验路径并复用现有
  `android_list_files`、`android_push_file`、`android_pull_file` 工具与面板文件路由。
  上传按最多 160 KiB 分块写入同目录暂存文件后校验发布，下载按最多 4 MiB 二进制结果分块
  写回宿主机；APP 目录列表单次最多返回 500 项并带 `truncated`。已真机验证 500 KiB、6 MiB、
  空文件、覆盖与冲突处理。
- **APP 设备 scrcpy H.264 视频与控制流**：helper APK 打包 scrcpy-server 5.0.1，Shizuku
  UserService 以 shell 身份启动并通过本机回环 TCP 桥接 scrcpy 抽象 socket；Host 设备
  WebSocket 新增 `DSB2` 双向字节流帧及 `stream-open/close` 控制消息，`ScrcpyStream`
  在 APP 设备上复用现有 H.264 解析与控制通道。面板自动使用视频流并支持点击、拖拽、
  滚轮、鼠标模式等 scrcpy 回控；设备未上报 `scrcpy.h264` 或缺少 observe/input scope 时
  回退 MJPEG 图片流与基础 APP 输入操作。当前 APP scrcpy 仅 H.264、无音频，`android_stream`
  缓冲截图也可用于 APP 设备。
- **APP 设备图片流面板与设备尺寸查询**：通过 DSH 配对的 APP 设备新增 `device.size`
  操作，`/android/info` 返回 `transport:"app"` 与设备尺寸；面板在 APP 设备上自动切换到
  MJPEG 图片流显示实时画面。图片流下的点击、长按、滑动与普通按键改为经 APP 通道执行
  （`via:"app"`），带修饰键按键、拖拽/滚轮/鼠标模式、文件与剪贴板仍明确不支持。

### Changed

- **安全提示**：README 与 helper APK 的配对页、主机指纹确认弹窗新增安全警告，明确禁止
  连接不信任或来源不明的 DSH 服务，说明可能泄露屏幕、无障碍界面、输入文本、剪贴板、
  文件以及设备被 shell 远程控制的风险。
- **Helper APK 与插件双轨发布**：新增 `Release Helper APK` / `Release Plugin` 两个 GitHub Actions
  workflow 与 `tools/helper-release.mjs`。helper 使用独立 tag `helper-v<版本>` 构建、签名并发布
  到 GitHub Release；插件 tag `v<版本>` 从对应 helper Release 下载并校验 APK、manifest 与
  SHA-256 后注入 npm 包并发布。仓库不再追踪旧 helper APK，签名资产仅存在于 GitHub Release
  和 npm 发布包中；版本/发布手册见 `docs/release.md`。
- **Helper APK 包名迁移**：helper 的 applicationId 与 Java/AIDL 包名从
  `com.magiccrazyman.dsh.fieldhelper` 改为 `com.magiccrazyman.dsh.androidcontrol`
  （debug 变体为 `com.magiccrazyman.dsh.androidcontrol.dev`）；字段助手 token 广播和
  Host 端探测常量同步更新。旧内部试用包与本机配对数据不迁移，安装新包前需卸载旧包并重新
  授予 Shizuku、启用无障碍、完成配对。

### Fixed

- **Shizuku UserService 断线后无法重绑**：服务进程被杀或绑定超时后复位 `binding`
  状态，下一次 shell/文件/scrcpy 调用会重新绑定 UserService，不再需要重启 App；
  真机杀掉 UserService 进程后已验证 `android_shell` 自动恢复。
- **APP 会话在插件热重载后自动恢复**：将 HTTP 404/405/408/425/429 视为瞬时宿主响应，
  App 继续指数退避重试而不是停在配置错误状态；修正 `/android/info` 在 APP 模式下因
  查询显示尺寸导致的 500。
- **APP 活动设备判定**：视频帧缓冲与剪贴板路由在 APP 设备被选中时按 `app:<deviceId>`
  校验当前设备，不再误用残留的 adb serial；APP 设备上缓冲截图可正常返回
  `source:"buffer"`。

## [0.24.0] - 2026-12-27

### Added

- **视频流帧缓冲快速截图**：新增 `android_stream` 工具，可启动无头 scrcpy H.264
  流并缓存最近 GOP；活跃期间 `android_screenshot` 默认 `source:"auto"` 在宿主机按需用 ffmpeg
  解码最新帧（无 adb 截图调用），不可用时自动回退 adb，`source:"adb"` 仍可强制无损截图；
  新增 `streamTtlSeconds` 配置（默认 120 秒）。
- **粘贴板悬停快捷同步**：展开侧栏后，鼠标悬停「粘贴板」按钮会在其左侧垂直弹出两个圆形快捷按钮
  （手机同步到浏览器、浏览器同步到手机），弹出与鼠标移出收起均带滑出/淡出过渡动画，收回过程中
  重新移回按钮会取消收回；点击即可执行一次手动同步并在画面右上角提示结果；
  点击「粘贴板」按钮仍打开独立浮窗。浏览器剪贴板 API 不可用或权限被拒时自动打开「剪贴板同步」
  浮窗并显示只读文本/粘贴框兜底；快捷按钮与浮窗手动按钮共用同一套同步状态与串行逻辑，避免并发冲突。

### Changed

- **缓冲流与浏览器面板解耦**：`android_stream` 改用独立的 H.264 `ScrcpyStream` 会话，
  新增独立配置 `streamMaxSize` / `streamBitRate` / `streamMaxFps`（默认 1080 / 8 Mbps /
  15 fps），浏览器面板可继续使用 H.265、音频及自己的分辨率/帧率；每个 scrcpy 会话使用
  独立的 jar 软链并串行化 jar 缓存推送，避免两个流并发启动时相互干扰。
- **截图元数据查询合并**：`android_screenshot` 将会话元数据所需的前台窗口与 `FLAG_SECURE`
  检查合并为一次 `dumpsys window`，并与 `screencap` 并行执行，减少一次 adb 调用并隐藏
  窗口查询耗时。

## [0.23.0] - 2026-12-25

### Added

- **无边框主浏览面板与右侧半掩按钮栏**：画面就绪后移除卡片边框、内边距、标题栏与底部
  工具栏，手机画面以圆角填满面板；右侧圆形按钮默认仅左侧约 40% 被画面遮盖（外侧约 60%
  可见），悬停/键盘聚焦时带
  过渡滑出完整按钮。默认常驻关闭（顶部）、虚拟键盘、唤醒与展开（底部），右下角保留
  贴角的深色斜线缩放手柄。点「展开」后在关闭与收起按钮之间显示 14 个可滚动（不显示滚动条）
  的功能按钮，顺序为：关于（版本信息）、切换设备、详细信息、刷新、切换视频流/图片流、
  切换手机声音、录制视频、截图、文件传输、输入框、粘贴板、回控、虚拟键盘、唤醒；
  点功能按钮后侧栏保持展开，点收起、按 Esc（无弹层时）或收起主面板恢复默认半掩态，
  点击侧栏外部不自动收起。展开后的按钮列与画面右边缘留 6px 间距并向下对齐（贴近「收起」
  按钮），激活/高亮按钮使用不透明底色、悬停时保持高亮；关于弹层复用版本抓取并显示
  Host/Client 版本与不一致警告。

- **主面板顶部悬浮拖动条**：画面顶部中央新增透明悬停区，默认不显示控件；悬停该位置
  （或键盘聚焦拖动条）时半透明胶囊拖动条自上而下滑出（`--ac-rail-duration`，减少动态
  效果下关闭动画）。按住拖动可移动整个面板（同样受视口与侧栏外伸钳制，开始拖动时关闭
  已打开的弹层/输入模式菜单），方向键可每次 16px 微调；移出、失焦或拖拽结束后自动收回。

### Changed

- **侧栏半掩比例与关闭悬停**：半掩按钮从 50% 被遮盖调整为仅左侧 40% 被画面遮盖
  （按钮基准右移 3.2px，外侧约 60% 可见；hover 16px、展开 22px 的滑出量与 38px 右侧预留
  不变）；侧栏「关闭」按钮 hover 时图标与边框改为危险色红色，背景保持不透明。
- **主面板阴影**：无边框就绪态面板根按 `--ac-radius-lg` 圆角使用宿主浮窗阴影 token
  （`--ac-shadow` / `--dsw-elevation-prominent`）投射阴影，透明底上不新增边框或背景；阴影
  绘制在侧栏按钮与画面之下，加载/选设备卡片与各辅助浮窗的阴影保持不变。
- **主面板拖拽与几何**：无标题栏后改为按住任意侧栏按钮拖动移动面板（位移小于 4px
  仍按点击处理；触屏保留列表滚动，仅鼠标/笔触发拖动，画面拖拽继续用于回控）。面板
  位置、缩放上限、收起锚点与子浮窗默认位置都预留右侧 38px 的按钮外伸量（含展开态 6px
  间距），避免悬停或
  展开时按钮出界；尺寸持久化仍沿用 `dsh-android-control-panel-size` v1 面积语义，
  已有保存尺寸原样生效，新用户默认画面宽 288px。
- **右下角缩放手柄**：按钮 18×18 以 `right: -2px; bottom: -2px` 贴角，图标放大到 24px，
  固定深色 `#3b3b3b80`，悬停不展示背景也不切换颜色，移除原半透明底片；只有右下半个三角形
  区域响应指针（透明 `clip-path` 命中层，按钮本身不参与命中），其余圆角区域仍可正常回控；
  键盘焦点环、方向键微调、双击恢复默认与拖动缩放逻辑保持不变。
- **输入框**：点击侧栏「输入框」后在画面底部显示半透明输入条浮层（不改变面板尺寸，
  拦截自身范围内的指针与滚轮事件不触发回控，右侧避让缩放手柄）；虚拟键盘窗口打开时
  输入条仍只在键盘窗口。
- **设备列表与回控输入模式菜单**：设备列表改由侧栏「切换设备」按钮打开锚定按钮的
  固定定位弹层（避免出界，拖拽/缩放/窗口变化时关闭）；回控按钮移到侧栏后仍支持
  短按开关回控、长按/右键打开输入模式菜单。
- **加载与选设备阶段**保留原卡片标题栏与设备选择/版本 tooltip 逻辑；详细信息、文件
  传输、剪贴板同步、虚拟键盘等辅助浮窗保持原样式与行为，仅其入口移入侧栏。

## [0.22.0] - 2026-12-24

### Added

- **镜像画面内消息提示（类似 ElementPlus Message）与录制灵动岛**：面板通知改为镜像画面
  容器（`.dsh-android-viewport`）内右上角依次堆叠的简短消息，并随画面范围裁剪；默认 3 秒
  自动消失（最多同时显示 5 条）。不可恢复的失败类消息使用
  Error 配色（红色），可恢复的降级/回退（如 H.265 自动回退 H.264）使用 Warning 配色
  （橙色），一般通知使用 Info 配色（蓝色）；消息只显示简短可读的文案，完整描述同步到
  详细信息浮窗的「提示信息」行。自动重试产生的相同 Error/Warning 消息在 5 秒内去重，
  避免断线重连刷屏。点击、拖动、滑动、输入、按键等回控成功消息不弹出 Message，只更新
  详细信息「提示信息」行，避免连续操作刷屏；失败仍以 Error 弹出。录制视频时不再弹出
  录制消息，改为镜像画面容器内顶部居中的灵动岛胶囊
  展示录制图标与已录时长；录制完成或失败后再以消息提示结果。
- **详细信息浮窗新增「提示信息」行**：显示最近一条通知的完整描述（含原因、坐标/耗时
  等细节）；没有提示时显示「—」。
- **回控新增鼠标输入模式（实验性）**：回控按钮长按（或右键）弹出输入模式选择弹窗，
  仅保留「触摸（默认）」与「鼠标（实验性）」两种模式并保存到浏览器 localStorage；
  自动识别模式已从菜单隐藏，旧版本保存的自动识别或非法值回退为触摸。弹窗显示检测到的
  输入设备能力（触摸、鼠标或两者）与最近一次指针类型，长按不会误触回控开关。触摸模式
  保持原有手势与多指行为。鼠标模式通过 scrcpy 控制通道的 UHID 消息创建虚拟 HID 鼠标，
  在 Android 上显示**原生系统鼠标指针**并发送真实的左/右/中键与鼠标拖动；右键触发
  Android 上下文菜单并抑制宿主页面菜单，中键为三级键，滚轮沿用原生滚动注入，侧键映射
  保持不变。为把浏览器绝对坐标映射为 UHID 相对位移并避开 Android 的指针加速，宿主注册
  6 只 16 位相对位移悬停鼠标轮换发送（约 50 Hz、每只设备 >100 ms 间隔）和 1 只按键/
  拖动鼠标（50 ms 节流），屏幕旋转时重新夹紧校准；网络极端抖动破坏 40 ms 空闲间隔时
  可能偏移，重新启用可校准。鼠标模式需要视频流、面板 WebSocket 与手机 shell 可访问
  `/dev/uhid`，无 adb 回退；图片流下左键回退触摸。`/dev/uhid` 不可用时自动回退到
  SDK 鼠标注入（无系统光标、左键按触摸注入）并弹出 Warning 消息（详情见详细信息
  「提示信息」行）。断开/失焦/切模式/关回控时自动抬起鼠标按键，切换模式、切换画面/流或
  关闭面板时销毁 UHID 设备；实测 Android
  Chrome 页面内容不派发 hover 的 pointermove，但不影响系统光标显示、点击、右键与拖动。
- **浏览器 ↔ 手机剪贴板同步（纯文本）**：面板新增「剪贴板同步」浮窗，可在当前镜像手机与
  浏览器之间同步纯文本。复用 scrcpy 控制通道读取/写入手机剪贴板，不修改或依赖字段
  读取助手的无障碍能力，也不需要新增权限。支持默认关闭的「静默同步」开关：只在 DSH
  页面可见聚焦、浏览器持有有效用户手势且镜像控制会话可用时自动同步；手势过期、失焦或
  开关关闭立即停止，恢复后先建立基线、不补同步暂停期间的内容，只有之后的新变化才会
  同步。手机 → 浏览器在窗口内按需读取；浏览器 → 手机只响应本页面新发生的复制/剪切，
  不自动粘贴。另提供手机 → 浏览器、浏览器 → 手机的手动按钮及剪贴板权限被拒、非安全
  上下文下的复制/粘贴兜底。仅支持纯文本（图片、HTML、文件列表不支持），正文不保存、
  不写日志，切换设备或关闭浮窗会清除界面中的临时文本。

### Changed

- **画面缩放改为右下角拖拽，并按画面面积保持跨设备大小**：移除详细信息浮窗中的
  「画面缩放 − 100% +」控件，改为拖动主面板右下角紧贴边框的 Lucide
  `handle-bottom-right` 手柄缩放画面（保留键盘方向键微调与双击恢复默认宽度）。
  画面始终锁定当前设备的真实宽高比，不拉伸、不改变流/截图/录制的
  原始分辨率。尺寸改存画面有效面积（`dsh-android-control-panel-size`），切换不同
  分辨率或宽高比的设备时保持视觉面积，只让宽高随比例变化，视口不足时才临时缩小；
  旧版 50%–200% 缩放比例会在首次取得真实画面比例时自动迁移。
- **主面板底部不再显示提示区**：点击、拖动、输入、截图、滚动、连接与录制状态都不再占据
  主面板底部。回控成功（点击/拖动/滑动/输入同步/按键等）与进行中状态（如发送点击中、
  连接中）只更新详细信息「提示信息」行而不弹消息；失败与降级分别使用 Error/Warning
  消息，其他操作（切换设备、截图、唤醒、声音、充电不休眠、录制导出等）使用精简的 Info
  消息。录制中的计时改由镜像画面顶部灵动岛显示。
- **面板底部工具栏改为左侧常用按钮 + 右侧收纳抽屉**：左侧固定「回控」「唤醒」
  「虚拟键盘」三个按钮且不可压缩；其余工具（输入框、切换画面流、声音、刷新、截图、
  录制、文件传输、剪贴板同步、详细信息）收进右侧「更多」收纳按钮。点开后抽屉向左展开，
  工具按常用程度从右向左排列并贴近收纳按钮，溢出部分可横向滚动（支持鼠标滚轮、触控板
  与触摸，不显示滚动条）。

## [0.21.1] - 2026-12-23

### Fixed

- **适配 DSH 0.4.0-alpha.1**：`engines.dsh` 扩为 `^0.3.0-rc.4 || ^0.4.0-alpha.1`（根 `package.json`
  与 `plugin/package.json` 同步）。0.4.0-alpha.1 的破坏性变更不涉及插件使用的公开接口，
  因此未改插件代码，同时保留对 DSH 0.3.0-rc.4 及以上 0.3.x 的支持，旧版仍可安装和使用。

## [0.21.0] - 2026-12-23

### Added

- **支持从 npm 按包名安装并检测版本更新**：根 `package.json` 去掉 `private` 并补充仓库
  元信息与 `engines.dsh`（`^0.3.0-rc.4`），包发布到 npm 后可直接在 DSH **插件 → 添加插件**
  输入包名 `dsh-android-control`（或执行
  `plugin_manager action=install_bundle target=dsh-android-control`）安装。按包名从 npm
  注册表安装的第三方插件会由 DSH 插件页自动检查并提示新版本，支持一键更新并在安装失败时
  回滚；本地目录和 GitHub 地址安装仍可用，但不参与 npm 更新检查。发版流程同步发布到 npm
  仓库，README、plugin README、AGENTS.md 与开发文档已更新安装和发版说明。

## [0.20.0] - 2026-12-23

### Added

- **面板回控支持触屏多点触控**：视频流、回控开启且面板 WebSocket 可用时，触屏浏览器
  可用双指缩放/旋转及最多 10 个同时触点（含长按虚拟手指）。多指经 scrcpy 控制通道
  直接发送 `DOWN/MOVE/UP`（服务端自动转换 pointer index，不经过 adb），移动按帧合并，
  逐指抬起；长按拖动中加指、抬起额外手指后继续拖动、初始批次失败回退单指、取消/断线/
  切换画面时补发 UP 均已处理；仅在确定未注入（400/409/未发出）时回退单指，结果不确定
  的传输错误只清理并提示。图片流、Agent `android_*` 工具、adb `input`、普通鼠标/触控板
  捏合仍不支持多指；面板通道按连接清理自己下发的多指指针。

## [0.19.1] - 2026-12-23

### Fixed

- **Windows 桌面端把面板拖到窗口顶部后按钮点不到**：DSH 的 Windows 自绘标题栏把
  顶部（当前 40px）画成 `-webkit-app-region: drag` 的窗口拖拽区，Electron 的可拖
  区域会吞掉全部指针事件，覆盖在其中的插件浮窗（镜像面板标题栏按钮、独立浮窗与
  悬浮按钮）因此无法点击或拖动。现在插件根据 DSH preload 写入的
  `data-windows-titlebar` 标记和 `--dsh-windows-titlebar-height` 变量识别 Windows
  桌面端，把悬浮按钮、镜像面板以及键盘/详情/文件浮窗的拖动与初始摆放都限制在
  标题栏以下（沿用 8px 边距；原生全屏时不限制）；返回的保存位置和已打开的浮窗也
  会在加载、缩放或尺寸变化时被限制回来。顶部保持纯窗口 chrome，插件控件不再进入
  拖拽区；浮窗卡片的最大高度也扣除同一内缩，窗口较矮时仍能完整留在可用区域。

## [0.19.0] - 2026-12-23

### Added

- **客户端录制视频流**：面板底栏在「截取当前画面」后新增录制按钮，可在浏览器本地录制当前
  视频流，再点一次停止并自动下载为视频文件，全程不调用 Host 路由、adb 或手机，不新增
  WebSocket 字段。视频轨来自镜像解码 canvas（`captureStream(30)`，输出分辨率等于画布，
  不含点击标记、手势线、受保护内容提示或面板缩放）；声音开启且 Web Audio 就绪时通过临时
  `MediaStreamAudioDestinationNode` 接入 `audioGain` 一并录制，未开启声音时录成无声视频。
  输出格式按 `MediaRecorder.isTypeSupported()` 选择：优先 MP4（H.264/AAC），否则 WebM
  （VP9/VP8 + Opus），实际格式决定 `.mp4`/`.webm` 扩展名与本地时间文件名；分片按秒收集，
  停止、编码器错误或超时兜底时组装 Blob 自动下载，无数据时不产生空文件。录制绑定到当前
  画面源会话：录制期间禁用切换画面模式、声音和刷新；收起面板、切换设备/编码、流重连或
  退回图片流、画布分辨率变化、检测到 `FLAG_SECURE`、页面隐藏时自动停止并导出已录部分；
  刷新/离开页面前弹出确认，组件卸载时尽力收尾；新流不自动续录。按钮在图片流模式、无可用
  画面、受保护窗口、浏览器不支持或无可用录制格式时禁用并提示原因。文档同步更新使用方式与
  限制（二次编码、无 MP4 强制转换、无后台录制保证、Blob 内存上限）。

## [0.18.2] - 2026-12-22

### Fixed

- **Windows 下视频流无法启动**：宿主原先用 `new URL(...).pathname` 取 scrcpy-server JAR
  的本地路径，Windows 上会得到以 `/` 开头的 `/C:/...`，JAR 明明存在却被判为
  「scrcpy server jar not found」，视频流与编码器探测均失败。现在改用
  `fileURLToPath(...)`，Windows 与其他平台都能正确解析 JAR 路径。`tools/` 中
  `validate.mjs`、`smoke.mjs` 及探针脚本的同类文件路径写法也一并修正，写死 `/tmp/...`
  的状态目录改为各脚本旁的 `state-*` 目录。
- **Windows/macOS 桌面端面板 WebSocket 无法连接**：桌面端页面由 `dsh-app://app/` 提供，
  原先用 `window.location.host` 拼出的 `ws://app/...` 不可连接，导致视频流建连失败并回退
  图片流。现在优先用桌面注入的 `globalThis.__DSH_TRANSPORT__.streamBaseUrl` 推导 WebSocket
  地址（原生浏览器仍使用当前页面源），覆盖 `/android/panel.ws` 与 `/android/live.ws`。

## [0.18.1] - 2026-12-22

### Fixed

- **GitHub 仓库地址无法直接安装插件**：仓库原先只在 `plugin/` 子目录声明 DSH bundle，
  直接安装 `https://github.com/MagicCrazyMan/dsh-android-control` 时 pnpm 在仓库根目录
  生成不含 `dsh.bundle` 的占位包，DSH 报错「这个包没有声明组合包，不能作为插件管理」。
  现在仓库根目录新增指向 `plugin/` 的 bundle 清单（`package.json`），原 GitHub 地址可直接
  安装，本地安装 `<仓库>/plugin` 与 `#path:plugin` 地址继续有效；`tools/validate.mjs`
  新增根清单与 `plugin/package.json` 的名称、版本与 DSH 字段一致性校验。

## [0.18.0] - 2026-12-20

### Added

- **视频流同步声音**：面板底栏在切换视频流按钮后新增声音按钮，默认关闭、仅视频流模式可用。
  开启后宿主以 `audio=true audio_codec=opus audio_source=output audio_bit_rate=128000` 启动
  scrcpy-server，并按服务端接收顺序连接 video → audio → control 三条 socket；宿主解析音频
  socket 的 4 字节 codec id（无 dummy 字节/设备名）与 12 字节包头，把 19 字节 OpusHead config
  解析为 `audio-meta` 的 `description` 并缓存重放给迟到查看者，音频媒体包无需关键帧即可转发。
  `WS /android/live.ws?audio=opus` 启用新的分帧协议：二进制帧带 1 字节通道前缀（0 视频 /
  1 音频），新增 `audio-meta` 与 `audio-error` JSON 文本帧；不带 `audio` 参数时保持旧协议完全
  兼容。`GET /android/info` 新增 `audioCaptureSupported`（Android 11+）。
  浏览器端用 WebCodecs `AudioDecoder` 解码 Opus、Web Audio 调度播放：首个 PCM 块以包 PTS 建立
  统一时钟，音频按解码顺序和时长连续排程（目标 120 ms 抖动缓冲，落后或未来积压约 0.45 s 时
  重锚/丢弃旧包），视频帧通过 `requestAnimationFrame` 按同一时钟延迟到与声音对齐；音频解码/
  采集失败只显示提示、不影响视频，图片流模式禁用按钮，收起面板、切换设备或离开视频流会释放
  音频资源。新增 `tools/audio-test.mjs`（音频解析/WS 分帧/假 scrcpy 服务器集成测试）与
  `tools/audio-probe.mjs`（真机音频协议探针）。要求手机 Android 11+、浏览器支持
  `AudioDecoder`/`AudioContext`；不提供麦克风采集或录音，应用可 opt-out 或受保护音频不会被捕获。

### Fixed

- **开启声音后视频严重卡顿/冻结**：音画同步的待绘制视频帧队列上限原为 4 帧（60 fps 下仅约
  67 ms），小于 120 ms 的音频目标延迟，导致帧在到点前被持续丢弃；队列上限提高到 32 帧，
  可完整覆盖抖动缓冲，仅在真正积压时丢弃最旧帧。

## [0.17.0] - 2026-12-18

### Added

- **H.265 前后端混合识别与编码选择保存**：视频流编码现在同时确认手机有硬件 HEVC
  编码器（Host 调用内置 scrcpy-server `list_encoders=true` 解析 `(hw)` 编码器，
  `GET /android/info` 新增 `hevcHardwareEncoder`，纯软件编码器和探测失败均不算支持）
  且浏览器 WebCodecs 能解码 HEVC（探测 `hev1`/`hvc1` codec 字符串），两者都支持才
  认为 H.265 可用。没有已保存的编码选择时，支持 H.265 则默认使用 H.265，否则 H.264；
  存在已保存选择时优先使用已保存的编码，但已保存 H.265 仍会重新校验支持情况。
- **详细信息编码下拉框与回退提示**：详细信息浮窗的视频编码从切换按钮改为下拉选择，
  选择结果保存到 localStorage；当前环境不支持 H.265 时仍保留 H.265 选项但禁用。
  已保存 H.265 但检测到不支持（或运行时解码重试后仍失败）时自动回退 H.264，并在
  面板 caption 提示「不支持 H.265，已自动退回 H.264」及原因；运行时回退会同步保存
  H.264，能力检测导致的自动回退不覆盖已保存的 H.265 偏好。

## [0.16.0] - 2026-12-17

### Added

- **面板鼠标滚轮回控**：回控开启且使用视频流时，在画面上滚动鼠标滚轮或触控板会按
  指针位置向手机发送 Android 原生滚轮事件（`MotionEvent.ACTION_SCROLL`、鼠标来源），
  不是模拟触摸滑动；方向与常规鼠标滚轮一致，上滚向上、下滚向下。支持纵向、横向与
  Shift+纵向转横向；一个标准滚轮档位约 1 个 Android 滚轮单位，触控板小数值有效。
  高频事件约 16 ms 合并，同一时刻只有一个在途请求，每轴积压上限 16 单位；慢链路下
  最后一批可能稍晚到达，但不会无限排队；`Ctrl/Cmd+滚轮` 保留浏览器缩放。仅视频流
  控制通道可用，无 adb 回退；回控关闭、图片流或画面未就绪时不拦截主机页面滚动。
  目标应用若不处理通用滚轮事件则不会响应，滚动步进与动画由应用决定；不把单个档位
  合成多帧平滑滚动。
- **面板鼠标侧键回控**：回控开启且设备就绪后，在手机画面上按鼠标的后退/前进侧键，
  分别向手机发送 Android 的 `KEYCODE_BACK` 与 `KEYCODE_FORWARD`，并取消浏览器默认的
  宿主页面前进/后退。只在侧键按下起点位于画面内时接管，回控关闭或指针在画面外不拦截；
  视频流、图片流和无控制通道时的 adb 按键回退都可用，一次按压只发送一个键。浏览器需
  将侧键作为 button 3/4 交给页面，驱动改写成键盘事件或浏览器自己消费时无法识别；
 返回键基本通用，前进键是否生效取决于手机当前 App 对 `KEYCODE_FORWARD` 的支持。

### Changed

- **打开面板默认开启回控**：悬浮按钮打开实时画面面板后，点击/拖动/滚轮/侧键回控
  默认处于开启状态，无需再点一次工具栏「回控」按钮；手动关闭后本次打开期间保持
  关闭，收起面板再重新打开时恢复默认开启。

## [0.15.0] - 2026-12-17

### Added

- **面板当前画面截图**：镜像面板底栏新增「截取当前画面」相机按钮，可在浏览器本地把
  视频流解码画布或图片流当前 JPEG 帧编码为 PNG 并下载（文件名带本地时间戳），不经过
  Host、adb 或手机；输出保持流帧原始尺寸，不包含点击标记、手势线、提示遮罩或面板缩放，
  图片流分辨率等于 MJPEG 编码尺寸。仅在当前流会话已收到帧时可用，切换视图/刷新/设备、
  重连或已知 `FLAG_SECURE` 时禁用；解码或 PNG 编码失败只在状态栏提示，不下载空文件。
- **文件传输**：新增 `android_push_file`、`android_pull_file`、`android_list_files` 三个工具
  （共 14 个工具），可在 Session 工作区与手机允许目录（默认 `/sdcard` 与
  `/data/local/tmp`）之间双向传输普通文件并浏览目录；覆盖默认关闭，本机路径限制在
  Session 工作区内，越界/符号链接/目录/非普通文件会被拒绝。
- **面板「文件传输」浮窗**：底栏新增文件夹图标按钮，打开可拖动并记忆位置的文件浮窗，
  支持 `/sdcard` 与 `/data/local/tmp` 根目录切换、面包屑/上一级/刷新/显示隐藏文件、
  多选与拖放上传、同名冲突逐项覆盖/跳过、取消/重试；下载支持 File System Access API
  流式写盘与进度/取消，不支持时退回内存 Blob（超过 256 MiB 提示更换浏览器）。
- **文件传输接口与引擎**：新增 `POST /android/files/list`、`/android/files/upload`
  （原始请求体流式上传）、`/android/files/download`（流式响应）；`FileTransferManager`
  固定启动时设备序列号、按设备 FIFO 排队（不占 `controller.exclusive()`，不阻塞镜像与
  回控）、取消/超时清理 adb 子进程，通过隐藏 `.dsh-part-*` 临时文件校验大小后原子改名，
  不留下半截目标文件。新增配置 `fileRoots`、`transferMaxBytes`（默认 2 GiB）、
  `transferTimeoutMs`（默认 30 分钟）。

### Fixed

- **文件目录读取速度**：目录列表改为单次 toybox `find -printf` 批量读取元数据（NUL 分隔，
  保留特殊文件名），旧版 toybox 自动回退原脚本；根目录真实路径按设备缓存 60 秒。真机
  `/sdcard` 154 项列表由约 13 秒降至约 0.12 秒（预热）/0.22 秒（首次），`Android/data`
  450 项由约 24 秒降至 0.12 秒；公网访问时的网络 RTT 不再是主要瓶颈。
- **文件浮窗拖拽与 DSH 会话拖放冲突**：浮窗打开期间在捕获阶段接管外部文件拖拽，
  拖入浮窗上传时不再触发 DSH 全页拖放遮罩，也不会同时把文件附加到当前会话；拖到
  页面其他位置被忽略，关闭浮窗后恢复 DSH 原有拖拽行为。

### Changed

- 面板底部工具栏在“刷新视频流”与“详细信息”之间新增“文件传输”图标按钮；收起主面板、
  关闭浮窗或成功切换设备会取消面板传输并清理，Agent 工具传输固定原设备不受切换影响。
- `android-control` skill 与工具描述补充文件传输使用限制：仅普通文件、目标父目录需存在、
  不删除/重命名/新建目录、不自动安装 APK，覆盖前需征得用户同意。
- `tools/validate.mjs` 与文档同步为 14 个工具；新增 `tools/files-test.mjs` 与假 adb
  脚本覆盖目录校验、推拉冲突、大小/超时/取消清理、队列/序列号固定、HTTP 路由与工具
  工作区限制。

## [0.14.0] - 2026-12-16

### Added

- **「充电不休眠」开关**：面板「详细信息」新增开发者选项「充电时屏幕不休眠」手动开关
  （`GET/POST /android/stay-awake`；`GET /android/info` 新增实时 `stayAwake`），
  打开面板、切换设备或展开详细信息时从手机同步状态；写操作被 ROM 拦截时回退
  `svc power stayon` 并回读确认。

### Changed

- **面板布局与浮窗**：详细信息改为独立可拖动浮窗（默认贴在主面板旁、记住位置，
  收起主面板时一并关闭），主面板不再在画面下方内嵌详情区块、高度不再随详情展开而
  变长；底栏改为 Icon 按钮，从左到右依次为 回控、输入框、虚拟键盘、切换视频流、
  刷新视频流、详细信息、唤醒，标题栏只保留品牌图标、切换设备、版本信息与收起；
  切换设备不再内嵌设备列表撑高面板，改为锚定在标题栏右下方的 popup 弹窗（点击
  弹窗外、按 Esc、选中设备或收起面板时关闭，窄面板下宽度自适应）。
- **面板图标与样式统一**：面板、虚拟键盘窗口与详细信息浮窗共用一套 24×24 线性
  SVG 图标（2px 描边 Lucide 路径），移除重复内联 SVG 和 `⌨`/`✕`/`×` 等 Unicode
  字形图标；新增 `pointer`（回控）、按目标模式显示的 `video` / `image`（切换视图）
  与 `details`（详细信息）图标，输入按钮使用文本图标 `type`、最近任务改用卡片
  堆叠图标、关闭按钮统一为线性叉，浮窗层级常量收口为 66–68。`client.js` 新增共享
  `PANEL_CSS` 与语义 token，优先使用 DSH 宿主 `--dsw-*` 变量（附深色兜底），面板、
  虚拟键盘、详细信息浮窗与悬浮按钮跟随宿主日/夜主题和字体；抽出共享
  `Button` / `IconButton` / `Card` 原语，统一圆角、字号、边框与灰阶，补全 hover /
  focus-visible / disabled 状态与 `prefers-reduced-motion` 降级，加载 spinner
  改为 CSS 动画，键帽不再使用 `!important` 覆盖。
- **跨端品牌统一**：Android 字段读取助手的启动器/页头图标改用与 Web 面板相同的
  `icon.webp` 品牌插画（移除独立的蓝色键盘矢量），强调色对齐 DSH
  `#4176E6`（日）/ `#7AAAFF`（夜），页面、卡片、文字、边框与状态色对齐 DSH
  日/夜 token；Web 强调色回退值同步为 `#4176E6`。新增 `docs/style-guide.md`
  规范文档，`tools/validate.mjs` 增加 `ICON_DATA_URL` 与 helper 图标同
  `plugin/icon.webp` 字节一致的校验。
- **充电不休眠默认行为**：镜像启动不再向 scrcpy 传 `stay_awake=true`，打开面板不再
  自动改动手机的「充电时屏幕不休眠」设置，改为在「详细信息」中手动开关。

## [0.13.1] - 2026-12-16

### Changed

- 面板标题栏移除「手机画面」文字标题，仅保留插件图标与图标按钮，给窄面板留出空间。

## [0.13.0] - 2026-12-16

### Added

- **可选字段读取助手**：新增随插件分发的 `plugin/assets/dsh-field-helper.apk`
  （源码在 `helper/`）。普通 `AccessibilityService` 只读当前焦点输入框、
  不占用 UiAutomation，可与 GKD 等自动化工具共存；Host 通过 `adb forward`
  加随机 token 配对访问。读取优先级为 helper → `uiautomator dump` → 兼容输入，
  未安装、未启用或读取失败时 3 秒内自动回退到 `uiautomator`。
- **独立虚拟键盘窗口**：标题栏键盘图标打开可拖动、记忆位置的虚拟键盘浮窗；
  提供 104 键（含数字小键盘）与 84 键 ANSI 两套布局并记忆选择（默认 104），
  Shift/Ctrl/Alt/Win 为粘性修饰键、CapsLock 本地切换，工具栏提供返回/主页/最近任务。
  输入条与镜像面板互斥迁移并共享同一份输入状态，点击手机输入框只自动弹出输入条；
  打开窗口时自动保存并切换到 ADBKeyboard，关闭（或收起主面板）时恢复原输入法。
- **物理键盘捕获模式**：虚拟键盘工具栏「捕获」把电脑键盘 `KeyboardEvent.code`
  映射为 Android keycode/metaState 发送，支持字母/数字/符号、组合键、Tab、Esc、
  方向键、Home/End/PgUp/PgDn、F1–F12、Insert/Delete 与小键盘；物理键按下高亮
  对应键帽、松开恢复，开启时隐藏并关闭输入条，点击外部/失焦/切换页面自动退出。
  检测 `navigator.keyboard.lock`：可用时进入「完整捕获」（不请求全屏），不可用或
  失败时保留基础捕获并提示原因。
- **面板共享 WebSocket 通道**：新增 `WS /android/panel.ws`（`/android/keys.ws`
  保留兼容别名），把回控手势、按键、文本输入、IME/字段/secure 查询迁移到同一通道；
  `input`/`text` 两条保序 lane 串行、查询类操作并发，支持请求 id 关联响应、心跳、
  指数退避重连与 HTTP 回退。拖拽 `move` 以 28 ms 节流合并并保留最新坐标；
  通道断开、异常半关闭或 hold 在途断开时自动补发 `release`，避免手机手指卡住。
- **版本显示**：标题栏新增 ⓘ 图标，tooltip 同时显示 Client 内置版本与 Host 版本；
  新增 `GET /android/version` 只读接口（不依赖手机连接，读取
  `plugin/package.json`），两者不一致时提示 Ctrl+F5 强制刷新。
  `tools/validate.mjs` 增加 `CLIENT_VERSION` 与 `plugin/package.json` 版本一致性校验。

### Changed

- 面板输入同步改为「完整目标文本 + 单调 revision」：客户端串行只发送最新状态，
  Host 按上次成功应用的文本计算尾部差异，并在一次控制事务/独占段内完成退格、
  文本与回车，快速输入/删除不再乱序；失败返回 `needResync` 触发全量重读，
  不再用旧基线回滚。新增 `plugin/lib/input.js` 管理输入会话与设备级串行。
- 虚拟键盘可打印字符、退格、回车在输入条就绪时复用 `/android/input` 的 revision
  同步；新增 `POST /android/key`（scrcpy `keyWithMeta`，无控制流回退 adb
  `input keyevent`/`keycombination`）与 `POST /android/ime`。输入条改为非受控 input，
  IME 组合期间不写回 React 状态，组合结束再提交，避免拼音/中文被覆盖或提前提交。
- 面板操作抽取到共享的 `plugin/lib/ops.js` 与 `plugin/lib/channel.js`，HTTP 路由与
  WebSocket 分发共用同一套校验、锁、scrcpy/adb 回退与响应形状；旧版无 `op`
  按键帧继续兼容。新增 `tools/channel-test.mjs`、`tools/ops-test.mjs`、
  `tools/panel-ws-test.mjs` 离线测试。
- 虚拟键盘按钮改为按下高亮/松开恢复，移除焦点描边与深色 color-scheme 下的原生边框；
  工具栏导航键使用 Lucide 风格内联 SVG 图标。

### Fixed

- Android 字段读取助手在主按钮/次按钮按下时固定使用日间色（`#2F58CC`、`#DDE4F0`），
  深色模式下高亮错乱；现改为 `button_primary_pressed` / `button_secondary_pressed`
  日夜资源。
- 快速输入/删除时字符插到前面或删除错位，以及并发请求交错写坏手机输入框：
  输入会话按 revision 校验并串行应用，过期 revision 幂等忽略，session/字段变化
  返回 `needResync`。
- 输入法组合期间输入条值被 React 覆盖，导致拼音字母作为字面文本提交（如
  `nihao你好`）；现在组合结束后再同步最终文本。
- 长按拖拽或按住期间面板连接异常断开时，手机端可能残留按下状态：服务端在
  socket close/error/end 与 hold 在途断开时补发 UP/release。

## [0.12.6] - 2026-11-28

### Fixed

- `state.json` 的 `endpoints` 会出现 `"192.168.5.9:5555": "192.168.5.9:5555"` 这类伪身份键：
  身份探测（`getprop ro.serialno`）失败时不再退回 adb 序列号当身份，探测不到就暂不记录；
  加载 state 时会清掉旧的伪键，下一次保存后彻底消失。
- `wirelessFallback: "tcpip"` 也要求先探测到真实身份再执行，避免兜底成功后写入伪键。

## [0.12.5] - 2026-11-28

### Fixed

- 多台手机同时连接时只记住最后一个无线端点：`state.json` 新增 `endpoints`
  （键为 `ro.serialno`），adb server 或电脑重启后 `maintain()` 会把每台手机各自的
  无线传输恢复回来；旧的单值 `endpoint` 继续同步写入以兼容旧状态文件。
- 一台手机在 Wi-Fi 上会让另一台 USB 手机的 `wirelessFallback: "tcpip"` 失效：判断改为
  只看**这台手机自己**有没有无线传输。
- `android_connect action=reconnect` 把已连接的 USB 传输当成“无线重连成功”：现在要求
  端点真的以 Wi-Fi transport 出现，并用 `getprop ro.serialno` 复核身份，连错会断开。
- mDNS 端点盲连：现在只 dial 名字或 TXT 里匹配已知手机身份的端点（avahi 的 `serial=`
  也会解析），避免给陌生手机弹授权框。

### Changed

- `android_connect action=list` 输出记忆的 `endpoints` 与 `discovered[].serial`；
  `android_status` 增加 `rememberedEndpoints`。
- 首次加载新版（或旧 `state.json`）时，会把当前已连接的无线传输按身份“收养”进
  `endpoints`，无需手动重连一次。

## [0.12.4] - 2026-11-23

### Fixed

- 面板识别不到设备（`android_*` 工具却正常）：插件仍在调用 DSH 0.2.2 已移除的
  `connection.requestRejection`，调用抛错后被 fail-closed 成空 403，导致
  `/android/devices`、`/android/info`、`/android/live.mjpg`、`/android/live.ws`
  等面板路由全部失效。鉴权改由 webServer 的 `required` 路由策略 +
  `webserver/authorize` 统一完成，handler 不再重复跑 Host/Origin fence。
  与反向代理 / 域名入口无关。

## [0.12.3] - 2026-10-23

### Changed

- 面板刷新按钮移到标题栏（↻ 图标），底部按钮栏只保留 回控 / 切换视图 / 详细信息。

## [0.12.2] - 2026-10-23

### Added

- 面板标题栏新增 ☀ 唤醒按钮（`POST /android/wake`）：息屏后一键点亮并划开非安全
  锁屏；**不会重连视频流**，现有会话在屏幕点亮后自动恢复画面，只有流已进入失败
  状态时才重连一次。

## [0.12.1] - 2026-10-23

### Fixed

- 部分电脑的 H.265 解码器会把 `VideoFrame` 尺寸报成 1280×720，导致面板画布变成
  横屏尺寸、画面被压扁。画布尺寸现在以服务端视频流 meta 为准，并在配置解码器时
  提供 `codedWidth`/`codedHeight` 提示；解码器尺寸仍不一致时按解码尺寸 1:1 绘制，
  避免拉伸扭曲，同时提示建议改用 H.264。

## [0.12.0] - 2026-10-23

### Added

- 面板输入条会读取手机当前聚焦输入框的内容并填入（`GET /android/field`），
  作为同步输入的基线；密码框与占位提示不会载入，且只在面板输入框为空时载入。
- 可编辑控件识别扩展为 `EditText` / `AutoCompleteTextView` / `SearchAutoComplete`，
  `android_ui` 也能正确标记搜索框等控件。

## [0.11.2] - 2026-10-23

### Fixed

- 恢复面板输入条：设备切换重构（0.10.0）时误删了输入条渲染块，导致识别到输入框
  后控件不出现。
- 面板同步输入支持中文/emoji：scrcpy 的 `TEXT` 只能发送 ASCII，非 ASCII 文本现在
  自动改走 ADBKeyboard 广播；同步失败时回滚已发送基线，避免后续增量错位。

## [0.11.1] - 2026-10-23

### Added

- 受保护内容提示：详情端口解析焦点窗口的 `FLAG_SECURE` 标志（`GET /android/secure`），
  面板在受保护页面覆盖「受保护内容」说明，点击/滑动/按键仍然有效。
- `android_screenshot` 返回新增 `secure` / `secureWarning`，避免把系统屏蔽的黑屏
  误判为设备异常或画面故障。

## [0.11.0] - 2026-10-23

### Added

- 面板**长按**：按住画面约 0.55 s 触发 `POST /android/tap`（`holdMs`），经 scrcpy
  控制通道注入按住手势；无控制流时回退 `input swipe` 同点按压。
- 面板**长按拖拽**：长按后继续移动即进入实时拖拽（`/android/hold` → `/android/move`
  → `/android/release`），可直接拖动桌面图标、列表项等；图片流模式回退
  `input draganddrop`。

### Fixed

- 控制通道在会话结束/通道销毁时若仍处于按住状态，会自动补发 UP，避免手机上留下
  卡住的手指。

## [0.10.0] - 2026-10-23

### Added

- 设备列表：`GET /android/devices` 与 `POST /android/select`。同一台手机的 USB 与
  Wi-Fi 按 `ro.serialno` 归到一组，可随时切换；选择写入 `state.json`，面板回控与
  `android_*` 工具共用同一个活动设备。
- 顶部设备按钮（纯色手机 SVG）：按设备分组展开，直接选择该设备的 USB / Wi-Fi。
- 打开面板的完整流程：加载圈 → 拉取设备列表 → 依据 localStorage 记忆决定进入
  选择列表或直接出画面；未选择设备时不启动视频/图片流。

### Changed

- 面板统一为 `loading / select / ready` 状态机；详细信息只展示当前设备，设备切换
  全部收敛到顶部按钮。

### Fixed

- 选设备界面不再残留「已连接，等待视频头…」等连接状态。
- AGENTS.md 增加提交前检查当前分支的提醒。

## [0.9.1] - 2026-10-23

### Added

- 面板「详细信息」新增「画面缩放 − 100% +」：10% 步进、50%–200%，点击百分比
  恢复 100%。缩放作用于手机画面（面板宽度按比例变化，画面保持原始宽高比），
  比例保存在 `localStorage: dsh-android-control-zoom`。

## [0.9.0] - 2026-10-23

### Added

- 面板回控改走 scrcpy 控制通道（`lib/control.js`）：点击/拖拽通过第二条控制
  socket 注入，拖拽发送真实移动事件，手感和延迟显著优于 `adb shell input`；
  无视频流时自动回退 adb。
- 面板状态显示注入耗时：`已点击 · 3 ms`、`已滑动 · 250 ms · 注入 3 ms`。
- 面板文本输入：点击输入框自动弹出输入条，标题栏 ⌨ 按钮可手动打开；键入内容
  按公共前缀增量同步（退格 + 追加），中文输入法组合结束后提交；「确认」发送
  并回车。检测基于 `dumpsys input_method`，可识别是否聚焦输入框及
  `imeOptions` 的搜索/发送/完成动作。
- 新增 `GET /android/ime`、`POST /android/text` 接口。

### Fixed

- 修复输入相关 `useCallback` 声明顺序导致的 TDZ 崩溃（面板不渲染）。

## [0.8.1] - 2026-10-23

### Added

- 调试开关（`debug` 配置，默认关闭）：关闭时 `POST /android/diag` 直接 204、
  scrcpy 流的 `#diag` 短路、客户端不再上报阶段日志，`stream.log` 完全静默；
  面板「详细信息」新增「调试日志 开/关」一行，`POST /android/debug` 持久化到
  `~/.dsh/android-control/config.json`。
- `/android/info` 返回当前调试状态，客户端据此决定是否上报。

## [0.8.0] - 2026-10-23

### Added

- 面板与悬浮按钮可拖动（按钮整体拖动，面板拖动标题栏；位移 < 4px 视为点击）。
- 位置联动：悬浮按钮位置作为锚点持久化；面板打开时贴着按钮朝屏幕中心展开，
  空间不足自动翻到上方；收起时由面板位置反推按钮位置，二者保持视觉关联。
- 面板尺寸变化（首帧到达、切换视频流/图片流、展开详细信息）通过
  ResizeObserver 重新摆放，避免大面板被视口裁掉。

### Fixed

- 面板拖动的 Pointer Capture 与事件监听不在同一元素，导致拖拽脱手且
  pointerup 收不到、拖拽状态卡死。

## [0.7.0] - 2026-10-23

### Added

- 面板「详细信息」：手机型号 / 手机名称 / 分辨率 / 浏览模式 / 帧率（视频流下附
  实时码率）/ 编码；编码一行可点击切换 H.264 ↔ H.265。
- 宿主 `GET /android/info`：返回机型、品牌、Android 版本、设备名、显示分辨率
  （60 秒缓存）。
- 底部操作栏：回控 / 切换图片流·视频流 / 刷新 / 详细信息；顶部右侧改为 ✕ 关闭图标。

### Changed

- 面板改用显式 ViewMode（`视频流` / `图片流`），替代原来混在 `mode` 里的
  `h264` / `mjpeg`；「省流 / 高清」更名为「图片流 / 视频流」。
- 图片流模式不再显示编码切换（编码切换移入详细信息面板）。

### Fixed

- 从视频流切回图片流时 effect 依赖缺少 `view`，导致画面不会重新连接。

## [0.6.1] - 2026-10-22

### Changed

- 面板编码按钮直接显示当前编码（`H.264` / `H.265`），点击切换，不再用高亮表示。

## [0.6.0] - 2026-10-22

### Fixed

- 黑屏根因修复：视频改走 WebSocket（meta 文本帧 + 每包一个二进制帧）。
  浏览器在 fetch 响应体约 160 KB 处停止读取，导致大关键帧的尾部永远到不了，
  表现为「等待关键帧」后黑屏。

### Added

- 宿主 WS 路由 `/android/live.ws`（同一会话鉴权围栏）。
- 视频包通过 WS 传输后，客户端不再需要跨 chunk 累积大包。

## [0.5.7] - 2026-10-22

### Changed

- H.265 与 H.264 统一走「描述符」配置：宿主从 VPS/SPS/PPS 构造 hvcC（H.265）
  / avcC（H.264）放进 JSON 元数据，客户端用 `description` + 长度前缀（AVCC）
  解码；解码失败自动退回 Annex-B 模式。
- 流启动 1.5 秒仍没有任何视频包时，自动做一次极小滑动（72 px）强制画面变化，
  避免某些编码器在静止画面上不产出首帧。仅在此条件下触发一次。

## [0.5.6] - 2026-10-22

### Fixed

- 选中 H.265 后重连（刷新/断线重试）会退回 H.264：编码偏好现在写入
  `localStorage`（`dsh-android-control-codec`），刷新或重连后继续用 H.265。
- H.265 解码失败先自动重试一次，仍失败才切回 H.264（此时才更新偏好）；
  浏览器不支持 HEVC 时自动落到 H.264。

## [0.5.5] - 2026-10-22

### Fixed

- H.264 黑屏（H.265 正常）：改为在 JSON 元数据里下发 avcC
  `description`，客户端用 AVCC（长度前缀）喂硬件 AVC 解码器，不再依赖
  in-band SPS/PPS；若该模式仍失败，自动退回 Annex-B 模式再试。
  H.265 仍走 Annex-B（WebCodecs 未提供参数字典时按 Annex-B 处理）。

## [0.5.4] - 2026-10-22

### Fixed

- 面板停在「等待关键帧…」、要操作手机才出画面：关键帧门控把 SPS/PPS 丢弃了，
  首帧关键帧先于参数集到达客户端，解码器拿到无参数集的关键帧后解不出画面，
  只能等下一个 IDR（该机约 19 秒）。
  现在查看者在收到 meta + 参数集之前不会收到任何媒体包；GOP 回放也改为在
  参数集之后进行。客户端再加一层保护：参数集到达前丢弃媒体包。
- 线上顺序验证：`meta → config → key → delta…`（首次打开与重开一致）。

## [0.5.3] - 2026-10-22

### Fixed

- 每次打开面板都要重新 push 734 KB 的 scrcpy-server：改为设备上保留一份
  `dsh-android-control-scrcpy-cache.jar`，每次启动只做 `ln -sf` 指向它
  （服务端只删符号链接，不删目标），首次之后启动不再有传输。
- 排队中的 stop 可能在重开面板后才执行，把新流停掉：现在执行前检查
  `viewers.size`，有查看者就跳过。
- 视频流意外断开且仍有查看者时自动重启，而不是让面板停在死流上。
- 客户端状态分段：连接中 / 等待视频头 / 等待关键帧；6 秒收不到可解码帧会
  自动重试（最多 2 次），仍失败才回退 MJPEG。

## [0.5.2] - 2026-10-22

### Fixed

- 打开面板后一直黑屏、直到手动操作手机才出画面：手机编码器在静态画面下
  GOP 很长（实测约 19 秒才出一个关键帧），新加入的查看者被关键帧门控挡住。
  现在每条流缓存当前 GOP（关键帧 + 之后的 delta，上限 6 MB），新查看者
  订阅时立即回放，0 秒拿到可解码的关键帧。
- 回放按完整事件对象保存，`config`/`key` 标记不会丢失（之前只存
  header+payload，回放的包会被当成 delta 丢弃）。

## [0.5.1] - 2026-10-22

### Fixed

- 收起面板后重新打开、或切换 H.264/H.265 时长期黑屏：
  旧的 `#cleanup` 会并发重置新流的解析状态（`stage`/`buffer`/`meta`），并用
  无差别 `pkill -f scrcpy.Server` 杀掉新启动的服务端，导致字节流被错误解析、
  画面黑屏但 HTTP 仍在传输。现在 start/stop 通过串行队列执行，每个流持有独立
  `session`（socket / forward / server / 解析状态），清理只作用于自己的 session，
  `pkill` 也按 `scid` 精确匹配。
- 服务端 I-frame 间隔从默认 10s 改为 1s（`video_codec_options=i-frame-interval=1`），
  晚加入或重连的查看者最多等 1 秒即可拿到关键帧。

## [0.5.0] - 2026-10-22

### Added

- H.265/HEVC 编码支持：面板新增「H.265」开关，客户端先
  `VideoDecoder.isConfigSupported` 探测，支持时请求 `GET /android/live.h264?codec=h265`；
  服务端以 `video_codec=h265` 启动 scrcpy。
- HEVC 解码走 WebCodecs 的 Annex-B 路径（不传 `description`），codec 字符串由
  SPS 的 profile_tier_level 生成（如 `hev1.1.6.L120.B0`）。
- 回退链：H.265 解码失败 → 自动切回 H.264；H.264 也失败 → 切回 MJPEG。

### Fixed

- SPS 解析前先去除防竞争字节（`00 00 03` → `00 00`），否则 profile/level
  会整体错位。

## [0.4.0] - 2026-10-22

### Added

- 低延迟高清画面：内置 scrcpy-server v5.0.1（Apache-2.0），Host 侧管理
  push / `adb forward` / 协议解析，浏览器用 WebCodecs 解码 H.264 到 canvas，
  最高 60 fps。
- `GET /android/live.h264` 路由：一行 JSON 元数据（codec/宽高）后跟 scrcpy
  原始视频包，多个查看者共享同一条连接。
- 面板「省流 / 高清」切换；WebCodecs 不可用或解码失败时自动回退 MJPEG。
- 配置项 `scrcpyMaxSize`、`scrcpyBitRate`、`scrcpyMaxFps`。

### Fixed

- scrcpy 的 `scid` 参数按十六进制解析：之前用十进制拼接抽象 socket 名，
  `adb forward` 连到不存在的端点导致握手超时；现在按 hex 生成并等待
  `@scrcpy_<id>` 真正出现后再连接。
- scrcpy-server 启动后会删掉自己的 jar（CleanUp 子进程），因此每次启动都重新 push。

## [0.3.0] - 2026-10-22

### Added

- 面板拖拽/滑动：按住拖动即发送 `swipe`（位移 < 8 px 视为点击，时长 80–1500 ms），
  拖动过程中显示手势轨迹；新增 `POST /android/swipe` 路由。

### Changed

- 许可证改为 GPL-3.0-or-later，新增 `LICENSE` 与仓库 topics。

## [0.2.0] - 2026-10-22

首个纳入版本控制的版本：阶段一（adb 远程控制）+ 阶段二（Web 实时画面）。

### Added

- 11 个模型工具：`android_status`、`android_connect`、`android_screenshot`、
  `android_ui`、`android_tap`、`android_swipe`、`android_key`、`android_text`、
  `android_app`、`android_screen`、`android_shell`。
- 内置 `android-control` skill（观察-行动-复验、坐标规则、输入限制、安全边界）。
- USB + 无线双通道：mDNS 发现、端点记忆、断线重连。
- 后台自愈：30 s 定时器，`wirelessFallback: "tcpip"` 在手机重启关闭无线调试后
  自动恢复 `ip:5555` 传输（实测 68 s USB、87 s 无线）。
- Web 实时画面面板（`shell.overlay`）：MJPEG 流、点击回控、刷新、收起。
- 面板坐标归一化（0..1），Host 端换算物理像素。
- 镜像编码降级链：sharp（约 15 ms/帧）→ ffmpeg（每帧一个进程）→ 原始 PNG。
- 首帧诊断写入 `state.json.mirror`（encoder、编码尺寸、设备尺寸）。
- 插件与面板图标（`icon.webp`，面板内以 data URL 内联）。

### Changed

- `android_screenshot` 结果新增 `locked`；锁屏时附带提示，不再静默截锁屏。
- `android_status` 新增 `keyguardShowing`、`wirelessFallback` / `tcpipPort` 配置回显。
- `ensureAwake` 统一处理锁屏、ColorOS 充电动画和“USB 用于”面板。
- 中文输入固定走 ADBKeyboard 的 base64 广播；`clear` 改为末尾退格。

### Fixed

- 点击坐标偏移：ffmpeg 兜底路径未回填编码尺寸导致缩放系数为 1；现在归一化
  坐标 + 解析 JPEG SOF 尺寸双保险。
- 重启后镜像路由 404：路由注册改为 `ctx.inject(['webServer','connection'])`，
  不再依赖服务启动顺序。
- 宿主进程解析不到 sharp：新增从 `~/.dsh/profiles/*` 推导锚点的解析链。
- 收起面板后 `/android/live.mjpg` 仍在请求：客户端改用 `fetch` + `AbortController`，
  收起即中断，服务端订阅清零、采集停止。
- `android_connect list` 因 `undefined` 字段被 lossless-JSON 校验拒绝。
- 首次 README 版本记录。

### Known limitations

- ColorOS 14 拒绝 shell 修改亮度，纯 adb 无法“真关屏采集”。
- 多点触控、FLAG_SECURE、安全锁屏（无密码除外）仍是限制。
