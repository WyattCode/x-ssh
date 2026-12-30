import { app } from 'electron'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { parseJson, readDurable, writeDurable } from './durableFile'
import { hostKeyName } from '../shared/hostKey'
import type { KnownHostEntry } from '../shared/types'

type HostKeyRec = { fps: string[]; firstSeen?: number }
/** Thrown when known_hosts.json (+.bak) is unreadable and a write would wipe prior fingerprints. */
export class KnownHostsCorruptError extends Error {
  constructor(message = 'known_hosts.json is unreadable; refusing to overwrite it') {
    super(message)
    this.name = 'KnownHostsCorruptError'
  }
}

/**
 * Trust-on-first-use store of server host-key fingerprints, keyed by
 * "host:port". A host may trust several fingerprints at once so a server-side
 * key rotation can add the new key without wiping the prior trust (rolling
 * restarts / dual-key windows stay connectable on either key).
 */
export class KnownHosts {
  private dir = app.getPath('userData')
  private file = join(this.dir, 'known_hosts.json')
  private map: Record<string, HostKeyRec> = {}
  private loaded = false
  /** known_hosts.json exists but couldn't be read: don't overwrite it with an empty map. */
  private loadFailed = false

  private loadPromise: Promise<void> | null = null

  load(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    // One shared first load: a second caller's stale read used to re-merge old
    // fingerprints over a trust change the first caller had just made.
    this.loadPromise ??= this.loadOnce()
    return this.loadPromise
  }

  private async loadOnce(): Promise<void> {
    try {
      // Crash-safe read (falls back to the .bak copy), see durableFile.ts.
      const r = await readDurable(this.file, parseJson<Record<string, unknown>>)
      if (r.status === 'bad') this.loadFailed = true
      const raw = r.status === 'ok' ? r.value : {}
      // Migrate legacy forms: bare string → {fp} → {fps: [...]}.
      for (const [key, val] of Object.entries(raw)) {
        const rec = normalizeRec(val)
        if (!rec) continue
        // 旧文件里的键没归一化过(Example.COM:22 / [::1]:22):按现行 key 规则重排,
        // 撞到同一个键就把指纹合并 —— 否则旧条目永远认不出来、也删不掉。
        const colon = key.lastIndexOf(':')
        const port = Number(key.slice(colon + 1)) || 22
        const host = colon > 0 ? key.slice(0, colon) : key
        const k = KnownHosts.key(host, port)
        const prev = this.map[k]
        if (prev) {
          const fps = [...prev.fps]
          for (const fp of rec.fps) if (!fps.includes(fp)) fps.push(fp)
          this.map[k] = { fps, firstSeen: prev.firstSeen ?? rec.firstSeen }
        } else {
          this.map[k] = rec
        }
      }
    } catch {
      this.map = {}
      this.loadFailed = true
    }
    this.loaded = true
  }

  private async persist(force = false): Promise<void> {
    // Corrupt file: refuse any write that isn't a deliberate full restore (importAll).
    // The old guard only skipped when map was empty — trusting one new host then
    // wrote {thatOne} and wiped every other fingerprint.
    if (this.loadFailed && !force) throw new KnownHostsCorruptError()
    await mkdir(this.dir, { recursive: true })
    await writeDurable(this.file, JSON.stringify(this.map, null, 2))
    this.loadFailed = false
  }

  static key(host: string, port: number): string {
    // 主机名大小写不敏感、IPv6 的方括号不属于主机名:不归一化时 `Example.COM` 与
    // `example.com`(或 `[::1]` 与 `::1`)各存一条,信任了也认不出来。
    return hostKeyName(host, port)
  }

  /** Primary (oldest-listed) fingerprint, if any — used as "is anything recorded?". */
  get(host: string, port: number): string | undefined {
    return this.map[KnownHosts.key(host, port)]?.fps[0]
  }

  /** Every trusted fingerprint for this host:port (hex, lowercased). */
  getAll(host: string, port: number): string[] {
    return [...(this.map[KnownHosts.key(host, port)]?.fps ?? [])]
  }

  /** True when the presented fingerprint is one of the trusted set. */
  accepts(host: string, port: number, fingerprint: string): boolean {
    const fp = fingerprint.trim().toLowerCase()
    if (!fp) return false
    return (this.map[KnownHosts.key(host, port)]?.fps ?? []).includes(fp)
  }

  /**
   * Trust `fingerprint` for this host:port. Adds without removing prior keys
   * (rotation-safe). Re-saving an already-trusted key leaves firstSeen alone.
   */
  async set(host: string, port: number, fingerprint: string): Promise<void> {
    if (this.loadFailed) throw new KnownHostsCorruptError()
    const k = KnownHosts.key(host, port)
    const fp = fingerprint.trim().toLowerCase()
    if (!fp) return
    const before = this.map[k]
    const existing = before
    if (existing) {
      if (existing.fps.includes(fp)) {
        // already trusted — keep ages
        this.map[k] = existing
      } else {
        this.map[k] = { fps: [...existing.fps, fp], firstSeen: existing.firstSeen ?? Date.now() }
      }
    } else {
      this.map[k] = { fps: [fp], firstSeen: Date.now() }
    }
    try {
      await this.persist()
    } catch (e) {
      // 写盘失败:内存里也不能留下这条信任(否则这次会话里 accepts() 放行,
      // 重启后又没了 —— 报告失败却生效了)。
      if (before === undefined) delete this.map[k]
      else this.map[k] = before
      throw e
    }
  }

  async forget(host: string, port: number): Promise<void> {
    if (this.loadFailed) throw new KnownHostsCorruptError()
    const k = KnownHosts.key(host, port)
    const before = this.map[k]
    delete this.map[k]
    try {
      await this.persist()
    } catch (e) {
      if (before !== undefined) this.map[k] = before
      throw e
    }
  }

  /** Merges imported entries without dropping any existing trust (rotation-safe).
   *  Returns how many host entries and fingerprint pairs were newly added. */
  async merge(
    entries: readonly {
      host: string
      port?: number
      fingerprint?: string
      fingerprints?: string[]
      firstSeen?: number
    }[]
  ): Promise<{ addedHosts: number; addedKeys: number }> {
    await this.load()
    if (this.loadFailed) throw new KnownHostsCorruptError()
    // 写盘失败要把内存整个还原(包括已存在记录里 push 进去的指纹)。
    const before = Object.fromEntries(
      Object.entries(this.map).map(([k, v]) => [k, { fps: [...v.fps], firstSeen: v.firstSeen }])
    )
    let addedHosts = 0
    let addedKeys = 0
    for (const e of entries) {
      if (!e || typeof e.host !== 'string' || !e.host.trim()) continue
      const host = e.host.trim()
      const rawPort = e.port ?? 22
      const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 22
      const fps = collectEntryFps(e)
      if (!fps.length) continue
      const k = KnownHosts.key(host, port)
      const existing = this.map[k]
      if (!existing) {
        this.map[k] = { fps, firstSeen: e.firstSeen ?? Date.now() }
        addedHosts++
        addedKeys += fps.length
        continue
      }
      let added = false
      for (const fp of fps) {
        if (existing.fps.includes(fp)) continue
        existing.fps.push(fp)
        added = true
        addedKeys++
      }
      if (added && existing.firstSeen === undefined) existing.firstSeen = Date.now()
    }
    if (addedKeys > 0) {
      try {
        await this.persist()
      } catch (e) {
        this.map = before
        throw e
      }
    }
    return { addedHosts, addedKeys }
  }

  /** Replaces the whole map from a backup (known-host entries from an export).
   *  Used by data:importAll so a full restore is symmetric with the export.
   *  A user-chosen full restore is allowed to overwrite a corrupt file. */
  async importAll(entries: KnownHostEntry[]): Promise<void> {
    const map: Record<string, HostKeyRec> = {}
    for (const e of entries) {
      // A backup file can hold anything: a missing host/port used to become a
      // bogus "undefined:22" entry that no host could ever match.
      if (!e || typeof e.host !== 'string' || !e.host.trim()) continue
      const host = e.host.trim()
      const rawPort = e.port ?? 22
      const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 22
      const fps = collectEntryFps(e)
      if (!fps.length) continue
      map[KnownHosts.key(host, port)] = {
        fps,
        firstSeen: typeof e.firstSeen === 'number' && Number.isFinite(e.firstSeen) ? e.firstSeen : undefined
      }
    }
    const before = this.map
    const failedBefore = this.loadFailed
    this.map = map
    try {
      await this.persist(true)
    } catch (e) {
      this.map = before
      this.loadFailed = failedBefore
      throw e
    }
  }

  /** All known hosts, sorted by host for the settings page. */
  list(): KnownHostEntry[] {
    return Object.entries(this.map)
      .map(([key, rec]) => {
        const colon = key.lastIndexOf(':')
        const port = Number(key.slice(colon + 1)) || 22
        const fingerprints = [...rec.fps]
        return {
          host: colon > 0 ? key.slice(0, colon) : key,
          port,
          fingerprint: fingerprints[0] ?? '',
          fingerprints,
          firstSeen: rec.firstSeen
        }
      })
      .sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port)
  }

  /** Whether known_hosts.json failed to parse this session (writes refused). */
  status(): { loadFailed: boolean } {
    return { loadFailed: this.loadFailed }
  }
}

function normalizeRec(val: unknown): HostKeyRec | null {
  if (typeof val === 'string') {
    const fp = val.trim().toLowerCase()
    return fp ? { fps: [fp], firstSeen: Date.now() } : null
  }
  if (!val || typeof val !== 'object') return null
  const o = val as { fp?: unknown; fps?: unknown; firstSeen?: number }
  if (Array.isArray(o.fps)) {
    const fps = o.fps
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
    // de-dupe, keep order
    const seen = new Set<string>()
    const uniq: string[] = []
    for (const f of fps) {
      if (seen.has(f)) continue
      seen.add(f)
      uniq.push(f)
    }
    if (!uniq.length) return null
    return { fps: uniq, firstSeen: o.firstSeen }
  }
  if (typeof o.fp === 'string') {
    const fp = o.fp.trim().toLowerCase()
    return fp ? { fps: [fp], firstSeen: o.firstSeen } : null
  }
  return null
}

function collectEntryFps(e: { fingerprint?: string; fingerprints?: string[] }): string[] {
  const raw = [
    ...(Array.isArray(e.fingerprints) ? e.fingerprints : []),
    ...(typeof e.fingerprint === 'string' ? [e.fingerprint] : [])
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const x of raw) {
    // 备份文件里可能混着非字符串(数字 / null):原来直接 x.trim() 会在恢复中途抛出,
    // 主机和设置已经换掉一半。
    if (typeof x !== 'string') continue
    const fp = x.trim().toLowerCase()
    if (!fp || seen.has(fp)) continue
    seen.add(fp)
    out.push(fp)
  }
  return out
}
