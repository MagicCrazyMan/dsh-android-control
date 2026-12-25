/** Input-capability detection and labels shared by the mirror and tests. */

import { SIDE_BUTTON_ACTIONS } from '../constants.js'

export function mediaMatches(query) {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia(query).matches === true
  } catch {
    return false
  }
}

/**
 * Hardware input capabilities for the mode-menu hint. Hybrid devices report
 * touch and mouse together; pointer events follow the selected input mode.
 */
export function detectInputCapabilities() {
  const rawTouchPoints = typeof navigator === 'object' && navigator !== null ? Number(navigator.maxTouchPoints) : 0
  const maxTouchPoints = Number.isFinite(rawTouchPoints) && rawTouchPoints > 0 ? rawTouchPoints : 0
  const anyFine = mediaMatches('(any-pointer: fine)')
  const anyCoarse = mediaMatches('(any-pointer: coarse)')
  const primaryFine = mediaMatches('(pointer: fine)')
  const primaryCoarse = mediaMatches('(pointer: coarse)')
  const hover = mediaMatches('(any-hover: hover)')
  const touch = maxTouchPoints > 0 || anyCoarse
  const mouse = anyFine || primaryFine || !touch
  const primary = primaryFine ? 'mouse' : primaryCoarse ? 'touch' : 'unknown'
  return { touch, mouse, maxTouchPoints, primary, hover }
}

export function inputCapabilitySummary(caps) {
  if (caps.touch && caps.mouse) return '触摸 + 鼠标（可同时使用）'
  if (caps.touch) return '触摸设备'
  if (caps.mouse) return '鼠标设备'
  return '未检测到输入设备'
}

/** Coarse pointer kind for a PointerEvent, used only for UI hints. */
export function pointerKindOf(pointerType) {
  if (pointerType === 'mouse') return 'mouse'
  if (pointerType === 'touch' || pointerType === 'pen') return 'touch'
  return null
}

/** @param {number} button @returns {{ keycode: number, label: string }|null} */
export function sideButtonAction(button) {
  return button === 3 || button === 4 ? SIDE_BUTTON_ACTIONS[button] : null
}
