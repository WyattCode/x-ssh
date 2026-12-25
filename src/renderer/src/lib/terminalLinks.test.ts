import { describe, expect, it } from 'vitest'
import { TERMINAL_URL_REGEX } from './terminalLinks'

describe('terminal URL link regex', () => {
  it('leaves the global flag to the addon (a pre-set g breaks its RegExp)', () => {
    // addon-web-links 0.11 does `new RegExp(regex.source, (regex.flags || '') + 'g')`.
    // A `g` in our flags made that `gig` and threw on every link scan.
    expect(TERMINAL_URL_REGEX.flags).not.toContain('g')
    expect(() => new RegExp(TERMINAL_URL_REGEX.source, TERMINAL_URL_REGEX.flags + 'g')).not.toThrow()
  })

  it('matches ASCII URLs and stops at full-width punctuation or CJK', () => {
    const re = new RegExp(TERMINAL_URL_REGEX.source, TERMINAL_URL_REGEX.flags + 'g')
    expect('open https://example.com/a?b=1#c now'.match(re)).toEqual(['https://example.com/a?b=1#c'])
    expect('http://host/v1。使用说明'.match(re)).toEqual(['http://host/v1'])
    expect('https://example.com/path）'.match(re)).toEqual(['https://example.com/path'])
    expect('not-a-url'.match(re)).toBeNull()
  })

  it('does not swallow trailing sentence punctuation', () => {
    const re = new RegExp(TERMINAL_URL_REGEX.source, TERMINAL_URL_REGEX.flags + 'g')
    expect('see https://example.com/foo.'.match(re)).toEqual(['https://example.com/foo'])
    expect('(https://example.com/bar)'.match(re)).toEqual(['https://example.com/bar'])
  })
})
