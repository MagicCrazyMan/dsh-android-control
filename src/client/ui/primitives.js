/** Shared icons, buttons and cards for every floating surface. */

import { ICON_DATA_URL } from '../build-info.js'
import { windowsCaptionInset } from '../platform/geometry.js'
import { h } from './runtime.js'

export function BrandIcon(props) {
  return h('img', {
    src: ICON_DATA_URL,
    alt: '',
    draggable: false,
    style: {
      width: props.size,
      height: props.size,
      display: 'block',
      borderRadius: props.size,
      pointerEvents: 'none',
    },
  })
}

/**
 * Single stroke-icon set for every panel, keyboard and details control
 * (Lucide path data, ISC): 24 viewBox, 2px stroke, round joins.
 */
export const UI_ICON_SHAPES = {
  'arrow-left': [
    ['path', { d: 'm12 19-7-7 7-7' }],
    ['path', { d: 'M19 12H5' }],
  ],
  home: [
    ['path', { d: 'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8' }],
    ['path', { d: 'M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
  ],
  recents: [
    ['rect', { width: 12, height: 18, x: 10, y: 3, rx: 2 }],
    ['path', { d: 'M6 5v14' }],
    ['path', { d: 'M2 7v10' }],
  ],
  sun: [
    ['circle', { cx: 12, cy: 12, r: 4 }],
    ['path', { d: 'M12 2v2' }],
    ['path', { d: 'M12 20v2' }],
    ['path', { d: 'm4.93 4.93 1.41 1.41' }],
    ['path', { d: 'm17.66 17.66 1.41 1.41' }],
    ['path', { d: 'M2 12h2' }],
    ['path', { d: 'M20 12h2' }],
    ['path', { d: 'm6.34 17.66-1.41 1.41' }],
    ['path', { d: 'm19.07 4.93-1.41 1.41' }],
  ],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
  ],
  smartphone: [
    ['rect', { x: 6, y: 2, width: 12, height: 20, rx: 2.5 }],
    ['line', { x1: 10, y1: 18, x2: 14, y2: 18 }],
  ],
  info: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 16v-4' }],
    ['path', { d: 'M12 8h.01' }],
  ],
  warning: [
    ['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' }],
    ['path', { d: 'M12 9v4' }],
    ['path', { d: 'M12 17h.01' }],
  ],
  error: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'm15 9-6 6' }],
    ['path', { d: 'm9 9 6 6' }],
  ],
  pointer: [
    ['path', { d: 'M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z' }],
  ],
  video: [
    ['path', { d: 'm16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5' }],
    ['rect', { x: 2, y: 6, width: 14, height: 12, rx: 2 }],
  ],
  sound: [
    ['path', { d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }],
    ['path', { d: 'M16 9a5 5 0 0 1 0 6' }],
    ['path', { d: 'M19.364 18.364a9 9 0 0 0 0-12.728' }],
  ],
  mute: [
    ['path', { d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }],
    ['path', { d: 'm22 9-6 6' }],
    ['path', { d: 'm16 9 6 6' }],
  ],
  image: [
    ['rect', { width: 18, height: 18, x: 3, y: 3, rx: 2, ry: 2 }],
    ['circle', { cx: 9, cy: 9, r: 2 }],
    ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }],
  ],
  camera: [
    ['path', { d: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z' }],
    ['circle', { cx: 12, cy: 13, r: 3 }],
  ],
  record: [
    ['circle', { cx: 12, cy: 12, r: 7 }],
  ],
  stop: [
    ['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2, fill: 'currentColor', stroke: 'none' }],
  ],
  details: [
    ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
    ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
    ['path', { d: 'M10 9H8' }],
    ['path', { d: 'M16 13H8' }],
    ['path', { d: 'M16 17H8' }],
  ],
  keyboard: [
    ['rect', { x: 2, y: 5, width: 20, height: 14, rx: 2 }],
    ['path', { d: 'M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h12' }],
  ],
  type: [
    ['path', { d: 'M12 4v16' }],
    ['path', { d: 'M4 7V4h16v3' }],
    ['path', { d: 'M9 20h6' }],
  ],
  folder: [
    ['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
  ],
  clipboard: [
    ['rect', { width: 8, height: 4, x: 8, y: 2, rx: 1 }],
    ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }],
    ['path', { d: 'M9 12h6' }],
    ['path', { d: 'M9 16h6' }],
  ],
  more: [
    ['circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }],
  ],
  file: [
    ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
    ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
  ],
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['path', { d: 'm7 10 5 5 5-5' }],
    ['path', { d: 'M12 15V3' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['path', { d: 'm17 8-5-5-5 5' }],
    ['path', { d: 'M12 3v12' }],
  ],
  x: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
  minus: [['path', { d: 'M5 12h14' }]],
  plus: [
    ['path', { d: 'M5 12h14' }],
    ['path', { d: 'M12 5v14' }],
  ],
  'chevron-left': [
    ['path', { d: 'm15 18-6-6 6-6' }],
  ],
  'chevron-right': [
    ['path', { d: 'm9 18 6-6-6-6' }],
  ],
}

export function UiIcon(props) {
  const shapes = UI_ICON_SHAPES[props.name]
  if (shapes === undefined) return null
  const size = props.size ?? 14
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    style: {
      width: size,
      height: size,
      display: 'block',
      flex: '0 0 auto',
    },
    'aria-hidden': true,
  }
  return h('svg', common, shapes.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })))
}

/** Shared button primitive: default, `link`, `row` and `square` variants. */
export function Button(props) {
  const { active, disabled = false, variant = 'default', icon, label, children, className, style, ...rest } = props
  const classes = ['dsh-android-btn']
  if (variant !== 'default') classes.push(`is-${variant}`)
  if (active === true) classes.push('is-active')
  if (typeof className === 'string' && className !== '') classes.push(className)
  const content = children !== undefined
    ? (Array.isArray(children) ? children : [children])
    : [icon ?? null, label ?? null]
  return h('button', {
    type: 'button',
    disabled,
    'aria-pressed': active === undefined ? undefined : active === true,
    ...rest,
    className: classes.join(' '),
    style: { ...(style ?? {}) },
  }, ...content)
}

/** Title-bar icon button shared by the mirror, keyboard and details windows. */
export function IconButton(props) {
  const { name, size = 13, active, title, ariaLabel, style, disabled = false, className, buttonRef, ...rest } = props
  return h('button', {
    type: 'button',
    ref: buttonRef,
    title,
    'aria-label': ariaLabel ?? title,
    'aria-pressed': active === undefined ? undefined : active === true,
    disabled,
    ...rest,
    className: `dsh-android-iconbtn${active === true ? ' is-active' : ''}${typeof className === 'string' && className !== '' ? ` ${className}` : ''}`,
    style: { ...(style ?? {}) },
  }, h(UiIcon, { name, size }))
}

/** Floating window surface shared by the mirror, keyboard and details overlays. */
export function Card(props) {
  const { className, style, children, ...rest } = props
  const kids = Array.isArray(children) ? children : (children === undefined ? [] : [children])
  return h('div', {
    ...rest,
    className: `dsh-android-ui dsh-android-card${typeof className === 'string' && className !== '' ? ` ${className}` : ''}`,
    // Keep a tall window inside the usable viewport too: its top is held
    // below the Windows caption row, so its height cap must subtract that
    // inset from the bottom margin as well.
    style: { maxHeight: `calc(100vh - ${windowsCaptionInset() + 16}px)`, ...(style ?? {}) },
  }, ...kids)
}
