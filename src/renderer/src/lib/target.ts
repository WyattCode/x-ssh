export interface ParsedTarget {
  username?: string
  host: string
  port: number
}

function parsePort(value: string): number | null {
  // Ports are decimal in SSH targets; Number() would also accept 1e2, 0x16
  // and trailing dots, which hasExplicitPort does not recognise as a port.
  if (!/^\d+$/.test(value)) return null
  const p = Number(value)
  return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null
}

/** Real IPv6 syntax check (URL validates the literal, including IPv4 tails);
 *  a `%zone` suffix is allowed for link-local addresses. */
function isIpv6(host: string): boolean {
  const percent = host.indexOf('%')
  const addr = percent >= 0 ? host.slice(0, percent) : host
  const zone = percent >= 0 ? host.slice(percent + 1) : ''
  if (percent >= 0 && !/^[A-Za-z0-9_.-]+$/.test(zone)) return false
  if (!addr.includes(':') || !/^[0-9a-fA-F:.]+$/.test(addr)) return false
  try {
    new URL(`http://[${addr}]`)
    return true
  } catch {
    return false
  }
}

/** True when the typed target spelled a port explicitly. A bare IPv6 literal
 *  ends in `:digits` too, but those colons belong to the address. */
export function hasExplicitPort(input: string): boolean {
  const rest = input.includes('@') ? input.slice(input.lastIndexOf('@') + 1) : input
  if (rest.startsWith('[')) return /^\[[^\]]+\]:\d+$/.test(rest)
  return /^[^:]+:\d+$/.test(rest)
}

/** Formats a parsed target (or a Host's address fields) for quick connect;
 *  IPv6 hosts are bracketed so their colons cannot be read as a port. */
export function formatTarget(target: ParsedTarget): string {
  const host =
    target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host
  const user = target.username ? `${target.username}@` : ''
  return `${user}${host}${target.port !== 22 ? `:${target.port}` : ''}`
}

/**
 * Parses quick-connect strings like `user@host`, `host:2222`, `user@host:22`,
 * and bracketed IPv6 `user@[2001:db8::1]:22`.
 * Returns null when there is no plausible hostname yet.
 */
export function parseTarget(input: string): ParsedTarget | null {
  const raw = input.trim()
  if (!raw || /\s/.test(raw)) return null

  let rest = raw
  let username: string | undefined
  const at = rest.lastIndexOf('@')
  if (at >= 0) {
    username = rest.slice(0, at) || undefined
    rest = rest.slice(at + 1)
  }

  // Bracketed IPv6: [addr] or [addr]:port. The brackets keep the address's
  // own colons from being mistaken for the port separator.
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']')
    if (end < 0) return null
    const host = rest.slice(1, end)
    if (!isIpv6(host)) return null
    const tail = rest.slice(end + 1)
    let port = 22
    if (tail) {
      if (!tail.startsWith(':')) return null
      const p = parsePort(tail.slice(1))
      if (p === null) return null
      port = p
    }
    return { username, host, port }
  }

  // Bare IPv6 (no brackets, no port): more than one colon cannot be host:port.
  if ((rest.match(/:/g) ?? []).length >= 2) {
    if (!isIpv6(rest)) return null
    return { username, host: rest, port: 22 }
  }

  let port = 22
  const colon = rest.lastIndexOf(':')
  if (colon >= 0) {
    const p = parsePort(rest.slice(colon + 1))
    if (p === null) return null
    port = p
    rest = rest.slice(0, colon)
  }

  // Require a host that looks like a hostname or IP.
  if (!rest || !/^[a-zA-Z0-9._-]+$/.test(rest)) return null
  if (!rest.includes('.') && !username && port === 22) {
    // Bare single word with no dot/user/port is more likely a search term.
    return null
  }
  return { username, host: rest, port }
}
