# 开发与维护

## 环境

- Node 22.19+ / 24（与 DSH 一致）
- 首次开发先运行 `npm install`（只安装 esbuild 等开发依赖，不进入浏览器运行时）
- `adb` 与 `ffmpeg` 可在 DSH 插件页的 `android-control` 行配置中填写路径（默认留空，保存后
  热生效），留空时回退到**运行 Node/DSH 的进程**的环境变量 `DSH_ANDROID_ADB` / `DSH_FFMPEG`
  （`PATH` 中，不是只需交互终端可用；systemd、容器等按自身环境配置）；宿主用户能访问 USB 设备节点
  （见根 README 的 udev 规则）
- DSH 以 `web` profile 运行，插件已安装（profile 的 `node_modules` 里是
  `dsh-android-control -> 本仓库/plugin` 的符号链接）

## 目录约定

| 路径 | 说明 |
|---|---|
| `src/client/` | Web 客户端源码；按平台工具、UI/键盘/窗口、mirror 控制器与视图模块组织 |
| `plugin/` | 运行时代码，改动会被下一次插件重载读取 |
| `plugin/client.js` | 由 `npm run build:client` 生成的浏览器入口；不要手工编辑 |
| `tools/build-client.mjs` | 用 esbuild 把 `src/client/` 打包并包进 DSH loader factory |
| `tools/` | 开发冒烟脚本，不属于运行时，不会被安装 |
| `docs/` | 设计文档 |

## 插件重载

改完 `plugin/` 下任意文件后，不需要重启 dsh web：

```
plugin_manager action=set_plugin target=include:android-control enabled=false
plugin_manager action=set_plugin target=include:android-control enabled=true
```

重载会重新 import 模块；Host 路由、工具、skill 都会重新注册。
**Client 侧改动流程**：编辑 `src/client/` → `npm run build:client` → 浏览器强制刷新
（`Ctrl+F5`）。`npm run check:client` 会检查 `plugin/client.js` 是否与源码同步；
`plugin/client.js` 是生成产物，不要直接修改。

定位探针 jar（`plugin/assets/dsh-location-probe.jar`）由 `npm run build:location-probe` 从
`tools/java/LocationProbe.java` 构建（需要 JDK、Android SDK 35 `android.jar` 与 `d8`），
产物提交到仓库；修改探针后重新构建并更新 `plugin/assets/README.md` 中的大小与 sha256。

只有替换整个已安装包、或改动 profile 的 bundle 列表时才需要重启 dsh web。

## 冒烟脚本

脚本都从仓库根运行，通过 `ADB_SERVER_SOCKET` 复用宿主的 adb server
（本会话的 bash 沙箱看不到 `/dev/bus/usb`，但能连宿主的 5037）：

```bash
export ADB_SERVER_SOCKET=tcp:127.0.0.1:5037

node tools/smoke.mjs        # status + 截图 + UI dump（dump 不可用时记录跳过，不算失败）
node tools/client-loader-test.mjs # Client loader factory/React external/slot/样式注入契约
node tools/client-modules-test.mjs # 媒体、键盘布局、输入能力等纯客户端模块测试
node tools/validate.mjs     # 19 个工具的 schema/定义校验
node tools/location-test.mjs # 定位解析/探针/APP scope/工具契约离线测试
node tools/notify-test.mjs  # 通知校验、notify scope/能力与 android_notify 工具离线测试
node tools/app-notifications-test.mjs # 通知读取、内存缓冲、触发规则与工具离线测试
node tools/location-probe.mjs # KB2000 定位真机冒烟（默认输出脱敏，--fresh 请求新定位）
node tools/window-info-test.mjs # 单次 dumpsys window 的前台窗口/FLAG_SECURE 解析测试
node tools/buffer-test.mjs  # 视频帧缓冲、TTL 与缓冲/回退截图路径测试（假流，离线）
node tools/executables-test.mjs # adb/ffmpeg 路径设置优先级与解码回退测试（假 ffmpeg，离线）
node tools/device-listener-test.mjs # 独立 HTTPS 设备监听、证书校验、请求栅栏与所有者路由测试（需 openssl，离线绑定回环）
node tools/caption-inset-test.mjs # Windows 标题栏内缩下的浮动几何离线测试
node tools/notice-test.mjs  # 消息文案精简、镜像画面内消息与灵动岛接线离线测试
node tools/panel-size-test.mjs # 面板面积尺寸、拖拽投影、持久化与旧缩放迁移离线测试
node tools/panel-rail-test.mjs # 侧栏顺序、无边框几何/弹层定位与 CSS/接线契约离线测试
node tools/channel-test.mjs # 面板 WebSocket 帧/lane/旧按键帧/断线/多指清理离线测试
node tools/control-test.mjs # scrcpy SCROLL/多指批量编码、上限与清理离线测试
node tools/ops-test.mjs     # 共享操作层（含 touch 校验/回退）mock 设备离线测试
node tools/stay-awake-test.mjs # 充电不休眠读写/回退 mock 测试
node tools/encoder-test.mjs   # scrcpy list_encoders 解析与手机编码器探测离线测试
node tools/audio-test.mjs     # 音频协议解析/WS 分帧/假 scrcpy 服务器集成离线测试
node tools/audio-probe.mjs    # 真机音频 socket/config/PTS 探针（需要手机）
node tools/panel-ws-test.mjs # 面板 WS 集成/并发/大文本/高延迟代理/断线清理测试
node tools/awake-test.mjs   # 锁屏 → ensureAwake → 截图
node tools/boot-test.mjs    # 重启后计时到首张可用截图
node tools/fallback-test.mjs# 无线 tcpip 兜底（需要 USB）
node tools/wifi-test.mjs    # 强制走 Wi-Fi 的发现/重连
node tools/mirror-test.mjs  # 镜像采集：帧尺寸、编码器、帧率
```

`mirror-test.mjs` 会打印 `encoder: sharp|ffmpeg|png`；如果不是 `sharp`，
说明宿主进程没解析到 sharp（会退化为每帧一个 ffmpeg 进程）。

## 验证镜像路由

```bash
# 未认证时：插件 handler 应返回 401（空 body）
curl -s -i http://127.0.0.1:3081/android/live.mjpg | head -5

# 方法不允许：应返回 405 + allow: GET, HEAD（证明 handler 生效）
curl -s -i -X POST http://127.0.0.1:3081/android/live.mjpg | head -3

# 404 说明路由没注册（常见于插件在 webServer 就绪前加载，检查 ctx.inject 分支）
```

## 诊断状态

```bash
cat ~/.dsh/android-control/state.json
```

- `endpoints`：每台手机（键为 `ro.serialno`）最近一次无线端点，后台自愈按它重连
- `endpoint`：最近一次无线端点（兼容旧格式，仍是 `endpoints` 的单值摘要）
- `wirelessFallback`：最近一次兜底尝试（`ok` / `reason`）
- `mirror`：镜像首帧的 `encoder`、编码尺寸、设备尺寸

## 手动回归清单

1. `android_status`：USB + Wi-Fi 都在、`keyguardShowing=false`
2. `android_screenshot`：画面正确、`locked=false`
3. 锁屏（`android_screen sleep`）→ 再截图：自动唤醒并解锁
4. 重启手机：USB ~70 s 恢复，无线 ~90 s（`tcpip` 兜底）恢复
5. 多台手机都连过无线后 `adb kill-server`：30 s 内全部按 `state.json` 的 `endpoints` 自动恢复
6. 面板：打开出画面、点击回控命中、收起后 Network 里请求 canceled
6. 中文输入：聚焦输入框 → `android_text` → uiautomator 能看到文本
7. 客户端录制：视频流下点录制 → 按钮变红/停止且镜像画面顶部居中灵动岛显示录制图标与计时 → 再点停止后自动下载
   可播放文件；开启声音后录制应带音轨，未开启声音为无声视频；图片流/受保护窗口/不支持
   的浏览器下按钮禁用并提示原因。录制中切换视图、声音、刷新被禁用；收起面板、切换设备
   或编码、流断开、旋转/尺寸变化、页面隐藏时应自动导出已录部分；刷新页面弹出离开确认。
   可用 `ffprobe` 检查导出文件的容器、编码、分辨率、时长和音轨。

## Git 约定

### 分支

- 每个功能/修复单独开分支：`feat/<topic>`、`fix/<topic>`、`docs/<topic>`
- 分支内**可以随意多次 commit**（Conventional Commits：`feat(mirror): ...`、
  `fix(tap): ...`、`docs: ...`、`chore: ...`），用于记录过程；
- **分支内不要改版本号**：版本号是"发布"动作，统一在发布时改；
- 功能/修复完成时同步更新 `CHANGELOG.md`：在顶部 `## [未发布]` 小节按
  Added/Changed/Fixed 记录用户可见变化（没有就新建），版本标记保持 `[未发布]`，
  不要写具体版本号或日期；只改文档/杂务可以不写。

### 合并（squash merge）

功能完成后：

1. 先整理这个分支实际做了什么（`git log main..HEAD --oneline` + diff 过一遍）；
2. `git switch main && git merge --squash feat/<topic>`；
3. 用一条汇总提交把整个分支压成一个 commit（信息写清功能、影响面、验证方式）；
4. 需要发布时，再加一个发布提交：同时更新根 `package.json` 和 `plugin/package.json`
   的 `version`、运行 `npm run build:client`
   （`CLIENT_VERSION` 和图标由构建注入，`tools/validate.mjs` 会校验生成产物与清单一致）、
   更新 `README.md` 的“当前版本”、
   由发布 agent 把 `CHANGELOG.md` 的 `## [未发布]` 改为 `## [X.Y.Z] - YYYY-MM-DD`
   （并在顶部新建 `## [未发布]`）；
5. 在仓库根先运行 `npm publish --dry-run` 检查打包内容（根清单不能是 `private`），
   再运行 `npm publish` 发布到 npm，并用 `npm view dsh-android-control version`
   确认线上版本；npm 凭证只放在用户级 `~/.npmrc` 或 `NODE_AUTH_TOKEN`，不要写进仓库；
6. `git tag -a vX.Y.Z -m "..."` → `git push origin main --follow-tags`；
7. 删除功能分支（本地与远端）。

示例：

```bash
git switch -c feat/panel-drag
# ... 多次提交 ...
git switch main
git merge --squash feat/panel-drag
git commit -m "feat(panel): draggable mirror panel"
# 发布
$EDITOR package.json plugin/package.json README.md CHANGELOG.md
npm run build:client
node tools/validate.mjs
npm publish --dry-run
git commit -am "chore(release): v0.7.0"
npm publish
npm view dsh-android-control version
git tag -a v0.7.0 -m "dsh-android-control 0.7.0"
git push origin main --follow-tags
git branch -d feat/panel-drag
```

- 纯文档/杂务合并可以只做 squash，不发布版本；只有用户可见的功能或修复才打 tag。
- 版本号 semver：新增能力 MINOR，修复 PATCH，不兼容变更 MAJOR（0.x 阶段用 MINOR 表示功能）。

### 校验与提交范围

- 提交前跑：`npm run check:client`、`node tools/validate.mjs`、相关离线测试，以及至少一次 `node tools/smoke.mjs`
- 不提交：`node_modules/`、`shots/`、`state-*`、日志（见 `.gitignore`）

APP 连接（配对式 helper）相关离线检查：

```bash
node tools/device-pairing-test.mjs          # 配对、审批、撤销、票据与注册表
node tools/device-channel-test.mjs          # WSS 准入、scope 交集、二进制结果、撤销连接
node tools/app-device-routing-test.mjs      # APP 设备选择、工具路由、scope 与不支持操作的拒绝
node tools/app-keyboard-test.mjs            # APP 模式输入框/IME RPC、文本编辑与旧 helper 回退
node tools/mirror-activity-test.mjs         # 图片流建立/设备切换/关闭时的设备侧提醒回调
node tools/device-protocol-interop-test.mjs # Node↔Java 签名文本、密钥 ID 与双向验签
node tools/app-files-test.mjs                # APP 文件浏览/上传/下载与路径边界
./helper/gradlew -p helper testDebugUnitTest assembleDebug
node tools/location-test.mjs                # 定位：载荷校验、adb 探针 staging、APP helper 定位权限路由
node tools/notify-test.mjs                  # 通知：参数校验、scope/能力对齐与 android_notify 路由
node tools/app-notifications-test.mjs       # 通知读取：缓冲、规则、Schedule 投递与工具路由
```

真机（KB2000）验证项、当前已实现的操作范围与部署前提见 `docs/app-connection.md`。在
真机验证前不要把 debug APK 复制为 `plugin/assets/dsh-android-control-helper.apk`；发布资产由
GitHub Actions 构建并注入 npm 包，详见 [docs/release.md](release.md)。

## 发布到 profile

仓库本身就是被 profile 链接的源目录，因此提交/切换分支后无需重新安装；
重载插件即可（见上）。如果要安装到另一台机器的 profile，优先用 npm 包名：

```
plugin_manager action=install_bundle target=dsh-android-control
```

从 npm 注册表按包名安装后，DSH 插件页会自动检测新版本并支持一键更新；也可以用
`target=<仓库绝对路径>` 或 GitHub 仓库地址
`https://github.com/MagicCrazyMan/dsh-android-control` 安装，但这些本地/GitHub URL
安装不参与 npm 版本更新检查。根目录的 `package.json` 是 npm 包和指向 `plugin/` 的
bundle 清单，`target=<仓库绝对路径>/plugin` 也仍然有效。
