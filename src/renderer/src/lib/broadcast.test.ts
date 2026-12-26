import { describe, expect, it } from 'vitest'
import {
  broadcastInputTargets,
  connectedSessionIds,
  isBroadcastInputEvent
} from './broadcast'

describe('isBroadcastInputEvent', () => {
  it('accepts real keyboard, paste and IME input', () => {
    for (const type of ['keydown', 'keypress', 'paste', 'drop', 'input', 'ime', 'compositionend']) {
      expect(isBroadcastInputEvent(type), type).toBe(true)
    }
  })

  it('rejects terminal-generated reports and pointer/focus events', () => {
    for (const type of [undefined, 'mousedown', 'mouseup', 'focus', 'blur', 'click']) {
      expect(isBroadcastInputEvent(type), String(type)).toBe(false)
    }
  })
})

describe('connectedSessionIds', () => {
  it('keeps only connected panes with a live session, in order', () => {
    expect(
      connectedSessionIds([
        { status: 'connected', sshSessionId: 's1' },
        { status: 'connecting', sshSessionId: 's2' },
        { status: 'connected' },
        { status: 'connected', sshSessionId: 's3' },
        { status: 'closed', sshSessionId: 's4' }
      ])
    ).toEqual(['s1', 's3'])
  })
})

describe('broadcastInputTargets', () => {
  const panes = [
    { status: 'connected', sshSessionId: 's1' },
    { status: 'connected', sshSessionId: 's2' },
    { status: 'connecting', sshSessionId: 's3' },
    { status: 'connected', sshSessionId: 's4' }
  ]

  it('sends only to the origin when broadcast is off', () => {
    expect(broadcastInputTargets(panes, 's1', false, true)).toEqual(['s1'])
  })

  it('keeps terminal-generated replies on the origin even when broadcast is on', () => {
    expect(broadcastInputTargets(panes, 's1', true, false)).toEqual(['s1'])
  })

  it('sends user input to every connected pane of the tab', () => {
    expect(broadcastInputTargets(panes, 's2', true, true)).toEqual(['s1', 's2', 's4'])
  })

  it('falls back to the origin when fewer than two panes are connected', () => {
    expect(
      broadcastInputTargets(
        [
          { status: 'connected', sshSessionId: 's1' },
          { status: 'error', sshSessionId: 's2' }
        ],
        's1',
        true,
        true
      )
    ).toEqual(['s1'])
  })

  it('never sends to other panes when the origin is not a live target', () => {
    expect(broadcastInputTargets(panes, 's3', true, true)).toEqual(['s3'])
    expect(broadcastInputTargets([], 's1', true, true)).toEqual(['s1'])
  })
})
