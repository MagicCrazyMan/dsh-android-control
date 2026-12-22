import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEncoderList, ScrcpyStream } from '../plugin/lib/scrcpy.js'

const HW_OUTPUT = `[server] INFO: Device: [OnePlus] OnePlus KB2000 (Android 14)
[server] INFO: List of video encoders:
    --video-codec=h264 --video-encoder=OMX.qcom.video.encoder.avc     (hw) [vendor]
    --video-codec=h264 --video-encoder=c2.android.avc.encoder         (sw)
    --video-codec=h265 --video-encoder=OMX.qcom.video.encoder.hevc    (hw) [vendor]
    --video-codec=h265 --video-encoder=OMX.qcom.video.encoder.hevc.cq (hw) [vendor]
    --video-codec=h265 --video-encoder=c2.android.hevc.encoder        (sw)
    --video-codec=vp9 --video-encoder=c2.android.vp9.encoder          (sw)
[server] INFO: List of audio encoders:
    --audio-codec=opus --audio-encoder=c2.android.opus.encoder        (sw)
`

const hw = parseEncoderList(HW_OUTPUT)
assert.equal(hw.ok, true)
assert.deepEqual(hw.h264, { hardware: true, software: true })
assert.deepEqual(hw.h265, { hardware: true, software: true })

const sw = parseEncoderList([
  'List of video encoders:',
  '    --video-codec=h265 --video-encoder=c2.android.hevc.encoder (sw)',
].join('\n'))
assert.equal(sw.ok, true)
assert.deepEqual(sw.h265, { hardware: false, software: true })

assert.equal(parseEncoderList('adb: device offline').ok, false)

const dir = mkdtempSync(join(tmpdir(), 'dsh-encoder-test-'))
const logPath = join(dir, 'calls.log')
const fakeAdb = join(dir, 'adb')
writeFileSync(logPath, '')
writeFileSync(fakeAdb, `#!/bin/sh
printf '%s\\n' "$*" >> "${logPath}"
case "$*" in
  *"stat -c %s"*) echo "${readFileSync(new URL('../plugin/assets/scrcpy-server-v5.0.1.jar', import.meta.url)).length}" ;;
  *"list_encoders=true"*) cat <<'EOF'
${HW_OUTPUT}
EOF
    ;;
esac
`)
chmodSync(fakeAdb, 0o755)

const controller = {
  config: { adbPath: fakeAdb },
  async resolve() { return { serial: 'test-serial' } },
}
const stream = new ScrcpyStream(controller, {
  jarPath: fileURLToPath(new URL('../plugin/assets/scrcpy-server-v5.0.1.jar', import.meta.url)),
})
try {
  const probed = await stream.probeEncoders()
  assert.equal(probed.ok, true)
  assert.equal(probed.h265.hardware, true)
  const calls = readFileSync(logPath, 'utf8')
  assert.match(calls, /ln -sf .*dsh-android-control-scrcpy-cache\.jar .*dsh-android-control-scrcpy-probe\.jar/)
  assert.match(calls, /CLASSPATH=.*dsh-android-control-scrcpy-probe\.jar .*list_encoders=true/)
  assert.match(calls, /rm -f .*dsh-android-control-scrcpy-probe\.jar/)

  // Per-serial cache: the second call must not touch adb again.
  const before = readFileSync(logPath, 'utf8')
  const cached = await stream.probeEncoders()
  assert.equal(cached, probed)
  assert.equal(readFileSync(logPath, 'utf8'), before)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('encoder tests passed')
