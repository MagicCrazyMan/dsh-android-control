/**
 * Optional client for the DSH field-helper AccessibilityService APK.
 *
 * The helper exposes a tiny loopback HTTP API (127.0.0.1:17321) on the phone;
 * we reach it through `adb forward` and pair once with a random local token.
 * If the helper is not installed/enabled (or gets stopped by the ROM) every
 * call resolves to null quickly and the caller falls back to uiautomator.
 * @module dsh-android-control/field-helper
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import net from 'node:net'

export const FIELD_HELPER_PACKAGE = 'com.magiccrazyman.dsh.androidcontrol'
export const FIELD_HELPER_PORT = 17321
const ACTION_SET_TOKEN = `${FIELD_HELPER_PACKAGE}.SET_TOKEN`

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Run adb and capture stdout/stderr. Resolves to the exit code instead of
 * throwing so callers can decide whether the helper is merely unavailable.
 * @param {string} adbPath
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function execAdb(adbPath, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(adbPath, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        code: error === null ? 0 : (typeof error.code === 'number' ? error.code : 1),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      })
    })
  })
}

/**
 * Tiny HTTP GET over a localhost TCP port (the adb-forward endpoint).
 * @param {number} port
 * @param {string} path
 * @param {string|null} token
 * @param {number} [timeoutMs]
 * @returns {Promise<{ status: number, json: any }>}
 */
function localHttpGet(port, path, token, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      socket.destroy()
      if (error !== null) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('field helper request timed out')), timeoutMs)
    timer.unref?.()
    socket.on('connect', () => {
      const headers = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: close',
        ...(token === null ? [] : [`X-DSH-Token: ${token}`]),
        '',
        '',
      ].join('\r\n')
      socket.write(headers)
    })
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 1024 * 1024) finish(new Error('field helper response too large'))
    })
    socket.on('error', error => finish(error))
    socket.on('close', () => {
      if (settled) return
      const text = buffer.toString('utf8')
      const separator = text.indexOf('\r\n\r\n')
      if (separator < 0) {
        finish(new Error('empty field helper response'))
        return
      }
      const headLines = text.slice(0, separator).split('\r\n')
      const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(headLines[0] ?? '')
      if (statusMatch === null) {
        finish(new Error('invalid field helper response'))
        return
      }
      const body = text.slice(separator + 4)
      let json = null
      try {
        json = body === '' ? null : JSON.parse(body)
      } catch {
        json = null
      }
      finish(null, { status: Number(statusMatch[1]), json })
    })
  })
}

/**
 * Client used by the Host panel routes.
 */
export class FieldHelperClient {
  /**
   * @param {import('./device.js').AndroidController} controller
   * @param {{ logger?: object }} [options]
   */
  constructor(controller, options = {}) {
    this.controller = controller
    this.logger = options.logger
    this.adbPath = controller.config.adbPath
    // The token is only shared with the helper through an adb shell broadcast
    // protected by android.permission.DUMP; it never leaves the local adb path.
    this.token = randomBytes(16).toString('hex')
    /** @type {Map<string, number>} */
    this.forwardPorts = new Map()
    /** @type {Set<string>} */
    this.configured = new Set()
    /** @type {Map<string, number>} */
    this.unavailableUntil = new Map()
  }

  /** @param {string} serial @param {string[]} args */
  async #adb(serial, args, timeoutMs = 5000) {
    return execAdb(this.adbPath, ['-s', serial, ...args], timeoutMs)
  }

  /** @param {string} serial */
  async #ensureForward(serial) {
    const cached = this.forwardPorts.get(serial)
    if (cached !== undefined) return cached
    const result = await this.#adb(serial, ['forward', 'tcp:0', `tcp:${FIELD_HELPER_PORT}`], 5000)
    const port = Number(result.stdout.trim())
    if (result.code !== 0 || !Number.isInteger(port) || port <= 0) {
      throw new Error(`adb forward failed for field helper: ${result.stderr.trim() || result.stdout.trim()}`)
    }
    this.forwardPorts.set(serial, port)
    return port
  }

  /** @param {string} serial @param {number} port */
  async #dropForward(serial, port) {
    this.forwardPorts.delete(serial)
    await this.#adb(serial, ['forward', '--remove', `tcp:${port}`], 3000).catch(() => {})
  }

  /**
   * Pair the helper on this phone with our per-process token. The helper's
   * ConfigReceiver requires android.permission.DUMP, which adb shell holds.
   * @param {string} serial
   */
  async #configureToken(serial) {
    const result = await this.#adb(serial, [
      'shell', 'am', 'broadcast',
      '-a', ACTION_SET_TOKEN,
      '-p', FIELD_HELPER_PACKAGE,
      '--es', 'token', this.token,
    ], 5000)
    if (result.code !== 0) {
      throw new Error(`cannot configure field helper token: ${result.stderr.trim() || result.stdout.trim()}`)
    }
    this.configured.add(serial)
    await sleep(80)
  }

  /**
   * Read the focused field through the helper.
   * @param {string} serial
   * @returns {Promise<{ found: boolean, text: string, masked: boolean, class: string, fieldKey: string, editable?: boolean, selectionStart?: number, selectionEnd?: number, packageName?: string, reader: 'helper' }|null>}
   *         null means the helper is unavailable and the caller should fall back.
   */
  async readField(serial) {
    const blockedUntil = this.unavailableUntil.get(serial) ?? 0
    if (blockedUntil > Date.now()) return null
    let port = null
    try {
      port = await this.#ensureForward(serial)
      const health = await localHttpGet(port, '/health', null)
      if (health.status !== 200 || health.json?.ok !== true) {
        throw new Error(`field helper health HTTP ${health.status}`)
      }
      if (!this.configured.has(serial) || health.json?.paired !== true) {
        await this.#configureToken(serial)
      }
      let field = await localHttpGet(port, '/field', this.token)
      if (field.status === 401) {
        await this.#configureToken(serial)
        field = await localHttpGet(port, '/field', this.token)
      }
      if (field.status !== 200 || field.json === null) {
        throw new Error(`field helper HTTP ${field.status}`)
      }
      if (field.json.ok !== true) {
        throw new Error(typeof field.json.error === 'string' ? field.json.error : 'field helper read failed')
      }
      this.unavailableUntil.delete(serial)
      return {
        found: field.json.found === true,
        text: typeof field.json.text === 'string' ? field.json.text : '',
        masked: field.json.masked === true,
        class: typeof field.json.className === 'string' ? field.json.className : '',
        fieldKey: typeof field.json.fieldKey === 'string' ? field.json.fieldKey : '',
        editable: field.json.editable === true,
        selectionStart: typeof field.json.selectionStart === 'number' ? field.json.selectionStart : -1,
        selectionEnd: typeof field.json.selectionEnd === 'number' ? field.json.selectionEnd : -1,
        packageName: typeof field.json.packageName === 'string' ? field.json.packageName : '',
        reader: 'helper',
      }
    } catch (error) {
      // Remember a short negative cache so an unavailable helper does not add
      // adb-forward/HTTP latency to every input-bar open.
      this.unavailableUntil.set(serial, Date.now() + 3000)
      this.logger?.debug?.(`[android-control] field helper unavailable: ${String(error?.message ?? error)}`)
      if (port !== null) {
        // A disconnected/restarted adb server or a changed helper process can
        // leave stale forwards behind; re-establish on the next attempt.
        await this.#dropForward(serial, port)
      }
      return null
    }
  }

  /** Drop caches after an adb server restart/device switch if needed. */
  reset() {
    this.forwardPorts.clear()
    this.configured.clear()
    this.unavailableUntil.clear()
  }
}
