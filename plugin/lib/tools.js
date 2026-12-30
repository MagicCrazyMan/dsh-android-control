/**
 * Model-facing tool definitions for the Android controller.
 *
 * The tools are intentionally thin: each one resolves a usable adb serial,
 * runs one shell-level operation, and returns compact JSON (or an image for
 * screenshots). The observation/action guidance lives in the skill instead of
 * being repeated in every description.
 * @module dsh-android-control/tools
 */

import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { normalizeTtlSeconds } from './buffer.js'
import { normalizeNotificationInput } from './notifications.js'
import { PACKAGE_PATTERN } from './app-notifications.js'

const TEXT_OUTPUT = {
  schema: {},
  render: (_args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }],
}

/**
 * @param {{ name: string, description: string, parameters: object, output?: object, timeoutMs?: number, execute: Function }} definition
 * @returns {object} registry-ready tool definition.
 */
function tool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: definition.output ?? TEXT_OUTPUT,
    ...definition.timeoutMs === undefined ? {} : { timeoutMs: definition.timeoutMs },
    execute: definition.execute,
  }
}

/** @param {unknown} value @param {string} name @returns {number} */
function requireNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`)
  return value
}

/** @param {unknown} value @param {string} name @returns {string} */
function requireString(value, name) {
  if (typeof value !== 'string' || value === '') throw new Error(`${name} must be a non-empty string`)
  return value
}

/** @param {string} root @param {string} target */
function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Resolve the Session working directory through DSH's working-directory service. */
async function sessionWorkspace(ctx, exec) {
  const workingDirectory = ctx.get?.('workingDirectory')
  if (!workingDirectory || typeof workingDirectory.ensure !== 'function' || !exec?.agent) {
    throw new Error('file transfer tools require a Session working-directory service and Agent context')
  }
  const cwd = await workingDirectory.ensure(exec.agent, exec.signal)
  if (typeof cwd !== 'string' || cwd === '') throw new Error('Session working directory is unavailable')
  return realpath(cwd)
}

/** Resolve an existing regular host file inside the Session workspace. */
async function workspaceSourceFile(ctx, exec, input) {
  const cwd = await sessionWorkspace(ctx, exec)
  const candidate = isAbsolute(input) ? input : resolve(cwd, input)
  let real
  try {
    real = await realpath(candidate)
  } catch {
    throw new Error(`local file not found: ${input}`)
  }
  if (!isInside(cwd, real)) throw new Error(`local path is outside the Session workspace: ${input}`)
  const info = await stat(real)
  if (!info.isFile()) throw new Error(`local path is not a regular file: ${input}`)
  return real
}

/** Resolve a host destination inside the Session workspace (parent must exist). */
async function workspaceDestFile(ctx, exec, input, remotePath) {
  const cwd = await sessionWorkspace(ctx, exec)
  let raw
  if (input === undefined) {
    const remoteName = posix.basename(String(remotePath).replace(/\/+$/, ''))
    if (remoteName === '' || remoteName === '.' || remoteName === '..') throw new Error('remotePath has no usable filename; pass localPath')
    raw = join(cwd, remoteName)
  } else {
    raw = isAbsolute(input) ? input : resolve(cwd, input)
  }
  const parent = dirname(raw)
  let realParent
  try {
    realParent = await realpath(parent)
  } catch {
    throw new Error(`local destination directory not found: ${input ?? raw}`)
  }
  if (!isInside(cwd, realParent)) throw new Error(`local path is outside the Session workspace: ${input ?? raw}`)
  const name = basename(raw)
  if (name === '' || name === '.' || name === '..') throw new Error('localPath must name a file')
  const target = join(realParent, name)
  if (!isInside(cwd, target)) throw new Error(`local path is outside the Session workspace: ${input ?? raw}`)
  const existing = await lstat(target).catch(() => null)
  if (existing?.isSymbolicLink()) throw new Error(`refusing to overwrite a local symbolic link: ${input ?? raw}`)
  return target
}

/**
 * Build every tool definition for one controller.
 * @param {object} ctx Cordis plugin context (tools, attachments, llm, ...).
 * @param {import('./device.js').AndroidController} controller
 * @param {{ visionHint: string, transfers?: object, streamBuffer?: import('./buffer.js').StreamBuffer }} options
 * @returns {object[]} tool definitions.
 */
export function createAndroidTools(ctx, controller, options) {
  const transfers = options?.transfers
  const streamBuffer = options?.streamBuffer
  const getSchedule = options?.getSchedule
  /** @param {any} exec */
  const agentId = exec => exec?.agent?.id ?? 'default'

  /**
   * Convert a point in the last screenshot's image space to device pixels.
   * @param {number} x @param {number} y @param {boolean} deviceSpace @param {string} agent
   */
  function toDevicePoint(x, y, deviceSpace, agent) {
    const space = controller.shotSpaces.get(agent)
    if (deviceSpace || !space) return { x: Math.round(x), y: Math.round(y) }
    const scaleX = space.deviceWidth / space.imageWidth
    const scaleY = space.deviceHeight / space.imageHeight
    return { x: Math.round(x * scaleX), y: Math.round(y * scaleY) }
  }

  /** @param {any} exec @param {string} elementId */
  function elementCenter(exec, elementId) {
    const nodes = controller.uiNodes?.get(agentId(exec))
    const node = nodes?.get(elementId)
    if (!node) throw new Error(`unknown element id "${elementId}"; call android_ui first and use an id from its output`)
    return node.center
  }

  return [
    tool({
      name: 'android_status',
      description: 'Report the Android phone connection (USB/Wi-Fi), model, Android version, display size, foreground app, screen and battery state. Use it first when a call seems to target the wrong device or nothing responds.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      timeoutMs: 60_000,
      async execute(_args, exec) {
        exec.signal?.throwIfAborted()
        return JSON.parse(await controller.status())
      },
    }),

    tool({
      name: 'android_location',
      description: 'Report the phone\'s physical location (WGS84 latitude/longitude, accuracy, age, provider) from its cached last-known fix, or request a fresh fix when fresh is true or no cached fix exists. Use only when the task actually needs the phone\'s location; Location must be enabled on the phone.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fresh: {
            type: 'boolean',
            description: 'Request a new location fix instead of returning a cached last-known fix. May take several seconds and activate GPS/network location.',
          },
          timeoutMs: {
            type: 'number',
            description: 'Maximum wait for a fresh fix in milliseconds (1000-30000, default 10000).',
          },
        },
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const location = options.location
        if (!location) throw new Error('location service is unavailable')
        const fresh = args.fresh === true
        let timeoutMs = 10_000
        if (args.timeoutMs !== undefined) {
          const requested = requireNumber(args.timeoutMs, 'timeoutMs')
          timeoutMs = Math.max(1_000, Math.min(30_000, Math.round(requested)))
        }
        const result = await location.query({ fresh, timeoutMs, signal: exec.signal })
        exec.signal?.throwIfAborted()
        return result
      },
    }),

    tool({
      name: 'android_notify',
      description: 'Push a notification to the phone\'s notification shade in APP connection mode. Requires a paired APP device with the "notify" scope and Android notification permission; adb mode is not supported. Use only when the user asks you to notify them or a task explicitly calls for a phone notification.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: {
            type: 'string',
            description: 'Notification title; defaults to "DSH 通知". Max 120 characters.',
          },
          text: {
            type: 'string',
            description: 'Notification body text; required, non-empty, max 2000 characters. Newlines are preserved.',
          },
        },
        required: ['text'],
      },
      timeoutMs: 30_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const input = normalizeNotificationInput(args)
          const device = await controller.resolve()
          if (device.transport !== 'app') {
            throw new Error('android_notify is only supported for paired APP devices; adb mode is not supported')
          }
          const result = await controller.appNotify(device.serial, input)
          exec.signal?.throwIfAborted()
          return result
        })
      },
    }),

    tool({
      name: 'android_notifications',
      description: 'Read phone notifications in APP connection mode. Requires a paired APP device with the "notifications" scope ("读取通知") and the helper notification-access grant; adb mode is not supported. "list" returns recent notifications received in memory by this Host while connected; "active" asks the phone for notifications currently in the notification shade, including ones posted before the helper started. Dismissed history is never available.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'active'],
            description: '"list": recent Host-buffered notifications; "active": current phone notification shade snapshot.',
          },
          packages: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 20,
            description: 'Optional Android package names to include, e.g. ["com.tencent.mm"].',
          },
          includeOngoing: {
            type: 'boolean',
            description: 'Include ongoing notifications (media playback, downloads, etc.). Defaults to false.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: 'Maximum items to return, 1-100; defaults to 20.',
          },
          includeImages: {
            type: 'boolean',
            description: 'Attach available notification pictures, large icons and small icons to the tool result as images. Defaults to true when the model accepts images; set false to return metadata only.',
          },
          imageLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            description: 'Maximum notification images to attach, 1-8; defaults to 4. Pictures are preferred over large icons over small icons.',
          },
        },
        required: ['action'],
      },
      timeoutMs: 30_000,
      output: {
        schema: {},
        render: (_args, value) => {
          const { attachmentRefs, ...meta } = value
          const blocks = [{ type: 'text', text: JSON.stringify(meta, null, 2) }]
          for (const attachment of attachmentRefs ?? []) blocks.push({ type: 'image', attachment })
          return blocks
        },
      },
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const action = args.action
        if (action !== 'list' && action !== 'active') throw new Error('action must be "list" or "active"')
        let packages
        if (args.packages !== undefined) {
          if (!Array.isArray(args.packages) || args.packages.length > 20) {
            throw new Error('packages must be an array of at most 20 package names')
          }
          packages = []
          for (const value of args.packages) {
            if (typeof value !== 'string' || !PACKAGE_PATTERN.test(value)) {
              throw new Error('packages must contain valid Android package names')
            }
            if (!packages.includes(value)) packages.push(value)
          }
        }
        let limit = 20
        if (args.limit !== undefined) {
          if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) {
            throw new Error('limit must be an integer from 1 to 100')
          }
          limit = args.limit
        }
        let imageLimit = 4
        if (args.imageLimit !== undefined) {
          if (!Number.isInteger(args.imageLimit) || args.imageLimit < 1 || args.imageLimit > 8) {
            throw new Error('imageLimit must be an integer from 1 to 8')
          }
          imageLimit = args.imageLimit
        }
        const includeImages = args.includeImages !== false
        return controller.exclusive(async () => {
          const device = await controller.resolve()
          if (device.transport !== 'app') {
            throw new Error('android_notifications is only supported for paired APP devices; adb mode is not supported')
          }
          const input = {
            ...(packages === undefined ? {} : { packages }),
            includeOngoing: args.includeOngoing === true,
            limit,
          }
          const result = action === 'active'
            ? await controller.appNotificationsActive(device.serial, input)
            : controller.appNotificationsList(device.serial, input)
          exec.signal?.throwIfAborted()
          const imageMeta = []
          const imageErrors = []
          const attachmentRefs = []
          let imageWarning = null
          if (includeImages) {
            const candidates = []
            for (const kind of ['picture', 'largeIcon', 'smallIcon']) {
              for (const item of result.items ?? []) {
                if (Array.isArray(item.images) && item.images.includes(kind)) {
                  candidates.push({ item, kind })
                }
              }
            }
            if (candidates.length > imageLimit) {
              imageWarning = `Only the first ${imageLimit} of ${candidates.length} available notification images are attached.`
            }
            const selected = candidates.slice(0, imageLimit)
            if (selected.length > 0) {
              const attachments = ctx.get?.('attachments')
              if (!attachments || typeof attachments.saveImages !== 'function') {
                imageWarning = 'The attachments service is unavailable; notification images were not attached.'
              } else {
                let visionSupported = true
                const llm = ctx.get?.('llm')
                const routed = exec.agent?.session?.requestHeader?.()?.config
                const provider = routed?.provider ?? exec.agent?.options?.provider
                const model = routed?.model ?? exec.agent?.options?.model
                if (llm && provider !== undefined && model !== undefined) {
                  try {
                    const info = await llm.resolveModelInfo(provider, model, exec.signal)
                    visionSupported = info.inputModalities?.includes('image') === true
                  } catch {
                    visionSupported = true
                  }
                }
                if (!visionSupported) {
                  imageWarning = 'The selected model does not declare image input, so notification images were not attached.'
                } else {
                  const fetched = []
                  for (const { item, kind } of selected) {
                    exec.signal?.throwIfAborted()
                    try {
                      const image = await controller.appNotificationImage(device.serial, { id: item.id, kind })
                      fetched.push({ item, image })
                    } catch (error) {
                      imageErrors.push({
                        notificationId: item.id,
                        kind,
                        error: String(error?.message ?? error).slice(0, 200),
                      })
                    }
                  }
                  if (fetched.length > 0) {
                    try {
                      const refs = await attachments.saveImages(fetched.map(entry => ({
                        data: entry.image.data,
                        mediaType: entry.image.mediaType,
                      })))
                      for (let index = 0; index < fetched.length; index += 1) {
                        const ref = refs[index]
                        if (!ref) continue
                        attachmentRefs.push(ref)
                        imageMeta.push({
                          notificationId: fetched[index].item.id,
                          kind: fetched[index].image.kind,
                          mediaType: fetched[index].image.mediaType,
                          width: fetched[index].image.width,
                          height: fetched[index].image.height,
                          bytes: fetched[index].image.bytes,
                        })
                      }
                    } catch (error) {
                      imageWarning = `Notification image attachment failed: ${String(error?.message ?? error).slice(0, 200)}`
                    }
                  }
                }
              }
            }
          }
          return {
            ...result,
            device: device.serial,
            images: imageMeta,
            ...(imageErrors.length > 0 ? { imageErrors } : {}),
            ...(imageWarning !== null ? { imageWarning } : {}),
            attachmentRefs,
          }
        })
      },
    }),

    tool({
      name: 'android_notification_watch',
      description: 'Manage notification-triggered automation rules. A matching phone notification is delivered as an observation to an existing active Schedule task created with schedule_create. Requires a paired APP device with the "notifications" scope ("读取通知"), helper notification-access, and the DSH Schedule service. Only notifications received while the helper is connected trigger rules; pre-existing active notifications are never replayed. Use actions create, list, or delete.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'list', 'delete'],
            description: 'create a rule, list rules, or delete a rule.',
          },
          taskId: {
            type: 'string',
            description: 'create: id of an existing active Schedule task (from schedule_create) to receive matching notifications.',
          },
          name: {
            type: 'string',
            description: 'create: optional short human-readable rule name shown in the device settings page (max 100 characters).',
          },
          description: {
            type: 'string',
            description: 'create: optional description of what this rule is for, shown in the settings page (max 500 characters).',
          },
          packages: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 20,
            description: 'create: non-empty allowlist of Android package names to match.',
          },
          titleContains: {
            type: 'string',
            description: 'create: optional case-insensitive title substring.',
          },
          textContains: {
            type: 'string',
            description: 'create: optional case-insensitive body substring.',
          },
          includeOngoing: {
            type: 'boolean',
            description: 'create: include ongoing notifications. Defaults to false.',
          },
          includeText: {
            type: 'boolean',
            description: 'create: include notification body text in the observation. Defaults to true.',
          },
          minIntervalSeconds: {
            type: 'integer',
            minimum: 5,
            maximum: 3600,
            description: 'create: minimum seconds between deliveries for this rule; 5-3600, default 30.',
          },
          ruleId: {
            type: 'string',
            description: 'delete: rule id returned by list or create.',
          },
        },
        required: ['action'],
      },
      timeoutMs: 30_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const action = args.action
        if (action !== 'create' && action !== 'list' && action !== 'delete') {
          throw new Error('action must be "create", "list", or "delete"')
        }
        return controller.exclusive(async () => {
          const device = await controller.resolve()
          if (device.transport !== 'app') {
            throw new Error('android_notification_watch is only supported for paired APP devices; adb mode is not supported')
          }
          if (action === 'list') {
            return {
              ok: true,
              serial: device.serial,
              deviceInfo: controller.appDeviceInfo?.(device.serial) ?? null,
              rules: controller.appNotificationRules(device.serial),
            }
          }
          if (action === 'delete') {
            if (typeof args.ruleId !== 'string' || args.ruleId.trim() === '') {
              throw new Error('ruleId is required to delete a notification rule')
            }
            const removed = controller.appNotificationRuleDelete(device.serial, args.ruleId.trim())
            if (!removed) throw new Error('notification rule not found for the selected APP device')
            return {
              ok: true,
              serial: device.serial,
              deviceInfo: controller.appDeviceInfo?.(device.serial) ?? null,
              deleted: true,
              ruleId: args.ruleId.trim(),
            }
          }
          const schedule = typeof getSchedule === 'function' ? getSchedule() : null
          if (!schedule) {
            throw new Error('Schedule service is unavailable; cannot create notification-triggered automation rules')
          }
          if (typeof args.taskId !== 'string' || args.taskId.trim() === '') {
            throw new Error('taskId is required to create a notification rule')
          }
          const taskId = args.taskId.trim()
          const task = await schedule.view({ id: taskId })
          if (task?.code === 'schedule_not_found') throw new Error(`Schedule task not found: ${taskId}`)
          if (task?.status !== 'active') {
            throw new Error('Notification rules can only target an active Schedule task')
          }
          const rule = controller.appNotificationRuleCreate(device.serial, {
            taskId,
            packages: args.packages,
            titleContains: args.titleContains,
            textContains: args.textContains,
            includeOngoing: args.includeOngoing,
            includeText: args.includeText,
            minIntervalSeconds: args.minIntervalSeconds,
            ...(args.name === undefined ? {} : { name: args.name }),
            ...(args.description === undefined ? {} : { description: args.description }),
          })
          return {
            ok: true,
            serial: device.serial,
            deviceInfo: controller.appDeviceInfo?.(device.serial) ?? null,
            rule,
          }
        })
      },
    }),

    tool({
      name: 'android_connect',
      description: 'Inspect adb transports (USB and discovered Wi-Fi endpoints), paired APP devices, or select the active transport. "reconnect" dials remembered/discovered Wi-Fi endpoints (a USB cable does not count). "select" pins an adb serial or an "app:<id>" serial returned by "list" and never falls back silently to another transport.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'reconnect', 'select'],
            description: 'list (default): show adb devices and paired APP devices. reconnect: re-establish remembered wireless transports. select: make the transport named by serial active.',
          },
          serial: { type: 'string', description: 'Transport serial for action "select": an adb serial or an "app:<deviceId>" serial from "list".' },
        },
      },
      timeoutMs: 90_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (args.action === 'reconnect') {
          return controller.exclusive(async () => {
            const picked = await controller.connectWireless()
            if (!picked) throw new Error('wireless reconnect failed: no remembered or discovered endpoint came up as a Wi-Fi transport (check that Wireless debugging is still enabled on the phone)')
            return { reconnected: true, serial: picked.serial, transport: picked.transport }
          })
        }
        if (args.action === 'select') {
          const serial = requireString(args.serial, 'serial')
          return controller.exclusive(async () => {
            const device = await controller.selectDevice(serial)
            options.onSelect?.(device)
            return { selected: true, serial: device.serial, transport: device.transport }
          })
        }
        return controller.inspect()
      },
    }),

    tool({
      name: 'android_stream',
      description: 'Start, stop, or inspect the headless video frame buffer used for fast android_screenshot calls. Start keeps a scrcpy H.264 stream alive on the phone and caches the latest GOP on the host; video is not sent to the model. Use it for repeated or latency-sensitive screenshots, then stop when finished.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop', 'status'],
            description: 'start keeps the stream and frame buffer alive until stop or TTL expiry; stop releases them; status reports readiness and frame age.',
          },
          ttlSeconds: {
            type: 'number',
            description: 'Idle timeout for start, in seconds (10-600, default 120). Every buffered screenshot refreshes it.',
          },
        },
        required: ['action'],
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!streamBuffer) throw new Error('video stream buffer is unavailable')
        const action = args.action
        if (action === 'start') {
          const ttlSeconds = args.ttlSeconds === undefined
            ? undefined
            : normalizeTtlSeconds(requireNumber(args.ttlSeconds, 'ttlSeconds'))
          const info = await streamBuffer.start({ ttlSeconds, signal: exec.signal })
          return { ok: true, ...info }
        }
        if (action === 'stop') return { ok: true, ...streamBuffer.stop() }
        if (action === 'status') return { ok: true, ...streamBuffer.info() }
        throw new Error('action must be "start", "stop", or "status"')
      },
    }),

    tool({
      name: 'android_screenshot',
      description: `Capture the phone screen as an image you can see and report the exact image size. By default, an active android_stream buffer is used without adb; otherwise, or with source "adb", it uses a fresh device screencap on either transport and reports foreground/lock/FLAG_SECURE metadata when that transport provides it. Tap/swipe coordinates are in this image's pixel space (not the physical display pixels unless stated). ${options.visionHint}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: {
            type: 'string',
            enum: ['auto', 'adb'],
            description: 'auto uses an active video frame buffer when available and falls back to a fresh device capture; adb forces a fresh capture (using the selected adb or APP transport).',
          },
          saveCopy: {
            type: 'boolean',
            description: 'Also keep an image copy under the plugin state directory (PNG for adb, JPEG for the video buffer; useful when the model cannot accept images). Defaults to false.',
          },
        },
      },
      timeoutMs: 60_000,
      output: {
        schema: {},
        render: (_args, value) => {
          const { attachment, ...meta } = value
          const blocks = [{ type: 'text', text: JSON.stringify(meta, null, 2) }]
          if (attachment) blocks.push({ type: 'image', attachment })
          return blocks
        },
      },
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const requestedSource = args.source === 'adb' ? 'adb' : 'auto'
        return controller.exclusive(async () => {
          let shot
          let locked
          let foreground
          let secure
          let fallbackReason
          let bufferActive = false
          if (requestedSource !== 'adb' && streamBuffer) {
            try {
              bufferActive = streamBuffer.info().active === true
            } catch {
              bufferActive = false
            }
          }
          if (requestedSource !== 'adb' && streamBuffer && bufferActive) {
            try {
              const frame = await streamBuffer.capture({ signal: exec.signal })
              shot = {
                data: frame.data,
                mediaType: frame.mediaType,
                width: frame.width,
                height: frame.height,
                deviceWidth: frame.deviceWidth,
                deviceHeight: frame.deviceHeight,
                source: 'buffer',
                serial: frame.serial,
                transport: frame.transport,
                frameAgeMs: frame.frameAgeMs,
              }
            } catch (error) {
              fallbackReason = String(error?.message ?? error)
            }
          }
          if (!shot) {
            const device = await controller.resolve()
            const awake = await controller.ensureAwake(device.serial)
            locked = awake.locked
            // Both are read-only; overlap the window dump with the PNG capture.
            const [pngShot, window] = await Promise.all([
              controller.capture(device.serial),
              controller.windowInfo(device.serial).catch(() => ({ foreground: '', secure: false, window: '' })),
            ])
            shot = {
              data: pngShot.png,
              mediaType: pngShot.mediaType ?? 'image/png',
              width: pngShot.width,
              height: pngShot.height,
              deviceWidth: pngShot.width,
              deviceHeight: pngShot.height,
              source: device.transport === 'app' ? 'app' : 'adb',
              serial: device.serial,
              transport: device.transport,
            }
            foreground = window.foreground
            secure = window.secure
          }
          const agent = agentId(exec)
          let imageWidth = shot.width
          let imageHeight = shot.height
          let attachment
          let visionUnsupported = false
          const attachments = ctx.get('attachments')
          if (attachments) {
            try {
              const [ref] = await attachments.saveImages([{ data: shot.data, mediaType: shot.mediaType }])
              attachment = ref
              const llm = ctx.get('llm')
              const routed = exec.agent?.session?.requestHeader?.()?.config
              const provider = routed?.provider ?? exec.agent?.options?.provider
              const model = routed?.model ?? exec.agent?.options?.model
              if (llm && provider !== undefined && model !== undefined) {
                const info = await llm.resolveModelInfo(provider, model, exec.signal)
                if (info.inputModalities?.includes('image')) {
                  const target = llm.imageRequestTarget(provider, model, ref)
                  const request = await attachments.readImageRequest(ref, target, exec.signal)
                  imageWidth = request.width
                  imageHeight = request.height
                } else {
                  visionUnsupported = true
                }
              }
            } catch (error) {
              controller.logger?.warn?.(`[android-control] attachment admission failed: ${error?.message ?? error}`)
              attachment = undefined
            }
          }
          controller.shotSpaces.set(agent, {
            deviceWidth: shot.deviceWidth,
            deviceHeight: shot.deviceHeight,
            imageWidth,
            imageHeight,
          })
          const result = {
            capturedAt: new Date().toISOString(),
            source: shot.source,
            ...shot.source !== 'buffer' ? { foreground, locked } : {},
            ...shot.source === 'buffer' && shot.frameAgeMs !== null ? { frameAgeMs: shot.frameAgeMs } : {},
            deviceWidth: shot.deviceWidth,
            deviceHeight: shot.deviceHeight,
            imageWidth,
            imageHeight,
            coordinateSpace: 'image',
            transport: shot.transport,
            deviceSerial: shot.serial,
            ...fallbackReason ? { fallbackReason } : {},
            ...shot.source !== 'buffer' && locked ? {
              lockWarning: 'The phone is showing a secure lock screen that adb cannot dismiss (Smart Lock is not trusting this location). Ask the user to unlock it, then retry.',
            } : {},
            ...visionUnsupported ? {
              visionWarning: 'The selected model does not declare image input, so no image block was attached. Switch to a vision model to see the screen.',
            } : {},
            ...shot.source !== 'buffer' && secure.secure ? {
              secure: true,
              secureWarning: `The focused window (${secure.window || 'unknown'}) sets FLAG_SECURE, so protected regions are black in this screenshot. Taps, swipes and keys still reach the phone.`,
            } : {},
          }
          const extension = shot.mediaType === 'image/jpeg' ? 'jpg' : 'png'
          if (!attachment) {
            const { mkdir, writeFile } = await import('node:fs/promises')
            const { join } = await import('node:path')
            const dir = join(controller.stateDir, 'shots')
            await mkdir(dir, { recursive: true })
            const file = join(dir, `shot-${Date.now()}.${extension}`)
            await writeFile(file, shot.data)
            return { ...result, savedCopy: file, note: 'No image attachment was produced; the image is saved at savedCopy.' }
          }
          if (args.saveCopy === true) {
            const { mkdir, writeFile } = await import('node:fs/promises')
            const { join } = await import('node:path')
            const dir = join(controller.stateDir, 'shots')
            await mkdir(dir, { recursive: true })
            const file = join(dir, `shot-${Date.now()}.${extension}`)
            await writeFile(file, shot.data)
            result.savedCopy = file
          }
          return { ...result, attachment }
        })
      },
    }),

    tool({
      name: 'android_ui',
      description: 'Dump the current screen as a compact UI tree: clickable, editable and scrollable elements with their text, bounds, center and an id usable with android_tap. On adb this uses uiautomator (slower, 1-3 s); on a paired APP device it reads the helper accessibility service for the active window, which must be enabled on the phone.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      timeoutMs: 90_000,
      async execute(_args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const device = await controller.resolve()
          await controller.ensureAwake(device.serial)
          const dump = await controller.uiDump(device.serial)
          const nodes = new Map(dump.nodes.map(node => [node.id, node]))
          controller.uiNodes ??= new Map()
          controller.uiNodes.set(agentId(exec), nodes)
          // Keep the id → center map only in memory: the text already carries
          // everything the model needs, and the node array would double the result.
          return { foreground: dump.foreground, package: dump.package, text: dump.text, truncated: dump.truncated }
        })
      },
    }),

    tool({
      name: 'android_tap',
      description: 'Tap one point on the phone screen. Coordinates are in the last screenshot\'s image pixels; pass an element id from android_ui instead when the screen has readable elements. Set device true to pass physical display pixels.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'number', description: 'Horizontal coordinate in the last screenshot image (0 = left edge).' },
          y: { type: 'number', description: 'Vertical coordinate in the last screenshot image (0 = top edge).' },
          element: { type: 'string', description: 'Element id from android_ui, e.g. "n3". Replaces x/y with that element\'s center.' },
          device: { type: 'boolean', description: 'Treat x/y as physical display pixels instead of screenshot-image pixels. Defaults to false.' },
        },
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const device = await controller.resolve()
          await controller.ensureAwake(device.serial)
          let x
          let y
          if (typeof args.element === 'string') {
            ;[x, y] = elementCenter(exec, args.element)
          } else {
            x = requireNumber(args.x, 'x')
            y = requireNumber(args.y, 'y')
            ;({ x, y } = toDevicePoint(x, y, args.device === true, agentId(exec)))
          }
          await controller.inputTap(device.serial, x, y)
          return { tapped: { x, y }, element: args.element ?? null, serial: device.serial }
        })
      },
    }),

    tool({
      name: 'android_swipe',
      description: 'Swipe, scroll or drag between two points. Coordinates use the last screenshot\'s image pixels; a short duration (100-300 ms) scrolls, a long one (600-1200 ms) drags.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fromX: { type: 'number', description: 'Start x in the last screenshot image.' },
          fromY: { type: 'number', description: 'Start y in the last screenshot image.' },
          toX: { type: 'number', description: 'End x in the last screenshot image.' },
          toY: { type: 'number', description: 'End y in the last screenshot image.' },
          durationMs: { type: 'number', description: 'Gesture duration; default 300.' },
          device: { type: 'boolean', description: 'Treat coordinates as physical display pixels. Defaults to false.' },
        },
        required: ['fromX', 'fromY', 'toX', 'toY'],
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const device = await controller.resolve()
          await controller.ensureAwake(device.serial)
          const agent = agentId(exec)
          const from = toDevicePoint(requireNumber(args.fromX, 'fromX'), requireNumber(args.fromY, 'fromY'), args.device === true, agent)
          const to = toDevicePoint(requireNumber(args.toX, 'toX'), requireNumber(args.toY, 'toY'), args.device === true, agent)
          const duration = Math.max(1, Math.round(requireNumber(args.durationMs ?? 300, 'durationMs')))
          await controller.inputSwipe(device.serial, from.x, from.y, to.x, to.y, duration)
          return { swiped: { from, to, duration }, serial: device.serial }
        })
      },
    }),

    tool({
      name: 'android_key',
      description: 'Press one Android key: back, home, recents, enter, delete, power, wakeup, sleep, notification, volume_up, volume_down, tab, escape, search, or a numeric keycode. In APP mode back/home/recents and volume keys work through native accessibility/audio APIs; other keys need helper Shizuku authorization.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          key: { type: 'string', description: 'Key name (e.g. "back", "home", "enter") or a numeric keycode.' },
          repeat: { type: 'number', description: 'How many times to press it; default 1.' },
        },
        required: ['key'],
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const name = requireString(args.key, 'key')
          const { KEY_CODES } = await import('./device.js')
          const code = /^\d+$/.test(name) ? Number(name) : KEY_CODES[name.toLowerCase()]
          if (code === undefined) throw new Error(`unknown key "${name}"; known: ${Object.keys(KEY_CODES).join(', ')}`)
          const repeat = Math.max(1, Math.min(20, Math.round(requireNumber(args.repeat ?? 1, 'repeat'))))
          const device = await controller.resolve()
          await controller.ensureAwake(device.serial)
          await controller.inputKey(device.serial, code, repeat)
          return { pressed: name, code, repeat }
        })
      },
    }),

    tool({
      name: 'android_text',
      description: 'Type text into the currently focused field. In APP mode, an accessibility-enabled helper replaces the focused editable field directly (Unicode included) without Shizuku; otherwise Unicode needs the ADBKeyboard IME (through Shizuku in APP mode, or adb shell in adb mode). Use \\n to press Enter between lines. Set clear true to replace the field content first.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: 'Text to type. Embed \\n for Enter between segments.' },
          clear: { type: 'boolean', description: 'Clear the focused field before typing. Defaults to false.' },
        },
        required: ['text'],
      },
      timeoutMs: 90_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const text = typeof args.text === 'string' ? args.text : ''
          const device = await controller.resolve()
          await controller.ensureAwake(device.serial)
          return controller.inputText(device.serial, text, { clear: args.clear === true })
        })
      },
    }),

    tool({
      name: 'android_app',
      description: 'Launch or force-stop an app by package name, list installed packages, or report the foreground activity.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['launch', 'stop', 'list', 'current'], description: 'What to do; defaults to current.' },
          package: { type: 'string', description: 'Package name for launch/stop, e.g. "com.android.settings".' },
          query: { type: 'string', description: 'Case-insensitive filter for list.' },
          all: { type: 'boolean', description: 'For list: include system packages. Defaults to false (third-party apps only).' },
        },
      },
      timeoutMs: 90_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const action = typeof args.action === 'string' ? args.action : 'current'
          const device = await controller.resolve()
          if (action === 'list') {
            const packages = await controller.listPackages(device.serial, {
              all: args.all === true,
              query: typeof args.query === 'string' ? args.query : '',
            })
            return { packages, count: packages.length }
          }
          if (action === 'current') return { foreground: await controller.foreground(device.serial) }
          const packageName = requireString(args.package, 'package')
          return { result: await controller.appControl(device.serial, action, packageName) }
        })
      },
    }),

    tool({
      name: 'android_screen',
      description: 'Control the phone display: wake, sleep, unlock (dismiss a non-secure keyguard), keep the screen awake while charging, set brightness, or enter headless mode where the display stays composed for screenshots while the panel is nearly dark.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['wake', 'sleep', 'unlock', 'stay-awake', 'brightness', 'headless', 'restore'],
            description: 'stay-awake on/off is chosen by value (1/0). brightness uses value 0-100 (percent). restore puts back the display settings that headless changed.',
          },
          value: { type: 'number', description: 'For stay-awake: 1 on, 0 off. For brightness: 0-100 percent. Defaults to 0.' },
        },
        required: ['action'],
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        return controller.exclusive(async () => {
          const action = requireString(args.action, 'action')
          const device = await controller.resolve()
          const result = await controller.screenControl(device.serial, action, { value: typeof args.value === 'number' ? args.value : undefined })
          return { action, result }
        })
      },
    }),

    tool({
      name: 'android_shell',
      description: 'Run a raw adb shell command on the phone. Escape hatch for intents, settings and app-specific tooling; prefer the dedicated tools for taps, text and screenshots so the observation stays consistent. On a paired APP device this requires the helper to be authorized for Shizuku.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string', description: 'Shell command executed on the device as the shell user.' },
          timeoutMs: { type: 'number', description: 'Timeout in milliseconds; default 25000.' },
        },
        required: ['command'],
      },
      timeoutMs: 120_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (controller.config.allowShell !== true) throw new Error('android_shell is disabled by configuration (allowShell: false)')
        const command = requireString(args.command, 'command')
        const timeout = Math.max(1_000, Math.min(110_000, Math.round(requireNumber(args.timeoutMs ?? 25_000, 'timeoutMs'))))
        return controller.exclusive(async () => {
          const device = await controller.resolve()
          const output = await controller.rawShell(device.serial, command, { timeoutMs: timeout })
          return { command, output, serial: device.serial }
        })
      },
    }),

    tool({
      name: 'android_push_file',
      description: 'Copy one regular file from the Session workspace to the Android phone. Only configured writable roots such as /sdcard are accessible; existing remote files are not overwritten unless overwrite is true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          localPath: { type: 'string', description: 'Host file path, relative to the Session working directory or absolute inside it.' },
          remotePath: { type: 'string', description: 'Absolute destination file path on the phone under an allowed root, e.g. /sdcard/Download/report.pdf. Its parent directory must exist.' },
          overwrite: { type: 'boolean', description: 'Replace an existing remote file. Defaults to false; ask the user before overwriting.' },
        },
        required: ['localPath', 'remotePath'],
      },
      timeoutMs: 60 * 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!transfers) throw new Error('file transfer service is unavailable')
        const localInput = requireString(args.localPath, 'localPath')
        const remotePath = requireString(args.remotePath, 'remotePath')
        const source = await workspaceSourceFile(ctx, exec, localInput)
        const result = await transfers.pushLocalFile({
          localPath: source,
          remotePath,
          overwrite: args.overwrite === true,
          signal: exec.signal,
        })
        return {
          ok: true,
          serial: result.serial,
          localPath: source,
          remotePath: result.path,
          bytes: result.bytes,
          durationMs: result.durationMs,
        }
      },
    }),

    tool({
      name: 'android_pull_file',
      description: 'Copy one regular file from the Android phone into the Session workspace. Fails if the local destination exists unless overwrite is true; directories and symbolic links are rejected.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          remotePath: { type: 'string', description: 'Absolute source file path on the phone under an allowed root, e.g. /sdcard/Download/photo.jpg.' },
          localPath: { type: 'string', description: 'Destination path relative to the Session working directory or absolute inside it. Defaults to the remote filename in the working directory.' },
          overwrite: { type: 'boolean', description: 'Replace an existing local file. Defaults to false; ask the user before overwriting.' },
        },
        required: ['remotePath'],
      },
      timeoutMs: 60 * 60_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!transfers) throw new Error('file transfer service is unavailable')
        const remotePath = requireString(args.remotePath, 'remotePath')
        const inputLocal = args.localPath === undefined ? undefined : requireString(args.localPath, 'localPath')
        const localPath = await workspaceDestFile(ctx, exec, inputLocal, remotePath)
        const result = await transfers.pullLocalFile({
          remotePath,
          localPath,
          overwrite: args.overwrite === true,
          signal: exec.signal,
        })
        return {
          ok: true,
          serial: result.serial,
          remotePath: result.path,
          localPath: result.localPath,
          bytes: result.bytes,
          durationMs: result.durationMs,
        }
      },
    }),

    tool({
      name: 'android_list_files',
      description: 'List directories and files in one allowed directory on the Android phone (default /sdcard). Use it to locate a file before android_pull_file. Only regular files can be transferred; symbolic links are listed but rejected.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute phone directory under an allowed root; defaults to /sdcard.' },
          includeHidden: { type: 'boolean', description: 'Include dot-prefixed hidden entries. Defaults to false.' },
        },
      },
      timeoutMs: 90_000,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!transfers) throw new Error('file transfer service is unavailable')
        const path = args.path === undefined ? '/sdcard' : requireString(args.path, 'path')
        return transfers.listFiles({
          path,
          includeHidden: args.includeHidden === true,
        }, { signal: exec.signal })
      },
    }),
  ]
}
