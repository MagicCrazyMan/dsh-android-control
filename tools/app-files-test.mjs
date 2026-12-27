import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { FileTransferError, FileTransferManager } from '../plugin/lib/files.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-app-files-'))
const deviceRoot = join(root, 'device')
const hostRoot = join(root, 'host')
const stateDir = join(root, 'state')
mkdirSync(join(deviceRoot, 'storage/emulated/0/Download'), { recursive: true })
mkdirSync(join(deviceRoot, 'data/local/tmp'), { recursive: true })
mkdirSync(join(deviceRoot, 'data/local'), { recursive: true })
mkdirSync(hostRoot, { recursive: true })
mkdirSync(stateDir, { recursive: true })

function toRemote(path) {
  if (path === '/sdcard') return '/storage/emulated/0'
  if (path.startsWith('/sdcard/')) return `/storage/emulated/0${path.slice('/sdcard'.length)}`
  return path
}
function toLocal(path) {
  const remote = toRemote(path)
  if (!remote.startsWith('/')) throw failure('file-not-found', `not absolute: ${path}`)
  return join(deviceRoot, remote)
}
function failure(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}
function kindOf(stat) {
  if (stat.isSymbolicLink()) return 'symlink'
  if (stat.isDirectory()) return 'dir'
  if (stat.isFile()) return 'file'
  return 'other'
}

const controller = {
  ready: Promise.resolve(),
  stateDir,
  config: { fileRoots: ['/sdcard', '/data/local/tmp'], transferMaxBytes: 8 * 1024 * 1024, transferTimeoutMs: 30_000 },
  async resolve() { return { serial: 'app:FAKE', transport: 'app' } },
  async fileRealpath(serial, path) {
    assert.equal(serial, 'app:FAKE')
    const remote = toRemote(path)
    let stat
    try { stat = lstatSync(toLocal(remote)) } catch (error) {
      if (error.code === 'ENOENT') throw failure('file-not-found')
      throw failure('file-failed')
    }
    if (!stat.isDirectory()) throw failure('file-not-directory')
    return { path: remote }
  },
  async fileStat(serial, path) {
    let stat
    try { stat = lstatSync(toLocal(path)) } catch (error) {
      if (error.code === 'ENOENT') return { kind: 'missing' }
      throw failure('file-failed')
    }
    return { kind: kindOf(stat), size: stat.isFile() ? stat.size : 0, mtimeMs: Math.floor(stat.mtimeMs) }
  },
  async fileList(serial, path, includeHidden) {
    const dir = toLocal(path)
    const entries = []
    for (const name of readdirSync(dir).sort()) {
      if (!includeHidden && name.startsWith('.')) continue
      const stat = lstatSync(join(dir, name))
      entries.push({ name, kind: kindOf(stat), size: stat.isFile() ? stat.size : 0, mtimeMs: Math.floor(stat.mtimeMs) })
    }
    return { entries, truncated: false }
  },
  async fileRead(serial, path, offset, length) {
    const local = toLocal(path)
    const stat = lstatSync(local)
    if (!stat.isFile()) throw failure('file-not-regular')
    const bytes = readFileSync(local).subarray(offset, offset + length)
    return { binaryData: bytes, offset, length: bytes.length }
  },
  async fileWriteChunk(serial, path, offset, encoded) {
    const local = toLocal(path)
    const data = Buffer.from(encoded, 'base64')
    const flags = offset === 0 ? 'w' : 'r+'
    const fd = (await import('node:fs')).openSync(local, flags, 0o600)
    try {
      (await import('node:fs')).writeSync(fd, data, 0, data.length, offset)
    } finally {
      (await import('node:fs')).closeSync(fd)
    }
    return { written: data.length }
  },
  async fileRename(serial, from, to, overwrite) {
    const source = toLocal(from)
    const target = toLocal(to)
    if (!lstatSync(source).isFile()) throw failure('file-not-regular')
    if (existsSync(target) && !overwrite) throw failure('file-exists')
    ;(await import('node:fs')).renameSync(source, target)
    return { result: 'moved' }
  },
  async fileDelete(serial, path) {
    const local = toLocal(path)
    if (existsSync(local)) rmSync(local, { force: true })
    return {}
  },
}

async function expectCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof FileTransferError, `expected FileTransferError, got ${error}`)
    assert.equal(error.code, code)
    return true
  })
}

const transfers = new FileTransferManager({ controller })
try {
  writeFileSync(join(deviceRoot, 'storage/emulated/0/Download/hello.txt'), 'hello')
  writeFileSync(join(deviceRoot, 'storage/emulated/0/Download/.hidden'), 'secret')
  const listed = await transfers.listFiles({ path: '/sdcard' })
  assert.equal(listed.transport, 'app')
  assert.equal(listed.path, '/sdcard')
  assert.deepEqual(listed.entries.map(entry => entry.name), ['Download'])
  assert.equal(listed.entries[0].kind, 'dir')

  const upload = async (name, data, overwrite = false) => {
    const local = join(hostRoot, name)
    writeFileSync(local, data)
    return transfers.pushLocalFile({ localPath: local, remotePath: `/sdcard/Download/${name}`, overwrite })
  }
  const big = randomBytes(400 * 1024)
  const pushed = await upload('big.bin', big)
  assert.equal(pushed.transport, 'app')
  assert.equal(pushed.bytes, big.length)
  assert.equal(readFileSync(join(deviceRoot, 'storage/emulated/0/Download/big.bin')).equals(big), true)

  await expectCode(upload('big.bin', Buffer.from('replacement')), 'ALREADY_EXISTS')
  const replaced = await upload('big.bin', Buffer.from('replacement'), true)
  assert.equal(replaced.bytes, 11)
  assert.equal(readFileSync(join(deviceRoot, 'storage/emulated/0/Download/big.bin'), 'utf8'), 'replacement')

  await upload('empty.txt', Buffer.alloc(0))
  assert.equal(readFileSync(join(deviceRoot, 'storage/emulated/0/Download/empty.txt')).length, 0)

  const pulledPath = join(hostRoot, 'pulled.bin')
  const pulled = await transfers.pullLocalFile({ remotePath: '/sdcard/Download/big.bin', localPath: pulledPath })
  assert.equal(pulled.transport, 'app')
  assert.equal(pulled.bytes, 11)
  assert.equal(readFileSync(pulledPath, 'utf8'), 'replacement')
  await expectCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/big.bin', localPath: pulledPath }), 'ALREADY_EXISTS')
  await transfers.pullLocalFile({ remotePath: '/sdcard/Download/big.bin', localPath: pulledPath, overwrite: true })
  await expectCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/missing', localPath: join(hostRoot, 'x') }), 'NOT_FOUND')
  await expectCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download', localPath: join(hostRoot, 'x') }), 'NOT_FILE')
  await expectCode(transfers.pushLocalFile({ localPath: pulledPath, remotePath: '/data/local/x' }), 'OUTSIDE_ROOTS')

  symlinkSync('/sdcard/Download/hello.txt', join(deviceRoot, 'storage/emulated/0/Download/link'))
  await expectCode(transfers.pullLocalFile({ remotePath: '/sdcard/Download/link', localPath: join(hostRoot, 'link') }), 'NOT_FILE')

  const emptyPull = join(hostRoot, 'empty-pull.txt')
  await transfers.pullLocalFile({ remotePath: '/sdcard/Download/empty.txt', localPath: emptyPull })
  assert.equal(readFileSync(emptyPull).length, 0)
  console.log('APP file transfer checks passed')
} finally {
  await transfers.dispose()
  rmSync(root, { recursive: true, force: true })
}
