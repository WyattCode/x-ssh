import { describe, expect, it } from 'vitest'
import { terminalBufferText, type BufferLineLike } from './terminalBuffer'

function buffer(rows: (string | { text: string; wrapped?: boolean })[]): {
  length: number
  getLine: (y: number) => BufferLineLike | undefined
} {
  const lines = rows.map((r) => (typeof r === 'string' ? { text: r, wrapped: false } : r))
  return {
    length: lines.length,
    getLine: (y) => {
      const l = lines[y]
      if (!l) return undefined
      return {
        isWrapped: l.wrapped,
        // Models xterm: trimRight drops NULL fill cells (\0), real spaces stay.
        translateToString: (trimRight = false) =>
          trimRight ? l.text.replace(/\0+$/, '') : l.text.replace(/\0/g, ' ')
      }
    }
  }
}

describe('terminalBufferText', () => {
  it('joins soft-wrapped continuation rows back into one logical line', () => {
    expect(
      terminalBufferText(
        buffer([
          'prompt$ echo hello',
          'hello',
          { text: ' a very long ', wrapped: true },
          { text: 'wrapped line', wrapped: true },
          'next'
        ])
      )
    ).toBe('prompt$ echo hello\nhello a very long wrapped line\nnext')
  })

  it('keeps spaces that fall right before a soft wrap', () => {
    expect(
      terminalBufferText(
        buffer([
          { text: 'hello   \0', wrapped: false },
          { text: 'world', wrapped: true }
        ])
      )
    ).toBe('hello   world')
  })

  it('does not turn a wide-char wrap filler cell into a space', () => {
    expect(
      terminalBufferText(
        buffer([
          { text: '中\0', wrapped: false },
          { text: '文', wrapped: true }
        ])
      )
    ).toBe('中文')
  })

  it('keeps interior blank rows and drops trailing blank rows', () => {
    expect(terminalBufferText(buffer(['first', '', 'second', '', '', '']))).toBe(
      'first\n\nsecond'
    )
  })

  it('returns empty text for an all-blank buffer', () => {
    expect(terminalBufferText(buffer(['', '', '']))).toBe('')
    expect(terminalBufferText(buffer([]))).toBe('')
  })

  it('skips missing lines without breaking wrapped continuations', () => {
    const b = {
      length: 3,
      getLine: (y: number) =>
        y === 0
          ? { isWrapped: false, translateToString: () => 'head' }
          : y === 1
            ? undefined
            : { isWrapped: true, translateToString: () => 'tail' }
    }
    expect(terminalBufferText(b)).toBe('headtail')
  })
})
