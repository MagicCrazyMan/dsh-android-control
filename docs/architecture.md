# 架构

插件是一个 DSH bundle，分 Host 与 Client 两半，共用 `dsh-android-control` 这个包名。

```
plugin/index.js          apply()：注册工具、skill、提示词、镜像路由、自愈定时器
├── lib/tools.js         ToolDefinition[]（19 个工具）
├── lib/location.js      LocationService：APP helper 定位 RPC + adb 探针与结果校验
├── lib/notifications.js 通知参数校验（与 helper 端默认值/长度上限一致）
├── lib/app-notifications.js 通知事件校验、内存缓冲、触发规则与 Schedule 投递
├── lib/buffer.js        StreamBuffer：无头保活、最近 GOP 缓存、按需 ffmpeg 解码
├── lib/device.js        AndroidController：连接、互斥、截图、输入、UI、应用、屏幕
│   └── lib/adb.js       Adb：进程执行、设备解析、mDNS 发现
├── lib/files.js         文件传输引擎：根目录校验、按设备队列、原子推拉
├── lib/file-routes.js   面板文件接口：列表 / 上传 / 下载（流式）
├── lib/live.js          MirrorHub：共享采集循环 + JPEG 编码 + 广播
└── client.js            Web 面板入口（由 src/client/ 构建，shell.overlay）
```

Client 源码在 `src/client/`：`platform/` 放几何、存储、HTTP、媒体等纯工具；
`mirror/` 放 AndroidMirror 的会话控制器、hooks 与渲染视图；`keyboard/`、`windows/`、
`ui/` 放虚拟键盘、浮动窗口和共享 UI 原语；`styles/panel.css` 在构建时注入。
`tools/build-client.mjs` 用 esbuild 打出单一 bundle，并包进 DSH loader 的懒加载
factory；React 始终从 DSH 模块表取得，源码不会在浏览器运行时被单独加载。

## 连接管理

### 解析一个可用设备

`controller.resolve()` 的顺序：

1. `adb devices -l` → `pick()`：
   - 只挑 `state === "device"`；
   - 按 `transport` 过滤：`auto` = USB 优先、Wi-Fi 兜底；`usb` / `wifi` 严格；
   - 配置了 `serial` 时，优先匹配该序列号或已记住的无线端点，否则在同类传输里取第一个；
   - 选中的无线传输顺手写进 `state.endpoints[ro.serialno]`。
2. 没有可用设备时（`autoConnect`）→ `connectWireless()`：
   - 先确定目标手机的 identity（`ro.serialno`）：显式传入 → 当前 serial 的记忆反查 →
     USB serial 探测；
   - 依次尝试 `endpoints[identity]`、调用方给的端点、`wifiEndpoint`；没有 identity 时
     依次尝试所有记忆端点；
   - 再试 mDNS 发现（`avahi-browse` → adb mDNS → 内置 mDNS 查询），只 dial 名字或 TXT
     里带已知 identity 的服务，避免给陌生手机弹授权框；
   - 每次 `adb connect` 后重新枚举设备，要求该端点真的以 `device` 出现，并用
     `getprop ro.serialno` 复核身份：连上的不是目标手机就 `adb disconnect` 掉（除非它本来
     就连着）；成功才把端点写回 `state.endpoints`。
3. 仍失败 → 抛出带诊断的错误（未授权 / 无设备 / 离线，并附带记忆端点）。

### 双序列号

同一台手机在 adb 里是两个序列号：USB 的硬件序列号（`4c1c522a`）和无线端点
（`192.168.5.9:5555`）。`pick()` 只把 serial 当“消歧提示”，不强制匹配无线端点，
因此 USB 掉线后仍能选到同一台手机的 Wi-Fi 传输。`state.endpoints` 以 `ro.serialno`
为键，一台手机一个端点；旧的单值 `endpoint` 仍同步写入（兼容旧 state 文件与外部脚本），
只在没有 identity 时作为最后的兜底候选。

### 后台自愈

`apply()` 起一个 30 s 定时器调用 `controller.maintain()`：

- **USB 手机的无线兜底**（`wirelessFallback === "tcpip"`）：只对当前选中的 USB 手机，
  按它自己的 `ro.serialno` 判断是否已有无线传输——列表里别的手机在 Wi-Fi 上不影响它。
  没有就后台执行 `adb tcpip <port>` → 读取该机 `wlan0` 的 IPv4 → `adb connect <ip>:<port>`，
  再用 `ro.serialno` 复核端点身份。
- **消失手机的恢复**：`state.endpoints` 里的每台手机各自一个后台任务（30 s 冷却），当它
  既没有无线也没有 USB 传输时（典型场景：adb server 重启、电脑重启），重新 dial 它的记忆
  端点和名字匹配的 mDNS 服务，所以多台手机能一起回来。
- 失败写入 `state.wirelessFallback`，20 s 后允许重试；
- 这个定时器让“手机重启后无线调试被 ROM 关掉”的机器也能在 ~20 s 内恢复无线。

### 互斥

所有会改变手机状态的操作都经过 `controller.exclusive()`（一个 promise 队列），
避免镜像采集、面板点击和工具调用互相插队。

## 工具层

- 参数是手写的 JSON Schema；`defineTool` 不参与（插件不依赖 DSH 的编译期类型）。
- `android_screenshot`：
  1. `ensureAwake`；
  2. 并行执行 `exec-out screencap -p`（拿 PNG 并解析 IHDR 得到设备尺寸）与一次
     `dumpsys window`（同时解析前台窗口和 `FLAG_SECURE` 状态）；
  3. 通过 `ctx.get('attachments')` 保存图像，再用 `ctx.get('llm')` 的
     `imageRequestTarget` 得到模型实际会看到的尺寸；
  4. 把 `imageWidth/imageHeight` 与 `deviceWidth/deviceHeight` 一并返回，
     并把该 agent 的截图空间记进 `controller.shotSpaces`，供 tap/swipe 换算。
- 坐标：`android_tap` / `android_swipe` 默认接收“最近一次截图的图像像素”，
  按 `deviceWidth / imageWidth` 换算；`device: true` 跳过换算；`element: "n3"`
  直接用 `android_ui` 给出的中心点。
- `ensureAwake` 顺序：唤醒 → 解除非安全锁屏 → 清除 ColorOS 充电动画（滑动）与
  “USB 用于”面板（BACK）→ 复查锁屏，仍然锁着就返回 `locked: true`。
- `android_text`：ADBKeyboard 已安装时用 `ADB_INPUT_B64` 广播（Unicode 安全），
  否则退回 `input text`（仅 ASCII）；`clear` 用 `KEYCODE_MOVE_END` + 150 次退格。

### 设备定位（`android_location`）

`LocationService` 把两条路径归一到同一载荷（`locationEnabled`、`last`、`fresh`、
`freshAttempted`、`freshError`），再由同一套纯函数校验坐标、按“最新年龄优先、其次精度、
最后 provider 名称”选择缓存位置并格式化结果。

- **APP 模式**：`controller.appLocation()` 通过已有设备通道发送 `location.get` RPC，
  `scopes: ['location']`，超时 = fresh 等待上限 + 8s。helper 的 `LocationOperations`
  使用 App 自身的 `LocationManager` 和 Android 运行时定位权限（`ACCESS_FINE_LOCATION` /
  `ACCESS_COARSE_LOCATION`），不使用 Shizuku、不执行 shell 命令；`location.get` 与
  `location` scope 由 `NativeDeviceOperations`/`DeviceOperationsRouter` 原生提供，因此仅授予
  location 的会话不需要 Shizuku 也能连接；完整 APP 能力分层见
  [app-connection.md](app-connection.md)。Host 通过设备会话的 `operationStates` / `capabilities`
  判断能力可用性（旧 helper 缺少能力时提示升级）。
- helper 常驻服务声明 `foregroundServiceType="specialUse|location"` 并持有
  `FOREGROUND_SERVICE_LOCATION`；`goForeground()` 仅在已授予定位权限且配对本机接受
  `location` 时带上 `FOREGROUND_SERVICE_TYPE_LOCATION`，系统拒绝补类型时退回仅
  specialUse 以免崩溃。用户在 Activity 中授权后通过 refresh action 重新调用
  `startForeground` 补充类型，不重启会话。`LocationOperations` 读取所有已启用 provider
  的 last-known；fresh 请求 `fused/gps/network` 的可用 provider，忽略请求开始前缓存的
  `onLocationChanged` 回调，最多等待 `timeoutMs`（1000–30000），精度 ≤50m 可提前结束，
  finally 中移除定位监听。helper 未授予权限时抛 `location-permission-required`，系统定位
  关闭时返回 `locationEnabled:false`。
- **adb 模式**：`plugin/assets/dsh-location-probe.jar`（源码 `tools/java/LocationProbe.java`）
  推送到 `/data/local/tmp/dsh-android-control-location.jar` 并校验 sha256；通过
  `CLASSPATH=... /system/bin/app_process / com.magiccrazyman.dsh.location.LocationProbe
  --timeout-ms N [--fresh]` 以 shell 身份运行。探针经 `ActivityThread.systemMain()` +
  `createPackageContext("com.android.shell")` 获取包名匹配 UID 的 Context，再用
  `LocationManager` 读取 last-known 或 fresh 结果，输出单行 `DSH_LOCATION:{...}`。
  ColorOS 14 的 `dumpsys location` 会把坐标脱敏为 `xx.xx****`，因此不做 dumpsys 回退。
- 结果：`serial`、`transport`、`source`（fresh/last-known）、`provider`、6 位小数的
  WGS84 经纬度、精度、`ageMs`、`fixTime`、`mock`，fresh 失败但有缓存时附 `freshError`。
  坐标只出现在本次工具结果中，不写日志、不写 `state.json`。

### 手机通知（`android_notify`）

`android_notify` 只支持 APP 连接：`controller.appNotify()` 先用 `appCapability()` 检查
`notify.post`（因此旧 helper、缺少 `notify` scope 或通知权限都会返回可操作的提示），再通过
设备通道发送 `notify.post` RPC，`scopes: ['notify']`，超时 12s。参数由
`lib/notifications.js` 与 helper 的 `AgentNotification` 使用同一规则校验：`title` 可选
（默认 `DSH 通知`，≤120 码点），`text` 必填（≤2000 码点）；返回包含 `notificationId`、
规范化后的标题与正文。adb 设备直接拒绝，不回退 `android_shell`。

helper 侧 `notify.post` 由 `NativeDeviceOperations` 原生处理：再次校验 `notify` scope 与
通知权限（Android 13+ 的 `POST_NOTIFICATIONS`、应用级通知开关与 `dsh_agent_notifications`
渠道均需启用），通过 `NotificationOperations` 在独立渠道发布可展开的 BigText 通知并返回
唯一通知 tag。`DeviceCapabilities` 将 `notify.post` 上报为 `native`，权限缺失时上报
`notification-permission-required`；App 内“授权推送通知权限”状态/按钮和权限回调会触发
`capability-update`。通知内容只用于本次本地发布，不写日志、不写 `state.json`，服务停止后
不会自动清除用户通知。

### 手机通知读取与自动化（`android_notifications` / `android_notification_watch`）

- `android_notifications` 仅支持 APP 模式：`controller.appNotificationsList()` 读取
  `AppNotificationCenter` 进程内缓冲（最多 100 条/15 分钟，按设备隔离）；`active` 通过
  `notifications.read` RPC 调用 helper 的 `NotificationListenerService.getActiveNotifications()`。
  两种路径都先经 `appCapability()` 校验 `notifications.read`（scope `notifications` + 系统通知使用权）；
  adb 设备直接拒绝。
- 每条通知带 `images` 类型列表；工具默认 `includeImages: true`，按 `picture` → `largeIcon` →
  `smallIcon` 的优先级选择最多 `imageLimit`（默认 4，1–8）张图片，经二进制 RPC
  `notifications.image` 从 helper 取回有上限缩略图，再通过 DSH attachments 作为图像附件返回
  （需要模型声明图像输入；否则只返回元数据与警告）。helper 只从当前活跃通知提取小图标、
  大图标和 `EXTRA_PICTURE`，不解析自定义 `RemoteViews` 或 MessagingStyle 内嵌图片；通知已清除后
  其图片不可再取。附件会保存到 DSH 附件存储；`includeImages: false` 可避免图片进入会话。
- `android_notifications` 结果在顶层带 `serial` 与 `deviceInfo`（配对名称、型号、厂商、Android/helper
  版本、在线状态）；`AppNotificationCenter` 在事件入库时记录设备身份，自动化观察带
  `deviceId` 与 `device` 对象（同一组可读字段），不依赖通知负载里的自报信息。
- Helper 侧 `AppNotificationListenerService` 在 `onNotificationPosted` 中归一化字段并交给有界、
  合并同一 id 的 `NotificationEventPublisher`；仅当 `hello-ack` 含 `device-events` 且有效 scope
  含 `notifications` 时发送 `notifications.posted`。Host 在 `plugin/lib/app-notifications.js`
  二次校验字段上限和事件负载，再进入缓冲与规则执行；事件内容始终当作不可信数据。
- `android_notification_watch` 仅在 Schedule 服务可用时注册（`ctx.inject(['schedule'], ...)`）；
  规则文件只保存包名/文本匹配条件、设备 id 与任务 id（0600 原子写入），不保存通知正文。
  命中后调用 `ctx.schedule.submit(taskId, { text })`，由 Schedule 以 Source observation 投递到
  任务会话；同一规则按 `minIntervalSeconds` 节流，`SOURCE_TASK_BUSY` 时保留最新一条并退避重试。
  正在进行的 Host 缓冲与规则运行时状态均在内存，Host 重启后清空；当前活跃通知可通过 `active` 重新查询。
- 所有者接口 `GET /android/app/notification-rules` 与 create/update/delete 路由由
  `notification-rules-admin.js` 适配：返回规则配置、设备/任务摘要、包名标签和运行计数，
  不返回通知正文；客户端 `NotificationRulesPanel` 渲染在「设置 → Android 设备」页，
  支持暂停/启用、删除和表格新建规则。规则只允许更新 `name`/`description`/`enabled`，
  修改匹配条件或任务绑定需重新创建。

### 视频帧缓冲截图（`android_stream` / buffer 来源）

- `android_stream` 使用独立的 H.264 `ScrcpyStream` 实例（无头查看者）和独立配置
  `streamMaxSize` / `streamBitRate` / `streamMaxFps`（默认 1080 / 8 Mbps / 15 fps），
  与浏览器面板的 `scrcpy` 实例完全分开：面板可继续使用 H.265、音频和自己的分辨率/帧率，
  缓冲流始终 H.264 且无音频。`StreamBuffer` 只保存最新 config 包与当前 GOP
  （key + delta，上限 6 MB / 600 帧），不向模型传输视频，也不常驻解码器。
- 活跃且就绪时，`android_screenshot` 默认 `source: "auto"` 用一次 `ffmpeg` 子进程把当前
  GOP 解码为最后一帧 JPEG（`select=eq(n,N-1)`），全程不调用 adb 截图/窗口查询；
  流未启动、解码失败、切设备或流错误时自动回退到 adb 路径并带 `fallbackReason`。
  `source: "adb"` 强制走无损 PNG 截图与前台/锁屏/`FLAG_SECURE` 元数据查询。
- 缓冲帧分辨率由 `streamMaxSize` 决定，通常低于物理屏幕；返回中的
  `imageWidth/imageHeight` 是模型预览尺寸，`deviceWidth/deviceHeight` 仍是物理显示尺寸，
  坐标换算保持一致。缓冲路径不自动唤醒，不返回 `foreground`/`locked`/安全窗口字段。
- 空闲 TTL 由 `streamTtlSeconds` 配置（默认 120 s），每次缓冲截图刷新；`stop` 或超时后
  移除无头查看者并关闭缓冲流的 scrcpy 会话；浏览器面板流不受影响。缓冲流固定仅支持
  H.264。每个 scrcpy 会话使用独立的 CLASSPATH jar 软链（`...-<scid>.jar`）指向共享缓存，
  jar 缓存检查/推送在同进程内按设备串行，避免面板流与缓冲流并发启动时互相删除 jar
  软链或并发重推。插件卸载时 `StreamBuffer.dispose()` 与两个 `ScrcpyStream.dispose()`
  一并清理流和转发资源。

## 实时画面镜像

```
浏览器 <img>(blob) ── fetch 读流 ── GET /android/live.mjpg ──▶ MirrorHub
                                                        │
                        screencap ─▶ sharp/ffmpeg ─▶ JPEG ─▶ 广播给所有订阅者
```

### 采集与编码

- `MirrorHub` 只有一个循环：每轮 `exclusive { resolve → ensureAwake(每 4 s 一次) → capture }`，
  然后编码、广播；没有订阅者时循环退出。
- 编码降级链：
  1. `sharp`：通过 `~/.dsh/profiles/*/package.json`（或 `DSH_PROFILE_DIR`）解析
     attachment 包依赖里的 sharp，进程内缩放 + JPEG，约 15 ms；
  2. `ffmpeg`：每帧一个短进程，并从输出 JPEG 的 SOF 头读回真实尺寸；
  3. 原尺寸 PNG。
- 首帧会把 `encoder`、`width/height`、`deviceWidth/Height` 写进 `state.json.mirror`。

### 路由与鉴权

- `GET /android/live.mjpg`：`multipart/x-mixed-replace`，每帧带 `content-length`；
  设置 `x-accel-buffering: no` 以防止反向代理缓冲。
- `POST /android/tap`：`{normalized: true, x, y}`，0..1 坐标。
- `POST /android/scroll`：`{x, y, hScroll?, vScroll?}`，0..1 指针位置与 Android 滚轮
  单位（每轴 -16..16；正 vScroll 为向上，正 hScroll 为向右）；只在 scrcpy 控制通道
  就绪时可用，否则 409，不回退 adb。
- `GET /android/version`：只读版本接口（`GET`/`HEAD`，其他方法 405），返回
  `{ name: 'dsh-android-control', version }`，`version` 来自当前 Host 加载的
  `plugin/package.json`；不调用 `controller.resolve()`、不依赖手机连接，供面板版本
  tooltip 显示 Host 版本（Client 版本由构建从 `plugin/package.json` 注入
  `CLIENT_VERSION`，由 `tools/validate.mjs` 校验生成产物与清单一致）。
- `GET/POST /android/stay-awake`：读取/切换开发者选项「充电时屏幕不休眠」
  （`Settings.Global.STAY_ON_WHILE_PLUGGED_IN`）；`GET /android/info` 也返回实时读取的
  `stayAwake`，供面板在连接、切换设备或展开详细信息时同步。写操作先 `settings put
  global`，被 ROM 拦截时回退 `svc power stayon`，最后回读确认。
- 鉴权由 DSH 的 web carrier 统一完成：`webServer.register`/`registerUpgrade` 的每条路由
  默认 `auth: 'required'`，投递到 handler 前会跑 `webserver/authorize`，由 connection
  服务做 Host/Origin fence + 会话 Cookie 校验，未认证请求在 handler 之前就被拒（401/403）。
  **handler 里不要再自己跑 fence**：旧的 `connection.requestRejection(req)` 已在
  DSH 0.2.2（2026-11-12，commit 71753fdf91）移除，调用会抛错；插件曾 catch 后返回 403，
  表现为「手机明明连着，面板却识别不到设备」。这不是新端口，也不绕过 DSH 的鉴权。
- 路由注册放在 `ctx.inject(['webServer','connection'], …)` 里：插件可能在服务就绪前激活，
  一次性 `ctx.get()` 会静默跳过（曾导致重启后路由 404）；`connection` 必须在依赖里，
  否则 `webserver/authorize` 没有 admission provider，路由会一律 503。

### 坐标

面板把点击位置换算成**归一化 0..1**（`x / naturalWidth`、`y / naturalHeight`），
Host 再乘 `deviceWidth-1` / `deviceHeight-1`。这样不依赖帧的编码尺寸，
窗口缩放、letterbox、编码器差异都不会造成偏移。

### 客户端

- 面板注册在 `shell.overlay`（`@deepseek-ai/dsh-client-ui-layout` 提供）。
- Windows 桌面端的顶部标题栏（`html[data-windows-titlebar]`）由 DSH preload 画成
  `-webkit-app-region: drag` 的窗口拖拽区（高度取 `--dsh-windows-titlebar-height`，
  当前 40px），Electron 会吞掉该区域的指针事件，原生最小化/最大化/关闭按钮也在
  这一带。`windowsCaptionInset()` 只在 Windows 标记存在且非 `data-fullscreen` 时
  返回该高度；`clampPosition()`、`panelRectForAnchor()` 与
  `detailsDefaultPosition()` 用它抬高可用视口的上边界（再加 8px 常规边距），因此
  悬浮按钮与所有浮窗在拖动、初始摆放和保存位置恢复时都不会进入标题栏。普通浏览器
  与 macOS 返回 0，行为不变；`Card` 的 `max-height` 也扣除该内缩，避免窗口较矮时
  面板底部被挤出可用区域。
- 用 `fetch` + `AbortController` 读 MJPEG；按 `FFD8 … FFD9` 切帧，转 Blob URL 显示。
  收起面板时 abort，服务端收到 `close` 后订阅者清零，采集停止。
- 就绪态主面板是无边框画面：`panelWidth`/`panelHeight` 就是画面宽高（不再有卡片
  chrome；加载/选设备阶段仍渲染带标题栏的 `Card`）。右侧栏按钮居中于画面边缘偏外，
  默认仅左侧 40% 被画面遮盖（基准 `translateX(3.2px)`，`SIDEBAR_HIDDEN_RATIO=0.4`），
  外伸量 `SIDEBAR_REACH=38px` 不参与面积计算，但面板初始摆放、拖动、窗口 resize、
  ResizeObserver 回拉与缩放下限都用 `clampPanelPosition(..., SIDEBAR_REACH)` 预留它，
  `mirrorLimitsAt` 的最大宽度也扣除 `SIDEBAR_REACH`，保证滑出/展开后按钮不越出可用
  视口（含 Windows 标题栏内缩）。`anchorFromPanel(rect, anchor, reserve)` 收起时按
  画面 + 外伸的完整足迹选择左右与落点；子浮窗默认位置使用的 `panelBounds.right`
  同样加上外伸量。面板根按 `--ac-radius-lg` 圆角使用 `--ac-shadow`（宿主
  `elevation-prominent`）绘制阴影；阴影属于面板根的底层绘制，位于侧栏按钮与画面之下，
  透明底上只显示阴影本身，不新增边框或底色。侧栏容器本身不建 stacking context：画面层 `z-index: 1` 盖住按钮
  被遮住的内侧部分，按钮悬停/聚焦时 `translateX(16px)` 滑到画面外，展开态 `translateX(22px)`
  与画面留出 6px 间距；「关闭」按钮（`.is-close`）hover 时图标与边框用 `--ac-danger` 红色；fixed 弹层（关于、
  设备列表、输入模式菜单）位于面板根内并高于画面。
- 面板缩放不读取设备像素数来决定 CSS 大小：保存的是与分辨率无关的镜像面积
  （`dsh-android-control-panel-size`，单位 CSS px²），当前宽高比取自最后一帧真实画面
  （视频画布或图片原始尺寸；`/android/info` 仅在尚无帧时占位）。设备切换时保持面积
  只更新比例；视口或 144px 最小画面宽度不足时只临时适配、不回写面积。右下角手柄按
  锁定比例的对角线投影拖拽，画面左上角在尺寸变化时保持不动，只有越界才被钳回视口。
  手柄以无边框面板根为包含块贴角绝对定位（right -2px / bottom -2px，z 高于画面）：按钮
  18×18，图标放大到 24px 并固定为深色 `#3b3b3b80`，不显示背景、hover 不变色也不切换背景
  （原半透明底片已移除）；按钮本身 `pointer-events: none`，仅内部绝对铺满的透明命中层
  `.dsh-android-resize-hit` 通过 `clip-path: polygon(100% 0, 100% 100%, 0 100%)` 让右下半个
  三角形接收指针，避免整个包围盒挡住画面圆角处的回控；拖拽仍由按钮上的事件处理器 + pointer capture 完成，
  键盘焦点环、方向键微调与双击复位保持。手柄不占独立行或改变画面高度。输入条改为叠在
  画面底部的浮层，不再计入面板高度，因此移除了旧的 `baseChromeHeight` 测量。
- 顶部悬浮拖动条（`.dsh-android-panel-dragzone`）位于面板根 `z-index: 4`：画面顶部中央
  96×20 的透明悬停区（会拦截该小条带内的指针输入），其中 80×8 的无握线半透明胶囊默认
  `opacity: 0; translateY(-20px)` 被 `overflow: hidden` 裁在顶边之外；`:hover`、
  `.is-dragging` 或拖动条按钮 `:focus-visible` 时滑回 `translateY(0)`（
  `--ac-rail-duration` 过渡，减少动态效果下关闭）。拖动条用 pointer capture 按住拖动
  移动面板，位移完成后同样经 `clampPanelPosition(..., SIDEBAR_REACH)` 钳制并关闭已打开的
  fixed 弹层/输入模式菜单；聚焦后方向键每次移动 16px；不参与面积/锚定计算。拖拽结束、
  blur、收起或离开就绪态时复位 `dragBarDragging/dragBarDragRef`。
- 图标以 data URL 内联，避免额外请求；插件清单图标用 `icon.webp`。
- 样式集中在 `src/client/styles/panel.css`（`dsh-android-*` 类，构建时注入），语义 token 优先取
  DSH 宿主 `--dsw-*` 变量（深色值兜底），因此面板跟随宿主日/夜主题与字体；
  控件原语为 `Button` / `IconButton` / `Card` / `BrandIcon`，图标路径集中在
  `UI_ICON_SHAPES`（`UiIcon`）。`tools/validate.mjs` 会校验内联 `ICON_DATA_URL`
  与 `plugin/icon.webp` 字节一致。

## 低延迟视频（scrcpy H.264）

MJPEG 的手感瓶颈是 `screencap`（约 330 ms/帧），编码再快也没用。高清画面改成
scrcpy-server 采集 + H.264 编码，浏览器 WebCodecs 解码：

```
浏览器 canvas ◀ VideoDecoder ◀ WS /android/live.ws ◀ ScrcpyStream
                                                        │
        adb forward tcp:0 ◀ localabstract @scrcpy_<id> ◀ scrcpy-server（app_process）
```

### 服务端生命周期

1. `adb push` 把 `assets/scrcpy-server-v5.0.1.jar` 推到
   `/data/local/tmp/dsh-android-control-scrcpy.jar`（每次启动都推，原因见下）；
2. `adb shell CLASSPATH=<jar> app_process / com.genymobile.scrcpy.Server 5.0.1 ...`
   启动服务端（默认 `audio=false control=true tunnel_forward=true`，查看者请求声音时改为
   `audio=true audio_codec=opus audio_source=output audio_bit_rate=128000`）；**不传
   `stay_awake=true`**——scrcpy 会用 `settings put global stay_on_while_plugged_in`
   打开开发者选项「充电时屏幕不休眠」并在流结束时还原，现在改由用户在面板「详细信息」浮窗里
   手动切换；
3. 轮询设备 `/proc/net/unix`，等 `@scrcpy_<scid>` 出现；
4. `adb forward tcp:0 localabstract:scrcpy_<scid>` 拿到宿主机端口，按服务端 accept 顺序
   连接 **video → audio（启用声音时）→ control**；
5. 解析握手、视频包与音频包，广播给对应查看者；最后一个查看者离开时关闭 socket，
   服务端进程随之退出，再清理 forward。

### 线协议（v5.0.1）

视频 socket 上的顺序是：

1. 1 字节 dummy（`send_dummy_byte`）；
2. 64 字节设备名（UTF-8，零填充）；
3. 4 字节 codec id（`h264` = 0x68323634）；
4. 12 字节包头循环：
   - 首字节最高位为 1 → session 包：宽、高各 4 字节，无负载；
   - 否则是媒体包：u64 PTS（bit62 = config，bit61 = key frame）+ u32 长度 + 负载。

config 包是 Annex-B 的 SPS/PPS；从 SPS 的 profile/constraint/level 三个字节生成
`avc1.PPCCLL` 交给 `VideoDecoder.configure({ avc: { format: 'annexb' } })`。

### 声音（可选）

- 服务端参数：`audio=true audio_codec=opus audio_source=output audio_bit_rate=128000`。
  Opus 48 kHz 双声道由 `c2.android.opus.encoder`（软件）编码；Android 11 以下服务端写
  4 字节禁用标记并退出音频线程，`playback` 源要求 Android 13+。`output` 走 AudioRecord
  的 REMOTE_SUBMIX，应用可 opt-out 或使用受保护音频，因此不是所有手机声音都能捕获。
- **连接顺序**：服务端依次 accept video、audio、control，全部 accept 后才发送视频头；
  宿主必须在等握手前按此顺序建立连接，否则视频头永远不来。
- **音频 socket 格式**：没有 64 字节设备名，也**没有 dummy 字节**（dummy 只写在第一条
  stream socket，即 video 上）；先 4 字节大端音频 codec id（`opus` = `0x6f707573`，
  禁用/不支持时是 `0x00000000`/`0x00000001`），之后与视频相同的 12 字节包头
  （u64 PTS/flags：bit62 = config、bit61 = key + u32 size + 负载）。
- **Opus config**：服务端 `fixOpusConfigPacket` 剥离 MediaCodec 包装后，config 包是标准
  19 字节 `OpusHead`（`4f70757348656164...`）。宿主解析为 `audio-meta` 的
  `description`（base64）并缓存重放给迟到查看者；500 ms 内没有 config 时退回默认
  48 kHz/双声道且无 description，config 前到达的媒体包先暂存（最多 32 个）再补发。
  音频媒体包不要求关键帧，不缓存 GOP。
- **PTS 特性**：服务端对 `c2.android.opus.encoder` 启用 `recreatePts`，音频包 PTS 由
  `System.nanoTime()/1000 - 帧间隔` 重建，且可能因输出线程调度出现**非单调**的几毫秒抖动
  （真机实测相邻包 PTS 会回退）。因此客户端不能逐包按 PTS 排序或直接排程：音频按解码
  顺序与 PCM 时长连续排程，只在首包/重锚时用 PTS 与视频建立统一时钟。
- **错误隔离**：音频 socket 打开失败会阻止服务端握手（属于流启动错误）；运行期音频禁用、
  采集失败、socket 断开或解析异常只标记当前会话音频不可用并向音频查看者发 `audio-error`，
  视频继续。会话已启用声音时，关闭/重开声音由客户端重连 WebSocket 实现：唯一查看者切换会
  重启流（关闭声音即重启为 `audio=false` 停止采集）；会话已有其他视频查看者时，仅停止该
  连接接收音频帧，服务端采集持续到流结束。

### H.265/HEVC

- 服务端参数 `video_codec=h265`，codec id 为 `0x68323635`，数据仍是 Annex-B。
- WebCodecs 的 HEVC 注册（W3C）：**不传 `description` 时按 Annex-B 处理**，所以
  客户端与 H.264 一样把 config 包拼到关键帧前即可，不需要构造 hvcC。
- codec 字符串从 SPS 的 profile_tier_level（12 字节）生成：
  `hev1.<space><profile>.<compat>.<L|H><level>.<constraints>`，例如
  `hev1.1.6.L120.B0`；解析前必须去除防竞争字节，否则字段整体错位。
- 浏览器是否支持 HEVC 由 `VideoDecoder.isConfigSupported({codec:'hev1.1.6.L93.B0'})`
  探测（同时尝试 `hvc1.1.6.L93.B0`，任一 supported 即视为浏览器侧支持）。浏览器侧
  不支持、手机侧不支持或仍在检测时，详细信息的编码下拉框禁用 H.265 选项但保留显示。
- 手机侧能力由 Host 执行内置 scrcpy-server 的 `list_encoders=true` 探测：
  `parseEncoderList()` 解析 `--video-codec=h265 ... (hw)` 行，只有带 `(hw)` 标记的
  硬件编码器才算支持（`c2.android.*` / `OMX.google.*` 等 `(sw)` 软件编码器不算）；
  探测复用同目录缓存 jar 与临时软链，结果按 adb 序列号在 `ScrcpyStream` 内缓存，
  失败返回 null。`GET /android/info` 增加 `hevcHardwareEncoder`（boolean 或 null，
  未知/失败按不支持处理），静态设备信息缓存 60 秒。
- 面板把「手机 `hevcHardwareEncoder === true`」与浏览器探测结果做混合判定
  `hybridHevcSupported`：任一侧明确为 false 即 false，双方均 true 才为 true，
  其余为检测中。`localStorage['dsh-android-control-codec']` 保存用户选择（`h264` /
  `h265`，未选过为 null）：无保存选择时，混合支持则用 H.265，否则 H.264；有保存
  选择时优先已保存值，但已保存 H.265 仍需通过混合判定，不支持时自动回退 H.264，弹出
  Warning 消息「已自动退回 H.264」，完整原因写入详细信息浮窗「提示信息」行，且不覆盖
  已保存的 H.265 偏好。用户在详细信息下拉框选择后写入 localStorage；运行时 H.265 解码
  重试一次仍失败时保存 H.264 并保留回退提示。

### 生命周期与关键帧

- 一次流的所有资源（socket、`adb forward`、服务端进程、解析状态）放在一个
  `session` 对象里；start/stop 走同一条串行队列，新旧流不会并发。
  早期版本里旧 `#cleanup` 会重置新流的解析状态并误杀新服务端，表现为
  「有数据但黑屏」。
- 每个查看者只从关键帧开始转发（WebCodecs 要求 configure 后先喂 key frame）；
  为此每条流缓存当前 GOP（key + 后续 delta，上限 6 MB），新查看者订阅时先
  回放它，立刻就能解码到当前画面。实测该机在静态画面下 GOP 长达约 19 秒，
  仅靠 `i-frame-interval` 参数不生效。
- 清理服务端时用 `pkill -f 'scid=<该流的 scid>'`，避免误杀刚启动的新流。
- scrcpy-server 启动时会 unlink 它的 CLASSPATH 文件，因此设备上保留
  `dsh-android-control-scrcpy-cache.jar`，每次运行用 `ln -sf` 生成一次性链接；
  否则每次打开面板都要重新 push 734 KB。
- 排队中的 stop 执行前会复查 `viewers.size`；流意外断开且仍有查看者时自动重启。

### 四个坑

- **`scid` 是十六进制**：`Options.java` 用 `Integer.parseInt(value, 0x10)` 解析，
  socket 名再 `%08x`。用十进制拼接会连到一个不存在的抽象 socket，表现为
  “连接成功但没有数据”。
- **`adb forward` 会先接受 TCP**：目标抽象 socket 还没创建时，adb 也会接受连接再
  立刻关闭，客户端看起来像静默超时。必须先确认 `@scrcpy_<scid>` 已出现。
- **服务端会删自己的 jar**：`CleanUp` 子进程启动时 `unlinkSelf()`，所以 jar 不能
  复用，每次启动都要重新 push。
- **音频 socket 没有 dummy 字节和设备名**：`send_dummy_byte` 只在第一条被 accept 的
  stream socket（本插件固定先连 video）上写 1 字节；音频解析若照抄视频的握手顺序会从
  `'o'` 开始错位读出 `0x70757340`。音频 socket 直接以 4 字节 codec id 开头。

### 客户端

- 视频走 WebSocket：一个 JSON 文本帧（codec/宽高/avcC/hvcC），随后每个视频包
  一个二进制帧（12 字节包头 + 负载）。`/android/live.ws?audio=opus` 为音频协商模式：
  每个二进制帧先 1 字节通道（0 视频/1 音频）再跟原 12 字节包头 + 负载；文本帧额外有
  `{"type":"audio-meta", codec, sampleRate, channels, description}` 与
  `{"type":"audio-error", message}`，不带 `audio` 参数时协议完全不变。早期用 fetch 读响应体，浏览器会在约
  160 KB 处停止读取，导致大关键帧的尾部永远到不了（表现为「等待关键帧」黑屏），
  WebSocket 的原子消息避免了这个问题。
- 收到元数据后配置解码器（优先 description + AVCC/hvcc，失败退回 Annex-B）；
- 把 config 包拼到下一个关键帧前面，作为 `type: 'key'` 的 `EncodedVideoChunk` 送入；
- 解码结果直接 `drawImage` 到 canvas，`timestamp` 用 PTS（µs，单调递增保证）；
- 任何一步失败（HTTP 错误、解码器 error、等待关键帧超时）都不会自动切换到 MJPEG
  路径，而是停留在视频流视图并提示「视频流失败」，由用户刷新重试或手动切换图片流；
  浏览器不支持 WebCodecs 时初始默认使用图片流。
- **声音播放与同步**：侧栏「切换手机声音」按钮默认关闭且不持久化；点击时在用户手势内创建/恢复
  `AudioContext`（浏览器自动播放策略要求），随后视频 WebSocket 以 `audio=opus` 重连。
  客户端探测 `AudioDecoder`/`AudioContext` 与 `/android/info` 的 `audioCaptureSupported`
  （SDK ≥ 30）决定按钮是否可用；图片流模式禁用。`audio-meta` 到达后用 WebCodecs
  `AudioDecoder` 配置 Opus（config 作为 `description`，失败退回无 description），输出
  `AudioData` 转为 Float32 `AudioBuffer`，按目标缓冲 120 ms 排程：首个 PCM 块以包 PTS
  建立 `syncClock = { basePts, baseTime = ctx.currentTime + 0.12 }`，之后按解码顺序与
  PCM 时长连续 `AudioBufferSourceNode.start()`；若排程落后 20 ms 以上或未来积压超过
  0.45 s，停止已排程节点并以当前包 PTS 重锚（避免漂移/无限延迟），标签页隐藏后恢复时
  尝试 `AudioContext.resume()`。视频解码帧若位于音频时钟未来 5 ms 之后则放入待绘制队列，
  由 `requestAnimationFrame` 按同一 `syncClock` 计算 `baseTime + (videoPts - basePts)`
  到点绘制（待绘制队列最多保留 32 帧，足够覆盖 120 ms 目标延迟与抖动，超出才关闭丢弃最旧帧；
  若目标时间超过当前 0.5 s 则记录诊断并立即绘制作为
  保护，避免画面冻结）。音频元数据/解码/排程失败只关闭声音、以 Error 消息提示并在
  详细信息「提示信息」行显示原因，且保留当前视频连接，不触发视频失败计数或切图片流；
  音频状态变化重连视频时不会关闭已创建的 AudioContext，只有用户关闭声音或离开视频流/
  面板才释放解码器、音源节点与 AudioContext。

### 客户端截图

侧栏「截图」按钮在**浏览器内**截取当前流帧并下载为 PNG，不调用 Host 路由、adb 或
手机，因此不需要新增鉴权面，也不依赖当前网络往返：

- 视频流从正在显示的解码 canvas 复制位图（保持 canvas 的原始宽高，不是 CSS 缩放后的
  显示尺寸）；图片流保留每帧收到的 JPEG Blob，点击时用独立 `Image` 解码后绘制，不依赖
  页面 `<img>` 是否已绘完当前帧，避免换帧瞬间截到空白或上一帧。
- 捕获时先同步复制到独立 canvas，再异步 `toBlob('image/png')`，新帧、切换视图或切换
  设备不会改变已复制的内容。下载复用文件浮窗的临时对象 URL + `<a download>` 方式，
  文件名 `android-screenshot-YYYYMMDD-HHmmss-SSS.png` 使用本地时间；对象 URL 延后回收，
  临时 canvas 用完后清零释放。
- 截图只包含流帧本身：点击标记、手势线、受保护内容提示和面板 CSS 缩放都不进入图片。
  视频流输出为解码画布尺寸（通常等于编码流尺寸，解码器报告尺寸不一致时按实际输出），
  图片流输出为 MJPEG 自然尺寸（服务端缩放后的尺寸，可能低于视频流），因此不等同于
  设备 framebuffer 的像素级复刻。
- `frameReadyKey` 把“上帧就绪”绑定到当前流会话（视图、打开状态、模式、刷新计数、
  视频编码），切换视图、刷新、切换设备、首帧到达前、重连/失败或关闭后重新打开时都会
  失效；已知 `FLAG_SECURE` 时按钮禁用。浏览器无法绕过系统屏蔽，检测状态滞后时仍可能
  截到黑帧。解码/PNG 编码失败只显示状态提示，不产生下载文件。

### 客户端录制视频

侧栏「录制视频」按钮在**浏览器内**把当前视频流录成视频文件并自动下载，不调用 Host 路由、
adb 或手机，也不新增 WebSocket 字段：

- **采集**：只支持 WebCodecs 视频流模式。用镜像解码 `canvas.captureStream(30)` 取得
  视频轨，所以静止画面也会按 30 fps 持续供帧，录制内容只包含流帧本身（不含点击标记、
  手势线、受保护内容遮罩或 CSS 缩放）。固定视频码率 8 Mbps；分辨率等于解码画布。
  声音开启且 Web Audio 就绪时，从视频 effect 暴露的 `audioGain` 临时分支到
  `MediaStreamAudioDestinationNode` 取得音轨并加入录制流；扬声器播放路径不变。声音
  关闭时只录视频（不自动开启声音，因为开启会重连视频流）；声音未就绪时录制继续但
  标记为无声。
- **编码与导出**：用 `MediaRecorder` 按 `isTypeSupported()` 顺序选择候选 MIME：优先
  MP4（H.264/AAC，High@4.2 → Baseline@3.0），否则 WebM（VP9/Opus → VP8/Opus），
  最后尝试容器级 MIME；实际格式以 `recorder.mimeType` 为准决定 `.mp4`/`.webm`。
  分片按 1 s 收集，停止或异常时拼成 Blob，用与截图相同的对象 URL + `<a download>` 自动
  下载，文件名 `android-recording-YYYYMMDD-HHmmss-SSS.mp4|webm`（本地时间）。输出是
  浏览器二次编码，不是原始 H.264/H.265 码流直存。
- **状态机**：`idle → recording → finalizing → idle`，会话对象持有 recorder、采集流、
  分片、音轨分支、画布尺寸监听与安全兜底定时器；`finished` 标记保证停止、错误和超时
  路径只导出一次。`stop()` 后等待最后的 `dataavailable` + `stop`；若引擎未发 `stop`，
  2 s 兜底导出已收集分片。没有数据或 Blob 为空时不下载并提示。
- **生命周期**：一条录制只属于一个画面源会话键（打开状态、视图、模式、reload、编码、
  设备、声音开关）。录制期间禁用切换画面模式、声音和刷新按钮；收起面板、切换设备/编码、
  流重连或切换画面模式、画布分辨率变化、已知 `FLAG_SECURE`、页面隐藏时自动收尾并导出
  已录部分。页面卸载/刷新用 `beforeunload` 提醒，组件卸载时尽力停止并导出；新流不会
  自动续录。`document.hidden` 时自动结束是因为音画同步绘制依赖 `requestAnimationFrame`，
  隐藏后继续录会出现冻结画面；不承诺后台或关闭页面后的录制。
- **限制**：需要浏览器支持 `MediaRecorder` + `canvas.captureStream()` 且至少有一个
  候选 MIME，不支持或图片流模式下按钮禁用并显示原因。全程不发起新的网络请求，因此
  不需要新增鉴权面；长录制以 Blob 分片保存在浏览器内存，受浏览器 Blob 上限影响，
  未做分段落盘、暂停/续录或 MP4 强制转换。WebM 在部分浏览器可能缺少时长元数据，
  播放器仍可播放/拖动。

## 设备选择

`adb devices -l` 把 USB（如 `4c1c522a`）与 Wi-Fi（`192.168.5.9:5555`）当作两个设备。
`AndroidController.listDeviceGroups()` 对每台可用设备执行 `getprop ro.serialno`，用同一
物理机的构建序列号把两种传输归到一组（探测失败则退化为按 adb 序列号分组）。选择结果
写入 `state.json` 的 `serial`，`pick()` 优先使用它，所以面板回控、截图、工具全部跟着
切换；Wi-Fi 选择同时记录到 `endpoints[ro.serialno]`，便于之后按手机重连。

面板的设备列表只渲染 `adb devices` 里已建立的传输；mDNS 发现但尚未连接的端点只出现在
`android_connect action=list` 的 `discovered` 里，由后台自愈按身份匹配后连接，不会盲连。
同一时刻只有一个“活动设备”，面板与 `android_*` 工具共用它。
APP 设备的分组标题、列表条目和切换提示使用配对面板中的显示名称，缺失时回退到
`app:<deviceId>`；选择与内部路由仍以 `app:<deviceId>` 为准。
就绪态下由侧栏「切换设备」按钮弹出 fixed 设备列表弹层（`railPopoverPosition`：优先
按钮左侧 6px，空间不足则翻到右侧，并钳入视口与 Windows 标题栏下方；不参与面板排版）；
点击弹窗外、按 Esc、选中设备、收起主面板、开始拖拽面板或窗口 resize 时关闭。加载/
选设备卡片的标题栏仍保留卡片内 popup 版本。

## 控制通道（scrcpy control）

面板的人操作走 scrcpy 的控制 socket，Agent 工具仍走 `adb shell input`（工具必须在
没有视频流时也能用，而 scrcpy 服务端只在与面板流同时存在时才启动）。

- **连接顺序**：服务端接受视频 socket 后立刻发送 dummy 字节，然后**阻塞等待控制
  socket 的 accept**，之后才发送设备名/codec/视频头。因此宿主必须在等待握手之前
  建立第二条连接，否则视频头永远不会到（`ScrcpyStream.#connectControl`）。
- **消息**（大端，`plugin/lib/control.js`）：
  | 消息 | 长度 | 布局 |
  |---|---|---|
  | TOUCH | 32 B | type, action, pointerId u64, x i32, y i32, screenW u16, screenH u16, pressure u16, actionButton u32, buttons u32 |
  | SCROLL | 21 B | type, x, y, screenW/H, hscroll i16, vscroll i16, buttons u32 |
  | KEYCODE | 14 B | type, action, keycode u32, repeat u32, metaState u32 |
  | TEXT | 5+N B | type, length u32, UTF-8（单条 ≤ 300 B） |
  | GET_CLIPBOARD | 2 B | type 8, copyKey u8（发送 0，不注入 COPY/CUT） |
  | SET_CLIPBOARD | 14+N B | type 9, sequence i64, paste u8（发送 0）, length u32, UTF-8 |
  | UHID_CREATE | 11+N M | type 12, id u16, vendor u16, product u16, name（u8 长度 + UTF-8）, reportDesc（u16 长度 + 字节） |
  | UHID_INPUT | 5+N B | type 13, id u16, size u16, HID report 字节 |
  | UHID_DESTROY | 3 B | type 14, id u16 |
- **坐标**：`screenW/H` 传视频帧尺寸，服务端用 `PositionMapper` 映射到设备显示
  （含缩放/旋转），面板只需把归一化坐标乘以帧尺寸。
- **手势**：点击 = DOWN → 40 ms → UP；拖拽 = DOWN 后每 ~16 ms 发一个 MOVE，最后
  UP（压力 1→0），指针 id 用 `-3`（scrcpy 的 virtual finger）。手势在宿主串行化。
- **多指触控**：客户端为每个原始指针分配非负协议 id（随机页面前缀 + 页内单调序号，
  避免标签页/重载之间撞 id），经面板 WebSocket 的 `touch` 操作把归一化
  `down` / `move` / `up` 批次交给 `ScrcpyControl.touchNormalized`。协议只发送
  `ACTION_DOWN(0)` / `MOVE(2)` / `UP(1)`（压力 1→0）：scrcpy-server 5.0.1 的
  `PointersState` 最多跟踪 10 个指针（含 `-3` 虚拟手指），并在当前指针数 >1 时自行把
  DOWN/UP 改为带 pointer index 的 `ACTION_POINTER_DOWN/UP`，宿主**不能**预编码
  `POINTER_*`，也**不能**用 `ACTION_CANCEL`（服务端只在 `ACTION_UP` 时移除指针）。
  整批先按模拟指针表校验再写 socket：重复 down、未知指针的 move/up、超过 10 个都拒绝
  且不产生半批写入；写入中若 socket 异常，指针表按已写帧更新，通道关闭/控制 detach
  时逐个补发 UP。批次与单指合成手势共用控制队列，单指合成手势进行中拒绝新的原生手势。
  - 面板仅在视频流、回控开启且面板 WebSocket 打开时尝试多指；第二指按下才进入，第一指
    尚未注入时一次批量下发全部活动指针，若第一指已是长按虚拟手指则只下发新指针。
    初始批次确认前不发送 move；`400/409/未发出` 是确定未注入，恢复第一指的单指路径，
    传输错误/500 结果不确定时只清理、不回退 adb，避免重复注入。图片流、无控制通道或
    WebSocket 断开时忽略额外手指并保留单指回退。
  - 多指期间 move 约每 16 ms 合并成一批（每个指针只发最新坐标），down/up 立即发送，
    up 可省略坐标沿用最后位置、发 up 前先刷出待发 move；滚轮在任意活动指针期间被丢弃。
    剩余最后一指保持原始 move/up，不追溯成单指点击/滑动；若剩下的是原长按虚拟手指，
    额外指针全部抬起后恢复该次长按拖动。`pointercancel`、失去指针捕获、窗口失焦/
    隐藏、切换画面/设备/编码、关闭回控、收起面板、组件卸载或 WebSocket 断开时释放在该
    手势中的所有指针，不把残留手指带入下一次单指操作。
  - 面板通道按 WebSocket 连接记录本连接成功下发的指针 id；断线时逐个补发 UP（单个
    指针的拒绝不影响其他指针），只清理自己拥有的 id，不误放其他连接的手势；旧虚拟
    手指仍由 `holding` 标记与 `release` 清理。普通鼠标/触控板不产生多个 Pointer Events，
    所以多指只在触屏浏览器或 CDP 触摸模拟下可用；目标 App 是否消费手势由应用决定。
- **鼠标（UHID 虚拟鼠标，SDK 回退）**：`ops.mouse({ action: 'enable' })` 先以
  `exec 3<>/dev/uhid` 检查手机 shell 能否打开 UHID（结果按 adb serial 缓存），可用时创建
  `plugin/lib/uhid-mouse.js` 的 `UhidMouse`，否则进入 SDK 回退并在响应中返回
  `mode: 'uhid' | 'sdk'`。**UHID 路径**通过 `UHID_CREATE` 注册 7 个 16 位相对位移的
  HID 鼠标：6 个仅用于悬停、1 个用于按键/拖动，名称 `dsh-mouse-1..7`，使用
  `hid-generic` 可识别的 Mouse/Button/REL_X/REL_Y/Wheel/AC Pan 报告描述符。Android 的
  `CursorInputMapper` 对每只设备单独做指针加速，且 `VelocityTracker` 在 40 ms 无移动后
  清空状态；因此宿主以 6 只悬停设备轮换发送（全局最小间隔 16 ms，按设备空闲 ≥50 ms
  选下一只，实际约 50 Hz/每只 ≥100 ms），每次发送 `目标 - 已跟踪光标` 的 16 位相对位移，
  由于每次都是该设备的单个新样本，Android 按 scale=1 处理，等价于绝对定位。启用后先向
  设备 1 发送 `(-32767,-32767)` 把指针夹到 (0,0) 并令 `cursor=(0,0)`；`down()` 先用空闲
  悬停设备精确对齐到点击坐标，再由按键设备发送仅含按键状态变化的报告；`move()` 在按键
  按住时改由按键设备发送 50 ms 节流的位移，`up()` 先把最终目标以按住状态补齐（必要时
  sleep 到 50 ms 间隔）再释放按键。`release` 抬起全部按键并清理定时器；`disable` 销毁
  7 个设备。旋转/显示尺寸变化由 `scrcpy.meta` 与自然分辨率推断，检测到变化时先释放按键、
  向下一只悬停设备发送夹紧位移并等待 55 ms 让所有 tracker 清空，再按新尺寸继续。
  已知边界：极端链路抖动若把同一设备两次报告压缩到 40 ms 内，Android 会加速该次位移，
  造成偏移，直到重新启用或旋转校准；拖动更新率为 ~20 Hz。**SDK 回退路径**保留原有
  `mouseHoverNormalized` 等实现（协议 pointer id `-1`、`actionButton`/`buttons`；服务端
  仅 hover 与非主键按 `SOURCE_MOUSE`，仅左键按触摸屏注入）。`mouse` 操作（仅面板
  WebSocket，无 HTTP 路由与 adb 回退）接受
  `enable` / `disable` / `hover` / `move` / `down` / `up` / `release`，down/up 的
  `button` 为 `left` / `right` / `middle`，up 可省略坐标沿用最后位置；未先调用 enable
  时首个鼠标操作会隐式启用。`ScrcpyControl` 新增 `encodeUhidCreate/Input/Destroy` 与
  `uhidCreate/uhidInput/uhidDestroy`（直接写控制 socket，不进入触摸串行队列；UHID 与
  SDK 鼠标都是 `mouse` 操作独占的路径）。面板连接断开时 `channel.js` 仍按该连接下发的
  按键调用 `mouse(release)`，若 down 在途时断开则在其返回后补发；控制 session 更换时
  `ops` 会丢弃旧 backend（旧服务端进程退出会一并移除 UHID 设备）。
- **长按拖拽**：`/android/hold` 建立按住（只发 DOWN 并保持）、`/android/move` 实时
  转发 MOVE、`/android/release` 在落点 UP；面板在按住 0.55 s 后进入该模式，直到抬手
  或指针取消（会话关闭时 `detach()` 会补发 UP，避免手指卡住）。没有控制通道时回退
  `input draganddrop x1 y1 x2 y2 <ms>`。
- **原生滚轮**：`ScrcpyControl.scrollNormalized()` 按指针位置发送一条 SCROLL 消息。
  服务端把它注入为 `MotionEvent.ACTION_SCROLL`（`SOURCE_MOUSE`，带
  `AXIS_VSCROLL`／`AXIS_HSCROLL`），不会产生触摸 DOWN/MOVE/UP。一个标准滚轮档位约
  1 单位，协议允许小数和 ±16。Android 的 `AXIS_VSCROLL` 正方向是滚轮向上，而浏览器
  `deltaY` 正值表示视口向下滚动（内容向上移动），因此客户端把纵向单位取负后发送，
  保证上滚向上、下滚向下。
  `AXIS_HSCROLL` 与浏览器 `deltaX` 的正方向都是向右，不取反。面板把 `deltaMode`
  像素/行/页分别按 100 px、3 行、8 单位换算，Shift+纵向在浏览器未给出 deltaX 时转为
  横向后再处理纵向符号。高频 wheel 约 16 ms 合并，单飞发送，每轴积压上限 16 单位，
  慢链路下末批可能晚到但不会无限排队；持有指针/长按拖动期间宿主也会拒绝滚动（409）；
  已发出的失败请求不重试，避免重复滚动。目标应用需自行处理通用滚动事件，宿主无法
  确认其是否消费。输入事件本身没有时长或缓动字段，插件也不把一个滚轮档位拆成多帧来
  合成平滑动画；高精度设备的连续小数事件才由应用决定如何滚动。无障碍
  `ACTION_SCROLL_IN_DIRECTION` 虽可请求按节点比例滚动，但需要常驻无障碍服务、依赖
  目标控件实现，且不等价于鼠标滚轮，因此不采用。
- **鼠标侧键**：浏览器把后退/前进侧键作为鼠标 button 3/4 投递，面板映射为 Android
  `KEYCODE_BACK` (4) 和 `KEYCODE_FORWARD` (125)，复用现有 `key` 操作，因此 Host 不需要
  扩展控制协议，无控制通道时也走 adb 回退。浏览器端只在回控开启且按下起点位于镜像内
  时接管，并在 window 捕获阶段取消 mousedown/mouseup/auxclick 的默认动作：既阻止宿主
  页面 history 移动，也避免 Chromium 在侧键 mousedown 时改变焦点。以 mouseup 为主触发，
  auxclick 仅作缺少 mouseup 时的兜底并去重，一次按压只发送一个键；松手前移出画面仍能
  通过 window 监听完成收尾。浏览器或驱动不投递 3/4（旧版 Firefox、部分 Safari、macOS
  Options+ 或把侧键改成键盘快捷键）时无法接管；`KEYCODE_FORWARD` 是否产生前进效果由
  手机当前 App 决定。
- **回退**：控制通道不可用时 `/android/tap|swipe` 自动回到 adb `input`；
  `/android/scroll` **没有** adb 回退（`input roll` 是轨迹球，不是滚轮），直接返回 409；
  `touch` 只走面板 WebSocket 且要求控制通道就绪，不提供 HTTP 路由或 adb 回退。
- **文本输入**：面板输入条先 `POST /android/field` 读取焦点字段（`uiautomator dump`，
  可移动光标到末尾；若安装并启用了可选字段读取助手则优先通过它读取）并建立
  Host 侧会话；之后每次变化发送**完整目标文本 + 单调
  revision** 到 `POST /android/input`。Host 按上次成功应用的文本计算最小 diff
  （`KEYCODE_DEL × N + TEXT`），把整次编辑放进同一个 `ScrcpyControl.applyTextEdit`
  队列任务或一个 adb `exclusive` 段内，丢弃旧 revision，失败标记 unknown 要求重读；
  因此快速输入/删除不会交错，也不会用旧基线回滚。`android_key/text/tap` 等外部
  写入或提交后会让会话失效，下次编辑自动重新读取。读取失败（UiAutomation 被
  GKD 等占用、或设备限制）时客户端退回兼容输入：仍走
  `/android/text` 的单请求原子发送与串行队列，但无法载入手机已有内容。检测用
  `dumpsys input_method`：`mIsInputViewShown` + `mInputEditorInfo`（`inputType` 非 0
  才算已连接编辑器），`imeOptions & 0xff` 为 2–6 表示可用回车确认。
- 输入框本身是**非受控 input**：组合输入（IME composition）期间不把 React 状态写回
  DOM、不触发同步，`compositionend` 后以最终文本更新状态并提交，避免中文输入法在
  组合过程中被控制值覆盖而把拼音字母作为字面文本提交（如 `nihao你好`）；外部文本
  变更（读取手机字段/虚拟键盘）只在非组合期间同步到 DOM。

### 剪贴板同步

剪贴板浮窗复用现成的 scrcpy 控制通道，**不**扩展无障碍助手：Android 10+ 的后台剪贴板
读取限制不豁免普通 `AccessibilityService`，而 `scrcpy-server` 以 shell 身份持有
`READ_CLIPBOARD_IN_BACKGROUND`。服务端以 `clipboard_autosync=false` 启动（默认模式会
忽略 `GET_CLIPBOARD` 并主动推送手机复制变化），Host 只在浏览器请求时读取。

- **协议**：`ScrcpyControl.readClipboard()` 单飞发送 `GET_CLIPBOARD`，解析设备消息帧
  `CLIPBOARD(0)`、`ACK_CLIPBOARD(1)` 并跳过 `UHID_OUTPUT(2)`；支持 TCP 拆包/粘包、
  非法 UTF-8/未知类型/超大帧保护。`GET` 无响应时以超时解决为 `null`（空/非文本/锁屏），
  随后短暂冷却；没有待处理请求时收到的剪贴板帧会让该会话的读取失效，需重连，避免迟到
  响应错配。`SET_CLIPBOARD` 用递增序号等待同序号 ACK，`paste=false`。文本上限为
  scrcpy 设备消息的 262139 个 UTF-8 字节；读到的长度达到上限时按截断拒绝。
- **Host**：`ops.js` 提供 `clipboard.read` / `clipboard.write`（独立 `clipboard` 通道），
  `index.js` 注册 `POST /android/clipboard/read`、`/android/clipboard/write` 并放大面板
  WebSocket/HTTP 写入帧上限到 2 MiB。请求必须携带当前设备 `serial`，与控制会话或控制器
  活动设备不符返回 409；空/非文本 422、超限 413、写入未确认 504。Host 不轮询、不保存
  历史，也不把正文写进日志/诊断/状态文件。
- **浏览器状态机**：`ClipboardSyncController` 只在开关打开、页面可见聚焦、镜像会话可用
  且收到可信输入后建立“手势窗口”，由 `navigator.userActivation.isActive` 与 5 秒无手势
  截止时间共同约束；程序化调用不能延长窗口。窗口因手势过期、失焦/隐藏、设备/会话变化、
  开关关闭或剪贴板 API 拒绝而结束时，清空定时器并丢弃在途结果。新窗口第一次手机读取只
  建基线不传输；之后每约 1 秒检测手机新文本并写浏览器。浏览器→手机只响应本页新的
  `copy`/`cut`（默认动作完成后读取），不轮询系统剪贴板、不补同步暂停期间的变化。所有
  操作串行、用内存摘要去重并暂停写入期间的轮询，避免回声与旧内容回刷。
- **手动同步与快捷按钮**：`ClipboardManualController` 统一窗口内手动按钮和侧栏「粘贴板」
  悬停快捷按钮的状态（忙、提示、只读/粘贴兜底文本）；兜底触发时由窗口展示文本，关闭
  窗口或切换设备时清空。快捷按钮悬停层固定定位在面板根，由 `useClipboardShortcuts`
  计算钳制后的坐标并处理悬停桥接延时与键盘聚焦。
- **非文本**：协议只承载 UTF-8 字符串；Android 的图片剪贴板是 ContentProvider URI，
  需要额外 URI 授权组件与二进制传输，浏览器通常还需转 PNG，不在本轮范围。接口载荷带
  `format` 字段，仅接受 `text/plain`。

### 可选字段读取助手（AccessibilityService）

`plugin/assets/dsh-android-control-helper.apk`（源码在 `helper/`；由发布 workflow 在 npm
发布时注入，不提交到 git）是一个可选的无障碍辅助 App，用来避开 UiAutomation 单实例限制
（与 GKD 自动化模式冲突）：

- 普通 `AccessibilityService` 只读当前焦点可编辑节点，不占 UiAutomation、不抓屏；
- Host 通过 `adb forward tcp:0 tcp:17321` 连接手机 `127.0.0.1:17321`，用 adb
  broadcast 配置的随机 token 鉴权；读取优先级 helper → uiautomator → 兼容输入；
- ColorOS 低电量/省电模式可能杀掉无障碍 App，需在系统电池设置中允许后台运行；
- helper 只负责读取，写入仍走现有 `/android/input` 原子编辑路径。

### 虚拟键盘浮窗与按键接口

- 客户端注册第二个 `shell.overlay` 条目 `android-keyboard`（order 91，镜像面板为
  order 90）。AndroidMirror 仍持有全部输入状态，通过模块级 `keyboardUi` 桥发布
  状态和动作；`InputBarView` 根据 `keyboardOpen` 在镜像面板与键盘窗口之间互斥渲染，
  同一份输入会话/草稿随之迁移。点击手机输入框仍只走 `openInputBar`，不会打开键盘窗口。
- 布局数据在 `src/client/keyboard/layouts.js`：104 键（含 17 键数字小键盘，共 104 键）与 84 键（75% 紧凑
  ANSI，共 84 键），默认 104；标题栏切换写入
  `dsh-android-control-keyboard-layout`，窗口位置写入
  `dsh-android-control-keyboard-pos`，开合状态不持久化。
- 收起主面板（`closePanel`）会同步调用 `closeKeyboardWindow`，因此虚拟键盘窗口、
  自动弹出的输入条和 ADBKeyboard 备份都会一并关闭/恢复。
- 可打印字符/退格/回车在输入条就绪时走现有 `/android/input` 的完整文本 + revision
  同步（与手输输入条完全共享状态）；输入条关闭或仍在读取字段时回退到
  `/android/text` 或 `/android/key`。修饰键为本地粘性状态，字符键带 Ctrl/Alt/Meta
  时发送 `keycode + modifiers` 组合。
- `POST /android/key` 接收 `keycode`（或 key 名字）+ `modifiers` + `repeat`：有
  scrcpy 控制通道时用 `ScrcpyControl.keyWithMeta`，否则回退 `adb shell input keyevent`
  / `input keycombination -t 50 <modifiers> <keycode>`。除方向键、Home/End/Page、
  F1–F12、PrintScreen、ScrollLock、Pause、NumLock、CapsLock 外的按键都会让当前输入
  会话失效；客户端在输入条打开时立即重新读取焦点字段。
- `POST /android/ime`：`use-adb-keyboard` 在 ADBKeyboard 已安装且当前不是它时保存
  原 IME 并切换；`restore-adb-keyboard` 仅在当前仍为 ADBKeyboard 且有保存值时切回，
  如果用户手动改了输入法则不覆盖。备份保存在 Host 进程内（按 adb 序列号），
  插件在键盘窗口打开期间重载会丢失备份。
- **捕获模式（P1）**：`src/client/keyboard/AndroidKeyboard.js` 的 `CAPTURE_KEY_MAP` 将 `KeyboardEvent.code` 映射为
  Android keycode（US ANSI 物理位置；小键盘按 NumLock 选择数字或导航键，NumpadAdd/Multiply
  强制带 shift）；捕获期间在 `window` 捕获阶段监听 `keydown`/`keyup`，`preventDefault` +
  `stopImmediatePropagation`，修饰键只更新状态并合成到非修饰键的 metaState（CapsLock 与
  Shift 异或；不发送独立修饰键/CapsLock/NumLock）。按键事件优先经持久
  `WS /android/panel.ws` 共享通道按序发送，WebSocket 不可用时回退 Promise FIFO 队列调用
  `actions.sendKey` -> `POST /android/key`；`capturePressed` Set 在 `keydown` 加入事件
  code、`keyup` 移除，布局按事件 code/修饰键 code 集合高亮对应键帽，长按/重复事件期间
  保持高亮、松开即熄灭（无定时器/闪烁状态）。进入捕获保存
  `inputOpen` 并关闭输入条，退出恢复；
  点击键盘窗口外、`window.blur`、页面隐藏、关闭键盘/主面板或卸载时自动退出并清理监听与
  按键状态。复用现有 `/android/key` 与 scrcpy/adb 注入路径；浏览器保留快捷键
  仍无法在基础模式下捕获（P2 才考虑 `navigator.keyboard.lock`，且不实现全屏）。
- **捕获按键通道**：捕获复用共享面板 WebSocket（`WS /android/panel.ws`，旧
  `/android/keys.ws` 保留为别名），发送不带 `id` 的 `{op:"key", params:{keycode,
  modifiers, repeat}}` 帧，不等待逐键响应，依赖 WebSocket 顺序与 Host 端 input lane /
  `ScrcpyControl.#enqueue` 串行注入；成功不回包，出错时回发 `{error}` 文本帧显示在
  捕获错误行。通道未打开时按键直接回退 HTTP `POST /android/key` 的 FIFO 队列，
  状态行按通道连接状态显示 `WebSocket` / `HTTP`。
- **P2 Keyboard Lock（不主动全屏）**：开启捕获时在用户点击手势内检测
  `navigator.keyboard.lock`；不存在时直接提示“当前浏览器不支持键盘锁定”，不调用
  `requestFullscreen`。存在时直接调用 `lock()`（仍不请求/退出全屏，不监听
  `fullscreenchange`）：成功显示“完整捕获已启用”；因权限/浏览器策略失败则提示错误并
  保持基础捕获；捕获退出/主面板收起/卸载时调用 `unlock()`，用 generation 计数防止
  pending 的 `lock()` 在退出后覆盖状态。
- 虚拟键盘按钮点击高亮走 CSS `:active`（按下高亮、松开恢复），不再维护点击闪烁状态；
  键帽与其余控件共用 `PANEL_CSS` 的 token/类，`tabIndex=-1` 且焦点即失，避免浏览器
  焦点描边残留。

### 详细信息浮窗

- 客户端注册第三个 `shell.overlay` 条目 `android-details`（order 92，镜像面板 90、
  虚拟键盘 91）。AndroidMirror 仍持有详细信息数据和操作，通过模块级 `detailsUi` 桥
  发布状态与动作；不再在画面下方内嵌详情区块。就绪态主面板是无边框画面 + 贴右边缘的
  圆形侧栏（`IconButton` 加 `.dsh-android-railbtn` 覆盖，`RailButton` 负责拖拽与点击
  抑制）。默认半掩态顶部常驻「关闭」，底部常驻「虚拟键盘 / 唤醒 / 展开」与右下角
  缩放手柄；点「展开」后由 `RAIL_ORDER` 固定顺序：关于、切换设备、详细信息、刷新、
  切换视频流/图片流、切换手机声音、录制视频、截图、文件传输、输入框、粘贴板、回控、
  虚拟键盘、唤醒，位于关闭与收起按钮之间，可纵向滚动且不显示滚动条；展开列表首项用
  `margin-top: auto` 向下对齐「收起」按钮，内容不足时按钮列贴底、溢出时从顶部正常滚动。
  点功能后保持展开，点收起、按 Esc（无弹层时）或收起主面板才恢复半掩；点击侧栏外部
  不自动收起。激活/高亮按钮使用不透明的 accent/surface 混色底，悬停时也不会丢高亮。
  标题栏移除后，面板移动由侧栏按钮拖拽与顶部中央悬浮拖动条共同承担（见上文）。
  关于/切换设备弹层为锚定按钮的 fixed 弹层，输入模式菜单由回控按钮长按/右键打开；
  详细信息的加载/选设备流程仍使用卡片标题栏的旧逻辑。文件传输浮窗 `android-files`
  注册为 order 93（见下一节），同样通过模块级 `filesUi` 桥同步开合、设备标签和面板
  位置。
- 浮窗沿用面板样式，宽度最多 288px（窄视口自动收窄），标题栏可拖动；位置写入
  `dsh-android-control-details-pos`，首次打开默认贴在主面板左侧（空间不足则右侧，
  再退回视口居中），并限制在视口内。开合状态不持久化。
- 浮窗保留编码、充电不休眠、调试日志等交互（画面缩放改由主面板右下角手柄直接调整）
  并复用 AndroidMirror
  的状态与请求；标题栏 ✕ 只关闭浮窗，收起主面板（`closePanel`）会同步关闭浮窗；
  打开浮窗时重新从手机同步 `stayAwake` 等设备信息。浮窗不参与主面板布局，因此不会
  撑长主面板。

### 面板 WebSocket 通道（P1–P3）

- **共享操作层**：`plugin/lib/ops.js` 提供 `createOps()`，把 `key`、`tap`、`swipe`、
  `mouse`、`hold`、`move`、`release`、`drag`、`wake`、`text`、`input`、`field.prepare`、
  `field.read`、`ime.get`、`ime.set`、`secure.get`、`clipboard.read`、`clipboard.write`
  从 HTTP handler 中抽出；HTTP 路由
  与 WebSocket 分发共用同一套校验、锁、scrcpy/adb 回退和响应形状。失败抛 `OpError`
  （`status` + 可选 `extra`，如 `/android/input` 的 `needResync`），HTTP 仍输出原
  `{ok:false,message}` JSON，WS 额外带 `status`。
- **通道注册**：`WS /android/panel.ws` 为通用面板通道；`/android/keys.ws` 是兼容别名，
  两者共用 `plugin/lib/channel.js`，沿用 DSH carrier 对 upgrade 路由的 Host/Origin +
  会话鉴权。`info`、`devices`、`select`、`debug`、`diag` 等低频路由仍只在 HTTP。
- **消息协议**：JSON 文本帧
  `{id, op, params}` → `{id, ok:true, ...result}`；失败 →
  `{id, ok:false, status, ...extra, message}`。`id` 可省略（fire-and-forget，失败回
  `{error}`）。无 `op` 的旧按键帧 `{keycode, modifiers, repeat}` 仍按 `key` 处理，
  成功不回包，保持现有捕获模式客户端兼容。
- **分发 lane**：`OP_LANES` 定义三条保序 FIFO 链：
  `input`（`key`/`tap`/`swipe`/`mouse`/`hold`/`move`/`release`/`touch`/`drag`/`wake`）、
  `text`（`text`/`input`）、`clipboard`（`clipboard.read`/`clipboard.write`）；
  `field.*`/`ime.*`/`secure.get` 等查询操作不进入链，
  各自独立分发。同一 lane 内严格保序，不同 lane 与查询之间并发；慢的
  `field.prepare`/`ime.get` 不会阻塞回控和按键。设备级同步仍由
  `inputSessions.run()`、`controller.exclusive()`、`ScrcpyControl.#enqueue()` 负责。
- **帧解码与心跳**：`plugin/lib/ws.js` 的 `ClientFrameDecoder` 支持分片/continuation、
  ping/pong/close 控制帧；默认消息上限 256 KiB（与 `/android/input` HTTP body 上限一致），
  面板通道为容纳剪贴板文本及 JSON 转义在 `index.js` 中设为 2 MiB；
  `channel.js` 每 30 s 发送 ping，收不到 pong 时销毁连接，并处理协议错误与 close。
- **断线清理**：`channel.js` 记录本连接是否处于 `hold` 状态；socket 关闭/出错/对端
  半关闭（`end`，覆盖客户端异常断开未发 close 帧的情况）或 hold 在途期间断开时会调用
  `ops.release()` 补发抬起事件，避免手机手指卡住。连接还记录本连接成功按下的鼠标按钮
  （down 结果不确定时也计入），关闭/出错时在 input lane 调用 `ops.mouse({ action: 'release' })`
  抬起全部鼠标按键；down 在途期间断开则在其返回到达后立即补发。
- **客户端接入（P3）**：`src/client/platform/http.js` 的 `panelChannel` 维护页面内唯一连接：
  AndroidMirror 面板打开与虚拟键盘窗口打开各 retain 一次，全部关闭时 release 并断开；
  请求带递增 `id` 关联响应，60 s 超时；断开后 300 ms 起指数退避重连（上限 5 s）。
  `requestPanelOp()` 在通道打开时走 WebSocket，否则直接走对应的原 HTTP 路由；帧已发出
  后连接断开的错误不会自动改走 HTTP（避免重复点击/按键）。`info`、`devices`、
  `select`、`debug`、`diag` 仍只在 HTTP；Agent 侧 `android_*` 工具走 adb，不在本通道范围。
- **回控拖拽**：`hold` 仍带 `id` 等待结果（409 时回退 `drag` 即 adb
  `input draganddrop`）；拖动期间的 `move` 在通道打开时以不带 `id` 的帧发送，
  28 ms 节流并保留 trailing 最新坐标，不再逐帧等待 HTTP 响应；结束时先补发最终
  `move`（若已移动）再发 `release`，同一 lane 保证顺序。通道不可用时 move/release
  仍回退到原有 HTTP 串行链。
- **滚轮**：只有回控开启、视频流且有画面时，客户端才对画面注册非 passive 的 `wheel`
  监听；回控关闭、图片流、指针不在画面上都不拦截页面滚动。`Ctrl/Cmd+滚轮` 不处理，
  保留浏览器缩放；指针按住或长按拖动进行中丢弃滚轮，避免与触摸手势并发。发送复用
  `requestPanelOp('scroll')`，面板 WebSocket 不可用时仍走匹配的 HTTP 路由。
- **输入模式与鼠标路由**：面板保存 `localStorage['dsh-android-control-input-mode']`，
  取值 `touch`（默认，缺省/非法值以及旧版 `auto` 都回到它）与 `mouse`（标记实验性）。
  自动识别模式已从菜单隐藏，不再按 `PointerEvent.pointerType` 逐事件路由。回控按钮短按
  仍切换回控开关；长按 500 ms（或右键/键盘上下文菜单键）打开固定的模式弹窗，弹窗按
  当前 `matchMedia`/`navigator.maxTouchPoints` 显示设备输入能力，并显示最近一次
  `PointerEvent.pointerType` 归类；点击弹窗外或 Esc 关闭。鼠标路径要求
  `control` 开启、视频流、`frameReady` 且面板 WebSocket 打开，否则左键回退触摸路径、
  右键/中键提示不可用。客户端在首次进入鼠标路径（首次悬停或按下）前发送带 `id` 的
  `mouse enable`，Host 返回
  `mode: 'uhid' | 'sdk'`；回退到 SDK 时弹出 Warning 消息一次，详情写入详细信息
  「提示信息」行。随后 `hover` 与拖动 `move` 以不带 `id` 的 `mouse` 帧发送（分别约 20 ms /
  16 ms 合并，只保留最新坐标），down/up 带
  `id` 等待结果，按钮由客户端的 `Set` 追踪并可同时按下；Host 的 UHID 后端再把悬停以
  约 50 Hz 轮换到多只虚拟鼠标、拖动限制到约 20 Hz。`pointercancel`、失去捕获、切模式、
  关闭回控、切换画面/流、失焦/隐藏、收起面板、卸载或面板 WebSocket 断开时发送
  `release`/`disable` 并清理本地状态；切到触摸模式、关闭回控、切换画面/流、关闭面板、
  卸载或 WebSocket 断开时同时发送 `mouse disable` 销毁 UHID 设备。鼠标模式下鼠标后端
  一旦启用会保持到上述清理时机。鼠标模式在视口上拦截右键 `contextmenu` 与中键
  `mousedown` 默认动作，触摸模式保留浏览器默认。输入模式只影响面板指针事件，Agent
  工具与侧键映射不变。
- **其它面板操作**：`tap`/`swipe`/`scroll`/`key`/`text`/`input`/`wake`/`ime.get`/`ime.set`/
  `field.prepare`/`field.read`/`secure.get` 均经 `requestPanelOp()` 迁移；输入同步继续
  使用 revision + needResync 语义（`needResync` 通过 WS 错误帧的 `body` 传递）。
- **验证与压测（P4）**：`tools/panel-ws-test.mjs` 用真实 `createOps()` + `channel.js`
  加 mock 设备/scrcpy 控制通道覆盖：`secure/ime/field` 查询与慢 `field.prepare` 并发
  不互相阻塞；30 个连续 `input` revision、stale revision、`needResync` 冲突错误；
  180 KB 大文本成功同步，超过 256 KiB 的帧只断开该连接且新连接可正常工作；多连接
  共享输入会话；正常关闭、TCP 异常断开和 hold 在途断开都会补发 release；在 100 ms
  模拟 RTT（50 ms 单向延迟代理）下，20 个不带 id 的 move + release 约 103 ms 完成
  （逐帧等待响应约 2000 ms），服务端处理顺序仍为 hold → move×20 → release。
  另用真实 OnePlus 8T 通过本地 WebSocket 对 `secure.get`、`ime.get`、`field.read`
  做过只读验证；`control-test` 覆盖 UHID_CREATE/INPUT/DESTROY 帧编码，`ops-test` 用假
  UHID 控制通道覆盖 enable/hover/down/drag/up/disable 与 `/dev/uhid` 不可用时的 SDK
  回退。浏览器端仍建议按以下清单手动确认：重载插件并 Ctrl+F5 后 WS 返回 101、
  长按拖拽与 swipe 跟手、滚轮只驱动手机而主机页面不滚、虚拟键盘/捕获/输入条同步正常、
  断开后自动重连并回退 HTTP。`tools/control-test.mjs` 另校验 SCROLL 的 21 字节编码、
  小数/边界轴值和归一化坐标。

## 文件传输

侧栏「文件传输」按钮打开独立 `shell.overlay` 浮窗 `android-files`（order 93，
z-index 69，可拖动并记忆位置 `dsh-android-control-files-pos`）。关闭主面板、关闭浮窗
或成功切换活动设备都会关闭它；浮窗组件在 `filesOpen=false` 或主面板未就绪时中止所有
面板发起的 XHR/fetch 传输并清空队列。

### 传输引擎

`plugin/lib/files.js` 的 `FileTransferManager` 被 Agent 工具和 HTTP 路由共用：

- 每次操作开始时 `controller.resolve()` 并**固定 serial**；后续 `adb -s <serial> push/pull`
  与 `exec-out` 检查都带该序列号。切换活动设备不会改变进行中/排队任务的设备。
- 每台设备一条 FIFO（`DeviceQueue`），同一设备同一时刻只有一个传输；等待中的任务被
  取消会立即出队，运行中的通过 `AbortSignal` 杀掉 adb 子进程。传输**不占
  `controller.exclusive()`**，镜像采集、回控和输入继续工作。超时取
  `config.transferTimeoutMs`（默认 30 分钟），大小上限 `transferMaxBytes`（默认 2 GiB）。
- 路径：远程必须是绝对路径、不能含控制字符，先经本地别名替换和远程 `cd … && pwd -P`
  解析父目录真实路径，再要求结果位于 `fileRoots` 对应的真实根目录内；默认
  `/sdcard`（真实路径 `/storage/emulated/0`）与 `/data/local/tmp`。最终目标是符号
  链接或非普通文件时拒绝。浏览器文件名再做单段名校验（拒绝 `/`、`\`、`.`,`..`、
  控制字符、>255 字节）。
- **原子发布**：
  - 推送到手机：`adb push` 到目标目录的隐藏同级临时名 `.dsh-part-<hex>`，远程 stat
    核对字节数后用 `mv` 改名；`overwrite=false` 在改名脚本里再检查目标不存在，
    返回 `exists` 标记则报 409。失败/取消在 `finally` 里 `rm -f` 远程临时文件。
  - 拉取到工具目标：`adb pull` 到同目录隐藏临时名，校验大小后 `overwrite=true` 用
    `rename`，否则用 `link`（`EEXIST` → 409；不支持硬链接时回退 `copyFile` + `COPYFILE_EXCL`）
    再删除临时名。
  - 面板上传：请求体流式写入 `${stateDir}/transfers/upload-<uuid>.part`（先按
    `Content-Length` 预检上限，读取时再次计数），上传完再入队推送，`finally` 删除。
  - 面板下载：`pullToTemp` 入队 `adb pull` 到 `download-<uuid>.part`，校验后由路由流式
    `createReadStream → res`，`content-length`/`content-disposition`（UTF-8
    `filename*`）/`no-store`/`nosniff`；响应关闭或结束即删除。`transfers/` 目录 0700，
    文件 0600，首次使用时清空残留。
- 错误统一为 `FileTransferError(code, message)`，状态码映射：`INVALID_PATH` 400、
  `OUTSIDE_ROOTS` 403、`NOT_FOUND` 404、`NOT_FILE` 400、`ALREADY_EXISTS` 409、
  `TOO_LARGE` 413、`PERMISSION_DENIED` 403、`NO_SPACE` 507、`ABORTED` 499、
  `TIMEOUT` 504、`ADB_FAILED` 500。adb stderr 里的空间不足/权限/不存在等会被归类。
- 目录列表优先用一次 `exec-out` 内的 toybox `find -printf '%M|%s|%T@|%f\0'` 单进程
  批量输出 NUL 分隔记录（类型取 `%M` 首字符，`name` 可含 `|`/空格/Unicode/换行），
  避免每项启动两次 `stat` 进程：真机 `/sdcard` 154 项从约 13 s 降到约 0.12 s（预热）/
  0.22 s（首次）；旧版 toybox 不支持 `-printf` 时回退到 `find … -exec sh -c` + `stat`
  的兼容脚本。解析后按目录优先排序、最多 5000 项并标记 `truncated`；返回显示别名路径、
  `parent`、`roots` 与条目。配置根目录的真实路径按 serial 缓存 60 秒（`fileRoots` 配置
  变化即失效），减少每次列表的额外根路径解析。

### 面板 HTTP 路由

`plugin/lib/file-routes.js` 提供 handler，`index.js` 在 `installMirror` 作用域内注册：

| 路由 | 请求 | 响应 |
|---|---|---|
| `POST /android/files/list` | JSON `{path, includeHidden?}` | 目录列表 JSON |
| `POST /android/files/upload?dir=…&name=…&overwrite=0\|1` | 原始字节流 | JSON 结果或错误 |
| `POST /android/files/download` | JSON `{path}` | `application/octet-stream` 流 |

不用 multipart、不经过 256 KiB 的 panel WebSocket。上传/下载的取消依赖 HTTP 连接：
`res.on('close')` 在 `writableEnded` 为 false 时触发 `AbortSignal`，或 `req.on('aborted')`；
上传在预检失败或超限且请求体未读完时先返回 JSON 再关闭连接。路由仍只依赖 DSH carrier
的统一鉴权，不再自行 fence。

### 面板与工具

- 客户端文件浮窗用 XHR 上传（`upload.onprogress` 显示“上传到宿主 x%”，随后切到
  “写入手机…”），下载用 `fetch` + `ReadableStream`：支持 `showSaveFilePicker` 时
  先让用户选保存位置再流式写盘并显示进度/取消；否则收集为 `Blob` 触发浏览器下载，
  超过 256 MiB 拒绝并提示更换浏览器。上传 409 标为冲突，可逐项覆盖或跳过；成功刷新
  当前目录。拖放时若检测到目录条目则跳过并提示打包。
- **拖拽隔离**：DSH 会话输入框在 `document` 冒泡阶段监听文件拖放（`ui-attachment`），
  会把外部文件拖到页面任意位置都显示全页遮罩并附加到会话。文件浮窗打开时客户端在
  `document` **捕获阶段**注册 `dragenter`/`dragover`/`dragleave`/`drop` 监听并用
  `stopImmediatePropagation` 截住 `types` 含 `Files` 的外部拖拽：只有落在浮窗内的
  drag/drop 会更新高亮并交给 `enqueueUploads`，浮窗外的 drag/drop 事件一律阻止默认行为且忽略；浮窗关闭时移除监听，DSH 原有拖放行为恢复。`enqueueUploads` 通过 ref 取最新
  回调，避免事件监听器闭包住旧目录。`dataTransfer.items` 里的目录条目仍跳过并提示
  打包。
- `android_push_file` / `android_pull_file` / `android_list_files` 复用同一个管理器；
  本机路径通过 `workingDirectory.ensure(exec.agent)` 解析到 Session 工作目录，
  `realpath` 后必须仍在该目录内，覆盖默认 false（skill 要求先征得用户同意）。
  工具超时上限 1 小时，内部仍受 `transferTimeoutMs` 约束。

## 权限与配对

配对记录只建立设备身份（`deviceId` / 设备密钥 / Host 身份）与基础信任；scope 授权分成两个独立集合：
Host 设备记录里的 `HostGrantedScopes`（所有者通过 `/android/app/devices/update` 修改）与 helper
`PairedHost.localScopes`（App 内「管理本机权限」修改）。会话握手时 `hello.scopes` 是 helper 的本机
接受集合，Host 计算并发送 `hello-ack.scopes = HostGrantedScopes ∩ localScopes`，同时附带可选的
`hostScopes = HostGrantedScopes` 完整集合供 helper 展示“已批准但本机未接受 / 等待 DSH 授权”。

- `DeviceConnectionHub` 仍只接受交集，`package`/RPC/事件按有效 scope 校验；Host 单方面加权限不能
  绕过 helper 本地接受，helper 单方面加权限也不能绕过 Host 批准。
- Host `updateDevice` 修改 scope 只撤销票据与当前连接，不改 `deviceId`；helper 保存 localScopes 后
  通过 `RemoteDeviceService.refreshSession` 重连。两边的授权变化都无需重新配对。
- helper 的 `PairedHost` 不再要求 `localScopes` 是 `hostScopes` 的子集，只有首次配对激活时限制
  本机选择不超过邀请范围；Host 撤销某项 scope 后手机端保留本地接受记录，重新批准时可自动恢复。
- 新 scope 默认拒绝：新增 scope 只进入 `DeviceProtocol.SCOPES` / `DeviceCapabilities.SCOPES` 的
  支持列表，不写入已有 `localScopes` 或 Host 设备记录；必须两边分别启用。

## 状态与文件

| 路径 | 内容 |
|---|---|
| `~/.dsh/android-control/config.json` | 用户配置（可选） |
| `~/.dsh/android-control/state.json` | 最近端点、无线兜底结果、镜像首帧信息 |
| `~/.android/` | adb 密钥（与人工 adb 共用） |

## 设计取舍

- **只依赖 adb**：无 root、无端上进程；换机只改 vendor id / serial。
- **Agent 工具走 adb `input`，面板回控走 scrcpy 控制通道**：Agent 侧保持 adb
  简单可靠；面板回控优先 scrcpy 控制通道（毫秒级注入），没有流时回退 adb。
- **视频先 MJPEG、后 H.264**：MJPEG 零依赖、任何浏览器都能看，作为省流/手动切换路径保留；
  H.264 走 WebCodecs 换取帧率和跟手感。
- **归一化坐标**：比“相信帧尺寸元数据”更稳，踩过一次坑（ffmpeg 兜底没回填尺寸导致缩放为 1）。
- **路由放在 `ctx.inject` 作用域**：与 DSH 的服务启动顺序解耦。
- **文件传输选 `adb push/pull`**：不依赖 scrcpy 会话，无 root、无端上进程，二进制由
  adb 原生 sync 协议搬运；面板与工具共用同一套固定序列号/队列/原子落盘逻辑。不用
  scrcpy 拖放（必须先有控制会话）、`shell cat/base64`（编码与内存开销）或自写 sync
  协议（重复且易错）。
