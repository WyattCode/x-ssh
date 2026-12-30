import { app, safeStorage } from 'electron'
import { join } from 'node:path'
import { mkdir, copyFile } from 'node:fs/promises'
import { parseJson, readDurable, writeDurable } from './durableFile'
import { buildSshConfig } from '../shared/sshConfigExport'
import type { Host, HostOs } from '../shared/types'
import { applyHostPatches, type HostPatch } from '../shared/hostGroups'

/**
 * Drop the fields that describe the *current session* rather than the saved
 * profile, so they never reach hosts.json: the two `hasSaved*` flags are filled
 * in by `list()` from the secrets map.
 */
function stripRuntimeFlags(host: Host): Host {
  const {
    hasSavedPassword: _p,
    hasSavedPassphrase: _pp,
    hasSavedProxyPassword: _ppx,
    ...rest
  } = host
  if (!rest.proxy) return rest
  // The proxy password belongs in the vault, like the SSH one. `Host` keeps it
  // in memory for the connect call, but it must never reach hosts.json.
  const { password: _pw, ...proxy } = rest.proxy
  return { ...rest, proxy }
}

/**
 * `persist()` writes hosts.json first and the vault second. A caller can only
 * roll back the *host list* when the failure happened before hosts.json reached
 * disk; rolling back after a vault failure would contradict the file we just
 * wrote. Tag those errors instead of changing their messages — the renderer
 * maps the original error codes (ENOSPC, EPERM, hosts-unreadable…) to text.
 */
type DiskError = Error & { hostsUnwritten?: true }

function markHostsUnwritten(e: unknown): DiskError {
  const err = (e instanceof Error ? e : new Error(String(e))) as DiskError
  err.hostsUnwritten = true
  return err
}

/**
 * Flat-file host store. Hosts live in hosts.json (non-secret metadata).
 * Passwords, when the user opts to save them, are encrypted per-OS via
 * Electron safeStorage and kept in a separate secrets file.
 */
export class HostStore {
  private dir = app.getPath('userData')
  private hostsFile = join(this.dir, 'hosts.json')
  private secretsFile = join(this.dir, 'secrets.bin')
  private hosts: Host[] = []
  private secrets: Record<string, string> = {}
  private loaded = false
  private secretsLoadFailed = false
  /**
   * hosts.json exists but neither it nor its backup could be read. Starting from an
   * empty list is unavoidable, but persisting that empty list would erase the file
   * for good — every saved host gone. Same rule as secrets below.
   */
  private hostsLoadFailed = false
  private locked = false

  private loadPromise: Promise<void> | null = null

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    // One shared first load: two concurrent callers (an early list and a save)
    // each reading the files used to let the later read overwrite a host list
    // the other had already changed in memory.
    if (!this.loadPromise) {
      // A failed load (mkdir on a full disk…) must stay retryable.
      this.loadPromise = this.load().catch((e) => {
        this.loadPromise = null
        throw e
      })
    }
    return this.loadPromise
  }

  private async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    // Crash-safe reads (fall back to the .bak copy written before every save),
    // see durableFile.ts. A half-written hosts.json used to parse as "no hosts".
    const hosts = await readDurable(this.hostsFile, (buf) => {
      const v = parseJson<unknown>(buf)
      if (!Array.isArray(v)) throw new Error('not a host list')
      return v as Host[]
    })
    this.hosts = hosts.status === 'ok' ? hosts.value : []
    this.hostsLoadFailed = hosts.status === 'bad'
    if (safeStorage.isEncryptionAvailable()) {
      const secrets = await readDurable(this.secretsFile, (buf) => {
        const v = JSON.parse(safeStorage.decryptString(buf)) as unknown
        // 形状校验:null / 数组 / 非字符串值都不算有效钥匙库(数组被 JSON.stringify
        // 写回成 [] 会丢掉全部密码,读取端也会抛 TypeError)。坏形状按「读不出来」处理,
        // 走 .bak 或标 secretsLoadFailed,绝不让后续保存把它覆盖掉。
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a secrets map')
        for (const val of Object.values(v as Record<string, unknown>)) {
          if (typeof val !== 'string') throw new Error('not a secrets map')
        }
        return v as Record<string, string>
      })
      this.secrets = secrets.status === 'ok' ? secrets.value : {}
      // The file exists but could not be decrypted — do NOT let a later
      // persist() overwrite it with an empty object and lose the passwords.
      this.secretsLoadFailed = secrets.status === 'bad'
    }
    this.loaded = true
    await this.migrateProxySecrets()
  }

  private async persist(): Promise<void> {
    // A hosts.json this launch could not read must not be replaced.
    //
    // The guard used to be `hostsLoadFailed && hosts.length === 0` — the same
    // "is it empty?" mistake the secrets vault had. Adding a host makes the
    // array non-empty, the guard falls away, and the unreadable file is
    // overwritten with the one host the user just typed: every other saved
    // host is lost. Whether the write is safe cannot depend on how many rows
    // we happen to hold — the file on disk is unreadable either way.
    //
    // `.corrupt` already holds the failed read (see readDurable), so refusing
    // keeps the data recoverable; overwriting does not.
    if (this.hostsLoadFailed) {
      throw markHostsUnwritten(
        new Error('hosts-unreadable: refusing to overwrite an unreadable host list')
      )
    }
    try {
      await writeDurable(this.hostsFile, JSON.stringify(this.hosts, null, 2))
    } catch (e) {
      throw markHostsUnwritten(e)
    }
    if (!safeStorage.isEncryptionAvailable()) return
    // An existing vault this launch could not decrypt must never be replaced.
    //
    // The guard used to be `secrets.length === 0`, i.e. "don't clobber it with
    // an EMPTY object". Typing a single new password made the object non-empty
    // and the guard fell away: the unreadable file was overwritten with one
    // entry, silently discarding every password it still held. Emptiness was
    // the wrong question — the vault is unreadable either way, so whether this
    // write is safe cannot depend on how many entries we happen to hold.
    //
    // Refusing is the only honest option: the data on disk is recoverable (the
    // file is left untouched, and .corrupt records the failed read), while an
    // overwrite is not. save() turns this into a visible error so the user
    // learns the password was not stored instead of finding out at connect
    // time.
    if (this.secretsLoadFailed) {
      throw new Error('secrets-unreadable: refusing to overwrite an unreadable vault')
    }
    const enc = safeStorage.encryptString(JSON.stringify(this.secrets))
    await writeDurable(this.secretsFile, enc)
  }

  private ppKey(id: string): string {
    return `pp:${id}`
  }

  private proxyKey(id: string): string {
    return `proxy:${id}`
  }

  /** Moves a plaintext proxy password left by an older hosts.json into the
   *  vault, then rewrites the file without it. Skipped when the vault cannot be
   *  written (no safeStorage, or an unreadable vault): keeping the plaintext is
   *  better than deleting the only copy. */
  private async migrateProxySecrets(): Promise<void> {
    if (!safeStorage.isEncryptionAvailable() || this.secretsLoadFailed) return
    const moves: { host: Host; password: string }[] = []
    for (const h of this.hosts) {
      const pw = h.proxy?.password
      if (pw) moves.push({ host: h, password: pw })
    }
    if (!moves.length) return
    for (const m of moves) this.secrets[this.proxyKey(m.host.id)] = m.password
    // Write the vault *before* stripping the plaintext. If this fails, the copy
    // in hosts.json is still the only one and must stay there; deleting first
    // would lose the password on a full disk.
    try {
      const enc = safeStorage.encryptString(JSON.stringify(this.secrets))
      await writeDurable(this.secretsFile, enc)
    } catch {
      for (const m of moves) delete this.secrets[this.proxyKey(m.host.id)]
      return
    }
    for (const m of moves) delete m.host.proxy!.password
    await this.persist().catch(() => undefined)
  }

  async getProxyPassword(id: string): Promise<string | undefined> {
    await this.ensureLoaded()
    if (this.locked) return undefined
    return this.secrets[this.proxyKey(id)]
  }

  /** The app master-lock is active: saved secrets must not leave the store.
   *  Callers (connect / backup) should refuse discovery or use as well. */
  setLocked(locked: boolean): void {
    this.locked = locked
  }

  get isLocked(): boolean {
    return this.locked
  }

  /** Whether the OS-encrypted secrets vault could be read this launch.
   *  'missing' = no safeStorage (tests / unsupported) — not an error.
   *  'bad' = secrets.bin existed but could not be decrypted (left untouched). */
  async secretsStatus(): Promise<'ok' | 'missing' | 'bad'> {
    await this.ensureLoaded()
    if (!safeStorage.isEncryptionAvailable()) return 'missing'
    return this.secretsLoadFailed ? 'bad' : 'ok'
  }

  /** Whether hosts.json could be read this launch. 'bad' means the file (and
   *  its .bak) exist but neither parsed — the user's host list is still on
   *  disk, but nothing may overwrite it until they choose to start over. */
  async hostsStatus(): Promise<'ok' | 'bad'> {
    await this.ensureLoaded()
    return this.hostsLoadFailed ? 'bad' : 'ok'
  }

  async list(): Promise<Host[]> {
    await this.ensureLoaded()
    // Corrupt hosts.json (and .bak) leaves hosts=[] while persist() refuses to
    // overwrite. Returning [] made the Connect page look like "no hosts".
    // Reject so the renderer can keep its prior list and toast.
    if (this.hostsLoadFailed) {
      throw new Error('hosts-load-failed: hosts.json could not be read')
    }
    return [...this.hosts]
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
      .map((h) => ({
        ...h,
        // While locked, don't advertise that secrets are stored.
        hasSavedPassword: !this.locked && !!this.secrets[h.id],
        hasSavedPassphrase: !this.locked && !!this.secrets[this.ppKey(h.id)],
        hasSavedProxyPassword: !this.locked && !!this.secrets[this.proxyKey(h.id)],
        // Never hand the stored proxy password to the renderer: it is a secret
        // exactly like the SSH password, and the lock must cover it too.
        proxy: h.proxy ? { ...h.proxy, password: undefined } : undefined
      }))
  }

  async save(
    host: Host,
    password?: string,
    passphrase?: string
  ): Promise<Host[]> {
    await this.ensureLoaded()
    // Snapshot BEFORE mutating: the rollback below must see the old list.
    const hostsBefore = this.hosts.slice()
    // Never persist runtime-only flags.
    const clean = stripRuntimeFlags(host)
    const idx = this.hosts.findIndex((h) => h.id === clean.id)
    if (idx >= 0) this.hosts[idx] = clean
    else this.hosts.push(clean)

    // Remember the pre-edit state so a failed write can be rolled back. Both
    // halves matter: leaving the vault half-applied quietly drops passwords,
    // and leaving the host list half-applied silently applies an edit the UI
    // just reported as failed on the *next* unrelated save.
    const secretsBefore = { ...this.secrets }
    const unreadableBefore = this.secretsLoadFailed
    // An empty proxy password means "keep the stored one": the editor shows a
    // masked field and must not wipe it just because it cannot display it.
    const proxyPassword = host.proxy?.password
    const wroteSecret =
      password !== undefined || passphrase !== undefined || proxyPassword !== undefined

    if (proxyPassword !== undefined) {
      // '' is an explicit "remove it"; undefined keeps whatever is stored.
      if (proxyPassword) this.secrets[this.proxyKey(host.id)] = proxyPassword
      else delete this.secrets[this.proxyKey(host.id)]
    } else if (!host.proxy) {
      // The host no longer uses a proxy at all — a credential for one has no
      // reason to stay in the vault.
      delete this.secrets[this.proxyKey(host.id)]
    }
    if (password !== undefined) {
      if (password) this.secrets[host.id] = password
      else delete this.secrets[host.id]
    }
    if (passphrase !== undefined) {
      if (passphrase) this.secrets[this.ppKey(host.id)] = passphrase
      else delete this.secrets[this.ppKey(host.id)]
    }
    try {
      // persist() writes hosts.json first, then the vault — so a vault failure
      // still leaves the host edit saved, which is the right split: losing the
      // profile because a password could not be stored would be worse.
      await this.persist()
    } catch (e) {
      // Put the vault back so a later save can't persist the half-applied set.
      this.secrets = secretsBefore
      this.secretsLoadFailed = unreadableBefore
      // A vault failure happens *after* hosts.json was written, so the host
      // edit really did land — keep it. Only a hosts.json failure is undone.
      if ((e as DiskError).hostsUnwritten) this.hosts = hostsBefore
      // The renderer tells "host kept, password not stored" apart by the
      // `secrets-` prefix; anything else is a genuine save failure.
      throw e
    }
    // A typed secret must actually be in the vault, not just in memory. This
    // covers the case persist() skips silently: no OS encryption at all.
    //
    // Both secrets are checked, not just the password: a key-only host saves a
    // passphrase with no password, and verifying only `password` meant that
    // path could report success with nothing written.
    if (wroteSecret) {
      if (!safeStorage.isEncryptionAvailable()) {
        // persist() skipped the vault (no OS encryption), so hosts.json has the
        // edit but the secret never reached disk. Put the vault back too: the
        // in-memory copy would otherwise make list() claim a saved password
        // that is gone after a restart.
        this.secrets = secretsBefore
        this.secretsLoadFailed = unreadableBefore
        throw new Error('secrets-unavailable: no OS encryption, secret not stored')
      }
      const ppk = this.ppKey(host.id)
      const lost =
        (password !== undefined && password !== '' && this.secrets[host.id] !== password) ||
        (passphrase !== undefined && passphrase !== '' && this.secrets[ppk] !== passphrase)
      if (lost) {
        throw new Error('secrets-not-persisted: secret did not reach the vault')
      }
    }
    return this.list()
  }

  /** Group / order changes for several hosts in one write (the rail's batch move and drag
   *  and drop). Nothing else about a host is touched, secrets included. */
  async patch(patches: HostPatch[]): Promise<Host[]> {
    await this.ensureLoaded()
    const hostsBefore = this.hosts
    this.hosts = applyHostPatches(this.hosts, patches)
    try {
      await this.persist()
    } catch (e) {
      // A hosts.json that was not written must not stay half-applied in memory.
      if ((e as DiskError).hostsUnwritten) this.hosts = hostsBefore
      throw e
    }
    return this.list()
  }

  /** Whether the OS can encrypt the secrets vault on this machine. */
  isEncryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable()
  }

  /** Whether this launch failed to read an existing vault (so writes are risky). */
  get secretsUnreadable(): boolean {
    return this.secretsLoadFailed
  }

  /**
   * Discards an unreadable vault so saving passwords works again.
   *
   * `persist()` refuses to overwrite a vault it could not decrypt (that is what
   * kept the old passwords recoverable instead of silently erasing them), but
   * refusing forever would leave the app unable to store any password. This is
   * the explicit way out: the caller has told the user what is being given up,
   * and the old file is kept beside the new one rather than deleted.
   */
  async resetSecrets(): Promise<void> {
    await this.ensureLoaded()
    if (!this.secretsLoadFailed) return
    // Keep the unreadable original: it may still be decryptable on the machine
    // it came from, so this stays a "start over here", not a destruction.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    await copyFile(this.secretsFile, `${this.secretsFile}.unreadable-${stamp}`).catch(
      () => undefined
    )
    // Clearing the guard is only safe once the new vault is on disk. If the
    // write fails, restoring it is essential: otherwise the next ordinary save
    // would happily overwrite the still-unreadable original with `{}` and lose
    // every password it holds.
    const secretsBefore = this.secrets
    this.secrets = {}
    this.secretsLoadFailed = false
    try {
      // 只写钥匙库,不走 persist():persist() 在 hosts.json 读不出来时会拒绝,
      // 但清空钥匙库跟主机列表没关系 —— 两个文件同时坏掉时原来这个按钮永远点不动。
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('secrets-unavailable: no OS encryption, vault not reset')
      }
      const enc = safeStorage.encryptString(JSON.stringify(this.secrets))
      await writeDurable(this.secretsFile, enc)
    } catch (e) {
      this.secrets = secretsBefore
      this.secretsLoadFailed = true
      throw e
    }
  }

  /**
   * Discards an unreadable hosts.json so hosts can be saved again.
   *
   * `persist()` refuses to overwrite a host list it could not read (that keeps
   * the file recoverable instead of replacing it with whatever is in memory),
   * but refusing forever would leave the app unable to save any host. Like
   * [resetSecrets], the unreadable file is renamed aside rather than deleted.
   */
  async resetHosts(): Promise<void> {
    await this.ensureLoaded()
    if (!this.hostsLoadFailed) return
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    await copyFile(this.hostsFile, `${this.hostsFile}.unreadable-${stamp}`).catch(() => undefined)
    const hostsBefore = this.hosts
    this.hosts = []
    this.hostsLoadFailed = false
    try {
      await this.persist()
    } catch (e) {
      // persist() 先写 hosts.json 再写钥匙库:只有 hosts.json 没写成才回滚并恢复
      // 「读不出来」的守卫;钥匙库写失败时 hosts.json 已经修好了,守卫不能恢复
      // (否则界面还报主机列表损坏,每次重试都把刚修好的文件再复制一份)。
      if ((e as DiskError).hostsUnwritten) {
        this.hosts = hostsBefore
        this.hostsLoadFailed = true
      }
      throw e
    }
  }

  async delete(id: string): Promise<Host[]> {
    await this.ensureLoaded()
    // Roll back on a failed write. Without this, the host stays deleted in
    // memory while still on disk: the renderer asked, got an error and kept
    // showing the host, but the next unrelated save persists the reduced list
    // and the host disappears without anyone asking again.
    const hostsBefore = this.hosts
    const hadPassword = this.secrets[id]
    const hadPassphrase = this.secrets[this.ppKey(id)]
    const hadProxy = this.secrets[this.proxyKey(id)]
    this.hosts = this.hosts.filter((h) => h.id !== id)
    delete this.secrets[id]
    delete this.secrets[this.ppKey(id)]
    delete this.secrets[this.proxyKey(id)]
    try {
      await this.persist()
    } catch (e) {
      // persist() writes hosts.json first, then the vault: only a hosts.json
      // failure means the deletion did not reach disk. Restoring the host in
      // memory after a vault failure would contradict the file we just wrote
      // and let the next unrelated save resurrect it.
      if ((e as DiskError).hostsUnwritten) this.hosts = hostsBefore
      if (hadPassword !== undefined) this.secrets[id] = hadPassword
      if (hadPassphrase !== undefined) this.secrets[this.ppKey(id)] = hadPassphrase
      if (hadProxy !== undefined) this.secrets[this.proxyKey(id)] = hadProxy
      // Normalise to the same code list() uses: to the caller it is one
      // problem ("the host list could not be read"), whether they tried to
      // read, delete or save.
      if ((e as Error).message.startsWith('hosts-unreadable')) {
        throw new Error('hosts-load-failed: hosts.json could not be read')
      }
      throw e
    }
    return this.list()
  }

  async getPassword(id: string): Promise<string | undefined> {
    await this.ensureLoaded()
    if (this.locked) return undefined
    return this.secrets[id]
  }

  async getPassphrase(id: string): Promise<string | undefined> {
    await this.ensureLoaded()
    if (this.locked) return undefined
    return this.secrets[this.ppKey(id)]
  }

  /** Records the OS detected on connect. Returns whether anything changed, so
   *  the caller only tells the renderer to reload when it has to. */
  async setOs(id: string, os: HostOs, at?: { host: string; port?: number }): Promise<boolean> {
    await this.ensureLoaded()
    const host = this.hosts.find((h) => h.id === id)
    if (!host || (host.os?.id === os.id && host.os?.pretty === os.pretty)) return false
    // Read from an address the host no longer has (edited meanwhile): not its OS.
    if (at && (host.host !== at.host || (host.port || 22) !== (at.port || 22))) return false
    const before = host.os
    host.os = os
    try {
      await this.persist()
    } catch (e) {
      // Only undo when hosts.json was not written; a vault failure happens
      // after the OS was saved and memory must keep matching the file.
      if ((e as DiskError).hostsUnwritten) host.os = before
      throw e
    }
    return true
  }

  /** Bumps a host to the top of the "recent" list after a successful connect. */
  async touch(id: string): Promise<void> {
    await this.ensureLoaded()
    const host = this.hosts.find((h) => h.id === id)
    if (!host) return
    const before = host.lastUsedAt
    host.lastUsedAt = Date.now()
    try {
      await this.persist()
    } catch (e) {
      // `lastUsedAt` only orders the "recent" list. A failed write must not
      // fail the connection that just succeeded — and with persist() now
      // refusing to overwrite an unreadable host list, this would otherwise
      // throw on every successful connect for as long as the file stays bad.
      // Put the stamp back only when hosts.json was not written. It was not
      // necessarily undefined before (this host may have been used earlier).
      // A vault failure happens after the stamp landed on disk: reverting it
      // in memory would let the next unrelated save write the old time back.
      if ((e as DiskError).hostsUnwritten) host.lastUsedAt = before
      console.error('store: touch failed:', (e as Error).message)
    }
  }

  /** Exports all hosts + their saved secrets to a portable JSON blob. Secrets
   *  are included in plaintext so a backup can be restored on another machine
   *  (safeStorage/DPAPI is per-machine, so re-encrypting happens on import).
   *  Always refuses while locked: there is no "unattended" exemption any more.
   *  The old `allowLocked` flag was a boolean any caller could pass, and the
   *  scheduled backup used it to write every password out in the clear while
   *  the lock screen was up. */
  async exportJson(): Promise<string> {
    await this.ensureLoaded()
    if (this.locked) throw new Error('app-locked')
    // 读不出来的主机列表 / 钥匙库不能当成空的导出去:自动备份和手动导出都会
    // 用一份空备份覆盖掉原本好好的文件(恢复后主机全没了)。
    if (this.hostsLoadFailed) throw new Error('hosts-load-failed')
    if (this.secretsLoadFailed) throw new Error('secrets-unreadable')
    const hosts = this.hosts.map((h) => ({
      ...h,
      password: this.secrets[h.id] ?? '',
      passphrase: this.secrets[this.ppKey(h.id)] ?? '',
      proxy: h.proxy
        ? { ...h.proxy, password: this.secrets[this.proxyKey(h.id)] ?? '' }
        : undefined
    }))
    return JSON.stringify({ app: 'x-ssh', version: 1, exportedAt: Date.now(), hosts }, null, 2)
  }

  /** Replaces the host list (and their secrets) from an exported JSON blob.
   *  Returns the number of imported hosts. Existing hosts are replaced. */
  async importJson(json: string): Promise<{ count: number }> {
    await this.ensureLoaded()
    const data = JSON.parse(json)
    if (!data || !Array.isArray(data.hosts)) throw new Error('invalid-backup')
    const imported: Host[] = []
    const newSecrets: Record<string, string> = {}
    for (const h of data.hosts) {
      if (!h || typeof h.id !== 'string' || typeof h.host !== 'string') continue
      const { password, passphrase, proxy, ...rest } = h
      // The backup carries every secret in the clear (it must be restorable on
      // another machine); re-encrypt them here and keep them out of hosts.json.
      const proxySecret = proxy?.password
      imported.push(stripRuntimeFlags({ ...rest, proxy } as Host))
      // 只收字符串:备份里混进数字 / 对象时写进钥匙库,下次启动整库形状校验失败,
      // 所有已存密码都用不了。
      if (typeof password === 'string' && password) newSecrets[h.id as string] = password
      if (typeof passphrase === 'string' && passphrase) newSecrets[this.ppKey(h.id as string)] = passphrase
      if (typeof proxySecret === 'string' && proxySecret) newSecrets[this.proxyKey(h.id as string)] = proxySecret
    }
    // 非空备份却一条有效主机都没有:多半是别的应用 / 坏文件,不能当成「恢复成空列表」
    // 把现有主机和密码全删光。
    if (data.hosts.length > 0 && imported.length === 0) throw new Error('invalid-backup')
    // 没有 OS 加密时 persist() 会跳过钥匙库:带密码的备份导入后看着成功,重启后
    // 密码全没。和 save() 一样直接报 secrets-unavailable,不动现有数据。
    if (Object.keys(newSecrets).length > 0 && !safeStorage.isEncryptionAvailable()) {
      throw new Error('secrets-unavailable')
    }
    // An import replaces *everything*. If the write fails, leave both stores
    // and both "unreadable" guards exactly as they were — in particular, do not
    // clear secretsLoadFailed, or the next save would overwrite an unreadable
    // vault with the (possibly empty) imported set of passwords.
    const hostsBefore = this.hosts
    const secretsBefore = this.secrets
    const hostsUnreadableBefore = this.hostsLoadFailed
    const secretsUnreadableBefore = this.secretsLoadFailed
    this.hosts = imported
    this.secrets = newSecrets
    // An unreadable vault is about to be replaced by the imported set: keep a
    // copy first (same as resetSecrets) — it may still be decryptable on the
    // machine it came from.
    if (secretsUnreadableBefore) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      await copyFile(this.secretsFile, `${this.secretsFile}.unreadable-${stamp}`).catch(
        () => undefined
      )
    }
    this.secretsLoadFailed = false
    try {
      await this.persist()
    } catch (e) {
      // persist() writes hosts.json first, then the vault: only a hosts.json
      // failure means the import did not reach disk. A vault failure happens
      // after hosts.json was replaced, so keeping the imported list in memory
      // matches the file (restoring the old list would make the next save
      // silently revert the import).
      if ((e as DiskError).hostsUnwritten) {
        this.hosts = hostsBefore
        this.hostsLoadFailed = hostsUnreadableBefore
      }
      this.secrets = secretsBefore
      this.secretsLoadFailed = secretsUnreadableBefore
      throw e
    }
    return { count: imported.length }
  }

  /** Builds an OpenSSH `~/.ssh/config` block from the saved hosts. Secrets are
   *  NOT exported (identity files / agent are referenced, never embedded).
   *  Aliases are made unique and values quoted in shared/sshConfigExport.ts —
   *  duplicates used to collide (ProxyJump pointed at the wrong machine) and a
   *  space in a path made ssh reject the entire file. */
  async exportSshConfig(): Promise<string> {
    await this.ensureLoaded()
    if (this.locked) throw new Error('app-locked')
    // 读不出来的主机列表不能导成空配置覆盖用户的 ~/.ssh/config。
    if (this.hostsLoadFailed) throw new Error('hosts-load-failed')
    return buildSshConfig(this.hosts)
  }
}
