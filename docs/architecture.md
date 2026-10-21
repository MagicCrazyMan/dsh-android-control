# 架构

插件是一个 DSH bundle，分 Host 与 Client 两半，共用 `dsh-android-control` 这个包名。

```
plugin/index.js          apply()：注册工具、skill、提示词、镜像路由、自愈定时器
├── lib/tools.js         ToolDefinition[]（11 个工具）
├── lib/device.js        AndroidController：连接、互斥、截图、输入、UI、应用、屏幕
│   └── lib/adb.js       Adb：进程执行、设备解析、mDNS 发现
├── lib/live.js          MirrorHub：共享采集循环 + JPEG 编码 + 广播
└── client.js            Web 面板（shell.overlay）
```

## 连接管理

### 解析一个可用设备

`controller.resolve()` 的顺序：

1. `adb devices -l` → `pick()`：
   - 只挑 `state === "device"`；
   - 按 `transport` 过滤：`auto` = USB 优先、Wi-Fi 兜底；`usb` / `wifi` 严格；
   - 配置了 `serial` 时，优先匹配该序列号或已记住的无线端点，否则在同类传输里取第一个。
2. 没有可用设备时（`autoConnect`）→ `connectWireless()`：
   - 依次尝试记住的端点、`wifiEndpoint`、mDNS 发现的端点（`avahi-browse` → adb mDNS → 内置 mDNS 查询）；
   - 每次 `adb connect` 后重新枚举设备；
   - 成功且走的是无线时，把 `ip:port` 记到 `state.json`。
3. 仍失败 → 抛出带诊断的错误（未授权 / 无设备 / 离线）。

### 双序列号

同一台手机在 adb 里是两个序列号：USB 的硬件序列号（`4c1c522a`）和无线端点
（`192.168.5.9:5555`）。`pick()` 只把 serial 当“消歧提示”，不强制匹配无线端点，
因此 USB 掉线后仍能选到同一台手机的 Wi-Fi 传输。

### 后台自愈

`apply()` 起一个 30 s 定时器调用 `controller.maintain()`：

- 有 USB、没有无线传输、`wirelessFallback === "tcpip"` 时，后台执行
  `adb tcpip <port>` → 读取 `wlan0` 的 IPv4 → `adb connect <ip>:<port>`；
- 失败写入 `state.wirelessFallback`，20 s 后允许重试；
- 这个定时器让“手机重启后无线调试被 ROM 关掉”的机器也能在 ~20 s 内恢复无线。

### 互斥

所有会改变手机状态的操作都经过 `controller.exclusive()`（一个 promise 队列），
避免镜像采集、面板点击和工具调用互相插队。

## 工具层

- 参数是手写的 JSON Schema；`defineTool` 不参与（插件不依赖 DSH 的编译期类型）。
- `android_screenshot`：
  1. `ensureAwake`；
  2. `exec-out screencap -p` 拿 PNG，解析 IHDR 得到设备尺寸；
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
- 两者都先过 `connection.requestRejection(req)`（Host/Origin fence + 会话 Cookie），
  未认证返回 401；这不是新端口，也不绕过 DSH 的鉴权。
- 路由注册放在 `ctx.inject(['webServer','connection'], …)` 里：插件可能在服务就绪前激活，
  一次性 `ctx.get()` 会静默跳过（曾导致重启后路由 404）。

### 坐标

面板把点击位置换算成**归一化 0..1**（`x / naturalWidth`、`y / naturalHeight`），
Host 再乘 `deviceWidth-1` / `deviceHeight-1`。这样不依赖帧的编码尺寸，
窗口缩放、letterbox、编码器差异都不会造成偏移。

### 客户端

- 面板注册在 `shell.overlay`（`@deepseek-ai/dsh-client-ui-layout` 提供）。
- 用 `fetch` + `AbortController` 读 MJPEG；按 `FFD8 … FFD9` 切帧，转 Blob URL 显示。
  收起面板时 abort，服务端收到 `close` 后订阅者清零，采集停止。
- 图标以 data URL 内联，避免额外请求；插件清单图标用 `icon.webp`。

## 状态与文件

| 路径 | 内容 |
|---|---|
| `~/.dsh/android-control/config.json` | 用户配置（可选） |
| `~/.dsh/android-control/state.json` | 最近端点、无线兜底结果、镜像首帧信息 |
| `~/.android/` | adb 密钥（与人工 adb 共用） |

## 设计取舍

- **只依赖 adb**：无 root、无端上进程；换机只改 vendor id / serial。
- **不用 scrcpy 做控制闭环**：版本耦合和常驻进程都是新的故障源；截图 + `input` 足够 agent 决策。
  实时画面先用 MJPEG，后续可换 scrcpy 的 H.264 提升帧率与真关屏。
- **归一化坐标**：比“相信帧尺寸元数据”更稳，踩过一次坑（ffmpeg 兜底没回填尺寸导致缩放为 1）。
- **路由放在 `ctx.inject` 作用域**：与 DSH 的服务启动顺序解耦。
