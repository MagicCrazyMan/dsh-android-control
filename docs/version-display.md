# 版本显示（Client / Host）调研

> 调研分支：`docs/version-display`
> 对象：`dsh-android-control`（当前版本 `0.12.6`）的 Web 面板 `plugin/client.js` 与 Host 插件 `plugin/index.js`
> 目标：面板新增 info 图标，hover 或点击弹出 tooltip，同时显示 Client 版本与 Host 版本；Host 新增接口报告当前 Host 版本。
> 本文记录调研与设计，已在 `feat/version-display` 分支实现（见下方“实现状态”）。

## 实现状态

- Host：`plugin/index.js` 模块加载时读取 `plugin/package.json` 的 `version`，
  新增 `GET /android/version` 只读路由（`GET`/`HEAD`，其他方法 405，响应
  `{ name: 'dsh-android-control', version }`，不依赖手机连接）。
- Client：`plugin/client.js` 内嵌 `CLIENT_VERSION = '0.12.6'`；标题栏新增 info 图标
  （20×24，标题栏 gap 6→4 以容纳标题），hover/点击固定/键盘 focus 弹出 tooltip，
  每次打开请求 `/android/version`，显示 Host 与 Client 版本及加载/失败状态；版本不一致时
  显示 Ctrl+F5 提示；Escape、点击外部、收起面板都会关闭/重置；Host 请求失败不影响面板其他功能。
- 校验与文档：`tools/validate.mjs` 增加 `CLIENT_VERSION` 与 `package.json.version`
  一致性断言；README、`docs/architecture.md`、`plugin/README.md`、`docs/development.md`
  已同步。

## 结论摘要

1. **可行，改动面很小**：Host 端新增一个只读的 `GET /android/version` 路由（走现有
   `webServer.register` exact 路由与 DSH 统一鉴权），直接报告 `plugin/package.json` 的
   `version`；Client 端在面板标题栏加入 info 图标与轻量 tooltip，展示两行版本号。
2. **“Client 版本”必须固化在 `plugin/client.js` 中**：本插件的浏览器半是手写 JS，直接由
   DSH `client-modules` 以 `window.__ModuleLoader__.load(...)` 形式加载，没有构建步骤，
   浏览器也拿不到 `package.json`；DSH 的 boot graph（`__DSH_BOOT__` 行）只携带包名、
   不透明产物 revision（`rev`，由 mtime/ctime/size 生成）、依赖与隔离等字段，**不包含插件
   包版本**。DSH 自带 Client 包能用的 `process.env.DSH_CLIENT_VERSION` 是构建时注入的
   DSH 自身版本，不适用于本插件，也不是插件版本。
3. **Client 与 Host 同属一个包，正常发布时版本相同**（都来自 `plugin/package.json`）。
   分开显示的意义主要在于发现 `client.js` 被浏览器缓存/未强刷（旧 Client）而 Host 已重载或
   升级（新 Host）的情况——这正是 AGENTS.md 提醒“改了 `client.js` 需要 Ctrl+F5”的场景。
   版本不一致时可在 tooltip 里提示强制刷新页面。
4. **不要复用现有 `/android/info` 承载 Host 版本**：该路由会 `controller.resolve()` 并读取
   手机属性（还有 60 s 缓存，无设备时可能失败），而版本信息应不依赖手机连接、任何面板状态
   下都能返回。单独新增 `GET /android/version` 更简单、语义更清楚。
5. **唯一需要防的坑是版本号双写漂移**：`plugin/package.json` 是发布时的版本号来源，
   `CLIENT_VERSION` 常量需要同步维护。建议在 `tools/validate.mjs` 里加一条断言（两边必须
   相等），并更新发布步骤文档，避免发布时只改一边导致永远显示“版本不一致”。
6. **待确认的语义**：以下按“Client = 本插件 `client.js` 半，Host = 本插件 `index.js` 半
   （即插件包版本）”设计。如果期望展示的是 **DSH Host/Client 自身版本**，那是另一套来源
   （DSH 侧栏已显示 `DSH_CLIENT_VERSION`，DSH Host 版本由内部 `getDshRuntimeVersion()` /
   inspect `Runtime.getVersion` 提供），插件不应依赖 DSH 内部包来取；需要的话应在实现前明确。

## 1. 现状梳理

- 版本号只有一个来源：`plugin/package.json` 的 `"version": "0.12.6"`；`index.js`、
  `client.js` 目前都没有引用或展示版本。
- Host 路由统一在 `apply(ctx)` 的 `installMirror(scope)` 中注册：
  - 通过 `ctx.inject(['webServer','connection'], installMirror)` 等待服务就绪；
  - `register({ kind: 'exact', path, handler }, label)` 内部用 `scope.effect` 包裹
    `webServer.register(route)`，插件卸载时自动注销；
  - handler 不再自己做 Host/Origin 或登录校验，由 DSH web carrier 在投递前统一鉴权
    （默认 `auth: 'required'`）；未认证请求在 handler 前被拒（401/403）；
  - JSON 响应统一用 `sendJson(res, status, payload)`，已设置
    `content-type: application/json; charset=utf-8` 与 `cache-control: no-store`；
  - 只读 GET 路由惯例：非 `GET`/`HEAD` 返回 `405` + `allow: GET, HEAD`，`HEAD` 返回空体。
    可参考 `/android/info`、`/android/debug` 等实现。
- Client 面板注册在 `shell.overlay`（`AndroidMirror`），标题栏依次是插件图标、标题“手机画面”
  以及 6 个 24×24 图标按钮（唤醒、刷新、切换设备、输入条、虚拟键盘、收起）；底部是“回控 /
  切换图片流 / 详细信息”按钮。现有客户端 fetch 惯例：`fetch('/android/info', { cache: 'no-store' })`。
- 面板样式为内联 style，深色主题（背景 `rgba(18,20,24,0.96)`、文字 `#e8e8e8`）；
  `panelStyle` 含 `padding: 10`、`boxSizing: 'border-box'`、`maxHeight`、`overflowY: 'auto'`，
  面板宽度为 `Math.min(Math.round(288 * zoom), Math.max(200, innerWidth - 16))`。
- 面板标题栏的拖动逻辑在 `onPanelPointerDown` 中排除了 `target.closest('button')`，
  新增按钮不会误触发拖动；但若 tooltip 做成可交互节点，需要显式排除或设 `pointerEvents: 'none'`。
- 本仓库没有前端构建工具链；`plugin/client.js` 直接发布，插件的 `package.json` 由
  `exports` 导出、随本地链接目录一起可用（`plugin/` 在 profile 中是符号链接）。

## 2. 版本来源与获取方式

### 2.1 Host 版本

`plugin/index.js` 与 `plugin/package.json` 位于同一目录，运行时直接读取自身包清单即可：

```js
import { readFileSync } from 'node:fs' // index.js 已经导入
function readHostVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : null
  } catch {
    return null
  }
}
```

- 模块加载时读取一次并缓存（`version` 只在发布/重载插件时变化，符合“重载后生效”的预期）。
- 读取失败（异常、缺字段）返回 `null`，接口仍正常响应，由 Client 显示“未知”。
- 也可用 `createRequire(import.meta.url)('./package.json').version` 或 Node 22 的
  `import pkg from './package.json' with { type: 'json' }`；`readFileSync` 与现有
  `lib/skill.md` 的读取方式一致，且不需要额外依赖，推荐前者。
- 不要依赖 `process.cwd()` 或 profile 路径：插件可能被复制安装、也可能被符号链接到任意
  仓库目录，`import.meta.url` 相对路径最稳。

### 2.2 Client 版本

浏览器侧没有可信/稳定的方式在运行时得到本包版本号：

- DSH `client-modules` 的 boot graph 与 module table 只暴露 `id`/`url`/`rev`/`inject`/
  `external`/`immediately`/`config`/`isolation` 等字段，没有包版本；`rev` 是文件元数据生成
  的不透明 revision，不是语义版本。
- `/plugins/<package>/...` 只服务构建产物与 `./assets/*` 导出的资源，不会把 `package.json`
  直接暴露成可 fetch 的模块；本插件的 Client 也没有走 DSH 的 Client 构建工具链。
- DSH 自带 UI 包的版本显示（如侧栏 `process.env.DSH_CLIENT_VERSION`）是仓库构建脚本在
  bundle 时替换进去的常量，而且表示 DSH 自身版本。

因此首版方案是在 `plugin/client.js` 顶部显式维护一个常量，例如：

```js
/** 必须与 plugin/package.json 的 version 保持一致（tools/validate.mjs 校验）。 */
const CLIENT_VERSION = '0.12.6'
```

这样 tooltip 中“Client 版本”来自当前实际加载的浏览器代码，“Host 版本”来自 Host 当前加载
的代码，两者对比能真实反映 Client 是否陈旧。

### 2.3 同步与防漂移

`plugin/package.json` 仍是发布动作的唯一版本来源（AGENTS.md：分支内不改版本号，发布时
统一改 `package.json` + `CHANGELOG`）。为防 `CLIENT_VERSION` 忘记同步：

1. 在 `tools/validate.mjs` 增加校验：读取 `plugin/package.json` 的 `version`，从
   `plugin/client.js` 用正则提取 `const CLIENT_VERSION = '...'`，断言二者相等；
2. 在 `docs/development.md` 的发布步骤里注明发布提交要同时更新 `plugin/client.js` 的
   `CLIENT_VERSION`；
3. 可选：内部开发时临时改一边即可验证 tooltip 的“不一致”提示，提交前由 validate 拦住。

> 说明：`files` 字段不需要新增内容（`client.js`/`index.js` 已在其中，`package.json` 始终随包）。

## 3. Host 新接口设计

建议新增常量与路由：

```js
/** 当前插件包版本（供面板显示 Host 版本，不依赖手机连接）。 */
const VERSION_PATH = '/android/version'
const HOST_VERSION = readHostVersion()
```

路由（放在 `installMirror` 内，与其他路由共用 `register` 辅助函数）：

| 项 | 设计 |
|---|---|
| 方法 | `GET` / `HEAD`；其他方法 `405` + `allow: GET, HEAD` |
| 路径 | `/android/version`（exact） |
| 鉴权 | 复用 DSH carrier 默认 `required` 校验，handler 不重复做 fence |
| 响应 | `200 application/json; charset=utf-8`，`cache-control: no-store` |
| 响应体 | `{ "name": "dsh-android-control", "version": "0.12.6" }`；读取失败时 `version: null`（或仅 `{ "version": null }`，由 Client 显示“未知”） |
| 依赖 | 纯内存常量，不调用 `controller.resolve()`、不读设备、不依赖调试开关或 WebSocket，无设备/未选设备也能返回 |
| 生命周期 | 与 `installMirror` 其他路由一致，跟随 `scope.effect` 注册/注销；`webServer`/`connection` 不可用时路由不存在，由 Client 降级显示 |

伪代码：

```js
register({
  kind: 'exact',
  path: VERSION_PATH,
  handler: (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'application/json' }).end()
      return
    }
    sendJson(res, 200, { name: 'dsh-android-control', version: HOST_VERSION })
  },
}, `android-control: GET ${VERSION_PATH}`)
```

不放在 `lib/ops.js`：它不涉及设备操作、不需要错误码转换；放 `index.js` 与 `/android/debug`
等轻量路由并列即可。

## 4. Client 交互与 UI 设计

### 4.1 入口图标与位置

- 在面板标题栏新增一个 info 图标按钮（内联 SVG，圆 + `i`，与现有 13–14px 线性图标风格一致；
  可顺带给 `UiIcon` 增加 `info` 名称），建议放在标题之后或靠近“收起”按钮的位置。
- 可访问性：`aria-label="版本信息"`、`aria-expanded={versionOpen}`，**不要**同时设置原生
  `title` 属性，避免原生提示与自定义 tooltip 重复弹出。
- **标题栏宽度需要实测/微调**：面板默认宽 288px，内容区约 268px；当前标题栏固定宽度
  约 `18 + 6×24 = 162px`，加 7 个 6px gap 共 42px，标题只剩约 64px；再加一个 24px 按钮和
  6px gap 后标题只剩约 34px，4 个中文字（约 48px）可能换行。实现时建议把标题栏 gap 收到
  4px、info 按钮用 20px，或调整标题字号/省略方式，并在默认宽度与 50% 缩放（200px）下检查
  不挤压其他按钮；必要时把 tooltip 入口放在底部状态/详细信息附近，但优先按需求放标题栏。

### 4.2 Tooltip 交互

- 触发方式：`onMouseEnter`/`onMouseLeave` 处理 hover；`onClick` 切换 pinned 状态，保证触屏
  和键盘可达（`onFocus` 可显示，`onBlur` 收起）；`Escape` 或点击外部取消 pinned。
- 组件内状态（`AndroidMirror` 中）：`versionOpen`（含 hover/focus/pinned 的组合）、
  `hostVersion`、`hostVersionError`/loading；面板收起或组件卸载时重置状态并忽略在途请求
  （用请求序号/取消标记防竞态，避免旧响应覆盖新结果）。
- 数据获取：每次真正变为可见时（hover/click 打开）请求 `GET /android/version`
  （`cache: 'no-store'`）；不要只读一次并永久缓存，因为 Host 插件可单独重载，版本可能在
  不刷新页面的情况下变化。请求轻量，可接受每次打开请求一次；同一时刻在途时去重。
- 展示内容（两行，标签左、值右，11px 等宽或系统字体）：
  - `Host 版本`：`0.12.6` / `获取中…` / `无法获取`（或 `未知`）
  - `Client 版本`：`0.12.6`（常量，立即可显示，不等待 Host）
- 不一致提示：当 Host 版本成功获取且 `hostVersion !== CLIENT_VERSION` 时，追加一行警示
  （沿用 `#fcd34d` 黄色）：提示“Client 与 Host 版本不一致，请强制刷新页面（Ctrl+F5）”。
  若 Host 请求失败（例如旧 Host 未注册路由 / 插件重载中），仅 Host 行显示“无法获取”，
  Client 行照常显示，不阻塞面板其他功能。
- 位置与层级：面板 `panelStyle` 有 `overflowY: 'auto'`，tooltip 宜用 `position: absolute`
  挂在包住 info 按钮的 `position: relative` 容器上（`right: 0` 或按实际位置调整、`top:
  calc(100% + 6px)`、`zIndex` 高于画面、`pointerEvents: 'none'`），保持在面板边界内，
  避免被滚动容器裁切或拦截点击；容器若可 hover，确保鼠标移入 tooltip 不立即关闭
  （可把 tooltip 放容器内并统一监听 enter/leave，或干脆 pointerEvents: none 仅由按钮触发）。
- 不要使用 `document.body` portal / 独立弹层（DSH 插件规范不鼓励向 body 追加 DOM）。

### 4.3 可选：详细信息面板

需求只要求 info 图标 + tooltip；首版不必同时加到“详细信息”行里，避免重复维护。若用户希望
“详细信息”也显示版本，可直接复用同一组状态追加两行。

## 5. 改动文件与实现步骤（后续实现时）

1. `plugin/index.js`
   - 顶部新增 `VERSION_PATH` 常量与 `readHostVersion()`/`HOST_VERSION`（模块加载时读取）；
   - 在 `installMirror` 中 `/android/info` 路由附近注册 `GET /android/version`；
   - 不改动设备控制器、scrcpy、WebSocket、ops 或调试日志行为。
2. `plugin/client.js`
   - 顶部常量区新增 `CLIENT_VERSION = '0.12.6'` 及同步注释；
   - `AndroidMirror` 内新增 tooltip 状态、Host 版本拉取与竞态保护、面板关闭重置；
   - 标题栏加入 info 图标按钮与 tooltip 节点（内联 SVG/样式，遵循现有深色面板风格）；
   - 检查标题栏宽度、拖动事件、`aria-*` 与指针事件。
3. `tools/validate.mjs`
   - 增加 `CLIENT_VERSION` 与 `plugin/package.json` `version` 一致性断言。
4. 文档
   - `README.md` 面板“顶部图标”与“详细信息”段落补充 info 图标/版本提示说明；
   - `docs/architecture.md` “路由与鉴权”补充 `GET /android/version`（无设备依赖）；
   - `plugin/README.md` 路由表补充该接口；
   - `docs/development.md` 发布步骤注明同步 `CLIENT_VERSION`。
5. 不改 `plugin/package.json` 版本号、不写 `CHANGELOG`（按仓库发布流程，功能分支内不做发布动作）。

## 6. 验收测试清单

1. 静态检查：`node --check plugin/index.js`、`node --check plugin/client.js`、
   `node tools/validate.mjs`（含版本一致性新断言）。
2. 重载插件后验证路由（沿用 `docs/development.md` 方法）：
   - 未认证 `GET /android/version` 应返回 401（路由存在；404 说明未注册）；
   - `POST /android/version` 应返回 405 + `allow: GET, HEAD`；
   - 认证后的浏览器/会话请求返回 `{"name":"dsh-android-control","version":"0.12.6"}`，
     `cache-control: no-store`；
   - 未连接手机、未选择设备时仍能返回版本。
3. 浏览器强制刷新（Ctrl+F5）后：
   - hover info 图标弹出 tooltip，显示 Client 版本与 Host 版本（正常时均为 `0.12.6`）；
   - 点击 info 图标可固定/关闭 tooltip，Escape、点击外部可关闭，键盘 focus 可见；
   - 面板收起再打开时 tooltip 不残留；
   - 临时把 `CLIENT_VERSION` 改成不同值（或模拟 Host 版本不同）时应显示不一致警示；
   - 模拟接口失败/404 时 Host 行显示“无法获取”，面板其余功能正常；
   - 默认缩放和 50% 缩放（面板宽度约 200px）下标题栏不溢出、不挤出其他按钮；
   - 确认 info 按钮不会触发标题栏拖动，tooltip 不拦截画面点击。
4. 回归：打开面板、视频流/图片流、回控、输入条、虚拟键盘、详细信息、调试日志开关均与改动前
   一致；默认调试日志仍为关闭。

## 7. 风险与限制

- **版本号双写**：`plugin/package.json` 与 `plugin/client.js` 的 `CLIENT_VERSION` 可能漂移；
  靠 `tools/validate.mjs` 断言 + 发布步骤提醒降低风险，但无法做到真正单一来源（除非给 Client
  引入构建步骤或改造 DSH 服务端注入，均超出本次范围/不划算）。
- **旧 Client 仍是旧代码**：如果浏览器缓存/未强刷的是没有 info 图标的旧版 `client.js`，在强刷
  之前根本看不到新入口；tooltip 只能帮助“已加载新 Client”的用户发现 Host 版本差异。
- **标题栏拥挤**：面板窄（尤其 50% 缩放）时新增按钮会挤压标题，需要按 4.1 的宽度预算微调样式
  并实测。
- **Host 版本反映的是当前运行 Host 模块加载时的 package.json**：发布/修改版本后需要重载插件
  （或重启 dsh web）才会更新；Client 每次打开 tooltip 会重新请求，不依赖页面缓存。
- **语义歧义**：若“Host 版本”实际想要 DSH Host 运行时版本而非本插件 Host 半版本，需要另行
  确认并调整数据来源；当前方案不引入对 DSH 内部包的依赖。
- 本插件现有面板文案均为硬编码中文，未接入 `ctx.locale`；新增 tooltip 文案沿用中文即可，
  不引入新的本地化机制。

## 8. 参考

- `plugin/index.js`：`apply`、`installMirror`、`register`、`sendJson`、`/android/info` 路由。
- `plugin/client.js`：`AndroidMirror`、`panelStyle`、标题栏按钮、`refreshInfo`、`closePanel`。
- `plugin/package.json`：`version`、`exports`、`dsh.client`。
- `tools/validate.mjs`、`docs/development.md`：校验脚本与发布/重载流程。
- `README.md`、`docs/architecture.md`：面板功能与路由/鉴权说明。
- DSH `0.3.0-rc.2` 源码（用于确认 Client 侧能力）：
  - `packages/client/modules/src/client/manifest.ts`（`WebBootEntry`/`WebBootGraph` 字段，无包版本）；
  - `packages/client/modules/README.md`（boot graph、`/plugins` 路由与 revision）；
  - `packages/client/ui-sidebar/src/client/SidebarRoot.tsx` 与
    `scripts/client-build-environment.ts`（`DSH_CLIENT_VERSION` 为构建时注入的 DSH 版本）；
  - `packages/client/ui-primitives/src/client/Tooltip.tsx`（tooltip 的 hover/click/focus/Escape
    交互语义，仅参考行为，不 import Harness Client 包）。
