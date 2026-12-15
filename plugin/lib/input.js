/**
 * Stateful focused-field input sessions for the Web panel.
 *
 * The browser sends the complete desired field text plus a monotonically
 * increasing revision. The Host keeps the text it last applied to the phone,
 * rejects stale revisions, and computes the minimal edit from that baseline.
 * This removes the client's optimistic baseline and the interleaving of
 * concurrent `/android/text` requests.
 * @module dsh-android-control/input
 */

import { randomUUID } from 'node:crypto'

/**
 * Split a string into Unicode code points so a substitution never cuts a
 * surrogate pair in half.
 * @param {string} value
 * @returns {string[]}
 */
export function codePoints(value) {
  return Array.from(String(value ?? ''))
}

/**
 * Compute the minimal suffix replacement between two field contents.
 * The edit is always expressed as "delete N characters at the end, then insert
 * text", which matches KEYCODE_DEL + text injection at the end of the field.
 * @param {string} previous text currently applied to the phone
 * @param {string} next desired field text
 * @returns {{ backspaces: number, text: string }}
 */
export function computeTextDelta(previous, next) {
  const before = codePoints(previous)
  const after = codePoints(next)
  const limit = Math.min(before.length, after.length)
  let common = 0
  while (common < limit && before[common] === after[common]) common += 1
  return {
    backspaces: before.length - common,
    text: after.slice(common).join(''),
  }
}

/**
 * One prepared focused-field session.
 *
 * `text` is the last content known to be in the phone field (either read from
 * the UI dump when prepared, or written successfully by a sync request).
 * `known` becomes false when the phone field may have changed behind our back
 * (external tool calls, taps, a submit that may clear the field).
 */
export class InputSessionStore {
  constructor() {
    /** @type {Map<string, { id: string, serial: string, fieldKey: string, text: string, revision: number, known: boolean, updatedAt: number }>} */
    this.sessions = new Map()
    /** @type {Map<string, Promise<unknown>>} */
    this.queues = new Map()
  }

  /**
   * Serialize field preparation and sync operations per device.
   * @template T
   * @param {string} serial
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  run(serial, task) {
    const previous = this.queues.get(serial) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    this.queues.set(serial, tail)
    void tail.finally(() => {
      if (this.queues.get(serial) === tail) this.queues.delete(serial)
    })
    return run
  }

  /**
   * Replace the session for a device with a fresh baseline read from the phone.
   * @param {string} serial
   * @param {{ text: string, fieldKey?: string }} field
   */
  prepare(serial, field) {
    const session = {
      id: randomUUID(),
      serial,
      fieldKey: field.fieldKey ?? '',
      text: String(field.text ?? ''),
      revision: 0,
      known: true,
      updatedAt: Date.now(),
    }
    this.sessions.set(serial, session)
    return session
  }

  /** @param {string} serial */
  get(serial) {
    return this.sessions.get(serial) ?? null
  }

  /**
   * Drop a session (or every session when serial is omitted). Pending queued
   * requests re-check the session id and will ask the client to resync.
   * @param {string} [serial]
   */
  invalidate(serial) {
    if (serial === undefined) this.sessions.clear()
    else this.sessions.delete(serial)
  }
}
