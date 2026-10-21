import assert from 'node:assert/strict'
import { AndroidController } from '../plugin/lib/device.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

const controller = new AndroidController({ stateDir: new URL('./state-validate/', import.meta.url).pathname })
const fakeCtx = { get: () => undefined }
const tools = createAndroidTools(fakeCtx, controller, { visionHint: 'test' })
for (const tool of tools) {
  assert.equal(typeof tool.name, 'string')
  assert.equal(typeof tool.description, 'string')
  assert.equal(tool.parameters.type, 'object')
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.execute, 'function')
  assert.doesNotThrow(() => JSON.stringify(tool.parameters))
}
console.log('validated', tools.length, 'tools:', tools.map(t => t.name).join(', '))
