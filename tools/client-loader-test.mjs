import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { readPanelCss } from './client-source.mjs'

// Load the real shipped artifact in a VM and verify the DSH module-loader
// contract: script evaluation only registers a lazy factory; styles and slots
// appear only after apply(), and React comes from the module table.
const source = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const styles = []
const registered = []
const required = []
const fakeWindow = {
  __ModuleLoader__: {
    load(definition) {
      fakeWindow.definition = definition
    },
  },
}
const document = {
  getElementById(id) {
    return styles.find(style => style.id === id) ?? null
  },
  createElement(tag) {
    return { tag, id: '', textContent: '' }
  },
  head: {
    appendChild(element) {
      styles.push(element)
      return element
    },
  },
  documentElement: {
    style: { setProperty() {}, getPropertyValue() { return '' } },
    hasAttribute() { return false },
  },
}
const sandbox = {
  window: fakeWindow,
  document,
  navigator: {},
  console,
  URL,
  TextEncoder,
  TextDecoder,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'plugin/client.js' })

assert.equal(fakeWindow.definition?.id, 'dsh-android-control')
assert.equal(typeof fakeWindow.definition.factory, 'function')
assert.equal(required.length, 0, 'loading the script must not execute the factory')
assert.equal(styles.length, 0, 'loading the script must not touch the document')
assert.equal(registered.length, 0, 'loading the script must not register slots')

const fakeReact = { createElement: () => null }
const plugin = fakeWindow.definition.factory(name => {
  required.push(name)
  assert.equal(name, 'react', 'client bundle may only require React from the module table')
  return fakeReact
})

assert.deepEqual(required, ['react'])
assert.equal(typeof plugin.apply, 'function')
assert.deepEqual(Array.from(plugin.inject), ['slots'])
assert.equal(styles.length, 0, 'factory evaluation must stay free of document side effects')
assert.equal(registered.length, 0, 'factory evaluation must stay free of slot side effects')

const ctx = {
  slots: {
    inject(name, callback) {
      assert.ok(['shell.overlay', 'settings.section', 'plugins.row.config'].includes(name), `unexpected slot ${name}`)
      return callback()
    },
    register(options, component) {
      registered.push({ options, component })
    },
  },
}
plugin.apply(ctx)

assert.deepEqual(registered
  .filter(item => item.options.name !== 'plugins.row.config')
  .map(item => [item.options.id, item.options.order]), [
  ['android-mirror', 90],
  ['android-keyboard', 91],
  ['android-details', 92],
  ['android-files', 93],
  ['android-clipboard', 94],
  ['android-devices', 60],
])
assert.deepEqual(
  registered.filter(item => item.options.name === 'plugins.row.config').map(item => item.options.key),
  ['dsh-android-control#android-control'],
)
assert.ok(registered.every(item => typeof item.component === 'function'))
assert.equal(styles.length, 1, 'apply must inject exactly one shared stylesheet')
assert.equal(styles[0].id, 'dsh-android-panel-styles')
assert.equal(styles[0].textContent, readPanelCss())

console.log('validated client loader factory, React external, style injection and slot registrations')
