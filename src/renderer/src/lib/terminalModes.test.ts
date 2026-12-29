import { describe, expect, it } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { saveTerminalModes, takeTerminalModes, terminalModePreamble } from './terminalModes'

function fakeTerminal(modes: Record<string, unknown> = {}, alternate = false): Terminal {
  return {
    buffer: { active: { type: alternate ? 'alternate' : 'normal' } },
    modes: {
      applicationCursorKeysMode: false,
      applicationKeypadMode: false,
      bracketedPasteMode: false,
      insertMode: false,
      mouseTrackingMode: 'none',
      originMode: false,
      reverseWraparoundMode: false,
      sendFocusMode: false,
      wraparoundMode: true,
      ...modes
    }
  } as unknown as Terminal
}

describe('terminalModePreamble', () => {
  it('is empty for a plain shell terminal', () => {
    expect(terminalModePreamble(fakeTerminal())).toBe('')
  })

  it('re-asserts alt screen, cursor keys, bracketed paste and focus reporting', () => {
    const t = fakeTerminal(
      {
        applicationCursorKeysMode: true,
        bracketedPasteMode: true,
        sendFocusMode: true
      },
      true
    )
    expect(terminalModePreamble(t)).toBe('\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?1004h')
  })

  it('round-trips through save / take and consumes the saved preamble', () => {
    saveTerminalModes('s1', fakeTerminal({ bracketedPasteMode: true }))
    expect(takeTerminalModes('s1')).toBe('\x1b[?2004h')
    expect(takeTerminalModes('s1')).toBeUndefined()
  })

  it('drops a saved preamble when the terminal has no special modes any more', () => {
    saveTerminalModes('s2', fakeTerminal({ bracketedPasteMode: true }))
    saveTerminalModes('s2', fakeTerminal())
    expect(takeTerminalModes('s2')).toBeUndefined()
  })
})
