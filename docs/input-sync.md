# 面板输入框与手机输入框同步问题调研

> 关联：[virtual-keyboard.md](virtual-keyboard.md)  
> 对象：`dsh-android-control` 当前面板输入条（`plugin/client.js`、`plugin/index.js`）  
> 问题：手机输入框已有内容不同步到面板；快速输入/删除时后输入字符插到新字符
> 之前；评估是否改成“全量更新 + 时间戳”避免旧数据覆盖新数据。  
> 本阶段只做调研与设计，未改动运行时代码。

> 2026-12-15 更新：用户已确认采用本报告的混合方案（全量目标文本 + 单调
> revision + Host 原子 diff），并允许输入条打开时将手机光标移到末尾
> （`KEYCODE_MOVE_END`）。

## 结论摘要

1. **两个问题不是同一个原因，需要同时修**：
   - “已有内容不同步”主要是**初始字段读取**问题：只在打开输入条时读一次、依赖
     较慢且不稳定的 `uiautomator dump`、字段识别/占位符过滤过窄、读取与用户开始
     输入存在竞态；随后没有任何重新同步/校验。
   - “字符插到前面/删除更明显”主要是**并发与原子性**问题：客户端多个
     `/android/text` 请求可以同时在飞，且服务端 scrcpy 路径把一次“退格 ×N + 追加
     文本”拆成多个独立入队的控制消息，并发请求会在中间穿插；再叠加
     `sentTextRef` 乐观基线和失败回滚，旧状态会覆盖新状态。
2. **不建议原样改成“每次按键全量替换手机字段”**：Android 没有通用的原子
   `setText` 接口，全量替换要靠清空 + 重打（backspaces/ADBKeyboard clear +
   commit），每个字符都做代价高、破坏光标/选区/撤销/自动补全，长文本还会撞到
   现有 150/200 次退格上限；而且在手机侧内容已变化时，用旧的手机读取结果做全量
   覆盖反而会覆盖更新的数据。
3. **采用“全量状态语义 + 单调 revision + Host 侧最小 diff 原子应用”**
   （用户已确认）：
   - 客户端保存完整目标文本，每次变化递增 `revision`，single-flight 只发送最新
     目标状态（不再发依赖旧基线的增量）；
   - Host 为当前设备/字段维护 `{ fieldKey, revision, lastAppliedText }`，丢弃
     `revision <= applied` 的旧请求，从 Host 的 last-applied 计算最小编辑，并在
     一次原子操作中注入手机；成功后返回 `appliedRevision`；
   - 失败不再把客户端基线回滚到旧值，只保留目标状态并重试最新 revision；
   - 初始同步要等待字段读取完成（loading/禁编辑或合并），处理光标/选区与字段
     切换；基线不确定时标记 unknown，要求重新读取或走全量兜底替换。
4. **关于“全量更新 + 时间戳”**：
   - 用“版本号/时间戳防止旧数据覆盖新数据”的方向是对的，但应该作为**请求排序
     与幂等**的机制：使用每个 writer/会话的单调 revision（不要依赖客户端
     `Date.now()` 跨刷新/多窗口的时钟），并让 Host 负责丢弃过期 revision；
   - 它只能约束**面板发起的写入**；手机侧用户输入、IME 自动纠错/组合、Agent 工具
     直接改字段都不带这个 revision，仍需重新读取/字段 generation/失效检测来
     处理，时间戳本身解决不了手机侧修改；
   - 全量目标文本可以作为协议载荷（小字段、易恢复），设备侧仍只应用 Host 算出的
     最小 diff；**全量清空重写只作为异常重同步/兜底**，不要每键执行。

## 1. 现状实现回顾

```
面板 <input> 变化
  └─ composition 期间暂停
  └─ 30ms 防抖 scheduleSync(next)
       └─ sendTextDelta(next)
            ├─ 计算 sentTextRef（“已发给手机的内容”）与 next 的公共前缀
            ├─ 立即把 sentTextRef.current = next（乐观更新）
            └─ fire-and-forget fetch POST /android/text
                 { backspaces: previous.length - common, text: next.slice(common), submit }
                 ├─ scrcpy control 就绪 且 text 为纯 ASCII：
                 │    loop await control.key(67) × backspaces
                 │    await control.text(text)
                 │    submit 时 await control.key(66)
                 └─ 否则（adb）：
                      controller.exclusive {
                        resolve + ensureAwake
                        input keyevent 67 × backspaces
                        inputText(text) // ADBKeyboard B64 或 input text
                        input keyevent 66 if submit
                      }
```

关键代码位置：

| 位置 | 行为/问题 |
|---|---|
| `plugin/client.js:888-904` | `loadFieldText()`：打开输入条时 GET `/android/field`；`found !== true` 或 `masked` 直接返回；`text === ''` 或 `inputValueRef.current !== ''` 返回；用正则跳过“占位提示”样式的文本 |
| `plugin/client.js:942-966` | `sendTextDelta()`：无 in-flight 保护；`sentTextRef.current` 同步乐观更新；失败时 `sentTextRef.current = previous` 回滚 |
| `plugin/client.js:968-974` | `scheduleSync()`：只清旧定时器；已发出的 fetch 不取消、不等待 |
| `plugin/client.js:976-982` | `submitInput()`：清定时器但不等待/串行化在途请求 |
| `plugin/client.js:1882-1925` | 输入框 onChange/onCompositionEnd 调 `scheduleSync`，Enter 调 `submitInput` |
| `plugin/index.js:762-812` | `POST /android/text`：scrcpy 路径逐条 await 退格再 `text`；adb 路径整段包在 `controller.exclusive` |
| `plugin/lib/control.js:145-162` | `ScrcpyControl` 的队列按**单条消息/单个方法调用**入队，不是按整个文本编辑事务 |
| `plugin/lib/control.js:399-415` | `text()`/`key()` 各自单独 `#enqueue`；`key()` 固定 metaState=0 |
| `plugin/lib/device.js:336-361` | `focusedFieldText()`：`uiautomator dump`，只接受 `focused="true"` 且 class 匹配 `EditText/AutoCompleteTextView/SearchAutoComplete` 的节点；返回 text/masked/class，不含光标/选区/字段身份 |
| `plugin/lib/device.js:1162-1204` | `inputText()`：ADBKeyboard 广播；`clear` 用 `KEYCODE_MOVE_END` + 150 次退格；ADBKeyboard 不可用时非 ASCII 抛错 |
| `plugin/index.js:466-495` | `GET /android/ime`：解析 `mIsInputViewShown`、`mInputEditorInfo` 的 inputType/imeOptions、mServedView、mCurMethodId；不含字段文本/字段身份/光标 |

## 2. 根因分析

### 2.1 为什么手机输入框已有内容不会同步到面板

1. **只在打开输入条时读取一次**：`loadFieldText()` 只在手动点 ⌨ 或自动检测到
   可编辑焦点时调用；手机内容后来变化（用户在手机上输入、切换字段、App 自动
   填充/纠错）不会触发重新读取。
2. **`uiautomator dump` 慢且可能失败**：实测该设备一次 dump 约 2–3 秒；调研时
   一次只读 dump 甚至返回 `Killed`。当前代码虽然循环 3 次，但每次之间只等
   350ms；失败时 `focusedFieldText` 返回 `found: false`，`loadFieldText` 静默
   返回，面板保持空基线。之后面板输入会被当作追加，而手机上其实是“已有内容 +
   新内容”，两边立刻分叉。
3. **字段识别过窄**：只认 `EditText/AutoCompleteTextView/SearchAutoComplete`
   类名和 `focused=true`。Compose、Flutter、WebView、自定义控件或某些系统
   搜索框可能不是这些类名，或 `text` 属性为空/只在子节点；密码字段按预期屏蔽，
   但非密码字段也可能读不到。
4. **占位符过滤可能误杀真实内容**：`/^(搜索|请输入|输入|Search|Type|Enter|Message|说点什么|备注|添加)/i`
   以及以 `…`/`...` 结尾的判断，会把真实以这些词开头或以省略号结尾的文本当成
   占位提示跳过。
5. **与用户输入竞态**：自动打开路径 `refreshIme()` 里先 `openInputBar(true)` 再
   `void loadFieldText()`；读取要 2 秒左右。用户在读取返回前开始打字时，
   `inputValueRef.current !== ''` 会让读取结果被丢弃；此时面板只有新输入的
   内容，手机却有原有内容加新输入，基线永远补不回来。
6. **没有光标/选区信息**：uiautomator 的节点属性不提供光标位置/选区；如果手机
   光标原本在文本中间，面板却按“末尾追加/末尾退格”计算，也会导致两边文本不一致
   （见 2.3）。
7. **打开输入条时先清空面板状态**：`openInputBar` 把 `sentTextRef=''`、
   `inputValue=''`，然后异步读取；读取失败或迟到时，面板就是空/新输入内容，
   没有任何“未同步/未知”标记。

### 2.2 为什么快速输入时字符会插到前面，删除时更明显

这是最关键的并发 bug，代码可以逐段对上：

1. **客户端不等待前一个请求**：`scheduleSync` 30ms 防抖后调用 `sendTextDelta`，
   但 `fetch` 发出后不记录 in-flight；下一次 30ms 到点又可以发第二个请求。
   连续打字/连续退格会产生多个并发的 `/android/text` HTTP 请求。
2. **服务端 scrcpy 路径不是一个原子事务**：`plugin/index.js:790-795` 对一次
   请求执行：
   ```js
   for (let i = 0; i < backspaces; i += 1) await control.key(67)
   if (text !== '') await control.text(text)
   if (submit) await control.key(66)
   ```
   每个 `control.key()` / `control.text()` 单独调用 `#enqueue`。假设请求 A 是
   “退格 3 次 + 加 'x'”，请求 B 是“加 'yz'”：
   - A 的第一次 `await control.key(67)` 入队后让出事件循环；
   - B 到达，入队 `text('yz')`；
   - A 恢复，入队第二次 `key(67)`……
   最终设备收到的顺序可能是 `DEL, TEXT(yz), DEL, DEL, TEXT(x)`，表现为新输入
   的字符插到旧操作前面、退格删掉不该删的内容；删除次数越多越容易撞上。
   另外 `control.key()` 内部还有 20ms 的 down/up 间隔，更容易让并发请求插入。
3. **`sentTextRef` 乐观更新 + 失败回滚**：请求 A、B 并发时，A 把基线设为 A 的
   next，B 设为 B 的 next。如果 A 失败而 B 成功，A 的 catch 执行
   `sentTextRef.current = previous`（A 之前的旧基线），把 B 已成功的新状态覆盖
   回旧值；后续请求就会按错误基线计算公共前缀，继续错乱。
4. **submit 与文本请求竞态**：`submitInput` 只清除了 debounce 定时器，没有等待
   正在飞行的请求；回车可能和退格/文本交错。
5. **HTTP 到达顺序不保证**：即使客户端按代码顺序 `fetch`，同一页面的多个请求
   在服务端处理的先后也不应被假设等于调用顺序（HTTP/2 多路复用、网络抖动、
   服务端异步 await 都可能改变顺序）。必须显式串行化或携带可排序的版本。
6. **增量算法本身依赖基线**：`sentTextRef` 必须严格等于“手机当前文本”，否则
   公共前缀算出的 backspaces/text 就会在错误位置编辑。任何初始同步失败、手机侧
   修改、光标不在末尾、IME 自动纠错都会破坏这个前提。

### 2.3 增量方案的隐藏假设

现有增量编辑隐含以下假设，但都没有被保证：

- 手机字段文本完全等于 `sentTextRef`；
- 手机光标在文本末尾，且没有选区（`backspaces` 通过 `KEYCODE_DEL` 从光标处向前
  删；`TEXT` 从光标处插入）；
- 手机输入法不会在后台改动文本（组合、自动纠错、联想替换）；
- 面板是唯一的写入者（Agent 的 `android_text`、`android_key`、人工在手机上
  操作、其他面板/浏览器窗口都可能改同一字段）；
- 初始读取一定成功且不会与用户输入竞态；
- 文本长度不超过现有上限（`/android/text` 退格最多 200，`inputText` clear 150
  次退格）。

只要其中一条不成立，增量就会“越改越乱”；全量状态 + 重新同步设计就是为了
消除这些隐含假设。

## 3. 方案对比

| 方案 | 做法 | 优点 | 问题 | 结论 |
|---|---|---|---|---|
| A. 修补现有增量 | 客户端 single-flight + 服务端原子化 + 修初始读取 | 改动小；设备侧编辑量最小、性能好 | 仍然依赖 `sentTextRef` 基线；手机侧修改/光标中间仍会漂移；需要重新同步兜底 | 必须做，但不够 |
| B. 客户端每次发送完整文本 + 时间戳，Host 全量替换手机字段 | 每键清空字段再重打全部文本 | 协议简单；latest wins；不依赖客户端增量基线 | 每次按键清空重打：慢、闪烁、破坏光标/选区/撤销/IME 自动补全；长文本受退格上限/输入法限制；ADBKeyboard clear 不可靠；基于旧读取的全量写入会覆盖更新的手机内容；时间戳无法解决手机侧写入 | **不推荐每键执行** |
| C. 混合（推荐） | 协议载荷是“完整目标文本 + 单调 revision”；Host 维护 last-applied 状态，丢弃旧 revision，算最小 diff，原子注入；客户端 single-flight；全量替换仅做重同步兜底 | 解决乱序/丢请求/基线漂移/失败恢复；设备侧仍是小编辑；可验证幂等；为虚拟键盘与面板双端输入提供统一模型 | 需要 Host 维护字段会话并正确失效（手机侧修改/字段切换）；初始读取仍要修；实现量中等 | **推荐** |

### 3.1 直接回答“全量更新 + 时间戳是否更好”

- **在“防止旧请求覆盖新数据”这件事上，比现在的乐观增量更好**：请求自包含完整
  目标状态和版本号，服务端可以丢弃旧版本，失败后重发最新状态就能收敛，不需要
  依赖之前是否成功、不用回滚基线。
- **但不能理解成“每个按键都把手机输入框清空重打”**：Android 没有通用的
  `setText`，全量重写代价大且有副作用；应该在 Host 侧用 last-applied 文本做最小
  diff，再把 diff 原子地注入设备。对手机来说仍是小编辑，对协议来说则是全量状态。
- **时间戳不是充分条件**：
  - 客户端 `Date.now()` 在多标签页、刷新、设备时钟偏差下不可靠；用每个写入会话
    的单调 `revision`（必要时加 writer/session id），Host 返回 `appliedRevision`；
  - 手机侧用户输入、IME 自动纠错、Agent 工具直接写入没有面板 revision，Host 不能
    仅凭 revision 判断手机当前内容；需要字段/焦点 generation、外部写入失效、
    重新读取或要求重同步来约束；
  - 如果仍然只用“从手机读到的旧文本”做全量覆盖，同样会用旧读取结果覆盖手机
    新内容；必须解决冲突策略（读回/标记未知/用户确认）。
- **结论**：把全量目标文本 + 单调 revision 作为**同步协议语义**，Host 侧做
  最小 diff + 原子应用；初始/异常时重读或全量重同步。这是更稳的方案，但不是
  “每次按键整框重写 + 客户端时间戳”。

## 4. 推荐设计（混合方案 C）

### 4.1 状态模型

客户端（共享 store，镜像输入条与虚拟键盘共用）：

```text
desiredText: string           // 面板当前完整目标文本
revision: number              // 每次用户编辑/提交递增；单调
compositionActive: boolean    // 宿主输入法组合期间暂停发送
ackRevision: number           // 最近一次确认已应用的 revision
inFlight: boolean
pendingSubmit: boolean
fieldSessionId / generation   // 当前手机字段身份，切换时重置
```

Host（按设备 serial + 字段会话）：

```text
InputSession {
  serial,
  fieldKey / fieldGeneration, // 来源：焦点窗口/编辑器信息/字段身份（见 4.4）
  appliedRevision,
  appliedText,                // Host 最后一次确认已成功写进手机的完整文本
  known: boolean,             // 基线是否可信；外部修改/切换字段后置 false
  queue: 串行输入队列 / 锁
}
```

### 4.2 客户端行为

1. 输入变化：更新 `desiredText`、`revision += 1`，调用 `pump()`。
2. `pump()` 使用 single-flight：若已有请求在飞，只设置 `dirty=true`；请求完成
   后若 `revision > ackRevision` 或 pendingSubmit，发送**当前** `desiredText` +
   `revision`（不是旧的队列项，避免积压/乱序）。
3. 提交（Enter）：`revision += 1`，`submit: true`，随同一状态发送；若正在飞行，
   等当前完成再发最新（不要只清定时器）。
4. 失败：不修改 `desiredText`，不把基线回滚成旧文本；保留最新 revision，按退避
   重试或提示“同步失败”。若 Host 返回 `needResync`，进入重新读取字段流程。
5. 组合输入（中文 IME）：`compositionstart/end` 期间暂停 pump，结束后提交最新
   状态；不要发送半成品组合串。
6. 初始/字段切换：进入 loading 状态；读取字段成功后设置 `desiredText`、
   `revision`（以新会话基线从 0 或 Host 返回的基线开始）、`ackRevision`；
   若用户已有草稿，按明确的合并策略处理（建议 loading 期间禁用输入或把用户
   新输入排队，优先不丢用户输入也不覆盖手机内容——见 4.4）。
7. 移动输入条（镜像 ↔ 虚拟键盘）只改 UI 挂载位置，store 状态与 in-flight pump
   不变。

### 4.3 Host 接口与协议

建议在保留 `/android/text` 向后兼容的同时，新增 stateful 接口（或扩展
`/android/text` 并增加字段；新接口更清晰，避免旧调用方语义混淆）：

```http
POST /android/input
Content-Type: application/json

{
  "sessionId": "output.json 或前端生成的字段会话标识",
  "revision": 12,
  "text": "完整目标文本",
  "submit": false,
  "mode": "sync"            // sync | submit | replace(可选，明确重同步)
}
```

响应：

```json
{ "ok": true, "appliedRevision": 12, "via": "scrcpy", "latencyMs": 3 }
```

规则：

- `revision <= session.appliedRevision`：直接返回 `{ ok: true, stale: true,
  appliedRevision }`，不写入手机（防止迟到/重试旧请求覆盖新状态）。
- `session.known !== true`：返回 `409 { ok: false, needResync: true, message }`，
  客户端重新读取手机字段；不要拿未知基线做破坏性 diff。
- 正常：在**一个原子输入事务**里计算并应用
  `edit(appliedText → text)`（或 `delete count + insert text`），成功后
  `appliedRevision = revision`、`appliedText = text`。若 `appliedText` 与真实
  手机文本不一致（外部修改），由外部写入失效机制负责（4.5）。
- `submit: true`：在同一原子事务末尾发 Enter/提交（不要拆成两个请求）；提交
  成功后是否清空字段按现有语义（面板行为）处理。
- 长度/权限校验：限制 body 大小（必要时提高原来 16KB 上限或按 UTF-8 字节分片/
  流式）、校验 revision 为非负整数、submit 布尔值；key 注入仍走 `/android/key`。
- 兼容：旧的 `/android/text`（`backspaces/text/submit`）可保留给旧客户端或
  Agent 工具内部使用，但面板客户端切到新接口；新接口内部同样需要串行化。
- 多个浏览器窗口/多客户端：`sessionId` 区分写入者；Host 对同一设备字段仍然只有
  一个 applied 状态，不同 session 的 revision 不可直接比较 → 需要 Host 分配字段
  generation/version 或对多客户端做互斥/最后写入提示。至少虚拟键盘与镜像在同一
  页面共享一个 store，不会产生两个面板 writer；多窗口场景可先检测冲突并要求
  重读（第 7 节未验证）。

### 4.4 原子应用实现

**这是修复“字符插到前面”的关键，和协议 revision 同等重要。**

- 新增 `ScrcpyControl.applyTextEdit({ backspaces, text, submit })`（或在 Host
  路由里把整个事务放进一个 `#enqueue` 任务）：在同一个队列任务中依次发送所有
  `KEYCODE_DEL`、`TEXT` 消息、Enter，期间不允许其他请求/手势插入。现在
  `key()`/`text()` 各自独立入队，必须改成事务级入队。
- adb 路径已有 `controller.exclusive()` 包住整个请求，但还要保证：
  - 面板 `/android/input` 与 `android_text` 工具、`android_key` 工具、点击/滑动
    路由共享同一输入锁/队列，避免面板编辑被 Agent 或手势插入；
  - 多部分操作（退格+文本+回车）在一次 exclusive 内完成。
- 对 scrcpy 路径，建议也把面板文本事务与手势操作通过同一设备互斥/输入队列
  协调（或至少保证面板输入事务不与 `controller.exclusive` 里的 adb 操作并发）；
  注意避免与现有“scrcpy 快路径绕过 exclusive”的设计产生死锁。
- Host 端 `InputSession` 更新必须在事务成功后才提交 `appliedText/revision`；
  若中途失败，将 `known=false`，让客户端重读/重同步，而不是用部分完成的状态
  继续算 diff。

### 4.5 初始同步与字段识别

- **打开输入条/虚拟键盘窗口/字段焦点变化时读取字段**：
  - 修复 `focusedFieldText()` 的字段识别：除 `EditText/AutoCompleteTextView/
    SearchAutoComplete` 外，尝试读取 focused 且 `editable`/可输入属性的节点；
    对 uiautomator 返回但 class 不匹配的 focused 节点可做保守回退（仅当有
    `text` 且非 password/非系统 UI 时）；保留密码屏蔽；
  - 去掉/收窄占位符正则过滤：优先依赖节点 `text` 与字段状态，只在明确是 hint
    属性时跳过，避免把真实内容误判为占位符；
  - 增加重试/超时/缓存策略；`uiautomator dump` 较慢时不要每键轮询，只在打开/
    切换字段/手动重同步时读；读取期间 UI 显示“正在读取手机输入框…”，并暂停
    发送或禁用编辑（或缓存用户输入，见下）；
  - 读取成功后设置 Host `appliedText`/客户端 `desiredText` 与新字段 session；
    如果读取失败，明确显示“无法读取手机输入框，不同步”，不要假装基线为空后
    继续发增量。
- **光标/选区**：uiautomator 不提供光标位置/选区。用户已允许在输入条打开或
  进入编辑时发送 `KEYCODE_MOVE_END`（并在状态区提示“以末尾编辑”），使面板
  “末尾追加/退格”假设成立；若必须保留手机上的中间光标/选区，需要自定义 IME/
  无障碍 helper 才能获知/恢复选区，列为限制/后续。
- **读取与用户输入竞态**：加载期间若用户已输入，方案：
  1. 更简单：loading 时禁用输入框（或输入排队到读取完成）；
  2. 更好的体验：保留用户草稿；读取返回后把草稿合并到手机原文本末尾（或提示
     用户选择“用面板内容/保留手机内容”），但不要静默丢弃任一方。
- **占位符/密码**：密码字段继续不同步/不编辑（`masked`）；占位提示不载入。

### 4.6 外部修改与失效策略

- Host 在以下情况把当前设备/字段 `InputSession.known = false`（或清空 session）：
  - Agent 的 `android_text`、`android_key`、`android_shell`（影响文本/焦点）或
    其他直接通过 adb 的文本工具调用；
  - 面板点击/滑动导致焦点/字段变化；
  - `/android/ime` 检测到字段变化（当前仅提取 inputType/imeOptions；可扩展
    `fieldId`/`mServedView`/焦点窗口 hash 作为字段 generation）；
  - 用户手动在手机上输入/切换 App（Host 无法主动感知时至少在下一次面板编辑
    前通过重读/提示处理）。
- 客户端在收到 `needResync` 或字段切换时重新读取 `/android/field`，更新基线与
  revision；UI 状态区显示重新同步结果。
- 如果 Host 无法确定手机当前内容又必须写入（例如用户直接要用面板内容覆盖），
  提供显式的“覆盖手机输入框”按钮，走**全量重同步**（见 4.7），并提示会覆盖
  手机上已有内容。
- 多个面板/标签页：不要在客户端用 `Date.now()` 互相覆盖；Host 统一按 session
  管理，必要时拒绝非当前 session 或要求刷新；这是后续增强。

### 4.7 全量重同步/兜底替换

不是每键路径，只在需要恢复一致性时使用：

- 可用方案：
  - 光标移到末尾（`KEYCODE_MOVE_END`）+ 足够退格清空（现有 `inputText` clear
    150 次上限；长文本需要扩展/循环，但会慢且产生大量事件）+ 插入完整目标文本
    （scrcpy TEXT 分片或 ADBKeyboard B64）；
  - 或 ADBKeyboard `ADB_CLEAR_TEXT` + `ADB_INPUT_B64`：仓库已注明 `ADB_CLEAR_TEXT`
    在部分 App 不可靠，只作为兜底尝试；
  - 或 Ctrl+A + Delete + 插入（依赖 App 支持 Ctrl+A/选区；部分 App 不响应）；
  - 未来可评估剪贴板通道（scrcpy 协议支持设置剪贴板 + 粘贴）高效替换长文本，
    需要扩展控制协议并验证目标 App 兼容性。
- 使用前提示/记录 `known=false`；成功后建立新基线，失败则保持未知并提示用户。
- 全量替换会移动光标到末尾并可能影响撤销/自动补全，UI 应明确这是“覆盖/重同步”
  而不是正常打字。

## 5. 接口/代码改动清单

| 文件 | 改动 |
|---|---|
| `plugin/client.js` | 输入状态提升到共享 store；single-flight pump + revision；移除乐观回滚；初始读取 loading/重试/字段切换；输入条与键盘窗口互斥移动；错误提示 |
| `plugin/index.js` | 新增或扩展 stateful 输入路由（如 `POST /android/input`），校验 revision/session、维护每设备 InputSession、返回 appliedRevision/needResync；外部操作使 session 失效；读取字段接口返回字段身份/loading 语义 |
| `plugin/lib/control.js` | 增加事务级 `applyTextEdit`（单次 `#enqueue` 内发送全部退格/文本/回车），支持 metaState/repeat 的按键方法 |
| `plugin/lib/device.js` | 改进 `focusedFieldText`（字段识别/重试/屏蔽规则）；扩展 `inputText`/清空能力注意上限；字段身份/generation 辅助；IME 保存/切换/恢复（与虚拟键盘共享） |
| `plugin/lib/scrcpy.js` | 如需，提供控制事务与面板手势的串行协调；后续可选 control-only 会话 |
| `docs/` | 更新 architecture/README 的输入说明；本文件同步结论 |

## 6. 实施阶段建议

1. **P1 并发止血（先做，风险最低）**：
   - 客户端 single-flight（去掉 fire-and-forget 合并回滚）；
   - 服务端 scrcpy 文本编辑事务化（单次队列任务）+ adb exclusive 复核；
   - 立即消除“快速输入/删除乱序”的主因。
2. **P2 初始同步修复**：
   - loading 态等待读取完成；重试/字段识别/占位符规则修正；光标末尾处理；
   - 修复已有内容不同步。
3. **P3 协议升级**：
   - 全量目标文本 + revision + Host last-applied/原子 diff/过期丢弃；
   - 外部修改失效、重同步按钮/兜底替换。
4. **P4 与虚拟键盘整合**：
   - 输入条共享状态与互斥移动；ADBKeyboard 自动切换/恢复；三套布局；可选 control-only。

## 7. 测试矩阵

| 场景 | 期望 |
|---|---|
| 手机输入框已有文本，打开输入条/虚拟键盘 | 面板显示完整已有文本，后续编辑基于该文本；读取慢时显示 loading 而非空基线静默发送 |
| 读取失败（uiautomator 失败/不支持字段） | 明确提示未同步/不可编辑，不把空基线当真实内容；不破坏手机已有文本 |
| 快速连续输入 `abcdef`（30ms 内多次 onChange） | 手机文本严格按 `abcdef` 顺序；请求串行，无交错 |
| 快速输入后连续退格/输入/退格混合 | 最终文本与面板一致；删除不会删到新输入/其他字符 |
| 输入中按 Enter | 文本先于 Enter 生效，无重复/乱序 |
| 中文 IME 组合过程中 | 组合期间不发半成品；组合结束后按最新状态同步 |
| 请求失败/超时后重试 | 只重试最新 revision；旧失败响应不把基线回滚 |
| Host 收到迟到旧 revision | 返回 stale，不写入手机 |
| 手机侧同时修改字段（用户手动输入/App 自动纠正） | Host/客户端能通过失效/重读处理，不静默用旧数据覆盖；至少明确提示重新同步 |
| 切换焦点到另一个输入框（同 App 或不同 App） | 新字段读取并重建基线；旧请求/旧字段结果不写入新字段 |
| 光标在文本中间或存在选区 | 按约定归一化（移到末尾）或提示不支持；不会悄悄错位 |
| 密码框 | 不同步/不显示内容 |
| 长文本（>16KB / >200 字符删除） | 明确限制或分片/重同步策略，不静默截断 |
| 镜像输入条 ↔ 虚拟键盘窗口移动 | 草稿/同步状态不丢，不出现两个输入框同时写入 |
| 两个浏览器窗口同时编辑 | 不互相用时间戳覆盖；冲突有提示/序列化（至少不破坏手机内容） |
| 图片流/无视频流模式 | adb 路径同样串行、原子、不交错 |
| 虚拟键盘布局按键与输入条混合输入 | 按键（功能/字符）与文本条请求走同一/协调队列，顺序一致 |

## 8. 限制与未验证点

- uiautomator 无法提供光标/选区；若不引入自定义 IME/无障碍 helper，无法做严格
  的任意选区双向同步。首版建议末尾编辑模型 + 显式提示。
- Compose/Flutter/WebView/部分自绘输入框可能不暴露文本节点，初始读取仍可能失败；
  需要真机多 App 测试并补充字段识别策略，但无法保证所有 App。
- `input keyevent`/scrcpy KEYCODE/TEXT 在手机输入法组合态下的行为需要实测；
  中文文本条仍以 ADBKeyboard 为主，可点击键盘用确定文本。
- 多标签页/多浏览器 writer 的 revision 设计、字段 generation 本调研未在运行中
  验证，实现时需结合现有 `/android/ime` 与 DSH 多窗口行为补测。
- 本文件未修改代码、未对手机做输入实验（避免影响用户当前输入框）；上述乱序
  结论来自现有代码路径分析（`sendTextDelta` 并发、`/android/text` 逐条 await、
  `ScrcpyControl` 按方法入队）。
- 调研时 `uiautomator dump` 在设备上出现过 `Killed` 和约 2–3 秒耗时，说明初始
  同步必须有 loading/重试/失败提示，不能假设一次读取必成功。

## 参考

- `plugin/client.js:888-982`、`1882-1925`：输入条读取、增量同步、提交、IME 组合处理。
- `plugin/index.js:466-495`、`529-548`、`762-812`：IME/字段读取与 `/android/text` 路由。
- `plugin/lib/control.js:145-162`、`399-415`：控制队列与 key/text 入队粒度。
- `plugin/lib/device.js:336-361`、`1162-1204`：`focusedFieldText`、`inputText`。
- [virtual-keyboard.md](virtual-keyboard.md)：虚拟键盘独立窗口与输入条互斥移动设计。
