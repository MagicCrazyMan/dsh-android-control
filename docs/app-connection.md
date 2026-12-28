# APP 连接模式：配对、设备通道与当前实现范围

> 状态：已在 KB2000（Android 14 / ColorOS）完成一轮真机验证：debug APK 安装、Shizuku（ADB shell）启动与授权、配对/所有者批准、常驻服务上线、截图、UI 树、点击、文本、应用启动、shell、H.264/H.265 scrcpy 视频、控制与 Opus 音频流、面板回控、剪贴板非空文本、APP 文件传输、息屏后台保持、Shizuku/手机重启恢复以及宿主撤销和重新配对均通过真实设备与公网入口验证。音频听感验证仍未完成。
>
> 包名：`com.magiccrazyman.dsh.androidcontrol`（debug 变体为 `com.magiccrazyman.dsh.androidcontrol.dev`）。早期内部试用包 `com.magiccrazyman.dsh.fieldhelper` / `.dev` 已停止使用；新旧包不共享应用数据、Shizuku 授权、无障碍状态、电池白名单或配对，安装新包前需卸载旧包并重新授权/配对。
>
> **安全警告**：不要连接不信任或来源不明的 DSH 服务。APP 连接在所有者批准且本机授予权限后，可读取屏幕、无障碍界面、输入文本、剪贴板和文件，并可能通过 shell 控制设备；不受信任的 DSH 服务会导致隐私泄露和设备被控制的风险。只连接你本人部署或明确信任的主机，并在提交配对前核对 HTTPS 地址与主机指纹。

## 设计边界

- DSH Host 是控制端与转发端；手机 helper App 是设备端代理。
- 手机只主动建立到 DSH 的 HTTPS/WSS 连接，不开放远程控制入站端口。
- App 不持有 DSH 浏览器 cookie、Basic Auth 凭据或启动 token，也不会成为 DSH Peer。设备接口由插件使用设备密钥与短期票据自行认证。
- 设备认证私钥在 Android Keystore 中生成，不导出；DSH 只保存设备公钥。DSH 的主机私钥保存在插件状态目录，用于向已配对设备证明主机身份。
- 不提供固定共享密码。配对使用 DSH 所有者创建的一次性邀请码、设备密钥证明和所有者再次批准。

## HTTP 接口

路径常量定义在 `plugin/lib/device-paths.js`。

### 所有者接口

以下接口保留 DSH 正常认证，并额外要求 `peer.principal.kind === 'owner'`；它们不是 Agent 工具。App 不调用这些接口。

| 方法与路径 | 用途 |
|---|---|
| `POST /android/app/pairing/invite` | 创建一次性邀请，body `{scopes, ttlMs?}`；返回邀请码（仅此一次）、范围、过期时间和 DSH 主机指纹 |
| `POST /android/app/pairing/cancel` | 取消尚未被认领的邀请 |
| `GET /android/app/pairing/pending` | 列出等待所有者处理的设备请求 |
| `POST /android/app/pairing/decide` | 批准或拒绝请求，body `{pendingId, approve, scopes?}`；批准后的 scope 不得超过邀请范围 |
| `GET /android/app/devices` | 列出有效设备授权及在线连接状态 |
| `POST /android/app/devices/update` | 改名或更新权限；修改权限会立即使现有会话和票据失效 |
| `POST /android/app/devices/revoke` | 撤销设备并关闭现有连接 |

### 设备接口

这些路由在 DSH 路由层使用匿名准入，但仍经过 DSH 的 Host/Origin 来源检查。插件在处理器内验证密钥证明、密钥所有权的签名或一次性票据。

| 方法与路径 | 认证 | 用途 |
|---|---|---|
| `GET /android/device/host` | 无（公钥与指纹不是秘密） | 获取 DSH 主机 ID、P-256 公钥（SPKI base64url）、指纹和协议版本 |
| `POST /android/device/pairing/claim` | 邀请码 + 设备签名 | 用一次性配对码提交设备公钥和声明 |
| `POST /android/device/pairing/status` | 设备签名 | 查询待批准请求状态；只读，不颁发权限 |
| `POST /android/device/session/challenge` | 设备 ID | 为已有授权的设备签发 60 秒挑战 |
| `POST /android/device/session` | 设备签名 | 用本次挑战换取 30 秒一次性 WebSocket 票据和主机身份证明 |
| `Upgrade /android/device/ws` | 一次性票据 | 建立设备通道；`Authorization: DSH-Device <ticket>`，不接受 URL 参数传票 |

配对码为 12 位 Crockford base32（60 位随机量），显示为 `XXXX-XXXX-XXXX`，5 分钟有效且只可使用一次。只保存查找摘要，不保存明文。认领失败、会话申请与 WebSocket 升级按来源限流，邀请和待批准请求数量有上限。

## 配对与会话流程

1. 所有者在 DSH 的“设置 → Android 设备”创建邀请，选择允许的最大能力范围。
2. 手机填写 DSH HTTPS 根地址和配对码。App 先读取主机公钥，核对主机 ID/指纹一致后显示给用户确认，再签名声明并提交：
   - `deviceId = base64url(SHA-256("dsh-android-device-id/v1\\0" + spkiBase64Url))`
   - 声明签名为 `claimSigningText`（见下）的 ECDSA-SHA256 DER 签名，编码为无填充 base64url。
3. DSH 只建立待批准请求；所有者核对手机公钥指纹后批准，并选择不超过邀请范围的能力。批准记录写入设备注册表后才生效。
4. 手机用带签名的只读状态请求取得批准结果。本机用户再选择愿意接受的能力子集，保存配对记录并启动常驻服务。最终能力是 DSH 批准与本机接受的交集。
5. 每次连接先申请挑战，再签名换取一次性票据。手机验证 DSH 主机用保存的主机私钥对本次 `sessionId` 和 `clientNonce` 的签名，随后才用票据建立 WSS。
6. 建立 WSS 后，设备发送 `hello`（协议版本、App 版本、本机接受的 scope、能力名）；Host 回 `hello-ack`，其中 scope 是 Host 会话授权与本机接受范围的交集。双方都在各自边界再检查 scope。

协议版本当前为 `1`；P-256 公钥为 X.509 SubjectPublicKeyInfo，签名为 SHA-256 ECDSA ASN.1 DER，二进制字段为无填充 base64url。

### 规范化签名文本

字段以 `\n` 连接，首行为域分隔字符串：

```text
dsh-android-device-claim/v1
<hostId>
<normalized code>
<deviceId>
<spki base64url>
<protocolVersion>

dsh-android-device-pair-status/v1
<pendingId>
<deviceId>
<hostId>

dsh-android-device-session/v1
<challengeId>
<nonce>
<deviceId>
<hostId>
<clientNonce>
<protocolVersion>

dsh-android-device-accept/v1
<hostId>
<deviceId>
<sessionId>
<clientNonce>
<protocolVersion>
```

Node 实现在 `plugin/lib/device-auth.js`，Java 实现在
`helper/src/.../remote/DeviceProtocol.java`。`tools/device-protocol-interop-test.mjs`
会在两个方向交叉校验签名、规范化文本、设备/主机 ID 和指纹。

## 设备 WebSocket 消息

文本帧为 JSON。二进制帧仅用于**一个有上限的 RPC 二进制结果**（目前是截图），不承载离线队列或连续视频。

```json
{"type":"hello","protocolVersion":1,"appVersion":"0.2.0-dev","scopes":["input"],"capabilities":["input.tap","input.wake"]}
{"type":"hello-ack","protocolVersion":1,"hostId":"...","sessionId":"...","deviceId":"...","scopes":["input"],"heartbeatMs":20000,"serverTime":0}
{"type":"rpc","id":"...","method":"input.tap","params":{"x":100,"y":200},"timeoutMs":10000}
{"type":"result","id":"...","ok":true,"result":{}}
{"type":"result","id":"...","ok":false,"error":{"code":"scope-denied","message":"..."}}
{"type":"error","code":"no-scopes","message":"..."}
```

- Host 每 20 秒发送 WebSocket ping；OkHttp 自动 pong。连续无响应时 Host 断开。
- 同一设备的新连接替换旧连接（close code 4001）。授权撤销或权限变化关闭连接（4003）。
- Host 不缓存离线命令；离线时请求直接失败。RPC 有超时与结果大小限制，当前跨任务序列化执行。
- 设备在每次操作上再次检查有效 scope、参数类型和截止时间。

### 有界二进制结果

设备**先**发送该 RPC 的二进制分块，**再**发送引用它的 JSON `result`。每条二进制 WebSocket 消息格式为：

```text
0..3    ASCII "DSB1"
4..7    streamId (uint32, big endian, > 0)
8..11   sequence (uint32, 从 0 递增)
12      flags（bit 0 = 最后一块，其他位必须为 0）
13..    chunk bytes（每块最多 64 KiB）
```

对应的 JSON 结果带 `binary: {streamId, length, mediaType, sha256}`，sha256 为组装后字节的 base64url 摘要。Host 要求序号连续、恰好一个 final 块、长度不超过 16 MiB、总缓冲不超过 32 MiB、SHA-256 匹配；不满足就拒绝该请求，序号/标志/魔数协议错误则直接关闭连接（4008）。成功时二进制字节作为 `binaryData` 附加在 RPC 结果上，`binary` 描述字段被移除。

设备先发送分块再发 result 的原因：Host 在单线程处理同一连接上的 WebSocket 帧，收到 result 时二进制已经完整可消费，不需要让帧与 `rpc.id` 关联。当前只在 Host 侧拥有一个结果收集器；不支持设备主动推送无界流、断点续传或未压缩的大文件。

## 当前 APP 操作与 scope

当前仅实现以下操作；未实现的操作不会出现在 `hello` 的能力列表中，Host 侧也会明确拒绝。

| scope | 方法 | 说明 |
|---|---|---|
| 无需 scope | `device.status` | 返回型号、Android 版本、Shizuku shell 是否可用及能力列表 |
| `observe` | `apps.list` | 列出第三方/全部应用包名 |
| `observe` | `apps.current` | 读取当前焦点窗口 |
| `observe` | `screen.capture` | 通过 Shizuku shell 用户执行 `screencap -p`，以有界二进制结果返回 PNG |
| `observe` | `screen.mirror` | Host 在 MJPEG 图片流开始/结束时发送 `{active:true|false}`；helper 据此显示/关闭「DSH 图片流进行中」常驻通知（能力名 `screen.mirror`，旧 helper 未上报时 Host 跳过） |
| `observe` | `ui.tree` | 从本 App 的无障碍服务读取当前活动窗口的紧凑界面树；需要用户已启用无障碍服务，密码框文本不返回 |
| `observe` | `device.size` | 通过 `wm size` 解析物理/覆盖显示尺寸，供面板归一化坐标与截图流使用 |
| `input` | `input.tap` | 通过 Shizuku shell 执行 `input tap` |
| `input` | `input.swipe` | 通过 Shizuku shell 执行 `input swipe` |
| `input` | `input.key` | 通过 Shizuku shell 执行 `input keyevent` |
| `input` | `input.text` | 有 ADBKeyboard 时使用 `ADB_INPUT_B64` 广播支持 Unicode；否则只接受 ASCII `input text` |
| `input` | `input.wake` | 唤醒屏幕并尝试关闭非安全键盘锁；报告是否仍锁定。不会绕过安全锁屏。Host 在截图等动作前也会调用，设备允许 `observe` 或 `input` 任一会话 scope |
| `input` | `apps.launch` / `apps.stop` | 启动或强制停止应用 |
| `input` | `screen.wake` / `screen.sleep` / `screen.unlock` | 屏幕唤醒、休眠和非安全解锁 |
| `input` | `screen.stayAwake` / `screen.brightness` | 调整“充电时保持唤醒”和显示亮度，并报告 ROM 是否实际接受 |
| `input` | `screen.headless` / `screen.restore` | 通过降低亮度进入/恢复保持画面合成的 headless 模式 |
| `observe` + `input` | `scrcpy.start` / `scrcpy.stop` | 在 Shizuku UserService 中启动/停止随 APK 打包的 scrcpy-server 5.0.1；支持 H.264/H.265 视频、Opus 音频（Android 10+，能力名 `scrcpy.audio`）和控制；检测到 HEVC 编码器时上报 `scrcpy.h265` |
| `files` | `files.realpath` / `files.stat` / `files.list` | 解析目录真实路径、查询路径类型/大小/时间、列出目录项；不跟随最终符号链接。`files.list` 单次最多返回 500 项并带 `truncated` |
| `files` | `files.read` | 以二进制结果返回指定文件范围，单次 RPC 最多 4 MiB；只允许普通文件且不跟随符号链接 |
| `files` | `files.writeChunk` / `files.rename` / `files.delete` | 按偏移写入分块（每块最多 160 KiB，第一块截断创建）、发布改名与清理暂存路径；由 Host 先做根目录与符号链接校验 |
| `shell` | `shell.exec` | 通过 `/system/bin/sh -c` 执行命令，必须显式授予 `shell` |

`android_screenshot`、`android_ui`、`android_text`、`android_app` 和 `android_screen` 已接入上述 APP 操作；截图结果中的 `source` 为 `"app"`。APP 模式下的 `android_ui` 只读取当前活动窗口，节点过滤/截断规则与 adb 路径一致，但可读范围取决于目标 App 暴露的无障碍节点；无障碍服务未启用时返回明确错误，不占用 UiAutomation。APP 模式下暂时拿不到 `windowInfo`，因此截图结果的前台应用和 FLAG_SECURE 提示可能为空/false，不能据此判断界面未被保护。

### 手机端操作提示

helper 会在 APP 模式下向手机用户提示 DSH 正在触发的行为，adb 传输不经过 helper：

- 一次性操作（`screen.capture` 截图、`ui.tree`、`apps.list`、`apps.launch`/`apps.stop`、
  `shell.exec`、`files.list`/`files.read`/`files.writeChunk`、`screen.wake`/`screen.sleep`/
  `screen.unlock`/`screen.stayAwake`/`screen.brightness`/`screen.headless`/`screen.restore`）
  显示短暂 Toast；`ui.tree` 后紧跟的 `apps.current` 不重复提示。
- 持续性流显示通知中心常驻通知：`scrcpy.start` 到 `scrcpy.stop`（含面板视频流与
  `android_stream` 无头缓冲流）显示「DSH 视频流进行中」，附编码/分辨率/帧率/音频信息；
  图片流由 Host 在 MJPEG 订阅建立与结束时调用 `screen.mirror` 显示/清除「DSH 图片流进行中」。
  服务暂停、解除配对或会话清理时清除所有流提醒。旧版 Host 未发送 `screen.mirror` 时，
  helper 会把 1 秒内连续 3 次及以上的 `screen.capture` 推断为图片流，并在 3 秒无截图后自动清除。
- 回控与内部查询保持静默：`input.tap`/`input.swipe`/`input.key`/`input.text`、scrcpy
  `control` 流、自动 `input.wake`、`device.status`/`device.size`、`files.realpath`/
  `files.stat` 以及上传分块后的 `files.rename`/`files.delete` 不显示 Toast 或常驻通知。

常驻通知使用 helper 的 `dsh_activity` 低重要性通知渠道，需要 `POST_NOTIFICATIONS`
权限（Android 13+ 在启用常驻服务时请求）；未授予权限时 Toast 仍可显示，常驻通知不显示。

面板在 APP 设备上优先使用 scrcpy 视频流：`/android/info` 返回 `transport:"app"`，
并在设备上报 `scrcpy.h264` 且当前会话同时具备 `observe`、`input` scope 时返回
`videoStreamAvailable:true`；设备上报 `scrcpy.h265` 时 `hevcHardwareEncoder:true`，浏览器可沿用既有
HEVC 协商选择 H.265（仍取决于浏览器自身的 HEVC 解码能力）。Android 10+ 且设备上报
`scrcpy.audio` 时同时返回 `audioCaptureSupported:true`。
Host 通过 `scrcpy.start` 让 UserService 启动内置 scrcpy-server（`/system/bin/app_process`，
shell 身份），UserService 在 `127.0.0.1` 临时监听回环端口并桥接到 scrcpy 的抽象 socket；
App 只连接该回环端口，把视频/音频/控制字节经已认证的 WSS 用 `DSB2` 双向帧转发。开启声音时
额外连接 scrcpy 的音频 socket 并请求 `audio_codec=opus audio_source=output`（48 kHz 双声道），
`/android/live.ws?codec=h264&audio=opus` 对应返回 `audio-meta` 与 `audio-packet`。面板的
H.264 帧、点击/拖拽/滚动/鼠标/剪贴板沿用现有 scrcpy 协议；此时面板响应 `via:"scrcpy"`。
视频（H.264 或 H.265）与音频需要观察、控制两个 scope，`scrcpy.start` 在设备端再次校验编解码器与参数。

如果设备未上报 `scrcpy.h264`（旧版 helper）、Shizuku 不可用或 scope 不足，`/android/info`
返回 `videoStreamAvailable:false`、`imageStreamAvailable:true`；浏览器不会自动切换到
MJPEG，视频流失败时停留并提示「视频流失败」，可手动切换到 MJPEG 截图图片流。图片流
模式下点击、长按（用同点滑动模拟）、滑动和无修饰键按键走 APP 的 `input.*`
操作（`via:"app"`）；带修饰键的按键组合、拖拽的 `hold`/`move`/`release`、滚轮和原生鼠标/
触摸控制不支持。剪贴板读写路由复用 scrcpy 控制通道；非空文本写入、读回与滑动/滚轮控制
已在真实验证中通过（见下方记录）。未迁移的操作在 APP 设备上会明确报错，不会回退到其他设备。

`files` scope 下支持 APP 文件传输：Host 继续在配置的根目录（默认 `/sdcard`、
`/data/local/tmp`）内解析路径、校验最终符号链接并排队串行执行；读取按每次最多 4 MiB 的
二进制 RPC 分块写回宿主机暂存文件，上传按每块最多 160 KiB 的 base64 RPC 写到目标同目录的
`.dsh-part-*` 暂存文件，校验大小后再原子改名发布（`overwrite=false` 时拒绝已存在目标）。
设备端 UserService 使用 `O_NOFOLLOW` 和普通文件类型检查，不跟随最终符号链接；目录列表来自
`lstat`，单次最多 500 项，超出时返回 `truncated:true`。APP 文件传输沿用同一套
`android_list_files` / `android_push_file` / `android_pull_file` 工具和面板 `/android/files/*`
路由；当前没有断点续传，失败时的 `.dsh-part-*` 暂存文件按尽力清理处理。启用此功能需要在
DSH 批准和手机本机接受时都包含 `files` scope。

Shizuku 通过官方 `UserService` 启动 shell 身份进程（UID 2000）。当前 Shizuku API 13.1.5 已移除旧的 `newProcess` 接口；UserService 是官方支持的替代。使用 root 身份启动的 Shizuku 会被 App 拒绝，不会借道获得 root。每个命令是短生命周期进程，有超时、输出上限与截断标记；App 销毁服务时解绑。

真机恢复注意：Shizuku 进程被重启或手机重启后，Shizuku 不会自动恢复（无 root 时需按 Shizuku App 提供的 ADB 命令重新运行 `/data/app/.../lib/arm64/libshizuku.so`）。此时即使用户重新启动 Shizuku 服务，已经运行过的助手 App 进程可能仍持有旧 binder，表现为会话在线但 shell/文件等调用失败；需要强制停止并重新打开助手 App 后再点“启用并连接”。强制停止助手 App 也会使 ColorOS 关闭开发版无障碍服务，重新打开后需在系统设置中重新启用。UserService 进程在运行中被杀时，修复后的 App 会在下一次调用自动重新绑定，无需重启 App。Android 的强制停止状态不允许应用自行后台拉起，因此该场景只能由用户重新打开助手并手动启用，不应期待自动恢复。

截图由 UserService 中的 `screencap -p` 产生 PNG，经 256 KiB 的 Binder 分块读入 App 进程，并且只在 UserService/App 内保留到本次请求结束（UserService 关闭时清零数组）。这样避免单个 Binder 事务装不下整张图，也避免把截图写到共享存储。截图仍受锁屏和 `FLAG_SECURE` 限制。

## Host 侧设备选择

- 设备串行为 `app:<deviceId>`，与其他 adb serial 一样通过 `/android/select` 或
  `android_connect` 的 `select` 动作选择；`list` 会返回 `appDevices`。
- 切换设备面板、加载/选择设备卡片的 APP 分组标题与条目使用配对面板中填写的显示名称
  （缺省时回退为 `app:<deviceId>`），不直接展示 `app:` 开头的内部设备 ID；选择请求与
  工具调用仍使用 `app:<deviceId>` 作为串行标识。
- 已选中的 APP 设备离线或被撤销时，所有相关调用失败，不自动回落到 adb 设备。
- 重新选择 adb serial 会清除 `appDeviceId`。最后一次 adb serial 仍被保留，便于切回。
- APP 远程控制面板默认可启动内置 scrcpy-server 的 H.264/H.265 视频流、Opus 音频流和 scrcpy 控制通道；无 scrcpy 能力时视频流失败提示后可手动切换到 MJPEG 图片流，并使用基础 APP 输入操作。音频听感验证仍待完成。

## 安全存储与撤销

- App：设备认证私钥在 Android Keystore（P-256，签名用途）；配对记录用单独的 Keystore AES-256-GCM 密钥加密后存入应用私有 SharedPreferences。关闭备份，不使用明文 cleartext。
- DSH：主机私钥与设备注册表位于 `${DSH_HOME}/android-control/`，文件权限 0600；注册表只含公钥、能力、元数据和审计事件。结构化注册表损坏或主机密钥损坏时，APP 设备平面拒绝启动，但 adb 功能继续。
- 会话票据、挑战和待批准请求只存在 Host 进程内存；DSH 重启后手机重新认证即可，无需重新配对。
- 权限收紧、重新批准或撤销会立即清除相关挑战/票据并关闭连接。App 本机解除配对会删除 Keystore 设备密钥、清除本地记录，并同步停止进程内会话。
- 审计日志只记录事件、ID、scope 与时间等元数据，不记录配对码、签名、票据、输入文本或屏幕内容。

## 部署状态

1. DSH 必须通过手机可访问的 HTTPS 根地址暴露，且该主机名在 DSH 的 trusted hosts 与公网地址配置中；App 只接受 HTTPS 根地址，不接受路径前缀。当前部署为 `https://cn2.magiccrazyman.club:6443`。
2. Nginx 公网入口对全站启用 Basic Auth；模板现已仅对以下精确路径关闭 Basic Auth，并保留 DSH 自身的 Host/Origin 检查和其他路径的保护：
   `/android/device/host`、`/android/device/pairing/claim`、`/android/device/pairing/status`、
   `/android/device/session/challenge`、`/android/device/session`、`/android/device/ws`。
   这些路径还设置了每来源 60 次/分钟、突发 20 的 Nginx 限速、仅允许 GET/POST 和 64k 请求体上限；`/android/app/*` 所有者接口仍要求 Basic Auth。
3. DSH 仍负责所有者页面的认证和 owner 权限校验；不要把 `/android/app/*` 加入匿名路径。
4. 上述 Nginx 模板已同步到 HomeServer 工作副本和线上项目，并经用户授权重启 `nginx_dsh` 后用公网请求验证：`/android/device/host` 返回 200，`/` 和 `/android/app/devices` 仍返回 401。插件已通过插件管理器重载。后续模板变更仍需用户确认后重启 Nginx，不能自动重启。

## 真机验证记录与待办（KB2000）

已验证：

- 安装 debug 包 `dsh-field-helper-debug.apk`（`.dev` 包名，不覆盖正式字段助手）；ColorOS 首次安装需要用户完成未验证应用风险确认和安全验证滑块，后续覆盖安装无需重复确认。
- 通过电脑 adb 启动 Shizuku，并在系统/Shizuku 弹窗中授予“始终允许”；App 检测为 ADB shell 身份（非 root）。
- 真机通过公网 HTTPS 提交配对声明；所有者接口看到待批准设备后批准；手机本机勾选观察/控制/Shell 并启动常驻服务，WebSocket 上线。测试中曾发现 hello 能力名 `screen.stayAwake` 因驼峰字符被 Host 拒绝；已修正能力名校验并加入回归测试。
- `android_screenshot` 经 Shizuku UserService 抓取 PNG 并通过分块二进制结果返回（`source: "app"`）。
- `android_shell` 返回 `uid=2000(shell)`；`android_app list/launch` 正常；`android_key home`、`android_tap` 和中文 `android_text`（ADBKeyboard，`clear: true`）均通过 APP 通道成功，随后测试时临时切换的输入法已恢复为 Gboard Pinyin。
- 对 `.dev` 无障碍服务在系统设置中完成手动启用；`android_ui` 返回完整节点树，`android_tap(element:"n12")` 使用元素中心成功点击。dev 包不会启动会与正式字段助手冲突的旧 17321 本地服务。
- 切到后台（HOME）后，ColorOS `OplusHansManager` 曾在约 10 秒后冻结进程；将 `.dev` 包加入设备电池优化白名单（`cmd deviceidle whitelist +...`）后，后台保持在线 15 秒以上且可从桌面通过 APP 通道截图。该白名单是设备端配置，不属于 APK 权限，新设备/重装后需重新确认。
- 用户所有者侧的配对/批准流程通过插件所有者 HTTP 接口验证；DSH 设置页的浏览器视觉与点击流程尚未由本会话实际操作验证。
- APP 设备的 `/android/info` 已验证返回 200（`transport:"app"`、1080×2400、`imageStreamAvailable:true`），`/android/live.mjpg` 可取出完整 JPEG 帧；面板的 `tap`、`swipe`、`key` 已验证走 `via:"app"`。
- 新 helper 上报 `scrcpy.h264` 后，`/android/info` 返回 `videoStreamAvailable:true`、1080×2400（设备宽度）与 `hevcHardwareEncoder:false`。`android_stream` 通过 APP 桥启动 H.264 流（`avc1.42800a`，486×1080，首帧约 1 秒内到达），`android_screenshot` 使用 `source:"buffer"`；`/android/live.ws` 可收到连续帧，期间 `/android/tap` 返回 `via:"scrcpy"`（约 40 ms）。停止流后手机上没有残留 scrcpy 进程，App 仍在线。
- helper 上报 `scrcpy.audio` 后，`/android/info` 返回 `audioCaptureSupported:true`；`/android/live.ws?codec=h264&audio=opus` 收到 `audio-meta`（`opus`、48000 Hz、2 声道）和连续 Opus 音频包（8 秒内 347 个音频包，无 `audio-error`）。该轮只验证了音频流与包路径，未做可听声音/非静音内容的听感确认，测试后媒体音量已恢复为原值。
- helper 上报 `scrcpy.h265` 后，`/android/info` 返回 `hevcHardwareEncoder:true` 与 `audioCaptureSupported:true`；`/android/live.ws?codec=h265` 收到 `hvc1.1.6.L120.B0`、486×1080、带 hvcC 配置描述的 HEVC 帧（3 个包、73,700 字节），期间 `/android/tap` 返回 `via:"scrcpy"`。`/android/live.ws?codec=h265&audio=opus` 同时收到 H.265 视频帧与 Opus 音频包（80 个视频包、354 个音频包，无 `audio-error`）；停止流后无残留 scrcpy 进程。
- 将 App 切到后台并关闭屏幕后，连续 3 分钟（12 次每 15 秒检查）APP 会话保持同一 `sessionId` 在线。
- 通过 `android_screen sleep` 关闭屏幕 10 秒后 APP 会话仍在线，随后 `android_screen wake` 可立即通过 APP 截图（`locked:false`）。另在真机杀掉 UserService 进程后，下一次 `android_shell` 调用会自动重新绑定并返回 `uid=2000(shell)`，无需重启 App。
- 真机杀掉 Shizuku server 后，通过 Shizuku UI 给出的 `adb shell /data/app/.../lib/arm64/libshizuku.so` 命令可重新启动服务；助手 App 需要强制停止并重开一次才能重新拿到 binder，之后 shell 恢复。手机重启后 Shizuku 也不会自动启动，按同样命令启动服务、重启助手 App 并点“启用并连接”后恢复在线；无障碍、shell、`ui.tree`、`files.list` 与 `scrcpy.audio` 均重新可用。
- 宿主撤销在线设备后，设备立即从 `/android/app/devices` 消失，`/android/info` 返回 500
  （设备不再配对/授权已撤销），App 显示“配对已被 DSH 撤销”并停止连接；在本机解除配对后
  重新创建邀请、提交、所有者批准并勾选四个 scope，可恢复在线并重新选择新设备串行。过期配对码
  提交会明确提示“配对码无效，或邀请已被使用/已过期”。真机测试中重新配对后已确认
  `ui.tree`、`files.list`、`scrcpy.audio` 能力与 `android_shell` 正常。
- 真机通过面板视频流写入剪贴板文本 `DSH-APP-CLIPBOARD-TEST-2026`（27 字节）并读回一致，
  随后 `/android/swipe` 与 `/android/scroll` 均返回 `via:"scrcpy"`。测试前剪贴板读取为
  422（空/不可读），测试后手机剪贴板保留了这段测试文本，未执行清空；滚动/滑动仅为控制
  通道写入验证，未逐项检查 UI 视觉效果。
- 重新配对并同时授予 `observe,input,files,shell` 后，`android_list_files` 通过 APP 列出
  `/sdcard/Download`（127 项），面板 `/android/files/list` 同样返回 `transport:"app"`。
  `android_push_file`/`android_pull_file` 完成 500 KiB、6 MiB、空文件的往返并校验 SHA-256/MD5
  一致；重复上传不覆盖时被拒绝，`overwrite:true` 覆盖后内容正确；手机端无残留 `.dsh-part-*`。
- 手机端操作提示已在 KB2000（Android 14 / ColorOS）的 debug 包上验证：一次性操作 Toast
  正常显示；视频流常驻通知（`dsh_activity` 渠道、`H.264 · 1080p · 15fps · 含音频，停止后
  自动消失`）与图片流常驻通知可分别在开始/停止时添加与清除。

待验证/待完成：

- ColorOS 上更长时间的后台保持，以及关闭电池优化白名单后的断连行为。
- 错误配对码的穷举/限速响应与更严格的撤销后审计记录检查。
- scrcpy 音频听感/非静音内容、拖拽/长按移动与鼠标模式的真机验证，以及旧 helper 无 `scrcpy.h264` 时的视频流失败提示与手动 MJPEG 图片流回归。
- 正式签名发布：GitHub Actions 发布 workflow 与校验脚本已就绪（见 [docs/release.md](release.md)）；仍需在仓库添加签名/npm secrets 后执行首次 `helper-v*` 与 `v*` 发布。当前手机仍使用 debug 签名与 `.dev` 包名。
- 新版 helper 与新版 Host 的 `screen.mirror` 配对端到端回归（官方签名 helper 需通过发布 workflow 构建后覆盖安装）。
