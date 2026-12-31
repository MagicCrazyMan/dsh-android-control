# dsh-android-control

用 **adb（USB / Wi-Fi）** 让 DeepSeek Harness 远程控制一台真实安卓手机，并在 Web UI 里提供实时画面面板。

- 无需 root，手机上不常驻任何 agent 进程
- APP 模式原生优先、Shizuku 可选：定位、通知推送与读取、无障碍观察/文本/手势、应用、原生截图和共享存储文件等不需要 Shizuku；Shizuku 仅作为视频/音频、剪贴板同步、键盘输入、电源控制、其他文件路径和 shell 的可选后端
- 19 个 `android_*` 工具 + 内置 `android-control` 与 `android-location` skill
- 设备定位：APP 模式通过 helper App 的系统定位权限读取（独立 `location` scope，不需要 `shell`/Shizuku）；adb 模式由随包探针读取，避免 ColorOS `dumpsys location` 坐标脱敏
- 手机通知：APP 模式用独立 `notify` scope（“推送通知”）配合 `android_notify` 推送；用独立 `notifications` scope（“读取通知”）配合 `android_notifications` 读取活跃/实时通知，并通过 `android_notification_watch` 将匹配通知投递到 Schedule 自动化任务。两者互不影响，都不需要 Shizuku/shell
- 手动配对一次后自动重连：USB 优先、Wi-Fi 兜底；每台手机按 `ro.serialno` 各自记住
  无线端点，adb server 或电脑重启后自动恢复，多台手机同时在线也可以
- 右下角悬浮面板：视频流（H.264/H.265，30–60 fps，WebCodecs 解码，可选同步声音）与图片流（MJPEG）、触摸/鼠标（实验性）回控输入模式、点击/拖动/滚轮/触屏多点触控回控、客户端截图与录制
- 已在 OnePlus 8T（Android 14 / ColorOS）上端到端验证

> [!WARNING]
> **不要连接不信任或来源不明的 DSH 服务。** 包括来历不明的 DSH 地址、配对码、邀请链接，以及由他人控制的 DSH 主机。APP 连接模式在你批准并授予能力后，可让对方读取屏幕截图、无障碍界面树、输入文本、剪贴板、文件和手机位置，并可能通过 shell 在设备上执行命令；连接不受信任的 DSH 会造成隐私泄露和设备被远程控制的风险。请只连接你本人部署或明确信任的 DSH 主机，提交前核对 HTTPS 地址、服务器证书指纹（自签监听时）与主机身份公钥指纹，不要向不信任的主机授予 `shell`、`files` 等能力；发现异常立即暂停连接/解除配对，并在 DSH 中撤销该设备。

```
agent ──tools──▶ Host 插件（连接管理 + adb + 镜像流）──▶ adb server ──▶ 手机
                        │
                        └── client.js：Web 面板（实时画面 / 点击、拖动与滚轮回控）
```

## 仓库结构

```
package.json             仓库根 bundle 清单（npm 包与 GitHub 地址安装入口，转发到 plugin/）
plugin/                 可安装的 DSH bundle（profile 以符号链接指向本目录）
  index.js              apply()：注册工具、skill、镜像路由、自愈定时器
  client.js             Web 面板（shell.overlay 槽，图标内联为 data URL）
  icon.webp             插件与按钮图标
  cordis.patch.yml      bundle 入口
  lib/adb.js            adb 进程、设备解析、avahi/原生 mDNS
  lib/device.js         连接管理 + 截图/输入/UI/应用/屏幕原语
  lib/tools.js          19 个模型工具的 schema 与实现
  lib/app-notifications.js 通知事件校验、内存缓冲与触发规则
  lib/location.js       设备定位：APP helper 定位 RPC 与 adb 定位探针
  lib/notifications.js  手机通知参数校验（与 helper 端默认值/长度上限一致）
  lib/files.js          文件传输引擎：路径限制、按设备排队、原子推拉
  lib/file-routes.js    面板文件接口：目录列表、流式上传/下载
  lib/live.js           镜像采集循环 + JPEG 编码（sharp / ffmpeg / PNG）
  lib/scrcpy.js         低延迟 H.264 流（scrcpy-server 生命周期与协议解析）
  lib/buffer.js         无头视频流保活 + 最近 GOP 缓存 + 按需 ffmpeg 解码（快速截图）
  lib/control.js        scrcpy 控制通道：触摸/滚动/键盘/剪贴板/UHID 鼠标消息
  lib/uhid-mouse.js     UHID 虚拟鼠标：多设备轮换的绝对坐标映射与按键/拖动
  assets/               随包分发的 scrcpy-server v5.0.1（Apache-2.0）与定位探针 jar
  lib/skill.md          模型侧技能说明（android-control，按需加载）
  lib/location-skill.md 模型侧技能说明（android-location，按需加载）
  locale/{en,zh}.json   插件显示名与描述
  README.md             插件安装、配置、限制（英文）
docs/
  architecture.md       连接、镜像、鉴权、坐标的设计细节
  development.md        本地开发、重载、冒烟脚本、Git 工作流
  app-connection.md     配对式 APP 连接、scope、面板与安全边界
  release.md            插件 npm 与 Helper APK 的双轨发布流程
helper/                 可选 Android App 源码（字段读取 + APP 远程连接）
tools/                  开发用冒烟脚本（不参与运行时）
README.md               本文件
CHANGELOG.md
```

## 快速开始

> **前提：DSH Host 进程能找到 `adb`（以及可选的 `ffmpeg`）。** 可以在 DSH 插件页打开
> `dsh-android-control` 的 `android-control` 行配置，在“可执行文件路径”中填写 `adb` 与
> `ffmpeg` 的绝对路径（默认留空，保存后立即生效）；留空时回退到运行 DSH Host 进程的环境变量
> `DSH_ANDROID_ADB` / `DSH_FFMPEG`，再回退到该进程的 `PATH`（交互终端里能运行 `adb` 并不够，
> systemd、桌面自启、Docker 等启动方式的 `PATH` 可能不同）。插件不自动探测常见 SDK 目录，
> 找不到时会报 `spawn adb ENOENT`。

### 1. 安装插件

**首选推荐：从 npm 按包名安装。** 在 DSH 的 **插件 → 添加插件** 里输入包名
`dsh-android-control`（npm 包：[dsh-android-control](https://www.npmjs.com/package/dsh-android-control)），
或者让 agent 执行：

```
plugin_manager action=install_bundle target=dsh-android-control
```

需要固定版本时在包名后加 `@<版本>`（例如 `target=dsh-android-control@0.21.0`）。从 npm
注册表按包名安装后，DSH 的插件页会自动检查并提示新版本（“可更新”/更新点），点击更新即可
升级；更新失败会恢复原版本。只有按包名从 npm 注册表安装的第三方插件才参与自动更新检查，
`link:` 或本地目录安装不会。之前通过 GitHub 地址或本地目录安装的，需要先在插件页移除旧
安装，再按包名重新安装。

备选方式（不参与 npm 自动更新检查）：安装 GitHub 仓库地址
`target=https://github.com/MagicCrazyMan/dsh-android-control`，或本地仓库目录
`target=<本仓库绝对路径>`（`target=<本仓库绝对路径>/plugin` 同样有效）。旧提交没有根
`package.json`，如果需要安装旧版本，可把地址写成
`https://github.com/MagicCrazyMan/dsh-android-control#path:plugin`。

已安装后重载：

```
plugin_manager action=set_plugin target=include:android-control enabled=false
plugin_manager action=set_plugin target=include:android-control enabled=true
```

插件装载到 `web` profile 的 `dsh.profile.bundles`，Host 与 Client 两半会一起加载。

### 2. 一次性准备（换电脑时重做）

1. **udev 规则**（普通用户访问 USB；本机 `90-eveusb.rules` 会把所有 USB 节点给 `dcv`）：

   ```bash
   sudo tee /etc/udev/rules.d/99-android-oneplus.rules >/dev/null <<'EOF'
   SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="22d9", GROUP="plugdev", MODE="0660", TAG+="uaccess"
   EOF
   sudo udevadm control --reload-rules && sudo udevadm trigger --action=change --subsystem-match=usb
   ```

   其他品牌把 `22d9` 换成对应 vendor id（`lsusb` 查看）。

2. **手机**：开发者选项 → USB 调试；首次连接在手机上勾选“始终允许”。
   USB 模式（仅充电 / 传输文件）不影响 adb，弹窗可以直接返回。

3. **无线调试**（可选）：打开“无线调试”，用配对码配对一次：

   ```bash
   adb pair 192.168.5.9:<配对端口> <6位码>
   adb connect 192.168.5.9:<连接端口>
   ```

4. **中文输入**（可选）：安装 `ADBKeyboard.apk`，然后
   `adb shell ime enable com.android.adbkeyboard/.AdbIME`。
   插件检测到当前输入法不是 ADBKeyboard 会自动切换；用完后可在设置里切回拼音。

5. **Helper APK**（可选，和 GKD 等常驻自动化工具共存或使用 APP 远程连接时推荐）：
   安装 `DSH Android 助手` App（签名 APK 位于 npm 安装后插件包内的
   `plugin/assets/dsh-android-control-helper.apk`，或从 GitHub Release 的
   `helper-v<版本>` 下载，详见下文「Helper APK（可选）」），然后在 App 内启用无障碍服务；
   使用 APP 远程连接时按需允许通知、电池优化、定位和所有文件访问并完成配对；Shizuku 是可选增强，未授权时仍可使用原生能力。

## Helper APK（可选）

`DSH Android 助手`（`com.magiccrazyman.dsh.androidcontrol`）是 `dsh-android-control` 的
可选手机端 App，提供两种能力：

1. **字段读取助手**：通过无障碍服务读取当前焦点输入框，不占用 UiAutomation，可与 GKD 等
   常驻自动化工具共存；未安装/未启用时 Host 自动回退到 `uiautomator dump`。
2. **配对式 APP 远程连接**：通过一次性邀请与 DSH 所有者配对，由手机主动连接受信任的 DSH
   服务，无需 adb 即可使用观察、控制、文件、定位、通知推送与读取等已授权能力，并支持图片流（原生截图）以及
   需要 Shizuku 的 H.264/H.265 视频、Opus 音频与回控。原生能力（无障碍、定位、通知、原生截图、
   共享存储文件等）不要求 Shizuku；Shizuku 授权只解锁 scope 内的增强功能。配对、scope 与协议细节见
   [docs/app-connection.md](docs/app-connection.md)，构建/发布说明见
   [helper/README.md](helper/README.md) 与 [docs/release.md](docs/release.md)。
   APP 模式下，截图、UI 树、应用/文件/Shell 等一次性操作会在手机上显示简短 Toast；
   视频流与图片流观察会合并为一条常驻通知直到结束（Android 16+ 上请求提升为 Live Updates，
   在 ColorOS 16/17 开启本应用「流体云显示实时活动」后显示为流体云）；点击、滑动、按键、
   文本输入等回控保持静默（需要允许通知权限才能看到常驻通知）。

### 获取 APK

请只从以下官方渠道获取 APK，不要安装来源不明的网盘、聊天群或第三方网站转发的包：

1. **npm 插件包内副本（随插件安装）**：从 npm 安装 `dsh-android-control` 后，签名 APK
   位于插件安装目录的 `plugin/assets/dsh-android-control-helper.apk`；同目录的
   `helper-manifest.json` 记录 `applicationId`、`versionName`、`versionCode`、源码 commit
   和 APK 的 SHA-256。发布时由 GitHub Actions 注入 npm 包，仓库源码中不跟踪该二进制文件。
2. **GitHub Release**：在
   [Releases](https://github.com/MagicCrazyMan/dsh-android-control/releases) 中找到
   `helper-v<版本>` 发布（例如 `helper-v0.2.0`），下载
   `dsh-android-control-helper-<版本>.apk`；同一 Release 还提供
   `helper-manifest.json` 和 `SHA256SUMS`，可执行 `sha256sum -c SHA256SUMS` 校验下载文件。
3. 两个渠道中的正式 APK 是**同一个签名文件**，应有相同的 SHA-256 和 manifest。不要把
   debug 变体（包名以 `.dev` 结尾）或旧包名 `com.magiccrazyman.dsh.fieldhelper` 当作正式版使用。

Helper 使用**独立于插件的版本序列**（例如 Helper `0.2.0` 可搭配插件 `0.24.0`）。请以
Release 标签、`helper-manifest.json` 以及 App 内显示的版本为准。只要保持同一
`applicationId` 和同一正式签名，后续版本可直接覆盖安装并保留配对数据。

### 安装

从电脑通过 adb 安装（路径替换为实际 APK 路径）：

```bash
adb install -r path/to/dsh-android-control-helper.apk
```

也可以把 APK 传到手机后点击安装。安装过程中请注意：

- ColorOS 等系统可能显示 **“未验证应用 / 涉及敏感权限”** 或要求确认来自电脑端未知来源；
  按系统提示手动继续安装。若要求锁屏密码、指纹/人脸验证或滑块拼图，必须在手机本机完成，
  通过 adb 的安装命令可能会等待这些确认完成后才返回。
- 通过 adb 安装时不要重复执行命令；先查看手机屏幕是否正在等待手动确认。
- 旧包名 `com.magiccrazyman.dsh.fieldhelper` / `.dev` 已弃用，新旧包不共享数据、Shizuku 授权、
  无障碍状态、电池白名单或配对。安装新包前建议先卸载旧包；安装后需要重新授权和配对。
- 开发调试包 `com.magiccrazyman.dsh.androidcontrol.dev` 只能用于开发，不能与正式包混用。

### 首次配置

1. 打开 **DSH Android 助手**。仅使用字段读取时：点「打开无障碍设置」，启用
   **DSH 字段读取服务**，回到 App 确认显示“已开启并连接”。字段读取由 Host 通过
   `adb forward` 自动配置本地 token，不需要 APP 配对。
2. 使用 APP 远程连接时，还需要：
   - 按需开启无障碍服务、允许通知、定位权限和“所有文件访问”权限；需要使用「读取通知」时，在系统设置中为本 App 开启「通知使用权」；并在「电池优化设置」中将 App 设为不优化、允许后台运行（ColorOS 等系统可能冻结后台进程，导致常驻连接断开）；
   - **可选**：需要 scrcpy 视频/音频、剪贴板同步、键盘输入、ADBKeyboard、强制停止、电源/亮度控制、非共享存储文件或 shell 时，通过 ADB 或无线调试启动 Shizuku（使用 ADB shell 身份，不支持 root），在 App 中点击「授权 Shizuku」并允许；不授权 Shizuku 不影响原生能力；
   - 在 DSH 的「设置 → Android 设备」创建一次性邀请，获得 HTTPS 根地址和 12 位配对码；
   - 在 App 的「APP 远程连接」中填写地址与配对码。如果 DSH 使用自签证书的**独立 HTTPS 设备监听**（无公网域名或桌面端），地址改为设置页显示的监听地址，并在“服务器证书公钥指纹（可选）”中填写 DSH 设置页显示的 **SPKI SHA-256** 指纹；
   - 提交前确认对话框会显示 TLS 证书指纹、证书公钥指纹和 DSH 主机公钥指纹；核对并勾选确认后再提交；
   - 由 DSH 所有者批准后，在本机勾选愿意接受的能力 scope（观察 / 控制 / 文件 / 定位 / 推送通知 / 读取通知 / Shell，
     只能小于等于 DSH 批准的范围），再点「启用并启动常驻服务」。DSH 面板会自动禁用当前不可用的功能并在悬停提示中说明原因（例如需要开启无障碍服务或授权 Shizuku）。
3. 连接成功后可在 App 内暂停或解除配对；不再使用某个设备时，也应在 DSH 中撤销该设备记录。
   配对码只在配对时使用，App 的地址输入框首次为空，不会预填或硬编码任何 DSH 服务地址。
4. scope 是授权上限：**观察**（截图、实时画面、应用列表、前台与无障碍界面树）、**控制**
   （点击、滑动、按键、文本、唤醒、应用启动/停止、屏幕控制）、**文件**（允许根目录内
   浏览、上传、下载）、**定位**（使用 App 系统定位权限）、**推送通知**（APP 模式下允许
   Agent 向手机通知栏推送消息，需允许系统通知权限）、**读取通知**（读取当前活跃通知与
   连接期间的新通知，需在系统设置开启 helper 的通知使用权；与推送通知相互独立）、**Shell**（以 Shizuku shell
   身份执行命令，风险最高）。Shizuku 授权是手机本地的可选后端权限，只在已批准的 scope
   内解锁需要它的功能，不会扩大 scope；实际可用性由手机当前权限/服务状态决定。只授予你信任的能力；不需要 Shell 时不要勾选。

权限与配对已分离：DSH 侧在「设置 → Android 设备」中修改 Host 批准的 scope，手机侧在 helper 的已配对卡片中点击「管理本机权限」修改本机接受的 scope；两边可以各自修改、无需重新配对，实际会话权限始终是两者交集。App 升级新增的 scope 默认不在本机接受列表中，Host 插件升级也不会自动修改已有设备的批准列表，必须两边分别明确启用。只有解除配对、撤销设备或设备密钥丢失才需要重新配对；权限调整不会更换 `deviceId`。

### 安全风险与隐私（必读）

> **绝对不要连接不信任或来源不明的 DSH 服务。** 不要输入来历不明的 DSH 地址、配对码或
> 邀请链接，也不要把配对码交给他人或输入未知网站。APP 连接在你批准并授予能力后，会让
> DSH 读取屏幕截图、实时画面、无障碍界面树、输入文本、剪贴板和允许目录内的文件，并可能
> 启动/停止应用、修改屏幕状态，或通过 `shell` 在设备上执行命令。连接恶意或不受信任的
> DSH 服务可能导致**隐私泄露、文件被读取/传输，以及设备被远程控制**。

- 只连接你本人部署或明确信任的 DSH 主机；提交配对前核对 HTTPS 根地址、**主机身份公钥指纹**
  （应与 DSH 设置页显示的一致）。使用自签证书的独立监听时，还必须把 DSH 设置页显示的
  **服务器证书公钥指纹（SPKI SHA-256）** 填入 App，并在确认对话框核对 TLS 证书指纹；
  不要使用“忽略证书错误”或来源不明的证书。使用不明网络或代理时，不要把配对请求提交给不可信主机。
- 独立监听的证书和私钥由你自行生成、保管和续期；私钥只填文件路径（POSIX 权限 0600），
  不要粘贴到配置、聊天或日志，不要提交到仓库。只把监听绑定到局域网、Tailscale 或 VPN
  等可信地址并配置主机防火墙；直接暴露到公网会失去反向代理的边缘防护并增加 DoS 风险。
- 仅在确实需要时授予 `files`、`shell` 等高权限能力；不要因为对方要求就勾选额外 scope。
- 仅在需要 Agent 向你推送通知时授予 `notify` scope（推送通知）；推送的通知内容会出现在手机通知栏
  及锁屏通知中，请避免让不可信的 DSH 发送敏感内容。
- 仅在需要 Agent 读取通知时授予 `notifications` scope（读取通知）；它能让 DSH 看到其他 App 的通知内容（包括当前通知栏和连接期间的新通知），仅在信任的 Host 上启用，并考虑关闭规则的正文匹配或正文投递。
- 只安装来自 npm 插件包或本项目 GitHub Release 的 APK；不要在安装来源不明时授予 Shizuku、
  无障碍、推送通知权限或通知使用权。正式 APK 包名为 `com.magiccrazyman.dsh.androidcontrol`，签名和版本可通过
  `helper-manifest.json` 与发布校验文件核对。
- App 不请求 root；Shizuku 使用 ADB shell 身份（UID 2000）仍拥有较高权限，授予 shell
  能力意味着受信任的 DSH 可以以该身份执行命令。配对私钥保存在 Android Keystore 中，
  配对记录加密后保存在应用私有存储，Host 只保存设备公钥，但设备在授权范围内的数据仍会
  按你的授权被远程读取或操作。
- 发现异常时立即在 App 中点击「暂停常驻连接」或「解除配对」，并在 DSH 的
  「设置 → Android 设备」中撤销设备；必要时撤销 Shizuku/无障碍授权并卸载 App。不要在
  怀疑主机不可信时继续重连或重新配对。

## 工具

| 工具 | 作用 |
|---|---|
| `android_status` | 连接方式、机型/系统、分辨率、前台应用、屏幕/锁屏/电池状态 |
| `android_location` | 手机物理位置（WGS84 经纬度、精度、年龄、provider）；默认返回缓存，无缓存或 `fresh: true` 时尝试新定位 |
| `android_notify` | APP 模式向手机通知栏推送标题与正文（`text` 必填、`title` 可选）；需要 `notify` scope（推送通知）与推送通知权限 |
| `android_notifications` | 读取通知：`list` 返回 Host 内存中的最近通知，`active` 查询手机当前通知栏快照；可按需把通知图标/图片作为图像附件返回；需要 `notifications` scope 与系统通知使用权 |
| `android_notification_watch` | 创建/列出/删除通知触发规则，把匹配通知投递到已有 Schedule 任务；需要 `notifications` scope、通知使用权与 Schedule 服务 |
| `android_connect` | 列出 USB / 记忆的无线端点 / mDNS 端点；强制无线重连（只认真正起来的无线传输） |
| `android_stream` | 启动/停止/查看无头视频流帧缓冲；供重复或低延迟截图复用 |
| `android_screenshot` | 截图并以图像块交给视觉模型；有活跃视频缓冲时默认走缓冲，否则用 adb 并返回前台/锁屏/安全窗口元数据 |
| `android_ui` | UI 树：可点击/可输入/可滚动元素 + 文本 + bounds + 元素 id |
| `android_tap` | 按截图坐标或元素 id 点击 |
| `android_swipe` | 滚动 / 拖拽 |
| `android_key` | back / home / recents / enter / delete / power / wakeup / … |
| `android_text` | 向焦点输入框输入文本，支持中文与 emoji，可 `clear` |
| `android_app` | 启动 / 停止 / 列出应用、查询前台 Activity |
| `android_screen` | wake / sleep / unlock / stay-awake / brightness / headless / restore |
| `android_shell` | 原始 adb shell 逃生舱（可在配置中关闭） |
| `android_push_file` | 将 Session 工作区内一个普通文件复制到手机（默认不覆盖已存在目标） |
| `android_pull_file` | 将手机上一个普通文件复制到 Session 工作区（默认下载到工作区内、同目录重名不覆盖） |
| `android_list_files` | 列出手机允许目录（默认 `/sdcard`），定位要拉取的文件 |

`android_stream` 不向模型发送视频：它使用独立的 H.264 scrcpy 会话并在宿主机缓存最新 GOP，
与浏览器面板的 H.265/H.264、音频和分辨率/帧率设置互不影响；
活跃期间 `android_screenshot` 默认 `source: "auto"` 用 `ffmpeg` 按需解码最新帧，不再调用 adb
截图；缓冲不可用时自动回退 adb，`source: "adb"` 可强制无损 PNG 截图与元数据查询。
缓冲截图受 `scrcpyMaxSize` 限定的流分辨率约束、为有损 JPEG，且不自动唤醒手机；适合多次
观察或对截图延迟敏感的流程，结束时调用 `android_stream action: "stop"`（空闲
`streamTtlSeconds` 后也会自动释放）。缓冲截图返回 `source`、`frameAgeMs`，回退时带
`fallbackReason`。

## 设备定位

`android_location` 返回手机位置（`latitude`/`longitude` 为 WGS84 十进制度、`accuracyMeters`、`ageMs`、`fixTime`、`provider`、`source`、`mock`）。默认优先返回最近的缓存位置；没有缓存或传 `fresh: true` 时尝试获取新定位，`timeoutMs` 默认 10000（1000–30000）。

- **APP 模式（不走 adb shell）**：使用 helper App 自身的 Android 定位权限（`ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION`）与常驻服务的 `location` 前台服务类型，不经过 Shizuku，也不需要 `shell` scope。需要 DSH 所有者授予 `location` scope、手机本机接受“定位”，并在 helper App 中点击“授权定位权限”。既有配对升级 helper/Host 后，可在两边权限设置中补授 `location`，无需重新配对；旧版 helper 需先升级。未授予 scope/权限或旧 helper 会明确报错，不会退回 shell。
- **adb 模式**：随包的小探针 jar 通过 `app_process` 以 shell 身份读取 `LocationManager`，不安装 APK，也不修改系统定位开关。ColorOS 14 的 `dumpsys location` 会把坐标脱敏为 `xx.xx****`，因此不使用它作为位置来源。
- 两者都要求手机系统定位已开启。`fresh` 可能短暂激活 GPS/网络定位；室内/信号差时可能超时，此时会返回缓存并附 `freshError`，否则返回可操作错误。坐标为 WGS84，不做逆地理编码；`mock: true` 表示位置被模拟。skill 要求仅在任务确实需要手机位置时调用，不轮询、不修改系统设置，也不在日志或状态文件保存坐标。

## 手机通知

`android_notify` 在 APP 连接模式下向手机通知栏推送一条通知。`text` 必填（非空，最多 2000 字符），`title` 可选（默认 `DSH 通知`，最多 120 字符）；通知使用独立渠道「DSH 代理通知」，支持展开长正文，点击打开 helper App，用户可在通知栏手动清除。通知正文不写入插件日志或 `state.json`。

- **APP 模式**：需要 DSH 所有者授予 `notify` scope（“推送通知”）、手机本机接受「推送通知」，并在 helper App 中允许系统通知权限（Android 13+ 为 `POST_NOTIFICATIONS`；App 内提供「推送通知权限」状态与按钮，应用或渠道通知被关闭时也会提示）。`notify.post` 由 helper 原生通知实现，不经过 Shizuku，也不需要 `shell` scope。既有配对升级 helper/Host 后，可在两边权限设置中补授 `notify`，无需重新配对；旧版 helper 需先升级。未授予 scope/权限或旧 helper 会明确报错，不会退回 shell。
- **adb 模式**：不支持 `android_notify`，会返回明确错误。

### 读取通知与通知触发自动化

`android_notifications` 读取其他 App 的通知，使用独立于推送的 `notifications` scope（“读取通知”）和 helper 的 Android 通知使用权：

- **授权**：在 helper 内点击「打开通知使用权设置」，在系统设置中为「DSH 通知读取服务」开启通知使用权；配对新邀请时勾选「读取通知」。只能由用户手动开启，无法由 App 自行授予。
- **active**：向手机查询当前通知栏快照，包含开启监听前已存在且仍在通知栏的通知；已被清除、撤回或重启后消失的历史通知无法获取。
- **list**：返回 Host 内存中最近收到的通知（最多 100 条/15 分钟，不落盘）；断线期间的通知不补发。
- **来源设备**：工具结果带 `serial`（`app:<deviceId>`）与 `deviceInfo`（配对名称、型号、厂商、Android 版本、helper 版本、在线状态）；自动化观察的 `device` 字段包含对应的设备 id/名称/型号/厂商/系统与 helper 版本，因此 DSH 可以区分是哪个设备传来的通知。
- 图标与图片：通知会带 `images` 字段列出可用类型（`smallIcon` / `largeIcon` / `picture`）。默认 `includeImages: true` 会把通知图片、大图标、小图标按优先级缩成有界缩略图并作为图像附件返回给模型（`imageLimit` 默认 4，范围 1–8；小图标仅在前两类不足时补充）；设为 `false` 可只返回元数据。图片只在通知仍处于当前通知栏时可取；模型不接受图像或附件服务不可用时只返回元数据与警告。**附件会保存到 DSH 的附件存储并进入会话**，与截图附件行为一致。自定义 `RemoteViews` 内的图片、MessagingStyle 消息中的内嵌图片等未通过标准 extras 暴露的内容仍无法提取。
- 通知内容只通过已认证的设备通道传输，默认只在 Host 内存和投递到自动化会话时出现；不写日志、`state.json` 或规则文件。Android 15 起系统可能隐藏被标记为敏感的通知正文并标记 `contentMayBeRedacted`，可通过 helper 的敏感通知读取授权显式解除；使用自定义 `RemoteViews` 的通知可能没有可读标题/正文。
- **敏感通知正文授权（Android 15+）**：系统默认会对未被信任的通知监听器脱敏敏感通知正文。helper App 在 Android 15+ 显示“敏感通知读取”状态；Shizuku 可用时提供“允许读取敏感通知”按钮，授权前展示风险警告并二次确认，经 Shizuku 写入当前 helper 包的 AppOps 后自动重连通知监听。该授权不新增 DSH scope，仅影响当前 helper 包，可随时撤销；开启后敏感正文可能经已授权的通知读取发送给 DSH，并进入自动化会话记录。Android 15 以下或 Shizuku 不可用时不显示该按钮。

`android_notification_watch` 用规则把匹配通知投递到已有 Schedule 任务：

1. 先用 `schedule_create` 创建任务，写好收到通知后要执行的提示词并取得任务 id。
2. 调用 `android_notification_watch action=create`，指定 `taskId`、`packages`（必填 allowlist，最多 20 个包名）以及可选 `titleContains`/`textContains`、`includeOngoing`、`includeText`、`minIntervalSeconds`。
3. 匹配通知会作为 Schedule source 观察数据投递到目标任务会话；任务提示词保持不变。观察数据包含 `device` 来源设备信息与 `images` 类型列表，但不包含图片二进制；需要看图时可在会话中调用 `android_notifications`。规则只保存匹配条件和任务 id，不保存通知正文。
4. 规则只响应 helper 连接期间的新事件，连接/重连时不会重放已有活跃通知；使用 `action=list` 查看状态、`action=delete` 删除规则。

在「设置 → Android 设备」页面的「4. 通知规则」可以看到每条规则的名称/说明、来源设备、匹配条件、目标自动化任务及其提示词、上次匹配/投递状态与累计投递次数，并可暂停/启用、删除或新建规则（选择已授予「读取通知」的设备与启用中的 Schedule 任务，填写包名、关键词、是否投递正文和最短间隔）。规则配置保存在 `${DSH_HOME}/android-control/app-notification-rules.json`，只含匹配条件和任务绑定，不保存通知正文。

旧版 helper 或旧配对需要升级 helper APK 并重新配对（包含 `notifications`）；读取与推送 scope 相互独立。

## 实时画面面板

Web UI 右下角的悬浮按钮（图标即仓库中的 `plugin/icon.webp`）打开后：

- **视频流（默认）**：scrcpy-server 采集 + H.264/H.265 编码，WebCodecs 解码到
  canvas，最高 60 fps、静止画面约 10 fps。只有当手机有硬件 HEVC 编码器且当前浏览器
  支持 HEVC 解码时才启用 H.265；没有已保存的编码选择时，支持则默认 H.265，否则
  H.264。用户在详细信息里选过编码后会保存到 localStorage，下次优先尝试已保存的
  选择；若已保存 H.265 但当前环境不支持，会自动回退 H.264，弹出 Warning 消息
  「已自动退回 H.264」，完整原因显示在详细信息浮窗的「提示信息」行。连接或解码最终
  失败时停留在视频流视图并提示「视频流失败」，不会自动切换到图片流；可点「刷新」
  重试，或在右侧栏手动切换到图片流
- **图片流**：手动切换到 MJPEG（2–3 fps）；浏览器不支持 WebCodecs 时默认使用图片流
- **声音（可选）**：视频流模式下展开右侧栏点「切换手机声音」按钮可在浏览器中同步播放手机声音。默认关闭；
  点击后宿主以 Opus 48 kHz 双声道采集手机播放输出，浏览器用 WebCodecs `AudioDecoder` 解码、
  Web Audio 播放，并按统一 PTS 时钟把解码画面延迟到与声音对齐（约 120 ms 抖动缓冲，卡顿或积压时
  自动重锚/丢弃旧包）。需要手机 Android 11+、浏览器支持 `AudioDecoder` 与 `AudioContext`，且必须在
  用户点击手势内启动音频输出；音频不可用会弹出 Error 消息，不影响视频。图片流模式不支持声音，
  收起面板、切换设备或离开视频流会释放音频资源。
- **无边框主面板与右侧栏**：画面就绪后镜像画面本身就是面板，没有卡片边框、标题栏或底部工具栏
  （加载与选设备阶段仍是紧凑卡片），仅保留与画面圆角匹配的浮窗阴影。圆形控件按钮贴在画面右边缘：默认仅左侧约 40% 被画面遮盖（外侧约 60% 可见），顶部为
  「关闭」（hover 时图标与边框变红），底部自上而下为「虚拟键盘」「唤醒」「展开」，右下角保留贴角的深色斜线缩放手柄
  （固定深色、无背景，仅右下三角区域响应指针）；悬停或用键盘
  聚焦任一按钮时向外滑出显示完整按钮（带过渡动画）。画面顶部中央默认隐藏悬浮拖动条，
  悬停该位置（或 Tab 聚焦拖动条）时半透明拖动条自上而下滑出，按住可移动整个面板。
  点「展开」后，全部 14 个功能按钮出现在「关闭」与「收起」之间，自上而下可滚动但不显示滚动条：
  关于（版本信息）、切换设备、详细信息、刷新、切换视频流/图片流、切换手机声音（图片流时禁用）、
  录制视频、截图、文件传输、输入框、粘贴板、回控、虚拟键盘、唤醒。点「收起」、按 Esc（没有打开
  的弹层时）或收起主面板会回到默认半掩态；点击侧栏外部不会自动收起。点任一功能按钮后侧栏保持
  展开，方便连续操作；展开后的按钮列与画面右边缘留出 6px 间距并向下对齐（贴近「收起」按钮），
  激活/高亮按钮使用不透明底色、不会透出下方画面；按钮全部是图标按钮，悬停显示提示，禁用时
  （如录制中禁止刷新/切换画面/切换声音）仍保留原因提示
- **截取当前画面**：右侧栏「截图」按钮把当前视频流（解码画布的原始像素）或图片流（当前
  JPEG 帧）编码为 PNG 下载到浏览器所在电脑，完全在客户端完成，不经过手机或 Host。
  文件名使用本地时间（`android-screenshot-YYYYMMDD-HHmmss-SSS.png`）；输出保持流帧
  原始尺寸，不包含点击标记、手势线、受保护内容提示或面板缩放，图片流的分辨率等于
  当前 MJPEG 编码尺寸。画面未就绪、重连中或已知当前窗口为 `FLAG_SECURE` 时按钮禁用；
  解码/编码失败会弹出 Error 消息，不会下载空文件
- **录制视频**：右侧栏「录制视频」按钮在浏览器本地录制当前视频流，再点一次（方形停止按钮）即把
  录到的内容自动下载为视频文件，全程不调用 Host 路由、adb 或手机。视频轨来自镜像解码
  canvas（固定 30 fps，输出分辨率等于画布尺寸，只含流帧本身，不含点击/手势标记与面板
  缩放）；声音已开启且 Web Audio 就绪时一并录制。格式按浏览器支持情况选择：优先
  MP4（H.264/AAC），否则 WebM（VP9/VP8 + Opus），不支持时按钮禁用并提示。文件名
  `android-recording-YYYYMMDD-HHmmss-SSS.mp4|webm`。录制期间会禁用切换画面模式、声音和
  刷新；收起面板、切换设备/编码、流重连/切换画面模式、画面分辨率变化、检测到
  `FLAG_SECURE` 或页面隐藏时，会自动结束并导出已录部分；刷新/关闭页面前会提示确认。
  录制是浏览器二次编码而非原始码流直存；未开启声音时录成无声视频，需要在录制前先打开
  声音。后台标签页不保证持续录制，长录制以 Blob 分片保存在页面内存中，受浏览器 Blob
  上限影响
- **输入**：右侧栏「输入框」按钮打开输入条；点击画面命中输入框时会自动弹出输入条。输入条是贴在画面底部的
  半透明浮层（不改变面板尺寸、不触发回控，右侧留出缩放手柄位置）；
  输入条打开时先读取手机当前输入框内容并填入（密码框不载入），光标移到末尾；
  同步采用“完整目标文本 + 单调 revision”：客户端串行只发最新状态，Host 按上次
  成功应用的文本计算最小编辑并在一次控制事务/独占段内完成退格、文本与回车，
  快速输入/删除不会乱序，失败也不会用旧基线回滚。中文输入法组合期间暂停、
  组合结束再提交；「确认」按钮发送文本并回车。ASCII 走 scrcpy 控制通道，
  **中文/emoji 自动改走 ADBKeyboard**（需安装并启用 ADBKeyboard）；检测来自
  `dumpsys input_method` 的编辑器信息，`imeOptions` 为搜索/发送/完成等动作时
  提示"可回车确认"。读取优先使用可选的字段读取助手；否则使用
  `uiautomator dump`（其 UiAutomation 与 GKD 自动化模式等互斥，失败时输入条会
  提示并退回兼容输入，仍保证顺序与原子发送，但无法载入手机已有内容）。
  APP 连接模式下优先通过 helper 的无障碍能力（`ui.field`、无障碍文本替换和输入法动作）
  读写焦点字段、检测输入状态，不依赖 Shizuku，也无需切换 ADBKeyboard；需要已启用无障碍
  的新版 helper。缺少无障碍或 scope 时禁用相关入口并提示；只有已授权 Shizuku 时才回退到
  键盘输入与 ADBKeyboard 路径。工具栏返回/主页/最近任务与音量在 APP 模式下走原生无障碍/
  音频能力，其余按键、修饰键与 F 键等需要 Shizuku。
- **虚拟键盘**：侧栏「虚拟键盘」按钮（默认半掩态也常驻）打开独立的虚拟键盘浮窗（可拖动、记住位置）。
  提供 104 键（含数字小键盘）和 84 键（无小键盘、75% 紧凑 ANSI）两套标准布局，
  标题栏切换并记忆选择，默认 104 键；工具栏有返回/主页/最近任务键。Shift/Ctrl/Alt/Win
  为粘性修饰键，CapsLock 本地切换；可打印字符、退格、回车参与现有输入条同步，
  方向键/功能键/F1–F12 等通过 `/android/key` 发送。输入条与镜像面板互斥：虚拟键盘
  关闭时输入条在画面面板，打开时移动到键盘窗口；点击手机输入框只自动弹出输入条，
  不打开虚拟键盘窗口。打开虚拟键盘窗口时自动切换到 ADBKeyboard（需已安装），关闭时
  还原原输入法；首版按键不支持长按连发，数字小键盘固定按数字/运算符发送。
  收起主面板时会同时关闭虚拟键盘窗口并恢复输入法。
- **虚拟键盘捕获模式**：键盘窗口工具栏「捕获」按钮开启后，电脑键盘按键按
  `KeyboardEvent.code` 映射为 Android keycode/metaState 直接发送到手机（复用
  `/android/key`，优先 scrcpy 控制通道，回退 adb），按下物理键时高亮对应虚拟键帽，
  松开时恢复（长按/重复按键期间保持高亮），适合
  Termux 等终端；支持字母/数字/符号、Shift/Ctrl/Alt/Win 组合、Tab、Esc、方向键、
  Home/End、PgUp/PgDn、F1–F12、Insert/Delete 及小键盘（CapsLock 合成 Shift，
  小键盘按 NumLock 状态映射）。开启时隐藏并关闭输入条（捕获期间禁用「输入框」），
  退出后恢复原状态；点击键盘窗口外、窗口失焦、切换页面或关闭键盘/主面板都会自动退出，
  捕获模式优先通过共享面板 WebSocket（`/android/panel.ws`）按顺序发送按键，避免逐键
  HTTP 往返；通道不可用时自动回退 HTTP `/android/key`，状态行显示当前通道。
  基础捕获无法拦截浏览器保留快捷键（Ctrl+W/T/N/L/R、F5 等），
  捕获开启时会检测 `navigator.keyboard.lock`：不存在时直接提示不支持键盘锁定；存在时
  尝试 Keyboard Lock（不请求全屏），成功则状态行显示「完整捕获」，权限被拒或失败时
  提示原因并保持基础捕获；退出捕获时自动 unlock。修饰键本身不单独发送，长按由浏览器
  重复事件逐次发送。
  用鼠标点击虚拟键盘按键时同样按下即高亮、松开即恢复，并移除按钮焦点描边与
  Chrome 深色 color-scheme 下的原生边框，避免点击后留下白色高亮框。
- **打开流程**：展开面板后先显示加载圈，异步获取 `/android/devices`；随后检查
  localStorage 记忆的设备——没有记录或设备不在线则只展示设备选择列表，记忆设备
  在线则直接进入画面
- **设备列表**：侧栏「切换设备」按钮弹出设备列表浮层（按按钮位置在左侧优先/视口内自适应定位，
  不撑高面板；点击弹窗外、按 Esc、选中设备或收起面板时关闭），列出所有已连接手机（同一台
  手机的 USB 与 Wi-Fi 按 `ro.serialno` 归到一组），每台手机下列出它的 USB / Wi-Fi
  选项，点击即切换；详细信息的「设备」行只做展示。列表只显示 adb **已经建立**的传输：
  每台手机最近用过的无线端点记在 `state.json` 的 `endpoints` 里，掉线或 adb server
  重启后由后台自愈补回。选择会持久化，并同时作用于面板回控与 `android_*` 工具
- **关于（版本信息）**：侧栏「关于」按钮打开/关闭版本弹层，同时显示 Client 版本与 Host 版本
  （`GET /android/version` 报告当前 Host 插件版本，不依赖手机连接）；两者不一致时提示
  强制刷新页面（Ctrl+F5），便于发现浏览器缓存了旧版 `client.js`。加载与选设备卡片的
  标题栏仍保留悬停/点击 ⓘ 的版本 tooltip
- **唤醒**：侧栏「唤醒」按钮（默认半掩态也常驻）发送 `POST /android/wake`，点亮屏幕并划开非安全锁屏
  （息屏放置后画面黑掉时用它恢复；安全锁屏无法从 adb 解锁）
- **充电不休眠**：面板不再自动打开开发者选项的「充电时屏幕不休眠」（scrcpy 启动参数
  已移除 `stay_awake`）；需要边充电边保持亮屏时，在「详细信息」浮窗里手动点击
  「充电不休眠」一行切换。打开面板、切换设备或打开详细信息浮窗时会从手机同步当前状态
  （`GET /android/info` 的 `stayAwake` 字段）；切换通过 `POST /android/stay-awake`
  写入 `stay_on_while_plugged_in` 并回读确认
- **受保护内容提示**：当前焦点窗口设置了 `FLAG_SECURE`（银行/支付页、DRM 视频、
 系统密码键盘等）时，画面会显示「受保护内容」提示，说明系统屏蔽了这些区域，
  但点击/滑动/按键仍然有效；`android_screenshot` 返回里也会附带 `secureWarning`
- **画面缩放**：拖动画面右下角贴角的深色斜线手柄（Lucide `handle-bottom-right`，图标放大到
  24px、固定深色且悬停不变色/不显示背景；仅右下三角形区域响应指针，避免遮挡圆角处的回控）
  调整手机画面大小，画面始终锁定当前设备画面的
  宽高比，不会拉伸或改变采集分辨率；聚焦手柄后也可用方向键微调，双击恢复默认宽度。
  尺寸以画面面积保存到 localStorage（`dsh-android-control-panel-size`），因此切换到
  不同分辨率/宽高比的设备时会尽量保持相同的视觉面积（视口不足时才临时缩小）；旧版
  50%–200% 缩放比例会在首次取得真实画面比例时自动迁移
- **详细信息浮窗**：侧栏「详细信息」按钮打开独立可拖动浮窗（首次打开贴在主面板旁，
  位置记入 localStorage，不占用主面板高度）；显示手机型号、手机名称、分辨率、浏览模式、
  帧率（视频流下附实时码率）、编码、充电不休眠、调试日志、提示信息；视频流下点「编码」
  一行的下拉框可选择 H.264/H.265，选择会保存到 localStorage；手机不支持硬件 H.265
  编码或浏览器不支持 HEVC 解码时，下拉框仍保留 H.265 选项但禁用（显示「不支持」）。
  点「充电不休眠」一行手动开关开发者选项的「充电时屏幕不休眠」，点「调试日志」一行
  开关诊断（关闭时 `/android/diag` 与 `stream.log` 完全不工作）；「提示信息」行显示最近
  一条通知的完整描述（原因、坐标/耗时等），没有时显示「—」；标题栏可拖动，
  ✕ 只关闭浮窗，收起主面板时同时关闭
- **镜像画面内消息提示**：面板改用类似 ElementPlus Message 的消息，显示在镜像画面容器
  （`.dsh-android-viewport`）内右上角并随画面范围裁剪，不会覆盖整个 DSH 页面；默认 3 秒
  自动消失，最多同时堆叠 5 条，主面板底部不再显示提示区。消息按级别配色：Error（红色）用于
  不可恢复的失败（点击/输入/截图失败、连接失败等），Warning（橙色）用于可恢复的降级或
  自动回退（H.265 回退 H.264、声音不可用、回退 SDK 鼠标、多点触控不可用等），Info（蓝色）
  用于一般通知（已切换设备、截图、唤醒、声音、充电不休眠、录制导出完成等）。点击、拖动、
  滑动、输入同步、按键等**回控成功消息不弹出 Message**，只更新详细信息浮窗的「提示信息」行，
  避免连续操作刷屏；「发送点击…」「连接中…」等进行中状态同样只更新「提示信息」行。消息只
  显示简短文案，完整描述同步到「提示信息」行；自动重试产生的相同 Error/Warning 消息在
  5 秒内去重，避免断线重连刷屏
- **录制灵动岛**：录制视频时不弹出录制消息，在镜像画面容器（`.dsh-android-viewport`）内
  顶部居中显示类似手机灵动岛的深色胶囊（录制图标 + 已录时长）并随画面范围裁剪；录制完成
  或失败后再弹出对应的 Info/Warning/Error 消息，导出详情写入「提示信息」行
- **回控输入模式：触摸（默认）与鼠标（实验性）**：短按侧栏「回控」按钮开关回控，**长按**
  （或对按钮右键）弹出模式选择弹窗，可在「触摸（默认）/鼠标（实验性）」之间切换；选择
  写入浏览器 localStorage，下次打开沿用。自动识别模式已隐藏，旧版本保存的自动识别或
  非法值按触摸处理。弹窗还会显示当前检测到的输入能力（触摸设备、鼠标设备或触摸 + 鼠标）
  和最近一次指针类型。长按不会误触发回控开关。
  - **触摸**（默认）：保持原有行为（点击、拖动、长按、长按拖拽、触屏多指）。鼠标左键也按
    触摸发送（兼容只习惯鼠标点击的场景）；右键/中键不开始触摸手势，也不拦截浏览器菜单。
  - **鼠标（实验性）**：默认通过 scrcpy UHID 创建虚拟 HID 鼠标，Android 会显示**原生系统
    鼠标指针**。
    浏览器绝对坐标被映射为 UHID 相对位移；左/右/中键由一只独立的虚拟鼠标设备发送，右键
    触发 Android 上下文菜单、中键为三级键，拖动是真实的鼠标拖动（约 20 Hz 更新），滚轮
    仍走既有原生滚动注入，侧键仍映射返回/前进；画面上的浏览器右键菜单会被抑制。需要
    视频流、画面已就绪、面板 WebSocket 可用，以及手机 shell 可读写 `/dev/uhid`，没有 adb
    回退；若 `/dev/uhid` 不可用，宿主会自动回退到 SDK 鼠标注入（无系统光标、左键按触摸
    注入，悬停可能没有可见反馈）并弹出 Warning 消息（详情见详细信息「提示信息」行）。
    图片流下左键自动回退为触摸点击，右键/中键提示不可用。为避开 Android 的指针加速
    （VelocityTracker 在 40 ms 无移动后
    重置），宿主用 6 只虚拟悬停鼠标轮换发送 16 位相对位移报告（约 50 Hz，每只设备间隔
    ≥100 ms），按钮/拖动由第 7 只设备发送并限制在 50 ms 间隔；网络极端抖动导致同一设备
    两次报告不足 40 ms 时 Android 可能加速该次位移，重新启用鼠标模式或旋转屏幕会重新校准。
    悬停是否产生 App 内视觉反馈仍取决于目标 App（本机实测 Android Chrome 页面内容不派发
    hover 的 pointermove，但系统鼠标指针可见，点击/右键/拖动均正常）。
- **点击/长按/拖拽回控**：开启后点击画面发送 `tap`，拖动画面发送 `swipe`
  （位移 < 8 px 视为点击，否则按手势时长发送滑动，80–1500 ms）；按住不动约 0.55 s
  触发**长按**，长按后继续拖动即进入**长按拖拽**（如拖动桌面图标换位置）：
  宿主保持手指按下，实时转发移动事件，抬手时在落点释放。面板操作走 scrcpy 控制
  通道（毫秒级注入、真实移动事件），没有视频流时回退到 adb（长按为同点
  `input swipe`，拖放为 `input draganddrop`）
- **触屏多点触控**：触屏浏览器在视频流、回控开启且面板 WebSocket 可用时，第二根手指
  按下会进入原始多指模式，支持双指缩放/旋转及最多 10 个同时触点（含长按占用的
  虚拟手指）。原始指针以 `DOWN` / `MOVE` / `UP` 走 scrcpy 控制通道，逐指抬起，
  剩余手指继续原始拖动，不会在最后误触发单指点击/滑动；长按拖动中加入第二指、
  第二指抬起后可继续拖动第一指。移动按帧合并发送，多指期间滚轮被丢弃。图片流、
  关闭回控、无控制通道或面板 WebSocket 断开时忽略额外手指并保留单指回退；目标 App
  若不处理多指手势则无效果。普通鼠标只有一个指针，触控板捏合在浏览器里是
  `Ctrl+滚轮`，不属于本功能；新多指手势会排在尚未结束的单指合成点击/滑动之后
- **滚轮回控**：回控开启且使用视频流时，在画面上滚动鼠标滚轮或触控板会按指针位置
  向手机发送 Android 原生滚轮事件（`MotionEvent.ACTION_SCROLL`，来源为鼠标，不是
  触摸滑动），方向与常规鼠标滚轮一致：上滚向上、下滚向下。支持纵向、横向和 Shift+
  纵向转横向；一个标准滚轮档位约为 1 个 Android 滚轮单位，触控板的小数位移也会发送。
  高频事件约 16 ms 合并，同一时间只有一个请求在途；在途期间每轴最多积压 16 单位，
  不会无限排队，网络/控制通道较慢时最后一批可能稍晚到达；`Ctrl/Cmd+滚轮` 仍留给
  浏览器缩放。图片流、回控关闭或
  画面未就绪时不拦截主机页面滚动；控制通道不可用也不会降级成滑动。目标页面若不
  处理通用滚轮事件则不会滚动
- **鼠标侧键回控**：回控开启且设备就绪后，在手机画面上按鼠标的后退/前进侧键，会分别
  向手机发送 Android 的 `KEYCODE_BACK` 与 `KEYCODE_FORWARD`。仅当侧键按下的起点在
  画面内时接管，并取消浏览器默认的前进/后退；回控关闭或指针在画面外时仍由浏览器
  处理。视频流、图片流以及没有控制通道时的 adb 按键回退都可用。浏览器需要把侧键作为
  鼠标 button 3/4 交给页面；Chrome/Edge 和较新的 Firefox 可以识别并允许取消默认导航，
  旧版 Firefox、部分 Safari，以及 Options+ 或桌面环境把侧键改写成键盘事件/直接消费时
  无法被页面识别，纯 Web 没有通用绕过。返回键基本通用；前进键交给当前 App 处理
  `KEYCODE_FORWARD`，不支持的应用不会响应，Android 也没有全局前进操作
- **收起**：侧栏「关闭」按钮（默认半掩在画面右上边缘）关闭面板，同时断开 WebSocket 与解码器，Host 随即停止采集
- **拖动与位置联动**：悬浮按钮可直接拖动；打开的面板可悬停到画面顶部中央唤出半透明拖动条
  后按住拖动（方向键可 16px 微调），也可按住任意侧栏按钮拖动（位移小于 4px 仍按点击处理；
  拖拽画面继续用于回控）。按钮位置是锚点（写入 localStorage），面板打开时以
  「画面 + 右侧栏外伸」的整体贴着按钮朝屏幕中心展开，收起时再由画面位置反推按钮位置；
  面板与侧栏位置始终钳制在可用视口内（右侧预留 38px 外伸，避免展开或悬停时按钮出界），
  面板尺寸变化（首帧到达、切换视图）会自动重新摆放，避免被视口裁掉；详细信息浮窗可拖动
  标题栏，位置独立记忆，首次打开时默认避让整个侧栏外伸。
  Windows 桌面端把窗口顶部标题栏画成窗口拖拽区；插件识别到 DSH 的
  `data-windows-titlebar` 标记后，会把悬浮按钮、镜像面板及各独立浮窗的拖动、
  初始摆放和保存的旧位置都限制在标题栏以下（沿用 8px 边距；原生全屏时取消这一
  限制）。因此顶部整条区域只用于窗口操作，浮层不会盖住原生窗口按钮。

### 文件传输

侧栏「文件传输」按钮打开独立的「文件传输」浮窗（可拖动、记住位置，与键盘/详情一样
在收起主面板、关闭浮窗或切换设备时关闭）：

- **浏览手机目录**：默认从 `/sdcard` 开始，支持上一级、面包屑、根目录切换
  （`/sdcard` 与 `/data/local/tmp`）、显示隐藏文件、刷新；目录按目录优先排序，文件显示
  大小/时间。符号链接与特殊文件只展示、不可传输，超出 5000 项的目录会截断提示。
- **上传**：点击「选择文件」多选或把文件拖入浮窗，按队列上传到当前目录。浏览器先显示
  上传到宿主的百分比，随后显示「写入手机…」（adb 阶段不伪造百分比）；手机已有同名
  文件时在该项上选择「覆盖 / 跳过」，支持取消、重试与移除。文件浮窗打开期间会在捕获
  阶段接管外部文件拖拽：拖到浮窗内才会上传，拖到页面其他位置会被忽略，不会触发 DSH
  会话的拖放遮罩，也不会把文件同时附加到当前会话；关闭浮窗后恢复 DSH 原有拖拽行为。
- **下载**：文件行右侧下载按钮。支持 `showSaveFilePicker` 的 Chromium/Edge（HTTPS）
  会先选择保存位置，再流式写盘并显示进度/取消；不支持时退回内存 `Blob` 下载，超过
  256 MiB 会提示使用支持流式写盘的浏览器。
- **取消与清理**：关闭浮窗、收起主面板或切换设备会中止面板排队/进行中的传输；Host
  先写临时文件、校验字节数后再原子改名，失败/取消不会留下半截目标文件。面板关闭
  传输时通过 HTTP 连接关闭触发取消，远端临时文件（`.dsh-part-*`）会被清理。
- **Agent 工具**：`android_push_file` / `android_pull_file` / `android_list_files`。
  远程路径必须在 `fileRoots` 内（默认 `/sdcard`、`/data/local/tmp`），本机路径必须
  在 Session 工作区内；仅普通文件，不能传输整个目录（请先打包）、不删除、不重命名、
  不自动安装 APK。覆盖已有文件默认关闭，开启前应先征得用户同意。传输启动时固定当前
  设备序列号，运行期间切换活动设备不会串机；按设备独占排队，不阻塞截图、镜像与回控。

### 剪贴板同步

侧栏「粘贴板」按钮打开「剪贴板同步」浮窗，在浏览器与当前镜像手机之间同步**纯文本**
剪贴板。手机侧复用已运行的 scrcpy 控制通道（以 shell 身份读取/写入），不需要修改字段
读取助手或新增权限；详情见 [docs/clipboard-sync.md](docs/clipboard-sync.md)。

- **悬停快捷按钮**：展开侧栏后悬停「粘贴板」按钮，其左侧会垂直弹出「手机同步到浏览器」「浏览器同步到手机」
  两个圆形按钮（下载/上传图标，弹出与移出收起均带过渡动画），点击执行一次手动同步并在画面右上角提示结果；成功时不打开浮窗，
  需要手动复制/粘贴兜底或浏览器剪贴板 API 不可用时自动打开「剪贴板同步」浮窗。点击「粘贴板」按钮本身仍打开/关闭浮窗。
- **静默同步开关**：默认关闭，打开后只在 DSH 页面处于前台（标签可见且窗口聚焦）、
  浏览器仍持有有效用户手势、镜像控制会话可用时自动同步。手势过期、页面失焦/隐藏、
  切换设备、断开镜像或关闭开关会立即停止；不排队，也不补同步暂停期间的内容。重新获得
  手势后的第一次观察只建立基线，不立即传输已有剪贴板；只有之后的新变化会同步。开关
  状态记在浏览器本地，开关打开本身不会传输当前内容。
- **自动方向**：手机 → 浏览器在有效手势窗口内约每秒读取手机，发现新的纯文本后写入浏览器；
  浏览器 → 手机只由本页面中新发生的复制/剪切触发，复制默认动作完成后读取实际内容再发送。
  不监听其他标签页/应用中的复制，不轮询浏览器剪贴板，不自动粘贴到手机输入框。若浏览器在
  写入时已经失去有效手势或拒绝权限，自动同步暂停，等新的手势从基线重新开始。
- **手动兜底**：手机 → 浏览器、浏览器 → 手机两个按钮在开关关闭时也可用。写入浏览器因手势
  过期失败时保留文本并提供“再次复制到浏览器”；浏览器读取被拒或页面不是安全上下文时提供
  粘贴框（按 Ctrl+V 后发送），不支持直接写入时提供只读文本框手动复制。手动操作也会更新
  自动同步的去重基线。
- **权限与限制**：自动模式需要 HTTPS/localhost 安全上下文和异步 Clipboard API（主要支持
  桌面 Chromium/Edge）；开启开关会尝试申请一次权限，被拒绝或不支持时保持关闭，不反复弹窗。
  仅支持纯文本，图片、HTML、文件列表等不同步；剪贴板正文不保存、不写日志，关闭浮窗或切换
  设备会清除界面里的临时文本。Android 系统在写入剪贴板时的预览/提示无法屏蔽；锁屏时空、
  非纯文本或无法读取在协议上无法完全区分，统一提示当前不可读取。

实现细节见 [docs/architecture.md](docs/architecture.md)。

## Skill

模型侧的 `android-control` skill 内置在 [plugin/lib/skill.md](plugin/lib/skill.md)，由插件通过 `ctx.skills.register` 注册，按需加载。它覆盖：

- 观察 → 行动 → 复验循环，禁止盲点连击
- 设备定位（`android-location` skill）：缓存/fresh 取舍、权限与关闭定位处理、WGS84 与隐私边界
- 手机通知（`android_notify` / `android_notifications` / `android_notification_watch`）：仅 APP 模式；推送使用 `notify`，读取与自动化使用 `notifications`，两者相互独立；按需使用，不把通知正文持久化到日志或状态文件
- 截图坐标、元素 id、物理像素三种坐标的取舍
- UI 树与视觉的适用场景
- 中文输入与 ADBKeyboard 的行为
- 锁屏 / `locked: true` / 息屏 / headless 的处理
- 应用与 intent 操作，`android_shell` 的边界
- 文件传输的目录/根目录限制、工作区约束、覆盖前确认与取消清理
- FLAG_SECURE、多点触控等限制
- 安全边界（支付、发消息、卸载、关闭开发者选项前必须确认）

## 配置

`${DSH_HOME}/android-control/config.json`（可选，缺省即默认值）：

```json
{
  "adbPath": "adb",
  "serial": "",
  "transport": "auto",
  "autoConnect": true,
  "ensureAwake": true,
  "dismissKeyguard": true,
  "allowShell": true,
  "maxNodes": 120,
  "wifiEndpoint": "",
  "wirelessFallback": "tcpip",
  "tcpipPort": 5555,
  "ffmpegPath": "ffmpeg",
  "scrcpyMaxSize": 1080,
  "scrcpyBitRate": 8000000,
  "scrcpyMaxFps": 60,
  "streamMaxSize": 1080,
  "streamBitRate": 8000000,
  "streamMaxFps": 15,
  "streamTtlSeconds": 120,
  "fileRoots": ["/sdcard", "/data/local/tmp"],
  "transferMaxBytes": 2147483648,
  "transferTimeoutMs": 1800000
}
```

环境变量覆盖：`DSH_ANDROID_ADB`、`DSH_FFMPEG`、`DSH_ANDROID_SERIAL`、`DSH_ANDROID_TRANSPORT`。

`streamMaxSize` / `streamBitRate` / `streamMaxFps` 是 `android_stream` 独立 H.264 缓冲流的
长边上限、码率和帧率上限（默认 1080 / 8 Mbps / 15 fps），不会修改浏览器面板使用的
`scrcpyMaxSize` / `scrcpyBitRate` / `scrcpyMaxFps` 或 H.265/音频选择。
`streamTtlSeconds` 是视频帧缓冲的空闲超时（秒），每次缓冲截图会刷新；默认 120。
缓冲解码需要 `ffmpeg`，否则自动回退 adb 截图。

`adb` 与 `ffmpeg` 路径按以下顺序解析：

1. DSH 插件页 `dsh-android-control` → `android-control` 行配置中的“可执行文件路径”
   （`adbPath` / `ffmpegPath`，默认留空，保存后热生效）；
2. 环境变量 `DSH_ANDROID_ADB` / `DSH_FFMPEG`（在插件加载或设置变更时读取）；
3. `config.json` 的 `adbPath` / `ffmpegPath`；
4. 默认 `"adb"` / `"ffmpeg"`，由运行 DSH Host 的进程按 `PATH` 解析（不是交互终端的 `PATH`）。

设置留空即回退到环境变量；找不到对应可执行文件时会报 `spawn adb ENOENT` 或 ffmpeg 相关错误。

### 独立 HTTPS 设备监听（无公网域名 / 桌面端 DSH）

默认关闭。在 DSH 插件页 `dsh-android-control` → `android-control` 行配置的“独立设备监听设置”中启用，配置明确的监听地址（IPv4/IPv6 字面量，拒绝 `0.0.0.0`/`::`）、端口、PEM 证书路径和私钥路径；也可以直接点“本机可用地址”添加。最多 16 个监听地址，所有地址共用一份证书，证书 IP SAN 必须覆盖每个绑定地址。保存后宿主校验并即时启停监听，无需重载插件。

自签证书示例（把 `subjectAltName` 换成实际监听地址；私钥权限保持 0600）：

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

在“设置 → Android 设备”页的“独立 HTTPS 设备监听”卡片复制监听地址、`TLS 证书指纹（SHA-256，DER）` 与 `服务器证书公钥指纹（SHA-256，SPKI）`。手机 Helper 中填写监听地址和 SPKI 指纹（可选；留空仍走系统 CA 校验），核对确认框后提交配对邀请，再由 DSH 所有者批准。证书同密钥续期后点击“重新加载证书/重试监听”即可，无需重新配对；更换密钥需解除配对后重新核对指纹配对。详细边界、限制与安全注意事项见 [docs/app-connection.md](docs/app-connection.md)。

运行状态（每台手机记忆的无线端点 `endpoints`、最近端点、无线兜底结果、镜像首帧编码信息）
保存在 `${DSH_HOME}/android-control/state.json`，排查问题时可直接查看。文件传输的宿主
临时文件位于 `${DSH_HOME}/android-control/transfers/`（启动时清理、每次结束后删除）。

文件传输配置：`fileRoots` 是允许浏览/写入的手机根目录（默认 `/sdcard` 与
`/data/local/tmp`）；`transferMaxBytes` 是单文件上限（默认 2 GiB）；`transferTimeoutMs`
是单次 adb 传输超时（默认 30 分钟）。实际部署若经反向代理，还需代理允许相应请求体大小，
超限时服务端返回 413。

## 实测数据（OnePlus 8T / ColorOS 14）

| 操作 | 耗时 |
|---|---|
| USB / Wi-Fi 截图 1080×2400 | 0.29–0.37 s |
| `input tap` | ≈0.1 s |
| `uiautomator dump` | 2.3 s |
| 无线掉线 → mDNS → 重连 → 首帧 | 1.2 s |
| 重启 → USB 恢复 → 无线恢复（`tcpip` 兜底） | 68 s / 87 s，全程无人工 |
| adb server 重启 → 两台手机无线恢复（按身份记忆的端点） | ≈2 s，下一轮 `maintain` |
| 镜像帧（MJPEG 图片流） | 540×1200 JPEG，约 30–100 KB，2–3 fps |
| 视频流（scrcpy H.264/H.265） | 486×1080，静止 10 fps / 运动至 60 fps，约 0.3–1 MB/s |
| 文件目录列表（USB，`/sdcard` 154 项） | 优化前 ≈13 s（逐项 `stat`）→ 优化后 0.12 s（预热）/ 0.22 s（首次） |

## 已知限制

- **息屏期间无法截图**：屏幕休眠时 `screencap` 返回全黑，工具会在每次操作前自动唤醒。
  本机 ColorOS 14 拒绝 shell 修改亮度（`settings put` 被权限拦截、`cmd display set-brightness` 无效），
  所以纯 adb 做不到“面板熄灭但画面继续渲染”；真关屏采集需要 scrcpy server 的 display power-off。
- **ColorOS 重启后关闭无线调试**（`adb_wifi_enabled=0`）：插件用 `wirelessFallback: "tcpip"`
  兜底（USB 恢复后自动 `adb tcpip 5555` + 连接手机 LAN 地址）。是否已有无线传输只按**这台
  手机自己**的 `ro.serialno` 判断，另一台手机在 Wi-Fi 上不会让这台手机的兜底失效。端口为
  明文 + 密钥认证，只在可信网络启用；不需要时设为 `"off"`。
- **`adb connect` 不是持久配置**：它只活在 adb server 进程里，server 重启（或电脑重启）后
  就没了。插件把每台手机的 LAN 端点按 `ro.serialno` 记在 `state.json` 的 `endpoints` 里，
  由 30 s 一次的 `maintain` 自动补回；手机自己重启后如果 5555 不再监听，需要重新打开无线调试
  （无线调试的 TLS 端口每次都会变，插件会用 mDNS 按身份匹配，不会盲连陌生手机）。
- **FLAG_SECURE**（银行、DRM 视频）截图必黑，非 root 无解；面板的客户端截图与录制同样
  无法绕过，已知当前窗口受保护时会禁用截图/录制按钮，录制中检测到则自动结束并导出
  已录部分。
- **多点触控**：Agent 的 `android_*` 工具和 adb `input` 仍只能单指，双指缩放/旋转等
  只能由面板在视频流回控时可用的触屏指针注入；图片流、面板 WebSocket 不可用、
  普通鼠标/触控板不提供多指。目标应用需自行处理多指手势。
- **鼠标模式（实验性）的 UHID 依赖与回退**：UHID 虚拟鼠标需要手机 shell 能打开 `/dev/uhid`
  （OnePlus 8T Android 14 上 shell 属于 `uhid` 组、`/dev/uhid` 为 `0660`，已实测可创建
  `CURSOR` 设备并显示系统指针）；部分机型/系统版本没有该权限，此时自动回退到 SDK 鼠标
  注入——仍可点击、右键、中键和滚轮，但没有系统光标，左键（含拖动）会按触摸事件注入，
  拖动等同手指拖动。UHID 的绝对坐标映射依赖“同一虚拟设备两次报告间隔超过 Android 的
  40 ms 空闲重置”，通过 6 只悬停设备轮换和独立按钮设备实现；极端链路抖动可能破坏间隔
  导致指针偏移，重新启用鼠标模式或旋转屏幕会重新校准，拖动更新率约 20 Hz。另有设备
  Chrome 等目标 App 不派发 hover 的 `pointermove`，但这不影响原生指针显示、点击、右键
  与拖动。
- **滚轮仅走控制通道**：只有视频流且回控开启时，滚轮才以原生鼠标事件发送到手机；
  没有控制通道（例如图片流）时不会发送，也不会用触摸滑动模拟。目标应用必须自行处理
  Android 通用滚动事件，具体滚动步进与动画由应用决定。
- **独立 HTTPS 设备监听默认关闭**：只开放 App 设备接口，不提供 DSH 页面或所有者接口；
  不提供 HTTP 明文或“忽略证书错误”回退。自签/私有证书必须在 Helper 中固定 SPKI SHA-256
  指纹；更换证书密钥后需要解除配对重新核对。证书和私钥由用户自行签发、续期与保护，
  公网直接监听没有反向代理的边缘防护，建议仅绑定可信局域网/Tailscale/VPN 地址。
- **滚轮不做平滑滚动合成**：Android 输入事件没有滚动时长或动画参数，`ACTION_SCROLL`
  只携带离散的轴值（可为小数）。插件原样转发浏览器的高精度/连续滚轮事件，不会把一个
  普通滚轮档位拆成多帧、缓动或惯性序列；目标应用自己实现的平滑滚动不受影响。
- **鼠标侧键识别取决于浏览器和鼠标驱动**：浏览器必须把侧键作为 button 3/4 的页面事件
  交出来；若系统、Options+ 或浏览器自己拦截了侧键，或把它映射成键盘快捷键，页面收不到
  button 3/4，就无法接管。Android 没有全局前进操作，`KEYCODE_FORWARD` 只有当前 App
  自己处理时才有效；后退走 `KEYCODE_BACK`，通常可以正常返回。
- **安全锁屏**（PIN/密码）无法用 adb 解锁；无密码的滑动锁屏可以 `wm dismiss-keyguard`。
  ColorOS 强制 72 小时重输密码，长期自动化建议直接去掉锁屏密码。
- 首次解锁前（有密码时）`screencap` 返回 0 字节、`/sdcard` 不可访问，必须人工解锁一次。
- **H.265 需要手机硬件编码与浏览器解码同时支持**：手机侧由内置 scrcpy-server
  的编码器列表确认是否存在硬件 HEVC 编码器（纯软件 HEVC 编码器不算），浏览器侧
  由 WebCodecs `VideoDecoder.isConfigSupported` 确认 HEVC 解码；任一侧不支持时
  详细信息的 H.265 选项保持可见但禁用，面板使用 H.264。Chrome/Edge 在 Windows、
  macOS、Android 上通常可用；Linux 版 Chromium 多数构建没有 HEVC 解码器（需
  硬件/VA-API 支持）。若已保存 H.265 但当前环境不支持，会自动回退 H.264，弹出 Warning
  消息「已自动退回 H.264」，完整原因见详细信息浮窗的「提示信息」行。
- **视频流依赖 scrcpy-server**：jar 随插件分发（734 KB，Apache-2.0），首次使用时
  push 到 `/data/local/tmp` 并由 `app_process` 启动；服务端启动后会删除自己的 jar，
  所以每次会话都会重新 push。浏览器需要 WebCodecs（Chrome/Edge 94+），否则默认使用
  MJPEG 图片流。
- **真息屏采集仍未实现**：scrcpy 的 `power_off` 模式可以关屏继续编码，但目前插件
  只做了镜像；息屏时画面仍会中断。
- **声音采集的限制**：仅视频流模式提供声音且默认关闭，不提供麦克风采集或单应用选择；
  客户端视频录制会包含已开启的声音（见上）；
  声音来自手机播放输出（scrcpy `audio_source=output`），要求 Android 11+，依赖系统
  `REMOTE_SUBMIX`/AudioRecord 能力，Android 11 首次启动采集还需要设备解锁/前台；部分应用
  会禁止音频被捕获（如设置 `allowAudioPlaybackCapture=false`）或使用受保护音频，此时对应内容
  无声。Opus 编码为 48 kHz 双声道 128 kbps；手机自身是否继续外放取决于系统的音频路由策略。
  同步基于 scrcpy 音视频 PTS（同一微秒时钟）：音频按解码顺序连续排程，以第一个包 PTS 锚定，
  underrun 或积压（约 0.45 s）时丢弃旧包重锚；音频具体内容与画面之间仍可能有数十毫秒的编码/传输
  固有偏差。多查看者共享同一视频流时，音频模式在流启动时决定：唯一查看者可切换开关（重连后生效）；
  已有其他查看者且流未启用声音时，新查看者只会收到「未启用声音」提示；仍有其他视频查看者时关闭
  自己声音只会停止本连接接收音频，后台采集持续到整个流结束。
- **客户端录制的限制**：需要浏览器支持 `MediaRecorder` 与 `canvas.captureStream()` 且有
  可用视频编码格式；输出是二次编码，源 H.265 也会按浏览器选定的 MP4/WebM 格式重编码，
  不保留原始码流。不支持 MP4 录制时自动输出 WebM；WebM 在部分浏览器可能缺少时长元数据，
  文件仍可播放/拖动。未开启声音或音频尚未就绪时录制为无声视频；切换画面/声音/刷新会
  被禁用，其他会重建流的操作会自动结束并导出录制。页面隐藏、切后台或关闭页面时的持续
  录制不受保证（隐藏会自动收尾）；长录制受浏览器 Blob 内存上限约束，不做分段落盘、
  暂停/续录，也不支持图片流模式录制。
- **定位仅按需查询**：APP 模式需要更新后的 helper APK、DSH 与本机两边接受 `location` scope 以及手机定位权限（精确或粗略；已有配对可在权限设置中直接补授，无需重新配对）；adb 模式需要系统定位开启且 `app_process` 可用。室内 fresh 定位可能超时，不支持逆地理编码、后台连续定位或坐标落盘日志。
- **通知仅支持 APP 模式**：推送需要更新后的 helper APK、DSH 与本机两边接受 `notify` 以及手机通知权限；读取需要两边接受 `notifications` 和系统通知使用权（已有配对升级后可补授，无需重新配对）；旧 helper、未授权 scope/权限时明确报错，不回退 adb 或 Shizuku。推送的通知会保留在通知栏直到用户清除，不支持定时发送、撤回或自定义图标/按钮。读取只能获取当前活跃通知和连接期间的新事件，无法读取已清除的历史通知或断线期间的通知。
- **文件传输仅支持普通文件**：不支持上传/下载整个目录、断点续传、删除、重命名或新建
  目录；目标父目录必须已存在。只能访问 shell 用户可读写的 `fileRoots`，不支持
  `/data/data`、SAF `content://` URI 或云盘；符号链接不可传输。Agent 工具的本机路径
  限制在 Session 工作区内。File System Access API 不可用时下载会退化为内存 `Blob`，
  超过 256 MiB 会拒绝并提示更换浏览器。adb 阶段没有精确进度百分比。
- **剪贴板同步只在镜像面板打开、控制通道可用时工作**：不修改无障碍助手，也不在后台
  常驻读取剪贴板。自动同步依赖浏览器有效用户手势，只覆盖前台页面和新发生的复制；
  浏览器在后台、用户只操作手机或手势过期时不会同步，恢复后也不会补同步旧内容。只支持
  纯文本，图片/HTML/文件列表不支持；手机锁屏、剪贴板为空、非纯文本或读取超时在协议上
  无法完全区分。浏览器剪贴板权限、安全上下文和系统自带的剪贴板提示由浏览器/Android
  控制，插件无法屏蔽。超过 262139 字节的文本不读取也不写入。

## 故障排查

| 现象 | 处理 |
|---|---|
| `spawn adb ENOENT` / 找不到 `adb` | 在 DSH 插件页的 `android-control` 行配置填写 adb 绝对路径；或确认**运行 DSH Host 的进程**的 `PATH` 包含 adb，或设置 `DSH_ANDROID_ADB=/绝对路径/adb` |
| 工具列表里没有 `android_*` | 插件未加载：检查 profile bundle 是否启用；用 `plugin_manager` 对 `include:android-control` 禁用再启用可重载 |
| `android_status` 显示 `connected: false` | `android_connect action=list` 看 USB / 记忆端点 / mDNS 端点；确认手机无线调试仍开启 |
| 重启后只有一台手机恢复无线 | 旧版只记一个端点；升级后每台手机的端点在 `state.json` 的 `endpoints` 里，`android_connect action=reconnect` 可立即补回 |
| 无线重连显示成功但设备没变化 | 旧版会拿 USB 传输冒充成功；升级后 `reconnect` 只认真实起来的 Wi-Fi 传输，失败会报错 |
| 面板识别不到设备，但 `android_status` 正常 | 路由被 403（DSH 0.2.2 移除了 `connection.requestRejection`，旧版插件调用抛错后 fail-closed）：升级到含修复的插件版本，再对 `include:android-control` 禁用/启用重载 |
| 面板「画面断开」 | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3081/android/live.mjpg`：401/405 说明路由在，404 说明路由丢了（重载插件） |
| 截图全黑 | 屏幕休眠或 FLAG_SECURE；`android_screen action=wake` |
| 截图很慢 / 点不动 | `android_status` 看前台应用；必要时 `android_ui` 用元素 id 点击 |
| 中文输入无反应 | `android_status` 看 `adbKeyboardInstalled`；先 tap 输入框使其获得焦点 |
| 定位失败 / 无结果 | 先确认手机系统定位开启；APP 模式检查 `location` scope、helper App 的“授权定位权限”和旧版 helper/配对升级；adb 模式检查当前设备与 `app_process` 可用 |
| 通知推送失败 | 仅 APP 模式支持：确认选中了已配对的 APP 设备、DSH 与本机均授予 `notify` scope（已有配对可在两边权限设置中补授），并在 helper App 中允许通知（点“授权推送通知权限”或系统设置）；旧版 helper 需升级 |
| 通知读取失败 | 仅 APP 模式支持：确认选中已配对 APP 设备并授予 `notifications` scope，在 helper 中开启系统通知使用权并在「管理本机权限」中勾选「读取通知」；旧 helper 需升级 |
| 重启后第一张截图是充电动画 / USB 弹窗 | 插件会自动滑动/BACK 清除；仍出现则再截一次 |
| 视频流失败（画面提示「视频流失败」，不会自动切换图片流） | 检查 `android_shell` 里能否运行 `app_process`，或点「刷新」重试、手动切换到「图片流」使用 MJPEG |
| 视频流帧率一直是 0 | 打开浏览器控制台看 `VideoDecoder` 报错；确认 URL 是 `127.0.0.1`（安全上下文） |

## 开发

见 [docs/development.md](docs/development.md)：本地冒烟脚本、插件重载、路由验证、状态诊断、版本约定。

## 版本

当前 `0.31.0`，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 安全

- 工具以手机 shell 用户身份执行，具备安装/卸载应用、修改设置的能力；`android_shell` 默认开启，可配置关闭。
- 设备定位属于敏感数据：APP 模式需显式授予 `location` scope 与系统定位权限；位置只返回给当前模型调用，不写入插件日志或 `state.json`，也不做后台轮询。
- 手机通知推送仅在 APP 模式显式授予 `notify` scope 并可发送；通知正文只经已认证的设备通道传给手机，不写入插件日志或 `state.json`，但会留在手机通知栏/锁屏通知中直到用户清除。
- 手机通知读取需要独立的 `notifications` scope 和系统通知使用权；当前活跃通知与连接期间的新通知只经已认证设备通道传给 Host，Host 仅保存在进程内存，不写日志、`state.json` 或规则文件。自动化规则命中后，通知内容会随观察消息进入目标会话历史；规则保存时只保存包名/文本匹配条件和任务 id。通知读取能力可读到其他 App 的通知内容，请仅在信任的 DSH Host 和明确授权下使用。
- 调用 `android_notifications` 并请求图片时，提取出的通知图标/图片会作为图像附件保存到 DSH 会话附件存储并进入模型上下文（与截图附件相同）；不需要图片时传 `includeImages: false`，或调低 `imageLimit`。
- skill 中已写明：支付、发消息、删除数据、卸载应用、关闭开发者选项等操作必须先向用户确认。
- 无线调试密钥保存在 `~/.android`，与人工 `adb` 共用；不要分享该目录。
- 面板与镜像路由复用 DSH 的会话 Cookie 与 Host/Origin fence（由 web carrier 在投递 handler
  前统一鉴权），不额外暴露端口。

## License

代码以 **GPL-3.0-or-later** 发布，全文见 [LICENSE](LICENSE)。

Copyright (C) 2026 MagicCrazyMan

`plugin/icon.webp` 由项目所有者提供；若该素材另有来源与授权，以原授权为准。
