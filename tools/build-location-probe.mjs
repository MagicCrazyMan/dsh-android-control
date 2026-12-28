#!/usr/bin/env node
/**
 * Build plugin/assets/dsh-location-probe.jar from tools/java/LocationProbe.java.
 * Requires JDK (javac/jar) and Android SDK platform 35 + build-tools (d8).
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const sources = [join(root, 'tools/java/LocationProbe.java')]
const output = join(root, 'plugin/assets/dsh-location-probe.jar')

function firstExisting(candidates) {
  return candidates.find(candidate => candidate && existsSync(candidate))
}

function findAndroidJar() {
  const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean)
  const candidates = []
  for (const sdk of sdkRoots) {
    for (const api of [35, 34, 36, 33]) {
      candidates.push(join(sdk, `platforms/android-${api}/android.jar`))
    }
  }
  candidates.push(join(root, '.android-build-tools/platform-unpack/android-35/android.jar'))
  const found = firstExisting(candidates)
  if (!found) throw new Error('android.jar not found; set ANDROID_HOME/ANDROID_SDK_ROOT with platform 35 installed')
  return found
}

function findD8() {
  const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean)
  const candidates = []
  for (const sdk of sdkRoots) {
    for (const version of ['35.0.0', '35.0.1', '34.0.0']) {
      candidates.push(join(sdk, `build-tools/${version}/d8`))
    }
  }
  candidates.push(join(root, '.android-build-tools/buildtools-unpack/android-15/d8'))
  const found = firstExisting(candidates)
  if (!found) throw new Error('d8 not found; install Android build-tools 35 or set ANDROID_HOME/ANDROID_SDK_ROOT')
  return found
}

const androidJar = findAndroidJar()
const d8 = findD8()
const work = mkdtempSync(join(tmpdir(), 'dsh-location-probe-'))
try {
  const classes = join(work, 'classes')
  const dexOut = join(work, 'dex')
  mkdirSync(classes, { recursive: true })
  mkdirSync(dexOut, { recursive: true })
  execFileSync('javac', [
    '--release', '8',
    '-cp', androidJar,
    '-d', classes,
    ...sources,
  ], { stdio: 'inherit' })
  const classDir = join(classes, 'com/magiccrazyman/dsh/location')
  const classFiles = readdirSync(classDir)
    .filter(name => name.endsWith('.class'))
    .sort()
    .map(name => join(classDir, name))
  if (classFiles.length === 0) throw new Error('javac produced no class files')
  execFileSync(d8, [
    '--lib', androidJar,
    '--min-api', '26',
    '--output', dexOut,
    ...classFiles,
  ], { stdio: 'inherit' })
  mkdirSync(join(root, 'plugin/assets'), { recursive: true })
  execFileSync('jar', ['cf', output, '-C', dexOut, 'classes.dex'], { stdio: 'inherit' })
  const data = readFileSync(output)
  if (data.length < 100 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new Error('built location probe jar is invalid')
  }
  const sha256 = createHash('sha256').update(data).digest('hex')
  console.log(`built ${output} (${statSync(output).size} bytes, sha256 ${sha256})`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
