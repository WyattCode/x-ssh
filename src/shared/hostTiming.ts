// Per-host keepalive / connect-timeout overrides. Unset fields follow the
// global settings; a saved host may pin its own values (0 keepalive = off).

export interface HostTiming {
  keepaliveSec?: number
  connectTimeoutSec?: number
}

export const KEEPALIVE_MAX_SEC = 600
export const CONNECT_TIMEOUT_MAX_SEC = 300

/** Rounds and clamps a UI value; blank/invalid input means "follow global". */
export function clampHostTiming(value: unknown, min: number, max: number): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(n)) return undefined
  return Math.round(Math.min(max, Math.max(min, n)))
}

/** Keepalive interval in ms: host override when set, otherwise the global fallback. */
export function resolveKeepaliveMs(host: HostTiming | undefined, fallbackMs: number): number {
  if (host && host.keepaliveSec !== undefined) {
    const sec = clampHostTiming(host.keepaliveSec, 0, KEEPALIVE_MAX_SEC)
    if (sec !== undefined) return sec * 1000
  }
  return fallbackMs
}

/** Connect timeout in ms: host override when set, otherwise the global fallback. */
export function resolveConnectTimeoutMs(host: HostTiming | undefined, fallbackMs: number): number {
  if (host && host.connectTimeoutSec !== undefined) {
    const sec = clampHostTiming(host.connectTimeoutSec, 1, CONNECT_TIMEOUT_MAX_SEC)
    if (sec !== undefined) return sec * 1000
  }
  return fallbackMs
}
