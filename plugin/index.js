/**
 * dsh-android-control: model-facing tools for driving a physical Android phone
 * over adb (USB or Wi-Fi).
 *
 * The Host half owns one AndroidController (connection state + device
 * primitives) and registers the `android_*` tools plus the `android-control`
 * skill. It uses only public seams: `ctx.tools`, `ctx.systemPrompt`,
 * `ctx.get('skills')`, `ctx.get('attachments')` and `ctx.get('llm')`.
 * @module dsh-android-control
 */

import { appendFileSync, readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { AndroidController } from './lib/device.js'
import { deviceSnapshot, evaluateCapability } from './lib/app-capabilities.js'
import { AppDeviceManager } from './lib/app-devices.js'
import {
  AppNotificationCenter,
  NOTIFICATIONS_CAPABILITY,
  NOTIFICATIONS_SCOPE,
  NOTIFICATION_EVENT_NAME,
} from './lib/app-notifications.js'
import { createNotificationRulesAdmin } from './lib/notification-rules-admin.js'
import { DeviceConnectionHub } from './lib/device-channel.js'
import { DeviceListenerManager, readListenerSettings } from './lib/device-listener.js'
import { DevicePairingService } from './lib/device-pairing.js'
import { createDeviceRouteSet } from './lib/device-routes.js'
import { StreamBuffer } from './lib/buffer.js'
import { createPanelChannelHandler } from './lib/channel.js'
import { readExecutableSetting } from './lib/executables.js'
import { FieldHelperClient } from './lib/field-helper.js'
import { FileTransferManager } from './lib/files.js'
import { FILES_DOWNLOAD_PATH, FILES_LIST_PATH, FILES_UPLOAD_PATH, createFileRouteHandlers } from './lib/file-routes.js'
import { InputSessionStore } from './lib/input.js'
import { encodeLiveWsEvent } from './lib/live-ws.js'
import { MirrorHub } from './lib/live.js'
import { LocationService } from './lib/location.js'
import { createOps, OP_LANES } from './lib/ops.js'
import { ScrcpyStream, SCRCPY_VERSION } from './lib/scrcpy.js'
import { createAndroidTools } from './lib/tools.js'
import { acceptWebSocket, websocketFrame } from './lib/ws.js'

export const name = 'android-control'
export const inject = ['tools', 'systemPrompt']

/**
 * Optional executable paths from the DSH Plugins settings panel.
 * Both default to blank, which falls back to DSH_ANDROID_ADB / DSH_FFMPEG
 * and then `adb` / `ffmpeg` on the Host process PATH.
 */
export const Config = z.object({
  adbPath: z.string().default('')
    .description('Path to the adb executable. Leave empty to use DSH_ANDROID_ADB or adb from PATH.')
    .volatile(),
  ffmpegPath: z.string().default('')
    .description('Path to the ffmpeg executable. Leave empty to use DSH_FFMPEG or ffmpeg from PATH.')
    .volatile(),
  listenerEnabled: z.boolean().default(false)
    .description('Expose the device endpoints on a dedicated HTTPS listener. Off by default.')
    .volatile(),
  listeners: z.array(z.object({
    address: z.string().default(''),
    port: z.number().min(1).max(65535).default(8443),
  })).default([])
    .description('Explicit interface addresses and ports for the dedicated listener. Wildcard addresses are rejected.')
    .volatile(),
  tlsCertPath: z.string().default('')
    .description('Absolute path to the PEM certificate chain for the dedicated listener.')
    .volatile(),
  tlsKeyPath: z.string().default('')
    .description('Absolute path to the PEM private key for the dedicated listener.')
    .volatile(),
})

/** Prompt-section order: tool guidance lives in 100–199 (see system-prompt docs). */
const SECTION_ORDER = 160

export { encodeLiveWsEvent }

/** Same-origin mirror stream consumed by `client.js`. */
const MIRROR_PATH = '/android/live.mjpg'
/** Same-origin tap endpoint used by the panel's optional control switch. */
const TAP_PATH = '/android/tap'
/** Same-origin swipe endpoint used by the panel's drag gestures. */
const SWIPE_PATH = '/android/swipe'
/** Native mouse-wheel injection (control channel only; never an adb swipe). */
const SCROLL_PATH = '/android/scroll'
/** Same-origin low-latency H.264 stream (scrcpy server). */
const H264_PATH = '/android/live.h264'
/** Same-origin client diagnostics sink (appends to stream.log). */
const DIAG_PATH = '/android/diag'
/** WebSocket video stream (frame-based, avoids fetch-body buffering). */
const WS_PATH = '/android/live.ws'
/** Device information for the panel's details view. */
const INFO_PATH = '/android/info'
/** Current Host plugin version for the panel's version tooltip (no device needed). */
const VERSION_PATH = '/android/version'
/** Toggles verbose diagnostics from the panel. */
const DEBUG_PATH = '/android/debug'
/** Reads / toggles Developer options → "Stay awake while charging" (panel details switch). */
const STAY_AWAKE_PATH = '/android/stay-awake'
/** Wake the screen and dismiss a non-secure keyguard. */
const WAKE_PATH = '/android/wake'
/** Read the active phone's plain-text clipboard through the live mirror. */
const CLIPBOARD_READ_PATH = '/android/clipboard/read'
/** Replace the active phone's clipboard with browser text (no automatic paste). */
const CLIPBOARD_WRITE_PATH = '/android/clipboard/write'
/** Clipboard text can be up to ~256 KiB plus JSON framing. */
const CLIPBOARD_BODY_LIMIT = 2 * 1024 * 1024
/** Keep panel frames below the decoder limit for clipboard operations. */
const PANEL_MAX_MESSAGE_BYTES = 2 * 1024 * 1024
/** Current text of the focused editable field (for panel sync). */
const FIELD_PATH = '/android/field'
/** Whether the focused window blocks screen capture (FLAG_SECURE). */
const SECURE_PATH = '/android/secure'
/** Long-press → drag: finger down, move, lift (control channel only). */
const HOLD_PATH = '/android/hold'
const MOVE_PATH = '/android/move'
const RELEASE_PATH = '/android/release'
/** adb fallback for long-press drag when no control session exists. */
const DRAG_PATH = '/android/drag'
/** Device list grouped by physical phone (USB + Wi-Fi transports). */
const DEVICES_PATH = '/android/devices'
/** Switches the active transport. */
const SELECT_PATH = '/android/select'
/** Focused-editor state (IME visibility + editor info) for the panel input bar. */
const IME_PATH = '/android/ime'
/** Panel text input: append text, delete N characters, or press Enter. */
const TEXT_PATH = '/android/text'
/** Stateful panel input: complete target text + revision, applied atomically. */
const INPUT_PATH = '/android/input'
/** Virtual-keyboard / shortcut key injection with modifiers. */
const KEY_PATH = '/android/key'
/** Generic panel WebSocket channel (multiplexed input + field/IME ops). */
const PANEL_WS_PATH = '/android/panel.ws'
/** Legacy alias for the generic panel channel: capture-mode key stream. */
const KEY_WS_PATH = '/android/keys.ws'

const GUIDANCE = 'The `android_*` tools drive a physical Android phone over adb (USB or Wi-Fi): observe with `android_screenshot` (coordinates are that image\'s pixels) or `android_ui` (element ids), act with tap/swipe/key/text/app, then observe again before deciding the next action. For repeated or latency-sensitive screenshots, start the headless video buffer with `android_stream` and stop it when finished. Use `android_location` only when the task needs the phone\'s physical location. Use `android_notify` only to push a user-requested notification in APP connection mode. Use `android_notifications` to read recent buffered or currently active phone notifications when the task needs them; dismissed history and disconnected-period notifications are unavailable. Use `android_notification_watch` to manage notification-triggered Schedule automation rules only when the user asks for that. Notification content is sensitive: do not persist or echo it beyond the task. Load the `android-control` skill before a multi-step phone task.'

const SKILL_DESCRIPTION = 'Drive a physical Android phone over adb: lossless or fast buffered screenshots for vision, taps, swipes, keys, Unicode text input, UI-tree dumps, app launch, screen state and file transfer.'
const LOCATION_SKILL_DESCRIPTION = 'Read the Android phone\'s physical location (WGS84 coordinates, accuracy, age, provider) when a task needs it: last-known cache vs fresh fix, helper location permission, disabled location, timeouts and privacy.'

/**
 * Resolve the plugin state directory.
 * @returns {string}
 */
function resolveStateDir() {
  const home = process.env.DSH_HOME?.trim()
  return join(home && home !== '' ? home : join(homedir(), '.dsh'), 'android-control')
}

/**
 * Read this plugin package's version from its manifest beside index.js.
 * @returns {string | null} semantic version, or null when the manifest is unreadable
 */
function readHostVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : null
  } catch {
    return null
  }
}

/** Cached when the Host module loads; reload the plugin after a release to refresh it. */
const HOST_VERSION = readHostVersion()

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** @param {unknown} error */
function opErrorStatus(error) {
  const status = Number(error?.status)
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
}

/** @param {unknown} error */
function opErrorBody(error) {
  const extra = error?.extra
  const fields = extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}
  return { ok: false, ...fields, message: String(error?.message ?? error) }
}

/** @param {import('node:http').ServerResponse} res @param {unknown} error */
function sendOpError(res, error) {
  sendJson(res, opErrorStatus(error), opErrorBody(error))
}

/**
 * Read and parse a small JSON request body.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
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
        resolve(text === '' ? {} : JSON.parse(text))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

/**
 * Install the Android tools, skill and prompt guidance.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ adbPath?: unknown, ffmpegPath?: unknown }} [config] live plugin config (volatile refs)
 */
export function apply(ctx, config = {}) {
  const readExecutableSettings = () => ({
    adbPath: readExecutableSetting(config?.adbPath),
    ffmpegPath: readExecutableSetting(config?.ffmpegPath),
  })
  const initialExecutables = readExecutableSettings()
  const controller = new AndroidController({
    stateDir: resolveStateDir(),
    logger: ctx.logger,
    adbPathSetting: initialExecutables.adbPath,
    ffmpegPathSetting: initialExecutables.ffmpegPath,
  })
  let deviceListener = null
  ctx.on('loader/volatile-update', () => {
    controller.setExecutableSettings(readExecutableSettings())
    if (deviceListener !== null) void deviceListener.reconcile(readListenerSettings(config))
  })
  const transfers = new FileTransferManager({ controller, logger: ctx.logger })
  const inputSessions = new InputSessionStore()
  const location = new LocationService({
    controller,
    jarPath: fileURLToPath(new URL('./assets/dsh-location-probe.jar', import.meta.url)),
    logger: ctx.logger,
  })
  const debugEnabled = () => controller.config.debug === true
  const jarPath = fileURLToPath(new URL(`./assets/scrcpy-server-v${SCRCPY_VERSION}.jar`, import.meta.url))
  // The browser panel keeps its own stream instance so H.265/audio/60fps
  // settings never constrain the dedicated H.264 screenshot buffer.
  const scrcpy = new ScrcpyStream(controller, {
    jarPath,
    logger: ctx.logger,
    isDebug: debugEnabled,
    maxSize: controller.config.scrcpyMaxSize,
    bitRate: controller.config.scrcpyBitRate,
    maxFps: controller.config.scrcpyMaxFps,
  })
  const bufferScrcpy = new ScrcpyStream(controller, {
    jarPath,
    logger: ctx.logger,
    isDebug: debugEnabled,
    maxSize: controller.config.streamMaxSize,
    bitRate: controller.config.streamBitRate,
    maxFps: controller.config.streamMaxFps,
    codec: 'h264',
    audio: false,
  })
  const streamBuffer = new StreamBuffer({ controller, scrcpy: bufferScrcpy, logger: ctx.logger })
  ctx.effect(() => () => { void transfers.dispose() }, 'android-control.transfers')
  ctx.effect(() => () => {
    streamBuffer.dispose()
    void bufferScrcpy.dispose()
    void scrcpy.dispose()
  }, 'android-control.stream')

  const notificationCenterRef = { current: null }
  const scheduleState = { service: null }
  const mutatingTools = new Set([
    'android_screenshot',
    'android_tap',
    'android_swipe',
    'android_key',
    'android_text',
    'android_app',
    'android_screen',
    'android_shell',
  ])
  let notificationWatchTool = null
  for (const definition of createAndroidTools(ctx, controller, {
    visionHint: 'A vision-capable model is required to see the image; otherwise the PNG is saved to disk.',
    transfers,
    streamBuffer,
    location,
    getSchedule: () => scheduleState.service,
    onSelect: () => inputSessions.invalidate(),
  })) {
    if (definition.name === 'android_notification_watch') {
      notificationWatchTool = definition
      continue
    }
    if (mutatingTools.has(definition.name) && typeof definition.execute === 'function') {
      const execute = definition.execute
      definition.execute = async (...args) => {
        // Agent tools mutate focus/text behind the panel's back; drop the
        // cached field baseline before and after so the next panel edit
        // asks the client to resync instead of applying a stale diff.
        inputSessions.invalidate()
        try {
          return await execute(...args)
        } finally {
          inputSessions.invalidate()
        }
      }
    }
    ctx.tools.register(definition)
  }
  if (notificationWatchTool !== null) {
    const registerNotificationWatch = (scheduleScope) => {
      const schedule = scheduleScope.schedule
      scheduleState.service = schedule
      notificationCenterRef.current?.setSchedule(schedule)
      scheduleScope.effect(() => () => {
        if (scheduleState.service === schedule) scheduleState.service = null
        notificationCenterRef.current?.setSchedule(null)
      }, 'android-control.notifications.schedule')
      scheduleScope.tools.register(notificationWatchTool)
    }
    if (typeof ctx.inject === 'function') {
      ctx.inject(['schedule'], registerNotificationWatch)
    } else {
      const schedule = ctx.get?.('schedule')
      if (schedule) {
        scheduleState.service = schedule
        notificationCenterRef.current?.setSchedule(schedule)
        ctx.tools.register(notificationWatchTool)
      } else {
        ctx.logger?.warn?.('[android-control] Schedule service unavailable: notification-triggered automation disabled')
      }
    }
  }

  // Self-healing: after a boot that disabled Wireless debugging, restore the
  // wireless transport as soon as USB is back, without waiting for a tool call.
  ctx.effect(() => {
    void controller.maintain()
    const timer = setInterval(() => { void controller.maintain() }, 30_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'android-control.maintain')

  // Phase 2: the in-browser mirror. Both routes live on the Harness web server,
  // so they keep working through the operator's SSH tunnel; the browser's
  // session cookie authorizes them and no extra port is exposed.
  // Boot order can activate this plugin before `webServer`/`connection` exist,
  // so registration rides a scoped inject instead of a one-shot get().
  // Admission is the carrier's job: `webServer` runs its `webserver/authorize`
  // hook for every HTTP and upgrade route (default policy `required`), and the
  // connection service answers it with the Host/Origin fence plus the signed
  // session check. Handlers therefore run only for admitted requests, and must
  // not re-run the fence themselves (the old `connection.requestRejection` was
  // removed in DSH 0.2.2, and a thrown call turned every panel route into 403).
  const installMirror = (scope) => {
    const webServer = scope.webServer
    const hub = new MirrorHub(controller, {
      logger: ctx.logger,
      onFrameMeta: meta => { void controller.recordMirrorState(meta) },
      onActivityChange: (serial, active) => controller.notifyMirrorActivity(serial, active),
    })
    scope.effect(() => () => hub.dispose(), 'android-control.mirror')
    const fieldHelper = new FieldHelperClient(controller, { logger: ctx.logger })
    const ops = createOps({ controller, scrcpy, inputSessions, hub, fieldHelper, logger: ctx.logger })
    const register = (route, label) => scope.effect(() => {
      try {
        const dispose = webServer.register(route)
        ctx.logger?.info?.(`[android-control] mirror route ready: ${route.path}`)
        return dispose
      } catch (error) {
        ctx.logger?.warn?.(`[android-control] cannot register ${route.path}: ${String(error?.message ?? error)}`)
        return () => {}
      }
    }, label)

    const registerUpgradeRoute = (route, label) => scope.effect(() => {
      try {
        const dispose = webServer.registerUpgrade(route)
        ctx.logger?.info?.(`[android-control] upgrade route ready: ${route.path}`)
        return dispose
      } catch (error) {
        ctx.logger?.warn?.(`[android-control] cannot register ${route.path}: ${String(error?.message ?? error)}`)
        return () => {}
      }
    }, label)

    // Paired App device plane. A corrupt key/registry disables this plane only;
    // the existing adb tools and mirror remain available. Routes live on the
    // same DSH server, but the device-facing paths authenticate their own
    // signatures/tickets and never become DSH Peers.
    let devicePairing = null
    let deviceChannel = null
    let appDevices = null
    let devicePlane = null
    let listenerManager = null
    let notificationRulesAdapter = null
    try {
      devicePairing = new DevicePairingService({ stateDir: controller.stateDir, logger: ctx.logger })
      deviceChannel = new DeviceConnectionHub({ pairing: devicePairing, logger: ctx.logger })
      appDevices = new AppDeviceManager({ pairing: devicePairing, hub: deviceChannel, logger: ctx.logger })
      controller.appDevices = appDevices
      devicePlane = createDeviceRouteSet({
        pairing: devicePairing,
        hub: deviceChannel,
        logger: ctx.logger,
        listener: () => listenerManager,
        notifications: () => notificationRulesAdapter,
      })
      for (const route of devicePlane.routes) register(route, `android-control: ${route.path}`)
      for (const route of devicePlane.upgrades) registerUpgradeRoute(route, `android-control: ${route.path}`)
      scope.effect(() => () => {
        if (controller.appDevices === appDevices) controller.appDevices = null
        deviceChannel?.dispose()
      }, 'android-control.device-channel')
    } catch (error) {
      devicePlane = null
      if (controller.appDevices === appDevices) controller.appDevices = null
      deviceChannel?.dispose()
      ctx.logger?.warn?.(`[android-control] paired App device plane unavailable: ${String(error?.message ?? error)}`)
    }
    if (devicePairing !== null && deviceChannel !== null && appDevices !== null) {
      let notificationCenter = null
      try {
        notificationCenter = new AppNotificationCenter({
          stateDir: controller.stateDir,
          logger: ctx.logger,
        })
        notificationRulesAdapter = createNotificationRulesAdmin({
          center: notificationCenter,
          appDevices,
          getSchedule: () => scheduleState.service,
        })
        controller.appNotifications = notificationCenter
        notificationCenterRef.current = notificationCenter
        if (scheduleState.service !== null) notificationCenter.setSchedule(scheduleState.service)
        const stopEvents = deviceChannel.onEvent((event) => {
          if (event.name !== NOTIFICATION_EVENT_NAME) return
          const device = appDevices.find(event.deviceId)
          if (device === undefined || !device.online) return
          if (!device.scopes.includes(NOTIFICATIONS_SCOPE)) return
          if (!device.capabilities.includes(NOTIFICATIONS_CAPABILITY)) return
          notificationCenter.ingest(event.deviceId, event.data, device)
        })
        const stopInvalidation = devicePairing.onInvalidated((deviceId) => {
          notificationCenter.clearDevice(deviceId)
        })
        scope.effect(() => () => {
          stopEvents()
          stopInvalidation()
          if (notificationRulesAdapter !== null) notificationRulesAdapter = null
          notificationCenter.dispose()
          if (controller.appNotifications === notificationCenter) controller.appNotifications = null
          if (notificationCenterRef.current === notificationCenter) notificationCenterRef.current = null
        }, 'android-control.app-notifications')
      } catch (error) {
        if (notificationCenter !== null) {
          notificationRulesAdapter = null
          if (controller.appNotifications === notificationCenter) controller.appNotifications = null
          if (notificationCenterRef.current === notificationCenter) notificationCenterRef.current = null
          notificationCenter.dispose()
        }
        ctx.logger?.warn?.(`[android-control] notification center unavailable: ${String(error?.message ?? error)}`)
      }
    }
    if (devicePlane !== null && devicePairing !== null && deviceChannel !== null) {
      try {
        listenerManager = new DeviceListenerManager({
          routes: devicePlane.deviceRoutes,
          upgrades: devicePlane.deviceUpgrades,
          logger: ctx.logger,
          readSettings: () => readListenerSettings(config),
        })
        const manager = listenerManager
        deviceListener = manager
        scope.effect(() => {
          void manager.reconcile(readListenerSettings(config))
          return () => {
            if (deviceListener === manager) deviceListener = null
            return manager.dispose()
          }
        }, 'android-control.device-listener')
      } catch (error) {
        listenerManager = null
        ctx.logger?.warn?.(`[android-control] device listener unavailable: ${String(error?.message ?? error)}`)
      }
    }

    register({
      kind: 'exact',
      path: MIRROR_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        res.writeHead(200, {
          'content-type': 'multipart/x-mixed-replace; boundary=frame',
          'cache-control': 'no-store, no-cache, must-revalidate',
          'pragma': 'no-cache',
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        const write = (frame) => {
          if (res.writableEnded || res.destroyed) return
          res.write(`--frame\r\ncontent-type: ${frame.mediaType}\r\ncontent-length: ${frame.data.length}\r\n\r\n`)
          res.write(frame.data)
          res.write('\r\n')
        }
        const unsubscribe = hub.subscribe(write)
        req.on('close', unsubscribe)
        res.on('close', unsubscribe)
      },
    }, `android-control: GET ${MIRROR_PATH}`)

    register({
      kind: 'exact',
      path: TAP_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.tap(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${TAP_PATH}`)

    registerUpgradeRoute({
      path: WS_PATH,
      // The carrier admitted the upgrade (fence + session) before this handler.
      handler: (req, socket) => {
        if (!acceptWebSocket(req, socket)) return
        socket.setNoDelay(true)
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        const requested = params.get('codec')
        const requestedCodec = requested === 'h265' ? 'h265' : 'h264'
        const requestedAudio = params.get('audio') === 'opus'
        const diag = (record) => {
          if (!debugEnabled()) return
          try {
            appendFileSync(join(controller.stateDir, 'stream.log'), `${new Date().toISOString()} ws ${JSON.stringify(record)}\n`)
          } catch {
            // Diagnostics only.
          }
        }
        diag({ event: 'ws-open', requestedCodec, requestedAudio })
        const unsubscribe = scrcpy.subscribe((event) => {
          if (socket.destroyed) return
          if (event.type === 'error') {
            diag({ event: 'ws-stream-error', message: event.message })
            socket.destroy()
            return
          }
          if (event.type === 'meta') {
            diag({ event: 'ws-meta', codec: event.codec, description: event.description !== null && event.description !== undefined })
          } else if (event.type === 'packet') {
            if (!event.config) diag({ event: 'ws-first-packet', key: event.key, bytes: event.payload.length })
          } else if (event.type === 'audio-meta') {
            diag({ event: 'ws-audio-meta', codec: event.codec, sampleRate: event.sampleRate, channels: event.channels, description: event.description !== null && event.description !== undefined })
          } else if (event.type === 'audio-error') {
            diag({ event: 'ws-audio-error', message: event.message })
          }
          const encoded = encodeLiveWsEvent(event, requestedAudio)
          if (encoded === null) return
          socket.write(websocketFrame(encoded.kind === 'text' ? 0x1 : 0x2,
            encoded.kind === 'text' ? Buffer.from(encoded.data) : encoded.data))
        }, requestedCodec, { audio: requestedAudio })
        const cleanup = () => {
          diag({ event: 'ws-close' })
          unsubscribe()
        }
        socket.on('close', cleanup)
        socket.on('error', cleanup)
        // A client close frame is enough to tear the stream down.
        socket.on('data', (chunk) => {
          if (chunk.length > 0 && (chunk[0] & 0x0f) === 0x8) socket.destroy()
        })
      },
    }, `android-control: WS ${WS_PATH}`)

    let infoCache = null
    const readDeviceInfo = async () => {
      const device = await controller.resolve()
      const serial = device.serial
      const cached = infoCache !== null && infoCache.serial === serial && Date.now() - infoCache.at < 60_000
      if (device.transport === 'app') {
        const appDevice = controller.appDevices?.find(device.appDeviceId)
        let base
        if (cached) {
          base = infoCache.data
        } else {
          let statusDevice = {}
          try {
            statusDevice = JSON.parse(await controller.status())?.device ?? {}
          } catch {
            statusDevice = {}
          }
          const size = await controller.deviceSize(serial)
          base = {
            transport: 'app',
            appMode: true,
            model: appDevice?.model || statusDevice.model || 'Android',
            brand: appDevice?.manufacturer || '',
            android: appDevice?.androidVersion || statusDevice.androidVersion || '',
            name: appDevice?.name || '',
            deviceWidth: size.width,
            deviceHeight: size.height,
          }
          infoCache = { at: Date.now(), serial, data: base }
        }
        // Capability/backend state stays outside the 60s static cache: the
        // helper can gain or lose Shizuku/accessibility permissions at any time.
        const snapshot = deviceSnapshot({
          online: appDevice?.online === true,
          scopes: appDevice?.scopes ?? [],
          capabilities: appDevice?.capabilities ?? [],
          operationStates: appDevice?.operationStates ?? null,
          backendStates: appDevice?.backendStates ?? null,
        })
        const videoAvailable = evaluateCapability(snapshot, 'scrcpy.h264').available
        const audioAvailable = evaluateCapability(snapshot, 'scrcpy.audio').available
        const hevcAvailable = evaluateCapability(snapshot, 'scrcpy.h265').available
        const imageAvailable = evaluateCapability(snapshot, 'screen.capture').available
        const fileRoots = (Array.isArray(controller.config?.fileRoots)
          ? controller.config.fileRoots : ['/sdcard', '/data/local/tmp'])
          .filter(root => typeof root === 'string' && root.length > 0)
          .map(root => {
            const shared = root === '/sdcard' || root.startsWith('/storage/emulated/')
              || root.startsWith('/storage/self/primary')
            const native = evaluateCapability(snapshot, 'files.shared')
            const privileged = evaluateCapability(snapshot, 'files.privileged')
            const useNative = shared && native.available
            return {
              path: root,
              available: useNative || privileged.available,
              backend: useNative ? 'native' : (privileged.available ? 'shizuku' : null),
              message: useNative ? '' : privileged.available ? '' : (shared ? native.text : privileged.text),
            }
          })
        return {
          ...base,
          stayAwake: null,
          hevcHardwareEncoder: hevcAvailable,
          audioCaptureSupported: audioAvailable,
          videoStreamAvailable: videoAvailable,
          imageStreamAvailable: imageAvailable,
          appConnection: snapshot,
          fileRoots,
        }
      }
      const encoderProbe = cached ? null : scrcpy.probeEncoders().catch(() => null)
      // The stay-awake switch can change on the phone side at any time, so
      // always read it fresh while the slower static info stays cached.
      let stayAwake = null
      try {
        stayAwake = (await controller.readStayAwake(serial)).on
      } catch {
        stayAwake = null
      }
      if (cached) {
        return { ...infoCache.data, stayAwake }
      }
      const read = async (command) => {
        try {
          return String(await controller.shell(serial, command) ?? '').trim()
        } catch {
          return ''
        }
      }
      const model = await read('getprop ro.product.model')
      const brand = await read('getprop ro.product.brand')
      const android = await read('getprop ro.build.version.release')
      const sdk = Number.parseInt(await read('getprop ro.build.version.sdk'), 10)
      let name = await read('settings get global device_name')
      if (name === '' || name === 'null') name = await read('settings get secure bluetooth_name')
      const size = await controller.deviceSize(serial)
      const encoders = encoderProbe === null ? null : await encoderProbe
      const data = {
        transport: device.transport,
        model: model === '' ? 'Android' : model,
        brand,
        android,
        name: name === 'null' ? '' : name,
        deviceWidth: size.width,
        deviceHeight: size.height,
        hevcHardwareEncoder: encoders === null ? null : encoders.h265?.hardware === true,
        audioCaptureSupported: Number.isFinite(sdk) ? sdk >= 30 : null,
      }
      infoCache = { at: Date.now(), serial, data }
      return { ...data, stayAwake }
    }

    register({
      kind: 'exact',
      path: VERSION_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        sendJson(res, 200, { name: 'dsh-android-control', version: HOST_VERSION })
      },
    }, `android-control: GET ${VERSION_PATH}`)

    register({
      kind: 'exact',
      path: INFO_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          sendJson(res, 200, { ...(await readDeviceInfo()), debug: debugEnabled() })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET ${INFO_PATH}`)

    register({
      kind: 'exact',
      path: STAY_AWAKE_PATH,
      handler: async (req, res) => {
        if (req.method === 'GET' || req.method === 'HEAD') {
          if (req.method === 'HEAD') {
            res.writeHead(200, { 'content-type': 'application/json' }).end()
            return
          }
          try {
            const device = await controller.resolve()
            const state = await controller.readStayAwake(device.serial)
            sendJson(res, 200, { ok: true, on: state.on, value: state.value })
          } catch (error) {
            sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
          }
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, HEAD, POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 4 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        if (typeof body.on !== 'boolean') {
          sendJson(res, 400, { ok: false, message: 'on must be a boolean' })
          return
        }
        try {
          const result = await controller.exclusive(async () => {
            const device = await controller.resolve()
            return controller.setStayAwake(device.serial, body.on === true)
          })
          infoCache = null
          if (!result.applied) {
            sendJson(res, 409, {
              ok: false,
              on: result.on,
              value: result.value,
              message: `无法切换“充电时屏幕不休眠”：${result.detail ?? '手机设置未改变'}`,
            })
            return
          }
          sendJson(res, 200, { ok: true, on: result.on, applied: true, value: result.value })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET/POST ${STAY_AWAKE_PATH}`)

    register({
      kind: 'exact',
      path: WAKE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        try {
          sendJson(res, 200, await ops.wake())
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${WAKE_PATH}`)

    register({
      kind: 'exact',
      path: CLIPBOARD_READ_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 4 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops['clipboard.read'](body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${CLIPBOARD_READ_PATH}`)

    register({
      kind: 'exact',
      path: CLIPBOARD_WRITE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, CLIPBOARD_BODY_LIMIT)
        } catch (error) {
          const tooLarge = /body too large/i.test(String(error?.message ?? ''))
          sendJson(res, tooLarge ? 413 : 400, {
            ok: false,
            message: tooLarge ? '剪贴板文本请求过大' : 'invalid JSON body',
            code: tooLarge ? 'clipboard_too_large' : 'invalid_request',
          })
          return
        }
        try {
          sendJson(res, 200, await ops['clipboard.write'](body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${CLIPBOARD_WRITE_PATH}`)

    register({
      kind: 'exact',
      path: FIELD_PATH,
      handler: async (req, res) => {
        if (req.method === 'POST') {
          let body
          try {
            body = await readJsonBody(req, 4 * 1024)
          } catch (error) {
            sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
            return
          }
          try {
            sendJson(res, 200, await ops['field.prepare'](body))
          } catch (error) {
            sendOpError(res, error)
          }
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD, POST' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          sendJson(res, 200, await ops['field.read']())
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: GET ${FIELD_PATH}`)

    register({
      kind: 'exact',
      path: SECURE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          sendJson(res, 200, await ops['secure.get']())
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: GET ${SECURE_PATH}`)

    register({
      kind: 'exact',
      path: HOLD_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch (error) {
          sendOpError(res, error)
          return
        }
        try {
          sendJson(res, 200, await ops.hold(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${HOLD_PATH}`)

    register({
      kind: 'exact',
      path: MOVE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch (error) {
          sendOpError(res, error)
          return
        }
        try {
          sendJson(res, 200, await ops.move(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${MOVE_PATH}`)

    register({
      kind: 'exact',
      path: RELEASE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch {
          body = undefined
        }
        try {
          sendJson(res, 200, await ops.release(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${RELEASE_PATH}`)

    register({
      kind: 'exact',
      path: DRAG_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.drag(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${DRAG_PATH}`)

    register({
      kind: 'exact',
      path: DEVICES_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          const devices = await controller.listDeviceGroups()
          sendJson(res, 200, { devices })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET ${DEVICES_PATH}`)

    register({
      kind: 'exact',
      path: SELECT_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const serial = typeof body.serial === 'string' ? body.serial : ''
        if (serial === '') {
          sendJson(res, 400, { ok: false, message: 'serial is required' })
          return
        }
        try {
          const device = await controller.selectDevice(serial)
          inputSessions.invalidate()
          ctx.logger?.info?.(`[android-control] active device → ${serial} (${device.transport})`)
          sendJson(res, 200, { ok: true, serial: device.serial, transport: device.transport })
        } catch (error) {
          sendJson(res, 409, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${SELECT_PATH}`)

    register({
      kind: 'exact',
      path: IME_PATH,
      handler: async (req, res) => {
        if (req.method === 'POST') {
          let body
          try {
            body = await readJsonBody(req, 4 * 1024)
          } catch (error) {
            sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
            return
          }
          try {
            sendJson(res, 200, await ops['ime.set'](body))
          } catch (error) {
            sendOpError(res, error)
          }
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD, POST' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          sendJson(res, 200, await ops['ime.get']())
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: GET/POST ${IME_PATH}`)

    register({
      kind: 'exact',
      path: KEY_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 4 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.key(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${KEY_PATH}`)

    // The generic panel channel and its legacy capture-mode alias. Both are
    // admitted by the DSH carrier before the handler runs and share one
    // transport-neutral ops table with the HTTP routes above.
    const panelChannel = createPanelChannelHandler({
      ops,
      lanes: OP_LANES,
      logger: ctx.logger,
      maxMessageBytes: PANEL_MAX_MESSAGE_BYTES,
    })
    registerUpgradeRoute({
      path: PANEL_WS_PATH,
      handler: panelChannel,
    }, `android-control: WS ${PANEL_WS_PATH}`)
    registerUpgradeRoute({
      path: KEY_WS_PATH,
      handler: panelChannel,
    }, `android-control: WS ${KEY_WS_PATH}`)

    register({
      kind: 'exact',
      path: TEXT_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 16 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.text(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${TEXT_PATH}`)

    register({
      kind: 'exact',
      path: INPUT_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 256 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.input(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${INPUT_PATH}`)

    register({
      kind: 'exact',
      path: DEBUG_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        try {
          const body = await readJsonBody(req)
          controller.config.debug = body.on === true
          const configPath = join(controller.stateDir, 'config.json')
          let stored = {}
          try {
            const parsed = JSON.parse(await readFile(configPath, 'utf8'))
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed
          } catch {
            // First save: keep only the explicit debug switch so runtime paths are not persisted.
          }
          stored.debug = controller.config.debug
          try {
            await writeFile(configPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
          } catch {
            // Persisting is best effort; the in-memory switch still applies.
          }
          ctx.logger?.info?.(`[android-control] diagnostics ${controller.config.debug ? 'enabled' : 'disabled'}`)
          sendJson(res, 200, { ok: true, debug: controller.config.debug })
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${DEBUG_PATH}`)

    register({
      kind: 'exact',
      path: DIAG_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        // Diagnostics are inert unless the debug switch is on.
        if (!debugEnabled()) {
          req.resume()
          res.writeHead(204).end()
          return
        }
        try {
          const body = await readJsonBody(req)
          appendFileSync(join(controller.stateDir, 'stream.log'), `${new Date().toISOString()} client ${JSON.stringify(body)}\n`)
        } catch {
          // Diagnostics only.
        }
        res.writeHead(204).end()
      },
    }, `android-control: POST ${DIAG_PATH}`)

    register({
      kind: 'exact',
      path: H264_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' }).end()
          return
        }
        const requested = new URL(req.url ?? '/', 'http://localhost').searchParams.get('codec')
        const requestedCodec = requested === 'h265' ? 'h265' : 'h264'
        const diag = (record) => {
          if (!debugEnabled()) return
          try {
            appendFileSync(join(controller.stateDir, 'stream.log'), `${new Date().toISOString()} route ${JSON.stringify(record)}\n`)
          } catch {
            // Diagnostics must never break the stream.
          }
        }
        diag({ event: 'route-open' })
        let started = false
        let sentPackets = 0
        let sentBytes = 0
        let sentKey = false
        const pending = []
        const unsubscribe = scrcpy.subscribe((event) => {
          if (res.writableEnded || res.destroyed) return
          if (event.type === 'error') {
            res.destroy()
            return
          }
          if (!started) {
            if (event.type !== 'meta') {
              if (event.type === 'packet') pending.push(event)
              return
            }
            started = true
            diag({ event: 'route-meta', codec: event.codec, description: event.description !== null && event.description !== undefined })
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'cache-control': 'no-store',
              'pragma': 'no-cache',
              'x-accel-buffering': 'no',
              connection: 'keep-alive',
            })
            res.write(`${JSON.stringify({
              v: 1,
              codec: event.codec,
              width: event.width,
              height: event.height,
              // avcC for H.264: lets hardware-backed decoders skip in-band SPS/PPS.
              description: event.description ? Buffer.from(event.description).toString('base64') : null,
            })}\n`)
            for (const packet of pending) {
              res.write(packet.header)
              res.write(packet.payload)
            }
            pending.length = 0
            return
          }
          if (event.type === 'packet') {
            res.write(event.header)
            res.write(event.payload)
            sentPackets += 1
            sentBytes += 12 + event.payload.length
            if (!event.config && event.key && !sentKey) {
              sentKey = true
              diag({ event: 'route-key', sentPackets, bytes: event.payload.length })
            }
          }
        }, requestedCodec)
        const closeRoute = () => {
          diag({ event: 'route-close', sentPackets, sentBytes, sentKey })
          unsubscribe()
        }
        req.on('close', closeRoute)
        res.on('close', closeRoute)
      },
    }, `android-control: GET ${H264_PATH}`)

    register({
      kind: 'exact',
      path: SWIPE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.swipe(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${SWIPE_PATH}`)

    register({
      kind: 'exact',
      path: SCROLL_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 4 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await ops.scroll(body))
        } catch (error) {
          sendOpError(res, error)
        }
      },
    }, `android-control: POST ${SCROLL_PATH}`)

    const fileRoutes = createFileRouteHandlers({ transfers, readJsonBody })
    register({
      kind: 'exact',
      path: FILES_LIST_PATH,
      handler: (req, res) => fileRoutes.list(req, res),
    }, `android-control: POST ${FILES_LIST_PATH}`)
    register({
      kind: 'exact',
      path: FILES_UPLOAD_PATH,
      handler: (req, res) => fileRoutes.upload(req, res),
    }, `android-control: POST ${FILES_UPLOAD_PATH}`)
    register({
      kind: 'exact',
      path: FILES_DOWNLOAD_PATH,
      handler: (req, res) => fileRoutes.download(req, res),
    }, `android-control: POST ${FILES_DOWNLOAD_PATH}`)
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], installMirror)
  } else {
    const webServer = ctx.get('webServer')
    // `connection` is not used here, but without it `webserver/authorize` has no
    // admission provider and every registered route would answer 503.
    const connection = ctx.get('connection')
    if (webServer && connection) {
      installMirror({ webServer, connection, effect: (fn, label) => ctx.effect(fn, label) })
    } else {
      ctx.logger?.warn?.('[android-control] webServer or connection service unavailable: the live mirror stays disabled')
    }
  }

  ctx.systemPrompt.section({
    name: 'tool:android-control',
    order: SECTION_ORDER,
    text: GUIDANCE,
  })

  const skills = ctx.get('skills')
  if (skills) {
    for (const skill of [
      { name: 'android-control', description: SKILL_DESCRIPTION, file: './lib/skill.md' },
      { name: 'android-location', description: LOCATION_SKILL_DESCRIPTION, file: './lib/location-skill.md' },
    ]) {
      let content = ''
      try {
        content = readFileSync(new URL(skill.file, import.meta.url), 'utf8')
      } catch (error) {
        ctx.logger?.warn?.(`[android-control] skill ${skill.name} body unavailable: ${error?.message ?? error}`)
      }
      if (content !== '') {
        ctx.effect(() => skills.register({
          name: skill.name,
          description: skill.description,
          source: 'runtime',
          content,
        }), `${skill.name}.skill`)
      }
    }
  }
}
