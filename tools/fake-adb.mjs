#!/usr/bin/env node
/**
 * Minimal fake adb used by tools/files-test.mjs. It simulates one phone whose
 * filesystem lives under $FAKE_ADB_ROOT, supporting the exact push/pull and
 * exec-out command shapes emitted by plugin/lib/files.js.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

const root = process.env.FAKE_ADB_ROOT
if (!root) {
  process.stderr.write('fake-adb: FAKE_ADB_ROOT is not set\n')
  process.exit(2)
}
const argv = process.argv.slice(2)
if (argv[0] !== '-s' || argv.length < 4) {
  process.stderr.write(`fake-adb: unsupported invocation ${JSON.stringify(argv)}\n`)
  process.exit(2)
}
const serial = argv[1]
const command = argv[2]
const rest = argv.slice(3)
if (process.env.FAKE_ADB_LOG) {
  appendFileSync(process.env.FAKE_ADB_LOG, `${JSON.stringify({ serial, command, args: rest.slice(0, 2) })}\n`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function canonicalRemote(remote) {
  const normalized = remote.startsWith('/') ? joinPosix(remote) : remote
  if (normalized === '/sdcard') return '/storage/emulated/0'
  if (normalized.startsWith('/sdcard/')) return `/storage/emulated/0${normalized.slice('/sdcard'.length)}`
  return normalized
}

function joinPosix(value) {
  const parts = []
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

function hostPath(remote) {
  const canonical = canonicalRemote(remote)
  const host = join(root, canonical)
  const rel = relative(root, host)
  if (rel.startsWith('..') || rel === '..') throw new Error(`path escapes fake root: ${remote}`)
  return host
}

function canonicalFromHost(host) {
  const real = realpathSync(host)
  const rel = relative(root, real)
  if (rel.startsWith('..') || rel === '..') return real
  return `/${rel.split(sep).join('/')}`
}

function parseQuotedTokens(text) {
  const tokens = []
  let index = 0
  while (index < text.length) {
    if (text[index] !== "'") {
      index += 1
      continue
    }
    index += 1
    let value = ''
    for (;;) {
      const quote = text.indexOf("'", index)
      if (quote < 0) break
      value += text.slice(index, quote)
      if (text.slice(quote, quote + 4) === "'\\''") {
        value += "'"
        index = quote + 4
        continue
      }
      index = quote + 1
      break
    }
    tokens.push(value)
  }
  return tokens
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

function writeListing(dirHost) {
  const names = readdirSync(dirHost)
  let out = ''
  for (const name of names) {
    const full = join(dirHost, name)
    const info = lstatSync(full)
    let type = 'o'
    let size = 0
    let mtime = 0
    if (info.isSymbolicLink()) type = 'l'
    else if (info.isDirectory()) { type = 'd'; mtime = Math.floor(info.mtimeMs / 1000) }
    else if (info.isFile()) { type = 'f'; size = info.size; mtime = Math.floor(info.mtimeMs / 1000) }
    out += `${type}|${size}|${mtime}|${name}\0`
  }
  process.stdout.write(out)
}

function writeFastListing(dirHost) {
  const names = readdirSync(dirHost)
  let out = ''
  for (const name of names) {
    const full = join(dirHost, name)
    const info = lstatSync(full)
    let mode = '?---------'
    if (info.isSymbolicLink()) mode = 'lrwxrwxrwx'
    else if (info.isDirectory()) mode = 'drwxrwxrwx'
    else if (info.isFile()) mode = '-rw-rw-rw-'
    out += `${mode}|${info.size}|${info.mtimeMs / 1000}|${name}\0`
  }
  process.stdout.write(out)
}

if (command === 'push') {
  const [local, remote] = rest
  if (!existsSync(local)) fail(`adb: error: cannot stat '${local}': No such file or directory`)
  const target = hostPath(remote)
  const parent = dirname(target)
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    fail(`adb: error: failed to copy '${local}' to '${remote}': remote No such file or directory`)
  }
  if (existsSync(target) && lstatSync(target).isDirectory()) {
    fail(`adb: error: failed to copy '${local}' to '${remote}': remote Is a directory`)
  }
  const data = readFileSync(local)
  if (process.env.FAKE_ADB_PARTIAL_PUSH === '1') {
    writeFileSync(target, data.subarray(0, Math.floor(data.length / 2)))
    fail('adb: error: failed to read copy response')
  }
  writeFileSync(target, data)
  if (process.env.FAKE_ADB_HANG_PUSH_MS) await sleep(Number(process.env.FAKE_ADB_HANG_PUSH_MS))
  process.exit(0)
}

if (command === 'pull') {
  const [remote, local] = rest
  let source
  try {
    source = hostPath(remote)
  } catch {
    fail(`adb: error: failed to stat remote object '${remote}': No such file or directory`)
  }
  if (!existsSync(source)) fail(`adb: error: failed to stat remote object '${remote}': No such file or directory`)
  const info = lstatSync(source)
  if (!info.isFile()) fail(`adb: error: remote object '${remote}' is not a file`)
  const data = readFileSync(source)
  if (process.env.FAKE_ADB_PARTIAL_PULL === '1') {
    writeFileSync(local, data.subarray(0, Math.floor(data.length / 2)))
    fail('adb: error: failed to read copy response')
  }
  writeFileSync(local, data)
  if (process.env.FAKE_ADB_HANG_PULL_MS) await sleep(Number(process.env.FAKE_ADB_HANG_PULL_MS))
  process.exit(0)
}

if (command === 'exec-out') {
  const script = rest.join(' ')
  // Root resolution loop.
  if (script.startsWith('for r in ')) {
    const roots = parseQuotedTokens(script).filter(token => token.startsWith('/'))
    let out = ''
    for (const alias of roots) {
      try {
        const host = hostPath(alias)
        if (statSync(host).isDirectory()) out += `${alias}\0${canonicalFromHost(host)}\0`
      } catch {
        // Root missing: skip like the real device.
      }
    }
    process.stdout.write(out)
    process.exit(0)
  }
  // Directory realpath (`cd <path> 2>/dev/null && pwd -P`).
  if (script.startsWith('cd ') && script.includes('&& pwd -P')) {
    const path = parseQuotedTokens(script)[0]
    try {
      const host = hostPath(path)
      if (!statSync(host).isDirectory()) process.exit(1)
      process.stdout.write(`${canonicalFromHost(host)}\n`)
      process.exit(0)
    } catch {
      process.exit(1)
    }
  }
  // Stat script.
  if (script.startsWith("p='")) {
    const path = parseQuotedTokens(script)[0]
    const host = hostPath(path)
    if (!existsSync(host) && !(() => { try { lstatSync(host); return true } catch { return false } })()) {
      process.stdout.write('missing\n')
      process.exit(0)
    }
    const info = lstatSync(host)
    if (info.isSymbolicLink()) process.stdout.write('symlink\n')
    else if (info.isDirectory()) process.stdout.write('dir\n')
    else if (info.isFile()) process.stdout.write(`file\n${info.size}\n${Math.floor(info.mtimeMs / 1000)}\n`)
    else process.stdout.write('other\n')
    process.exit(0)
  }
  // Listing script.
  if (script.startsWith("cd '") && script.includes('find .')) {
    const dir = parseQuotedTokens(script)[0]
    try {
      const host = hostPath(dir)
      if (!statSync(host).isDirectory()) fail(`fake-adb: not a directory: ${dir}`)
      if (script.includes('-printf')) {
        if (process.env.FAKE_ADB_NO_FIND_PRINTF === '1') fail('find: bad -printf %M')
        writeFastListing(host)
      } else {
        writeListing(host)
      }
      process.exit(0)
    } catch (error) {
      fail(`fake-adb: listing failed: ${error.message}`)
    }
  }
  // Cleanup staging file.
  if (script.startsWith('rm -f ')) {
    const path = parseQuotedTokens(script)[0]
    try { unlinkSync(hostPath(path)) } catch { /* ignore */ }
    process.exit(0)
  }
  // Publish staged upload (overwrite or keep-if-absent).
  if (script.startsWith('mv -f ')) {
    const [from, to] = parseQuotedTokens(script)
    try {
      renameSync(hostPath(from), hostPath(to))
      process.stdout.write('moved\n')
      process.exit(0)
    } catch (error) {
      fail(`adb: error: ${error.message}`)
    }
  }
  if (script.startsWith('if [ -e ')) {
    const tokens = parseQuotedTokens(script)
    const to = tokens[0]
    const dstHost = hostPath(to)
    let exists = true
    try { lstatSync(dstHost) } catch { exists = false }
    if (exists) {
      process.stdout.write('exists\n')
      process.exit(0)
    }
    // tokens: [dst, dst, 'exists\n', from, dst, 'moved\n']
    const from = tokens[3]
    try {
      renameSync(hostPath(from), dstHost)
      process.stdout.write('moved\n')
      process.exit(0)
    } catch (error) {
      fail(`adb: error: ${error.message}`)
    }
  }
  fail(`fake-adb: unsupported exec-out: ${script.slice(0, 120)}`)
}

fail(`fake-adb: unsupported command ${command}`)
