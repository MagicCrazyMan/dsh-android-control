import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

// The browser half cannot read package.json at runtime; its embedded version
// must be bumped together with the package manifest on release.
const packageJson = JSON.parse(readFileSync(new URL('../plugin/package.json', import.meta.url), 'utf8'))
const clientSource = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8')
const clientVersion = clientSource.match(/const CLIENT_VERSION = '([^']+)'/)?.[1]
assert.ok(clientVersion, 'plugin/client.js must declare CLIENT_VERSION')
assert.equal(
  clientVersion,
  packageJson.version,
  `CLIENT_VERSION (${clientVersion}) must match plugin/package.json version (${packageJson.version})`,
)
console.log('validated client version:', clientVersion)
