// Port-forward rule normalization shared by the host editor and the connect
// path. The editor persists what the user typed; the connect path must never
// pass a rule `net.Server.listen` would reject synchronously (a RangeError
// there escapes as an unhandled rejection and the forward silently vanishes).

import type { ForwardMode, HostForward } from './types'

const FORWARD_MODES: readonly ForwardMode[] = ['local', 'remote', 'dynamic']

export const FORWARD_PORT_MAX = 65535

export interface ForwardNormalizeResult {
  rules: HostForward[]
  /** Count of rules dropped as invalid (bad mode / non-integer / out of range). */
  invalid: number
  /** Count of rules dropped as duplicates of an earlier `mode:localPort`. */
  duplicate: number
}

/** True when `n` is an integer in the 1–65535 port range. */
export function isValidForwardPort(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= FORWARD_PORT_MAX
}

/** True when the rule has a usable mode and all ports it needs. */
export function isValidForwardRule(rule: HostForward): boolean {
  if (!FORWARD_MODES.includes(rule.mode ?? 'local')) return false
  if (!isValidForwardPort(rule.localPort)) return false
  if ((rule.mode ?? 'local') !== 'dynamic' && !isValidForwardPort(rule.remotePort)) return false
  return true
}

/** Dedupe key: a listen port can only be bound once per mode. */
export function forwardKey(rule: HostForward): string {
  return `${rule.mode ?? 'local'}:${rule.localPort}`
}

/**
 * Keeps only valid rules, first occurrence of each `mode:localPort` wins.
 * Invalid and duplicate counts are separate so the UI can say what happened.
 */
export function normalizeForwards(rules: readonly HostForward[]): ForwardNormalizeResult {
  const out: HostForward[] = []
  const seen = new Set<string>()
  let invalid = 0
  let duplicate = 0
  for (const rule of rules) {
    if (!isValidForwardRule(rule)) {
      invalid++
      continue
    }
    const key = forwardKey(rule)
    if (seen.has(key)) {
      duplicate++
      continue
    }
    seen.add(key)
    out.push(rule)
  }
  return { rules: out, invalid, duplicate }
}
