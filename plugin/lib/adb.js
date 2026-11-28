/**
 * Thin, dependency-free adb client: process execution, device listing,
 * wireless (TLS) discovery over mDNS, and connect/disconnect helpers.
 *
 * Everything here runs on the Host process, so `adb` has the same access the
 * user's own terminal does (USB device nodes, ~/.android keypair, adb server).
 * @module dsh-android-control/adb
 */

import { spawn } from 'node:child_process'
import dgram from 'node:dgram'
import { randomInt } from 'node:crypto'

/** Wireless adb serials are `host:port` (IPv4, hostname, or bracketed IPv6). */
const WIRELESS_SERIAL = /^(?:\[[0-9a-fA-F:.]+\]|[^\s:]+):(\d+)$/

/**
 * @param {string} serial device serial from `adb devices`.
 * @returns {boolean} whether the serial names a network endpoint.
 */
export function isWirelessSerial(serial) {
  return WIRELESS_SERIAL.test(serial)
}

/**
 * Run one child process and buffer its output.
 * A timeout kills the process and resolves with `timedOut: true` and the
 * output produced so far, which is what best-effort discovery needs.
 * @param {string} command executable.
 * @param {string[]} args argv.
 * @param {{ timeoutMs?: number, maxBytes?: number, env?: NodeJS.ProcessEnv, signal?: AbortSignal }} [options]
 * @returns {Promise<{ code: number|null, stdout: Buffer, stderr: string, timedOut: boolean, aborted: boolean }>}
 */
export function runProcess(command, args, options = {}) {
  const { timeoutMs = 30_000, maxBytes = 64 * 1024 * 1024, env = process.env, signal } = options
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error?.message ?? error), timedOut: false, aborted: false })
      return
    }
    const stdout = []
    const stderr = []
    let bytes = 0
    let timedOut = false
    let aborted = false
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8').trim(), timedOut, aborted })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      child.kill('SIGKILL')
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxBytes) {
        child.kill('SIGKILL')
        return
      }
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.on('error', (error) => {
      stderr.push(Buffer.from(String(error?.message ?? error)))
      finish(-1)
    })
    child.on('close', (code) => finish(code))
  })
}

/**
 * Parse `adb devices -l` output.
 * @param {string} text raw stdout.
 * @returns {Array<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }>}
 */
export function parseDevices(text) {
  const devices = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('List of devices') || line.startsWith('*')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const [serial, state, ...rest] = parts
    const detail = {}
    for (const token of rest) {
      const colon = token.indexOf(':')
      if (colon > 0) detail[token.slice(0, colon)] = token.slice(colon + 1)
    }
    devices.push({ serial, state, transport: isWirelessSerial(serial) ? 'wifi' : 'usb', detail })
  }
  return devices
}

/** One adb client bound to the configured binary. */
export class Adb {
  /**
   * @param {{ adbPath?: string, logger?: { debug?: Function, warn?: Function } }} [options]
   */
  constructor(options = {}) {
    this.adbPath = options.adbPath || 'adb'
    this.logger = options.logger
  }

  /**
   * @param {string[]} args argv after the binary.
   * @param {{ timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ code: number|null, stdout: Buffer, stderr: string, timedOut: boolean, aborted: boolean }>}
   */
  run(args, options = {}) {
    return runProcess(this.adbPath, args, options)
  }

  /**
   * Run adb and fail with a readable message on a non-zero exit.
   * @param {string[]} args argv.
   * @param {{ timeoutMs?: number, maxBytes?: number, signal?: AbortSignal, what?: string }} [options]
   * @returns {Promise<{ stdout: Buffer, stderr: string }>}
   */
  async must(args, options = {}) {
    const result = await this.run(args, options)
    if (result.code !== 0) {
      const detail = result.stderr || result.stdout.toString('utf8').trim()
      const suffix = result.timedOut ? ' (timed out)' : ''
      throw new Error(`adb ${options.what ?? args.join(' ')} failed${suffix}: ${detail || `exit ${result.code}`}`)
    }
    return { stdout: result.stdout, stderr: result.stderr }
  }

  /** @returns {Promise<Array<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }>>} */
  async devices(options = {}) {
    const { stdout } = await this.must(['devices', '-l'], { timeoutMs: 20_000, what: 'devices', ...options })
    return parseDevices(stdout.toString('utf8'))
  }

  /**
   * @param {string} endpoint `host:port`.
   * @returns {Promise<{ ok: boolean, message: string }>} `ok` is provisional: verify with {@link Adb.devices}.
   */
  async connect(endpoint, options = {}) {
    const result = await this.run(['connect', endpoint], { timeoutMs: 15_000, ...options })
    const message = (result.stdout.toString('utf8') + result.stderr).trim()
    const ok = result.code === 0 && !/failed|cannot|unable|refused/i.test(message)
    this.logger?.debug?.(`[android-control] adb connect ${endpoint}: ${message || result.code}`)
    return { ok, message }
  }

  /**
   * @param {string} endpoint `host:port`.
   * @returns {Promise<void>}
   */
  async disconnect(endpoint, options = {}) {
    await this.run(['disconnect', endpoint], { timeoutMs: 10_000, ...options })
  }

  /**
   * Ask the adb server for mDNS-discovered services. On builds whose mDNS
   * backend is unavailable this returns an empty list.
   * @returns {Promise<Array<{ name: string, address: string, port: number, endpoint: string }>>}
   */
  async mdnsServices(options = {}) {
    const result = await this.run(['mdns', 'services'], { timeoutMs: 8_000, ...options })
    if (result.code !== 0) return []
    const found = []
    for (const line of result.stdout.toString('utf8').split(/\r?\n/)) {
      const match = line.trim().match(/^(\S+)\s+(?:\S+\.)?_adb-tls-connect\._tcp\S*\s+(\S+:\d+)$/)
      if (!match) continue
      const endpoint = match[2]
      const [address, port] = splitEndpoint(endpoint)
      if (address === undefined || port === undefined) continue
      found.push({ name: match[1], address, port, endpoint })
    }
    return dedupeServices(found)
  }
}

/**
 * Split `host:port`, accepting bracketed IPv6.
 * @param {string} endpoint
 * @returns {[string|undefined, number|undefined]}
 */
function splitEndpoint(endpoint) {
  const match = endpoint.match(/^\[([^\]]+)\]:(\d+)$/) ?? endpoint.match(/^([^:]+):(\d+)$/)
  if (!match) return [undefined, undefined]
  return [match[1], Number(match[2])]
}

/** @param {Array<{name: string, address: string, port: number, serial?: string}>} services */
function dedupeServices(services) {
  const seen = new Map()
  for (const service of services) {
    const key = `${service.name}@${service.address}:${service.port}`
    if (!seen.has(key)) seen.set(key, { ...service, endpoint: `${service.address}:${service.port}` })
  }
  return [...seen.values()]
}

/**
 * Discover Android wireless-debugging endpoints.
 * Tries, in order: `avahi-browse` (reliable on Linux desktops), the adb
 * server's own mDNS view, then a self-contained unicast-response mDNS query.
 * @param {{ timeoutMs?: number, logger?: object }} [options]
 * @returns {Promise<Array<{ name: string, address: string, port: number, endpoint: string, serial?: string, source: string }>>}
 */
export async function discoverWireless(options = {}) {
  const { timeoutMs = 5_000 } = options
  const avahi = await discoverWithAvahi(timeoutMs)
  if (avahi.length > 0) return avahi.map(service => ({ ...service, source: 'avahi' }))
  const adb = await new Adb({ logger: options.logger }).mdnsServices()
  if (adb.length > 0) return adb.map(service => ({ ...service, source: 'adb-mdns' }))
  const native = await mdnsQuery('_adb-tls-connect._tcp', { timeoutMs: Math.max(3_000, timeoutMs) })
  return native.map(service => ({ ...service, source: 'mdns' }))
}

/**
 * @param {number} timeoutMs
 * @returns {Promise<Array<{ name: string, address: string, port: number, serial?: string }>>}
 */
async function discoverWithAvahi(timeoutMs) {
  const result = await runProcess('avahi-browse', ['-rtp', '_adb-tls-connect._tcp'], { timeoutMs })
  const found = []
  for (const line of result.stdout.toString('utf8').split(/\r?\n/)) {
    if (!line.startsWith('=')) continue
    const fields = line.split(';')
    // =;iface;IPv4;instance;_adb-tls-connect._tcp;local;host;address;port;"txt"
    if (fields.length < 9) continue
    const address = fields[7]
    const port = Number(fields[8])
    if (!address || !Number.isInteger(port) || port <= 0) continue
    // Stock Android puts `serial=<ro.serialno>` in the TXT record; ColorOS may
    // advertise only the protocol version, leaving the instance name
    // (`adb-<serial>-<random>`) as the identity hint.
    const serial = /"serial=([^"]+)"/.exec(fields.slice(9).join(';'))?.[1]
    found.push({ name: fields[3], address, port, ...serial ? { serial } : {} })
  }
  return dedupeServices(found)
}

/**
 * Self-contained mDNS PTR query with the unicast-response bit set, so the
 * answer comes back to an ephemeral port and coexists with avahi/openscreen.
 * @param {string} service e.g. `_adb-tls-connect._tcp`.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Array<{ name: string, address: string, port: number }>>}
 */
export function mdnsQuery(service, options = {}) {
  const { timeoutMs = 4_000 } = options
  const fullName = `${service}.local`
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    const services = new Map()
    const addresses = new Map()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(retransmit)
      try { socket.close() } catch { /* already closed */ }
      const out = []
      for (const [instance, srv] of services) {
        const address = addresses.get(srv.target) ?? srv.answeredFrom
        if (!address) continue
        out.push({ name: instance, address, port: srv.port })
      }
      resolve(dedupeServices(out))
    }
    const timer = setTimeout(finish, timeoutMs)
    const packet = buildQuery(fullName)
    const send = () => {
      try { socket.send(packet, 5353, '224.0.0.251') } catch { /* transient */ }
    }
    const retransmit = setInterval(send, 700)
    socket.on('message', (message, rinfo) => {
      try {
        readResponse(message, rinfo, fullName, services, addresses)
      } catch {
        // A malformed packet must not abort discovery.
      }
    })
    socket.on('error', finish)
    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(255)
        send()
      } catch {
        finish()
      }
    })
  })
}

/**
 * @param {string} name dotted name.
 * @returns {Buffer} DNS query packet (PTR, IN, unicast-response).
 */
function buildQuery(name) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(randomInt(0, 0xffff), 0)
  header.writeUInt16BE(0, 2)
  header.writeUInt16BE(1, 4)
  const labels = name.split('.').filter(label => label.length > 0)
  const question = Buffer.concat([
    ...labels.map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'utf8')])),
    Buffer.from([0]),
    Buffer.from([0, 12, 0x80, 0x01]),
  ])
  return Buffer.concat([header, question])
}

/**
 * @param {Buffer} buffer packet.
 * @param {number} offset start of a domain name.
 * @returns {{ name: string, next: number }}
 */
function readName(buffer, offset) {
  const labels = []
  let next = offset
  let jumped = false
  let guard = 0
  while (offset < buffer.length && guard++ < 128) {
    const length = buffer[offset]
    if (length === 0) {
      offset += 1
      if (!jumped) next = offset
      break
    }
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= buffer.length) break
      const pointer = ((length & 0x3f) << 8) | buffer[offset + 1]
      if (!jumped) next = offset + 2
      offset = pointer
      jumped = true
      continue
    }
    labels.push(buffer.subarray(offset + 1, offset + 1 + length).toString('utf8'))
    offset += 1 + length
    if (!jumped) next = offset
  }
  return { name: labels.join('.'), next }
}

/**
 * @param {Buffer} buffer response packet.
 * @param {{ address: string }} rinfo sender.
 * @param {string} fullName queried service name.
 * @param {Map<string, { port: number, target: string, answeredFrom: string }>} services
 * @param {Map<string, string>} addresses
 */
function readResponse(buffer, rinfo, fullName, services, addresses) {
  if (buffer.length < 12) return
  const questions = buffer.readUInt16BE(4)
  const answers = buffer.readUInt16BE(6)
  let offset = 12
  for (let index = 0; index < questions; index += 1) {
    offset = readName(buffer, offset).next + 4
  }
  const recordCount = answers + buffer.readUInt16BE(8)
  for (let index = 0; index < recordCount; index += 1) {
    if (offset + 10 > buffer.length) return
    const { name, next } = readName(buffer, offset)
    offset = next
    const type = buffer.readUInt16BE(offset)
    const length = buffer.readUInt16BE(offset + 8)
    const dataStart = offset + 10
    offset = dataStart + length
    if (offset > buffer.length) return
    if (type === 12) {
      const target = readName(buffer, dataStart).name
      if (name.toLowerCase() === fullName.toLowerCase()) services.set(target, { port: 0, target, answeredFrom: rinfo.address })
    } else if (type === 33) {
      const record = services.get(name)
      if (!record) continue
      record.port = buffer.readUInt16BE(dataStart + 4)
      record.target = readName(buffer, dataStart + 6).name
    } else if (type === 1 && length === 4) {
      addresses.set(name, `${buffer[dataStart]}.${buffer[dataStart + 1]}.${buffer[dataStart + 2]}.${buffer[dataStart + 3]}`)
    }
  }
}
