import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// plugin/client.js is a browser single file that registers its factory through
// the module loader, so load the real source in a VM and expose the pure toast
// text shortener plus the notification constants.
const source = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const marker = "    return {\n      inject: ['slots'],"
assert.ok(source.includes(marker), 'factory return marker not found')
const instrumented = source.replace(marker, [
  '    globalThis.__dshAndroidNotices = { compactNotice, DISCONNECT_NOTICE, NOTICE_DURATION_MS, NOTICE_REPEAT_WINDOW_MS, MAX_ACTIVE_NOTICES }',
  marker.slice('    '.length),
].join('\n'))
const fakeWindow = {
  __ModuleLoader__: { load(def) { fakeWindow.loaded = def } },
}
const sandbox = {
  window: fakeWindow,
  document: { documentElement: { style: { setProperty() {}, getPropertyValue() { return '' } } } },
  navigator: {},
  console,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(instrumented, sandbox, { filename: 'plugin/client.js' })
assert.ok(fakeWindow.loaded, 'client must call the module loader')
const fakeReact = new Proxy({ createElement: () => null }, { get: (target, key) => target[key] ?? (() => {}) })
fakeWindow.loaded.factory((name) => {
  assert.equal(name, 'react')
  return fakeReact
})
const { compactNotice, NOTICE_DURATION_MS, NOTICE_REPEAT_WINDOW_MS, MAX_ACTIVE_NOTICES } = sandbox.__dshAndroidNotices

assert.equal(NOTICE_DURATION_MS, 3000, 'toasts default to 3 seconds')
assert.ok(NOTICE_REPEAT_WINDOW_MS > NOTICE_DURATION_MS, 'automatic retry warnings are deduplicated beyond one toast')
assert.ok(MAX_ACTIVE_NOTICES >= 1, 'active toast stack stays bounded')

// Successful actions keep only their short prefix; timings and coordinates
// stay in the details row.
assert.equal(compactNotice('已点击 1080, 2400 · 12 ms'), '已点击')
assert.equal(compactNotice('已滑动 10,20 → 100,200 · 123 ms · 注入 12 ms'), '已滑动')
assert.equal(compactNotice('已拖放 · 12 ms'), '已拖放')
assert.equal(compactNotice('已拖动'), '已拖动')
assert.equal(compactNotice('已提交输入（ADBKeyboard） · 12 ms'), '已提交输入')
assert.equal(compactNotice('已同步输入 · 12 ms'), '已同步输入')
assert.equal(compactNotice('已开始下载截图（1080×2400）'), '已开始下载截图')
assert.equal(compactNotice('检测到输入框（可回车确认）'), '检测到输入框')

// Failures retain only the action prefix; detailed reasons stay in details.
assert.equal(compactNotice('点击失败：timeout'), '点击失败')
assert.equal(compactNotice('输入失败：HTTP 500'), '输入失败')
assert.equal(compactNotice('按键失败：closed'), '按键失败')
assert.equal(compactNotice('截图失败：画面尚未就绪'), '截图失败')
assert.equal(compactNotice('连接失败：Failed to fetch'), '连接失败')
assert.equal(compactNotice('切换失败：HTTP 409'), '切换失败')
assert.equal(compactNotice('录制失败（画面源已变化）：没有生成视频数据'), '录制失败')
assert.equal(compactNotice('声音不可用：浏览器阻止了声音播放'), '声音不可用')
assert.equal(compactNotice('无法创建音频输出：denied'), '无法创建音频输出')

// Codec fallbacks keep a readable warning while parenthetical reasons move to
// the details row.
assert.equal(
  compactNotice('H.265 解码失败（decoder error），正在重试…'),
  'H.265 解码失败，正在重试…',
)
assert.equal(
  compactNotice('不支持 H.265，已自动退回 H.264（当前浏览器不支持 HEVC 解码）'),
  '不支持 H.265，已自动退回 H.264',
)
assert.equal(
  compactNotice('设备已唤醒，但仍停留在安全锁屏（需要在手机上解锁） · 12 ms'),
  '设备已唤醒，但仍停留在安全锁屏',
)
assert.equal(compactNotice(''), '')
assert.equal(compactNotice('   '), '')

// Static wiring: top-right message stack, recording island, details row, and
// no remaining in-panel caption notices.
assert.ok(source.includes('dsh-android-messages'))
assert.ok(source.includes('dsh-android-message is-${item.tone}'))
assert.ok(source.includes('dsh-android-island'))
assert.match(source, /\.dsh-android-messages\s*\{[^}]*position:\s*absolute/s)
assert.doesNotMatch(source, /\.dsh-android-messages\s*\{[^}]*position:\s*fixed/s)
assert.match(source, /\.dsh-android-island\s*\{[^}]*position:\s*absolute/s)
assert.doesNotMatch(source, /\.dsh-android-island\s*\{[^}]*position:\s*fixed/s)
const viewportStart = source.indexOf("className: 'dsh-android-viewport'")
assert.ok(viewportStart > 0, 'viewport container exists')
const viewportEnd = source.indexOf('const inputModeMenu = inputModeMenuOpen', viewportStart)
assert.ok(viewportEnd > viewportStart, 'viewport container block end exists')
const viewportBlock = source.slice(viewportStart, viewportEnd)
assert.ok(viewportBlock.includes('messageLayer,'), 'message stack is rendered inside the viewport container')
assert.ok(viewportBlock.includes('recordingIsland,'), 'recording island is rendered inside the viewport container')
assert.ok(viewportBlock.includes('dsh-android-panel-inputbar'), 'input bar overlays inside the viewport container')
assert.ok(source.includes("name: item.tone === 'error' ? 'error' : item.tone === 'warning' ? 'warning' : 'info'"))
assert.ok(source.includes("['提示信息', state.notice !== '' ? state.notice : '—']"))
assert.ok(source.includes('notice: noticeDetail'))
assert.ok(!source.includes('notices.failures'))
assert.ok(!source.includes('dsh-android-rec-dot'))
assert.ok(source.includes("message: '已自动退回 H.264', tone: 'warning'"))
assert.ok(source.includes("message: 'H.265 解码失败，已退回 H.264'"))
// Successful remote-control actions stay out of the toast stack and only
// update the details row.
assert.ok(source.includes("setStatus(`已点击${where}${timing}`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus(state.moved ? '已拖动' : '已长按', 'info', { toast: false })"))
assert.ok(source.includes("setStatus(`已滑动${span}${duration}${timing}`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus(`已拖放${timing}`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus('已拖动', 'info', { toast: false })"))
assert.ok(source.includes("setStatus('已点击', 'info', { toast: false })"))
assert.ok(source.includes("setStatus('已右键', 'info', { toast: false })"))
assert.ok(source.includes("setStatus('已中键', 'info', { toast: false })"))
assert.ok(source.includes("setStatus(`已输入文本${timing}`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus(`${label}${timing}`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus(`${submit ? '已提交输入' : '已同步输入'}${method}${timing}`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus(`已载入输入框内容（${[...text].length} 字）`, 'info', { toast: false })"))
assert.ok(source.includes("setStatus('输入框已就绪', 'info', { toast: false })"))
// Failures still toast.
assert.ok(source.includes("setStatus(`点击失败：${error.message}`, 'error')"))

console.log('validated panel messages, recording island and details hint wiring')
