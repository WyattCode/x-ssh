import type { HostForward } from '../shared/types'

/**
 * A single-pass parser for the OpenSSH `~/.ssh/config` blocks people actually
 * write. Kept out of index.ts so the edge cases can be tested: the previous
 * inline version took only the first name of `Host a b c`, attached `Match`
 * directives to the previous block, dropped everything under `Host *` and
 * ignored the `Key=value` spelling OpenSSH also accepts.
 *
 * Semantics that matter:
 * - Within a block the FIRST value wins (`User root` then `User bob` → root).
 * - `Host *` supplies defaults for every block; a block's own value still wins.
 * - `Match` is a conditional block, not a host: its directives must not leak
 *   into the preceding block.
 * - A `#` only starts a comment at the beginning of a line, so `key#1` in a
 *   path survives.
 */

export interface SshConfigHost {
  /** The alias from the `Host` line (the name the user types). */
  host: string
  /** `HostName`; when absent the alias itself is the address. */
  hostname?: string
  user?: string
  port?: number
  identityFile?: string
  proxyJump?: string
  agentForward?: boolean
  x11Forward?: boolean
  /** ServerAliveInterval in seconds (0 disables keepalive). */
  keepaliveSec?: number
  /** ConnectTimeout in seconds. */
  connectTimeoutSec?: number
  forwards?: HostForward[]
}

/** `Key value` or the equally valid `Key=value`. */
const KEYLINE = /^([A-Za-z][\w]*)\s*(?:=\s*|\s+)(.*)$/

/** A pattern that would match several hosts; not importable as one host. */
function isPattern(name: string): boolean {
  return name === '*' || name.startsWith('!') || /[*?]/.test(name)
}

/** `~` and `~/…` expand against the user's home, as ssh does. */
function expandTilde(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return home + value.slice(1)
  return value
}

type Draft = Omit<SshConfigHost, 'host'>

/** Removes the double quotes ssh_config accepts around a value and the two
 *  escapes it honors inside them (exported forward endpoints may be quoted). */
function unquoteConfigValue(value: string): string {
  const s = value.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  return s
}

/** `[bind:]port` → port (OpenSSH accepts a bracketed IPv6 bind address too). */
function parseListenPort(spec: string): number | null {
  const s = unquoteConfigValue(spec)
  let raw: string
  if (s.startsWith('[')) {
    const m = /^\[[^\]]*\]:(\d+)$/.exec(s)
    if (!m) return null
    raw = m[1]
  } else {
    raw = s.slice(s.lastIndexOf(':') + 1)
  }
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null
}

/** `host:port` or `[ipv6]:port` → host (unbracketed) and port. */
function parseForwardEndpoint(spec: string): { host: string; port: number } | null {
  const s = unquoteConfigValue(spec)
  // Backslashes in a hostname are invalid, and OpenSSH's config tokenizer
  // unescapes them differently from this parser. Skipping the rule avoids
  // importing an endpoint OpenSSH would resolve to a different host.
  if (s.includes('\\')) return null
  let host: string
  let rawPort: string
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(s)
  if (bracketed) {
    host = bracketed[1]
    rawPort = bracketed[2]
  } else {
    const i = s.lastIndexOf(':')
    if (i < 0) return null
    host = s.slice(0, i)
    rawPort = s.slice(i + 1)
  }
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { host: host.replace(/^\[|\]$/g, ''), port }
}

/** First-wins: OpenSSH keeps the value it saw first for each keyword. */
function setOnce<K extends keyof Draft>(target: Draft, key: K, value: Draft[K]): void {
  if (target[key] === undefined) target[key] = value
}

export function parseSshConfig(raw: string, home = ''): SshConfigHost[] {
  const out: SshConfigHost[] = []
  /** Values from `Host *`, applied to blocks that do not set their own. */
  const defaults: Draft = {}
  let current: Draft | null = null
  let currentName: string | null = null
  /** Where directives currently go: a Host block, the `*` defaults, or nowhere. */
  let mode: 'host' | 'defaults' | 'none' = 'none'

  const flush = (): void => {
    if (current && currentName) out.push({ host: currentName, ...current })
    current = null
    currentName = null
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    // A comment only when `#` is the first non-blank character; `IdentityFile
    // ~/.ssh/key#1` is a valid path and must not be cut.
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = KEYLINE.exec(trimmed)
    if (!m) continue
    const key = m[1].toLowerCase()
    const rest = m[2].trim()

    if (key === 'host') {
      flush()
      const names = rest
        .split(/\s+/)
        .map((n) => n.trim())
        .filter(Boolean)
      const literal = names.find((n) => !isPattern(n))
      if (literal) {
        current = {}
        currentName = literal
        mode = 'host'
      } else if (names.length && names.every((n) => n === '*')) {
        // Only `Host *` supplies defaults for every block. A glob / negated
        // block (`Host *.internal`, `Host * !bastion`) applies to the hosts it
        // matches, which cannot be expressed as one imported host — letting
        // its directives into `defaults` leaked them onto every imported host.
        mode = 'defaults'
      } else {
        mode = 'none'
      }
      continue
    }

    if (key === 'match') {
      // A conditional block is not a host — do not attach its directives to
      // the block that happened to precede it.
      flush()
      mode = 'none'
      continue
    }

    if (mode === 'none') continue
    const target = mode === 'defaults' ? defaults : current
    if (!target) continue

    switch (key) {
      case 'hostname':
        setOnce(target, 'hostname', unquoteConfigValue(rest))
        break
      case 'user':
        setOnce(target, 'user', unquoteConfigValue(rest))
        break
      case 'port': {
        // OpenSSH 只认十进制整数:Number() 会把 "22.5" / "1e3" 也当成合法端口,
        // 而 ssh 自己会拒绝并回落到 22 —— 导入的主机就会连到错的端口。
        const tok = unquoteConfigValue(rest).split(/\s+/)[0] ?? ''
        if (!/^\d+$/.test(tok)) break
        const n = Number(tok)
        if (n > 0 && n < 65536) setOnce(target, 'port', n)
        break
      }
      case 'identityfile':
        setOnce(target, 'identityFile', expandTilde(unquoteConfigValue(rest), home))
        break
      case 'proxyjump': {
        // "none" means "no jump at all". Recorded as '' so it can override a
        // `Host *` default instead of being mistaken for "unset".
        const first = unquoteConfigValue(rest).split(',')[0].trim()
        if (target.proxyJump === undefined) {
          target.proxyJump = /^none$/i.test(first) ? '' : first
        }
        break
      }
      case 'forwardagent':
        // `no`, `none` and a host list all disable it.
        setOnce(target, 'agentForward', /^yes/i.test(unquoteConfigValue(rest)))
        break
      case 'forwardx11':
        setOnce(target, 'x11Forward', /^yes/i.test(unquoteConfigValue(rest)))
        break
      case 'serveraliveinterval': {
        const v = unquoteConfigValue(rest)
        // OpenSSH 只认十进制整数(1e1 / 0x1e / +30 都会被 ssh 拒绝并按默认处理)。
        const tok = v ? v.split(/\s+/)[0] : ''
        const n = /^\d+$/.test(tok) ? Number(tok) : Number.NaN
        if (Number.isInteger(n) && n >= 0 && n <= 600) setOnce(target, 'keepaliveSec', n)
        break
      }
      case 'connecttimeout': {
        const v = unquoteConfigValue(rest)
        const tok = v ? v.split(/\s+/)[0] : ''
        const n = /^\d+$/.test(tok) ? Number(tok) : Number.NaN
        if (Number.isInteger(n) && n >= 1 && n <= 300) setOnce(target, 'connectTimeoutSec', n)
        break
      }
      case 'localforward':
      case 'remoteforward':
      case 'dynamicforward': {
        // Forwards accumulate rather than first-wins: several are normal.
        // They are intentionally NOT inherited from `Host *` (adding the same
        // forward to every host would collide on the listen port).
        if (mode !== 'host') break
        const parts = rest.split(/\s+/)
        const lp = parseListenPort(parts[0] ?? '')
        if (lp === null) break
        if (key === 'dynamicforward') {
          target.forwards = target.forwards ?? []
          target.forwards.push({ mode: 'dynamic', localPort: lp, remoteHost: '', remotePort: 0 })
          break
        }
        const ep = parseForwardEndpoint(parts[1] ?? '')
        if (!ep) break
        target.forwards = target.forwards ?? []
        target.forwards.push({
          mode: key === 'remoteforward' ? 'remote' : 'local',
          localPort: lp,
          remoteHost: ep.host,
          remotePort: ep.port
        })
        break
      }
    }
  }
  flush()

  // Apply `Host *` defaults to anything the block left unset. An empty
  // proxyJump is an explicit "no jump" and must not be replaced by a default.
  return out.map((h) => ({
    ...h,
    hostname: h.hostname ?? defaults.hostname,
    user: h.user ?? defaults.user,
    port: h.port ?? defaults.port,
    identityFile: h.identityFile ?? defaults.identityFile,
    proxyJump: h.proxyJump !== undefined ? h.proxyJump || undefined : defaults.proxyJump || undefined,
    agentForward: h.agentForward ?? defaults.agentForward,
    x11Forward: h.x11Forward ?? defaults.x11Forward,
    keepaliveSec: h.keepaliveSec ?? defaults.keepaliveSec,
    connectTimeoutSec: h.connectTimeoutSec ?? defaults.connectTimeoutSec
  }))
}
