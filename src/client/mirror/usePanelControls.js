/** Panel dragging, rail clicks, resizing, position persistence and closing. */

import { MODE } from '../constants.js'
import { ANCHOR_POS_KEY, PANEL_MIN_WIDTH, PANEL_WIDTH, SIDEBAR_REACH, anchorFromPanel, clampMirrorWidth, clampPanelPosition, clampPosition, mirrorAreaForWidth, mirrorWidthFromDrag, railPopoverPosition, storePanelArea, storePosition, windowsCaptionInset } from '../platform/geometry.js'

export function usePanelControls({
  setOpen,
  setControl,
  setInputModeMenuOpen,
  setFrameReadyKey,
  detailsOpen,
  filesOpen,
  keyboardOpen,
  setSidebarExpanded,
  setAboutOpen,
  setAboutBox,
  setDragBarDragging,
  setDeviceSwitcherOpen,
  setDeviceBox,
  mode,
  setPanelArea,
  frameAspect,
  setResizePreview,
  anchor,
  setAnchor,
  setPanelPosition,
  setVersionHover,
  setVersionFocus,
  setVersionPinned,
  buttonRef,
  panelRef,
  panelHeaderRef,
  buttonDragRef,
  panelDragRef,
  panelResizeRef,
  resizeRafRef,
  railDragRef,
  railSuppressClickRef,
  dragBarDragRef,
  viewportRef,
  frameWidth,
  railReserve,
  stopRecording,
  closeKeyboardWindow,
  closeDetailsWindow,
  closeFilesWindow,
  cancelInputModePress,
  cancelMouseHover,
  disableMouseBackend,
  releaseMouseInput,
}) {
  // Drag support: press and move to reposition, release without moving to
  // activate. Positions are clamped to the viewport and persisted.
  const beginDrag = (event, ref, dragRef) => {
    const element = ref.current
    if (element === null) return
    const rect = element.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      last: { x: rect.left, y: rect.top },
    }
    element.setPointerCapture?.(event.pointerId)
    event.preventDefault()
  }

  const moveDrag = (event, ref, dragRef, setPosition) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    const element = ref.current
    const width = element?.offsetWidth ?? 52
    const height = element?.offsetHeight ?? 52
    const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
    drag.last = next
    setPosition(next)
  }

  const endDrag = (event, dragRef, key) => {
    const drag = dragRef.current
    dragRef.current = null
    if (drag === null || drag.pointerId !== event.pointerId) return null
    if (drag.moved && key !== null) storePosition(key, drag.last)
    return drag
  }

  const onButtonPointerDown = (event) => beginDrag(event, buttonRef, buttonDragRef)
  const onButtonPointerMove = (event) => moveDrag(event, buttonRef, buttonDragRef, setAnchor)
  const onButtonPointerUp = (event) => {
    const drag = endDrag(event, buttonDragRef, ANCHOR_POS_KEY)
    if (drag !== null && !drag.moved) {
      setFrameReadyKey(null)
      setControl(true)
      setOpen(true)
    }
  }
  const onPanelPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    const header = panelHeaderRef.current
    const target = event.target
    if (header === null || !(target instanceof Node) || !header.contains(target)) return
    // Never start a drag from a button or an open popup.
    if (target instanceof Element && target.closest('button, .dsh-android-popup') !== null) return
    beginDrag(event, panelRef, panelDragRef)
  }
  const onPanelPointerMove = (event) => {
    moveDrag(event, panelRef, panelDragRef, (next) => {
      setPanelPosition(next)
    })
  }
  const onPanelPointerUp = (event) => { endDrag(event, panelDragRef, null) }

  // Rail buttons double as the panel drag handles: a press that moves at
  // least 4px drags the panel (mouse/pen only, so touch can still scroll
  // the expanded list), while a shorter press stays a normal click.
  const RAIL_DRAG_THRESHOLD = 4
  const railPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    if (event.pointerType === 'touch') return
    if (event.currentTarget?.disabled === true) return
    const panel = panelRef.current
    if (panel === null) return
    const rect = panel.getBoundingClientRect()
    railDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panelX: rect.left,
      panelY: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    }
    railSuppressClickRef.current = false
    // Capture immediately (without preventDefault) so a drag that starts
    // at the button's outer edge still receives pointermove after leaving
    // the 32px circle; plain clicks and the control long-press are intact.
    try { event.currentTarget?.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
  }
  const railPointerMove = (event) => {
    const drag = railDragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < RAIL_DRAG_THRESHOLD) return
      drag.moved = true
      cancelInputModePress()
      setInputModeMenuOpen(false)
      setAboutOpen(false)
      setAboutBox(null)
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
    }
    const next = clampPanelPosition(
      drag.panelX + event.clientX - drag.startX,
      drag.panelY + event.clientY - drag.startY,
      drag.width,
      drag.height,
      SIDEBAR_REACH,
    )
    setPanelPosition(next)
  }
  const railPointerUp = (event) => {
    const drag = railDragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    railDragRef.current = null
    if (!drag.moved) return
    railSuppressClickRef.current = true
    window.setTimeout(() => { railSuppressClickRef.current = false }, 0)
  }
  const railPointerCancel = (event) => {
    const drag = railDragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    railDragRef.current = null
  }
  const railClick = (handler) => (event) => {
    if (railSuppressClickRef.current) {
      railSuppressClickRef.current = false
      event.preventDefault()
      event.stopPropagation()
      return
    }
    handler(event)
  }

  // Top-center floating drag bar: hidden above the top edge until its
  // hover strip is hovered or the handle is keyboard-focused, then slides
  // down. Pressing and dragging moves the panel; arrows nudge it.
  const dragBarPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    const panel = panelRef.current
    if (panel === null) return
    const rect = panel.getBoundingClientRect()
    dragBarDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panelX: rect.left,
      panelY: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    }
    setDragBarDragging(true)
    try { event.currentTarget?.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
  }
  const dragBarPointerMove = (event) => {
    const drag = dragBarDragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < RAIL_DRAG_THRESHOLD) return
      drag.moved = true
      setInputModeMenuOpen(false)
      setAboutOpen(false)
      setAboutBox(null)
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
    }
    const next = clampPanelPosition(
      drag.panelX + event.clientX - drag.startX,
      drag.panelY + event.clientY - drag.startY,
      drag.width,
      drag.height,
      SIDEBAR_REACH,
    )
    setPanelPosition(next)
  }
  const dragBarPointerEnd = (event) => {
    const drag = dragBarDragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    dragBarDragRef.current = null
    setDragBarDragging(false)
  }
  const dragBarKeyDown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const step = 16
    let dx = 0
    let dy = 0
    if (event.key === 'ArrowLeft') dx = -step
    else if (event.key === 'ArrowRight') dx = step
    else if (event.key === 'ArrowUp') dy = -step
    else if (event.key === 'ArrowDown') dy = step
    if (dx === 0 && dy === 0) return
    const panel = panelRef.current
    if (panel === null) return
    const rect = panel.getBoundingClientRect()
    event.preventDefault()
    setPanelPosition(clampPanelPosition(
      rect.left + dx,
      rect.top + dy,
      rect.width,
      rect.height,
      railReserve,
    ))
  }

  const railPopoverBoxFor = (button, width, height) => {
    const element = button instanceof Element ? button : null
    if (element === null) return null
    const rect = element.getBoundingClientRect()
    const boxWidth = Math.min(width, Math.max(80, window.innerWidth - 16))
    const boxHeight = Math.min(height, Math.max(80, window.innerHeight - windowsCaptionInset() - 16))
    return {
      ...railPopoverPosition(rect, boxWidth, boxHeight),
      width: boxWidth,
      height: boxHeight,
    }
  }

  const mirrorLimitsAt = (position, aspect) => ({
    maxWidth: Math.max(0, window.innerWidth - 8 - position.x - SIDEBAR_REACH),
    maxHeight: Math.max(0, window.innerHeight - 8 - position.y),
    minWidth: Math.max(0, PANEL_MIN_WIDTH),
  })

  const materializePanelPosition = () => {
    const panel = panelRef.current
    if (panel === null) return null
    const rect = panel.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return clampPanelPosition(rect.left, rect.top, rect.width, rect.height, railReserve)
  }

  const beginPanelResize = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    if (panelResizeRef.current !== null || mode !== MODE.ready || frameAspect === null) return
    const panel = panelRef.current
    const mirror = viewportRef.current
    if (panel === null || mirror === null) return
    const rect = panel.getBoundingClientRect()
    const frameRect = mirror.getBoundingClientRect()
    if (frameRect.width <= 0 || frameRect.height <= 0) return
    const topLeft = clampPanelPosition(rect.left, rect.top, rect.width, rect.height, railReserve)
    const last = { width: frameRect.width, height: frameRect.height }
    panelResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: last.width,
      startHeight: last.height,
      aspect: frameAspect,
      topLeft,
      last,
      moved: false,
    }
    setPanelPosition(topLeft)
    setResizePreview(last)
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
    event.stopPropagation()
  }

  const onResizePointerMove = (event) => {
    const drag = panelResizeRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const rawWidth = mirrorWidthFromDrag(
      drag.startWidth,
      drag.startHeight,
      event.clientX - drag.startX,
      event.clientY - drag.startY,
      drag.aspect,
    )
    const limits = mirrorLimitsAt(drag.topLeft, drag.aspect)
    const width = clampMirrorWidth(
      rawWidth,
      drag.aspect,
      limits.maxWidth,
      limits.maxHeight,
      limits.minWidth,
    )
    if (Math.abs(width - drag.startWidth) > 0.5) drag.moved = true
    drag.last = { width, height: width / drag.aspect }
    if (resizeRafRef.current === null) {
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null
        const active = panelResizeRef.current
        if (active !== null) setResizePreview(active.last)
      })
    }
    event.preventDefault()
  }

  const finishPanelResize = (event) => {
    const drag = panelResizeRef.current
    if (drag === null) return
    if (event?.pointerId !== undefined && drag.pointerId !== event.pointerId) return
    panelResizeRef.current = null
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current)
      resizeRafRef.current = null
    }
    setResizePreview(null)
    if (drag.moved) {
      const width = Math.max(1, drag.last.width)
      const area = Math.max(1, width * (width / drag.aspect))
      setPanelArea(area)
      storePanelArea(area)
    }
    if (event?.type === 'pointerup' && event.pointerId !== undefined) {
      try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* ignore */ }
    }
  }

  const commitPanelMirrorWidth = (width) => {
    if (panelResizeRef.current !== null || frameAspect === null) return
    const topLeft = materializePanelPosition()
    if (topLeft === null) return
    const limits = mirrorLimitsAt(topLeft, frameAspect)
    const nextWidth = clampMirrorWidth(
      width,
      frameAspect,
      limits.maxWidth,
      limits.maxHeight,
      limits.minWidth,
    )
    if (nextWidth <= 0) return
    const area = Math.max(1, nextWidth * (nextWidth / frameAspect))
    setPanelPosition(topLeft)
    setResizePreview(null)
    setPanelArea(area)
    storePanelArea(area)
  }

  const RESIZE_KEYBOARD_STEP = 16
  const onResizeKeyDown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    let direction = 0
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') direction = 1
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') direction = -1
    if (direction === 0) return
    event.preventDefault()
    commitPanelMirrorWidth(frameWidth + direction * RESIZE_KEYBOARD_STEP)
  }

  const resetPanelSize = (event) => {
    event?.preventDefault()
    if (panelResizeRef.current !== null || frameAspect === null) return
    const area = mirrorAreaForWidth(PANEL_WIDTH, frameAspect)
    setResizePreview(null)
    setPanelArea(area)
    storePanelArea(area)
  }

  const closePanel = () => {
    stopRecording('panel-closed')
    cancelInputModePress()
    setInputModeMenuOpen(false)
    cancelMouseHover()
    releaseMouseInput()
    disableMouseBackend()
    const panel = panelRef.current
    if (panel !== null) {
      const next = anchorFromPanel(panel.getBoundingClientRect(), anchor, railReserve)
      setAnchor(next)
      storePosition(ANCHOR_POS_KEY, next)
    }
    if (keyboardOpen) closeKeyboardWindow()
    if (detailsOpen) closeDetailsWindow()
    if (filesOpen) closeFilesWindow()
    panelResizeRef.current = null
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current)
      resizeRafRef.current = null
    }
    setResizePreview(null)
    setPanelPosition(null)
    setVersionHover(false)
    setVersionFocus(false)
    setVersionPinned(false)
    setSidebarExpanded(false)
    setAboutOpen(false)
    setAboutBox(null)
    setDeviceBox(null)
    setDeviceSwitcherOpen(false)
    railDragRef.current = null
    railSuppressClickRef.current = false
    dragBarDragRef.current = null
    setDragBarDragging(false)
    setOpen(false)
  }

  return {
    beginPanelResize,
    closePanel,
    dragBarKeyDown,
    dragBarPointerDown,
    dragBarPointerEnd,
    dragBarPointerMove,
    finishPanelResize,
    onButtonPointerDown,
    onButtonPointerMove,
    onButtonPointerUp,
    onPanelPointerDown,
    onPanelPointerMove,
    onPanelPointerUp,
    onResizeKeyDown,
    onResizePointerMove,
    railClick,
    railPointerCancel,
    railPointerDown,
    railPointerMove,
    railPointerUp,
    railPopoverBoxFor,
    resetPanelSize,
  }
}
