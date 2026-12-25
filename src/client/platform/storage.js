/** Small localStorage helpers; every read tolerates private mode. */

import { CLIPBOARD_SILENT_KEY, CODEC_STORAGE_KEY, DEVICE_KEY, INPUT_MODE, INPUT_MODE_KEY } from '../constants.js'

export function readStoredDevice() {
  try {
    const value = window.localStorage.getItem(DEVICE_KEY)
    return value === null || value === '' ? null : value
  } catch {
    return null
  }
}

export function storeDevice(serial) {
  try { window.localStorage.setItem(DEVICE_KEY, String(serial)) } catch { /* private mode */ }
}

export function readStoredSilentClipboard() {
  try {
    return window.localStorage.getItem(CLIPBOARD_SILENT_KEY) === '1'
  } catch {
    return false
  }
}

export function storeSilentClipboard(on) {
  try { window.localStorage.setItem(CLIPBOARD_SILENT_KEY, on ? '1' : '0') } catch { /* private mode */ }
}

export function readStoredInputMode() {
  try {
    const value = window.localStorage.getItem(INPUT_MODE_KEY)
    return value === INPUT_MODE.mouse ? INPUT_MODE.mouse : INPUT_MODE.touch
  } catch {
    return INPUT_MODE.touch
  }
}

export function storeInputMode(mode) {
  try { window.localStorage.setItem(INPUT_MODE_KEY, String(mode)) } catch { /* private mode */ }
}

export function readStoredCodec() {
  try {
    const value = window.localStorage.getItem(CODEC_STORAGE_KEY)
    return value === 'h264' || value === 'h265' ? value : null
  } catch {
    return null
  }
}

export function storeCodec(codec) {
  try {
    window.localStorage.setItem(CODEC_STORAGE_KEY, codec)
  } catch {
    // Private mode: keep the in-memory choice only.
  }
}
