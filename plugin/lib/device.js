/**
 * Device connection manager and Android primitives.
 *
 * One controller owns one physical phone. It resolves a usable adb serial
 * (USB preferred, wireless discovered on demand), serializes every device
 * mutation, and exposes the small set of shell-level operations the model
 * tools need. It never requires root: everything is `adb shell` as the shell
 * user.
 * @module dsh-android-control/device
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Adb, discoverWireless, isWirelessSerial } from './adb.js'
import { deviceSnapshot, evaluateCapability } from './app-capabilities.js'
import {
  ID_PATTERN,
  NOTIFICATION_IMAGE_KINDS,
  NOTIFICATIONS_CAPABILITY,
  NOTIFICATIONS_LIST_METHOD,
  NOTIFICATIONS_SCOPE,
  normalizeNotificationItem,
} from './app-notifications.js'
import { normalizeExecutablePath, resolveExecutablePath } from './executables.js'
import {
  NOTIFY_CAPABILITY,
  NOTIFY_SCOPE,
  normalizeNotificationInput,
} from './notifications.js'

/** Windows that cover the app but are not the app itself (ColorOS lock/charge UI). */
const OVERLAY_WINDOW = /OplusChargeAnimationView|NotificationShade|Keyguard/i
/** SystemUI windows such as the ColorOS "USB used for" sheet need BACK. */
const SYSTEM_UI_WINDOW = /com\.android\.systemui/i
/** Developer options → "Stay awake while charging" global setting. */
const STAY_ON_SETTING = 'stay_on_while_plugged_in'
/** AC | USB | wireless: the mask Developer options writes when enabling it. */
const STAY_ON_MASK = 7

/**
 * Parse `settings get global stay_on_while_plugged_in` into a bit mask.
 * An unset (`null`) value is off; any non-zero bit means stay awake while
 * charging is enabled.
 * @param {string} output
 * @returns {{ value: number, raw: string }}
 */
function parseStayOnSetting(output) {
  const raw = String(output ?? '').trim()
  const value = raw === '' || raw === 'null' ? 0 : Number.parseInt(raw, 10)
  return { value: Number.isFinite(value) && value > 0 ? value : 0, raw }
}

export const ADB_KEYBOARD_IME = 'com.android.adbkeyboard/.AdbIME'
export const ADB_KEYBOARD_PACKAGE = 'com.android.adbkeyboard'

/** Android key names the model may use, mapped to `input keyevent` codes. */
export const KEY_CODES = {
  home: 3,
  back: 4,
  call: 5,
  endcall: 6,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  center: 23,
  volume_up: 24,
  volume_down: 25,
  power: 26,
  camera: 27,
  tab: 61,
  space: 62,
  enter: 66,
  delete: 67,
  menu: 82,
  notification: 83,
  search: 84,
  media_play_pause: 85,
  volume_mute: 164,
  page_up: 92,
  page_down: 93,
  escape: 111,
  forward: 125,
  move_home: 122,
  recents: 187,
  paste: 279,
  sleep: 223,
  wakeup: 224,
  app_switch: 187,
  lock: 26,
  dismiss: 4,
}

const DEFAULT_CONFIG = {
  /** adb executable; an absolute path is best under a service manager. */
  adbPath: 'adb',
  /** ffmpeg executable used to decode buffered frames; empty/absent uses DSH_FFMPEG or PATH. */
  ffmpegPath: 'ffmpeg',
  /** Pin one device serial; empty means the single connected/authorized device. */
  serial: '',
  /** `auto` prefers USB and falls back to Wi-Fi; `usb`/`wifi` are strict. */
  transport: 'auto',
  /** Reconnect over Wi-Fi when no authorized device is present. */
  autoConnect: true,
  /** Wake and dismiss the keyguard before capturing or tapping. */
  ensureAwake: true,
  /** Whether screenshot/action calls may dismiss a non-secure keyguard. */
  dismissKeyguard: true,
  /** Allow the raw `android_shell` passthrough tool. */
  allowShell: true,
  /** Large UI dumps are truncated to this many interesting nodes. */
  maxNodes: 120,
  /** Optional wireless endpoint to try before mDNS discovery (`host:port`). */
  wifiEndpoint: '',
  /**
   * How to restore a wireless transport after a boot that disabled it:
   * `off` leaves USB only; `tcpip` runs `adb tcpip <port>` over USB and connects
   * to the phone's LAN address (key-authenticated, plaintext, LAN-exposed).
   */
  wirelessFallback: 'off',
  /** Port used by the `tcpip` wireless fallback. */
  tcpipPort: 5555,
  /** Longest edge of the scrcpy H.264 stream. */
  scrcpyMaxSize: 1080,
  /** H.264 target bit rate in bits per second. */
  scrcpyBitRate: 8_000_000,
  /** H.264 capture frame rate cap. */
  scrcpyMaxFps: 60,
  /** Longest edge of the dedicated headless screenshot-buffer H.264 stream. */
  streamMaxSize: 1080,
  /** H.264 target bit rate for the dedicated screenshot-buffer stream. */
  streamBitRate: 8_000_000,
  /** H.264 frame rate cap for the dedicated screenshot-buffer stream. */
  streamMaxFps: 15,
  /** Idle timeout in seconds for the headless agent video frame buffer. */
  streamTtlSeconds: 120,
  /** Remote directories the file transfer feature may browse/write (absolute paths). */
  fileRoots: ['/sdcard', '/data/local/tmp'],
  /** Maximum bytes for one file transfer (upload or download), default 2 GiB. */
  transferMaxBytes: 2 * 1024 * 1024 * 1024,
  /** Abort one adb file transfer after this many milliseconds, default 30 minutes. */
  transferTimeoutMs: 30 * 60_000,
  /** Verbose diagnostics (stream.log, client stage reports). Off by default. */
  debug: false,
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** @param {string} value */
function xmlDecode(value) {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
}

/**
 * @param {Buffer} png
 * @returns {{ width: number, height: number }|undefined} PNG IHDR dimensions.
 */
export function pngDimensions(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) return undefined
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

/**
 * @param {string} xml uiautomator hierarchy.
 * @param {number} maxNodes
 * @returns {{ package: string, nodes: Array<Record<string, unknown>>, truncated: boolean }}
 */
export function parseUiHierarchy(xml, maxNodes) {
  const nodes = []
  let interesting = 0
  const nodePattern = /<node\b([^>]*?)\/?>/g
  const attributePattern = /([\w:-]+)="([^"]*)"/g
  let match
  let packageName = ''
  while ((match = nodePattern.exec(xml)) !== null) {
    const attributes = {}
    let attribute
    while ((attribute = attributePattern.exec(match[1])) !== null) {
      attributes[attribute[1]] = xmlDecode(attribute[2])
    }
    const bounds = attributes.bounds?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/)
    if (!bounds) continue
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number)
    const text = attributes.text ?? ''
    const description = attributes['content-desc'] ?? ''
    const className = attributes.class ?? ''
    const clickable = attributes.clickable === 'true'
    const scrollable = attributes.scrollable === 'true'
    // AutoCompleteTextView (search bars) and TextInputEditText are editable too.
    const editable = /EditText|AutoCompleteTextView|SearchAutoComplete/i.test(className)
    const checkable = attributes.checkable === 'true'
    const focused = attributes.focused === 'true'
    if (!packageName && attributes.package) packageName = attributes.package
    // 1-2 px separator rows and zero-area wrappers are noise for the model.
    if (x2 - x1 < 8 || y2 - y1 < 8) continue
    if (!(clickable || editable || scrollable || checkable || text !== '' || description !== '')) continue
    interesting += 1
    if (nodes.length >= maxNodes) continue
    nodes.push({
      id: `n${nodes.length + 1}`,
      class: className.replace(/^android\.widget\./, ''),
      text: text.slice(0, 120),
      desc: description.slice(0, 120),
      resourceId: (attributes['resource-id'] ?? '').slice(0, 160),
      clickable,
      editable,
      scrollable,
      checkable,
      checked: attributes.checked === 'true',
      focused,
      bounds: [x1, y1, x2, y2],
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
    })
  }
  return { package: packageName, nodes, truncated: interesting > nodes.length }
}

/**
 * Render parsed nodes as compact, model-readable lines.
 * @param {{ package: string, nodes: Array<Record<string, unknown>>, truncated: boolean }} parsed
 * @param {string} foreground
 * @returns {string}
 */
export function renderUiNodes(parsed, foreground) {
  const lines = [`foreground: ${foreground || 'unknown'}`, `package: ${parsed.package || 'unknown'}`]
  for (const node of parsed.nodes) {
    const flags = [
      node.clickable ? 'clickable' : '',
      node.editable ? 'editable' : '',
      node.scrollable ? 'scrollable' : '',
      node.checkable ? `checkable${node.checked ? '(checked)' : ''}` : '',
      node.focused ? 'focused' : '',
    ].filter(Boolean).join(',')
    const label = [node.text && `"${node.text}"`, node.desc && `desc="${node.desc}"`, node.resourceId && `id=${node.resourceId}`]
      .filter(Boolean).join(' ')
    lines.push(`${node.id} ${node.class} ${label} @[${node.bounds.join(',')}] center=(${node.center.join(',')})${flags ? ` [${flags}]` : ''}`)
  }
  if (parsed.truncated) lines.push(`(truncated: more nodes omitted; raise config.maxNodes or use android_ui with a smaller scope)`)
  return lines.join('\n')
}

/**
 * Normalize raw accessibility nodes sent by an APP device into the same
 * compact shape produced by parseUiHierarchy. The device is untrusted for
 * bounds and types, so every field is validated again here.
 * @param {unknown} input
 * @param {number} maxNodes
 * @returns {{ package: string, nodes: Array<Record<string, unknown>>, truncated: boolean }}
 */
export function normalizeAppUiTree(input, maxNodes) {
  const limit = Math.max(1, Math.min(300, Math.floor(Number(maxNodes) || 120)))
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const rawNodes = Array.isArray(source.nodes) ? source.nodes : []
  const nodes = []
  let interesting = 0
  for (const raw of rawNodes) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const bounds = Array.isArray(raw.bounds) && raw.bounds.length === 4
      ? raw.bounds
      : null
    if (bounds === null || bounds.some(value => typeof value !== 'number' || !Number.isFinite(value))) continue
    const [x1, y1, x2, y2] = bounds
    if (x2 - x1 < 8 || y2 - y1 < 8) continue
    const text = typeof raw.text === 'string' ? raw.text.slice(0, 120) : ''
    const description = typeof raw.desc === 'string' ? raw.desc.slice(0, 120) : ''
    const className = typeof raw.class === 'string' ? raw.class : ''
    const clickable = raw.clickable === true
    const scrollable = raw.scrollable === true
    const checkable = raw.checkable === true
    const editable = raw.editable === true
      || /EditText|AutoCompleteTextView|SearchAutoComplete/i.test(className)
    const focused = raw.focused === true
    if (!(clickable || editable || scrollable || checkable || text !== '' || description !== '')) continue
    interesting += 1
    if (nodes.length >= limit) continue
    nodes.push({
      id: `n${nodes.length + 1}`,
      class: className.replace(/^android\.widget\./, ''),
      text,
      desc: description,
      resourceId: (typeof raw.resourceId === 'string' ? raw.resourceId : '').slice(0, 160),
      clickable,
      editable,
      scrollable,
      checkable,
      checked: raw.checked === true,
      focused,
      bounds: [x1, y1, x2, y2],
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
    })
  }
  return {
    package: typeof source.package === 'string' ? source.package : '',
    nodes,
    truncated: source.truncated === true || interesting > nodes.length,
  }
}

/** Owns connection state and every device operation for one phone. */
export class AndroidController {
  /**
   * @param {{ stateDir: string, config?: Partial<typeof DEFAULT_CONFIG>, logger?: object, adbPathSetting?: string, ffmpegPathSetting?: string }} options
   */
  constructor(options) {
    this.stateDir = options.stateDir
    this.logger = options.logger
    this.config = { ...DEFAULT_CONFIG, ...options.config }
    /** User fallback in config.json / constructor config, below settings and env. */
    this.adbPathBase = normalizeExecutablePath(this.config.adbPath)
    this.ffmpegPathBase = normalizeExecutablePath(this.config.ffmpegPath)
    /** Values from the DSH plugin settings panel; empty falls back to env. */
    this.adbPathSetting = normalizeExecutablePath(options.adbPathSetting)
    this.ffmpegPathSetting = normalizeExecutablePath(options.ffmpegPathSetting)
    if (process.env.DSH_ANDROID_SERIAL) this.config.serial = process.env.DSH_ANDROID_SERIAL
    if (process.env.DSH_ANDROID_TRANSPORT) this.config.transport = process.env.DSH_ANDROID_TRANSPORT
    this.#syncExecutablePaths()
    this.adb = new Adb({ adbPath: this.config.adbPath, logger: this.logger })
    /**
     * Optional AppDeviceManager, attached by the Host plugin once the paired
     * device plane is available. Null keeps every legacy adb-only test intact.
     */
    this.appDevices = null
    /** Optional AppNotificationCenter attached by the Host plugin. */
    this.appNotifications = null
    /**
     * `endpoints` maps a phone identity (`ro.serialno`) to the LAN endpoint its
     * wireless transport was last seen on, so several phones each keep their own
     * endpoint and an adb-server restart can restore all of them.
     * @type {{ endpoint?: string, endpoints?: Record<string, string>, serial?: string, updatedAt?: string }}
     */
    this.state = {}
    /** @type {Map<string, { at: number, identity?: string }>} */
    this.identityCache = new Map()
    /** One in-flight tcpip fallback at a time: it restarts the phone's adbd. */
    this.wirelessFallbackTask = { running: false, at: 0 }
    /** @type {Map<string, { running: boolean, at: number }>} per-identity restore attempts */
    this.restoreTasks = new Map()
    /** @type {Map<string, number>} identities whose remembered endpoint answered as another phone */
    this.restoreMismatch = new Map()
    /** Last screenshot coordinate spaces, keyed by agent id. */
    this.shotSpaces = new Map()
    this.queue = Promise.resolve()
    this.ready = this.#load()
  }

  /** Recompute effective executable paths: settings > environment > config file > default. */
  #syncExecutablePaths() {
    this.config.adbPath = resolveExecutablePath(this.adbPathSetting, 'DSH_ANDROID_ADB', this.adbPathBase || 'adb')
    this.config.ffmpegPath = resolveExecutablePath(this.ffmpegPathSetting, 'DSH_FFMPEG', this.ffmpegPathBase || 'ffmpeg')
    if (this.adb) this.adb.adbPath = this.config.adbPath
  }

  /**
   * Apply the plugin settings panel values (empty clears the override).
   * @param {{ adbPath?: string, ffmpegPath?: string }} settings
   */
  setExecutableSettings(settings = {}) {
    if (Object.hasOwn(settings, 'adbPath')) this.adbPathSetting = normalizeExecutablePath(settings.adbPath)
    if (Object.hasOwn(settings, 'ffmpegPath')) this.ffmpegPathSetting = normalizeExecutablePath(settings.ffmpegPath)
    this.#syncExecutablePaths()
  }

  async #load() {
    await mkdir(this.stateDir, { recursive: true })
    let config = null
    try {
      config = JSON.parse(await readFile(join(this.stateDir, 'config.json'), 'utf8'))
      this.config = { ...this.config, ...config }
    } catch {
      // No config file: defaults apply.
    }
    if (config !== null && typeof config === 'object') {
      if (Object.hasOwn(config, 'adbPath')) this.adbPathBase = normalizeExecutablePath(config.adbPath)
      if (Object.hasOwn(config, 'ffmpegPath')) this.ffmpegPathBase = normalizeExecutablePath(config.ffmpegPath)
    }
    this.#syncExecutablePaths()
    try {
      this.state = JSON.parse(await readFile(join(this.stateDir, 'state.json'), 'utf8'))
    } catch {
      this.state = {}
    }
    if (this.state.endpoint && !isWirelessSerial(this.state.endpoint)) delete this.state.endpoint
    const endpoints = this.state.endpoints
    this.state.endpoints = endpoints !== null && typeof endpoints === 'object' && !Array.isArray(endpoints) ? endpoints : {}
    for (const [identity, endpoint] of Object.entries(this.state.endpoints)) {
      // A phone identity is `ro.serialno`; a `host:port` key means an older build
      // remembered the adb serial because the identity probe had failed.
      if (!isWirelessSerial(endpoint) || isWirelessSerial(identity)) delete this.state.endpoints[identity]
    }
  }

  /**
   * Record the LAN endpoint of one phone. The legacy single `endpoint` field is
   * kept in sync so older readers (and hand-written state files) still work.
   * @param {string} identity `ro.serialno`.
   * @param {string} endpoint `host:port`.
   * @returns {boolean} whether anything changed (the caller persists it).
   */
  #rememberEndpoint(identity, endpoint) {
    if (!identity || !isWirelessSerial(endpoint)) return false
    const endpoints = this.state.endpoints ?? (this.state.endpoints = {})
    const changed = endpoints[identity] !== endpoint || this.state.endpoint !== endpoint
    endpoints[identity] = endpoint
    this.state.endpoint = endpoint
    return changed
  }

  /**
   * @param {string} serial adb serial of a wireless transport.
   * @returns {string|undefined} identity that endpoint is remembered for.
   */
  #identityForSerial(serial) {
    for (const [identity, endpoint] of Object.entries(this.state.endpoints ?? {})) {
      if (endpoint === serial) return identity
    }
    return undefined
  }

  async #saveState() {
    this.state.updatedAt = new Date().toISOString()
    await writeFile(join(this.stateDir, 'state.json'), `${JSON.stringify(this.state, null, 2)}\n`).catch(() => {})
  }

  /**
   * Serialize device mutations: one action owns the phone at a time.
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  exclusive(task) {
    const next = this.queue.then(() => task())
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** @param {unknown} serial */
  #isAppSerial(serial) {
    return typeof serial === 'string' && serial.startsWith('app:')
  }

  /** @param {string} serial */
  #appId(serial) {
    return serial.slice(4)
  }

  #requireAppManager() {
    if (!this.appDevices) {
      throw new Error('APP connection mode is unavailable: the paired-device plane is not active on this Host')
    }
    return this.appDevices
  }

  /** @param {string} serial @param {string} feature */
  #requireAdb(serial, feature) {
    if (this.#isAppSerial(serial)) {
      throw new Error(`${feature} is not supported in APP connection mode yet. Select an adb transport or use a supported APP operation.`)
    }
  }

  /**
   * @param {string} serial
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes?: string[], timeoutMs?: number }} [options]
   */
  #appRequest(serial, method, params, options) {
    const manager = this.#requireAppManager()
    return manager.request(this.#appId(serial), method, params, options)
  }

  /**
   * @param {string} serial
   * @param {string} capability
   */
  #appSupports(serial, capability) {
    return this.appCapability(serial, capability).available
  }

  /**
   * Availability of one named APP-mode capability including effective scopes
   * and helper-reported backend reasons.
   * @param {string} serial
   * @param {string} capability
   */
  appCapability(serial, capability) {
    if (!this.#isAppSerial(serial)) {
      return { available: true, reason: null, text: '', backend: null }
    }
    const device = this.appDevices?.find(this.#appId(serial))
    return evaluateCapability(deviceSnapshot(device), capability)
  }

  /**
   * Replace the focused field through the helper's accessibility backend.
   * Requires both observe (read) and input (write) capabilities where noted.
   * @param {string} serial
   * @param {string} text
   * @param {{ selectionStart?: number, selectionEnd?: number }} [options]
   */
  async appSetFocusedText(serial, text, options = {}) {
    if (!this.#isAppSerial(serial)) throw new Error('appSetFocusedText is only used for APP devices')
    const params = { text }
    if (Number.isInteger(options.selectionStart) && Number.isInteger(options.selectionEnd)) {
      params.selectionStart = options.selectionStart
      params.selectionEnd = options.selectionEnd
    }
    return this.#appRequest(serial, 'ui.field.setText', params, {
      scopes: ['input'],
      timeoutMs: 20_000,
    })
  }

  /** Send the focused field's IME action through accessibility. */
  async appImeAction(serial) {
    if (!this.#isAppSerial(serial)) throw new Error('appImeAction is only used for APP devices')
    return this.#appRequest(serial, 'ui.field.imeAction', {}, {
      scopes: ['input'],
      timeoutMs: 12_000,
    })
  }

  /** @param {string} serial @param {string} command @param {{ timeoutMs?: number }} [options] */
  async shell(serial, command, options = {}) {
    this.#requireAdb(serial, 'Generic shell access through the adb path')
    const result = await this.adb.run(['-s', serial, 'shell', command], {
      timeoutMs: options.timeoutMs ?? 25_000,
    })
    if (result.code !== 0) {
      const detail = result.stderr || result.stdout.toString('utf8').trim()
      if (result.aborted) throw new Error('adb shell aborted')
      throw new Error(`adb shell failed${result.timedOut ? ' (timed out)' : ''}: ${detail || `exit ${result.code}`}`)
    }
    return result.stdout.toString('utf8').replace(/\r\n/g, '\n').trim()
  }

  /**
   * Raw shell used by the model-facing escape hatch. ADB keeps its existing
   * path; APP devices require the `shell` grant and run through Shizuku.
   * @param {string} serial
   * @param {string} command
   * @param {{ timeoutMs?: number }} [options]
   */
  async rawShell(serial, command, options = {}) {
    if (!this.#isAppSerial(serial)) return this.shell(serial, command, options)
    const timeoutMs = options.timeoutMs ?? 25_000
    const result = await this.#appRequest(serial, 'shell.exec', { command, timeoutMs }, {
      scopes: ['shell'],
      timeoutMs: timeoutMs + 2_000,
    })
    if (result?.timedOut === true) throw new Error('device shell timed out')
    if (result?.code !== 0) {
      const detail = String(result?.output ?? '').trim()
      throw new Error(`device shell failed: ${detail || `exit ${result?.code}`}`)
    }
    return String(result?.output ?? '').replace(/\r\n/g, '\n').trim()
  }

  /** @param {string} serial @param {number} x @param {number} y */
  async inputTap(serial, x, y) {
    if (!this.#isAppSerial(serial)) return this.shell(serial, `input tap ${x} ${y}`)
    await this.#appRequest(serial, 'input.tap', { x, y }, { scopes: ['input'], timeoutMs: 12_000 })
  }

  /**
   * @param {string} serial
   * @param {number} fromX @param {number} fromY @param {number} toX @param {number} toY
   * @param {number} durationMs
   */
  async inputSwipe(serial, fromX, fromY, toX, toY, durationMs) {
    if (!this.#isAppSerial(serial)) {
      return this.shell(serial, `input swipe ${fromX} ${fromY} ${toX} ${toY} ${durationMs}`)
    }
    await this.#appRequest(serial, 'input.swipe', { fromX, fromY, toX, toY, durationMs }, {
      scopes: ['input'],
      timeoutMs: Math.max(12_000, durationMs + 5_000),
    })
  }

  /** @param {string} serial @param {number} code @param {number} repeat */
  async inputKey(serial, code, repeat) {
    if (!this.#isAppSerial(serial)) {
      return this.shell(serial, `input keyevent ${Array.from({ length: repeat }, () => code).join(' ')}`)
    }
    const globalAction = code === 4 ? 'back' : code === 3 ? 'home' : code === 187 ? 'recents' : null
    if (globalAction !== null && this.#appSupports(serial, 'input.global')) {
      for (let index = 0; index < repeat; index += 1) {
        await this.#appRequest(serial, 'input.global', { action: globalAction }, {
          scopes: ['input'],
          timeoutMs: 12_000,
        })
      }
      return
    }
    const volume = code === 24 ? 'up' : code === 25 ? 'down' : code === 164 ? 'toggle' : null
    if (volume !== null && this.#appSupports(serial, 'input.volume')) {
      for (let index = 0; index < repeat; index += 1) {
        await this.#appRequest(serial, 'input.volume', { stream: 'media', direction: volume }, {
          scopes: ['input'],
          timeoutMs: 12_000,
        })
      }
      return
    }
    if (this.#appSupports(serial, 'input.key.repeat')) {
      await this.#appRequest(serial, 'input.key', { keycode: code, repeat }, {
        scopes: ['input'],
        timeoutMs: Math.max(12_000, 12_000 + repeat * 200),
      })
      return
    }
    for (let index = 0; index < repeat; index += 1) {
      await this.#appRequest(serial, 'input.key', { keycode: code }, { scopes: ['input'], timeoutMs: 12_000 })
    }
  }

  /**
   * Best-effort shell: returns the failure instead of throwing. Some ROMs kill
   * otherwise harmless commands (for example `svc power stayon`), and the
   * caller must report that instead of failing the whole tool call.
   * @param {string} serial @param {string} command
   * @returns {Promise<{ ok: boolean, output: string }>}
   */
  async tryShell(serial, command) {
    try {
      return { ok: true, output: await this.shell(serial, command) }
    } catch (error) {
      return { ok: false, output: String(error?.message ?? error) }
    }
  }

  /**
   * Text currently inside the focused editable field (via the UI dump).
   * @param {string} serial
   * @param {{ allowFocusedFallback?: boolean }} [options]
   * @returns {Promise<{ found: boolean, text: string, masked: boolean, class: string, fieldKey: string, error?: string }>}
   */
  async focusedFieldText(serial, options = {}) {
    if (this.#isAppSerial(serial)) {
      if (!this.#appSupports(serial, 'ui.field')) {
        const capability = this.appCapability(serial, 'ui.field')
        return {
          found: false,
          text: '',
          masked: false,
          class: '',
          fieldKey: '',
          error: `APP 模式无法读取输入框：${capability.text}`,
        }
      }
      try {
        const result = await this.#appRequest(serial, 'ui.field', {}, {
          scopes: ['observe'],
          timeoutMs: 12_000,
        })
        const nodeClass = typeof result?.className === 'string'
          ? result.className.replace(/^android\.widget\./, '')
          : ''
        if (result?.found !== true) {
          return {
            found: false,
            text: '',
            masked: result?.masked === true,
            class: nodeClass,
            fieldKey: typeof result?.fieldKey === 'string' ? result.fieldKey : '',
          }
        }
        return {
          found: true,
          text: typeof result.text === 'string' ? result.text : '',
          masked: result.masked === true,
          class: nodeClass,
          fieldKey: typeof result.fieldKey === 'string' ? result.fieldKey : '',
          editable: result.editable === true,
          selectionStart: typeof result.selectionStart === 'number' ? result.selectionStart : -1,
          selectionEnd: typeof result.selectionEnd === 'number' ? result.selectionEnd : -1,
          packageName: typeof result.packageName === 'string' ? result.packageName : '',
          ...(typeof result.hint === 'string' && result.hint !== '' ? { hint: result.hint } : {}),
        }
      } catch (error) {
        return {
          found: false,
          text: '',
          masked: false,
          class: '',
          fieldKey: '',
          error: String(error?.message ?? error),
        }
      }
    }
    this.#requireAdb(serial, 'Focused-field reading')
    // Read the raw XML: the parsed UI nodes truncate text to 120 characters.
    const path = '/data/local/tmp/dsh-field.xml'
    let dumped = ''
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // uiautomator spawns a heavyweight process; on low-memory devices/ROMs
      // it can be killed. Treat that as a failed read, not as a hard error,
      // so the panel can still fall back to compatibility input.
      dumped = await this.shell(serial, `uiautomator dump ${path} 2>&1`).catch(() => '')
      if (/dumped to/i.test(dumped)) break
      await sleep(350)
    }
    if (!/dumped to/i.test(dumped)) {
      return { found: false, text: '', masked: false, class: '', fieldKey: '', error: 'uiautomator dump failed' }
    }
    let stdout
    try {
      ({ stdout } = await this.adb.must(['-s', serial, 'exec-out', 'cat', path], { timeoutMs: 20_000, maxBytes: 32 * 1024 * 1024 }))
    } catch {
      return { found: false, text: '', masked: false, class: '', fieldKey: '', error: 'field dump unreadable' }
    }
    const xml = stdout.toString('utf8')
    const focused = []
    for (const match of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
      const attributes = {}
      for (const attribute of match[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attributes[attribute[1]] = xmlDecode(attribute[2])
      if (attributes.focused !== 'true') continue
      focused.push(attributes)
    }
    const editableClass = /EditText|AutoCompleteTextView|SearchAutoComplete|TextInputEditText/i
    const node = focused.find(attributes => editableClass.test(attributes.class ?? '') || attributes.editable === 'true')
      // Compose/WebView/custom editors may use a generic class; when the IME
      // says an editor is connected, fall back to the focused non-password node.
      ?? (options.allowFocusedFallback === true
        ? focused.find(attributes => attributes.password !== 'true')
        : undefined)
    if (node === undefined) return { found: false, text: '', masked: false, class: '', fieldKey: '' }
    const text = node.text ?? ''
    const masked = node.password === 'true' || (text !== '' && /^[•·*]+$/.test(text))
    const fieldKey = [node.package, node['resource-id'], node.class, node.bounds]
      .filter(value => typeof value === 'string' && value !== '')
      .join('|')
    return {
      found: true,
      text,
      masked,
      class: (node.class ?? '').replace(/^android\.widget\./, ''),
      fieldKey,
    }
  }

  /**
   * Read the current IME editor state through the paired APP device.
   * @param {string} serial
   * @returns {Promise<Record<string, unknown>>}
   */
  async appImeState(serial) {
    if (!this.#isAppSerial(serial)) throw new Error('appImeState is only used for APP devices')
    const imeGet = this.appCapability(serial, 'ime.get')
    if (!imeGet.available) {
      throw new Error(`APP 模式无法读取输入法状态：${imeGet.text}`)
    }
    const result = await this.#appRequest(serial, 'ime.get', {}, {
      // The device allows ime.get with either observe or input; the helper
      // enforces that choice itself with requireAnyScope.
      scopes: [],
      timeoutMs: 15_000,
    })
    const intValue = value => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0)
    return {
      shown: result?.shown === true,
      editable: result?.editable === true,
      inputType: intValue(result?.inputType),
      imeOptions: intValue(result?.imeOptions),
      action: intValue(result?.action),
      confirmable: result?.confirmable === true,
      multiline: result?.multiline === true,
      view: typeof result?.view === 'string' ? result.view : '',
      ime: typeof result?.ime === 'string' ? result.ime : '',
      fieldId: typeof result?.fieldId === 'string' ? result.fieldId : '',
      fieldName: typeof result?.fieldName === 'string' ? result.fieldName : '',
    }
  }

  /**
   * Switch or restore the phone IME through the paired APP device.
   * @param {string} serial
   * @param {'use-adb-keyboard'|'restore-adb-keyboard'} action
   */
  async appImeSet(serial, action) {
    if (!this.#isAppSerial(serial)) throw new Error('appImeSet is only used for APP devices')
    const imeSetCapability = this.appCapability(serial, 'ime.set')
    if (!imeSetCapability.available) {
      throw new Error(`APP 模式无法切换 ADBKeyboard：${imeSetCapability.text}`)
    }
    if (action !== 'use-adb-keyboard' && action !== 'restore-adb-keyboard') {
      throw new Error('invalid IME action')
    }
    const result = await this.#appRequest(serial, 'ime.set', { action }, {
      scopes: ['input'],
      timeoutMs: 20_000,
    })
    const output = result !== null && typeof result === 'object' ? { ...result } : {}
    if (output.ok !== true) output.ok = true
    if (typeof output.action !== 'string') output.action = action
    return output
  }

  /**
   * Query the helper app's native location provider. The helper reads its own
   * Android LocationManager with the phone runtime location permission; no
   * shell command or Shizuku operation is involved.
   * @param {string} serial
   * @param {{ fresh?: boolean, timeoutMs?: number }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  async appLocation(serial, options = {}) {
    if (!this.#isAppSerial(serial)) throw new Error('appLocation is only used for APP devices')
    const requested = Number(options.timeoutMs)
    const timeoutMs = Number.isFinite(requested) && requested > 0
      ? Math.max(1_000, Math.min(30_000, Math.round(requested)))
      : 10_000
    return this.#appRequest(serial, 'location.get', {
      fresh: options.fresh === true,
      timeoutMs,
    }, {
      scopes: ['location'],
      timeoutMs: timeoutMs + 8_000,
    })
  }

  /**
   * Push a notification through the helper app's native notification backend.
   * Only paired APP devices are supported; the helper checks the notify scope
   * and Android notification permission again on the device.
   * @param {string} serial
   * @param {{ title?: string, text: string }} options
   * @returns {Promise<Record<string, unknown>>}
   */
  async appNotify(serial, options = {}) {
    if (!this.#isAppSerial(serial)) {
      throw new Error('android_notify is only supported for paired APP devices; adb mode is not supported')
    }
    const message = normalizeNotificationInput(options)
    const capability = this.appCapability(serial, NOTIFY_CAPABILITY)
    if (!capability.available) {
      throw new Error(`APP 模式无法推送通知：${capability.text}`)
    }
    let raw
    try {
      raw = await this.#appRequest(serial, NOTIFY_CAPABILITY, message, {
        scopes: [NOTIFY_SCOPE],
        timeoutMs: 12_000,
      })
    } catch (error) {
      const code = error?.code
      if (code === 'notification-permission-required') {
        throw new Error(
          'Notification permission is not granted to the helper app. Open the DSH helper app on the phone, '
          + 'allow notifications, and retry.',
        )
      }
      if (code === 'missing-scope' || code === 'scope-denied') {
        throw new Error(
          'The phone did not accept the "notify" capability. Re-pair with the helper app and enable Notifications, then retry.',
        )
      }
      if (code === 'timeout') {
        throw new Error('The phone did not answer the notification request in time. Check the helper connection and retry.')
      }
      throw new Error(`notification request failed: ${String(error?.message ?? error)}`)
    }
    if (raw?.ok !== true) throw new Error('notification request returned an invalid result')
    return {
      ok: true,
      posted: true,
      serial,
      notificationId: typeof raw.id === 'string' ? raw.id : null,
      title: message.title,
      text: message.text,
    }
  }

  /** @param {string} serial @param {unknown} method */
  #requireNotificationCapability(serial) {
    const capability = this.appCapability(serial, NOTIFICATIONS_CAPABILITY)
    if (!capability.available) {
      throw new Error(`APP 模式无法读取通知：${capability.text}`)
    }
  }

  /**
   * Human-readable identity of a paired APP device.
   * @param {string} serial
   */
  appDeviceInfo(serial) {
    if (!this.#isAppSerial(serial)) return null
    const device = this.appDevices?.find(this.#appId(serial))
    if (device === undefined) return null
    return {
      id: device.deviceId,
      serial: device.serial,
      name: device.name,
      model: device.model,
      manufacturer: device.manufacturer,
      androidVersion: device.androidVersion,
      appVersion: device.appVersion,
      online: device.online === true,
    }
  }

  /** @param {string} serial */
  #requireNotificationManager(serial) {
    if (!this.#isAppSerial(serial)) {
      throw new Error('notification reading is only supported for paired APP devices; adb mode is not supported')
    }
    const center = this.appNotifications
    if (!center) {
      throw new Error('APP notification reading is unavailable: the paired-device plane is not active on this Host')
    }
    return { center, deviceId: this.#appId(serial) }
  }

  /**
   * Read the Host's transient recent-notification buffer.
   * @param {string} serial
   * @param {{ packages?: string[], includeOngoing?: boolean, limit?: number }} [options]
   */
  appNotificationsList(serial, options = {}) {
    this.#requireNotificationCapability(serial)
    const { center, deviceId } = this.#requireNotificationManager(serial)
    return {
      ok: true,
      source: 'buffer',
      serial,
      deviceInfo: this.appDeviceInfo(serial),
      items: center.list(deviceId, options),
    }
  }

  /**
   * Query currently active notifications from the phone.
   * @param {string} serial
   * @param {{ packages?: string[], includeOngoing?: boolean, limit?: number }} [options]
   */
  async appNotificationsActive(serial, options = {}) {
    this.#requireNotificationCapability(serial)
    if (!this.#isAppSerial(serial)) {
      throw new Error('notification reading is only supported for paired APP devices; adb mode is not supported')
    }
    const params = {
      includeOngoing: options.includeOngoing === true,
    }
    if (Array.isArray(options.packages) && options.packages.length > 0) {
      params.packages = options.packages
    }
    let raw
    try {
      raw = await this.#appRequest(serial, NOTIFICATIONS_LIST_METHOD, params, {
        scopes: [NOTIFICATIONS_SCOPE],
        timeoutMs: 15_000,
      })
    } catch (error) {
      const code = error?.code
      if (code === 'notification-access-required') {
        throw new Error(
          'Notification access is not granted to the helper app. Open the DSH helper app on the phone, '
          + 'enable notification access in system settings, and retry.',
        )
      }
      if (code === 'missing-scope' || code === 'scope-denied') {
        throw new Error(
          'The phone did not accept the "notifications" capability. Re-pair with the helper app and enable notification reading, then retry.',
        )
      }
      if (code === 'timeout') {
        throw new Error('The phone did not answer the notification request in time. Check the helper connection and retry.')
      }
      throw new Error(`notification read failed: ${String(error?.message ?? error)}`)
    }
    if (!Array.isArray(raw?.items)) throw new Error('notification read returned an invalid result')
    const items = []
    for (const entry of raw.items) {
      const item = normalizeNotificationItem(entry)
      if (item !== null) items.push(item)
    }
    const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(100, options.limit)) : 20
    return {
      ok: true,
      source: 'active',
      serial,
      deviceInfo: this.appDeviceInfo(serial),
      items: items.slice(0, limit),
    }
  }

  /**
   * Fetch one bounded notification image (small icon, large icon or picture)
   * for a notification that is still in the phone's active shade.
   * @param {string} serial
   * @param {{ id: string, kind: string }} options
   */
  async appNotificationImage(serial, options = {}) {
    this.#requireNotificationCapability(serial)
    if (!this.#isAppSerial(serial)) {
      throw new Error('notification image reading is only supported for paired APP devices; adb mode is not supported')
    }
    const id = options.id
    const kind = options.kind
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('notification id is invalid')
    if (typeof kind !== 'string' || !NOTIFICATION_IMAGE_KINDS.includes(kind)) {
      throw new Error('notification image kind is invalid')
    }
    let raw
    try {
      raw = await this.#appRequest(serial, 'notifications.image', { id, kind }, {
        scopes: [NOTIFICATIONS_SCOPE],
        timeoutMs: 15_000,
      })
    } catch (error) {
      const code = error?.code
      if (code === 'notification-access-required') {
        throw new Error(
          'Notification access is not granted to the helper app. Open the DSH helper app on the phone, '
          + 'enable notification access in system settings, and retry.',
        )
      }
      if (code === 'image-unavailable') {
        throw new Error('The notification image is unavailable; the notification may have been removed or it has no such image.')
      }
      if (code === 'missing-scope' || code === 'scope-denied') {
        throw new Error(
          'The phone did not accept the "notifications" capability. Re-pair with the helper app and enable notification reading, then retry.',
        )
      }
      if (code === 'timeout') {
        throw new Error('The phone did not answer the notification image request in time. Check the helper connection and retry.')
      }
      throw new Error(`notification image read failed: ${String(error?.message ?? error)}`)
    }
    const data = raw?.binaryData
    if (!Buffer.isBuffer(data) || data.length < 8 || data.length > 512 * 1024) {
      throw new Error('notification image result is invalid or too large')
    }
    const mediaType = raw.mediaType
    const validPng = mediaType === 'image/png'
      && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    const validJpeg = mediaType === 'image/jpeg' && data[0] === 0xff && data[1] === 0xd8
    if (!validPng && !validJpeg) throw new Error('notification image media type is invalid')
    const width = Number(raw.width)
    const height = Number(raw.height)
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new Error('notification image dimensions are invalid')
    }
    return {
      id,
      kind,
      mediaType,
      width,
      height,
      bytes: data.length,
      data,
    }
  }

  /** @param {string} serial */
  appNotificationRules(serial) {
    const { center, deviceId } = this.#requireNotificationManager(serial)
    return center.listRules().filter(rule => rule.deviceId === deviceId)
  }

  /** @param {string} serial @param {Record<string, unknown>} input */
  appNotificationRuleCreate(serial, input) {
    this.#requireNotificationCapability(serial)
    const { center, deviceId } = this.#requireNotificationManager(serial)
    return center.createRule({ ...input, deviceId })
  }

  /** @param {string} serial @param {string} ruleId */
  appNotificationRuleDelete(serial, ruleId) {
    const { center, deviceId } = this.#requireNotificationManager(serial)
    const rule = center.listRules().find(entry => entry.id === ruleId)
    if (rule === undefined || rule.deviceId !== deviceId) return false
    return center.deleteRule(ruleId)
  }

  /**
   * Whether the focused window sets FLAG_SECURE (screen capture shows black).
   * @param {string} serial
   * @returns {Promise<{ secure: boolean, window: string }>}
   */
  async secureWindow(serial) {
    const { secure, window } = await this.windowInfo(serial)
    return { secure, window }
  }

  /**
   * Read the foreground app and FLAG_SECURE state from one window dump.
   * @param {string} serial
   * @returns {Promise<{ foreground: string, secure: boolean, window: string }>}
   */
  async windowInfo(serial) {
    this.#requireAdb(serial, 'Window inspection')
    return parseWindowInfo(await this.shell(serial, 'dumpsys window'))
  }

  /**
   * The phone's own build serial, used to group its USB and Wi-Fi transports.
   * Falls back to the adb serial when the probe fails or the device is offline.
   * @param {string} serial
   * @returns {Promise<string>}
   */
  async #deviceIdentity(serial) {
    return (await this.#probeIdentity(serial)) ?? serial
  }

  /**
   * The identity probe without the serial fallback: `undefined` means "unknown"
   * (offline device or a ROM that hides ro.serialno), which is different from
   * "this endpoint belongs to another phone".
   * @param {string} serial
   * @returns {Promise<string|undefined>}
   */
  async #probeIdentity(serial) {
    const cached = this.identityCache.get(serial)
    if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.identity
    const probe = await this.tryShell(serial, 'getprop ro.serialno')
    const value = probe.output.trim()
    // Only cache a positive answer: a device that is still waking up must not be
    // remembered as "unknown identity" for the next minute.
    if (!probe.ok || value === '') return undefined
    this.identityCache.set(serial, { at: Date.now(), identity: value })
    return value
  }

  /**
   * One entry per physical device, each carrying its USB / Wi-Fi transports.
   * @returns {Promise<Array<{ id: string, model: string, name?: string, kind?: string, active: string|null, transports: Array<{ serial: string, transport: 'usb'|'wifi'|'app', state: string, model: string, product: string, active: boolean, name?: string }> }>>}
   */
  async listDeviceGroups() {
    await this.ready
    const devices = await this.adb.devices()
    const picked = this.pick(devices)
    const activeSerial = this.state.serial !== undefined && this.state.serial !== null
      && devices.some(device => device.serial === this.state.serial && device.state === 'device')
      ? this.state.serial
      : (picked?.serial ?? null)
    /** @type {Map<string, any>} */
    const groups = new Map()
    for (const device of devices) {
      const identity = device.state === 'device' ? await this.#deviceIdentity(device.serial) : device.serial
      const detail = device.detail ?? {}
      let group = groups.get(identity)
      if (group === undefined) {
        group = { id: identity, model: '', active: null, transports: [] }
        groups.set(identity, group)
      }
      group.transports.push({
        serial: device.serial,
        transport: device.transport,
        state: device.state,
        model: detail.model ?? '',
        product: detail.product ?? '',
        active: device.serial === activeSerial,
      })
      if (group.model === '' && detail.model) group.model = detail.model
      if (device.serial === activeSerial) group.active = device.serial
    }
    for (const group of groups.values()) {
      group.transports.sort((left, right) => (left.transport === right.transport ? 0 : left.transport === 'usb' ? -1 : 1))
      if (group.active === null) group.active = group.transports.find(entry => entry.state === 'device')?.serial ?? null
    }
    const appDevices = this.appDevices?.list() ?? []
    const selectedApp = this.state.appDeviceId
      ? appDevices.find(device => device.deviceId === this.state.appDeviceId)
      : undefined
    if (selectedApp !== undefined) {
      // The selected APP device owns the active slot; adb transports remain
      // available as explicit choices but none is active implicitly.
      for (const group of groups.values()) {
        group.active = null
        for (const transport of group.transports) transport.active = false
      }
    }
    for (const device of appDevices) {
      const active = selectedApp !== undefined && selectedApp.deviceId === device.deviceId
      groups.set(device.serial, {
        id: device.serial,
        name: device.name,
        model: device.model,
        active: active ? device.serial : null,
        kind: 'app',
        transports: [{
          serial: device.serial,
          transport: 'app',
          state: device.online ? 'device' : 'offline',
          model: device.model,
          product: device.manufacturer,
          active,
          online: device.online,
          name: device.name,
          scopes: device.scopes,
          capabilities: device.capabilities,
        }],
      })
    }
    return [...groups.values()]
  }

  /**
   * Pin one transport as the active device.
   * @param {string} serial
   */
  async selectDevice(serial) {
    await this.ready
    if (this.#isAppSerial(serial)) {
      const manager = this.#requireAppManager()
      const device = manager.find(this.#appId(serial))
      if (device === undefined) throw new Error(`APP 设备 ${serial} 未配对或已被 DSH 撤销`)
      if (!device.online) throw new Error(`APP 设备 ${device.name} 当前离线，请先在手机上启用常驻服务`)
      this.state.appDeviceId = device.deviceId
      await this.#saveState()
      return {
        serial: device.serial,
        state: 'device',
        transport: 'app',
        detail: { model: device.model, product: device.model, device: device.model },
      }
    }
    const devices = await this.adb.devices()
    const target = devices.find(device => device.serial === serial)
    if (target === undefined) throw new Error(`设备 ${serial} 当前未连接`)
    if (target.state !== 'device') throw new Error(`设备 ${serial} 状态为 ${target.state}，无法使用`)
    delete this.state.appDeviceId
    this.state.serial = serial
    if (target.transport === 'wifi') {
      // Only a probed `ro.serialno` is a safe map key; the adb serial is not.
      const identity = await this.#probeIdentity(serial)
      if (identity !== undefined) this.#rememberEndpoint(identity, serial)
    }
    this.identityCache.delete(serial)
    await this.#saveState()
    return target
  }

  /** @returns {Promise<Array<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }>>} */
  listDevices() {
    return this.adb.devices()
  }

  /**
   * @param {Array<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }>} devices
   * @returns {{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }|undefined}
   */
  pick(devices) {
    const usable = devices.filter(device => device.state === 'device')
    if (usable.length === 0) return undefined
    const usb = usable.filter(device => device.transport === 'usb')
    const wifi = usable.filter(device => device.transport === 'wifi')
    const preferred = this.config.transport === 'usb'
      ? usb
      : this.config.transport === 'wifi' ? wifi : [...usb, ...wifi]
    if (preferred.length === 0) return undefined
    const configured = this.config.serial.trim()
    if (configured !== '') {
      const exact = preferred.find(device => device.serial === configured)
      if (exact) return exact
    }
    // The last selected transport wins (USB serial or ip:port both work).
    const remembered = this.state.serial
    if (remembered) {
      const match = preferred.find(device => device.serial === remembered)
      if (match) return match
    }
    return preferred[0]
  }

  /**
   * Resolve a usable device, reconnecting over Wi-Fi when allowed.
   * @returns {Promise<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }>}
   */
  async resolve() {
    await this.ready
    if (this.state.appDeviceId) {
      const manager = this.#requireAppManager()
      const device = manager.find(this.state.appDeviceId)
      if (device === undefined) {
        throw new Error('The selected APP device is no longer paired or its DSH grant was revoked. Select another device.')
      }
      if (!device.online) {
        throw new Error(`The selected APP device "${device.name}" is offline. Open the helper app and enable its persistent service, then retry.`)
      }
      return {
        serial: device.serial,
        state: 'online',
        transport: 'app',
        appDeviceId: device.deviceId,
        detail: { model: device.model, product: device.model, device: device.model },
      }
    }
    const devices = await this.adb.devices()
    const picked = this.pick(devices)
    if (picked) {
      if (this.state.serial !== picked.serial) {
        this.state.serial = picked.serial
        await this.#saveState()
      }
      if (picked.transport === 'wifi') {
        const identity = await this.#probeIdentity(picked.serial)
        if (identity !== undefined && this.#rememberEndpoint(identity, picked.serial)) await this.#saveState()
      }
      void this.#scheduleWirelessFallback(devices, picked)
      return picked
    }
    const unauthorized = devices.filter(device => device.state === 'unauthorized')
    if (unauthorized.length > 0) {
      throw new Error(
        `Android device ${unauthorized.map(device => device.serial).join(', ')} is unauthorized: unlock the phone and tap "Allow USB debugging" (勾选"始终允许") for this computer, then retry.`,
      )
    }
    if (this.config.autoConnect) {
      const connected = await this.connectWireless()
      if (connected) {
        this.state.serial = connected.serial
        await this.#saveState()
        return connected
      }
    }
    throw new Error(this.#describeMissing(devices))
  }

  /** @param {Array<{ serial: string, state: string }>} devices */
  #describeMissing(devices) {
    const states = devices.length === 0
      ? 'no device is listed by adb'
      : `listed devices are not usable (${devices.map(device => `${device.serial}:${device.state}`).join(', ')})`
    const remembered = Object.values(this.state.endpoints ?? {})
    return [
      `No controllable Android device: ${states}.`,
      'Checks: USB cable connected and "USB debugging" enabled; or the phone on the same Wi-Fi with "Wireless debugging" enabled and paired once.',
      remembered.length > 0 ? `Remembered wireless endpoints: ${remembered.join(', ')}.` : '',
      'Use android_connect with action "list" to inspect transports and mDNS discovery.',
    ].filter(Boolean).join(' ')
  }

  /**
   * Reconnect over Wi-Fi.
   *
   * Candidates, in order: the endpoint remembered for the target phone, the
   * endpoint the caller asked for, the configured endpoint, then mDNS services
   * that carry the target phone's identity. With no target identity every
   * remembered endpoint is tried, but a discovered service is only dialed when
   * its name or TXT record names a phone this plugin already knows — a blind
   * `adb connect` pops an authorization dialog on somebody else's phone.
   *
   * Success means a *wireless* transport came up; a USB device that happens to
   * be connected is never reported as a wireless reconnect.
   * @param {{ identity?: string, serial?: string }} [target]
   * @returns {Promise<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }|undefined>}
   */
  async connectWireless(target = {}) {
    const identity = await this.#resolveTargetIdentity(target)
    /** @type {string[]} */
    const candidates = []
    const push = (endpoint) => {
      if (typeof endpoint !== 'string' || !isWirelessSerial(endpoint) || candidates.includes(endpoint)) return
      candidates.push(endpoint)
    }
    if (identity !== undefined) push(this.state.endpoints?.[identity])
    if (typeof target.serial === 'string') push(target.serial)
    if (identity === undefined) {
      for (const endpoint of Object.values(this.state.endpoints ?? {})) push(endpoint)
      push(this.state.endpoint)
    }
    push(this.config.wifiEndpoint)
    const tried = new Set()
    /** @param {string} endpoint */
    const attempt = async (endpoint) => {
      if (tried.has(endpoint)) return undefined
      tried.add(endpoint)
      const before = new Set((await this.adb.devices()).map(device => device.serial))
      await this.adb.connect(endpoint)
      return this.#confirmWireless(endpoint, identity, before)
    }
    for (const endpoint of candidates) {
      const picked = await attempt(endpoint)
      if (picked) return picked
    }
    const discovered = await this.#discover()
    for (const service of this.#servicesForIdentity(discovered, identity)) {
      const picked = await attempt(service.endpoint)
      if (picked) return picked
    }
    return undefined
  }

  /**
   * The phone a reconnect should target: an explicit identity, the identity the
   * active serial is remembered under, or the USB serial itself (which is
   * usually the same `ro.serialno`, but only when adb can still reach it).
   * @param {{ identity?: string, serial?: string }} target
   * @returns {Promise<string|undefined>}
   */
  async #resolveTargetIdentity(target) {
    if (typeof target.identity === 'string' && target.identity !== '') return target.identity
    const serial = target.serial ?? this.state.serial
    if (typeof serial !== 'string' || serial === '') return undefined
    const known = this.#identityForSerial(serial)
    if (known !== undefined) return known
    if (isWirelessSerial(serial)) return undefined
    return this.#probeIdentity(serial)
  }

  /**
   * Verify one freshly dialed endpoint: it must be usable, and when the target
   * identity is known it must actually be that phone. A stale DHCP lease that
   * now answers for another device is disconnected again, unless it was already
   * connected before this attempt (then it is the user's link, not ours).
   * @param {string} endpoint
   * @param {string|undefined} identity
   * @param {Set<string>} before serials connected before the attempt.
   * @returns {Promise<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }|undefined>}
   */
  async #confirmWireless(endpoint, identity, before) {
    let devices = []
    for (let attempt = 0; attempt < 4; attempt += 1) {
      devices = await this.adb.devices()
      if (devices.some(device => device.serial === endpoint && device.state === 'device')) break
      await sleep(500)
    }
    const target = devices.find(device => device.serial === endpoint && device.state === 'device')
    if (target === undefined) return undefined
    const found = await this.#probeIdentity(endpoint)
    if (identity !== undefined && found !== undefined && found !== identity) {
      if (!before.has(endpoint)) await this.adb.disconnect(endpoint)
      // The address is stale (another phone now answers there): stop dialing it
      // every tick, but keep the entry so a later mDNS match can fix it.
      this.identityCache.delete(endpoint)
      this.restoreMismatch.set(identity, Date.now())
      this.logger?.warn?.(`[android-control] ${endpoint} answers as ${found}, not ${identity}; disconnected`)
      return undefined
    }
    if (found !== undefined) {
      this.restoreMismatch.delete(found)
      if (identity !== undefined) this.restoreMismatch.delete(identity)
      if (this.#rememberEndpoint(found, endpoint)) await this.#saveState()
    }
    return target
  }

  /**
   * mDNS services worth dialing: with a target identity only services that name
   * it; without one, services that name any remembered phone. Only a completely
   * unknown setup (fresh install) falls back to every discovered service.
   * @param {Array<{ name: string, endpoint: string, serial?: string }>} services
   * @param {string|undefined} identity
   * @returns {Array<{ name: string, endpoint: string, serial?: string }>}
   */
  #servicesForIdentity(services, identity) {
    const identities = identity !== undefined ? [identity] : Object.keys(this.state.endpoints ?? {})
    if (identities.length === 0) return services
    return services.filter(service => identities.some(id => service.serial === id || String(service.name ?? '').includes(id)))
  }

  /**
   * Periodic self-healing: when USB is present but no wireless transport is,
   * re-establish one (used after a boot that disabled Wireless debugging).
   * @returns {Promise<void>}
   */
  /**
   * Adopt the wireless transports adb already has: every connected phone is
   * recorded under its own identity, so a fresh install (or a state file from an
   * older version) starts remembering the endpoints that are in use right now.
   * @param {Array<{ serial: string, state: string, transport: 'usb'|'wifi' }>} devices
   * @returns {Promise<void>}
   */
  async #recordConnectedEndpoints(devices) {
    let changed = false
    for (const device of devices) {
      if (device.state !== 'device' || device.transport !== 'wifi') continue
      const identity = await this.#probeIdentity(device.serial)
      if (identity !== undefined && this.#rememberEndpoint(identity, device.serial)) changed = true
    }
    if (changed) await this.#saveState()
  }

  async maintain() {
    await this.ready
    if (!this.config.autoConnect) return
    try {
      const devices = await this.adb.devices()
      await this.#recordConnectedEndpoints(devices)
      const picked = this.pick(devices)
      if (picked) void this.#scheduleWirelessFallback(devices, picked)
      void this.#scheduleWirelessRestore(devices)
    } catch {
      // adb unavailable while the host is idle: the next tick retries.
    }
  }

  /**
   * Make sure *this* USB phone gets a wireless transport again after a boot that
   * disabled it. Other phones' wireless transports are irrelevant: a phone is
   * judged on its own transports, not on the whole device list.
   * Runs in the background so the current tool call is not delayed.
   * @param {Array<{ serial: string, state: string, transport: 'usb'|'wifi' }>} devices
   * @param {{ serial: string, transport: 'usb'|'wifi' }} picked
   * @returns {Promise<void>}
   */
  async #scheduleWirelessFallback(devices, picked) {
    if (this.config.wirelessFallback !== 'tcpip') return
    if (picked === undefined || picked.transport !== 'usb') return
    if (this.wirelessFallbackTask.running) return
    if (Date.now() - this.wirelessFallbackTask.at < 20_000) return
    this.wirelessFallbackTask = { running: true, at: Date.now() }
    try {
      // Never fall back to the adb serial here: remembering an endpoint under a
      // serial instead of `ro.serialno` is what created bogus map entries.
      const identity = await this.#probeIdentity(picked.serial)
      if (identity === undefined) {
        this.logger?.warn?.('[android-control] wireless fallback skipped: ro.serialno is not readable right now')
        return
      }
      if (await this.#hasTransport(devices, 'wifi', identity)) return
      await this.#runTcpipFallback(picked.serial, identity)
    } catch (error) {
      this.logger?.warn?.(`[android-control] wireless fallback skipped: ${String(error?.message ?? error)}`)
    } finally {
      this.wirelessFallbackTask.running = false
    }
  }

  /**
   * Restore phones that vanished completely, which is what an adb-server
   * restart (or a host reboot) looks like from here. Phones still on USB are
   * left to the tcpip fallback; phones that already have a wireless transport
   * are skipped.
   * @param {Array<{ serial: string, state: string, transport: 'usb'|'wifi' }>} devices
   * @returns {Promise<void>}
   */
  async #scheduleWirelessRestore(devices) {
    try {
      for (const [identity, endpoint] of Object.entries(this.state.endpoints ?? {})) {
        if (!isWirelessSerial(endpoint)) continue
        const previous = this.restoreTasks.get(identity)
        if (previous?.running) continue
        if (Date.now() - (previous?.at ?? 0) < 30_000) continue
        // Another phone answered at this address recently: back off instead of
        // dialing it every tick. A mDNS match clears the entry again.
        if (Date.now() - (this.restoreMismatch.get(identity) ?? 0) < 300_000) continue
        if (await this.#hasTransport(devices, 'wifi', identity)) continue
        if (await this.#hasTransport(devices, 'usb', identity)) continue
        this.restoreTasks.set(identity, { running: true, at: Date.now() })
        void this.connectWireless({ identity, serial: endpoint })
          .catch(() => undefined)
          .finally(() => this.restoreTasks.set(identity, { running: false, at: Date.now() }))
      }
    } catch (error) {
      this.logger?.warn?.(`[android-control] wireless restore skipped: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Does this phone already have a usable transport of that kind? The identity
   * of a remembered endpoint is known without a shell round-trip, so the common
   * case (a connected phone) is cheap.
   * @param {Array<{ serial: string, state: string, transport: 'usb'|'wifi' }>} devices
   * @param {'usb'|'wifi'} transport
   * @param {string} identity
   * @returns {Promise<boolean>}
   */
  async #hasTransport(devices, transport, identity) {
    for (const device of devices) {
      if (device.state !== 'device' || device.transport !== transport) continue
      const known = this.#identityForSerial(device.serial)
      if (known !== undefined) {
        if (known === identity) return true
        continue
      }
      if (await this.#deviceIdentity(device.serial) === identity) return true
    }
    return false
  }

  /**
   * `adb tcpip <port>` over USB, then connect to the phone's wlan address.
   * adbd keeps serving USB in practice, so the USB path survives.
   * @param {string} serial
   * @param {string} identity `ro.serialno` of that same phone.
   * @returns {Promise<void>}
   */
  async #runTcpipFallback(serial, identity) {
    const port = Math.max(1024, Math.min(65535, Math.round(this.config.tcpipPort)))
    const fail = async (reason) => {
      this.state.wirelessFallback = { at: new Date().toISOString(), ok: false, reason }
      await this.#saveState()
      this.logger?.warn?.(`[android-control] wireless fallback: ${reason}`)
    }
    try {
      const address = await this.#wlanAddress(serial)
      if (!address) {
        await fail('wlan0 has no IPv4 address (Wi-Fi not joined yet)')
        return
      }
      const restarted = await this.adb.run(['-s', serial, 'tcpip', String(port)], { timeoutMs: 20_000 })
      this.logger?.debug?.(`[android-control] adb tcpip ${port}: ${(restarted.stdout.toString() + restarted.stderr).trim() || `exit ${restarted.code}`}`)
      await sleep(1500)
      const endpoint = `${address}:${port}`
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (attempt === 2) await this.adb.disconnect(endpoint)
        await this.adb.connect(endpoint)
        const devices = await this.adb.devices()
        const wifi = devices.find(device => device.serial === endpoint && device.state === 'device')
        if (wifi) {
          // The address came from this phone's wlan0, but verify the identity
          // anyway so a stale DHCP lease is never remembered for the wrong phone.
          const found = await this.#probeIdentity(endpoint)
          if (found !== undefined && found !== identity) {
            await this.adb.disconnect(endpoint)
            await fail(`${endpoint} answers as ${found}, not ${identity}`)
            return
          }
          this.#rememberEndpoint(identity, endpoint)
          this.restoreMismatch.delete(identity)
          this.state.wirelessFallback = { at: new Date().toISOString(), ok: true, endpoint }
          await this.#saveState()
          this.logger?.info?.(`[android-control] wireless fallback ready: ${endpoint}`)
          return
        }
        await sleep(1500)
      }
      await fail(`could not connect to ${endpoint}`)
    } catch (error) {
      await fail(String(error?.message ?? error))
    }
  }
  /**
   * @param {string} serial
   * @returns {Promise<string|undefined>} IPv4 address of wlan0, retried while Wi-Fi joins after boot.
   */
  async #wlanAddress(serial) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const output = await this.shell(serial, "ip -4 addr show wlan0 2>/dev/null | awk '/inet /{print $2}' | head -1")
        const address = output.trim().split('/')[0]
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return address
      } catch {
        // adbd may still be restarting right after boot
      }
      await sleep(3000)
    }
    return undefined
  }

  /**
   * Record the mirror's first-frame facts for diagnostics.
   * @param {{ encoder: string|null, mediaType: string, width: number, height: number, deviceWidth: number, deviceHeight: number, at: string }} meta
   * @returns {Promise<void>}
   */
  async recordMirrorState(meta) {
    this.state.mirror = meta
    await this.#saveState()
  }

  /**
   * mDNS discovery with a short TTL: while the phone is booting, repeated tool
   * calls must not each pay a five-second browse.
   * @returns {Promise<Array<{ name: string, address: string, port: number, endpoint: string, serial?: string, source?: string }>>}
   */
  async #discover() {
    const now = Date.now()
    if (now - (this.discoveryAt ?? 0) < 10_000) return this.discoveryServices ?? []
    const services = await discoverWireless({ timeoutMs: 5_000, logger: this.logger })
    this.discoveryAt = now
    this.discoveryServices = services
    this.logger?.debug?.(`[android-control] mDNS discovered ${services.length} endpoint(s): ${services.map(service => service.endpoint).join(', ')}`)
    return services
  }

  /** @returns {Promise<{ devices: unknown[], discovered: unknown[], endpoints: Record<string,string>, endpoint?: string }>} */
  async inspect() {
    await this.ready
    const devices = await this.adb.devices()
    const discovered = await discoverWireless({ timeoutMs: 4_000, logger: this.logger })
    return {
      devices: devices.map(device => ({
        serial: device.serial,
        state: device.state,
        transport: device.transport,
        model: device.detail.model ?? null,
        product: device.detail.product ?? null,
        device: device.detail.device ?? null,
        usb: device.detail.usb ?? null,
      })),
      discovered: discovered.map(service => ({
        name: service.name,
        endpoint: service.endpoint,
        source: service.source,
        serial: service.serial ?? null,
      })),
      endpoints: this.state.endpoints ?? {},
      endpoint: this.state.endpoint ?? null,
      appDevices: this.appDevices?.list().map(device => ({
        serial: device.serial,
        name: device.name,
        model: device.model,
        online: device.online,
        scopes: device.scopes,
        capabilities: device.capabilities,
      })) ?? [],
    }
  }

  /**
   * Wake the device and dismiss a non-secure keyguard before an action.
   * @param {string} serial
   * @returns {Promise<void>}
   */
  async ensureAwake(serial) {
    if (!this.config.ensureAwake) return { locked: false }
    if (this.#isAppSerial(serial)) {
      // Waking a real display without Shizuku is not available through public
      // Android APIs. Do not turn every native action into a wake failure:
      // skip the pre-action wake when the optional backend is unavailable and
      // let the actual operation report if the screen is off.
      const wake = this.appCapability(serial, 'input.wake')
      if (!wake.available) return { locked: false }
      try {
        const result = await this.#appRequest(serial, 'input.wake', {}, {
          // The device allows this automatic pre-action wake with either
          // observe or input; a screenshot-only session must not need input.
          scopes: [],
          timeoutMs: 12_000,
        })
        return { locked: result?.locked === true }
      } catch (error) {
        this.logger?.debug?.(`[android-control] APP wake skipped: ${String(error?.message ?? error)}`)
        return { locked: false }
      }
    }
    const probe = await this.shell(serial, 'dumpsys power | grep -m1 "mWakefulness="; dumpsys window policy | grep -m1 "showing="; dumpsys window | grep -m1 "mCurrentFocus="')
    const awake = /mWakefulness=Awake/.test(probe)
    let locked = /showing=true/.test(probe)
    let focus = focusFrom(probe)
    if (!awake) {
      await this.shell(serial, 'input keyevent KEYCODE_WAKEUP')
      await sleep(250)
      locked = true
      focus = ''
    }
    if (locked && this.config.dismissKeyguard) {
      // Documented path for a non-secure keyguard.
      await this.shell(serial, 'wm dismiss-keyguard')
      await sleep(300)
      locked = await this.#keyguardShowing(serial)
      focus = await this.#focus(serial)
    }
    for (let round = 0; round < 3; round += 1) {
      if (locked) {
        // ColorOS keeps a lock window that ignores dismiss-keyguard for a moment.
        await this.#swipeUp(serial)
        await sleep(500)
        locked = await this.#keyguardShowing(serial)
        focus = await this.#focus(serial)
        continue
      }
      if (OVERLAY_WINDOW.test(focus)) {
        // Charge animation / notification shade: a swipe clears it.
        await this.#swipeUp(serial)
        await sleep(500)
        focus = await this.#focus(serial)
        continue
      }
      if (SYSTEM_UI_WINDOW.test(focus)) {
        // The ColorOS "USB used for" sheet sits above the app; BACK closes it.
        await this.shell(serial, 'input keyevent KEYCODE_BACK')
        await sleep(400)
        focus = await this.#focus(serial)
        continue
      }
      break
    }
    return { locked }
  }

  /**
   * @param {string} serial
   * @returns {Promise<void>}
   */
  async #swipeUp(serial) {
    const { width, height } = await this.#displaySize(serial)
    await this.shell(serial, `input swipe ${Math.round(width / 2)} ${Math.round(height * 0.85)} ${Math.round(width / 2)} ${Math.round(height * 0.35)} 250`)
  }
  /**
   * @param {string} serial
   * @returns {Promise<string>} current focus window line.
   */
  async #focus(serial) {
    try {
      return focusFrom(await this.shell(serial, 'dumpsys window | grep -m1 "mCurrentFocus="'))
    } catch {
      return ''
    }
  }
  /**
   * @param {string} serial
   * @returns {Promise<boolean>} whether a keyguard window is still showing.
   */
  async #keyguardShowing(serial) {
    try {
      const state = await this.shell(serial, 'dumpsys window policy | grep -m1 "showing="')
      return /showing=true/.test(state)
    } catch {
      return false
    }
  }

  /**
   * Physical display size, cached per serial. Used by the mirror's normalized
   * tap/swipe mapping, which must not depend on a captured frame existing.
   * @param {string} serial
   * @returns {Promise<{ width: number, height: number }>}
   */
  async deviceSize(serial) {
    if (this.#isAppSerial(serial)) {
      const result = await this.#appRequest(serial, 'device.size', {}, {
        scopes: ['observe'],
        timeoutMs: 12_000,
      })
      const width = Number(result?.width)
      const height = Number(result?.height)
      if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new Error('APP device returned an invalid display size')
      }
      return { width, height }
    }
    this.#requireAdb(serial, 'Display-size inspection')
    return this.#displaySize(serial)
  }

  /**
   * Start scrcpy-server on an APP device through the helper's shell bridge.
   * @param {string} serial
   * @param {{ scid: string, codec?: 'h264'|'h265', maxSize: number, maxFps: number, videoBitRate: number, audio?: boolean }} options
   */
  async scrcpyStart(serial, options) {
    if (!this.#isAppSerial(serial)) {
      throw new Error('scrcpyStart is only used for APP devices')
    }
    if (typeof options?.scid !== 'string' || !/^[0-9a-f]{8}$/.test(options.scid)) {
      throw new Error('APP scrcpy scid must be eight lowercase hex digits')
    }
    const codec = options.codec === 'h265' ? 'h265' : 'h264'
    return this.#appRequest(serial, 'scrcpy.start', {
      scid: options.scid,
      codec,
      maxSize: options.maxSize,
      maxFps: options.maxFps,
      videoBitRate: options.videoBitRate,
      audio: options.audio === true,
    }, { scopes: ['observe', 'input'], timeoutMs: 30_000 })
  }

  /** @param {string} serial @param {string} scid */
  async scrcpyStop(serial, scid) {
    if (!this.#isAppSerial(serial)) return
    await this.#appRequest(serial, 'scrcpy.stop', { scid }, {
      scopes: ['observe'],
      timeoutMs: 10_000,
    })
  }

  /**
   * Open a raw scrcpy byte stream over the APP WebSocket.
   * @param {string} serial
   * @param {{ scid: string, kind: 'video'|'control'|'audio' }} options
   */
  async openScrcpyStream(serial, options) {
    if (!this.#isAppSerial(serial)) {
      throw new Error('openScrcpyStream is only used for APP devices')
    }
    const manager = this.#requireAppManager()
    return manager.openStream(this.#appId(serial), options, { timeoutMs: 10_000 })
  }

  /**
   * Tell an APP device whether the Host's MJPEG image stream is active, so
   * the helper can show or clear its ongoing stream reminder. Older helpers
   * do not advertise `screen.mirror` and are left untouched.
   * @param {string} serial
   * @param {boolean} active
   */
  notifyMirrorActivity(serial, active) {
    if (!this.#isAppSerial(serial)) return
    const manager = this.appDevices
    if (!manager) return
    const device = manager.find(this.#appId(serial))
    if (!device?.online || !Array.isArray(device.capabilities)
      || !device.capabilities.includes('screen.mirror')) return
    void this.#appRequest(serial, 'screen.mirror', { active: active === true }, {
      scopes: ['observe'],
      timeoutMs: 12_000,
    }).catch(() => {
      // The reminder is advisory; a stream must keep working without it.
    })
  }

  /** @param {string} serial @param {string} path */
  async fileRealpath(serial, path) {
    if (!this.#isAppSerial(serial)) throw new Error('fileRealpath is only used for APP devices')
    return this.#appRequest(serial, 'files.realpath', { path }, { scopes: ['files'], timeoutMs: 12_000 })
  }

  /** @param {string} serial @param {string} path */
  async fileStat(serial, path) {
    if (!this.#isAppSerial(serial)) throw new Error('fileStat is only used for APP devices')
    return this.#appRequest(serial, 'files.stat', { path }, { scopes: ['files'], timeoutMs: 12_000 })
  }

  /** @param {string} serial @param {string} path @param {boolean} includeHidden */
  async fileList(serial, path, includeHidden) {
    if (!this.#isAppSerial(serial)) throw new Error('fileList is only used for APP devices')
    return this.#appRequest(serial, 'files.list', { path, includeHidden }, {
      scopes: ['files'],
      timeoutMs: 20_000,
    })
  }

  /** @param {string} serial @param {string} path @param {number} offset @param {number} length */
  async fileRead(serial, path, offset, length) {
    if (!this.#isAppSerial(serial)) throw new Error('fileRead is only used for APP devices')
    return this.#appRequest(serial, 'files.read', { path, offset, length }, {
      scopes: ['files'],
      timeoutMs: 40_000,
    })
  }

  /** @param {string} serial @param {string} path @param {number} offset @param {string} data base64 */
  async fileWriteChunk(serial, path, offset, data) {
    if (!this.#isAppSerial(serial)) throw new Error('fileWriteChunk is only used for APP devices')
    return this.#appRequest(serial, 'files.writeChunk', { path, offset, data }, {
      scopes: ['files'],
      timeoutMs: 20_000,
    })
  }

  /** @param {string} serial @param {string} from @param {string} to @param {boolean} overwrite */
  async fileRename(serial, from, to, overwrite) {
    if (!this.#isAppSerial(serial)) throw new Error('fileRename is only used for APP devices')
    return this.#appRequest(serial, 'files.rename', { from, to, overwrite }, {
      scopes: ['files'],
      timeoutMs: 12_000,
    })
  }

  /** @param {string} serial @param {string} path */
  async fileDelete(serial, path) {
    if (!this.#isAppSerial(serial)) throw new Error('fileDelete is only used for APP devices')
    return this.#appRequest(serial, 'files.delete', { path }, { scopes: ['files'], timeoutMs: 12_000 })
  }

  /**
   * Physical display size, cached per serial.
   * @param {string} serial
   * @returns {Promise<{ width: number, height: number }>}
   */
  async #displaySize(serial) {
    if (this.displaySize) return this.displaySize
    try {
      const output = await this.shell(serial, 'wm size | tail -1')
      const match = output.match(/(\d+)x(\d+)/)
      if (match) this.displaySize = { width: Number(match[1]), height: Number(match[2]) }
    } catch {
      // Fall back to a common portrait size; the swipe still lands near the top.
    }
    this.displaySize ??= { width: 1080, height: 2400 }
    return this.displaySize
  }
  /**
   * @param {string} serial
   * @returns {Promise<{ png: Buffer, width: number, height: number }>}
   */
  async capture(serial) {
    if (this.#isAppSerial(serial)) {
      const result = await this.#appRequest(serial, 'screen.capture', {}, {
        scopes: ['observe'],
        timeoutMs: 40_000,
      })
      const data = result?.binaryData
      if (!Buffer.isBuffer(data) || data.length === 0) {
        throw new Error('APP device did not return screenshot data')
      }
      const width = Number(result?.width)
      const height = Number(result?.height)
      if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new Error('APP device returned invalid screenshot dimensions')
      }
      return {
        png: data,
        width,
        height,
        mediaType: typeof result?.mediaType === 'string' ? result.mediaType : 'image/png',
      }
    }
    this.#requireAdb(serial, 'Screen capture')
    const result = await this.adb.run(['-s', serial, 'exec-out', 'screencap', '-p'], {
      timeoutMs: 30_000,
      maxBytes: 64 * 1024 * 1024,
    })
    if (result.code !== 0) {
      throw new Error(`screencap failed: ${result.stderr || result.stdout.toString('utf8').slice(0, 200)}`)
    }
    const png = result.stdout
    const size = pngDimensions(png)
    if (!size) throw new Error('screencap returned data that is not a PNG image (screen may be secured or the display is off)')
    return { png, ...size }
  }

  /** @param {string} serial */
  async foreground(serial) {
    if (this.#isAppSerial(serial)) {
      const result = await this.#appRequest(serial, 'apps.current', {}, {
        scopes: ['observe'],
        timeoutMs: 12_000,
      })
      return parseFocus(String(result?.focus ?? ''))
    }
    this.#requireAdb(serial, 'Foreground-app inspection')
    const output = await this.shell(serial, 'dumpsys window | grep -m1 "mCurrentFocus="')
    return parseFocus(output)
  }

  /**
   * @param {string} serial
   * @param {{ maxNodes?: number }} [options]
   * @returns {Promise<{ foreground: string, package: string, text: string, nodes: unknown[], truncated: boolean }>}
   */
  async uiDump(serial, options = {}) {
    if (this.#isAppSerial(serial)) {
      const maxNodes = Math.max(1, Math.min(300, Math.floor(options.maxNodes ?? this.config.maxNodes ?? 120)))
      const result = await this.#appRequest(serial, 'ui.tree', { maxNodes }, {
        scopes: ['observe'],
        timeoutMs: 20_000,
      })
      const parsed = normalizeAppUiTree(result, maxNodes)
      let foreground = ''
      try {
        foreground = await this.foreground(serial)
      } catch {
        // The node snapshot is still useful without the separate focus probe.
      }
      return {
        foreground,
        package: parsed.package,
        text: renderUiNodes(parsed, foreground),
        nodes: parsed.nodes,
        truncated: parsed.truncated,
      }
    }
    this.#requireAdb(serial, 'UI tree dumps')
    const path = '/data/local/tmp/dsh-ui.xml'
    let dump = ''
    for (let attempt = 0; attempt < 3; attempt += 1) {
      dump = await this.shell(serial, `uiautomator dump ${path} 2>&1`)
      if (/dumped to/i.test(dump)) break
      await sleep(350)
    }
    if (!/dumped to/i.test(dump)) throw new Error(`uiautomator dump failed: ${dump || 'no output'}`)
    const { stdout } = await this.adb.must(['-s', serial, 'exec-out', 'cat', path], { timeoutMs: 20_000, maxBytes: 32 * 1024 * 1024 })
    const xml = stdout.toString('utf8')
    const parsed = parseUiHierarchy(xml, options.maxNodes ?? this.config.maxNodes)
    const foreground = await this.foreground(serial)
    return {
      foreground,
      package: parsed.package,
      text: renderUiNodes(parsed, foreground),
      nodes: parsed.nodes,
      truncated: parsed.truncated,
    }
  }

  /** @returns {Promise<string>} JSON summary of connection, device and display state. */
  async status() {
    await this.ready
    if (this.state.appDeviceId) {
      const manager = this.appDevices
      const devices = manager?.list() ?? []
      const device = devices.find(item => item.deviceId === this.state.appDeviceId)
      const base = {
        connected: device !== undefined && device.online,
        serial: device?.serial ?? `app:${this.state.appDeviceId}`,
        transport: 'app',
        mode: 'app',
        devices: devices.map(item => ({
          serial: item.serial,
          state: item.online ? 'online' : 'offline',
          transport: 'app',
          name: item.name,
        })),
        config: {
          transport: 'app',
          ensureAwake: this.config.ensureAwake,
          allowShell: this.config.allowShell,
        },
      }
      if (device === undefined) {
        return JSON.stringify({ ...base, error: 'The selected APP device is no longer paired or was revoked.' }, null, 2)
      }
      if (!device.online) {
        return JSON.stringify({ ...base, name: device.name, error: 'The selected APP device is offline; enable its persistent service on the phone.' }, null, 2)
      }
      try {
        const details = await manager.status(device.deviceId)
        return JSON.stringify({
          ...base,
          name: device.name,
          device: details,
          scopes: device.scopes,
          capabilities: device.capabilities,
        }, null, 2)
      } catch (error) {
        return JSON.stringify({ ...base, name: device.name, error: String(error?.message ?? error) }, null, 2)
      }
    }
    const devices = await this.adb.devices()
    await this.#recordConnectedEndpoints(devices)
    const picked = this.pick(devices)
    const base = {
      connected: picked !== undefined,
      serial: picked?.serial ?? this.state.serial ?? null,
      transport: picked?.transport ?? null,
      devices: devices.map(device => ({
        serial: device.serial,
        state: device.state,
        transport: device.transport,
      })),
      rememberedEndpoint: this.state.endpoint ?? null,
      rememberedEndpoints: this.state.endpoints ?? {},
      config: {
        adbPath: this.config.adbPath,
        transport: this.config.transport,
        autoConnect: this.config.autoConnect,
        ensureAwake: this.config.ensureAwake,
        allowShell: this.config.allowShell,
        wirelessFallback: this.config.wirelessFallback,
        tcpipPort: this.config.tcpipPort,
      },
    }
    if (!picked) return JSON.stringify(base, null, 2)
    void this.#scheduleWirelessFallback(devices, picked)
    const script = [
      'echo "MODEL=$(getprop ro.product.model)"',
      'echo "BRAND=$(getprop ro.product.brand)"',
      'echo "RELEASE=$(getprop ro.build.version.release)"',
      'echo "SDK=$(getprop ro.build.version.sdk)"',
      'echo "SIZE=$(wm size | tr -d \'\\r\' | tail -1)"',
      'echo "DENSITY=$(wm density | tr -d \'\\r\' | tail -1)"',
      'echo "POWER=$(dumpsys power | grep -m1 mWakefulness=)"',
      'echo "FOCUS=$(dumpsys window | grep -m1 mCurrentFocus=)"',
      'echo "BATTERY=$(dumpsys battery | sed -n \'s/.*level: *//p\' | head -1)"',
      'echo "CHARGING=$(dumpsys battery | sed -n \'s/.*status: *//p\' | head -1)"',
      'echo "IME=$(settings get secure default_input_method)"',
      'echo "STAYON=$(settings get global stay_on_while_plugged_in)"',
      'echo "BRIGHTNESS=$(settings get system screen_brightness)"',
      'echo "ADBKEYBOARD=$(ime list -s | grep -c adbkeyboard)"',
      'echo "KEYGUARD=$(dumpsys window policy | grep -m1 showing= | tr -d \' \')"',
    ].join('; ')
    let device = {}
    try {
      const output = await this.shell(picked.serial, script, { timeoutMs: 25_000 })
      device = {}
      for (const line of output.split('\n')) {
        const separator = line.indexOf('=')
        if (separator <= 0) continue
        device[line.slice(0, separator)] = line.slice(separator + 1).trim()
      }
    } catch (error) {
      device = { error: String(error?.message ?? error) }
    }
    const focus = parseFocus(device.FOCUS ?? '')
    const screen = /mWakefulness=Awake/.test(device.POWER ?? '')
      ? 'awake'
      : /Dozing/.test(device.POWER ?? '') ? 'dozing' : 'asleep'
    return JSON.stringify({
      ...base,
      model: device.MODEL,
      brand: device.BRAND,
      android: device.RELEASE,
      sdk: device.SDK,
      display: device.SIZE,
      density: device.DENSITY,
      screen,
      foreground: focus,
      battery: { level: device.BATTERY, status: device.CHARGING },
      ime: device.IME,
      adbKeyboardInstalled: device.ADBKEYBOARD === '1',
      keyguardShowing: /showing=true/.test(device.KEYGUARD ?? ''),
      stayOnWhilePluggedIn: device.STAYON,
      brightness: device.BRIGHTNESS,
      ...(device.error ? { deviceError: device.error } : {}),
    }, null, 2)
  }

  /**
   * Type text into the focused field.
   * @param {string} serial
   * @param {string} text
   * @param {{ clear?: boolean }} [options]
   * @returns {Promise<{ method: 'adbkeyboard'|'input'|'accessibility', characters: number, cleared: boolean }>}
   */
  async inputText(serial, text, options = {}) {
    if (this.#isAppSerial(serial)) {
      if (typeof text !== 'string') throw new Error('text must be a string')
      const canRead = this.#appSupports(serial, 'ui.field')
      const canSet = this.#appSupports(serial, 'ui.field.setText')
      if (canRead && canSet) {
        let field = null
        try {
          field = await this.#appRequest(serial, 'ui.field', {}, { scopes: ['observe'], timeoutMs: 12_000 })
        } catch {
          field = null
        }
        if (field?.ok === true && field?.found === true && field?.masked !== true) {
          const current = typeof field.text === 'string' ? field.text : ''
          let target = text
          let caret = text.length
          if (options.clear !== true) {
            const rawStart = Number.isInteger(field.selectionStart) ? field.selectionStart : -1
            const rawEnd = Number.isInteger(field.selectionEnd) ? field.selectionEnd : -1
            const start = rawStart >= 0 && rawStart <= current.length ? rawStart : current.length
            const end = rawEnd >= start && rawEnd <= current.length ? rawEnd : start
            target = current.slice(0, start) + text + current.slice(end)
            caret = start + text.length
          }
          await this.appSetFocusedText(serial, target, {
            selectionStart: caret,
            selectionEnd: caret,
          })
          return {
            method: 'accessibility',
            characters: [...text].length,
            cleared: options.clear === true,
          }
        }
      }
      if (!this.#appSupports(serial, 'input.text')) {
        const state = this.appCapability(serial, 'input.text')
        const native = this.appCapability(serial, 'ui.field.setText')
        if (!native.available && native.reason !== 'helper-unsupported') {
          throw new Error(`APP 模式无法输入文本：${native.text}`)
        }
        if (native.available) {
          throw new Error('APP 模式未检测到可编辑的焦点输入框，且未授权 Shizuku 作为替代输入后端')
        }
        throw new Error(`APP 模式无法输入文本：${state.text || '需要授权 Shizuku'}`)
      }
      const result = await this.#appRequest(serial, 'input.text', {
        text,
        clear: options.clear === true,
      }, {
        scopes: ['input'],
        timeoutMs: 75_000,
      })
      const characters = Number.isInteger(result?.characters)
        ? result.characters
        : [...text].length
      return {
        method: result?.method === 'adbkeyboard' ? 'adbkeyboard' : 'input',
        characters,
        cleared: options.clear === true,
      }
    }
    this.#requireAdb(serial, 'Text input')
    // Cache the IME probe: panel sync sends one request per composed word.
    if (this.imeCache === undefined || this.imeCache.serial !== serial || Date.now() - this.imeCache.at > 5000) {
      const hasKeyboard = (await this.shell(serial, `ime list -s | grep -c ${ADB_KEYBOARD_PACKAGE}`)) !== '0'
      const current = hasKeyboard ? await this.shell(serial, 'settings get secure default_input_method') : ''
      this.imeCache = { at: Date.now(), serial, hasKeyboard, current }
    }
    const hasKeyboard = this.imeCache.hasKeyboard
    if (options.clear) {
      // ADBKeyboard's ADB_CLEAR_TEXT is unreliable across apps; backspacing from
      // the end of the field works everywhere the field has focus.
      const deletes = Array.from({ length: 150 }, () => '67').join(' ')
      await this.shell(serial, `input keyevent KEYCODE_MOVE_END; input keyevent ${deletes}`)
    }
    if (text === '') return { method: hasKeyboard ? 'adbkeyboard' : 'input', characters: 0, cleared: options.clear === true }
    if (hasKeyboard) {
      const current = this.imeCache.current
      if (!current.includes(ADB_KEYBOARD_IME)) {
        await this.shell(serial, `ime set ${ADB_KEYBOARD_IME}`)
        this.imeCache.current = ADB_KEYBOARD_IME
        await sleep(300)
      }
      const segments = text.split('\n')
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index]
        if (segment !== '') {
          const encoded = Buffer.from(segment, 'utf8').toString('base64')
          const result = await this.shell(serial, `am broadcast -a ADB_INPUT_B64 --es msg ${encoded}`)
          if (!/Broadcast completed/.test(result)) throw new Error(`ADBKeyboard broadcast failed: ${result}`)
        }
        if (index < segments.length - 1) await this.shell(serial, 'input keyevent KEYCODE_ENTER')
      }
      return { method: 'adbkeyboard', characters: [...text].length, cleared: options.clear === true }
    }
    if (/[^\x20-\x7E\n]/.test(text)) {
      throw new Error(
        'Non-ASCII text needs the ADBKeyboard IME. Install it once with `adb install ADBKeyboard.apk` and `adb shell ime enable com.android.adbkeyboard/.AdbIME`; see the plugin README.',
      )
    }
    const escaped = text.replaceAll('\n', ' ').replaceAll('%', '\\%').replaceAll(' ', '%s')
    await this.shell(serial, `input text '${escaped.replaceAll("'", "'\\''")}'`)
    return { method: 'input', characters: [...text].length, cleared: options.clear === true }
  }

  /**
   * List installed packages for either transport. `all` includes system apps;
   * `query` is an optional case-insensitive substring filter.
   * @param {string} serial
   * @param {{ all?: boolean, query?: string }} [options]
   * @returns {Promise<string[]>}
   */
  async listPackages(serial, options = {}) {
    let packages
    if (this.#isAppSerial(serial)) {
      const result = await this.#appRequest(serial, 'apps.list', { all: options.all === true }, {
        scopes: ['observe'],
        timeoutMs: 25_000,
      })
      if (!Array.isArray(result?.packages) || result.packages.some(item => typeof item !== 'string')) {
        throw new Error('APP device returned an invalid package list')
      }
      packages = result.packages
    } else {
      const flags = options.all === true ? '' : ' -3'
      const output = await this.shell(serial, `pm list packages${flags}`)
      packages = output.split('\n').map(line => line.trim().replace(/^package:/, '')).filter(Boolean)
    }
    let filtered = [...packages].sort()
    if (typeof options.query === 'string' && options.query !== '') {
      const query = options.query.toLowerCase()
      filtered = filtered.filter(name => name.toLowerCase().includes(query))
    }
    return filtered
  }

  /**
   * @param {string} serial
   * @param {'launch'|'stop'} action
   * @param {string} packageName
   * @returns {Promise<string>}
   */
  async appControl(serial, action, packageName) {
    if (!/^[A-Za-z0-9_.]+$/.test(packageName)) throw new Error(`invalid package name: ${packageName}`)
    if (this.#isAppSerial(serial)) {
      if (action !== 'launch' && action !== 'stop') throw new Error(`unknown app action: ${action}`)
      const method = action === 'stop' ? 'apps.stop' : 'apps.launch'
      const result = await this.#appRequest(serial, method, { package: packageName }, {
        scopes: ['input'],
        timeoutMs: 25_000,
      })
      return typeof result?.result === 'string' ? result.result : `${action === 'stop' ? 'stopped' : 'launched'} ${packageName}`
    }
    this.#requireAdb(serial, 'App management')
    if (action === 'stop') {
      await this.shell(serial, `am force-stop ${packageName}`)
      return `stopped ${packageName}`
    }
    const launched = await this.shell(serial, `monkey -p ${packageName} -c android.intent.category.LAUNCHER 1 2>&1`)
    if (/No activities found/i.test(launched)) {
      const resolved = await this.shell(serial, `cmd package resolve-activity --brief ${packageName} | tail -1`)
      if (resolved.includes('/')) {
        await this.shell(serial, `am start -n ${resolved}`)
        return `launched ${resolved}`
      }
      throw new Error(`no launchable activity for ${packageName}`)
    }
    return `launched ${packageName}`
  }

  /**
   * Read Developer options → "Stay awake while charging".
   * @param {string} serial
   * @returns {Promise<{ on: boolean, value: string }>}
   */
  async readStayAwake(serial) {
    this.#requireAdb(serial, 'Stay-awake settings')
    const result = await this.tryShell(serial, `settings get global ${STAY_ON_SETTING}`)
    if (!result.ok) throw new Error(result.output || `failed to read ${STAY_ON_SETTING}`)
    const parsed = parseStayOnSetting(result.output)
    return { on: parsed.value > 0, value: String(parsed.value) }
  }

  /**
   * Toggle Developer options → "Stay awake while charging". Prefer the same
   * global setting write as the Settings UI and fall back to `svc power stayon`
   * for ROMs that block `settings put`; verify by reading the setting back.
   * @param {string} serial
   * @param {boolean} on
   * @returns {Promise<{ requested: boolean, applied: boolean, on: boolean|null, value: string|null, detail?: string }>}
   */
  async setStayAwake(serial, on) {
    this.#requireAdb(serial, 'Stay-awake settings')
    const requested = on === true
    const desired = requested ? STAY_ON_MASK : 0
    const details = []
    const put = await this.tryShell(serial, `settings put global ${STAY_ON_SETTING} ${desired}`)
    if (!put.ok) details.push(put.output)
    let state = await this.tryShell(serial, `settings get global ${STAY_ON_SETTING}`)
    let parsed = state.ok ? parseStayOnSetting(state.output) : null
    let applied = state.ok && parsed !== null && (parsed.value > 0) === requested
    if (!applied) {
      const svc = await this.tryShell(serial, `svc power stayon ${requested ? 'true' : 'false'}`)
      if (!svc.ok) details.push(svc.output)
      state = await this.tryShell(serial, `settings get global ${STAY_ON_SETTING}`)
      parsed = state.ok ? parseStayOnSetting(state.output) : null
      applied = state.ok && parsed !== null && (parsed.value > 0) === requested
      if (!state.ok) details.push(state.output)
    }
    return {
      requested,
      applied,
      on: parsed === null ? null : parsed.value > 0,
      value: parsed === null ? null : String(parsed.value),
      ...applied ? {} : {
        detail: details.filter(Boolean).join('; ') || `${STAY_ON_SETTING} did not change`,
      },
    }
  }

  /**
   * Screen operations on a paired APP device. Device-side operations perform
   * the same bounded shell-equivalent actions through Shizuku; this method
   * only shapes the model-facing result consistently with the adb transport.
   * @param {string} serial
   * @param {string} action
   * @param {{ value?: number }} [options]
   */
  async #appScreenControl(serial, action, options = {}) {
    const call = (method, params = {}, timeoutMs = 25_000) => this.#appRequest(serial, method, params, {
      scopes: ['input'],
      timeoutMs,
    })
    switch (action) {
      case 'wake':
        await call('screen.wake', {}, 12_000)
        return { screen: 'awake' }
      case 'unlock':
        await call('screen.unlock', {}, 12_000)
        return { screen: 'awake', note: 'a secure PIN/password cannot be dismissed remotely' }
      case 'sleep':
        await call('screen.sleep', {}, 12_000)
        return { screen: 'off', note: 'screenshots return a black frame until the phone wakes' }
      case 'stay-awake': {
        const on = options.value !== 0
        const result = await call('screen.stayAwake', { on })
        const applied = result?.applied === true
        return {
          requested: on ? 'on' : 'off',
          applied,
          ...applied ? {} : {
            note: `Could not change Developer options "Stay awake while charging" (${result?.detail ?? 'unknown error'}). The agent wakes the screen before every action instead, so the phone sleeps between calls.`,
          },
        }
      }
      case 'brightness': {
        const percent = Math.max(0, Math.min(100, Math.round(options.value ?? 0)))
        const result = await call('screen.brightness', { value: percent })
        const changed = result?.applied === true
        return {
          requestedPercent: percent,
          before: String(result?.before ?? ''),
          after: String(result?.after ?? ''),
          applied: changed,
          ...changed ? {} : {
            note: 'This ROM ignores "cmd display set-brightness" for the shell user and blocks Settings writes (ColorOS/Android 14). Dimming needs root, scrcpy display power-off, or a manual change on the phone.',
          },
        }
      }
      case 'headless': {
        const result = await call('screen.headless', {}, 30_000)
        const dimmed = result?.dimmed === true
        return {
          dimmed,
          ...dimmed ? {
            note: 'Headless mode active: the display stays composed for screenshots at minimum brightness. Call android_screen action "restore" to put the backlight back.',
          } : {
            note: 'This ROM refused the brightness change, so the panel cannot be dimmed remotely.',
          },
        }
      }
      case 'restore': {
        const result = await call('screen.restore')
        if (result?.restored !== true) return { restored: false, note: 'nothing to restore' }
        return { restored: true, brightness: result.brightness }
      }
      default:
        throw new Error(`unknown screen action: ${action}`)
    }
  }

  /**
   * @param {string} serial
   * @param {string} action
   * @param {{ value?: number }} [options]
   * @returns {Promise<string>}
   */
  async screenControl(serial, action, options = {}) {
    if (this.#isAppSerial(serial)) return this.#appScreenControl(serial, action, options)
    this.#requireAdb(serial, 'Screen control')
    switch (action) {
      case 'wake':
        await this.shell(serial, 'input keyevent KEYCODE_WAKEUP')
        if (this.config.dismissKeyguard) await this.shell(serial, 'wm dismiss-keyguard')
        return { screen: 'awake' }
      case 'unlock':
        await this.shell(serial, 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
        return { screen: 'awake', note: 'a secure PIN/password cannot be dismissed remotely' }
      case 'sleep':
        await this.shell(serial, 'input keyevent KEYCODE_SLEEP')
        return { screen: 'off', note: 'screenshots return a black frame until the phone wakes' }
      case 'stay-awake': {
        const on = options.value !== 0
        const result = await this.setStayAwake(serial, on)
        const applied = result.applied
        return {
          requested: on ? 'on' : 'off',
          applied,
          ...applied ? {} : {
            note: `Could not change Developer options "Stay awake while charging" (${result.detail}). The agent wakes the screen before every action instead, so the phone sleeps between calls.`,
          },
        }
      }
      case 'brightness': {
        const percent = Math.max(0, Math.min(100, Math.round(options.value ?? 0)))
        const before = (await this.shell(serial, 'settings get system screen_brightness_float')).trim()
        await this.shell(serial, `cmd display set-brightness ${(percent / 100).toFixed(3)}`)
        await sleep(400)
        const after = (await this.shell(serial, 'settings get system screen_brightness_float')).trim()
        const changed = before !== after
        return {
          requestedPercent: percent,
          before,
          after,
          applied: changed,
          ...changed ? {} : {
            note: 'This ROM ignores "cmd display set-brightness" for the shell user and blocks Settings writes (ColorOS/Android 14). Dimming needs root, scrcpy display power-off, or a manual change on the phone.',
          },
        }
      }
      case 'headless': {
        await this.shell(serial, 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
        await this.tryShell(serial, 'svc power stayon true')
        const before = (await this.shell(serial, 'settings get system screen_brightness_float')).trim()
        await this.shell(serial, 'cmd display set-brightness 0')
        await sleep(400)
        const after = (await this.shell(serial, 'settings get system screen_brightness_float')).trim()
        const dimmed = before !== after
        if (dimmed) {
          this.state.displayBackup = { float: before }
          await this.#saveState()
        }
        return {
          dimmed,
          ...dimmed ? {
            note: 'Headless mode active: the display stays composed for screenshots at minimum brightness. Call android_screen action "restore" to put the backlight back.',
          } : {
            note: 'This ROM refused the brightness change, so the panel cannot be dimmed from adb. The agent keeps capturing by waking the phone before each call; the panel sleeps between calls. True screen-off capture needs the scrcpy-based mirror (phase 2).',
          },
        }
      }
      case 'restore': {
        const backup = this.state.displayBackup
        if (!backup?.float) return { restored: false, note: 'nothing to restore' }
        await this.shell(serial, `cmd display set-brightness ${backup.float}`)
        delete this.state.displayBackup
        await this.#saveState()
        return { restored: true, brightness: backup.float }
      }
      default:
        throw new Error(`unknown screen action: ${action}`)
    }
  }
}

/**
 * @param {string} output `dumpsys window` focus line.
 * @returns {string} `package/activity` when parseable, else the raw focus line.
 */
/**
 * @param {string} output `dumpsys window` text containing `mCurrentFocus=`.
 * @returns {string} the focus window description, or an empty string.
 */
function focusFrom(output) {
  return output.match(/mCurrentFocus=(.*)$/m)?.[1]?.trim() ?? ''
}

export function parseFocus(output) {
  const match = output.match(/mCurrentFocus=Window\{[^}]*?\s+([\w.]+)\/([\w.$]+)\}/)
  if (match) return `${match[1]}/${match[2]}`
  const fallback = output.match(/mCurrentFocus=(.*)$/m)
  return fallback ? fallback[1].trim() : ''
}

/**
 * Parse focused-window metadata from one `dumpsys window` dump.
 * @param {string} dump `dumpsys window` text.
 * @returns {{ foreground: string, secure: boolean, window: string }}
 */
export function parseWindowInfo(dump) {
  const foreground = parseFocus(dump)
  const focus = /mCurrentFocus=Window\{([0-9a-f]+) u\d+ ([^ }]+)\}/.exec(dump)
  if (focus === null) return { foreground, secure: false, window: '' }
  const hash = focus[1]
  const window = focus[2]
  // Split the window list into per-window blocks and inspect the focused one.
  const blocks = dump.split(/\n(?=  Window #\d+ Window\{)/)
  const block = blocks.find(entry => /^\s*Window #\d+ Window\{/.test(entry) && entry.includes(`Window{${hash} `)) ?? ''
  return { foreground, secure: /\bSECURE\b/.test(block), window }
}
