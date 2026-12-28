/** React binding and accessible hover wrapper for capability-gated controls. */

import { React, h } from './runtime.js'
import {
  capabilityGate,
  capabilityGateAll,
  capabilityMode,
  fileRootGate,
  subscribeCapabilities,
} from '../platform/capabilities.js'

export function useCapabilities() {
  const [, forceRender] = React.useState(0)
  React.useEffect(() => subscribeCapabilities(() => forceRender(value => value + 1)), [])
  return {
    mode: capabilityMode(),
    gate: capabilityGate,
    gateAll: capabilityGateAll,
    fileRootGate,
  }
}

/**
 * Wrap a disabled control with a hoverable title. Native disabled form
 * controls do not receive pointer events consistently across browsers, so
 * the title lives on this wrapper while the child is actually disabled.
 */
export function Gated(props) {
  const { gate, children, className = '', style } = props
  if (gate === null || gate === undefined || gate.available === true) return children
  let child = children
  if (React.isValidElement(child)) {
    child = React.cloneElement(child, {
      disabled: true,
      title: undefined,
      'aria-disabled': true,
    })
  }
  return h('span', {
    className: `dsh-ac-gate-wrap${typeof className === 'string' && className !== '' ? ` ${className}` : ''}`,
    title: gate.text,
    'data-capability-disabled': 'true',
    style,
  }, child)
}
