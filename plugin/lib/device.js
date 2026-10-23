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

/** Windows that cover the app but are not the app itself (ColorOS lock/charge UI). */
const OVERLAY_WINDOW = /OplusChargeAnimationView|NotificationShade|Keyguard/i
/** SystemUI windows such as the ColorOS "USB used for" sheet need BACK. */
const SYSTEM_UI_WINDOW = /com\.android\.systemui/i

const ADB_KEYBOARD_IME = 'com.android.adbkeyboard/.AdbIME'
const ADB_KEYBOARD_PACKAGE = 'com.android.adbkeyboard'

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

/** Owns connection state and every device operation for one phone. */
export class AndroidController {
  /**
   * @param {{ adbPath?: string, stateDir: string, config?: Partial<typeof DEFAULT_CONFIG>, logger?: object }} options
   */
  constructor(options) {
    this.stateDir = options.stateDir
    this.logger = options.logger
    this.config = { ...DEFAULT_CONFIG, ...options.config }
    if (process.env.DSH_ANDROID_ADB) this.config.adbPath = process.env.DSH_ANDROID_ADB
    if (process.env.DSH_ANDROID_SERIAL) this.config.serial = process.env.DSH_ANDROID_SERIAL
    if (process.env.DSH_ANDROID_TRANSPORT) this.config.transport = process.env.DSH_ANDROID_TRANSPORT
    this.adb = new Adb({ adbPath: this.config.adbPath, logger: this.logger })
    /** @type {{ endpoint?: string, serial?: string, updatedAt?: string }} */
    this.state = {}
    /** @type {Map<string, { at: number, value: string }>} */
    this.identityCache = new Map()
    /** Last screenshot coordinate spaces, keyed by agent id. */
    this.shotSpaces = new Map()
    this.queue = Promise.resolve()
    this.ready = this.#load()
  }

  async #load() {
    await mkdir(this.stateDir, { recursive: true })
    try {
      const config = JSON.parse(await readFile(join(this.stateDir, 'config.json'), 'utf8'))
      this.config = { ...this.config, ...config }
    } catch {
      // No config file: defaults apply.
    }
    try {
      this.state = JSON.parse(await readFile(join(this.stateDir, 'state.json'), 'utf8'))
    } catch {
      this.state = {}
    }
    if (this.state.endpoint && !isWirelessSerial(this.state.endpoint)) delete this.state.endpoint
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

  /** @param {string} serial @param {string} command @param {{ timeoutMs?: number }} [options] */
  async shell(serial, command, options = {}) {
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
   * @returns {Promise<{ found: boolean, text: string, masked: boolean, class: string }>}
   */
  async focusedFieldText(serial) {
    // Read the raw XML: the parsed UI nodes truncate text to 120 characters.
    const path = '/data/local/tmp/dsh-field.xml'
    let dumped = ''
    for (let attempt = 0; attempt < 3; attempt += 1) {
      dumped = await this.shell(serial, `uiautomator dump ${path} 2>&1`)
      if (/dumped to/i.test(dumped)) break
      await sleep(350)
    }
    if (!/dumped to/i.test(dumped)) return { found: false, text: '', masked: false, class: '' }
    const { stdout } = await this.adb.must(['-s', serial, 'exec-out', 'cat', path], { timeoutMs: 20_000, maxBytes: 32 * 1024 * 1024 })
    const xml = stdout.toString('utf8')
    const candidates = []
    for (const match of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
      const attributes = {}
      for (const attribute of match[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attributes[attribute[1]] = xmlDecode(attribute[2])
      if (attributes.focused !== 'true') continue
      if (!/EditText|AutoCompleteTextView|SearchAutoComplete/i.test(attributes.class ?? '')) continue
      candidates.push(attributes)
    }
    const node = candidates[0]
    if (node === undefined) return { found: false, text: '', masked: false, class: '' }
    const text = node.text ?? ''
    const masked = node.password === 'true' || (text !== '' && /^[•·*]+$/.test(text))
    return { found: true, text, masked, class: (node.class ?? '').replace(/^android\.widget\./, '') }
  }

  /**
   * Whether the focused window sets FLAG_SECURE (screen capture shows black).
   * @param {string} serial
   * @returns {Promise<{ secure: boolean, window: string }>}
   */
  async secureWindow(serial) {
    const dump = await this.shell(serial, 'dumpsys window')
    const focus = /mCurrentFocus=Window\{([0-9a-f]+) u\d+ ([^ }]+)\}/.exec(dump)
    if (focus === null) return { secure: false, window: '' }
    const hash = focus[1]
    const window = focus[2]
    // Split the window list into per-window blocks and inspect the focused one.
    const blocks = dump.split(/\n(?=  Window #\d+ Window\{)/)
    const block = blocks.find(entry => /^\s*Window #\d+ Window\{/.test(entry) && entry.includes(`Window{${hash} `)) ?? ''
    return { secure: /\bSECURE\b/.test(block), window }
  }

  /**
   * The phone's own build serial, used to group its USB and Wi-Fi transports.
   * Falls back to the adb serial when the probe fails or the device is offline.
   * @param {string} serial
   * @returns {Promise<string>}
   */
  async #deviceIdentity(serial) {
    const cached = this.identityCache.get(serial)
    if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.value
    const probe = await this.tryShell(serial, 'getprop ro.serialno')
    const value = probe.ok && probe.output.trim() !== '' ? probe.output.trim() : serial
    this.identityCache.set(serial, { at: Date.now(), value })
    return value
  }

  /**
   * One entry per physical device, each carrying its USB / Wi-Fi transports.
   * @returns {Promise<Array<{ id: string, model: string, active: string|null, transports: Array<{ serial: string, transport: 'usb'|'wifi', state: string, model: string, product: string, active: boolean }> }>>}
   */
  async listDeviceGroups() {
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
    return [...groups.values()]
  }

  /**
   * Pin one transport as the active device.
   * @param {string} serial
   */
  async selectDevice(serial) {
    const devices = await this.adb.devices()
    const target = devices.find(device => device.serial === serial)
    if (target === undefined) throw new Error(`设备 ${serial} 当前未连接`)
    if (target.state !== 'device') throw new Error(`设备 ${serial} 状态为 ${target.state}，无法使用`)
    this.state.serial = serial
    if (target.transport === 'wifi') this.state.endpoint = serial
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
    const devices = await this.adb.devices()
    const picked = this.pick(devices)
    if (picked) {
      if (this.state.serial !== picked.serial) {
        this.state.serial = picked.serial
        await this.#saveState()
      }
      this.#scheduleWirelessFallback(devices, picked)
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
      if (connected) return connected
    }
    throw new Error(this.#describeMissing(devices))
  }

  /** @param {Array<{ serial: string, state: string }>} devices */
  #describeMissing(devices) {
    const states = devices.length === 0
      ? 'no device is listed by adb'
      : `listed devices are not usable (${devices.map(device => `${device.serial}:${device.state}`).join(', ')})`
    return [
      `No controllable Android device: ${states}.`,
      'Checks: USB cable connected and "USB debugging" enabled; or the phone on the same Wi-Fi with "Wireless debugging" enabled and paired once.',
      'Use android_connect with action "list" to inspect transports and mDNS discovery.',
    ].join(' ')
  }

  /**
   * Try the remembered endpoint, the configured endpoint, then mDNS discovery.
   * @returns {Promise<{ serial: string, state: string, transport: 'usb'|'wifi', detail: Record<string,string> }|undefined>}
   */
  async connectWireless() {
    const endpoints = []
    if (this.state.endpoint && isWirelessSerial(this.state.endpoint)) endpoints.push(this.state.endpoint)
    if (this.config.wifiEndpoint) endpoints.push(this.config.wifiEndpoint)
    const tryEndpoints = async (candidates) => {
      for (const endpoint of candidates) {
        await this.adb.connect(endpoint)
        const devices = await this.adb.devices()
        const picked = this.pick(devices)
        if (picked) {
          // Only a network serial is worth remembering as an endpoint; a USB
          // device is rediscovered by adb itself.
          if (picked.transport === 'wifi') this.state.endpoint = picked.serial
          await this.#saveState()
          return picked
        }
      }
      return undefined
    }
    let picked = endpoints.length > 0 ? await tryEndpoints([...new Set(endpoints)]) : undefined
    if (picked) return picked
    const discovered = await this.#discover()
    if (discovered.length === 0) return undefined
    const ordered = this.orderBySerial(discovered)
    picked = await tryEndpoints(ordered.map(service => service.endpoint))
    return picked
  }

  /**
   * Periodic self-healing: when USB is present but no wireless transport is,
   * re-establish one (used after a boot that disabled Wireless debugging).
   * @returns {Promise<void>}
   */
  async maintain() {
    await this.ready
    if (!this.config.autoConnect) return
    try {
      const devices = await this.adb.devices()
      const picked = this.pick(devices)
      if (picked) this.#scheduleWirelessFallback(devices, picked)
    } catch {
      // adb unavailable while the host is idle: the next tick retries.
    }
  }

  /**
   * Make sure a wireless transport exists again after a boot that disabled it.
   * Runs in the background so the current tool call is not delayed.
   * @param {Array<{ serial: string, state: string, transport: 'usb'|'wifi' }>} devices
   * @param {{ serial: string, transport: 'usb'|'wifi' }} picked
   */
  #scheduleWirelessFallback(devices, picked) {
    if (this.config.wirelessFallback !== 'tcpip') return
    if (picked.transport !== 'usb') return
    if (devices.some(device => device.transport === 'wifi' && device.state === 'device')) return
    if (this.wirelessFallbackTask?.running) return
    if (Date.now() - (this.wirelessFallbackTask?.at ?? 0) < 20_000) return
    this.wirelessFallbackTask = { running: true, at: Date.now() }
    void this.#runTcpipFallback(picked.serial).finally(() => {
      this.wirelessFallbackTask.running = false
    })
  }

  /**
   * `adb tcpip <port>` over USB, then connect to the phone's wlan address.
   * adbd keeps serving USB in practice, so the USB path survives.
   * @param {string} serial
   * @returns {Promise<void>}
   */
  async #runTcpipFallback(serial) {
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
          this.state.endpoint = endpoint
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
   * @returns {Promise<Array<{ name: string, address: string, port: number, endpoint: string }>>}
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

  /** @param {Array<{ name: string, endpoint: string }>} services */
  orderBySerial(services) {
    const serial = this.config.serial.trim()
    if (serial === '') return services
    const matching = services.filter(service => service.name.includes(serial))
    return matching.length > 0 ? [...matching, ...services.filter(service => !matching.includes(service))] : services
  }

  /** @returns {Promise<{ devices: unknown[], discovered: unknown[], endpoint?: string }>} */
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
      discovered: discovered.map(service => ({ name: service.name, endpoint: service.endpoint, source: service.source })),
      endpoint: this.state.endpoint ?? null,
    }
  }

  /**
   * Wake the device and dismiss a non-secure keyguard before an action.
   * @param {string} serial
   * @returns {Promise<void>}
   */
  async ensureAwake(serial) {
    if (!this.config.ensureAwake) return { locked: false }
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
    return this.#displaySize(serial)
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
    const output = await this.shell(serial, 'dumpsys window | grep -m1 "mCurrentFocus="')
    return parseFocus(output)
  }

  /**
   * @param {string} serial
   * @param {{ maxNodes?: number }} [options]
   * @returns {Promise<{ foreground: string, package: string, text: string, nodes: unknown[], truncated: boolean }>}
   */
  async uiDump(serial, options = {}) {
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
    const devices = await this.adb.devices()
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
    this.#scheduleWirelessFallback(devices, picked)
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
   * @returns {Promise<{ method: 'adbkeyboard'|'input', characters: number, cleared: boolean }>}
   */
  async inputText(serial, text, options = {}) {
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
   * @param {string} serial
   * @param {'launch'|'stop'} action
   * @param {string} packageName
   * @returns {Promise<string>}
   */
  async appControl(serial, action, packageName) {
    if (!/^[A-Za-z0-9_.]+$/.test(packageName)) throw new Error(`invalid package name: ${packageName}`)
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
   * @param {string} serial
   * @param {string} action
   * @param {{ value?: number }} [options]
   * @returns {Promise<string>}
   */
  async screenControl(serial, action, options = {}) {
    switch (action) {
      case 'wake':
        await this.shell(serial, 'input keyevent KEYCODE_WAKEUP')
        if (this.config.dismissKeyguard) await this.shell(serial, 'wm dismiss-keyguard')
        return { screen: 'awake' }
      case 'unlock':
        await this.shell(serial, 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
        return { screen: 'awake', note: 'a secure PIN/password cannot be dismissed from adb' }
      case 'sleep':
        await this.shell(serial, 'input keyevent KEYCODE_SLEEP')
        return { screen: 'off', note: 'screenshots return a black frame until the phone wakes' }
      case 'stay-awake': {
        const on = options.value !== 0
        const attempted = await this.tryShell(serial, `svc power stayon ${on ? 'true' : 'false'}`)
        const state = (await this.tryShell(serial, 'dumpsys power | grep -m1 "mStayOn="')).output
        const applied = state.includes('mStayOn=true') === on
        return {
          requested: on ? 'on' : 'off',
          applied,
          ...applied ? {} : {
            note: `"svc power stayon ${on}" did not take effect on this ROM (${state.trim() || attempted.output || 'no mStayOn'}). The agent wakes the screen before every action instead, so the phone sleeps between calls.`,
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
