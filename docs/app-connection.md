# APP 连接模式：配对、设备通道与当前实现范围

> 状态：已在 KB2000（Android 14 / ColorOS）完成一轮真机验证：debug APK 安装、Shizuku（ADB shell）启动与授权、配对/所有者批准、常驻服务上线、截图、UI 树、点击、文本、应用启动、shell、H.264/H.265 scrcpy 视频、控制与 Opus 音频流、面板回控、剪贴板非空文本、APP 文件传输、息屏后台保持、Shizuku/手机重启恢复以及宿主撤销和重新配对均通过真实设备与公网入口验证。音频听感验证仍未完成。
>
> **最新能力分层**：APP 模式已改为原生优先、Shizuku 可选，详见下文“当前 APP 操作与 scope”。
>
> 包名：`com.magiccrazyman.dsh.androidcontrol`（debug 变体为 `com.magiccrazyman.dsh.androidcontrol.dev`）。早期内部试用包 `com.magiccrazyman.dsh.fieldhelper` / `.dev` 已停止使用；新旧包不共享应用数据、Shizuku 授权、无障碍状态、电池白名单或配对，安装新包前需卸载旧包并重新授权/配对。
>
> **安全警告**：不要连接不信任或来源不明的 DSH 服务。APP 连接在所有者批准且本机授予权限后，可读取屏幕、无障碍界面、输入文本、剪贴板、文件和手机位置，并可能通过 shell 控制设备；不受信任的 DSH 服务会导致隐私泄露和设备被控制的风险。只连接你本人部署或明确信任的主机，并在提交配对前核对 HTTPS 地址与主机指纹。

## 设计边界

- DSH Host 是控制端与转发端；手机 helper App 是设备端代理。
- 手机只主动建立到 DSH 的 HTTPS/WSS 连接，不开放远程控制入站端口。
- 没有公网域名的 DSH（含桌面端）可以由插件开启**可选的独立 HTTPS 设备监听**：所有权者显式配置明确的网卡地址、端口和自签/私有 CA 证书；监听器只提供本文件的设备接口，不提供 DSH Web 页面或所有者接口。默认关闭，强制 HTTPS，拒绝 `0.0.0.0` / `::` 等通配地址。
- App 不持有 DSH 浏览器 cookie、Basic Auth 凭据或启动 token，也不会成为 DSH Peer。设备接口由插件使用设备密钥与短期票据自行认证。
- 设备认证私钥在 Android Keystore 中生成，不导出；DSH 只保存设备公钥。DSH 的主机私钥保存在插件状态目录，用于向已配对设备证明主机身份。
- 不提供固定共享密码。配对使用 DSH 所有者创建的一次性邀请码、设备密钥证明和所有者再次批准。

## 独立 HTTPS 设备监听（无公网域名 / 桌面端 DSH）

现有公网域名 + 反向代理部署继续按后文“部署状态”使用；没有公网域名时，可由 DSH 所有者在插件配置页启用独立监听。它直接由 DSH Host 进程打开 HTTPS 端口，不经 Nginx 或 DSH 自带 Web 服务器。

### 配置与界面

- 配置位于 `dsh-android-control` → `android-control` 插件配置行（`plugins.row.config` 自定义页面），字段均热生效：
  - `listenerEnabled`：默认 `false`，首次安装与既有安装都默认关闭；
  - `listeners`：`{ address, port }` 列表，最多 16 项；`address` 必须是 IPv4/IPv6 字面量，拒绝 `0.0.0.0`、`::`、IPv4 映射 IPv6、链路本地 IPv6、主机名、端口 0 与重复的地址+端口；
  - `tlsCertPath` / `tlsKeyPath`：PEM 证书链与私钥的**绝对路径**。私钥内容不进入插件配置、浏览器、状态接口或日志；POSIX 上私钥文件权限必须为 `0600`（存在 group/other 位时拒绝启动）。
- 所有监听地址共用同一份证书/私钥，证书的 IP SAN 必须覆盖每个绑定地址；不生成 `0.0.0.0` 监听。
- “设置 → Android 设备”页和插件配置页显示监听状态、逐监听器错误、连接地址、证书 SAN/有效期、**TLS 证书 DER SHA-256 指纹**（与 `openssl x509 -noout -fingerprint -sha256` 对应）和**服务器证书公钥指纹（SPKI SHA-256）**，并可复制后两者；提供“刷新状态”和“重新加载证书/重试监听”操作。
- 所有者接口（保留 DSH 正常认证并额外要求 owner）：`GET /android/app/listener`、`POST /android/app/listener/reload`。它们只注册在 DSH 主服务器上，确保独立监听器上的 `/android/app/*` 全部 404。

### 证书要求与生成示例

证书必须是有效的 PEM X.509 证书链（首张为叶证书），私钥为无口令 PEM（PKCS#8/PKCS#1），两者匹配；拒绝过期或尚未生效的证书、RSA<2048、非 P-256/P-384/P-521 的 EC 密钥、通配符 DNS SAN 和没有 DNS/IP SAN 的证书。支持自签证书、自建 CA 签发的证书；不支持带口令私钥，需自行转换为无口令 PEM。

```bash
mkdir -p ~/.dsh/android-control
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout ~/.dsh/android-control/listener-key.pem \
  -out ~/.dsh/android-control/listener-cert.pem -days 825 \
  -subj "/CN=DSH Android Device Listener" \
  -addext "subjectAltName=IP:192.168.1.5,IP:100.64.0.10" \
  -addext "extendedKeyUsage=serverAuth"
chmod 600 ~/.dsh/android-control/listener-key.pem
```

把实际要监听的每个网卡地址写进 `subjectAltName`（IPv6 同样用 `IP:`）；如果手机通过某个私有 DNS 名称访问，也要把该精确名称加入 DNS SAN。自签证书和私钥由用户自行生成、保管与续期，插件不会自动签发或续期。

### 监听边界与限制

- 只挂载六个匿名设备接口：`/android/device/host`、`/android/device/pairing/claim`、`/android/device/pairing/status`、`/android/device/session/challenge`、`/android/device/session`、`/android/device/ws`。未知路径、`/android/app/*`、面板接口和 DSH Web 页面返回 404；没有 HTTP 明文监听或自动跳转。
- 请求栅栏与 DSH 主服务器一致并针对监听器收紧：`Host` 的主机名/IP 必须出现在当前叶证书 SAN 中且端口等于实际监听端口；`Origin` 若存在必须是同一个 `https://` authority；拒绝 `Sec-Fetch-Site: cross-site`；不信任 `X-Forwarded-For`，限流来源取 `socket.remoteAddress`。
- TLS 至少 1.2，仅 HTTP/1.1 + WebSocket。设置 TLS 握手超时、请求头/请求体限制、每来源请求速率（240 次/分钟）、每 IP 并发连接（32）与总并发连接（256）上限；沿用设备路由的 16 KiB 请求体上限和配对/票据/WS 升级的每来源限流。
- 绑定失败会逐监听器报告：`EADDRNOTAVAIL`/`ENODEV` 等地址暂不可用按退避重试（应对休眠、网卡切换）；`EADDRINUSE`/`EACCES` 不自动重试，等待配置变更或“重新加载”。插件配置更新/重载时重新读取证书：地址和端口集合不变时用 TLS `setSecureContext` 原地更新证书并保留现有连接；需要重绑时关闭受影响的监听器，手机自动重连。新配置无效时保留正在工作的监听器并报告错误。
- 该监听器不提供 Basic Auth 或 DSH 会话认证等外层保护。推荐只绑定局域网、Tailscale 或 VPN 地址并用主机防火墙限制来源；直接绑定公网地址会失去反向代理的 DDoS/边缘防护，需自行承担风险并做好端口/防火墙策略。

### Helper 证书公钥指纹固定与配对

- Helper 的“APP 远程连接”配对区新增可选单行输入“服务器证书公钥指纹（可选，64 位十六进制 SHA-256）”。它固定的是叶证书 **SPKI 的 SHA-256**（与 DSH 设置页显示一致）；也接受冒号/空格/连字符分隔，内部规范化为 64 位小写十六进制。留空时完全沿用现有系统 CA 校验，公网证书流程不变；**不提供** trust-all、忽略主机名校验或自动信任用户安装 CA 的选项。
- 配置了指纹时，Helper 对配对、状态轮询、挑战、票据和 WebSocket 全部使用同一个 pin：TLS 握手只信任该叶证书公钥（不要求系统链信任），同时检查证书有效期、若存在 EKU 则必须包含 `serverAuth`，并继续使用 OkHttp/Android 默认严格主机名校验（因此证书 SAN 必须匹配填写的 IP/域名）。pin 不匹配时在发送配对码前就失败并给出明确提示。
- 配对前确认对话框会显示：地址、TLS 证书 DER SHA-256、证书公钥 SPKI SHA-256、证书主题/SAN/有效期、DSH 主机身份公钥指纹；用户必须勾选“我已核对服务器证书与 DSH 主机指纹和 DSH 设置页一致”后才能提交配对请求。提交后仍需 DSH 所有者批准，所有者页继续核对设备公钥指纹；两条指纹（TLS 证书 pin 与 DSH 主机 P-256 身份指纹）是独立的两层，不能互相替代。
- pin 与 `PendingPairing` / `PairedHost` 一起经 Android Keystore AES-GCM 加密保存。旧记录缺少该字段按“未固定、系统信任”加载；字段存在但格式非法时视为记录损坏并失败关闭，不静默降级为系统信任。配对后指纹只读显示；更换证书密钥（SPKI 变化）需要先解除配对再重新配对并核对新指纹，同密钥续期证书不需要改 Helper。
- 运行期若服务器证书公钥变化/不匹配或证书失效，Helper 进入终止性 `CONFIG_ERROR` 并提示解除配对后重新配对，不无限重试；普通网络/TLS 握手错误仍按原有退避重试。
- 已配对设备与公网入口流程不受影响；旧版 Helper 没有 pin 功能，访问自签监听器会按系统信任失败（这是预期，不能用“忽略证书错误”绕过）。设备协议版本仍为 1，服务端协议与配对码/主机身份证明逻辑没有变化。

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
| `GET /android/app/notification-rules` | 列出通知规则、配对设备、可绑定的启用中 Schedule 任务及运行状态；不返回通知正文 |
| `POST /android/app/notification-rules/create` | 创建设备通知规则，body 含 `deviceId`、`taskId`、`packages`、可选关键词/开关/时间间隔/名称/说明；验证设备已授予 `notifications` 且目标任务 active |
| `POST /android/app/notification-rules/update` | 更新规则的 `name`/`description`/`enabled` |
| `POST /android/app/notification-rules/delete` | 删除通知规则 |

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
6. 建立 WSS 后，设备发送 `hello`（协议版本、App 版本、本机接受的 scope、能力名）；Host 回 `hello-ack`，其中 `scopes` 是 Host 授权与本机接受范围的交集，`hostScopes` 是 Host 当前批准的完整集合。双方都在各自边界再检查 scope。
Host 在 `hello` 校验通过后会把其中的 `appVersion` 写回配对设备记录（仅版本变化时持久化）；设备在线期间设备列表、通知 `deviceInfo` 等优先显示当前连接上报的版本。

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
{"type":"hello","protocolVersion":1,"appVersion":"0.4.0","scopes":["observe","input"],"capabilities":["input.tap","ui.field","screen.capture"],"operationStates":{"input.tap":{"available":true,"backend":"native"},"input.key":{"available":false,"reason":"shizuku-not-authorized"}},"backendStates":{"shizuku":"not-authorized"}}
{"type":"hello-ack","protocolVersion":1,"hostId":"...","sessionId":"...","deviceId":"...","scopes":["observe","input"],"hostScopes":["observe","input","location"],"heartbeatMs":20000,"serverTime":0,"features":["capability-update","device-events"]}
{"type":"capability-update","capabilities":["input.tap","ui.field","screen.capture","input.key"],"operationStates":{"input.key":{"available":true,"backend":"shizuku"}},"backendStates":{"shizuku":"ready"}}
{"type":"rpc","id":"...","method":"input.tap","params":{"x":100,"y":200},"timeoutMs":10000}
{"type":"result","id":"...","ok":true,"result":{}}
{"type":"result","id":"...","ok":false,"error":{"code":"scope-denied","message":"..."}}
{"type":"error","code":"no-scopes","message":"..."}
```

- Host 每 20 秒发送 WebSocket ping；OkHttp 自动 pong。连续无响应时 Host 断开。
- 同一设备的新连接替换旧连接（close code 4001）。授权撤销或权限变化关闭连接（4003）。
- Host 不缓存离线命令；离线时请求直接失败。RPC 有超时与结果大小限制，当前跨任务序列化执行。
- 设备在每次操作上再次检查有效 scope、参数类型和截止时间。
- `operationStates` 最多 96 项、`backendStates` 最多 16 项、名称与原因码有固定格式和长度上限；Host 校验失败时按协议错误关闭连接。只有 `hello-ack` 含 `features: ["capability-update"]` 时 helper 才发送 `capability-update`，更新整包替换能力快照且不改变 scope 或授权。只有同时含 `device-events` 且有效 scope 含 `notifications` 时 helper 才发送通知事件 `{"type":"event","name":"notifications.posted","data":{...}}`；Host 会校验设备在线、scope、能力和负载。`hostScopes` 是可选兼容字段（旧 Host 不发送、旧 helper 忽略未知字段）：helper 用它更新本地显示的 Host 批准集合，并验证当前有效 `scopes` 是它的子集；不会因 Host 单方面增加而扩大会话权限。旧 Host 不提供该 feature、也不读取 `operationStates`，继续使用 `capabilities`。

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

APP 模式按**原生优先、Shizuku 可选**实现。scope 仍是 Host 与本机共同授予的授权上限，但不等于某项操作当前一定可用；本地无障碍/定位/文件访问权限、Android 版本和可选的 Shizuku 授权共同决定实际可用性。helper 在 `hello`（以及协商后的 `capability-update`）中上报：

### 权限与配对分离

配对（设备密钥、主机身份、`deviceId`）与 scope 授权是两套独立状态：

- Host 侧保存 `HostGrantedScopes`（所有者在「Android 设备」中修改）；手机侧保存 `DeviceAcceptedScopes`（用户在 helper 中「管理本机权限」修改）。会话有效权限始终是两者交集。
- 任一方修改自己的集合都不需要重新配对、不更换 `deviceId`，只关闭当前会话并在重连后重新计算交集；Host 修改设备 scope 仍按既有逻辑撤销当前票据和连接。
- helper 的已配对卡片可以随时打开权限管理，列表显示全部本机支持的能力与当前状态（已生效 / Host 已批准本机未接受 / 等待 DSH 授权）；保存后重连常驻服务。
- 默认拒绝新能力：App 升级只扩充“本机支持列表”，不会把新 scope 自动加入已配对的 `localScopes`；Host 插件升级也不会自动写入已有设备的授权集合，必须两边分别明确启用。
- Host 的 `hello-ack.hostScopes` 完整集合让 helper 能显示 Host 新批准但本机尚未接受的权限；旧 Host 不提供该字段时 helper 仍可管理本地权限，但“Host 已批准”显示可能滞后到下一次重新配对/重连。
- 设备身份与规则/任务绑定不因 scope 修改而变化；只有用户主动解除配对、撤销设备或密钥丢失时才产生新的 `deviceId`。

- `capabilities`：当前实际可用的能力名（旧 Host 仍可读取）；
- `operationStates`：每个能力/操作的状态，`{ available: true, backend: "native"|"shizuku" }` 或 `{ available: false, reason: "<原因码>" }`；
- `backendStates.shizuku`：`ready` / `not-installed` / `not-running` / `not-authorized` / `unsupported-identity`。

原因码使用固定枚举，例如 `accessibility-disabled`、`location-permission-required`、`notification-permission-required`、`notification-access-required`、`files-access-required`、`android-version-too-low`、`shizuku-not-authorized`、`shizuku-not-running`、`shizuku-not-installed`、`shizuku-unsupported-identity`、`not-supported`。Host 负责把原因码和缺失 scope 转成可读提示，插件据此禁用入口并在 hover title 中显示原因；helper 在执行每个 RPC 时仍会再次校验 scope 和后端可用性，是最终权威。Shizuku 授权只是手机本地的可选后端权限，不能扩大 Host 或本机接受的 scope。

### 原生能力（不需要 Shizuku 或 adb）

- 定位：`location.get`（App 定位权限，见下文）。
- 通知推送：`notify.post`（App 通知权限，见下文）。
- 通知读取：`notifications.read`（系统通知使用权，见下文）。
- 无障碍观察：`ui.tree`、`ui.field`、`apps.current`、`ime.get`。
- 原生输入/编辑：`input.tap`、`input.swipe`（单指手势）、`input.global`（返回/Home/最近任务；Android 9+ 可锁屏）、`input.volume`（媒体音量）、`ui.field.setText`（替换焦点可编辑字段文本，Unicode 可用）、`ui.field.imeAction`（发送输入法动作，如搜索/发送/完成）、`apps.launch`（需要无障碍上下文，失败时在已授权 Shizuku 的前提下可回退 shell 启动）。`ime.get` 由无障碍焦点节点和系统默认输入法推导，不能取得的字段留空/保守值。
- 其他原生：`apps.list`（`QUERY_ALL_PACKAGES`）、`device.size`（当前显示尺寸，与原生截图/手势同一坐标空间）、`screen.capture`（Android 11+ 无障碍截图，仍受锁屏/FLAG_SECURE 限制）、`screen.mirror`（图片流通知）。
- 文件：Android 11+ 用户授予“所有文件访问”后，`files.*` 可在共享存储内、且被 Host 根目录白名单允许的路径上原生执行；不跟随最终符号链接，沿用 `O_NOFOLLOW` 等安全校验。其他路径、Android 10 及以下或未授权时仍走 Shizuku。
- 定位/文件访问/无障碍/通知均按功能由用户在手机上显式授权；Host 在插件界面展示原生能力与缺失权限的操作提示。

### 需要已授权 Shizuku 的能力

`shell.exec`、`apps.stop`、`input.key`（键盘输入/修饰键/重复注入）、`input.text`（ADBKeyboard 路径）、`ime.set`、`input.wake`、`screen.wake`/`screen.sleep`/`screen.unlock`/`screen.stayAwake`/`screen.brightness`/`screen.headless`/`screen.restore`、`scrcpy.start`/`scrcpy.stop` 及其视频/音频/控制流与剪贴板同步，以及不在共享存储白名单内的文件路径。上述操作必须同时具备相应 scope（或 `shell` scope）和已授权的 Shizuku；未授权时 helper 返回明确原因，插件禁用入口并显示 hover title。Host 不会用 adb 或其他设备替代。

| scope | 方法/能力 | 当前实现 |
|---|---|---|
| 无需 scope | `device.status` | 返回型号、Android 版本、Shizuku shell 是否可用及当前能力列表 |
| `observe` | `apps.list` | 原生 `PackageManager`（声明 `QUERY_ALL_PACKAGES`） |
| `observe` | `apps.current` | 无障碍当前活动窗口；原生不可用且已授权 Shizuku 时回退 shell |
| `observe` | `screen.capture` | 原生无障碍截图（Android 11+，能力名 `screen.capture`）；不可用且 Shizuku 已授权时回退 `screencap`；返回有界 PNG 二进制结果 |
| `observe` | `screen.mirror` | Host 在 MJPEG 图片流开始/结束时发送 `{active:true|false}`，helper 显示/关闭图片流观察提醒（与视频流合并为一条通知） |
| `observe` | `ui.tree` | 无障碍当前活动窗口紧凑界面树；需要启用无障碍服务，密码框文本不返回 |
| `observe` | `ui.field` | 无障碍焦点可编辑字段（文本、hint、选区、包名、类名、resourceId、windowId、fieldKey）；密码框只返回 `masked:true` 和空文本 |
| `observe` | `device.size` | 原生当前显示尺寸（与截图/手势一致），供面板归一化坐标与图片流使用 |
| `location` | `location.get` | App 自身定位权限与 `LocationManager`；不经过 Shizuku 或 shell；未授权/系统定位关闭时返回明确错误 |
| `notify` | `notify.post` | App 自身通知权限与 `NotificationManager`；在独立渠道发布 Agent 指定的标题/正文；不经过 Shizuku 或 shell；未授权/通知关闭时返回明确错误。scope id 不变，展示名为「推送通知」 |
| `notifications` | `notifications.read` | `NotificationListenerService.getActiveNotifications()` 快照；并可在连接期间通过 `notifications.posted` 事件推送新通知；需要系统通知使用权和 `notifications` scope；与 `notify` 独立 |
| `input` | `input.tap` / `input.swipe` | 无障碍单指手势；原生不可用且 Shizuku 已授权时回退 shell `input tap/swipe` |
| `input` | `input.global` | 无障碍全局动作：`back`、`home`、`recents`、`notifications`、`quick-settings`、`lock-screen`（Android 9+） |
| `input` | `input.volume` | `AudioManager` 调整 media/ring/alarm 音量（up/down/mute/unmute/toggle） |
| `input` | `ui.field.setText` | 无障碍 `ACTION_SET_TEXT`/选区替换焦点非密码字段；不支持的输入框返回明确错误，可回退 Shizuku 按键路径 |
| `input` | `ui.field.imeAction` | 无障碍焦点节点的输入法动作（Android 11+ 可用时）；否则回退 Shizuku 按键 |
| `input` | `input.key` | 键盘输入（`input keyevent` 按键注入）；可选 `repeat`（能力名 `input.key.repeat`），仅 Shizuku |
| `input` | `input.text` | ADBKeyboard 路径，仅 Shizuku；无障碍文本替换使用 `ui.field.setText` |
| `observe` 或 `input`（任选） | `ime.get` | 原生无障碍焦点节点 + 系统默认输入法；不可用且 Shizuku 已授权时回退 `dumpsys input_method` |
| `input` | `ime.set` | ADBKeyboard 切换/恢复，仅 Shizuku |
| `input` | `input.wake` | 通过 Shizuku 唤醒屏幕并尝试关闭非安全键盘锁；不会绕过安全锁屏；未授权时原生操作前不自动唤醒，由用户自行点亮 |
| `input` | `apps.launch` / `apps.stop` | 启动优先原生无障碍上下文（失败可在已授权时回退 shell），强制停止仅 Shizuku |
| `input` | `screen.wake` / `screen.sleep` / `screen.unlock` | 仅 Shizuku |
| `input` | `screen.stayAwake` / `screen.brightness` / `screen.headless` / `screen.restore` | 仅 Shizuku |
| `observe` + `input` | `scrcpy.start` / `scrcpy.stop` | 仅 Shizuku UserService；支持 H.264/H.265、Opus 音频（Android 10+，能力名 `scrcpy.audio`）与控制；检测到 HEVC 编码器时上报 `scrcpy.h265` |
| `files` | `files.realpath` / `files.stat` / `files.list` / `files.read` / `files.writeChunk` / `files.rename` / `files.delete` | 原生共享存储（Android 11+ 且已授予所有文件访问）或 Shizuku；返回结构、符号链接限制、分块与 500 项/4 MiB 上限保持一致 |
| `shell` | `shell.exec` | 通过 `/system/bin/sh -c` 执行命令，必须显式授予 `shell` 且授权 Shizuku |

原生的 `input.tap`/`swipe`、`apps.launch`、`screen.capture`、`ime.get` 等若原生不可用，只会在 Shizuku 已经授权时回退到 Shizuku，不会自动提权；不能回退时返回原因码。跨版本兼容：新 Host 遇到旧 helper（无 `operationStates`）时按旧 `capabilities` 列表判断并在缺失时提示升级；新 helper 连接旧 Host 时仍发送兼容的 `capabilities`。协议版本保持 1，`hello-ack` 通过 `features: ["capability-update"]` 协商后，helper 才能在权限/服务变化时发送 `capability-update`。

Host 的插件界面统一按能力状态禁用控件并在 hover title 说明原因；已打开的窗口/正在进行的录制或静默同步允许关闭，不被禁用状态锁死。图片流可由原生无障碍截图驱动；scrcpy 视频/音频不是原生可替代能力，缺少 Shizuku 时视频入口禁用并提示，初始视图选择可用的图片流（视频流尝试失败后仍不自动回退）。

### 手机端操作提示

helper 会在 APP 模式下向手机用户提示 DSH 正在触发的行为，adb 传输不经过 helper：

- 一次性操作（`screen.capture` 截图、`ui.tree`、`apps.list`、`apps.launch`/`apps.stop`、
  `shell.exec`、`files.list`/`files.read`/`files.writeChunk`、`screen.wake`/`screen.sleep`/
  `screen.unlock`/`screen.stayAwake`/`screen.brightness`/`screen.headless`/`screen.restore`）
  显示短暂 Toast；`ui.tree` 后紧跟的 `apps.current` 不重复提示。
- 持续性流合并为一条常驻观察通知：`scrcpy.start` 到 `scrcpy.stop`（含面板视频流、
  `android_stream` 无头缓冲流及基于该缓冲的 `android_screenshot`）与图片流由 Host 在 MJPEG
  订阅建立与结束时调用 `screen.mirror` 控制。观察期间状态栏胶囊显示应用图标与观察计时器
  （计时从首路观察开始，全部结束后重置；Android 16+）。所有 Android 版本统一使用
  Standard 通知（仅使用 smallIcon 作为图标，不设置 largeIcon）：仅视频流显示「DSH 视频流进行中」（附编码/分辨率/帧率/
  音频信息），仅图片流显示「DSH 图片流进行中」，两者同时显示「DSH 正在观察屏幕」；正文不再包含
  「停止后自动消失」文案，末尾追加观察计时（MM:SS，如 `H.264 · 1080p · 15fps · 00:12`）。
  ColorOS 17 实测胶囊文字颜色由系统决定，`setColor` 不作用于胶囊，胶囊计时器为系统默认白色。
  服务暂停、解除配对或会话清理时清除观察通知。旧版 Host 未发送 `screen.mirror` 时，helper 会把
  1 秒内连续 3 次及以上的 `screen.capture` 推断为图片流，并在 3 秒无截图后清除图片流部分。
  Android 16+ 上通知会请求提升为 Live Updates；在 ColorOS 16/17 且用户为本应用开启
  「流体云显示实时活动」时显示为流体云（状态栏胶囊、通知中心与锁屏卡片），否则回退普通常驻通知。
- Agent 通知（`notify.post`）使用另一条独立渠道「DSH 代理通知」，按 Agent 指定的标题/正文
  显示普通可清除通知（不额外发 Toast，也不属于常驻流提醒）；会保留在通知栏直到用户清除。
- 回控与内部查询保持静默：`input.tap`/`input.swipe`/`input.key`/`input.text`、
  `ui.field`/`ime.get`/`ime.set`、scrcpy
  `control` 流、自动 `input.wake`、`device.status`/`device.size`、`files.realpath`/
  `files.stat` 以及上传分块后的 `files.rename`/`files.delete` 不显示 Toast 或常驻通知。

常驻通知使用 helper 的 `dsh_activity` 低重要性通知渠道（Agent 通知则使用独立的
`dsh_agent_notifications` 默认重要性渠道），都需要 `POST_NOTIFICATIONS` 权限
（Android 13+ 在启用常驻服务或 App 内“授权推送通知权限”时请求）；未授予权限时 Toast 仍可显示，
常驻通知与 Agent 通知不可用。Android 16+ 上观察通知还会请求提升为 Live Updates
（`POST_PROMOTED_NOTIFICATIONS` 普通权限，安装即授予），需用户在系统设置中为本应用开启实时活动/
流体云开关；未开启或系统不支持时保持普通常驻通知。helper 页面显示该状态并提供打开设置入口。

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

`/android/info` 的 `videoStreamAvailable` / `audioCaptureSupported` / `hevcHardwareEncoder`
和 `imageStreamAvailable` 分别由 Host 根据当前会话 scope 与 helper 上报的 `scrcpy.h264` /
`scrcpy.audio` / `scrcpy.h265` / `screen.capture` 能力状态计算，不把动态能力写入 60 秒静态
信息缓存。视频流不可用但原生截图可用时，面板自动选择图片流（MJPEG）入口；视频流连接或
解码失败后仍停留在视频视图提示「视频流失败」，不会失败后自动切换到图片流。图片流
模式下点击、长按（用同点滑动模拟）、滑动走 APP 的原生手势（`via:"app"`）或已授权 Shizuku
回退；带修饰键的按键组合、拖拽的 `hold`/`move`/`release`、滚轮和原生鼠标/触摸控制仍依赖
scrcpy/Shizuku。剪贴板读写复用 scrcpy 控制通道，因此需要 Shizuku；非空文本写入、读回与
滑动/滚轮控制已有真机验证（见下方记录）。未迁移或当前不可用的操作在 APP 设备上返回原因
并在插件中禁用提示，不会回退到其他设备或 adb。

`files` scope 下支持 APP 文件传输：Host 继续在配置的根目录（默认 `/sdcard`、
`/data/local/tmp`）内解析路径、校验最终符号链接并排队串行执行；读取按每次最多 4 MiB 的
二进制 RPC 分块写回宿主机暂存文件，上传按每块最多 160 KiB 的 base64 RPC 写到目标同目录的
`.dsh-part-*` 暂存文件，校验大小后再原子改名发布（`overwrite=false` 时拒绝已存在目标）。
Android 11+ 且用户授予“所有文件访问”时，共享存储内且在 Host 根目录白名单内的路径走 App
原生实现；其他根目录（如 `/data/local/tmp`）或未授权时由 Shizuku UserService 执行。两种
后端都使用 `O_NOFOLLOW` / 普通文件类型检查，不跟随最终符号链接；目录列表来自 `lstat`，
单次最多 500 项并返回 `truncated:true`。APP 文件传输沿用同一套 `android_list_files` /
`android_push_file` / `android_pull_file` 工具和面板 `/android/files/*` 路由；当前没有
断点续传，失败时的 `.dsh-part-*` 暂存文件按尽力清理处理。启用此功能需要在 DSH 批准和手机
本机接受时都包含 `files` scope；Host 会按根目录在 `/android/info.fileRoots` 中报告原生/
Shizuku 可用性，供文件界面禁用当前不可用的根目录并提示原因。

`location` scope 与 `location.get` 能力独立于 Shizuku：即使 Shizuku 未运行，仅接受 `location` 的配对也能建立会话并回复定位查询。helper 在 Manifest 声明 `ACCESS_FINE_LOCATION`、`ACCESS_COARSE_LOCATION`、`FOREGROUND_SERVICE_LOCATION`，常驻服务前台类型为 `specialUse|location`；仅在 App 已获系统定位权限且本机接受 `location` 时启用 location 前台类型。Android 运行时权限由 App 内“授权定位权限”按钮请求（同时请求精确与粗略，用户可只给粗略）；App 内每次重建前台类型时同时刷新权限状态。未授予系统定位权限时 helper 将 `location.get` 上报为不可用（原因 `location-permission-required`）并在执行时拒绝；系统定位总开关关闭时返回 `locationEnabled:false`。定位结果不经过 shell 命令、不写日志；读取成功会显示一次性 Toast `DSH：读取设备位置`。旧版 helper 不认识 `location` scope 或没有 `location.get` 能力，需要先升级 helper APK；升级后可在 Host 设备权限与 helper「管理本机权限」中分别补授，不需要重新配对；Host 在缺少能力/scope 时给出升级或授权提示，不退回 shell。

`notify` scope 与 `notify.post` 能力同样独立于 Shizuku：仅接受 `notify` 的配对也能建立会话并推送通知。helper 在 Manifest 声明 `POST_NOTIFICATIONS`，Android 13+ 在常驻服务启动流程中请求该运行时权限，并在 App 内提供“推送通知权限”状态和“授权推送通知权限”按钮（已请求且系统不再弹窗时跳转应用通知设置）；能力检查还要求应用通知开关开启且独立渠道 `dsh_agent_notifications` 未被关闭。未满足时 helper 将 `notify.post` 上报为不可用（原因 `notification-permission-required`）并在执行时拒绝。通知使用独立渠道「DSH 代理通知」（默认重要性、可展开 BigText、锁屏默认隐藏正文、点击打开 helper），标题默认 `DSH 通知`、最多 120 码点，正文必填、最多 2000 码点；Host 的 `lib/notifications.js` 与 helper 的 `AgentNotification` 双重校验相同规则。通知内容不经过 shell、不写日志、不写 `state.json`，也不会在服务停止/解除配对时自动清除（由用户清除）。旧版 helper 不认识 `notify` scope 或没有 `notify.post` 能力，需要先升级 helper APK；升级后可在 Host 设备权限与 helper「管理本机权限」中分别补授，不需要重新配对；Host 在缺少能力/scope/权限时给出升级或授权提示，不退回 shell 或 Shizuku。

`notifications` scope 与 `notifications.read` 能力独立于 `notify` 和 Shizuku：helper 声明 `AppNotificationListenerService`（受 `BIND_NOTIFICATION_LISTENER_SERVICE` 保护），只能由用户在系统“通知使用权”页面手动开启；App 内提供状态和“打开通知使用权设置”按钮。若通知使用权已开启但监听服务未连接（例如应用被停止、更新后或系统未重新绑定），helper 会在常驻服务启动、能力刷新周期（每 10 秒）、打开助手页面及点击“刷新状态”时主动调用 `NotificationListenerService.requestRebind`（15 秒节流）以恢复绑定，连接成功后重新上报 `notifications.read` 能力。`notifications.read` 返回 `getActiveNotifications()` 的当前活跃通知快照（包括监听开启前已存在且仍在通知栏的通知），`notifications.posted` 事件只在连接期间发送新通知；`onNotificationRemoved` 不发送，已清除历史不可用。未开启通知使用权或监听服务未连接时能力不可用（原因 `notification-access-required`），RPC 同样拒绝。负载经 helper 的 `NotificationPayload` 归一化并有长度上限：`id`（通知 key 的 SHA-256 base64url）、`package`、`appLabel`、`title`、`text`、`subText`、`postedAt`、`ongoing`、`clearable`、`category`、`truncated`、`contentMayBeRedacted`、`images`（可用图片类型子集 `smallIcon`/`largeIcon`/`picture`）；事件和快照不传输图片字节、PendingIntent、actions、原始 extras 或原始 key。图片按需通过二进制 RPC `notifications.image`（参数 `{id, kind}`，返回单个缩略图及 `width`/`height`/`mediaType`/`bytes`）获取，仅当通知仍在当前通知栏时可用；helper 将小图标/大图标限制到 160px、PNG ≤128 KiB（过大转 JPEG），大图限制到 512px、JPEG ≤160 KiB；自定义 `RemoteViews` 和 MessagingStyle 内嵌图片不在标准 extras 中，无法提取。Android 15 起系统可能把被标记为敏感的通知正文（例如银行交易提醒、疑似 OTP）替换为占位文案（标记 `contentMayBeRedacted`）。helper 在 Android 15+ 提供用户主动授权的入口：Shizuku 可用时显示“允许读取敏感通知”按钮，经历风险警告和二次确认后，由 Shizuku 将当前 helper 包的 `RECEIVE_SENSITIVE_NOTIFICATIONS` AppOps 设为 `allow` 并重连通知监听；状态与撤销入口位于 helper 的通知权限区。该授权不新增或改变 DSH scope，只影响本机当前 helper 包；没有 Shizuku 时按钮不显示，Android 15 以下没有该状态/按钮。Host 只把文本内容保存在进程内 100 条/15 分钟环形缓冲，不写磁盘或日志；工具请求图片时才会取回的有界缩略图会作为 DSH 会话附件保存（与截图附件相同），`includeImages: false` 可只返回元数据。`notifications` 与 `notify` 的授予、撤销互不影响。旧 helper 需升级；升级后可在 Host 设备权限与 helper「管理本机权限」中分别补授 `notifications`，不需要重新配对；adb 模式不支持通知读取。

Shizuku 是可选后端：仅在需要上述 Shizuku 专属能力时才由用户启动并授权，未安装/未运行/未授权时 helper 仍可连接并执行原生能力。Shizuku 通过官方 `UserService` 启动 shell 身份进程（UID 2000）。当前 Shizuku API 13.1.5 已移除旧的 `newProcess` 接口；UserService 是官方支持的替代。使用 root 身份启动的 Shizuku 会被 App 拒绝，不会借道获得 root。每个命令是短生命周期进程，有超时、输出上限与截断标记；App 销毁服务时解绑。

真机恢复注意：Shizuku 进程被重启或手机重启后，Shizuku 不会自动恢复（无 root 时需按 Shizuku App 提供的 ADB 命令重新运行 `/data/app/.../lib/arm64/libshizuku.so`）。此时即使用户重新启动 Shizuku 服务，已经运行过的助手 App 进程可能仍持有旧 binder，表现为会话在线但 shell/文件等调用失败；需要强制停止并重新打开助手 App 后再点“启用并连接”。强制停止助手 App 也会使 ColorOS 关闭开发版无障碍服务，重新打开后需在系统设置中重新启用。UserService 进程在运行中被杀时，修复后的 App 会在下一次调用自动重新绑定，无需重启 App。Android 的强制停止状态不允许应用自行后台拉起，因此该场景只能由用户重新打开助手并手动启用，不应期待自动恢复。

Android 11+ 优先由无障碍 `takeScreenshot` 生成 PNG；原生不可用或版本较低且 Shizuku 已授权时，回退到 UserService 中的 `screencap -p`，经 256 KiB 的 Binder 分块读入 App 进程并只在本次请求内保留（UserService 关闭时清零数组）。这样避免单个 Binder 事务装不下整张图，也避免把截图写到共享存储。截图仍受锁屏和 `FLAG_SECURE` 限制。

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
- 独立监听器的证书/私钥文件不在 DSH 状态目录里强制存放，路径由所有者配置；插件只读取并在 POSIX 上要求私钥文件权限不向 group/other 开放；证书与私钥内容不进入配置、状态接口或日志。Helper 的配对/pending 记录可选保存服务器证书 SPKI SHA-256 指纹（加密存储，非秘密）。
- 会话票据、挑战和待批准请求只存在 Host 进程内存；DSH 重启后手机重新认证即可，无需重新配对。
- 权限收紧、重新批准或撤销会立即清除相关挑战/票据并关闭连接。App 本机解除配对会删除 Keystore 设备密钥、清除本地记录，并同步停止进程内会话。
- 审计日志只记录事件、ID、scope 与时间等元数据，不记录配对码、签名、票据、输入文本、通知正文或屏幕内容。

## 部署状态

1. 公网域名部署下，DSH 必须通过手机可访问的 HTTPS 根地址暴露，且该主机名在 DSH 的 trusted hosts 与公网地址配置中；App 只接受 HTTPS 根地址，不接受路径前缀。当前部署为 `https://cn2.magiccrazyman.club:6443`。没有公网域名时改用上述独立 HTTPS 设备监听（只暴露设备接口），两种方式可以并存；使用独立监听时手机填写监听地址并填入 DSH 页显示的服务器证书公钥指纹。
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
- 手机端操作提示已在 KB2000（Android 14 / ColorOS，helper 0.7.0-dev debug 包）验证：一次性操作
  Toast 正常显示；Android 14 不显示「流体云实时活动」状态行。APP 模式下 `android_stream`
  视频流通知（`dsh_activity` 渠道，id 17334）标题「DSH 视频流进行中」、正文
  「H.264 · 1080p · 15fps」（不含「停止后自动消失」），并携带
  `android.requestPromotedOngoing=true` 与 `android.shortCriticalText` 计时文本（实测由 `00:02`
  更新为 `00:03`），且 `showChronometer=false`、`showWhen=false`；流停止后实时 `NotificationRecord`
  清零。Android 14 不提升，仅显示普通常驻通知。
- 流体云观察提醒已在 PJZ110（Android 17 / ColorOS 17，helper 0.7.0-dev debug 包；正式 0.7.0 包保留）验证：
  在 OPPO 通知设置中开启本应用「流体云显示实时活动」后，`android_stream` 视频流显示状态栏胶囊
  「视频流」、通知中心卡片「DSH 视频流进行中」及 `dumpsys notification` 的 `PROMOTED_ONGOING` 标志；
  流期间 `android_screenshot` 走视频缓冲截图。宿主 `/android/live.mjpg` 显式 MJPEG 图片流显示胶囊
  「图片流」，视频流与图片流同时活跃时显示胶囊「观察中」；关闭流/连接后实时 `NotificationRecord` 清零。
  未开启开关时 helper 页面显示「未开启；观察时仅显示普通常驻通知」，开启后显示「已开启」，
  无通知权限时提示需先允许通知。测试后已撤销 debug 配对、卸载 debug 包、恢复无障碍设置并清理临时 APK。
- 后续重新安装 dev 包并将观察通知小图标改为应用图标 `ic_logo` 后，PJZ110 上流体云胶囊显示该角色图标；
  随后的展示改版见下。
- 流体云展示改版（统一 Standard）在 PJZ110（Android 17 / ColorOS 17，helper 0.7.0-dev debug 包）验证：
  状态栏胶囊显示应用图标 + 观察计时器（helper 每秒更新 `shortCriticalText`，实测 `00:02`）；
  Standard 卡片显示标题与正文（实测「DSH 视频流进行中」+「H.264 · 1080p · 15fps · 00:03」，
  不含结束文案，末尾追加观察计时），通知保持 `PROMOTED_ONGOING`；后续移除 largeIcon 后卡片仅显示
  smallIcon（应用图标），不再显示 largeIcon；
  停止后清除。ColorOS 17 胶囊计时器文字为系统默认白色，
  `setColor` 不改变胶囊文字。MetricStyle 版本因展开卡片/标签不符合预期已移除，所有 Android 版本统一 Standard。
- APP 模式通知推送已在 KB2000（Android 14 / ColorOS，helper 0.4.0-dev debug 包）验证：
  撤销通知权限后 App 显示“未授予”与“授权推送通知权限”按钮，点击触发系统权限弹窗，允许后
  变为“已授权”且按钮隐藏；使用隔离测试 Host 仅授予 `notify` scope 配对并完成
  `notify.post` 推送，通知栏确认独立渠道 `dsh_agent_notifications`（「DSH 代理通知」）、
  标题/可展开多行 BigText 正文、锁屏可见性 PRIVATE 与独立通知 tag；重载插件后在 live DSH
  上通过 `android_notify` 工具发送成功，通知分组中显示两条 Agent 通知并可点击打开 helper
  后自动清除。
- APP 模式输入条与虚拟键盘链路已在 KB2000（Android 14 / ColorOS，helper 0.3.0-dev）
  通过独立监听验证：聚焦 Chrome 地址栏后 `/android/ime` 返回 `editable:true`、
  `action:2`、`confirmable:true`、`fieldId:"0x7f010f7e"`、`view:UrlBarApi26`；
  `/android/field` 返回 `reader:"helper"` 并建立输入会话；`/android/input` 写入与回读
  一致，`/android/text` 退格（含 `input.key.repeat` 批量退格）返回 `via:"app"`；
  `/android/ime` 的 `use-adb-keyboard` 与 `restore-adb-keyboard` 分别切换并恢复原输入法。
- 临时正式签名 release APK（`versionCode 4` / `0.3.1-temp`，证书 SHA-256
  `3E7BA185...`，与正式发布同一签名密钥）在 PJZ110（Android 17）上原位升级验证：
  APP 连接下启用虚拟键盘可正常触发，不再出现 adb-only 的 `Generic shell access`
  错误，测试后 PJZ110 保持在线。

- 独立 HTTPS 设备监听与 Helper 证书公钥固定已在 KB2000（Android 14 / ColorOS）验证，使用
  临时独立包名的 debug helper 与真实 `DevicePairingService` / `DeviceListenerManager` /
  `DeviceConnectionHub` 进程（自签证书监听 `192.168.5.2:18443`，未改动现有 `.dev`/正式版
  配对数据）：
  - 不填证书公钥指纹连接自签监听器时 TLS 失败并给出提示；填错指纹时在发送配对码前失败，
    DSH 侧未产生待批准请求；填对指纹后确认对话框显示 TLS 证书 DER SHA-256、证书公钥
    SPKI SHA-256、证书主题/SAN/有效期与 DSH 主机指纹，未勾选确认时“提交配对请求”保持
    禁用，勾选后才可提交。
  - 所有者批准后本机启用常驻服务，helper 以 `observe,input` 上线，Host 通过加密会话完成
    `device.status` RPC（返回 KB2000 / Android 14 / Shizuku capabilities）；测试后已解除
    配对、卸载临时包、停止测试启动的 Shizuku 服务并恢复输入法。
  - 同密钥续期证书并执行监听器重载后，现有会话被断开，helper 使用原配对与同一固定指纹
    自动重连并获得新 `sessionId`；更换证书密钥后 helper 进入“连接配置需要检查”终止状态
    并提示解除配对重配；解除配对后用新监听公钥指纹与新邀请重新配对，可再次上线并完成
    `device.status` RPC；停止监听进程时 helper 显示“连接中断，正在重试”并按退避等待。

待验证/待完成：

- ColorOS 上更长时间的后台保持，以及关闭电池优化白名单后的断连行为。
- 错误配对码的穷举/限速响应与更严格的撤销后审计记录检查。
- scrcpy 音频听感/非静音内容、拖拽/长按移动与鼠标模式的真机验证，以及旧 helper 无 `scrcpy.h264` 时的视频流失败提示与手动 MJPEG 图片流回归。
- 正式签名发布：GitHub Actions 发布 workflow 与校验脚本已就绪（见 [docs/release.md](release.md)）；仍需在仓库添加签名/npm secrets 后执行首次 `helper-v*` 与 `v*` 发布。当前手机仍使用 debug 签名与 `.dev` 包名。
- 新版 helper 与新版 Host 的 `screen.mirror` 配对端到端回归（官方签名 helper 需通过发布 workflow 构建后覆盖安装）。
- 通过真实 DSH Host 的插件配置页/设置页在浏览器中点击验证独立监听的保存、状态卡片、
  证书指纹复制与“重新加载证书/重试监听”按钮；本轮完成客户端构建与 Node 监听器测试，
  真机验证使用等价的独立测试进程而非插件 UI。监听器关闭后以同一密钥重新开启的整机重连
  由 Node 自动化测试覆盖启停/重载路径。
