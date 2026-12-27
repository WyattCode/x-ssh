import { describe, it, expect } from 'vitest'
import { formatTarget, hasExplicitPort, parseTarget } from './target'

describe('parseTarget', () => {
  it('parses user@host', () => {
    expect(parseTarget('alice@example.com')).toEqual({ username: 'alice', host: 'example.com', port: 22 })
  })

  it('parses host with port', () => {
    expect(parseTarget('example.com:2222')).toEqual({ host: 'example.com', port: 2222 })
  })

  it('parses user@host:port', () => {
    expect(parseTarget('alice@example.com:2200')).toEqual({
      username: 'alice',
      host: 'example.com',
      port: 2200
    })
  })

  it('parses bare hostnames and IPs', () => {
    expect(parseTarget('192.168.1.10')).toEqual({ host: '192.168.1.10', port: 22 })
    expect(parseTarget('example.com')).toEqual({ host: 'example.com', port: 22 })
  })

  it('rejects a bare single word with no user/port (likely a search term)', () => {
    expect(parseTarget('dev-host')).toBeNull()
    expect(parseTarget('mydb')).toBeNull()
  })

  it('allows a bare word when a username or port is present', () => {
    expect(parseTarget('root@server')).toEqual({ username: 'root', host: 'server', port: 22 })
    expect(parseTarget('server:2200')).toEqual({ host: 'server', port: 2200 })
  })

  it('rejects whitespace and empty input', () => {
    expect(parseTarget('')).toBeNull()
    expect(parseTarget('   ')).toBeNull()
    expect(parseTarget('alice@example.com bad')).toBeNull()
  })

  it('rejects out-of-range or non-integer ports', () => {
    expect(parseTarget('h:0')).toBeNull()
    expect(parseTarget('h:70000')).toBeNull()
    expect(parseTarget('h:abc')).toBeNull()
    expect(parseTarget('h:-1')).toBeNull()
  })

  it('accepts only decimal port spellings', () => {
    expect(parseTarget('h:1e2')).toBeNull()
    expect(parseTarget('h:0x16')).toBeNull()
    expect(parseTarget('h:22.')).toBeNull()
    expect(parseTarget('h:0222')).toEqual({ host: 'h', port: 222 })
  })

  it('rejects hosts containing illegal characters', () => {
    expect(parseTarget('exa mple.com')).toBeNull()
    expect(parseTarget('exa$mple.com')).toBeNull()
  })

  it('parses bracketed IPv6 addresses with an optional port', () => {
    expect(parseTarget('[::1]')).toEqual({ host: '::1', port: 22 })
    expect(parseTarget('[2001:db8::1]:2222')).toEqual({ host: '2001:db8::1', port: 2222 })
    expect(parseTarget('alice@[2001:db8::1]:2200')).toEqual({
      username: 'alice',
      host: '2001:db8::1',
      port: 2200
    })
  })

  it('parses bare IPv6 addresses (no port separator)', () => {
    expect(parseTarget('2001:db8::1')).toEqual({ host: '2001:db8::1', port: 22 })
    expect(parseTarget('root@::1')).toEqual({ username: 'root', host: '::1', port: 22 })
  })

  it('rejects malformed bracketed IPv6 addresses', () => {
    expect(parseTarget('[::1')).toBeNull()
    expect(parseTarget('[::1]x')).toBeNull()
    expect(parseTarget('[example.com]')).toBeNull()
    expect(parseTarget('[::1]:0')).toBeNull()
  })

  it('validates real IPv6 syntax, including IPv4 tails and zone ids', () => {
    expect(parseTarget('[::ffff:192.0.2.1]')).toEqual({ host: '::ffff:192.0.2.1', port: 22 })
    expect(parseTarget('[fe80::1%eth0]:2222')).toEqual({ host: 'fe80::1%eth0', port: 2222 })
    expect(parseTarget('[1:2:3]')).toBeNull()
    expect(parseTarget('[::::]')).toBeNull()
    expect(parseTarget('12:30:45')).toBeNull()
  })

  it('formats IPv6 targets with brackets so quick connect can parse them back', () => {
    const target = { username: 'alice', host: '2001:db8::1', port: 2222 }
    expect(formatTarget(target)).toBe('alice@[2001:db8::1]:2222')
    expect(parseTarget(formatTarget(target))).toEqual(target)
    expect(formatTarget({ host: '::1', port: 22 })).toBe('[::1]')
  })

  it('distinguishes an explicit port from an IPv6 literal tail', () => {
    expect(hasExplicitPort('host:2222')).toBe(true)
    expect(hasExplicitPort('alice@host:2222')).toBe(true)
    expect(hasExplicitPort('[2001:db8::1]:2222')).toBe(true)
    expect(hasExplicitPort('alice@[2001:db8::1]:2222')).toBe(true)
    expect(hasExplicitPort('2001:db8::1')).toBe(false)
    expect(hasExplicitPort('alice@::1')).toBe(false)
    expect(hasExplicitPort('[2001:db8::1]')).toBe(false)
    expect(hasExplicitPort('example.com')).toBe(false)
  })
})
