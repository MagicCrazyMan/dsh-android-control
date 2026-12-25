/** Pure panel geometry, viewport clamping and persisted window positions. */

/** Default mirror width in CSS pixels for a browser without a stored area. */
export const PANEL_WIDTH = 288

/** Smallest usable mirror width. */
export const PANEL_MIN_WIDTH = 144

/**
 * Borderless right-edge rail: a circular button centered on the mirror's
 * right edge is half hidden behind the viewport; hover/focus (or the
 * expanded list) slides it fully out, leaving this much overhang. The
 * mirror width and stored area never include the rail.
 */
export const SIDEBAR_BUTTON_SIZE = 32

// Collapsed buttons sit mostly outside the screen: only 40% of the circle
// is covered by the viewport (button base shifted right by 10% of its
// width). Hover/focus reveals it exactly at the screen edge; any point
// that hovered the visible part stays inside the revealed button.
export const SIDEBAR_HIDDEN_RATIO = 0.4

export const SIDEBAR_BASE_OFFSET = Number((SIDEBAR_BUTTON_SIZE * (0.5 - SIDEBAR_HIDDEN_RATIO)).toFixed(1))

export const SIDEBAR_HOVER_SLIDE = SIDEBAR_BUTTON_SIZE / 2

// The expanded rail keeps a small padding between its buttons and the
// mirror, and the whole column is anchored toward the collapse button.
export const SIDEBAR_PADDING = 6

export const SIDEBAR_SLIDE = SIDEBAR_HOVER_SLIDE + SIDEBAR_PADDING

export const SIDEBAR_REACH = SIDEBAR_BUTTON_SIZE + SIDEBAR_PADDING

export const SIDEBAR_GAP = 6

export const SIDEBAR_WIDTH = SIDEBAR_BUTTON_SIZE / 2 + SIDEBAR_REACH + 2

export const SIDEBAR_BOTTOM_RESERVE = 28

export const RAIL_POPOVER_GAP = 6

/** Width of the two-button shortcut flyout that pops out left of a rail button. */
export const RAIL_FLYOUT_WIDTH = SIDEBAR_BUTTON_SIZE

/** Height of two stacked circular shortcut buttons plus the rail gap. */
export const RAIL_FLYOUT_HEIGHT = SIDEBAR_BUTTON_SIZE * 2 + SIDEBAR_GAP

/** Expanded-sidebar actions, top to bottom (matches the design spec). */
export const RAIL_ORDER = Object.freeze([
  'about',
  'device',
  'details',
  'refresh',
  'view',
  'sound',
  'record',
  'capture',
  'files',
  'input',
  'clipboard',
  'control',
  'keyboard',
  'wake',
])

export const PANEL_SIZE_KEY = 'dsh-android-control-panel-size'

export const PANEL_SIZE_VERSION = 1

export const MAX_PANEL_AREA = 100_000_000

/** Typical portrait phone, only used before the first device info arrives. */
export const DEFAULT_FRAME_ASPECT = 1080 / 2400

/** Legacy width multiplier, migrated once to a resolution-independent area. */
export const LEGACY_ZOOM_KEY = 'dsh-android-control-zoom'

export const LEGACY_ZOOM_MIN = 0.5

export const LEGACY_ZOOM_MAX = 2

export function normalizeFrameAspect(aspect) {
  return Number.isFinite(aspect) && aspect > 0 ? aspect : DEFAULT_FRAME_ASPECT
}

/**
 * Read the user's visual size intent. The mirror area is measured in CSS
 * pixels and deliberately does not include the device's pixel resolution,
 * DPR or the panel's fixed chrome.
 */
export function readStoredPanelArea() {
  try {
    const raw = window.localStorage.getItem(PANEL_SIZE_KEY)
    if (raw === null || raw === '') return null
    const data = JSON.parse(raw)
    if (data === null || typeof data !== 'object' || data.version !== PANEL_SIZE_VERSION) return null
    const area = Number(data.area)
    if (!Number.isFinite(area) || area <= 0 || area > MAX_PANEL_AREA) return null
    return area
  } catch {
    return null
  }
}

/** Persist the area; returns false when storage is unavailable. */
export function storePanelArea(area) {
  if (!Number.isFinite(area) || area <= 0) return false
  try {
    window.localStorage.setItem(PANEL_SIZE_KEY, JSON.stringify({
      version: PANEL_SIZE_VERSION,
      area: Math.min(MAX_PANEL_AREA, Math.max(1, Math.round(area))),
    }))
    return true
  } catch {
    return false
  }
}

/**
 * Read the pre-area width zoom for a one-time migration. The size becomes
 * an area at the first real frame aspect, after which this key is deleted.
 */
export function readLegacyZoom() {
  try {
    const raw = window.localStorage.getItem(LEGACY_ZOOM_KEY)
    if (raw === null || raw === '') return null
    const value = Number(raw)
    if (!Number.isFinite(value) || value === 0) return null
    const clamped = Math.min(LEGACY_ZOOM_MAX, Math.max(LEGACY_ZOOM_MIN, value))
    return Math.round(clamped * 10) / 10
  } catch {
    return null
  }
}

export function clearLegacyZoom() {
  try { window.localStorage.removeItem(LEGACY_ZOOM_KEY) } catch { /* private mode */ }
}

/** Mirror-box area for a requested CSS width. */
export function mirrorAreaForWidth(width, aspect) {
  const safeWidth = Number.isFinite(width) ? Math.max(0, width) : 0
  return safeWidth * safeWidth / normalizeFrameAspect(aspect)
}

/**
 * Derive the mirror box from a stored area. It is first fitted uniformly
 * into the available box, then only raised to the minimum usable width if
 * that still fits. The stored intent itself is never modified here.
 */
export function fitMirrorSize(area, aspect, maxWidth, maxHeight, minWidth = 0) {
  const ratio = normalizeFrameAspect(aspect)
  const safeArea = Number.isFinite(area) && area > 0 ? area : 1
  const idealWidth = Math.sqrt(safeArea * ratio)
  const widthLimit = Number.isFinite(maxWidth) ? Math.max(0, maxWidth) : 0
  const heightLimit = Number.isFinite(maxHeight) ? Math.max(0, maxHeight) : 0
  const limit = Math.min(widthLimit, heightLimit * ratio)
  const minimum = Math.min(Math.max(0, Number.isFinite(minWidth) ? minWidth : 0), limit)
  const width = Math.max(minimum, Math.min(idealWidth, limit))
  return {
    width,
    height: width / ratio,
    area: width * width / ratio,
    limited: idealWidth > limit + 1e-9,
    minApplied: idealWidth < minimum - 1e-9,
  }
}

/** Clamp a requested mirror width to the space left at a fixed top-left. */
export function clampMirrorWidth(width, aspect, maxWidth, maxHeight, minWidth = 0) {
  const ratio = normalizeFrameAspect(aspect)
  const widthLimit = Number.isFinite(maxWidth) ? Math.max(0, maxWidth) : 0
  const heightLimit = Number.isFinite(maxHeight) ? Math.max(0, maxHeight) : 0
  const limit = Math.min(widthLimit, heightLimit * ratio)
  const minimum = Math.min(Math.max(0, Number.isFinite(minWidth) ? minWidth : 0), limit)
  return Math.max(minimum, Math.min(Number.isFinite(width) ? width : 0, limit))
}

/**
 * Project a free 2-D pointer delta onto the locked-aspect diagonal. This
 * makes rightward and downward drags both grow the corner instead of
 * silently ignoring movement on one axis.
 */
export function mirrorWidthFromDrag(startWidth, startHeight, dx, dy, aspect) {
  const ratio = normalizeFrameAspect(aspect)
  const safeWidth = Number.isFinite(startWidth) && startWidth > 0 ? startWidth : 1
  const safeHeight = Number.isFinite(startHeight) && startHeight > 0 ? startHeight : safeWidth / ratio
  const targetWidth = safeWidth + (Number.isFinite(dx) ? dx : 0)
  const targetHeight = safeHeight + (Number.isFinite(dy) ? dy : 0)
  return (ratio * ratio * targetWidth + ratio * targetHeight) / (ratio * ratio + 1)
}

// Single source of truth: the floating button anchor. The panel is placed
// relative to it and, on collapse, the anchor is derived from the panel.
export const ANCHOR_POS_KEY = 'dsh-android-control-button-pos'

/** Read a persisted {x, y} window position. */
export function readPosition(key) {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return null
    const parsed = JSON.parse(raw)
    return Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y) ? { x: parsed.x, y: parsed.y } : null
  } catch {
    return null
  }
}

/** Persist a dragged position. */
export function storePosition(key, position) {
  try {
    window.localStorage.setItem(key, JSON.stringify(position))
  } catch {
    // Private mode: the position simply does not survive a reload.
  }
}

/**
 * Height DSH Desktop reserves at the top of its Windows window for the
 * native caption row. The preload marks the root with data-windows-titlebar
 * and publishes the height in --dsh-windows-titlebar-height; native
 * fullscreen hides the row. Browsers and other platforms return zero, so
 * their floating geometry is unchanged.
 */
export function windowsCaptionInset() {
  const root = document.documentElement
  if (root === null || !root.hasAttribute('data-windows-titlebar') || root.hasAttribute('data-fullscreen')) return 0
  const height = Number.parseFloat(root.style.getPropertyValue('--dsh-windows-titlebar-height'))
  return Number.isFinite(height) && height > 0 ? height : 40
}

/** Keep a floating element fully inside the usable viewport. */
export function clampPosition(x, y, width, height) {
  const margin = 8
  const minTop = windowsCaptionInset() + margin
  const maxX = Math.max(margin, window.innerWidth - width - margin)
  const maxY = Math.max(minTop, window.innerHeight - height - margin)
  return {
    x: Math.min(Math.max(margin, x), maxX),
    y: Math.min(Math.max(minTop, y), maxY),
  }
}

/**
 * Keep the borderless mirror panel inside the usable viewport. The mirror
 * root only covers the phone view, so its right-edge rail is reserved
 * separately and can never slide off-screen when expanded or hovered.
 */
export function clampPanelPosition(x, y, width, height, reserveRight = 0) {
  const margin = 8
  const minTop = windowsCaptionInset() + margin
  const reserve = Number.isFinite(reserveRight) && reserveRight > 0 ? reserveRight : 0
  const maxX = Math.max(margin, window.innerWidth - width - reserve - margin)
  const maxY = Math.max(minTop, window.innerHeight - height - margin)
  return {
    x: Math.min(Math.max(margin, x), maxX),
    y: Math.min(Math.max(minTop, y), maxY),
  }
}

/**
 * Fixed placement for a pin popover anchored to a rail button: prefer the
 * left of the button (over the mirror), flip right when cramped, and clamp
 * both axes into the viewport below the Windows caption inset.
 * @param {{ left: number, right: number, top: number }} buttonRect
 * @returns {{ left: number, top: number }}
 */
export function railPopoverPosition(buttonRect, width, height) {
  const margin = 8
  const minTop = windowsCaptionInset() + margin
  const safeWidth = Math.max(1, Number(width) || 0)
  const safeHeight = Math.max(1, Number(height) || 0)
  const leftCandidate = buttonRect.left - safeWidth - RAIL_POPOVER_GAP
  const rawLeft = leftCandidate >= margin ? leftCandidate : buttonRect.right + RAIL_POPOVER_GAP
  const maxLeft = Math.max(margin, window.innerWidth - safeWidth - margin)
  const maxTop = Math.max(minTop, window.innerHeight - safeHeight - margin)
  return {
    left: Math.min(Math.max(margin, rawLeft), maxLeft),
    top: Math.min(Math.max(minTop, buttonRect.top), maxTop),
  }
}

/**
 * Fixed placement for a vertical shortcut flyout anchored to a hovered rail
 * button: centered on the button, preferring its left side, flipping right
 * when cramped, and clamped into the usable viewport.
 * @param {{ left: number, right: number, top: number, bottom: number }} buttonRect
 * @returns {{ left: number, top: number }}
 */
export function railFlyoutPosition(buttonRect, width = RAIL_FLYOUT_WIDTH, height = RAIL_FLYOUT_HEIGHT) {
  const margin = 8
  const minTop = windowsCaptionInset() + margin
  const safeWidth = Math.max(1, Number(width) || 0)
  const safeHeight = Math.max(1, Number(height) || 0)
  const centerY = (Number(buttonRect.top) + Number(buttonRect.bottom)) / 2
  const rawTop = centerY - safeHeight / 2
  const leftCandidate = buttonRect.left - safeWidth - RAIL_POPOVER_GAP
  const rawLeft = leftCandidate >= margin ? leftCandidate : buttonRect.right + RAIL_POPOVER_GAP
  const maxLeft = Math.max(margin, window.innerWidth - safeWidth - margin)
  const maxTop = Math.max(minTop, window.innerHeight - safeHeight - margin)
  return {
    left: Math.min(Math.max(margin, rawLeft), maxLeft),
    top: Math.min(Math.max(minTop, rawTop), maxTop),
  }
}

/**
 * Place the panel next to the floating button: horizontal edge follows the
 * button's screen half, vertical side prefers the roomier side.
 * @returns {{ left: number, top: number }}
 */
export function panelRectForAnchor(anchor, width, height) {
  const margin = 8
  const gap = 10
  const size = 52
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const minTop = windowsCaptionInset() + margin
  const horizontal = anchor.x + size / 2 <= viewportWidth / 2 ? 'left' : 'right'
  const rawLeft = horizontal === 'left' ? anchor.x : anchor.x + size - width
  const left = Math.min(Math.max(margin, rawLeft), Math.max(margin, viewportWidth - width - margin))
  const spaceBelow = viewportHeight - (anchor.y + size) - gap - margin
  const spaceAbove = anchor.y - gap - minTop
  const below = spaceBelow >= height || spaceBelow >= spaceAbove
  const rawTop = below ? anchor.y + size + gap : anchor.y - gap - height
  const top = Math.min(Math.max(minTop, rawTop), Math.max(minTop, viewportHeight - height - margin))
  return { left, top }
}

/** Where the floating button lands when the panel collapses. */
export function anchorFromPanel(rect, previousAnchor, reserveRight = 0) {
  const gap = 10
  const size = 52
  const reserve = Number.isFinite(reserveRight) && reserveRight > 0 ? reserveRight : 0
  const footprintWidth = rect.width + reserve
  const horizontal = rect.left + footprintWidth / 2 <= window.innerWidth / 2 ? 'left' : 'right'
  const x = horizontal === 'left' ? rect.left : rect.left + footprintWidth - size
  const above = rect.top + rect.height / 2 < previousAnchor.y + size / 2
  const y = above ? rect.bottom + gap : rect.top - gap - size
  return clampPosition(x, y, size, size)
}

/** Fixed-position overrides for a dragged element ({} keeps the CSS default). */
export function floatingPosition(position, width, height) {
  if (position === null) return {}
  const next = clampPosition(position.x, position.y, width, height)
  return { left: next.x, top: next.y, right: 'auto', bottom: 'auto' }
}

/** Default spot for the details window: beside the mirror panel when it fits. */
export function detailsDefaultPosition(width, height, panelBounds) {
  const margin = 8
  const gap = 10
  if (panelBounds !== null && typeof panelBounds === 'object') {
    const minTop = windowsCaptionInset() + margin
    const y = Math.min(
      Math.max(minTop, panelBounds.top),
      Math.max(minTop, window.innerHeight - height - margin),
    )
    const left = panelBounds.left - width - gap
    if (left >= margin) return { x: left, y }
    const right = panelBounds.right + gap
    if (right + width <= window.innerWidth - margin) return { x: right, y }
  }
  return clampPosition(
    Math.round((window.innerWidth - width) / 2),
    Math.round((window.innerHeight - height) / 2),
    width,
    height,
  )
}
