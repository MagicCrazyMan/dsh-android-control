import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'
import { createAndroidTools } from '../plugin/lib/tools.js'
import { FileTransferManager } from '../plugin/lib/files.js'

const controller = new AndroidController({ stateDir: fileURLToPath(new URL('./state-validate/', import.meta.url)) })
const fakeCtx = { get: () => undefined }
const transfers = new FileTransferManager({ controller })
const tools = createAndroidTools(fakeCtx, controller, { visionHint: 'test', transfers })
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
assert.ok(existsSync(new URL('../plugin/assets/dsh-location-probe.jar', import.meta.url)), 'bundled location probe jar must exist')
assert.ok(existsSync(new URL('../plugin/lib/location-skill.md', import.meta.url)), 'android-location skill body must exist')
assert.ok(existsSync(new URL('../plugin/lib/location.js', import.meta.url)), 'location service module must exist')

const packageJson = JSON.parse(readFileSync(new URL('../plugin/package.json', import.meta.url), 'utf8'))
const clientSource = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8')

// The repository root manifest is the entry GitHub URL installs look up first;
// it must stay a facade over plugin/ and keep the same identity and DSH fields.
const rootPackageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(rootPackageJson.name, packageJson.name, 'root package.json name must match plugin/package.json')
assert.equal(rootPackageJson.version, packageJson.version, 'root package.json version must match plugin/package.json')
assert.notEqual(rootPackageJson.private, true, 'root package.json must be publishable to npm')
assert.ok(typeof packageJson.engines?.dsh === 'string' && packageJson.engines.dsh !== '',
  'plugin/package.json must declare engines.dsh')
assert.equal(rootPackageJson.engines?.dsh, packageJson.engines.dsh,
  'root package.json engines.dsh must match plugin/package.json')
assert.deepEqual(rootPackageJson.dsh, {
  bundle: { patch: './plugin/cordis.patch.yml' },
  client: packageJson.dsh.client,
}, 'root package.json must declare the plugin/ bundle patch and the plugin client manifest')
for (const [key, target] of Object.entries(rootPackageJson.exports ?? {})) {
  if (key.includes('*')) continue
  assert.ok(existsSync(new URL(`../${target}`, import.meta.url)), `root package.json export ${key} must exist: ${target}`)
}
assert.equal(rootPackageJson.exports['.'], './plugin/index.js')
assert.equal(rootPackageJson.exports['./client'], './plugin/client.js')
assert.equal(rootPackageJson.exports['./locale/*.json'], './plugin/locale/*.json')
assert.equal(rootPackageJson.exports['./icon'], './plugin/icon.webp')
console.log('validated root package.json facade matches plugin/package.json')

const clientVersion = clientSource.match(/var CLIENT_VERSION = "([^"]+)"/)?.[1]
assert.ok(clientVersion, 'plugin/client.js must declare CLIENT_VERSION')
assert.equal(
  clientVersion,
  packageJson.version,
  `CLIENT_VERSION (${clientVersion}) must match plugin/package.json version (${packageJson.version})`,
)
console.log('validated client version:', clientVersion)

// The panel cannot fetch its own artwork, so client.js embeds the packaged
// icon.webp as a data URL. Keep the two byte-identical.
const clientIconData = clientSource.match(/var ICON_DATA_URL = "data:image\/webp;base64,([A-Za-z0-9+/=]+)"/)?.[1]
assert.ok(clientIconData, 'plugin/client.js must declare ICON_DATA_URL')
const embeddedIcon = Buffer.from(clientIconData, 'base64')
const packagedIcon = readFileSync(new URL('../plugin/icon.webp', import.meta.url))
assert.ok(embeddedIcon.equals(packagedIcon), 'ICON_DATA_URL must match plugin/icon.webp')
console.log('validated client icon matches plugin/icon.webp')

// The optional Android helper ships the same brand artwork as its launcher
// and header icon; keep one source of truth (plugin/icon.webp).
const helperIcon = readFileSync(new URL('../helper/res/drawable-nodpi/ic_logo.webp', import.meta.url))
assert.ok(helperIcon.equals(packagedIcon), 'helper/res/drawable-nodpi/ic_logo.webp must match plugin/icon.webp')
console.log('validated helper icon matches plugin/icon.webp')

// Windows Desktop marks the top caption row as a window-drag region. Keep the
// floating geometry aware of the host-provided caption height so plugin
// surfaces are confined below it instead of becoming unclickable drag area.
const geometrySource = readFileSync(new URL('../src/client/platform/geometry.js', import.meta.url), 'utf8')
assert.match(
  geometrySource,
  /function windowsCaptionInset\(\)[^{]*\{[\s\S]*?data-windows-titlebar[\s\S]*?--dsh-windows-titlebar-height/,
  'floating geometry must read the Windows caption inset from DSH',
)
console.log('validated floating geometry respects the Windows caption inset')
