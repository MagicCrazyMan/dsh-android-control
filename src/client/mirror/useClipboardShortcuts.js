/** Hover/focus flyout state for the clipboard rail shortcut buttons. */

import { MODE } from '../constants.js'
import {
  RAIL_FLYOUT_HEIGHT,
  RAIL_FLYOUT_WIDTH,
  SIDEBAR_BUTTON_SIZE,
  SIDEBAR_PADDING,
  railFlyoutPosition,
} from '../platform/geometry.js'
import { React } from '../ui/runtime.js'

export const CLIPBOARD_FLYOUT_OPEN_DELAY_MS = 90
export const CLIPBOARD_FLYOUT_CLOSE_DELAY_MS = 150
export const CLIPBOARD_FLYOUT_EXIT_MS = 160

/**
 * Keeps the two-button flyout anchored to the left of the clipboard rail
 * button while the pointer travels from the button to the flyout. The rail
 * list clips overflowing HTML children, so the flyout itself renders at the
 * panel root with fixed coordinates.
 */
export function useClipboardShortcuts({
  open,
  mode,
  sidebarExpanded,
  panelRef,
  clipboardButtonRef,
  clipboardFlyoutRef,
}) {
  const [clipboardFlyoutBox, setClipboardFlyoutBox] = React.useState(null)
  const [clipboardFlyoutOpen, setClipboardFlyoutOpen] = React.useState(false)
  const openRef = React.useRef(false)
  const mountedRef = React.useRef(false)
  const openTimerRef = React.useRef(null)
  const closeTimerRef = React.useRef(null)
  const unmountTimerRef = React.useRef(null)
  const suppressNextFocusOpenRef = React.useRef(false)
  const readyRef = React.useRef(false)
  const sidebarExpandedRef = React.useRef(sidebarExpanded)
  readyRef.current = open && mode === MODE.ready
  sidebarExpandedRef.current = sidebarExpanded

  const clearOpenTimer = React.useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
  }, [])

  const clearCloseTimer = React.useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const clearUnmountTimer = React.useCallback(() => {
    if (unmountTimerRef.current !== null) {
      window.clearTimeout(unmountTimerRef.current)
      unmountTimerRef.current = null
    }
  }, [])

  const scheduleUnmount = React.useCallback(() => {
    clearUnmountTimer()
    unmountTimerRef.current = window.setTimeout(() => {
      unmountTimerRef.current = null
      mountedRef.current = false
      setClipboardFlyoutBox(null)
    }, CLIPBOARD_FLYOUT_EXIT_MS)
  }, [clearUnmountTimer])

  const closeClipboardFlyout = React.useCallback((options = {}) => {
    const animate = options.animate !== false
    clearOpenTimer()
    clearCloseTimer()
    openRef.current = false
    if (!mountedRef.current) {
      setClipboardFlyoutOpen(false)
      return
    }
    setClipboardFlyoutOpen(false)
    if (!animate) {
      clearUnmountTimer()
      mountedRef.current = false
      setClipboardFlyoutBox(null)
      return
    }
    if (unmountTimerRef.current === null) scheduleUnmount()
  }, [clearOpenTimer, clearCloseTimer, clearUnmountTimer, scheduleUnmount])

  const computeBox = React.useCallback(() => {
    const panel = panelRef.current
    const button = clipboardButtonRef.current
    if (panel === null || button === null) return null
    const panelRect = panel.getBoundingClientRect()
    const buttonRect = button.getBoundingClientRect()
    // Rail buttons slide fully out on hover/focus: expanded buttons start
    // SIDEBAR_PADDING right of the mirror edge, collapsed hover buttons at it.
    const buttonLeft = panelRect.right + (sidebarExpandedRef.current ? SIDEBAR_PADDING : 0)
    return railFlyoutPosition({
      left: buttonLeft,
      right: buttonLeft + SIDEBAR_BUTTON_SIZE,
      top: buttonRect.top,
      bottom: buttonRect.bottom,
    }, RAIL_FLYOUT_WIDTH, RAIL_FLYOUT_HEIGHT)
  }, [panelRef, clipboardButtonRef])

  const showClipboardFlyout = React.useCallback((immediate = false) => {
    if (!readyRef.current) return false
    clearCloseTimer()
    clearUnmountTimer()
    if (openRef.current) return true
    clearOpenTimer()
    const reveal = () => {
      openTimerRef.current = null
      if (!readyRef.current) return
      const box = computeBox()
      if (box === null) {
        if (mountedRef.current) scheduleUnmount()
        return
      }
      openRef.current = true
      mountedRef.current = true
      setClipboardFlyoutBox(box)
      setClipboardFlyoutOpen(true)
    }
    if (immediate === true) reveal()
    else openTimerRef.current = window.setTimeout(reveal, CLIPBOARD_FLYOUT_OPEN_DELAY_MS)
    return true
  }, [computeBox, clearOpenTimer, clearCloseTimer, clearUnmountTimer, scheduleUnmount])

  const scheduleCloseClipboardFlyout = React.useCallback(() => {
    clearOpenTimer()
    if (openRef.current) {
      if (closeTimerRef.current !== null) return
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null
        closeClipboardFlyout({ animate: true })
      }, CLIPBOARD_FLYOUT_CLOSE_DELAY_MS)
      return
    }
    // Re-entering the button cancels a running retract; if the pointer
    // leaves again before the delayed reveal, finish the closing animation.
    if (mountedRef.current && unmountTimerRef.current === null) scheduleUnmount()
  }, [clearOpenTimer, closeClipboardFlyout, scheduleUnmount])

  const cancelCloseClipboardFlyout = React.useCallback(() => {
    clearCloseTimer()
  }, [clearCloseTimer])

  const onButtonPointerEnter = React.useCallback((event) => {
    if (event.pointerType === 'touch') return
    showClipboardFlyout(false)
  }, [showClipboardFlyout])

  const onButtonPointerLeave = React.useCallback((event) => {
    if (event.pointerType === 'touch') return
    scheduleCloseClipboardFlyout()
  }, [scheduleCloseClipboardFlyout])

  const onButtonFocus = React.useCallback((event) => {
    if (suppressNextFocusOpenRef.current) {
      suppressNextFocusOpenRef.current = false
      return
    }
    if (event.currentTarget?.matches?.(':focus-visible') === true) showClipboardFlyout(true)
  }, [showClipboardFlyout])

  const onButtonBlur = React.useCallback((event) => {
    const next = event.relatedTarget
    if (next instanceof Node && clipboardFlyoutRef.current?.contains(next)) return
    scheduleCloseClipboardFlyout()
  }, [clipboardFlyoutRef, scheduleCloseClipboardFlyout])

  const focusFirstShortcut = React.useCallback(() => {
    const focus = () => {
      const flyout = clipboardFlyoutRef.current
      if (flyout === null) return
      const first = flyout.querySelector('button:not(:disabled)')
      if (first !== null) first.focus()
    }
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(focus)
    else window.setTimeout(focus, 0)
  }, [clipboardFlyoutRef])

  const onButtonKeyDown = React.useCallback((event) => {
    if (event.key !== 'ArrowLeft' || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    if (!readyRef.current) return
    if (!openRef.current) {
      showClipboardFlyout(true)
      focusFirstShortcut()
      return
    }
    focusFirstShortcut()
  }, [showClipboardFlyout, focusFirstShortcut])

  const onButtonPointerDown = React.useCallback(() => {
    closeClipboardFlyout({ animate: false })
  }, [closeClipboardFlyout])

  const onFlyoutPointerEnter = React.useCallback(() => {
    cancelCloseClipboardFlyout()
  }, [cancelCloseClipboardFlyout])

  const onFlyoutPointerLeave = React.useCallback(() => {
    scheduleCloseClipboardFlyout()
  }, [scheduleCloseClipboardFlyout])

  const onFlyoutFocus = React.useCallback(() => {
    cancelCloseClipboardFlyout()
  }, [cancelCloseClipboardFlyout])

  const onFlyoutBlur = React.useCallback((event) => {
    const next = event.relatedTarget
    if (next instanceof Node && clipboardFlyoutRef.current?.contains(next)) return
    if (next instanceof Node && clipboardButtonRef.current?.contains(next)) return
    scheduleCloseClipboardFlyout()
  }, [clipboardFlyoutRef, clipboardButtonRef, scheduleCloseClipboardFlyout])

  const onFlyoutKeyDown = React.useCallback((event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      suppressNextFocusOpenRef.current = true
      closeClipboardFlyout({ animate: true })
      const button = clipboardButtonRef.current
      if (button !== null) button.focus()
      window.setTimeout(() => { suppressNextFocusOpenRef.current = false }, 0)
      return
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      const button = clipboardButtonRef.current
      if (button !== null) button.focus()
    }
  }, [clipboardButtonRef, closeClipboardFlyout])

  React.useEffect(() => {
    if (!open || mode !== MODE.ready) closeClipboardFlyout({ animate: false })
  }, [open, mode, closeClipboardFlyout])

  React.useEffect(() => {
    closeClipboardFlyout({ animate: false })
  }, [sidebarExpanded, closeClipboardFlyout])

  React.useEffect(() => {
    if (clipboardFlyoutBox === null) return undefined
    const onResize = () => closeClipboardFlyout({ animate: false })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [clipboardFlyoutBox, closeClipboardFlyout])

  React.useEffect(() => () => {
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current)
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    if (unmountTimerRef.current !== null) window.clearTimeout(unmountTimerRef.current)
  }, [])

  return {
    clipboardFlyoutBox,
    clipboardFlyoutOpen,
    closeClipboardFlyout,
    clipboardShortcutButtonHandlers: {
      onPointerEnter: onButtonPointerEnter,
      onPointerLeave: onButtonPointerLeave,
      onFocus: onButtonFocus,
      onBlur: onButtonBlur,
      onKeyDown: onButtonKeyDown,
      onPointerDown: onButtonPointerDown,
    },
    clipboardFlyoutHandlers: {
      onPointerEnter: onFlyoutPointerEnter,
      onPointerLeave: onFlyoutPointerLeave,
      onFocus: onFlyoutFocus,
      onBlur: onFlyoutBlur,
      onKeyDown: onFlyoutKeyDown,
    },
  }
}
