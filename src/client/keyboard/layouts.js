/** Keyboard layouts, keycap definitions and capture-key mappings. */

/** Unicode code points, so a diff never splits a surrogate pair. */
export function codePoints(value) {
  return Array.from(String(value ?? ''))
}

/**
 * Minimal suffix edit for the compatibility path (when the phone field
 * cannot be read and the Host has no baseline). The normal path lets the
 * Host compute this from its last applied text.
 */
export function computeTextDelta(previous, next) {
  const before = codePoints(previous)
  const after = codePoints(next)
  const limit = Math.min(before.length, after.length)
  let common = 0
  while (common < limit && before[common] === after[common]) common += 1
  return { backspaces: before.length - common, text: after.slice(common).join('') }
}

export const KEYBOARD_POS_KEY = 'dsh-android-control-keyboard-pos'

export const KEYBOARD_LAYOUT_KEY = 'dsh-android-control-keyboard-layout'

export function readStoredKeyboardLayout() {
  try {
    return window.localStorage.getItem(KEYBOARD_LAYOUT_KEY) === '84' ? '84' : '104'
  } catch {
    return '104'
  }
}

export function storeKeyboardLayout(value) {
  try {
    window.localStorage.setItem(KEYBOARD_LAYOUT_KEY, value)
  } catch {
    // Private mode: keep the in-memory choice only.
  }
}

export const LETTER_KEYCODES = {
  a: 29, b: 30, c: 31, d: 32, e: 33, f: 34, g: 35, h: 36, i: 37, j: 38,
  k: 39, l: 40, m: 41, n: 42, o: 43, p: 44, q: 45, r: 46, s: 47, t: 48,
  u: 49, v: 50, w: 51, x: 52, y: 53, z: 54,
}

export const DIGIT_KEYCODES = { 0: 7, 1: 8, 2: 9, 3: 10, 4: 11, 5: 12, 6: 13, 7: 14, 8: 15, 9: 16 }

export function kbGap(width) {
  return { kind: 'gap', width }
}

export function kbKey(label, code, options = {}) {
  return { kind: 'key', type: 'key', label, code, width: options.width ?? 1, ...options }
}

export function kbChar(normal, shift, code, options = {}) {
  return {
    kind: 'key',
    type: 'char',
    normal,
    shift: shift ?? normal,
    label: options.label ?? normal,
    code,
    width: options.width ?? 1,
    ...options,
  }
}

export function kbLetter(lower) {
  return kbChar(lower, lower.toUpperCase(), LETTER_KEYCODES[lower], { label: lower.toUpperCase() })
}

export function kbDigit(digit, shift, options = {}) {
  return kbChar(String(digit), shift, DIGIT_KEYCODES[digit], options)
}

export function kbBackspace(options = {}) {
  return { kind: 'key', type: 'backspace', label: options.label ?? '⌫', code: 67, width: options.width ?? 1, ...options }
}

export function kbEnter(options = {}) {
  return { kind: 'key', type: 'enter', label: options.label ?? 'Enter', code: 66, width: options.width ?? 1, ...options }
}

export function kbCaps() {
  return { kind: 'key', type: 'capslock', label: 'Caps', code: 115, width: 1.75 }
}

export function kbModifier(modifier, label, width) {
  return { kind: 'key', type: 'modifier', modifier, label, width }
}

export function kbF(number) {
  return kbKey(`F${number}`, 130 + number)
}

export function kbNumpad(digit, width = 1, label = String(digit)) {
  return kbChar(String(digit), String(digit), 144 + digit, { width, label })
}

export function buildKeyboardLayouts() {
  const letters101 = ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'].map(kbLetter)
  const letters84 = ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'].map(kbLetter)
  const lettersZ = ['z', 'x', 'c', 'v', 'b', 'n', 'm'].map(kbLetter)
  const numberKeys = [
    kbChar('`', '~', 68),
    kbDigit(1, '!'), kbDigit(2, '@'), kbDigit(3, '#'), kbDigit(4, '$'), kbDigit(5, '%'),
    kbDigit(6, '^'), kbDigit(7, '&'), kbDigit(8, '*'), kbDigit(9, '('), kbDigit(0, ')'),
    kbChar('-', '_', 69),
    kbChar('=', '+', 70),
  ]
  const functionKeys = Array.from({ length: 12 }, (_, index) => kbF(index + 1))
  const mainBottom104 = [
    kbModifier('ctrl', 'Ctrl', 1.25), kbModifier('meta', 'Win', 1.25), kbModifier('alt', 'Alt', 1.25),
    kbChar(' ', ' ', 62, { width: 6.25, label: '空格' }),
    kbModifier('alt', 'Alt', 1.25), kbModifier('meta', 'Win', 1.25), kbKey('Menu', 82, { width: 1.25 }), kbModifier('ctrl', 'Ctrl', 1.25),
  ]
  const mainBottom84 = [
    kbModifier('ctrl', 'Ctrl', 1.25), kbModifier('meta', 'Win', 1.25), kbModifier('alt', 'Alt', 1.25),
    kbChar(' ', ' ', 62, { width: 6.5, label: '空格' }),
    kbModifier('alt', 'Alt', 1.25), kbModifier('meta', 'Win', 1.25), kbModifier('ctrl', 'Ctrl', 1.25),
  ]
  const numpadRow1 = [
    kbKey('Num', 143), kbChar('/', '/', 154), kbChar('*', '*', 155), kbChar('-', '-', 156),
  ]
  const numpadRow2 = [kbNumpad(7), kbNumpad(8), kbNumpad(9), kbChar('+', '+', 157)]
  const numpadRow3 = [kbNumpad(4), kbNumpad(5), kbNumpad(6), kbGap(1)]
  const numpadRow4 = [kbNumpad(1), kbNumpad(2), kbNumpad(3), kbEnter({ label: '↵', width: 1 })]
  const numpadRow5 = [kbNumpad(0, 2), kbChar('.', '.', 158), kbGap(1)]

  const rows104 = [
    [
      kbKey('Esc', 111), kbGap(1), ...functionKeys.slice(0, 4), kbGap(0.5),
      ...functionKeys.slice(4, 8), kbGap(0.5), ...functionKeys.slice(8, 12), kbGap(0.25),
      kbKey('PrtSc', 120), kbKey('ScrLk', 116), kbKey('Pause', 121), kbGap(0.25), kbGap(4),
    ],
    [
      ...numberKeys, kbBackspace({ width: 2 }), kbGap(0.25),
      kbKey('Ins', 124), kbKey('Home', 122), kbKey('PgUp', 92), kbGap(0.25), ...numpadRow1,
    ],
    [
      kbKey('Tab', 61, { width: 1.5 }), ...letters101,
      kbChar('[', '{', 71), kbChar(']', '}', 72), kbChar('\\', '|', 73, { width: 1.5 }),
      kbGap(0.25), kbKey('Del', 112), kbKey('End', 123), kbKey('PgDn', 93), kbGap(0.25), ...numpadRow2,
    ],
    [
      kbCaps(), ...letters84, kbChar(';', ':', 74), kbChar("'", '"', 75), kbEnter({ width: 2.25 }),
      kbGap(0.25), kbGap(3), kbGap(0.25), ...numpadRow3,
    ],
    [
      kbModifier('shift', 'Shift', 2.25), ...lettersZ,
      kbChar(',', '<', 55), kbChar('.', '>', 56), kbChar('/', '?', 76),
      kbModifier('shift', 'Shift', 2.75), kbGap(0.25), kbGap(1), kbKey('↑', 19), kbGap(1),
      kbGap(0.25), ...numpadRow4,
    ],
    [
      ...mainBottom104, kbGap(0.25),
      kbKey('←', 21), kbKey('↓', 20), kbKey('→', 22), kbGap(0.25), ...numpadRow5,
    ],
  ]

  const rows84 = [
    [
      kbKey('Esc', 111), kbGap(0.5), ...functionKeys.slice(0, 4), kbGap(0.25),
      ...functionKeys.slice(4, 8), kbGap(0.25), ...functionKeys.slice(8, 12),
      kbGap(0.25), kbKey('PrtSc', 120), kbKey('Pause', 121), kbKey('Del', 112),
    ],
    [
      ...numberKeys, kbBackspace({ width: 2 }), kbGap(0.25),
      kbKey('Home', 122), kbKey('PgUp', 92),
    ],
    [
      kbKey('Tab', 61, { width: 1.5 }), ...letters101,
      kbChar('[', '{', 71), kbChar(']', '}', 72), kbChar('\\', '|', 73, { width: 1.5 }),
      kbGap(0.25), kbKey('End', 123), kbKey('PgDn', 93),
    ],
    [
      kbCaps(), ...letters84, kbChar(';', ':', 74), kbChar("'", '"', 75), kbEnter({ width: 2.25 }),
      kbGap(0.25), kbGap(2),
    ],
    [
      kbModifier('shift', 'Shift', 2.25), ...lettersZ,
      kbChar(',', '<', 55), kbChar('.', '>', 56), kbChar('/', '?', 76),
      kbModifier('shift', 'Shift', 2.75), kbGap(0.25), kbKey('↑', 19), kbGap(1),
    ],
    [
      ...mainBottom84, kbGap(0.25), kbKey('←', 21), kbKey('↓', 20), kbKey('→', 22),
    ],
  ]

  return {
    '104': {
      id: '104',
      label: '104键',
      units: 22.5,
      columns: 90,
      windowWidth: 760,
      rows: rows104,
    },
    '84': {
      id: '84',
      label: '84键',
      units: 17.25,
      columns: 69,
      windowWidth: 560,
      rows: rows84,
    },
  }
}

export const KEYBOARD_LAYOUTS = buildKeyboardLayouts()
