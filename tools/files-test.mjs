import assert from 'node:assert/strict'
import http from 'node:http'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Adb } from '../plugin/lib/adb.js'
import {
  FileTransferError,
  FileTransferManager,
  classifyAdbFailure,
  contentDisposition,
  normalizeRemotePath,
  parseFindPrintfRecords,
  parseListRecords,
  shellQuote,
  validateUploadName,
} from '../plugin/lib/files.js'
import { FILES_DOWNLOAD_PATH, FILES_LIST_PATH, FILES_UPLOAD_PATH, createFileRouteHandlers } from '../plugin/lib/file-routes.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-files-test-'))
const fakeAdbScript = resolve(here, 'fake-adb.mjs')
const fakeRoot = join(tempRoot, 'device')
const hostWork = join(tempRoot, 'host')
const stateDir = join(tempRoot, 'state')
mkdirSync(join(fakeRoot, 'storage/emulated/0/Download'), { recursive: true })
mkdirSync(join(fakeRoot, 'data/local/tmp'), { recursive: true })
mkdirSync(hostWork, { recursive: true })
mkdirSync(stateDir, { recursive: true })
process.env.FAKE_ADB_ROOT = fakeRoot

const adbWrapper = join(tempRoot, 'fake-adb')
writeFileSync(adbWrapper, `#!/bin/sh\nexec node ${JSON.stringify(fakeAdbScript)} "$@"\n`)
chmodSync(adbWrapper, 0o755)

function devicePath(remote) {
  return join(fakeRoot, remote)
}

function clearEnv() {
  for (const key of ['FAKE_ADB_PARTIAL_PUSH', 'FAKE_ADB_PARTIAL_PULL', 'FAKE_ADB_HANG_PUSH_MS', 'FAKE_ADB_HANG_PULL_MS', 'FAKE_ADB_LOG', 'FAKE_ADB_NO_FIND_PRINTF']) {
    delete process.env[key]
  }
}

function makeController({ serial = 'FAKE-SERIAL', config = {} } = {}) {
  const controller = {
    ready: Promise.resolve(),
    stateDir,
    config: {
      fileRoots: ['/sdcard', '/data/local/tmp'],
      transferMaxBytes: 2 * 1024 * 1024 * 1024,
      transferTimeoutMs: 30 * 60_000,
      ...config,
    },
    adb: new Adb({ adbPath: adbWrapper }),
    currentSerial: serial,
    async resolve() {
      return { serial: this.currentSerial, transport: 'usb' }
    },
  }
  return controller
}

async function assertCode(promise, code, status) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof FileTransferError, `expected FileTransferError, got ${error}`)
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  })
}

const readJsonBody = (req, limit = 4096) => new Promise((resolveBody, reject) => {
  const chunks = []
  let size = 0
  req.on('data', chunk => {
    size += chunk.length
    if (size > limit) {
      reject(new Error('request body too large'))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    try {
      const text = Buffer.concat(chunks).toString('utf8')
      resolveBody(text === '' ? {} : JSON.parse(text))
    } catch (error) {
      reject(error)
    }
  })
  req.on('error', reject)
})

try {
  // ---- pure helpers ----
  assert.equal(shellQuote("a'b"), "'a'\\''b'")
  assert.equal(normalizeRemotePath('/sdcard/Download/../x/'), '/sdcard/x')
  assert.equal(normalizeRemotePath('/', { allowRoot: true }), '/')
  assert.throws(() => normalizeRemotePath('/'), error => error.code === 'INVALID_PATH')
  assert.throws(() => normalizeRemotePath('sdcard/x'), error => error.code === 'INVALID_PATH')
  assert.throws(() => normalizeRemotePath('/sdcard/a\nb'), error => error.code === 'INVALID_PATH')
  assert.equal(validateUploadName('照片 1.txt'), '照片 1.txt')
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', 'x'.repeat(256)]) {
    assert.throws(() => validateUploadName(bad), error => error.code === 'INVALID_PATH')
  }
  const header = contentDisposition('照片 1.txt')
  assert.ok(header.includes(`filename*=UTF-8''%E7%85%A7%E7%89%87%201.txt`))
  assert.equal(classifyAdbFailure('adb: error: No space left on device').code, 'NO_SPACE')
  assert.equal(classifyAdbFailure('Permission denied').code, 'PERMISSION_DENIED')
  const parsed = parseListRecords(Buffer.from('f|12|1700000000|a|b 中文\0d|0|0|sub\0'))
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].name, 'a|b 中文')
  assert.equal(parsed[0].size, 12)
  assert.equal(parsed[1].type, 'd')
  const fastParsed = parseFindPrintfRecords(Buffer.from('drwxrwxrwx|4096|1700000000.5|sub\0-rw-rw-rw-|12|1700000000.25|a|b 中文\0lrwxrwxrwx|5|1700000000|link\0?---------|0|0|other\0'))
  assert.equal(fastParsed.length, 4)
  assert.equal(fastParsed[0].type, 'd')
  assert.equal(fastParsed[0].mtimeMs, 1700000000500)
  assert.equal(fastParsed[1].type, 'f')
  assert.equal(fastParsed[1].size, 12)
  assert.equal(fastParsed[1].name, 'a|b 中文')
  assert.equal(fastParsed[1].mtimeMs, 1700000000250)
  assert.equal(fastParsed[2].type, 'l')
  assert.equal(fastParsed[3].type, 'o')
  console.log('pure helpers passed')

  // ---- manager: listing and path boundaries ----
  clearEnv()
  const controller = makeController()
  const transfers = new FileTransferManager({ controller })
  const downloadDir = join(devicePath('/storage/emulated/0/Download'))
  writeFileSync(join(downloadDir, 'hello world 中文.txt'), 'hello')
  writeFileSync(join(downloadDir, '.hidden'), 'secret')
  writeFileSync(join(downloadDir, 'a|b.txt'), 'pipe')
  mkdirSync(join(downloadDir, 'Folder'))
  symlinkSync('/etc/passwd', join(downloadDir, 'link-out'))
  symlinkSync('/etc', join(downloadDir, 'dir-link'))

  const listing = await transfers.listFiles({ path: '/sdcard/Download' })
  assert.equal(listing.path, '/sdcard/Download')
  assert.equal(listing.parent, '/sdcard')
  assert.deepEqual(listing.roots, ['/sdcard', '/data/local/tmp'])
  const names = listing.entries.map(entry => entry.name)
  assert.ok(names.includes('hello world 中文.txt'))
  assert.ok(names.includes('a|b.txt'))
  assert.ok(!names.includes('.hidden'))
  assert.equal(listing.entries[0].name, 'Folder')
  assert.equal(listing.entries[0].kind, 'dir')
  assert.equal(listing.entries.find(entry => entry.name === 'link-out').kind, 'symlink')
  assert.equal(listing.entries.find(entry => entry.name === 'hello world 中文.txt').size, 5)

  const hiddenListing = await transfers.listFiles({ path: '/sdcard/Download', includeHidden: true })
  assert.ok(hiddenListing.entries.some(entry => entry.name === '.hidden'))
  await assertCode(transfers.listFiles({ path: '/data' }), 'OUTSIDE_ROOTS', 403)
  await assertCode(transfers.listFiles({ path: '/sdcard/does-not-exist' }), 'NOT_FOUND', 404)
  await assertCode(transfers.listFiles({ path: '/sdcard/Download/dir-link' }), 'OUTSIDE_ROOTS', 403)
  // Older toybox without `find -printf`: fall back to the per-entry script.
  process.env.FAKE_ADB_NO_FIND_PRINTF = '1'
  const fallbackListing = await transfers.listFiles({ path: '/sdcard/Download' })
  assert.ok(fallbackListing.entries.some(entry => entry.name === 'hello world 中文.txt'))
  assert.equal(fallbackListing.entries.find(entry => entry.name === 'link-out').kind, 'symlink')
  delete process.env.FAKE_ADB_NO_FIND_PRINTF
  console.log('listing passed')

  // ---- manager: push/pull, atomic publish, conflicts, limits ----
  const sourceFile = join(hostWork, 'source file 中文.txt')
  writeFileSync(sourceFile, 'payload-123')
  const remoteTarget = '/sdcard/Download/target file 中文.txt'
  const pushed = await transfers.pushLocalFile({ localPath: sourceFile, remotePath: remoteTarget })
  assert.equal(pushed.bytes, 11)
  assert.equal(pushed.path, remoteTarget)
  assert.equal(readFileSync(join(downloadDir, 'target file 中文.txt'), 'utf8'), 'payload-123')
  assert.deepEqual(readdirSync(downloadDir).filter(name => name.startsWith('.dsh-part-')), [])

  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: remoteTarget }), 'ALREADY_EXISTS', 409)
  writeFileSync(sourceFile, 'replaced')
  await transfers.pushLocalFile({ localPath: sourceFile, remotePath: remoteTarget, overwrite: true })
  assert.equal(readFileSync(join(downloadDir, 'target file 中文.txt'), 'utf8'), 'replaced')
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download' }), 'NOT_FILE', 400)
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/link-out' }), 'NOT_FILE', 400)
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/link-out', overwrite: true }), 'NOT_FILE', 400)
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/data/local/x' }), 'OUTSIDE_ROOTS', 403)
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/missing-dir/x' }), 'NOT_FOUND', 404)
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/dir-link/x' }), 'OUTSIDE_ROOTS', 403)
  await assertCode(transfers.pushLocalFile({ localPath: join(hostWork, 'missing'), remotePath: '/sdcard/Download/x' }), 'NOT_FOUND', 404)
  symlinkSync(sourceFile, join(hostWork, 'host-link'))
  await assertCode(transfers.pushLocalFile({ localPath: join(hostWork, 'host-link'), remotePath: '/sdcard/Download/x' }), 'NOT_FILE', 400)

  const pulledPath = join(hostWork, 'pulled.txt')
  const pulled = await transfers.pullLocalFile({ remotePath: remoteTarget, localPath: pulledPath })
  assert.equal(pulled.bytes, 8)
  assert.equal(readFileSync(pulledPath, 'utf8'), 'replaced')
  assert.equal(lstatSync(pulledPath).isFile(), true)
  await assertCode(transfers.pullLocalFile({ remotePath: remoteTarget, localPath: pulledPath }), 'ALREADY_EXISTS', 409)
  writeFileSync(pulledPath, 'old')
  await transfers.pullLocalFile({ remotePath: remoteTarget, localPath: pulledPath, overwrite: true })
  assert.equal(readFileSync(pulledPath, 'utf8'), 'replaced')
  await assertCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/hello world 中文.txt', localPath: join(hostWork, 'no-such-dir/x') }), 'NOT_FOUND', 404)
  await assertCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/missing.txt', localPath: join(hostWork, 'x') }), 'NOT_FOUND', 404)
  await assertCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/Folder', localPath: join(hostWork, 'x') }), 'NOT_FILE', 400)
  await assertCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/link-out', localPath: join(hostWork, 'x') }), 'NOT_FILE', 400)
  // partial pull and push remove staging files and leave targets untouched
  process.env.FAKE_ADB_PARTIAL_PULL = '1'
  const partialPull = join(hostWork, 'partial-pull.txt')
  await assertCode(transfers.pullLocalFile({ remotePath: remoteTarget, localPath: partialPull }), 'ADB_FAILED', 500)
  assert.equal(existsSync(partialPull), false)
  assert.deepEqual(readdirSync(hostWork).filter(name => name.startsWith('.dsh-part-')), [])
  delete process.env.FAKE_ADB_PARTIAL_PULL
  process.env.FAKE_ADB_PARTIAL_PUSH = '1'
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/partial-push.txt' }), 'ADB_FAILED', 500)
  assert.equal(existsSync(join(downloadDir, 'partial-push.txt')), false)
  assert.deepEqual(readdirSync(downloadDir).filter(name => name.startsWith('.dsh-part-')), [])
  delete process.env.FAKE_ADB_PARTIAL_PUSH

  // max size
  controller.config.transferMaxBytes = 4
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/too-big.txt' }), 'TOO_LARGE', 413)
  await assertCode(transfers.pullLocalFile({ remotePath: remoteTarget, localPath: join(hostWork, 'too-big.txt') }), 'TOO_LARGE', 413)
  controller.config.transferMaxBytes = 1024
  console.log('push/pull/limits passed')

  // ---- abort, cleanup and serial pinning / per-device queue ----
  clearEnv()
  const logFile = join(tempRoot, 'adb.log')
  process.env.FAKE_ADB_LOG = logFile
  writeFileSync(logFile, '')
  controller.currentSerial = 'SERIAL-A'
  process.env.FAKE_ADB_HANG_PUSH_MS = '400'
  const slowAbort = new AbortController()
  const abortPromise = transfers.pushLocalFile({
    localPath: sourceFile,
    remotePath: '/sdcard/Download/aborted.txt',
    signal: slowAbort.signal,
  })
  await delay(100)
  slowAbort.abort()
  await assertCode(abortPromise, 'ABORTED', 499)
  await delay(100)
  assert.equal(existsSync(join(downloadDir, 'aborted.txt')), false)
  assert.deepEqual(readdirSync(downloadDir).filter(name => name.startsWith('.dsh-part-')), [])
  delete process.env.FAKE_ADB_HANG_PUSH_MS

  // Pin serial: the in-flight call keeps SERIAL-A after the active device changes.
  writeFileSync(logFile, '')
  process.env.FAKE_ADB_HANG_PUSH_MS = '250'
  const pinned = transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/pinned.txt' })
  await delay(50)
  controller.currentSerial = 'SERIAL-B'
  await pinned
  const logAfterPin = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(logAfterPin.some(entry => entry.command === 'push' && entry.serial === 'SERIAL-A'))
  delete process.env.FAKE_ADB_HANG_PUSH_MS
  writeFileSync(logFile, '')
  const secondPush = await transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/second.txt' })
  assert.equal(secondPush.serial, 'SERIAL-B')
  const logAfterB = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(logAfterB.every(entry => entry.serial === 'SERIAL-B'))

  // Queue: two transfers on the same serial do not overlap.
  clearEnv()
  process.env.FAKE_ADB_LOG = logFile
  controller.currentSerial = 'SERIAL-A'
  writeFileSync(logFile, '')
  process.env.FAKE_ADB_HANG_PUSH_MS = '250'
  const q1Source = join(hostWork, 'q1-source.txt')
  const q2Source = join(hostWork, 'q2-source.txt')
  writeFileSync(q1Source, 'q1')
  writeFileSync(q2Source, 'q2')
  const started = Date.now()
  const first = transfers.pushLocalFile({ localPath: q1Source, remotePath: '/sdcard/Download/q1.txt' })
  await delay(50)
  const second = transfers.pushLocalFile({ localPath: q2Source, remotePath: '/sdcard/Download/q2.txt' })
  await Promise.all([first, second])
  assert.ok(Date.now() - started >= 450)
  const queuedLog = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.command === 'push')
  assert.equal(queuedLog.length, 2)
  assert.ok(queuedLog[0].args[0].includes('q1-source'))
  assert.ok(queuedLog[1].args[0].includes('q2-source'))
  delete process.env.FAKE_ADB_HANG_PUSH_MS

  // Aborting a queued transfer rejects immediately and never publishes it.
  process.env.FAKE_ADB_HANG_PUSH_MS = '250'
  const queueHead = transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/queue-head.txt' })
  const queuedAbort = new AbortController()
  const queueTail = transfers.pushLocalFile({
    localPath: sourceFile,
    remotePath: '/sdcard/Download/queue-cancelled.txt',
    signal: queuedAbort.signal,
  })
  await delay(30)
  queuedAbort.abort()
  await assertCode(queueTail, 'ABORTED', 499)
  await queueHead
  assert.equal(existsSync(join(downloadDir, 'queue-cancelled.txt')), false)
  assert.deepEqual(readdirSync(downloadDir).filter(name => name.startsWith('.dsh-part-')), [])
  delete process.env.FAKE_ADB_HANG_PUSH_MS

  // Timeout aborts adb and surfaces TIMEOUT.
  process.env.FAKE_ADB_HANG_PUSH_MS = '5000'
  const oldTimeout = controller.config.transferTimeoutMs
  controller.config.transferTimeoutMs = 120
  await assertCode(transfers.pushLocalFile({ localPath: sourceFile, remotePath: '/sdcard/Download/timeout.txt' }), 'TIMEOUT', 504)
  controller.config.transferTimeoutMs = oldTimeout
  delete process.env.FAKE_ADB_HANG_PUSH_MS
  await delay(100)
  assert.equal(existsSync(join(downloadDir, 'timeout.txt')), false)
  assert.deepEqual(readdirSync(downloadDir).filter(name => name.startsWith('.dsh-part-')), [])
  console.log('abort/pin/queue/timeout passed')

  // ---- HTTP routes ----
  clearEnv()
  delete process.env.FAKE_ADB_LOG
  controller.currentSerial = 'HTTP-SERIAL'
  const routes = createFileRouteHandlers({ transfers, readJsonBody })
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (pathname === FILES_LIST_PATH) void routes.list(req, res)
    else if (pathname === FILES_UPLOAD_PATH) void routes.upload(req, res)
    else if (pathname === FILES_DOWNLOAD_PATH) void routes.download(req, res)
    else res.writeHead(404).end()
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const base = `http://127.0.0.1:${server.address().port}`

  try {
    const listResponse = await fetch(`${base}${FILES_LIST_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/sdcard/Download' }),
    })
    assert.equal(listResponse.status, 200)
    const listBody = await listResponse.json()
    assert.ok(Array.isArray(listBody.entries))
    assert.equal(listBody.serial, 'HTTP-SERIAL')

    const uploadBody = Buffer.from('http-upload-body')
    const uploadResponse = await fetch(`${base}${FILES_UPLOAD_PATH}?dir=${encodeURIComponent('/sdcard/Download')}&name=${encodeURIComponent('上传 文件.txt')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: uploadBody,
    })
    assert.equal(uploadResponse.status, 200)
    const uploadJson = await uploadResponse.json()
    assert.equal(uploadJson.bytes, uploadBody.length)
    assert.equal(readFileSync(join(downloadDir, '上传 文件.txt'), 'utf8'), 'http-upload-body')

    const conflictResponse = await fetch(`${base}${FILES_UPLOAD_PATH}?dir=${encodeURIComponent('/sdcard/Download')}&name=${encodeURIComponent('上传 文件.txt')}`, {
      method: 'POST',
      body: Buffer.from('conflict'),
    })
    assert.equal(conflictResponse.status, 409)
    assert.equal((await conflictResponse.json()).code, 'ALREADY_EXISTS')

    const overwriteResponse = await fetch(`${base}${FILES_UPLOAD_PATH}?dir=${encodeURIComponent('/sdcard/Download')}&name=${encodeURIComponent('上传 文件.txt')}&overwrite=1`, {
      method: 'POST',
      body: Buffer.from('overwritten'),
    })
    assert.equal(overwriteResponse.status, 200)

    const downloadResponse = await fetch(`${base}${FILES_DOWNLOAD_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/sdcard/Download/上传 文件.txt' }),
    })
    assert.equal(downloadResponse.status, 200)
    assert.equal(downloadResponse.headers.get('content-type'), 'application/octet-stream')
    assert.equal(downloadResponse.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(downloadResponse.headers.get('content-length'), String(Buffer.byteLength('overwritten')))
    assert.ok(downloadResponse.headers.get('content-disposition').includes("filename*=UTF-8''"))
    assert.equal(await downloadResponse.text(), 'overwritten')
    await delay(30)
    assert.deepEqual(readdirSync(join(stateDir, 'transfers')), [])

    const missingResponse = await fetch(`${base}${FILES_DOWNLOAD_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/sdcard/Download/missing.txt' }),
    })
    assert.equal(missingResponse.status, 404)
    assert.equal((await missingResponse.json()).code, 'NOT_FOUND')

    controller.config.transferMaxBytes = 4
    const tooLargeResponse = await fetch(`${base}${FILES_UPLOAD_PATH}?dir=${encodeURIComponent('/sdcard/Download')}&name=too.txt`, {
      method: 'POST',
      body: Buffer.from('0123456789'),
    })
    assert.equal(tooLargeResponse.status, 413)
    assert.equal((await tooLargeResponse.json()).code, 'TOO_LARGE')
    assert.equal(existsSync(join(downloadDir, 'too.txt')), false)
    controller.config.transferMaxBytes = 1024

    // Client abort while the server is pushing cancels adb and cleans staging.
    process.env.FAKE_ADB_HANG_PUSH_MS = '600'
    const abortController = new AbortController()
    const hangingUpload = fetch(`${base}${FILES_UPLOAD_PATH}?dir=${encodeURIComponent('/sdcard/Download')}&name=aborted-http.txt`, {
      method: 'POST',
      body: Buffer.from('abort me'),
      signal: abortController.signal,
    })
    await delay(150)
    abortController.abort()
    await assert.rejects(hangingUpload)
    await delay(200)
    assert.equal(existsSync(join(downloadDir, 'aborted-http.txt')), false)
    assert.deepEqual(readdirSync(downloadDir).filter(name => name.startsWith('.dsh-part-')), [])
    assert.deepEqual(readdirSync(join(stateDir, 'transfers')), [])
    delete process.env.FAKE_ADB_HANG_PUSH_MS

    // Client abort during download preparation cancels the queued/pulling adb.
    process.env.FAKE_ADB_HANG_PULL_MS = '600'
    const dlAbort = new AbortController()
    const hangingDownload = fetch(`${base}${FILES_DOWNLOAD_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/sdcard/Download/上传 文件.txt' }),
      signal: dlAbort.signal,
    })
    await delay(150)
    dlAbort.abort()
    await assert.rejects(hangingDownload)
    await delay(200)
    assert.deepEqual(readdirSync(join(stateDir, 'transfers')), [])
    delete process.env.FAKE_ADB_HANG_PULL_MS
    console.log('http routes passed')
  } finally {
    await new Promise(resolveClose => server.close(resolveClose))
  }

  // ---- tools + workspace confinement ----
  clearEnv()
  delete process.env.FAKE_ADB_LOG
  controller.currentSerial = 'TOOL-SERIAL'
  const workspace = join(tempRoot, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const outsideFile = join(tempRoot, 'outside-secret.txt')
  writeFileSync(outsideFile, 'secret')
  writeFileSync(join(workspace, 'local.txt'), 'from-workspace')
  symlinkSync(outsideFile, join(workspace, 'escape-link'))
  const fakeCtx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => workspace }
      return undefined
    },
  }
  const tools = createAndroidTools(fakeCtx, controller, { visionHint: 'test', transfers })
  assert.equal(tools.length, 14)
  const tool = name => tools.find(item => item.name === name)
  const exec = { agent: { id: 'agent-test' }, signal: new AbortController().signal }

  const pushResult = await tool('android_push_file').execute({
    localPath: 'local.txt',
    remotePath: '/data/local/tmp/from-tool.txt',
  }, exec)
  assert.equal(pushResult.bytes, 14)
  assert.equal(pushResult.serial, 'TOOL-SERIAL')
  assert.equal(readFileSync(join(fakeRoot, 'data/local/tmp/from-tool.txt'), 'utf8'), 'from-workspace')

  const listResult = await tool('android_list_files').execute({ path: '/data/local/tmp' }, exec)
  assert.ok(listResult.entries.some(entry => entry.name === 'from-tool.txt'))

  const pullResult = await tool('android_pull_file').execute({
    remotePath: '/data/local/tmp/from-tool.txt',
  }, exec)
  assert.equal(pullResult.localPath, join(workspace, 'from-tool.txt'))
  assert.equal(readFileSync(join(workspace, 'from-tool.txt'), 'utf8'), 'from-workspace')

  await assert.rejects(
    () => tool('android_push_file').execute({ localPath: 'escape-link', remotePath: '/data/local/tmp/x.txt' }, exec),
    /outside the Session workspace/,
  )
  await assert.rejects(
    () => tool('android_push_file').execute({ localPath: '../outside-secret.txt', remotePath: '/data/local/tmp/x.txt' }, exec),
    /outside the Session workspace|not found/,
  )
  await assert.rejects(
    () => tool('android_pull_file').execute({ remotePath: '/data/local/tmp/from-tool.txt', localPath: '../escape.txt' }, exec),
    /outside the Session workspace/,
  )
  await assert.rejects(
    () => tool('android_push_file').execute({ localPath: 'local.txt', remotePath: '/data/local/tmp/from-tool.txt' }, exec),
    error => error.code === 'ALREADY_EXISTS',
  )
  const overwriteResult = await tool('android_push_file').execute({
    localPath: 'local.txt',
    remotePath: '/data/local/tmp/from-tool.txt',
    overwrite: true,
  }, exec)
  assert.equal(overwriteResult.bytes, 14)
  console.log('tools passed')

  console.log('all file transfer tests passed')
} finally {
  clearEnv()
  rmSync(tempRoot, { recursive: true, force: true })
}
