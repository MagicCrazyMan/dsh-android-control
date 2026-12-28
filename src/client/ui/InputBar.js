/** Shared text input strip used both over the mirror and above the virtual keyboard. */

import { Button, UiIcon } from './primitives.js'
import { React, h } from './runtime.js'
import { Gated, useCapabilities } from './Capability.js'

export function InputBarView(props) {
  const capabilities = useCapabilities()
  const readGate = capabilities.gate('ui.field')
  const writeGate = capabilities.gate(['ui.field.setText', 'input.text'])
  const inputGate = !readGate.available ? readGate : writeGate
  const submitGate = capabilities.gate(['ui.field.imeAction', 'input.key'])
  const inputRef = React.useRef(null)
  const composingRef = React.useRef(false)
  React.useEffect(() => {
    const input = inputRef.current
    if (input === null || composingRef.current) return
    if (input.value !== props.value) input.value = props.value
  }, [props.value])
  return h('div', { style: { display: 'flex', gap: 6, marginTop: props.overlay === true ? 0 : 8, alignItems: 'center' } },
    h(Gated, {
      gate: inputGate,
      style: { flex: 1, display: 'inline-flex', minWidth: 0 },
    }, h('input', {
      type: 'text',
      ref: inputRef,
      defaultValue: props.value,
      autoFocus: props.autoFocus === true,
      spellCheck: false,
      disabled: props.loading || !props.ready || !inputGate.available,
      placeholder: !inputGate.available
        ? inputGate.text
        : props.loading
        ? '正在读取手机输入框…'
        : props.error
          ? props.error
          : !props.ready
            ? '未检测到可编辑输入框'
            : props.imeState !== null && props.imeState.editable === true
              ? '输入框已就绪，键入即同步…'
              : '输入框已同步，键入即更新手机…',
      onChange: (event) => {
        // Let the browser own the IME composition text until it commits;
        // overwriting a controlled value mid-composition can commit the
        // pinyin letters as literal text ("nihao你好").
        if (composingRef.current) return
        props.onChange(event.target.value)
      },
      onCompositionStart: (event) => {
        composingRef.current = true
        if (typeof props.onCompositionStart === 'function') props.onCompositionStart(event)
      },
      onCompositionEnd: (event) => {
        composingRef.current = false
        const next = event.currentTarget.value
        if (typeof props.onCompositionEnd === 'function') props.onCompositionEnd(next)
        else props.onChange(next)
      },
      onKeyDown: props.onKeyDown,
      className: 'dsh-android-input',
      style: { flex: 1, minWidth: 0 },
    })),
    h(Gated, { gate: submitGate }, h(Button, {
      label: '确认',
      title: '发送到手机并回车',
      disabled: !submitGate.available,
      onClick: props.onSubmit,
    })),
    h(Button, {
      icon: h(UiIcon, { name: 'x', size: 12 }),
      title: '关闭输入',
      'aria-label': '关闭输入',
      onClick: props.onClose,
    }),
  )
}
