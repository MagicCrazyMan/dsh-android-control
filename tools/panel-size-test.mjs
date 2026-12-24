import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// plugin/client.js is a browser single file. Load the real factory in a VM and
// expose only the pure panel geometry and persistence helpers for testing.
const source = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const marker = "    return {\n      inject: ['slots'],"
assert.ok(source.includes(marker), 'factory return marker not found')
const instrumented = source.replace(marker, [
  '    globalThis.__dshAndroidPanelSize = {',
  '      fitMirrorSize, clampMirrorWidth, mirrorAreaForWidth, mirrorWidthFromDrag,',
  '      readStoredPanelArea, storePanelArea, readLegacyZoom, clearLegacyZoom,',
  '    }',
  marker.slice('    '.length),
].join('\n'))

const values = new Map()
let storageBroken = false
const fakeWindow = {
  __ModuleLoader__: { load(def) { fakeWindow.loaded = def } },
  localStorage: {
    getItem(key) {
      if (storageBroken) throw new Error('storage disabled')
      return values.has(key) ? values.get(key) : null
    },
    setItem(key, value) {
      if (storageBroken) throw new Error('storage disabled')
      values.set(key, String(value))
    },
    removeItem(key) {
      if (storageBroken) throw new Error('storage disabled')
      values.delete(key)
    },
  },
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
assert.ok(fakeWindow.loaded, 'client must register with the module loader')
const fakeReact = new Proxy(
  { createElement: () => null },
  { get: (target, key) => target[key] ?? (() => {}) },
)
fakeWindow.loaded.factory((name) => {
  assert.equal(name, 'react')
  return fakeReact
})

const {
  fitMirrorSize,
  clampMirrorWidth,
  mirrorAreaForWidth,
  mirrorWidthFromDrag,
  readStoredPanelArea,
  storePanelArea,
  readLegacyZoom,
  clearLegacyZoom,
} = sandbox.__dshAndroidPanelSize

const close = (actual, expected, tolerance = 1e-6) => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`)
}

// Changing aspect ratio while preserving area changes the box shape, not its
// visual size. A pure resolution change (same aspect) changes nothing.
const area = mirrorAreaForWidth(266, 0.45)
for (const aspect of [0.45, 1080 / 1920, 4 / 3, 16 / 9]) {
  const fitted = fitMirrorSize(area, aspect, 10000, 10000)
  close(fitted.width * fitted.height, area)
  close(fitted.width / fitted.height, aspect)
  assert.equal(fitted.limited, false)
  assert.equal(fitted.minApplied, false)
}
for (const [width, height] of [[1080, 2400], [1440, 3200], [720, 1600]]) {
  const fitted = fitMirrorSize(area, width / height, 10000, 10000)
  close(fitted.width, Math.sqrt(area * (width / height)))
}

// Viewport fitting never exceeds either bound; minimum width is usable when
// it fits and yields to a smaller viewport.
const squeezed = fitMirrorSize(100000, 0.5, 200, 300)
assert.equal(squeezed.limited, true)
close(squeezed.width, 150)
close(squeezed.height, 300)
assert.ok(squeezed.width <= 200 && squeezed.height <= 300)
close(squeezed.width / squeezed.height, 0.5)

const raised = fitMirrorSize(100, 0.5, 1000, 1000, 122)
assert.equal(raised.minApplied, true)
close(raised.width, 122)
close(raised.height, 244)

const tinyViewport = fitMirrorSize(100, 0.5, 60, 1000, 122)
close(tinyViewport.width, 60)
close(tinyViewport.height, 120)

assert.equal(clampMirrorWidth(500, 0.5, 300, 1000, 122), 300)
assert.equal(clampMirrorWidth(10, 0.5, 300, 1000, 122), 122)
assert.equal(clampMirrorWidth(500, 0.5, 1000, 300, 122), 150)
assert.equal(clampMirrorWidth(500, 0.5, 1000, 100, 122), 50)

// Drag projection responds to both axes instead of ignoring one of them.
const dragAspect = 0.5
const startWidth = 200
const startHeight = 400
close(
  mirrorWidthFromDrag(startWidth, startHeight, 20, 0, dragAspect),
  (dragAspect * dragAspect * 220 + dragAspect * 400) / (dragAspect * dragAspect + 1),
)
close(
  mirrorWidthFromDrag(startWidth, startHeight, 0, 20, dragAspect),
  (dragAspect * dragAspect * 200 + dragAspect * 420) / (dragAspect * dragAspect + 1),
)
assert.ok(mirrorWidthFromDrag(startWidth, startHeight, 20, 0, dragAspect) > startWidth)
assert.ok(mirrorWidthFromDrag(startWidth, startHeight, 0, 20, dragAspect) > startWidth)
assert.ok(mirrorWidthFromDrag(startWidth, startHeight, -20, -20, dragAspect) < startWidth)
close(
  mirrorWidthFromDrag(startWidth, startHeight, 20, 40, dragAspect),
  startWidth + 20,
)

// New persisted shape: a versioned area in CSS px, independent of resolution.
assert.equal(storePanelArea(12345.6), true)
assert.equal(values.get('dsh-android-control-panel-size'), JSON.stringify({ version: 1, area: 12346 }))
assert.equal(readStoredPanelArea(), 12346)

values.set('dsh-android-control-panel-size', JSON.stringify({ version: 2, area: 12346 }))
assert.equal(readStoredPanelArea(), null)
values.set('dsh-android-control-panel-size', '{bad json')
assert.equal(readStoredPanelArea(), null)
values.set('dsh-android-control-panel-size', JSON.stringify({ version: 1, area: 100_000_001 }))
assert.equal(readStoredPanelArea(), null)

// Legacy zoom is clamped to its old 50%-200% range and can be removed after
// the caller has written the new area successfully.
values.clear()
values.set('dsh-android-control-zoom', '1.5')
assert.equal(readLegacyZoom(), 1.5)
values.set('dsh-android-control-zoom', '99')
assert.equal(readLegacyZoom(), 2)
values.set('dsh-android-control-zoom', '0.1')
assert.equal(readLegacyZoom(), 0.5)
clearLegacyZoom()
assert.equal(values.has('dsh-android-control-zoom'), false)
assert.equal(readLegacyZoom(), null)

// Private mode must fail closed without throwing.
storageBroken = true
assert.equal(storePanelArea(1000), false)
assert.equal(readStoredPanelArea(), null)
assert.equal(readLegacyZoom(), null)

// The old details controls must be gone; the new handle remains the only
// resize entry point.
assert.ok(!source.includes('画面缩放'))
assert.ok(!source.includes('zoomBy'))
assert.ok(!source.includes('resetZoom'))
assert.ok(!source.includes('dsh-android-resize-row'))
assert.ok(source.includes("'aria-label': '调整面板大小'"))
assert.ok(source.includes("d: 'M21 8 8 21'"))
assert.ok(source.includes("d: 'm21 15-6 6'"))

console.log('validated panel area sizing, drag projection, persistence and legacy zoom migration')
