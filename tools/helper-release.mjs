#!/usr/bin/env node
/**
 * Generate and verify the signed helper APK manifest used by the release
 * workflows. The manifest ties the exact signed APK bytes (sha256) to its
 * Android package, version and source commit.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

function fail(message) {
  console.error(`helper-release: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]
    const value = rest[index + 1]
    if (!key?.startsWith('--') || value === undefined) fail('expected --name value arguments')
    options[key.slice(2)] = value
  }
  return { command, options }
}

function required(options, name) {
  const value = options[name]
  if (typeof value !== 'string' || value === '') fail(`missing --${name}`)
  return value
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

const { command, options } = parseArgs(process.argv.slice(2))

if (command === 'manifest') {
  const apk = required(options, 'apk')
  const applicationId = required(options, 'application-id')
  const versionName = required(options, 'version-name')
  const versionCode = Number(required(options, 'version-code'))
  const sourceCommit = required(options, 'source-commit')
  const output = required(options, 'output')
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0) fail('version-code must be a positive integer')
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) fail('source-commit must be a full lowercase git commit id')
  const manifest = {
    schemaVersion: 1,
    applicationId,
    versionName,
    versionCode,
    filename: `dsh-android-control-helper-${versionName}.apk`,
    sha256: sha256(apk),
    sourceCommit,
  }
  writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 })
  console.log(JSON.stringify(manifest))
} else if (command === 'verify') {
  const apk = required(options, 'apk')
  const manifestPath = required(options, 'manifest')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.schemaVersion !== 1) fail('unsupported manifest schemaVersion')
  if (!/^[0-9a-f]{64}$/.test(manifest.sha256 ?? '')) fail('manifest sha256 is invalid')
  if (manifest.filename !== basename(apk)) fail(`APK filename does not match manifest (${manifest.filename})`)
  const digest = sha256(apk)
  if (digest !== manifest.sha256) fail('APK sha256 does not match manifest')
  for (const [option, field] of [
    ['application-id', 'applicationId'],
    ['version-name', 'versionName'],
    ['version-code', 'versionCode'],
    ['source-commit', 'sourceCommit'],
  ]) {
    if (!(option in options)) continue
    const expected = option === 'version-code' ? Number(options[option]) : options[option]
    if (manifest[field] !== expected) fail(`${field} does not match expected value`)
  }
  console.log(JSON.stringify({ ok: true, filename: manifest.filename, sha256: digest }))
} else {
  fail('usage: helper-release.mjs manifest|verify [--apk ...] ...')
}
