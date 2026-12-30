# AGENTS.md

给在本仓库工作的 Agent 的入口说明：先读这份，再按需读 `README.md`、`docs/`。

## 项目是什么

DSH（DeepSeek Harness）插件 **dsh-android-control**：通过 adb（USB / Wi-Fi）控制一台
真实 Android 手机，并提供 Web 实时画面面板。

- 19 个 `android_*` 工具 + 内置 `android-control` / `android-location` skill（含文件传输、视频帧缓冲快速截图、设备定位、APP 模式通知推送与读取、通知触发自动化）；
- 无 root，手机端不常驻 agent（临时用 `app_process` 跑 scrcpy-server）；
- 面板：WebSocket H.264/H.265 视频流 + MJPEG 图片流，点击/拖拽回控；
- 已在 OnePlus 8T（Android 14 / ColorOS）上验证。

## 目录

```
package.json      仓库根 bundle 清单（npm 包与 GitHub 地址安装入口，导出并转发到 plugin/）
src/client/        Web 客户端源码（入口、平台工具、样式、键盘、浮动窗口、mirror 控制器与视图）
plugin/           可安装的 DSH bundle（Host 插件 + Web 客户端）
  index.js        工具/skill/路由注册、镜像与设备信息接口
  client.js       由 src/client/ 生成的浏览器 bundle（勿直接修改）
  lib/device.js   连接管理 + 截图/输入/UI 等设备原语
  lib/files.js    文件传输引擎（根目录限制、队列、原子推拉）
  lib/file-routes.js 面板文件列表/上传/下载路由
  lib/scrcpy.js   scrcpy-server 生命周期 + 视频协议解析
  lib/buffer.js   无头视频流保活 + 最近 GOP 缓存 + 按需 ffmpeg 解码
  lib/live.js     MJPEG 采集循环（图片流）
  lib/tools.js    19 个工具定义
  lib/app-notifications.js 通知事件校验/内存缓冲/触发规则与 Schedule 投递
  lib/location.js 设备定位：APP helper 原生定位 RPC 与 adb 定位探针
  lib/notifications.js 手机通知参数校验（与 helper 端保持同一默认值与长度上限）
  lib/skill.md    模型侧技能说明（运行时注册）
  assets/         scrcpy-server 5.0.1（Apache-2.0）与 dsh-location-probe.jar
docs/              architecture.md / development.md
tools/             开发冒烟脚本（不参与运行时）
```

## 常用命令

```bash
npm install                                    # 安装 esbuild 等开发依赖
npm run build:client                           # 从 src/client/ 生成 plugin/client.js
npm run check:client                           # 确认生成产物与源码同步
node tools/validate.mjs                        # 校验 19 个工具定义
node tools/location-test.mjs                   # 定位解析/探针/APP scope 与工具离线测试
node tools/notify-test.mjs                     # 通知校验、scope/helper 对齐与工具路由测试
node tools/app-notifications-test.mjs          # 通知读取、缓冲、规则与工具离线测试
node tools/location-probe.mjs                  # KB2000 定位真机冒烟（默认脱敏输出，--fresh 请求新定位）
npm run build:location-probe                   # 从 tools/java/LocationProbe.java 重建定位探针 jar
node tools/buffer-test.mjs                     # 视频帧缓冲与截图回退测试（假流，不碰真机）
node tools/executables-test.mjs                # adb/ffmpeg 路径设置优先级与解码回退测试（假 ffmpeg）
node tools/device-listener-test.mjs            # 独立 HTTPS 监听、证书校验与所有者路由测试（需 openssl）
node tools/files-test.mjs                      # 文件传输测试（假 adb，不碰真机）
node tools/app-keyboard-test.mjs               # APP 模式虚拟键盘字段/IME 路由与旧 helper 回退
node tools/client-loader-test.mjs              # Client loader/React external/slot 契约
node tools/client-modules-test.mjs             # 提取后的纯客户端模块测试
node --check plugin/index.js                   # 语法检查（client/lib 同理）
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 node tools/smoke.mjs   # 冒烟（沙箱内需此 env）
```

插件重载（不必重启 dsh）：

```
plugin_manager set_plugin include:android-control enabled=false
plugin_manager set_plugin include:android-control enabled=true
```

**改了 `src/client/` 后先运行 `npm run build:client`，再浏览器强制刷新（Ctrl+F5）**；
不要直接编辑生成的 `plugin/client.js`。只改宿主端时重载插件即可。

## 运行时约束（踩过的坑，别重复）

- `adb` 与 `ffmpeg` 路径在 DSH 插件页的 `android-control` 行配置中设置（`Config` 的易变字段
  `adbPath` / `ffmpegPath`，默认留空；留空回退到运行 DSH Host 的进程环境变量
  `DSH_ANDROID_ADB` / `DSH_FFMPEG`，再回退到 `config.json` 与 `PATH`）。插件不自动探测 SDK 目录。
- 手机以 shell 用户执行；无 root。ColorOS 会拦截 `settings put`（亮度等），
  不要写成"已支持"。
- `scrcpy-server` 启动时会删除自己的 jar（CLASSPATH 文件），所以每次启动都重新
  push / 用软链到设备上的缓存副本，见 `lib/scrcpy.js`。
- 视频传输用 **WebSocket**（`/android/live.ws`）：不要改回 fetch 流式读取响应体，
  浏览器会在约 160 KB 处停止读取，大关键帧永远收不完整（表现为"等待关键帧"黑屏）。
- 面板的点击/拖拽走 **scrcpy 控制通道**（`control=true`，同一 forward 端口的第二条
  连接，见 `plugin/lib/control.js`）。服务端接受视频 socket 后会阻塞等待控制 socket，
  **控制连接必须在视频握手之前建立**，否则视频头永远不来；没有流时路由回退 adb
  `input`。Agent 侧的 `android_*` 操作工具仍用 adb，不要改成走面板控制通道；截图缓冲
  使用独立的 H.264 `ScrcpyStream`（`lib/buffer.js`），与浏览器面板的 H.265 流解耦。
- 设备选择：`adb devices` 里 USB 序列号与 Wi-Fi `ip:port` 是**两个独立条目**，
  列表按手机的 `ro.serialno` 归组；选中结果写入 `state.json` 的 `serial`，面板与
  `android_*` 工具共用同一个活动设备（`GET /android/devices`、`POST /android/select`）。
- scrcpy 的 `scid` 参数按**十六进制**解析，抽象 socket 名为 `scrcpy_%08x`。
- 息屏时 `screencap` 返回黑图；adb 模式工具调用前会自动唤醒。APP 模式仅在已授权 Shizuku 时自动调用 `input.wake`，原生能力不伪造唤醒，由用户点亮屏幕；真关屏采集尚未实现。
- adb 模式的 `android_text` 依赖 ADBKeyboard；APP 模式优先通过无障碍焦点字段替换（`ui.field.setText`）输入，不需要 ADBKeyboard 或 Shizuku，只有回退到通用按键/ADBKeyboard 路径时才需要 Shizuku。
- **通过 adb 安装 APK 可能需要手机手动确认**：`adb install` 很可能弹出系统安装界面，
  不能假设仅执行 adb 命令就能完成安装（安装命令可能因此暂时挂起，不要在未查看手机界面前
  反复重试）。执行安装指令后等几秒，调用截图 skill/工具（如 `android_screenshot`）检查手机
  是否出现安装或安全确认界面；如果出现，按界面提示尝试点击完成安装。如果被安全限制拦下
  （例如要求输入锁屏密码、指纹/人脸验证或其他用户验证），立即停止并让用户自己完成，
  之后再用 `pm list packages` / `dumpsys package` 核实安装结果；不要猜测或代输密码。
- 视频/音频编码在手机端（MediaCodec 硬件编码），宿主不转码。
- **设备定位分两条路径**：APP 模式必须由 helper App 用自身 Android 定位权限（`ACCESS_FINE_LOCATION`/`ACCESS_COARSE_LOCATION`）和 `LocationManager` 读取，独立 `location` scope、`location.get` RPC，不依赖 Shizuku/shell；常驻服务声明 `specialUse|location` 前台服务类型并只在权限与配对含 location 时启用 location 类型，权限更新后通过 refresh action 补类型；既有配对升级 helper/Host 后可在两边权限设置中补授 `location`，不需要重新配对（旧 helper 需先升级）。adb 模式用 `plugin/assets/dsh-location-probe.jar` 经 `app_process` 以 shell 身份运行（`dumpsys location` 在 ColorOS 坐标脱敏，不要用它）；不要记录坐标或写入状态文件。
- **APP 模式通知推送**：独立 `notify` scope（展示名“推送通知”，默认不启用）与 `notify.post` 原生能力由 helper 使用自身通知权限发送（Android 13+ 需 `POST_NOTIFICATIONS` 且系统/渠道未关闭）；无 Shizuku 也可用，仅支持 APP 模式，不退回 adb shell。参数 `title`（默认“DSH 通知”，≤120 码点）与 `text`（必填，≤2000 码点）由 Host 与 helper 双重校验；通知走独立渠道 `dsh_agent_notifications`，不使用 Toast、不写日志或状态文件。helper App 显示“推送通知权限”状态与“授权推送通知权限”按钮，权限变化通过 `capability-update` 上报；执行 RPC 时仍按 scope 与权限再次校验。既有配对升级 helper/Host 后可在两边权限设置中补授 `notify`，不需要重新配对（旧 helper 需先升级）；scope id 与能力语义不得修改。
- **权限与配对解耦**：`HostGrantedScopes`（Host 设备记录 `scopes`，所有者修改）与 `DeviceAcceptedScopes`（helper `PairedHost.localScopes`，App 内「管理本机权限」修改）是两个独立集合，会话有效权限是交集；修改任一方不重新配对、不更换 `deviceId`，Host `updateDevice` 只撤销会话/票据，helper 保存本地权限后调用 `RemoteDeviceService.refreshSession` 重连。`hello-ack` 增加可选 `hostScopes`（Host 完整批准集合，旧 helper 忽略），helper 据此显示“Host 已批准但本机未接受 / 等待 DSH 授权”，并始终校验有效 `scopes ⊆ hostScopes` 与 `scopes ⊆ localScopes`。新 scope 默认拒绝：App 升级不得自动写入 `localScopes`，插件升级不得自动写入已有设备 `scopes`。`PairedHost` 不再要求 `localScopes ⊆ hostScopes`（Host 缩小授权不应删除本机接受记录），仅 `PairingManager.activate` 首次配对时限制本地选择在 Host 批准范围内。
- **APP 模式读取通知**：新增独立 `notifications` scope（展示名“读取通知”，默认不启用）与 `notifications.read` 原生能力，与 `notify` 互不影响。helper 声明 `NotificationListenerService`，只能由用户在系统“通知使用权”页面授权；未授权/服务未连接时上报 `notification-access-required`，`notifications.read` 不可用。`notifications.read` RPC 返回当前 `getActiveNotifications()` 快照（含监听开启前已在通知栏的通知），事件 `notifications.posted` 只在 Host 协商 `device-events` feature 且有效 scope 含 `notifications` 时发送。事件字段经 Host 严格校验并只存进程内 100 条/15 分钟环形缓冲，不落盘、不写日志；通知正文不写 `stream.log`、规则文件或状态文件。已清除/断开期间的通知不可补发；既有配对升级 helper/Host 后可在两边权限设置中补授 `notifications`，不需要重新配对（旧 helper 需先升级）；`notifications.read` 返回的字段上限与 helper `NotificationPayload` 保持一致。通知元数据带 `images` 类型列表；图标/图片按需通过二进制 RPC `notifications.image` 读取（小图标/大图标 ≤160px PNG/JPEG ≤128KiB，大图 ≤512px JPEG ≤160KiB），只支持标准 `getSmallIcon`/`getLargeIcon`/`EXTRA_PICTURE`，不解析 RemoteViews/MessagingStyle 内嵌图。工具默认 `includeImages: true` 把最多 `imageLimit` 张图作为 DSH 附件返回（附件会落 DSH 附件存储）；`includeImages: false` 仅返回元数据。
- **通知触发自动化**：`android_notification_watch` 仅在 Host 有 Schedule 服务时注册；规则只保存匹配条件/任务 id/设备 id/名称/说明/启用状态，命中后调用 `ctx.schedule.submit(taskId, {text})` 把观察结果投递到已有活跃任务。只有连接期间的新事件会触发，不重放连接快照；规则参数与节流策略可按实际使用调整，但需保持“通知内容不落盘”。「设置 → Android 设备」页的 `NotificationRulesPanel` 通过所有者路由（见 `notification-rules-admin.js`）展示/启停/删除/创建规则，返回设备与任务摘要和运行计数，绝不返回通知正文；所有者路由必须保持 owner-only。
- **通知来源设备信息**：`android_notifications` 结果顶层带 `serial` 与 `deviceInfo`（name/model/manufacturer/androidVersion/appVersion/online，来自 Host 配对记录）；`AppNotificationCenter.ingest` 接收 Host 侧设备信息，并在 Schedule 观察里写入 `deviceId` 与 `device` 可读对象。设备名称等身份信息来自配对记录，不采用通知负载中的不可信内容。
- **APP 模式原生优先、Shizuku 可选**：定位、通知推送、无障碍观察/文本替换/单指手势、系统导航与音量、应用列表/启动、设备尺寸、Android 11+ 无障碍截图和共享存储文件由 helper 原生实现，没有 Shizuku 也必须能连接和使用；Shizuku 只在已授权时解锁其专属功能（scrcpy 视频/音频/控制与剪贴板、通用按键/ADBKeyboard、强制停止、电源/亮度/常亮/headless、非共享存储文件、shell）。能力与原因是本地状态，不作为授权：scope 仍是唯一授权边界，Shizuku 授权不得扩大 scope，也不得新增 scope。helper 通过 `hello` 的 `operationStates`/`backendStates` 和协商后的 `capability-update` 上报能力，Host 只用于禁用控件与 hover title 提示，执行时仍由 helper 按 scope/后端再次校验；新 Host 兼容无状态字段的旧 helper，协议版本保持 1。共享存储文件仅允许用户授予所有文件访问且位于 Host 根目录白名单内的路径；不跟随最终符号链接。
- **独立 HTTPS 设备监听默认关闭**：配置字段 `listenerEnabled` / `listeners` /
  `tlsCertPath` / `tlsKeyPath` 均为 volatile；只允许显式 IPv4/IPv6 字面量（拒绝
  `0.0.0.0`、`::` 与主机名），只把 `createDeviceRouteSet().deviceRoutes/deviceUpgrades`
  挂在独立监听器上，所有者路由 `/android/app/listener*` 只能在 DSH 主服务器；不得增加
  HTTP 回退、trust-all 或“忽略证书错误”选项。私钥只按绝对路径读取（POSIX 需 0600），
  不进入配置值、状态接口或日志。
- **Helper 的 TLS 固定是叶证书 SPKI SHA-256**：留空时走系统 CA（与旧公网流程一致），
  填写后配对/轮询/挑战/票据/WebSocket 全部使用固定 pin，且不得放宽主机名校验；`PendingPairing` /
  `PairedHost` 中损坏的 pin 字段必须失败关闭，不能静默降级为系统信任。

## Git 规范（重要）

- 每个功能/修复单独开分支：`feat/<topic>`、`fix/<topic>`、`docs/<topic>`；
  **提交前先 `git branch --show-current` 确认不在 `main` 上**（在 main 上 commit
  会破坏"分支 → squash → 发布"的流程）；
- 分支内可以随意多次 commit（Conventional Commits），**不要改版本号**——版本号是
  "发布"动作；功能/修复开发完成时要同步写 `CHANGELOG.md`，版本标记保持
  `[未发布]`，见下方「CHANGELOG 规范」；
- 合并：`git switch main && git merge --squash <branch>` → 一条汇总 commit →
  （需要发布时）`chore(release): vX.Y.Z` 同时更新根 `package.json` 与
  `plugin/package.json` 的版本号、运行 `npm run build:client`（`CLIENT_VERSION` 与
  内联图标由构建从清单/图标生成）、`README.md` 的当前版本 + `CHANGELOG`
  （发布 agent 负责把 `[未发布]` 改为 `[X.Y.Z] - YYYY-MM-DD`，并在顶部新建空的
  `## [未发布]`）→ `npm publish` 发布到 npm 并用 `npm view dsh-android-control version`
  验证（发布前先在仓库根跑 `npm publish --dry-run`；npm token 只放用户级 `~/.npmrc`
  或 `NODE_AUTH_TOKEN`，不要提交）→ `git tag -a vX.Y.Z` →
  `git push origin main --follow-tags` → 删除分支（`-D`，
  squash 后 git 认为未合并）；
- 发版必须同步发布到 npm：根 `package.json` 不能是 `private`，根与 `plugin/package.json`
  的 `version` 和 `engines.dsh` 保持一致；仅在 Git 打 tag 不会让按包名安装的 DSH 用户
  检测到新版本，必须真正执行 `npm publish`；
- **修改 `package.json` 必须同步提交 `package-lock.json`**：改动 `dependencies` /
  `devDependencies` / `peerDependencies` / `engines` 或版本号（包括新增了需要宿主或
  npm 提供的 `import`）后，运行 `npm install --package-lock-only` 更新并提交
  `package-lock.json`；提交前用 `npm ci --dry-run`（或 `npm ci --ignore-scripts`）
  确认清单与锁文件一致。`npm ci` 不会像 `npm install` 那样自动修复锁文件，未同步会导致
  发布 workflow 在安装依赖阶段失败；
- 纯文档/杂务的 squash 合并可以不发布版本；
- 细节与命令示例见 `docs/development.md`。

## CHANGELOG 规范

- 每完成一个功能/修复需求的开发，在合并前同步更新 `CHANGELOG.md`：在顶部的
  `## [未发布]` 小节下按 `### Added` / `### Changed` / `### Fixed` 分类记录
  用户可见的变化（没有该小节就新建）；
- 开发期间的版本标记一律使用 `[未发布]`，不要写具体版本号或日期；
- 发布新版本时由负责发布的 agent 把 `## [未发布]` 改为
  `## [X.Y.Z] - YYYY-MM-DD`（与 `plugin/package.json` 的新版本一致），并在顶部
  新建空的 `## [未发布]` 供后续开发使用。

## 调试

- 面板「详细信息」里「调试日志」开关（`POST /android/debug`），日志写入
  `${DSH_HOME}/android-control/stream.log`；
- **默认关闭**：关闭时 `/android/diag` 直接 204、宿主内部 `#diag` 短路、客户端
  不再上报。提交功能代码时不要默认打开它；
- 排查视频问题可先打开开关，复现后读取 `stream.log` 的 `ws-*` / `route-*` / `h264-*` 事件。

## 不要提交

`node_modules/`、`shots/`、`state-*`、`stream.log`、`.scrcpy/` 等（`.gitignore` 已覆盖）。

## 相关文档

- [README.md](README.md)：用户手册（安装、工具、面板、限制、排查）
- [docs/architecture.md](docs/architecture.md)：连接选路、镜像数据流、WebSocket、
  坐标换算、已知坑
- [docs/development.md](docs/development.md)：开发、重载、冒烟脚本、Git 流程
- [plugin/README.md](plugin/README.md)：插件安装/配置（英文）
- [plugin/lib/skill.md](plugin/lib/skill.md)：模型侧技能说明（运行时注册）
