import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeGopWithFfmpeg } from '../plugin/lib/buffer.js'
import { AndroidController } from '../plugin/lib/device.js'
import { normalizeExecutablePath, readExecutableSetting, resolveExecutablePath } from '../plugin/lib/executables.js'

// Pure path helpers and volatile config references.
assert.equal(normalizeExecutablePath('  /opt/adb  '), '/opt/adb')
assert.equal(normalizeExecutablePath('   '), '')
assert.equal(normalizeExecutablePath(undefined), '')
assert.equal(readExecutableSetting({ get: () => ' /opt/ffmpeg ' }), '/opt/ffmpeg')
assert.equal(readExecutableSetting('/opt/adb'), '/opt/adb')
assert.equal(readExecutableSetting({ get: () => { throw new Error('disposed') } }), '')

const oldAdb = process.env.DSH_ANDROID_ADB
const oldFfmpeg = process.env.DSH_FFMPEG
const restoreEnv = (name, value) => {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

try {
  process.env.DSH_ANDROID_ADB = ' /env/adb '
  process.env.DSH_FFMPEG = '/env/ffmpeg'
  assert.equal(resolveExecutablePath(' /setting/adb ', 'DSH_ANDROID_ADB', 'adb'), '/setting/adb')
  assert.equal(resolveExecutablePath('', 'DSH_ANDROID_ADB', 'adb'), '/env/adb')
  assert.equal(resolveExecutablePath({ get: () => '' }, 'DSH_ANDROID_ADB', '/fallback/adb'), '/env/adb')
  delete process.env.DSH_ANDROID_ADB
  assert.equal(resolveExecutablePath('', 'DSH_ANDROID_ADB', ' /fallback/adb '), '/fallback/adb')
  assert.equal(resolveExecutablePath('', 'DSH_FFMPEG', 'ffmpeg'), '/env/ffmpeg')

  // Controller precedence: settings > environment > config.json > default.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-executables-test-'))
  try {
    delete process.env.DSH_ANDROID_ADB
    delete process.env.DSH_FFMPEG
    const controller = new AndroidController({
      stateDir: dir,
      adbPathSetting: ' /settings/adb ',
      ffmpegPathSetting: '',
    })
    assert.equal(controller.config.adbPath, '/settings/adb')
    assert.equal(controller.config.ffmpegPath, 'ffmpeg')
    assert.equal(controller.adb.adbPath, '/settings/adb')

    process.env.DSH_ANDROID_ADB = '/env/adb'
    process.env.DSH_FFMPEG = '/env/ffmpeg'
    controller.setExecutableSettings({ adbPath: '', ffmpegPath: '  ' })
    assert.equal(controller.config.adbPath, '/env/adb')
    assert.equal(controller.config.ffmpegPath, '/env/ffmpeg')
    assert.equal(controller.adb.adbPath, '/env/adb')

    controller.setExecutableSettings({ adbPath: '/settings/adb2', ffmpegPath: '/settings/ffmpeg' })
    assert.equal(controller.config.adbPath, '/settings/adb2')
    assert.equal(controller.config.ffmpegPath, '/settings/ffmpeg')
    assert.equal(controller.adb.adbPath, '/settings/adb2')

    delete process.env.DSH_ANDROID_ADB
    delete process.env.DSH_FFMPEG
    controller.setExecutableSettings({ adbPath: '', ffmpegPath: '' })
    assert.equal(controller.config.adbPath, 'adb')
    assert.equal(controller.config.ffmpegPath, 'ffmpeg')
    assert.equal(controller.adb.adbPath, 'adb')
    await controller.ready

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ adbPath: '/file/adb', ffmpegPath: '/file/ffmpeg' }))
    const fromFile = new AndroidController({ stateDir: dir })
    await fromFile.ready
    assert.equal(fromFile.config.adbPath, '/file/adb')
    assert.equal(fromFile.config.ffmpegPath, '/file/ffmpeg')
    assert.equal(fromFile.adb.adbPath, '/file/adb')

    process.env.DSH_ANDROID_ADB = '/env/adb'
    fromFile.setExecutableSettings({ adbPath: '', ffmpegPath: '' })
    assert.equal(fromFile.config.adbPath, '/env/adb')
    assert.equal(fromFile.config.ffmpegPath, '/file/ffmpeg')
    fromFile.setExecutableSettings({ adbPath: '/settings/adb' })
    assert.equal(fromFile.config.adbPath, '/settings/adb')
    assert.equal(fromFile.adb.adbPath, '/settings/adb')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // decodeGopWithFfmpeg accepts an explicit path and falls back to DSH_FFMPEG when blank.
  const toolsDir = mkdtempSync(join(tmpdir(), 'dsh-ffmpeg-test-'))
  try {
    const fakeFfmpeg = join(toolsDir, 'ffmpeg')
    writeFileSync(fakeFfmpeg, `#!/bin/sh
cat >/dev/null
printf '\\377\\330\\377\\300\\000\\021\\010\\000\\020\\000\\040\\001\\001\\021\\000\\002\\021\\001\\003\\021\\001'
`)
    chmodSync(fakeFfmpeg, 0o755)
    process.env.DSH_FFMPEG = fakeFfmpeg
    const input = { config: Buffer.from([1]), frames: [Buffer.from([2])], width: 32, height: 16 }
    const fromSetting = await decodeGopWithFfmpeg({ ...input, ffmpegPath: fakeFfmpeg })
    assert.equal(fromSetting.mediaType, 'image/jpeg')
    assert.equal(fromSetting.width, 32)
    assert.equal(fromSetting.height, 16)
    const fromEnv = await decodeGopWithFfmpeg({ ...input, ffmpegPath: '' })
    assert.equal(fromEnv.width, 32)
    assert.equal(fromEnv.height, 16)
    await assert.rejects(
      decodeGopWithFfmpeg({ ...input, ffmpegPath: join(toolsDir, 'missing-ffmpeg') }),
      /ffmpeg unavailable|ffmpeg spawn failed/,
    )
  } finally {
    rmSync(toolsDir, { recursive: true, force: true })
  }
} finally {
  restoreEnv('DSH_ANDROID_ADB', oldAdb)
  restoreEnv('DSH_FFMPEG', oldFfmpeg)
}

console.log('executable path settings tests passed')
