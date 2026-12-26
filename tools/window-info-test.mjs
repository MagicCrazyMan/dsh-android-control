import assert from 'node:assert/strict'
import { parseFocus, parseWindowInfo } from '../plugin/lib/device.js'

const secureDump = `  mCurrentFocus=Window{abc123 u0 com.bank/com.bank.MainActivity}
  mFocusedApp=ActivityRecord{111 u0 com.bank/.MainActivity t1}
  Window #0 Window{def456 u0 com.bank/com.bank.MainActivity}:
    mAttrs=WM.LayoutParams{(0,0)(1080x2400) type=1}
    fl=0x00000000
  Window #1 Window{abc123 u0 com.bank/com.bank.MainActivity}:
    mAttrs=WM.LayoutParams{(0,0)(1080x2400) type=1}
    fl=SECURE VISIBLE
`

const normalDump = `  mCurrentFocus=Window{aaa111 u0 com.example/com.example.MainActivity}
  Window #0 Window{aaa111 u0 com.example/com.example.MainActivity}:
    mAttrs=WM.LayoutParams{(0,0)(1080x2400) type=1}
    fl=VISIBLE
  Window #1 Window{bbb222 u0 com.other/com.other.Overlay}:
    mAttrs=WM.LayoutParams{(0,0)(1080x2400) type=1}
    fl=SECURE
`

assert.deepEqual(parseWindowInfo(secureDump), {
  foreground: 'com.bank/com.bank.MainActivity',
  secure: true,
  window: 'com.bank/com.bank.MainActivity',
})
assert.deepEqual(parseWindowInfo(normalDump), {
  foreground: 'com.example/com.example.MainActivity',
  secure: false,
  window: 'com.example/com.example.MainActivity',
})
assert.deepEqual(parseWindowInfo('  mCurrentFocus=Window{ccc333 u0 NotificationShade}\n'), {
  foreground: 'Window{ccc333 u0 NotificationShade}',
  secure: false,
  window: 'NotificationShade',
})
assert.equal(parseFocus('  mCurrentFocus=Window{aaa111 u0 com.example/com.example.MainActivity}\n'), 'com.example/com.example.MainActivity')

console.log('window info parser tests passed')
