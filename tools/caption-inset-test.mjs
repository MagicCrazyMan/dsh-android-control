import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// plugin/client.js is a browser single file that registers its factory through
// the module loader, so the geometry helpers are not module exports. Load the
// real source in a VM, expose only those closures on the test global, and feed
// them fake DSH root markers / viewport sizes. This exercises the shipped code
// paths without a browser or a live DSH install.
const source = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const marker = "    return {\n      inject: ['slots'],"
assert.ok(source.includes(marker), 'factory return marker not found')
const instrumented = source.replace(marker, [
  '    globalThis.__dshAndroidGeometry = {',
  '      windowsCaptionInset, clampPosition, panelRectForAnchor, floatingPosition, detailsDefaultPosition,',
  '    }',
  marker.slice('    '.length),
].join('\n'))

const styleProps = new Map()
const root = {
  attrs: new Set(),
  style: {
    setProperty(name, value) { styleProps.set(name, value) },
    getPropertyValue(name) { return styleProps.get(name) ?? '' },
  },
  hasAttribute(name) { return this.attrs.has(name) },
  setAttributeFlag(name, on) { if (on) this.attrs.add(name); else this.attrs.delete(name) },
}
const fakeWindow = {
  innerWidth: 1282,
  innerHeight: 821,
  __ModuleLoader__: { load(def) { fakeWindow.loaded = def } },
}
const sandbox = {
  window: fakeWindow,
  document: { documentElement: root },
  navigator: {},
  globalThis: null,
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
const g = sandbox.__dshAndroidGeometry
const plain = value => JSON.parse(JSON.stringify(value))

// Browser/macOS geometry: unchanged, 8px viewport margin.
assert.equal(g.windowsCaptionInset(), 0)
assert.deepEqual(plain(g.clampPosition(100, 0, 52, 52)), { x: 100, y: 8 })
assert.deepEqual(plain(g.clampPosition(-50, 9999, 52, 52)), { x: 8, y: 761 })

// Windows DSH: top boundary is the 40px caption plus the usual 8px margin.
root.setAttributeFlag('data-windows-titlebar', true)
root.style.setProperty('--dsh-windows-titlebar-height', '40px')
assert.equal(g.windowsCaptionInset(), 40)
assert.deepEqual(plain(g.clampPosition(100, 0, 52, 52)), { x: 100, y: 48 })
assert.deepEqual(plain(g.floatingPosition({ x: 100, y: 12 }, 52, 52)), { left: 100, top: 48, right: 'auto', bottom: 'auto' })
assert.deepEqual(
  plain(g.panelRectForAnchor({ x: 100, y: 48 }, 288, 400)),
  { left: 100, top: 110 },
  'panel under a button that was pulled below the caption stays adjacent',
)
assert.equal(g.panelRectForAnchor({ x: 100, y: 700 }, 288, 800).top, 48,
  'a tall panel opening above may not reach into the caption')
assert.deepEqual(
  plain(g.detailsDefaultPosition(60, 100, { left: 100, top: 0, right: 388, bottom: 300 })),
  { x: 30, y: 48 },
  'a details window beside a panel at the top stays below the caption',
)
// A missing/unset height falls back to the shipped Windows caption height.
styleProps.delete('--dsh-windows-titlebar-height')
assert.equal(g.windowsCaptionInset(), 40)
root.style.setProperty('--dsh-windows-titlebar-height', '40px')

// Native fullscreen hides the caption row; geometry goes back to the edge.
root.setAttributeFlag('data-fullscreen', true)
assert.equal(g.windowsCaptionInset(), 0)
assert.deepEqual(plain(g.clampPosition(100, 0, 52, 52)), { x: 100, y: 8 })
root.setAttributeFlag('data-fullscreen', false)
assert.equal(g.windowsCaptionInset(), 40)

// Plain web on Windows (no DSH marker) is untouched.
root.setAttributeFlag('data-windows-titlebar', false)
assert.equal(g.windowsCaptionInset(), 0)
assert.deepEqual(plain(g.clampPosition(100, 0, 52, 52)), { x: 100, y: 8 })

console.log('validated Windows caption geometry confinement')
