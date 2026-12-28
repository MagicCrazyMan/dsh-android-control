import assert from 'node:assert/strict'
import { KEYBOARD_LAYOUTS, computeTextDelta } from '../src/client/keyboard/layouts.js'
import {
  detectInputCapabilities,
  inputCapabilitySummary,
  pointerKindOf,
  sideButtonAction,
} from '../src/client/platform/inputCapabilities.js'
import {
  annexbToAvcc,
  formatRecordingDuration,
  formatRecordingSize,
  recordingFilename,
  takeJpeg,
} from '../src/client/platform/media.js'
import { deviceGroupLabel, transportDisplayLabel } from '../src/client/platform/format.js'
import { readClientFile } from './client-source.mjs'

// Browser-safe modules can be exercised directly in Node without mounting
// the React overlay; only capability detection needs a fake window/navigator.
const annexb = Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0x11])
assert.deepEqual(
  [...annexbToAvcc(annexb)],
  [0, 0, 0, 2, 0x67, 0x42, 0, 0, 0, 2, 0x68, 0x11],
  'Annex-B NAL units become 4-byte-length-prefixed AVCC units',
)

const jpeg = takeJpeg(Uint8Array.from([1, 2, 0xff, 0xd8, 3, 4, 0xff, 0xd9, 5]))
assert.deepEqual([...jpeg.bytes], [0xff, 0xd8, 3, 4, 0xff, 0xd9])
assert.deepEqual([...jpeg.rest], [5])
assert.deepEqual(
  [...takeJpeg(Uint8Array.from([1, 2, 3])).rest],
  [3],
  'an incomplete marker keeps a possible start byte for the next chunk',
)
assert.equal(takeJpeg(Uint8Array.from([1])), null)

assert.equal(formatRecordingDuration(65_000), '01:05')
assert.equal(formatRecordingDuration(3_661_000), '1:01:01')
assert.equal(formatRecordingSize(2048), '2 KB')
assert.equal(formatRecordingSize(1.5 * 1024 * 1024), '1.5 MB')
assert.equal(
  recordingFilename('webm', new Date(2026, 0, 2, 3, 4, 5, 6)),
  'android-recording-20260102-030405-006.webm',
)

assert.equal(
  transportDisplayLabel({ serial: 'app:abc', transport: 'app', name: '我的手机' }),
  '我的手机',
  'APP transports display the pairing name instead of the app: serial',
)
assert.equal(
  transportDisplayLabel({ serial: 'app:abc', transport: 'app', name: '  ' }),
  'app:abc',
  'APP transports fall back to the serial when no display name is set',
)
assert.equal(
  transportDisplayLabel({ serial: '192.168.5.9:5555', transport: 'wifi', name: 'ignored' }),
  '192.168.5.9:5555',
  'adb transports keep their serial even if a name field is present',
)
assert.equal(
  deviceGroupLabel({ id: 'app:abc', kind: 'app', name: '我的手机' }),
  '我的手机',
  'APP groups display the pairing name instead of the app: group id',
)
assert.equal(
  deviceGroupLabel({ id: 'app:abc', kind: 'app', transports: [{ name: '备用名' }] }),
  '备用名',
  'APP groups fall back to the transport display name',
)
assert.equal(
  deviceGroupLabel({ id: '4c1c522a', model: 'KB2000' }),
  '4c1c522a',
  'adb groups keep their physical device id',
)

assert.equal(KEYBOARD_LAYOUTS['104'].label, '104键')
assert.equal(KEYBOARD_LAYOUTS['84'].label, '84键')
assert.ok(KEYBOARD_LAYOUTS['104'].rows.every(row => row.length > 0))
const keyCount = layout => layout.rows.reduce((count, row) => count + row.length, 0)
assert.ok(keyCount(KEYBOARD_LAYOUTS['104']) > keyCount(KEYBOARD_LAYOUTS['84']))
assert.deepEqual(computeTextDelta('ab😀', 'ab😀c'), { backspaces: 0, text: 'c' })
assert.deepEqual(computeTextDelta('ab😀', 'ab'), { backspaces: 1, text: '' })

const queries = new Set()
globalThis.window = {
  matchMedia(query) {
    queries.add(query)
    return { matches: query.includes('fine') || query.includes('hover') }
  },
}
const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 0 }, configurable: true })
const caps = detectInputCapabilities()
assert.deepEqual(caps, { touch: false, mouse: true, maxTouchPoints: 0, primary: 'mouse', hover: true })
assert.equal(inputCapabilitySummary(caps), '鼠标设备')
assert.ok(queries.has('(any-pointer: fine)'))
assert.equal(pointerKindOf('pen'), 'touch')
assert.equal(pointerKindOf('mouse'), 'mouse')
assert.equal(pointerKindOf(''), null)
assert.deepEqual(sideButtonAction(3), { keycode: 4, label: '返回' })
assert.equal(sideButtonAction(2), null)
if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator)
else delete globalThis.navigator
delete globalThis.window

// Regression: inputs that appear only as object-literal shorthand in the view
// must still be declared in its destructured parameter list and passed by the
// component (this is how `imeState` was lost during the initial split).
const viewSource = readClientFile('mirror/MirrorView.js')
const indexSource = readClientFile('index.js')
const viewSignature = viewSource.slice(
  viewSource.indexOf('export function renderMirrorView({'),
  viewSource.indexOf('}) {', viewSource.indexOf('export function renderMirrorView({')),
)
const viewParams = new Set(viewSignature.match(/^\s*([A-Za-z_$][\w$]*),?$/gm).map(line => line.trim().replace(',', '')))
assert.ok(viewParams.has('imeState'), 'renderMirrorView must receive imeState')
const callStart = indexSource.indexOf('  return renderMirrorView({')
assert.ok(callStart >= 0, 'AndroidMirror must call renderMirrorView')
const callBlock = indexSource.slice(callStart, indexSource.indexOf('\n  })', callStart))
assert.match(callBlock, /\n    imeState,/, 'AndroidMirror must pass imeState to renderMirrorView')

// Video stream failure stays in the video view and reports the failure instead
// of silently falling back to the MJPEG image stream.
const videoSessionSource = readClientFile('mirror/videoSession.js')
assert.ok(!videoSessionSource.includes('setView'), 'video session must not switch the view on failure')
assert.ok(!videoSessionSource.includes('已切回图片流'), 'video session failure must not mention image fallback')
assert.match(videoSessionSource, /setFailed\(true\)/, 'video session marks the stream as failed')
assert.match(videoSessionSource, /setStatus\(`视频流失败：\$\{message\}`, 'error'\)/, 'video session reports an error')
assert.ok(!indexSource.includes('videoStreamAvailable !== true'), 'APP capability does not auto-switch to image stream')
const mirrorViewSource = readClientFile('mirror/MirrorView.js')
assert.ok(mirrorViewSource.includes('dsh-android-stream-failed'), 'video failure overlay is rendered')

console.log('validated extracted client media, keyboard and input-capability modules')
