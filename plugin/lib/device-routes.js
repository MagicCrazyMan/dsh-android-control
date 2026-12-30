/**
 * DSH route adapters for App pairing and device sessions.
 *
 * Owner routes keep DSH's normal authenticated admission and additionally
 * require an owner principal. Device routes declare anonymous admission at
 * the DSH layer because the caller is a native App with no DSH cookie; every
 * one of them validates its own device signature/ticket inside this module.
 * The exact device paths are the only ones that a reverse proxy may exempt
 * from browser Basic Auth.
 * @module dsh-android-control/device-routes
 */

import { DeviceAuthError } from './device-auth.js'
import { APP_DEVICE_PATHS, APP_OWNER_PATHS } from './device-paths.js'
import {
  deviceTicketFromRequest,
  upgradeDeviceSocket,
} from './device-channel.js'

export { APP_DEVICE_PATHS, APP_OWNER_PATHS }

const MAX_BODY_BYTES = 16 * 1024
const UPGRADE_RATE = Object.freeze({ limit: 120, windowMs: 60_000 })

/** @param {import('node:http').ServerResponse} res */
function baseHeaders(res) {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  baseHeaders(res)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {string} code @param {string} message */
function sendError(res, status, code, message, extraHeaders = {}) {
  for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value)
  sendJson(res, status, { ok: false, error: { code, message } })
}

/** @param {import('node:http').ServerResponse} res @param {Record<string, unknown>} result */
function sendOk(res, result = {}) {
  sendJson(res, 200, { ok: true, ...result })
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (status, code, message) => {
      if (settled) return
      settled = true
      reject(Object.assign(new Error(message), { status, code }))
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        fail(413, 'body-too-large', 'request body is too large')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('request body must be a JSON object'), { status: 400, code: 'invalid-json' }))
          return
        }
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { status: 400, code: 'invalid-json' }))
      }
    })
    req.on('error', () => fail(400, 'invalid-request', 'request body could not be read'))
  })
}

/** @param {unknown} error */
function respondError(res, error, logger) {
  if (res.headersSent || res.writableEnded) return
  if (error instanceof DeviceAuthError) {
    const headers = error.status === 429 ? { 'retry-after': '60' } : {}
    sendError(res, error.status, error.code, error.message, headers)
    return
  }
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) {
    sendError(res, error.status, typeof error.code === 'string' ? error.code : 'invalid-request', String(error.message ?? 'invalid request'))
    return
  }
  logger?.warn?.(`[android-control] app device route failed: ${error?.message ?? error}`)
  sendError(res, 500, 'internal-error', 'the request could not be completed')
}

/** @param {import('node:http').IncomingMessage} req @param {string} method */
function requireMethod(req, res, method) {
  if (req.method === method) return true
  res.setHeader('allow', method)
  sendError(res, 405, 'method-not-allowed', `use ${method}`)
  return false
}

/**
 * @param {{
 *   pairing: import('./device-pairing.js').DevicePairingService,
 *   hub: import('./device-channel.js').DeviceConnectionHub,
 *   logger?: object,
 *   listener?: (() => import('./device-listener.js').DeviceListenerManager | null) | import('./device-listener.js').DeviceListenerManager | null,
 *   notifications?: (() => import('./notification-rules-admin.js').ReturnType<typeof import('./notification-rules-admin.js').createNotificationRulesAdmin> | null) | import('./notification-rules-admin.js').ReturnType<typeof import('./notification-rules-admin.js').createNotificationRulesAdmin> | null,
 * }} options
 */
export function createDeviceRouteSet({ pairing, hub, logger, listener = null, notifications = null }) {
  const requireOwner = (req, res, peer) => {
    if (peer?.principal?.kind === 'owner') return true
    sendError(res, 403, 'owner-required', 'only an authenticated DSH owner can manage paired Android devices')
    return false
  }
  const resolveListener = () => (typeof listener === 'function' ? listener() : listener)
  const resolveNotifications = () => (typeof notifications === 'function' ? notifications() : notifications)
  const requireListener = () => {
    const manager = resolveListener()
    if (manager === null || manager === undefined) {
      throw Object.assign(new Error('the device listener is not initialized'), { status: 503, code: 'listener-unavailable' })
    }
    return manager
  }
  const requireNotifications = () => {
    const adapter = resolveNotifications()
    if (adapter === null || adapter === undefined) {
      throw Object.assign(new Error('notification rules are not initialized'), { status: 503, code: 'notifications-unavailable' })
    }
    return adapter
  }

  const run = async (res, work) => {
    try {
      const result = await work()
      if (result !== undefined) sendOk(res, result)
    } catch (error) {
      respondError(res, error, logger)
    }
  }

  const post = (handler, { owner = false } = {}) => async (req, res, peer) => {
    if (owner && !requireOwner(req, res, peer)) return
    if (!requireMethod(req, res, 'POST')) return
    await run(res, async () => {
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
      if (!contentType.startsWith('application/json')) {
        sendError(res, 415, 'unsupported-media-type', 'use application/json')
        return undefined
      }
      const body = await readJsonBody(req)
      return handler(body, req)
    })
  }

  const get = (handler, { owner = false } = {}) => async (req, res, peer) => {
    if (owner && !requireOwner(req, res, peer)) return
    if (!requireMethod(req, res, 'GET')) return
    await run(res, async () => handler(req))
  }

  const routes = [
    // Owner management. These routes keep the carrier's required auth.
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.createInvitation,
      handler: post((body) => pairing.createInvitation({
        scopes: body.scopes,
        ttlMs: body.ttlMs,
      }), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.cancelInvitation,
      handler: post((body) => pairing.cancelInvitation({ invitationId: body.invitationId }), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.pending,
      handler: get(() => ({ requests: pairing.listPending() }), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.decide,
      handler: post((body) => pairing.decidePending({
        pendingId: body.pendingId,
        approve: body.approve,
        scopes: body.scopes,
      }), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.devices,
      handler: get(() => ({
        devices: pairing.listDevices().map(device => ({
          ...device,
          connection: hub.describe(device.deviceId),
        })),
      }), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.updateDevice,
      handler: post((body) => {
        if (body.name === undefined && body.scopes === undefined) {
          throw Object.assign(new Error('name or scopes is required'), { status: 400, code: 'invalid-request' })
        }
        return {
          device: pairing.updateDevice({
            deviceId: body.deviceId,
            name: body.name,
            scopes: body.scopes,
          }),
        }
      }, { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.revokeDevice,
      handler: post((body) => ({
        device: pairing.revokeDevice({ deviceId: body.deviceId }),
      }), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.listenerStatus,
      handler: get(async () => requireListener().getStatus(), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.listenerReload,
      handler: post(async () => {
        const manager = requireListener()
        await manager.reload()
        return manager.getStatus()
      }, { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.notificationRules,
      handler: get(async () => requireNotifications().listRules(), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.createNotificationRule,
      handler: post(async body => requireNotifications().createRule(body), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.updateNotificationRule,
      handler: post(body => requireNotifications().updateRule(body), { owner: true }),
    },
    {
      kind: 'exact',
      path: APP_OWNER_PATHS.deleteNotificationRule,
      handler: post(body => requireNotifications().deleteRule(body), { owner: true }),
    },

    // Native-device handshake. These routes opt out of DSH cookie auth but
    // validate cryptographic proofs inside the service.
    {
      kind: 'exact',
      path: APP_DEVICE_PATHS.host,
      auth: 'anonymous',
      handler: get(async () => pairing.hostInfo),
    },
    {
      kind: 'exact',
      path: APP_DEVICE_PATHS.claim,
      auth: 'anonymous',
      handler: post((body, req) => pairing.claimPairing(body, {
        source: req.socket.remoteAddress,
      })),
    },
    {
      kind: 'exact',
      path: APP_DEVICE_PATHS.status,
      auth: 'anonymous',
      handler: post((body, req) => pairing.pairingStatus(body, {
        source: req.socket.remoteAddress,
      })),
    },
    {
      kind: 'exact',
      path: APP_DEVICE_PATHS.challenge,
      auth: 'anonymous',
      handler: post((body, req) => pairing.createSessionChallenge(body, {
        source: req.socket.remoteAddress,
      })),
    },
    {
      kind: 'exact',
      path: APP_DEVICE_PATHS.session,
      auth: 'anonymous',
      handler: post((body, req) => pairing.createSessionTicket(body, {
        source: req.socket.remoteAddress,
      })),
    },
  ]

  // Bound upgrade attempts per source. Reconnects in normal use stay well
  // below this; an unauthenticated party cannot make the Host allocate sockets
  // without limit. Reverse-proxy deployments also rate-limit the same paths.
  const upgradeAttempts = new Map()
  const allowUpgrade = (source) => {
    const now = Date.now()
    const key = typeof source === 'string' && source.length > 0 ? source.slice(0, 160) : 'unknown'
    const entry = upgradeAttempts.get(key)
    if (entry === undefined || entry.start + UPGRADE_RATE.windowMs <= now) {
      upgradeAttempts.set(key, { start: now, count: 1 })
      return true
    }
    if (entry.count >= UPGRADE_RATE.limit) return false
    entry.count += 1
    return true
  }

  const upgrades = [
    {
      path: APP_DEVICE_PATHS.ws,
      auth: 'anonymous',
      handler: (req, socket) => {
        if (!allowUpgrade(req.socket.remoteAddress)) {
          socket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        let url
        try {
          url = new URL(req.url ?? '/', 'http://localhost')
        } catch {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        if (url.searchParams.has('ticket')) {
          socket.end('HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        const ticket = deviceTicketFromRequest(req)
        if (ticket === null) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        upgradeDeviceSocket(req, socket, ticket, hub, pairing)
      },
    },
  ]

  return {
    routes,
    upgrades,
    /** Only the self-authenticating device routes; safe for the dedicated listener. */
    deviceRoutes: routes.filter(route => route.auth === 'anonymous'),
    deviceUpgrades: upgrades.filter(route => route.auth === 'anonymous'),
  }
}
