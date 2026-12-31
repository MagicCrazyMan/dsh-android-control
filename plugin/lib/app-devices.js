/**
 * Host-side view of owner-approved, locally accepted Android APP devices.
 *
 * The manager exposes stable `app:<deviceId>` pseudo-serials to the rest of
 * the controller/tool layer. It is the only place that translates those
 * pseudo-serials into scoped device RPCs; a request is never queued while the
 * phone is offline.
 * @module dsh-android-control/app-devices
 */

export const APP_SERIAL_PREFIX = 'app:'

/** @param {string} deviceId */
export function appDeviceSerial(deviceId) {
  return `${APP_SERIAL_PREFIX}${deviceId}`
}

/** @param {unknown} serial */
export function appDeviceIdFromSerial(serial) {
  return typeof serial === 'string' && serial.startsWith(APP_SERIAL_PREFIX)
    ? serial.slice(APP_SERIAL_PREFIX.length)
    : null
}

export class AppDeviceManager {
  /**
   * @param {{
   *   pairing: import('./device-pairing.js').DevicePairingService,
   *   hub: import('./device-channel.js').DeviceConnectionHub,
   *   logger?: object,
   * }} options
   */
  constructor({ pairing, hub, logger }) {
    this.pairing = pairing
    this.hub = hub
    this.logger = logger
  }

  /**
   * Active owner grants with live connection metadata. Synchronous because
   * the registry is in memory after the pairing service loaded it.
   */
  list() {
    return this.pairing.listDevices().map((device) => {
      const connection = this.hub.describe(device.deviceId)
      return {
        deviceId: device.deviceId,
        serial: appDeviceSerial(device.deviceId),
        name: device.name,
        model: device.model,
        manufacturer: device.manufacturer,
        androidVersion: device.androidVersion,
        appVersion: connection.online ? (connection.appVersion || device.appVersion) : device.appVersion,
        scopes: connection.online ? connection.scopes : device.scopes,
        grantedScopes: device.scopes,
        capabilities: connection.online ? connection.capabilities : [],
        operationStates: connection.online ? connection.operationStates : null,
        backendStates: connection.online ? connection.backendStates : null,
        capabilityVersion: connection.online ? connection.capabilityVersion : 0,
        online: connection.online === true,
        connection,
      }
    })
  }

  /** @param {string} deviceId */
  find(deviceId) {
    return this.list().find(device => device.deviceId === deviceId)
  }

  /**
   * @param {string} deviceId
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes?: string[], timeoutMs?: number }} [options]
   */
  async request(deviceId, method, params = {}, options = {}) {
    const device = this.find(deviceId)
    if (device === undefined) throw new Error('APP device is no longer paired or its grant was revoked')
    if (!device.online) throw new Error(`APP device "${device.name}" is offline; open the helper app and enable its persistent service`)
    try {
      return await this.hub.request(deviceId, method, params, options)
    } catch (error) {
      const wrapped = new Error(`APP device "${device.name}" rejected ${method}: ${String(error?.message ?? error)}`)
      wrapped.code = error?.code
      throw wrapped
    }
  }

  /** @param {string} deviceId */
  async status(deviceId) {
    return this.request(deviceId, 'device.status', {}, { scopes: [], timeoutMs: 10_000 })
  }

  /**
   * Open a raw device byte stream (scrcpy video/control) over the paired WS.
   * @param {string} deviceId
   * @param {{ scid: string, kind: 'video'|'control'|'audio' }} options
   * @param {{ timeoutMs?: number }} [requestOptions]
   */
  async openStream(deviceId, options, requestOptions = {}) {
    const device = this.find(deviceId)
    if (device === undefined) throw new Error('APP device is no longer paired or its grant was revoked')
    if (!device.online) {
      throw new Error(`APP device "${device.name}" is offline; open the helper app and enable its persistent service`)
    }
    try {
      return await this.hub.openStream(deviceId, options, requestOptions)
    } catch (error) {
      const wrapped = new Error(`APP device "${device.name}" stream failed: ${String(error?.message ?? error)}`)
      wrapped.code = error?.code
      throw wrapped
    }
  }
}
