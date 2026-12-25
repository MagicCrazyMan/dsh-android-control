import assert from 'node:assert/strict'
import * as r from '../src/client/platform/geometry.js'
import { readClientSource } from './client-source.mjs'

// Geometry helpers are imported directly; source checks cover the rendered
// rail markup and the stylesheet contract.
const source = readClientSource()

const styleProps = new Map()
const root = {
  attrs: new Set(),
  style: {
    setProperty(name, value) { styleProps.set(name, value) },
    getPropertyValue(name) { return styleProps.get(name) ?? '' },
  },
  hasAttribute(name) { return this.attrs.has(name) },
  setAttributeFlag(name, on) { if (on) this.attrs.add(name); else this.attrs.delete(name) },
}
const fakeWindow = {
  innerWidth: 1280,
  innerHeight: 800,
}
globalThis.window = fakeWindow
globalThis.document = { documentElement: root }
const plain = value => JSON.parse(JSON.stringify(value))

// The expanded rail keeps the design's exact top-to-bottom action order.
assert.deepEqual([...r.RAIL_ORDER], [
  'about', 'device', 'details', 'refresh', 'view', 'sound', 'record',
  'capture', 'files', 'input', 'clipboard', 'control', 'keyboard', 'wake',
])
assert.equal(r.SIDEBAR_BUTTON_SIZE, 32)
assert.equal(r.SIDEBAR_HIDDEN_RATIO, 0.4)
assert.equal(r.SIDEBAR_BASE_OFFSET, 3.2)
assert.equal(r.SIDEBAR_HOVER_SLIDE, 16)
assert.equal(r.SIDEBAR_PADDING, 6)
assert.equal(r.SIDEBAR_SLIDE, 22)
assert.equal(r.SIDEBAR_REACH, 38)
// CSS geometry must stay in sync with the clamped overhang.
assert.ok(r.SIDEBAR_WIDTH >= r.SIDEBAR_REACH, 'rail box covers the full reveal')

// clampPanelPosition keeps the mirror plus its right-edge overhang in bounds.
assert.deepEqual(plain(r.clampPanelPosition(-50, -20, 288, 500, r.SIDEBAR_REACH)), { x: 8, y: 8 })
assert.deepEqual(
  plain(r.clampPanelPosition(2000, 900, 200, 100, r.SIDEBAR_REACH)),
  { x: 1280 - 200 - 38 - 8, y: 800 - 100 - 8 },
  'right/bottom clamp reserves the slider overhang',
)
assert.deepEqual(
  plain(r.clampPanelPosition(2000, 900, 200, 100, 0)),
  { x: 1280 - 200 - 8, y: 800 - 100 - 8 },
  'no overhang is reserved for the legacy loading/selection card',
)
assert.deepEqual(
  plain(r.clampPanelPosition(0, 0, 288, 500, 38)),
  { x: 8, y: 8 },
  'left/top margin is preserved',
)
// A viewport too small for the reserved overhang still clamps to the margin.
assert.deepEqual(plain(r.clampPanelPosition(9999, 9999, 1280, 800, 38)), { x: 8, y: 8 })

// Windows caption inset raises the top bound for the borderless panel too.
root.setAttributeFlag('data-windows-titlebar', true)
root.style.setProperty('--dsh-windows-titlebar-height', '40px')
assert.equal(r.clampPanelPosition(100, 0, 288, 500, 38).y, 48)
root.setAttributeFlag('data-fullscreen', true)
assert.equal(r.clampPanelPosition(100, 0, 288, 500, 38).y, 8)
root.setAttributeFlag('data-fullscreen', false)

// Rail popovers prefer the left of the button, flip right when cramped, and
// stay below the caption inset.
assert.deepEqual(
  plain(r.railPopoverPosition({ left: 1000, right: 1032, top: 200, bottom: 232 }, 220, 150)),
  { left: 1000 - 220 - 6, top: 200 },
)
assert.deepEqual(
  plain(r.railPopoverPosition({ left: 100, right: 132, top: 700, bottom: 732 }, 220, 150)),
  { left: 132 + 6, top: 800 - 150 - 8 },
  'cramped left flips right and the bottom is clamped',
)
assert.deepEqual(
  plain(r.railPopoverPosition({ left: 1000, right: 1032, top: 0, bottom: 32 }, 220, 150)),
  { left: 1000 - 220 - 6, top: 48 },
  'popover top respects the Windows caption inset',
)
assert.deepEqual(
  plain(r.railPopoverPosition({ left: 100, right: 132, top: 100, bottom: 132 }, 1200, 150)),
  { left: 1280 - 1200 - 8, top: 100 },
  'an oversized popover is clamped inside the right viewport edge',
)
// Clipboard shortcut flyout: two stacked 32px buttons centered on the hovered
// rail button, left of it by default, flipped/clamped when cramped.
assert.equal(r.RAIL_FLYOUT_WIDTH, 32)
assert.equal(r.RAIL_FLYOUT_HEIGHT, 70)
assert.deepEqual(
  plain(r.railFlyoutPosition({ left: 1000, right: 1032, top: 200, bottom: 232 }, 32, 70)),
  { left: 1000 - 32 - 6, top: 216 - 35 },
)
assert.deepEqual(
  plain(r.railFlyoutPosition({ left: 20, right: 52, top: 760, bottom: 792 })),
  { left: 52 + 6, top: 800 - 70 - 8 },
  'cramped left flips right and the bottom is clamped',
)
assert.deepEqual(
  plain(r.railFlyoutPosition({ left: 1000, right: 1032, top: 0, bottom: 32 }, 32, 70)),
  { left: 1000 - 32 - 6, top: 48 },
  'flyout top respects the Windows caption inset',
)

// Collapsing the panel derives the FAB anchor from the full footprint, so the
// rail overhang cannot push the button off-screen.
const withRail = plain(r.anchorFromPanel(
  { left: 900, right: 1200, width: 300, top: 100, bottom: 600 },
  { x: 100, y: 700 },
  r.SIDEBAR_REACH,
))
const withoutRail = plain(r.anchorFromPanel(
  { left: 900, right: 1200, width: 300, top: 100, bottom: 600 },
  { x: 100, y: 700 },
  0,
))
assert.equal(withRail.x, withoutRail.x + r.SIDEBAR_REACH)
assert.ok(withRail.x + 52 <= 1280 - 8)

// Static wiring guards for the borderless panel/rail contract.
assert.ok(source.includes('className: \'dsh-android-ui dsh-android-panel\''))
assert.ok(source.includes('dsh-android-panel-rail'))
assert.ok(source.includes('dsh-android-railbtn'))
assert.ok(source.includes('dsh-android-rail-list'))
assert.ok(source.includes('dsh-android-panel-inputbar'))
assert.ok(source.includes("'aria-controls': options.controls"))
assert.ok(source.includes("controls: 'dsh-android-rail-list'"))
assert.ok(source.includes("event.key !== 'Escape' || event.defaultPrevented"))
assert.ok(source.includes('stopMirrorEvent'))
assert.ok(!source.includes('dsh-android-toolbar'), 'legacy bottom toolbar must be gone')
assert.ok(!source.includes('PANEL_CHROME_WIDTH'), 'legacy card chrome constant must be gone')

// CSS contracts: hidden scrollbar, screen-layer ordering, reduced motion.
const railListCss = source.slice(source.indexOf('.dsh-android-rail-list {'), source.indexOf('.dsh-android-rail-list::-webkit-scrollbar'))
assert.match(railListCss, /overflow-y:\s*auto/)
assert.match(railListCss, /scrollbar-width:\s*none/)
assert.match(railListCss, /overscroll-behavior:\s*contain/)
assert.match(source, /\.dsh-android-rail-list::-webkit-scrollbar\s*\{\s*display:\s*none/)
const panelRailCss = source.slice(source.indexOf('.dsh-android-panel-rail {'), source.indexOf('.dsh-android-rail-top,'))
assert.doesNotMatch(panelRailCss, /z-index/, 'rail must stay out of its own stacking context so fixed menus can layer above the viewport')
assert.match(source, /\.dsh-android-panel \.dsh-android-viewport\s*\{[^}]*z-index:\s*1/s)
const panelRootCss = source.slice(source.indexOf('.dsh-android-panel {'), source.indexOf('.dsh-android-panel .dsh-android-viewport {'))
assert.match(panelRootCss, /border-radius:\s*var\(--ac-radius-lg\)/)
assert.match(panelRootCss, /box-shadow:\s*var\(--ac-shadow\)/)
assert.match(panelRootCss, /background:\s*transparent/)
assert.match(source, /\.dsh-android-panel-rail \.dsh-android-railbtn\s*\{[^}]*pointer-events:\s*auto/s)
assert.match(source, /\.dsh-android-panel-rail \.dsh-android-railbtn\s*\{[^}]*transform:\s*translateX\(3\.2px\)/s)
assert.match(source, /\.dsh-android-panel-rail \.dsh-android-railbtn\.is-close:hover:not\(:disabled\)\s*\{\s*border-color:\s*var\(--ac-danger\);\s*color:\s*var\(--ac-danger\);\s*\}/)
assert.ok(source.includes("className: 'is-close'"))
assert.match(source, /\.dsh-android-panel-rail \.dsh-android-railbtn:hover:not\(:disabled\),\s*\.dsh-android-panel-rail \.dsh-android-railbtn:focus-visible\s*\{[^}]*translateX\(16px\)/s)
assert.match(source, /\.dsh-android-panel-rail\.is-expanded \.dsh-android-railbtn,\s*\.dsh-android-panel-rail\.is-expanded \.dsh-android-railbtn:hover:not\(:disabled\),\s*\.dsh-android-panel-rail\.is-expanded \.dsh-android-railbtn:focus-visible\s*\{[^}]*translateX\(22px\)/s)
// Expanded list hugs the collapse button (auto top margin = downward alignment).
assert.match(source, /\.dsh-android-rail-list > \.dsh-android-railbtn:first-child\s*\{[^}]*margin-top:\s*auto/s)
// Active highlight stays opaque and does not lose the accent tint on hover.
const activeRule = source.slice(
  source.indexOf('.dsh-android-panel-rail .dsh-android-railbtn:active:not(:disabled),'),
  source.indexOf('.dsh-android-panel-rail .dsh-android-railbtn.is-recording,'),
)
assert.match(activeRule, /background:\s*color-mix\(in srgb, var\(--ac-accent\) 18%, var\(--ac-surface\)\)/)
assert.ok(!activeRule.includes('var(--ac-accent-soft)'), 'active rail button must not use a transparent accent tint')
assert.match(activeRule, /\.dsh-android-railbtn\.is-active:hover:not\(:disabled\)/)
// Clipboard rail shortcut flyout wiring and styling.
assert.ok(source.includes('dsh-android-clipboard-flyout'))
assert.ok(source.includes("ariaLabel: '手机同步到浏览器'"))
assert.ok(source.includes("ariaLabel: '浏览器同步到手机'"))
assert.ok(source.includes('useClipboardShortcuts'))
assert.ok(source.includes("name: 'download'"))
assert.ok(source.includes("name: 'upload'"))
assert.ok(source.includes('CLIPBOARD_FLYOUT_EXIT_MS'))
assert.ok(source.includes('closing: !clipboardFlyoutOpen'))
assert.ok(source.includes("className: `dsh-android-clipboard-flyout${closing === true ? ' is-closing' : ''}`"))
const clipboardFlyoutCss = source.slice(
  source.indexOf('.dsh-android-clipboard-flyout {'),
  source.indexOf('.dsh-android-panel-inputbar {'),
)
assert.match(clipboardFlyoutCss, /position:\s*fixed/)
assert.match(clipboardFlyoutCss, /flex-direction:\s*column/)
assert.match(clipboardFlyoutCss, /gap:\s*6px/)
assert.match(clipboardFlyoutCss, /width:\s*32px/)
assert.match(clipboardFlyoutCss, /border-radius:\s*50%/)
assert.match(clipboardFlyoutCss, /animation:\s*dsh-android-flyout-in/)
assert.match(
  clipboardFlyoutCss,
  /\.dsh-android-clipboard-flyout\.is-closing\s*\{[^}]*animation:\s*dsh-android-flyout-out[^}]*pointer-events:\s*none/s,
)
assert.match(clipboardFlyoutCss, /@keyframes dsh-android-flyout-out/)
assert.match(
  source,
  /\.dsh-android-clipboard-flyout\.is-closing\s*\{\s*animation:\s*none;\s*\}/,
)
// Top-center floating drag bar: hidden above the top edge, slides down on
// hover / focus-visible / active drag, and is wired to pointer + keyboard move.
const dragCss = source.slice(
  source.indexOf('.dsh-android-panel-dragzone {'),
  source.indexOf('.dsh-android-tooltip,'),
)
assert.match(dragCss, /top:\s*0/)
assert.match(dragCss, /left:\s*50%/)
assert.match(dragCss, /width:\s*96px/)
assert.match(dragCss, /height:\s*20px/)
assert.match(dragCss, /overflow:\s*hidden/)
assert.match(dragCss, /z-index:\s*4/)
assert.match(dragCss, /transform:\s*translateX\(-50%\)/)
assert.match(dragCss, /\.dsh-android-panel-draghandle\s*\{[^}]*width:\s*80px[^}]*height:\s*8px/s)
assert.match(dragCss, /\.dsh-android-panel-draghandle\s*\{[^}]*opacity:\s*0/s)
assert.match(dragCss, /\.dsh-android-panel-draghandle\s*\{[^}]*transform:\s*translateY\(-20px\)/s)
assert.ok(!dragCss.includes('draggrip'), 'drag handle has no inner grip bar')
assert.match(dragCss, /\.dsh-android-panel-draghandle\s*\{[^}]*transition:\s*transform var\(--ac-rail-duration\)/s)
assert.match(dragCss, /\.dsh-android-panel-dragzone:hover \.dsh-android-panel-draghandle,\s*\.dsh-android-panel-dragzone\.is-dragging \.dsh-android-panel-draghandle,\s*\.dsh-android-panel-draghandle:focus-visible\s*\{[^}]*opacity:\s*1[^}]*transform:\s*translateY\(0\)/s)
assert.ok(source.includes('className: `dsh-android-panel-dragzone${dragBarDragging ? \' is-dragging\' : \'\'}`'))
assert.ok(source.includes("className: 'dsh-android-panel-draghandle'"))
assert.ok(!source.includes('dsh-android-panel-draggrip'))
assert.ok(source.includes("'aria-label': '拖动移动面板'"))
assert.ok(source.includes('onPointerDown: dragBarPointerDown'))
assert.ok(source.includes('onPointerMove: dragBarPointerMove'))
assert.ok(source.includes('onPointerUp: dragBarPointerEnd'))
assert.ok(source.includes('onKeyDown: dragBarKeyDown'))
assert.ok(source.includes('const dragBarPointerDown'))
assert.ok(source.includes('dragBarDragRef.current = null'))

// Resize handle: enlarged dark icon flush with the corner, no hover chip or
// recolor, and only the lower-right half-triangle accepts pointer input.
const resizeCss = source.slice(
  source.indexOf('.dsh-android-resize-handle {'),
  source.indexOf('.dsh-android-tooltip,'),
)
assert.match(resizeCss, /right:\s*-2px/)
assert.match(resizeCss, /bottom:\s*-2px/)
assert.match(resizeCss, /width:\s*18px/)
assert.match(resizeCss, /height:\s*18px/)
assert.match(resizeCss, /background:\s*transparent/)
assert.match(resizeCss, /color:\s*#3b3b3b80/)
assert.match(resizeCss, /pointer-events:\s*none/)
assert.match(resizeCss, /\.dsh-android-resize-handle svg\s*\{[^}]*width:\s*24px[^}]*height:\s*24px/s)
assert.match(resizeCss, /\.dsh-android-resize-hit\s*\{[^}]*clip-path:\s*polygon\(100% 0, 100% 100%, 0 100%\)/s)
assert.match(resizeCss, /\.dsh-android-resize-hit\s*\{[^}]*pointer-events:\s*auto/s)
assert.match(resizeCss, /\.dsh-android-resize-hit\s*\{[^}]*touch-action:\s*none/s)
assert.doesNotMatch(resizeCss, /\.dsh-android-resize-handle:hover/, 'hover must not change the handle background or color')
assert.doesNotMatch(resizeCss, /\.dsh-android-resize-handle\.is-active/, 'active resizing must not change the handle background or color')
assert.match(resizeCss, /\.dsh-android-resize-handle:focus-visible\s*\{[^}]*outline:/s)
assert.ok(source.includes("className: 'dsh-android-resize-hit'"))
assert.ok(source.includes("className: 'dsh-android-resize-icon'"))
const reduced = source.slice(source.indexOf('@media (prefers-reduced-motion: reduce)'))
assert.match(reduced, /\.dsh-android-panel-rail \.dsh-android-railbtn/)
assert.match(reduced, /\.dsh-android-rail-list/)
assert.match(reduced, /\.dsh-android-rail-bottom/)
assert.match(reduced, /\.dsh-android-rail-collapse/)
assert.match(reduced, /\.dsh-android-panel-draghandle/)

console.log('validated rail order, borderless geometry, popover anchoring and CSS contracts')
