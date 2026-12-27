import { describe, expect, it } from 'vitest'
import { forwardKey, isValidForwardPort, normalizeForwards } from './forwards'
import type { HostForward } from './types'

const fw = (p: Partial<HostForward>): HostForward => ({
  localPort: p.localPort ?? 8080,
  remoteHost: p.remoteHost ?? '127.0.0.1',
  remotePort: p.remotePort ?? 80,
  mode: p.mode ?? 'local'
})

describe('isValidForwardPort', () => {
  it('accepts integers in 1-65535 and rejects the rest', () => {
    expect(isValidForwardPort(1)).toBe(true)
    expect(isValidForwardPort(65535)).toBe(true)
    expect(isValidForwardPort(0)).toBe(false)
    expect(isValidForwardPort(65536)).toBe(false)
    expect(isValidForwardPort(-5)).toBe(false)
    expect(isValidForwardPort(8080.5)).toBe(false)
    expect(isValidForwardPort(Number.NaN)).toBe(false)
    expect(isValidForwardPort('8080')).toBe(false)
  })
})

describe('normalizeForwards', () => {
  it('drops out-of-range and fractional ports an older version could persist', () => {
    const r = normalizeForwards([
      fw({ localPort: 99999 }),
      fw({ localPort: -5 }),
      fw({ localPort: 8080.5 }),
      fw({ localPort: 8080, remotePort: 0 }),
      fw({ localPort: 2222, mode: 'dynamic' })
    ])
    expect(r.rules).toEqual([fw({ localPort: 2222, mode: 'dynamic' })])
    expect(r.invalid).toBe(4)
    expect(r.duplicate).toBe(0)
  })

  it('keeps the first rule per mode:localPort and counts later duplicates', () => {
    const first = fw({ localPort: 8080, remoteHost: 'a', remotePort: 80 })
    const second = fw({ localPort: 8080, remoteHost: 'b', remotePort: 81 })
    const remoteSamePort = fw({ localPort: 8080, mode: 'remote', remotePort: 90 })
    const r = normalizeForwards([first, second, remoteSamePort])
    // Same port in a different mode is a separate listen (local bind vs
    // server-side forwardIn), so it is not a duplicate.
    expect(r.rules).toEqual([first, remoteSamePort])
    expect(r.duplicate).toBe(1)
    expect(r.invalid).toBe(0)
  })

  it('treats a missing mode as local', () => {
    const r = normalizeForwards([{ localPort: 80, remoteHost: 'h', remotePort: 8080 }])
    expect(r.rules).toEqual([{ localPort: 80, remoteHost: 'h', remotePort: 8080 }])
    expect(forwardKey(r.rules[0]!)).toBe('local:80')
  })

  it('rejects an unknown mode and a dynamic rule without localPort', () => {
    const r = normalizeForwards([
      fw({ mode: 'socks' as never }),
      fw({ mode: 'dynamic', localPort: 0 }),
      fw({ localPort: 1, remotePort: 2 })
    ])
    expect(r.rules).toHaveLength(1)
    expect(r.invalid).toBe(2)
  })
})
