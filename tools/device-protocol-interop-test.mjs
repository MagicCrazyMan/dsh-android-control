/**
 * Cross-language protocol check: Node (Host) and Java (Android) must agree on
 * canonical signing strings, base64url encoding, SPKI key parsing and ECDSA
 * DER signatures in both directions.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  claimSigningText,
  deviceIdFor,
  hostIdFor,
  keyFingerprint,
  pairStatusSigningText,
  parseP256PublicKey,
  sessionAcceptSigningText,
  sessionSigningText,
  signText,
} from '../plugin/lib/device-auth.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const out = mkdtempSync(join(tmpdir(), 'dsh-protocol-interop-'))
const b64u = value => Buffer.from(value, 'utf8').toString('base64url')

function java(args) {
  return execFileSync('java', [
    '-cp', join(out, 'classes'),
    'DeviceProtocolHarness',
    ...args,
  ], { encoding: 'utf8', timeout: 20_000 }).trim()
}

function lines(output) {
  return Object.fromEntries(output.split('\n').map(line => {
    const index = line.indexOf('=')
    assert.ok(index > 0, `unexpected harness output line: ${line}`)
    return [line.slice(0, index), line.slice(index + 1)]
  }))
}

try {
  mkdirSync(join(out, 'classes'))
  execFileSync('javac', [
    '-d', join(out, 'classes'),
    join(root, 'helper/src/com/magiccrazyman/dsh/androidcontrol/remote/DeviceProtocol.java'),
    join(root, 'tools/java/DeviceProtocolHarness.java'),
  ], { stdio: 'pipe', timeout: 30_000 })

  // Canonical signing strings must be byte-identical.
  const texts = lines(java(['texts']))
  assert.equal(
    Buffer.from(texts.claim, 'base64url').toString('utf8'),
    claimSigningText({ hostId: 'host-id', code: '0123-4567-89AB', deviceId: 'device-id', publicKey: 'public-key', protocolVersion: 1 }),
  )
  assert.equal(
    Buffer.from(texts.status, 'base64url').toString('utf8'),
    pairStatusSigningText({ pendingId: 'pending-id', deviceId: 'device-id', hostId: 'host-id' }),
  )
  assert.equal(
    Buffer.from(texts.session, 'base64url').toString('utf8'),
    sessionSigningText({ challengeId: 'challenge-id', nonce: 'nonce', deviceId: 'device-id', hostId: 'host-id', clientNonce: 'client', protocolVersion: 1 }),
  )
  assert.equal(
    Buffer.from(texts.accept, 'base64url').toString('utf8'),
    sessionAcceptSigningText({ hostId: 'host-id', deviceId: 'device-id', sessionId: 'session-id', clientNonce: 'client', protocolVersion: 1 }),
  )

  // Java signs; Node verifies with its SPKI parser, IDs and fingerprint.
  const text = claimSigningText({
    hostId: 'host-interop',
    code: '0123456789AB',
    deviceId: 'device-interop',
    publicKey: 'spki-interop',
    protocolVersion: 1,
  })
  const signed = lines(java(['sign', b64u(text)]))
  const javaPublicKey = parseP256PublicKey(signed.publicKey).key
  assert.equal(verify('sha256', Buffer.from(text), javaPublicKey, Buffer.from(signed.signature, 'base64url')), true)
  assert.equal(deviceIdFor(signed.publicKey), signed.deviceId)
  assert.equal(hostIdFor(signed.publicKey), signed.hostId)
  assert.equal(keyFingerprint(signed.publicKey), signed.fingerprint)

  // Java verifies a Node-generated ECDSA-SHA256 DER signature.
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const nodeSpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  const nodeSignature = sign(
    'sha256',
    Buffer.from('dsh-android-device-accept/v1\nhost\ndevice\nsession\nclient\n1', 'utf8'),
    privateKey,
  ).toString('base64url')
  const nodeText = b64u('dsh-android-device-accept/v1\nhost\ndevice\nsession\nclient\n1')
  assert.equal(java(['verify', nodeSpki, nodeText, nodeSignature]), 'true')
  const tampered = Buffer.from(nodeSignature, 'base64url')
  tampered[tampered.length - 1] ^= 1
  assert.equal(java(['verify', nodeSpki, nodeText, tampered.toString('base64url')]), 'false')

  // Sanity: Node signs with the canonical helper too, so the Java side was
  // not the only one under test.
  const signedByHelper = signText(privateKey, 'cross-check')
  assert.equal(verify('sha256', Buffer.from('cross-check'), publicKey, Buffer.from(signedByHelper, 'base64url')), true)

  console.log('ok - Node and Java agree on canonical texts, key IDs, fingerprints and mutual ECDSA verification')
} finally {
  rmSync(out, { recursive: true, force: true })
}
