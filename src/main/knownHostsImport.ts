import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Parses OpenSSH `known_hosts` lines into the app's host-key store format.
 *
 * Plain entries (`host`, `[host]:port`, comma-separated names) import directly.
 * Hashed entries (`|1|salt|hash`) cannot be reversed; they are matched against
 * the saved hosts the user already has, so a hashed `~/.ssh/known_hosts` still
 * migrates for every saved host. `@cert-authority` and `@revoked` markers and
 * wildcard/negated patterns are deliberately skipped: trusting a CA or revoked
 * key here would silently change the TOFU semantics.
 */

export interface KnownHostsSavedHost {
  host: string
  port?: number
}

export interface KnownHostsImportEntry {
  host: string
  port: number
  fingerprints: string[]
}

export interface KnownHostsParseResult {
  entries: KnownHostsImportEntry[]
  hosts: number
  keys: number
  skippedHashed: number
  skippedMarkers: number
  skippedPatterns: number
  skippedInvalid: number
}

const KEY_TYPE_RE = /^(?:ssh-|ecdsa-|sk-)[A-Za-z0-9@._+-]*$/
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/

function decodeB64(value: string): Buffer | null {
  if (!B64_RE.test(value)) return null
  const buf = Buffer.from(value, 'base64')
  return buf.length ? buf : null
}

/** Parses one plain host token. Returns null for malformed tokens. */
function parseHostToken(token: string): { host: string; port: number } | null {
  if (!token) return null
  if (token.startsWith('[')) {
    const m = /^\[(.+)\]:(\d{1,5})$/.exec(token)
    if (!m) return null
    const port = Number(m[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host: m[1], port }
  }
  return { host: token, port: 22 }
}

/** OpenSSH's |1| hashed host field: HMAC-SHA1(salt, hostname), base64. */
function matchesHashedHost(hostField: string, saved: KnownHostsSavedHost): boolean {
  const parts = hostField.split('|')
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') return false
  const salt = decodeB64(parts[2])
  const want = decodeB64(parts[3])
  if (!salt || !want || want.length !== 20) return false
  const port = saved.port || 22
  const rawHost = saved.host.startsWith('[') && saved.host.endsWith(']') ? saved.host.slice(1, -1) : saved.host
  // OpenSSH hashes the lowercased hostname (`ssh-keygen -H` lowercases it).
  const host = rawHost.toLowerCase()
  // Port 22 can appear as either "host" or "[host]:22"; non-default ports are
  // always bracketed. Never match a bare hostname for a non-22 port: that
  // would attach a port-22 key to a different saved endpoint.
  const candidates = port !== 22 ? [`[${host}]:${port}`] : [host, `[${host}]:22`]
  for (const candidate of candidates) {
    const got = createHmac('sha1', salt).update(candidate).digest()
    if (got.length === want.length && timingSafeEqual(got, want)) return true
  }
  return false
}

/** OpenSSH host patterns in known_hosts: `*`, `?`, and `!` negation. */
function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(
    '^' +
      pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') +
      '$'
  )
  return re.test(value)
}

/** True when a `@revoked` host field covers this host:port. */
function revokedHostMatches(hostField: string, host: string, port: number): boolean {
  if (hostField.startsWith('|')) return matchesHashedHost(hostField, { host, port })
  // Mirror matchesHashedHost: a bare hostname field only covers port-22
  // lookups; non-default ports are always bracketed.
  const lower = host.toLowerCase()
  const names = port !== 22 ? [`[${lower}]:${port}`] : [lower, `[${lower}]:22`]
  let positive = false
  for (const raw of hostField.split(',')) {
    const token = raw.trim()
    if (!token) continue
    const negated = token.startsWith('!')
    const pattern = (negated ? token.slice(1) : token).toLowerCase()
    if (!pattern) continue
    if (names.some((name) => globMatch(pattern, name))) {
      if (negated) return false
      positive = true
    }
  }
  return positive
}

export function parseKnownHosts(
  text: string,
  savedHosts: readonly KnownHostsSavedHost[] = []
): KnownHostsParseResult {
  const byHost = new Map<string, KnownHostsImportEntry>()
  const out: KnownHostsParseResult = {
    entries: [],
    hosts: 0,
    keys: 0,
    skippedHashed: 0,
    skippedMarkers: 0,
    skippedPatterns: 0,
    skippedInvalid: 0
  }

  // A key marked @revoked must never be imported for the hosts its pattern
  // covers, even if the same blob also appears on a plain line (or the revoked
  // line comes after it). Revocations are scoped by host pattern as OpenSSH
  // does: `@revoked bad.example.com` does not revoke the same blob for another
  // host, while `@revoked *` does.
  const revoked = new Map<string, string[]>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const fields = line.split(/\s+/)
    if (fields[0] !== '@revoked' || fields.length < 4) continue
    const [, hostField, keyType, keyB64] = fields
    if (!KEY_TYPE_RE.test(keyType)) continue
    const blob = decodeB64(keyB64)
    if (!blob) continue
    const fp = createHash('sha256').update(blob).digest('hex')
    const patterns = revoked.get(fp)
    if (patterns) patterns.push(hostField)
    else revoked.set(fp, [hostField])
  }
  const isRevoked = (host: string, port: number, fp: string): boolean =>
    (revoked.get(fp) ?? []).some((field) => revokedHostMatches(field, host, port))

  const add = (host: string, port: number, fingerprint: string): void => {
    const key = `${host}:${port}`
    let entry = byHost.get(key)
    if (!entry) {
      entry = { host, port, fingerprints: [] }
      byHost.set(key, entry)
      out.entries.push(entry)
    }
    if (!entry.fingerprints.includes(fingerprint)) {
      entry.fingerprints.push(fingerprint)
      out.keys++
    }
  }

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const fields = line.split(/\s+/)
    if (fields[0].startsWith('@')) {
      if (fields[0] === '@cert-authority' || fields[0] === '@revoked') out.skippedMarkers++
      else out.skippedInvalid++
      continue
    }
    if (fields.length < 3) {
      out.skippedInvalid++
      continue
    }
    const [hostField, keyType, keyB64] = fields
    if (!KEY_TYPE_RE.test(keyType)) {
      out.skippedInvalid++
      continue
    }
    const blob = decodeB64(keyB64)
    if (!blob) {
      out.skippedInvalid++
      continue
    }
    const fingerprint = createHash('sha256').update(blob).digest('hex')

    if (hostField.startsWith('|')) {
      const parts = hostField.split('|')
      if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') {
        out.skippedInvalid++
        continue
      }
      let matched = false
      let revokedSkip = false
      for (const saved of savedHosts) {
        if (matchesHashedHost(hostField, saved)) {
          matched = true
          if (isRevoked(saved.host, saved.port || 22, fingerprint)) {
            revokedSkip = true
            continue
          }
          add(saved.host, saved.port || 22, fingerprint)
        }
      }
      if (!matched) out.skippedHashed++
      continue
    }

    const tokens = hostField.split(',').filter(Boolean)
    // OpenSSH evaluates a comma list as OR of positives minus negations. If a
    // `!pattern` vetoes one name on the line, importing the other names would
    // trust a key OpenSSH itself refuses for them, so skip the whole line.
    if (tokens.some((token) => token.startsWith('!'))) {
      out.skippedPatterns++
      continue
    }
    let hadPattern = false
    let added = false
    let revokedSkip = false
    for (const token of tokens) {
      if (token.includes('*') || token.includes('?')) {
        hadPattern = true
        continue
      }
      const parsed = parseHostToken(token)
      if (!parsed) continue
      if (isRevoked(parsed.host, parsed.port, fingerprint)) {
        revokedSkip = true
        continue
      }
      add(parsed.host, parsed.port, fingerprint)
      added = true
    }
    if (hadPattern) out.skippedPatterns++
    // One malformed host field is one skipped line, however many bad tokens it
    // contains (or whether the parser rejected one token or all of them).
    if (!added && !hadPattern && !revokedSkip) out.skippedInvalid++
  }

  out.hosts = out.entries.length
  return out
}
