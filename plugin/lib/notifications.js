/**
 * Validation for Agent-pushed notifications in APP connection mode.
 *
 * The helper enforces the same defaults and code-point limits in
 * AgentNotification.java. This module contains no Node built-ins so its
 * bounds are easy to share with tests.
 */

export const NOTIFY_SCOPE = 'notify'
export const NOTIFY_CAPABILITY = 'notify.post'
export const DEFAULT_NOTIFICATION_TITLE = 'DSH 通知'
export const MAX_NOTIFICATION_TITLE_CODE_POINTS = 120
export const MAX_NOTIFICATION_TEXT_CODE_POINTS = 2000

/** @param {string} value */
function codePointLength(value) {
  return Array.from(value).length
}

/**
 * Normalize and validate title/text for android_notify / notify.post.
 * @param {unknown} input
 * @returns {{ title: string, text: string }}
 */
export function normalizeNotificationInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('notification arguments must be an object')
  }
  const rawTitle = input.title
  let title = DEFAULT_NOTIFICATION_TITLE
  if (rawTitle !== undefined && rawTitle !== null) {
    if (typeof rawTitle !== 'string') throw new Error('title must be a string')
    title = rawTitle.trim()
    if (title === '') throw new Error('title must not be empty when provided')
  }
  if (codePointLength(title) > MAX_NOTIFICATION_TITLE_CODE_POINTS) {
    throw new Error(`title must be at most ${MAX_NOTIFICATION_TITLE_CODE_POINTS} characters`)
  }
  if (typeof input.text !== 'string') throw new Error('text must be a string')
  const text = input.text.trim()
  if (text === '') throw new Error('text must be a non-empty string')
  if (codePointLength(text) > MAX_NOTIFICATION_TEXT_CODE_POINTS) {
    throw new Error(`text must be at most ${MAX_NOTIFICATION_TEXT_CODE_POINTS} characters`)
  }
  return { title, text }
}
