# Changelog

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
