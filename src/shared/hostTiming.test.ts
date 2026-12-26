import { describe, expect, it } from 'vitest'
import {
  clampHostTiming,
  resolveConnectTimeoutMs,
  resolveKeepaliveMs
} from './hostTiming'

describe('clampHostTiming', () => {
  it('parses numbers and numeric strings, rounding to whole seconds', () => {
    expect(clampHostTiming(15, 0, 600)).toBe(15)
    expect(clampHostTiming(' 42 ', 0, 600)).toBe(42)
    expect(clampHostTiming(1.6, 0, 600)).toBe(2)
  })

  it('returns undefined for blank/invalid values (follow global)', () => {
    expect(clampHostTiming('', 0, 600)).toBeUndefined()
    expect(clampHostTiming('  ', 0, 600)).toBeUndefined()
    expect(clampHostTiming('abc', 0, 600)).toBeUndefined()
    expect(clampHostTiming(Number.NaN, 0, 600)).toBeUndefined()
    expect(clampHostTiming(undefined, 0, 600)).toBeUndefined()
  })

  it('clamps to the allowed range', () => {
    expect(clampHostTiming(-5, 0, 600)).toBe(0)
    expect(clampHostTiming(9999, 0, 600)).toBe(600)
    expect(clampHostTiming(0, 1, 300)).toBe(1)
    expect(clampHostTiming(999, 1, 300)).toBe(300)
  })
})

describe('resolve host timing', () => {
  it('uses the global fallback when the host has no override', () => {
    expect(resolveKeepaliveMs(undefined, 20_000)).toBe(20_000)
    expect(resolveKeepaliveMs({}, 20_000)).toBe(20_000)
    expect(resolveConnectTimeoutMs({}, 15_000)).toBe(15_000)
  })

  it('honours host overrides, including keepalive 0 (off)', () => {
    expect(resolveKeepaliveMs({ keepaliveSec: 45 }, 20_000)).toBe(45_000)
    expect(resolveKeepaliveMs({ keepaliveSec: 0 }, 20_000)).toBe(0)
    expect(resolveConnectTimeoutMs({ connectTimeoutSec: 60 }, 20_000)).toBe(60_000)
  })

  it('clamps invalid stored overrides', () => {
    expect(resolveKeepaliveMs({ keepaliveSec: 9999 }, 20_000)).toBe(600_000)
    expect(resolveConnectTimeoutMs({ connectTimeoutSec: 0 }, 20_000)).toBe(1_000)
  })
})
