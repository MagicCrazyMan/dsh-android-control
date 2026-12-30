/**
 * Shared route paths for the paired App device plane. This module is
 * dependency-free so both the Host routes and the browser client bundle can
 * import it without pulling in Node-only code.
 */

/** Owner-authorized browser routes (never exposed as Agent tools). */
export const APP_OWNER_PATHS = Object.freeze({
  createInvitation: '/android/app/pairing/invite',
  cancelInvitation: '/android/app/pairing/cancel',
  pending: '/android/app/pairing/pending',
  decide: '/android/app/pairing/decide',
  devices: '/android/app/devices',
  updateDevice: '/android/app/devices/update',
  revokeDevice: '/android/app/devices/revoke',
  listenerStatus: '/android/app/listener',
  listenerReload: '/android/app/listener/reload',
  notificationRules: '/android/app/notification-rules',
  createNotificationRule: '/android/app/notification-rules/create',
  updateNotificationRule: '/android/app/notification-rules/update',
  deleteNotificationRule: '/android/app/notification-rules/delete',
})

/** Native device-facing routes; their auth is implemented by the plugin. */
export const APP_DEVICE_PATHS = Object.freeze({
  host: '/android/device/host',
  claim: '/android/device/pairing/claim',
  status: '/android/device/pairing/status',
  challenge: '/android/device/session/challenge',
  session: '/android/device/session',
  ws: '/android/device/ws',
})
