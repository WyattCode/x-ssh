import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { SettingsStore } from './settings'

/**
 * App master-lock. An optional user passphrase gates access to saved secrets.
 *
 * Only a scrypt hash + salt is persisted (never the passphrase). While locked,
 * the app refuses to hand out saved passwords / passphrases and refuses a full
 * backup export, so a casual user at the desk can't pull stored credentials
 * without the passphrase.
 *
 * Secrets themselves are still encrypted at rest by Electron safeStorage
 * (per-OS), so this master lock is an additional in-app gate on top of that,
 * not the only boundary. That also means a forgotten master passphrase does
 * not permanently destroy access — `reset()` clears the gate (the OS-level
 * encryption still protects the file), so the user can set a new one.
 */
const KEY = 'masterLock'

interface MasterLockData {
  salt: string
  hash: string
}

export class MasterLock {
  private salt = ''
  private hash: string | null = null
  private unlocked = true
  /** In-flight scrypt verification, keyed by a digest of the passphrase so a
   *  double-submit of the same passphrase shares one result instead of the
   *  second call being reported as a wrong password. */
  private verifyInFlight?: { key: string; promise: Promise<boolean> }
  private settingPassphrase = false
  private setPassphrasePending = false
  /** Serializes persisted-lock mutations (setPassphrase/forget) so they cannot
   *  interleave their verify + settings.set pairs and diverge memory/disk. */
  private stateWriteBusy = false
  private stateWriteQueue: Array<() => void> = []
  private lockEpoch = 0
  private failures = 0
  private nextAttempt = 0

  constructor(private settings: SettingsStore) {}

  /** Loads the stored scrypt hash (if any). Starts locked when a passphrase
   *  had been set, so a restart requires it again. */
  async load(): Promise<void> {
    const rec = await this.settings.get<MasterLockData>(KEY)
    if (rec && rec.salt && rec.hash) {
      this.salt = rec.salt
      this.hash = rec.hash
      this.unlocked = false
    } else {
      this.unlocked = true
    }
  }

  get enabled(): boolean {
    return this.hash !== null
  }

  get locked(): boolean {
    return this.enabled && !this.unlocked
  }

  status(): { enabled: boolean; locked: boolean } {
    return { enabled: this.enabled, locked: this.locked }
  }

  private derive(passphrase: string, salt: string): Promise<string> {
    return new Promise((resolve, reject) => scrypt(passphrase, salt, 64, (error, key) => {
      if (error) reject(error)
      else resolve(key.toString('hex'))
    }))
  }

  private runStateWrite<T>(op: () => Promise<T>): Promise<T> {
    this.stateWriteBusy = true
    let result: Promise<T>
    try {
      result = Promise.resolve(op())
    } catch (error) {
      result = Promise.reject(error)
    }
    const finish = (): void => {
      const next = this.stateWriteQueue.shift()
      if (next) {
        next()
        return
      }
      this.stateWriteBusy = false
    }
    void result.then(finish, finish)
    return result
  }

  private enqueueStateWrite<T>(op: () => Promise<T>): Promise<T> {
    if (!this.stateWriteBusy) return this.runStateWrite(op)
    return new Promise<T>((resolve, reject) => {
      this.stateWriteQueue.push(() => {
        this.runStateWrite(op).then(resolve, reject)
      })
    })
  }

  private async verify(passphrase: string): Promise<boolean> {
    if (!this.hash || this.settingPassphrase || Date.now() < this.nextAttempt) return false
    const key = createHash('sha256').update(passphrase).digest('hex')
    while (this.verifyInFlight) {
      if (this.verifyInFlight.key === key) return this.verifyInFlight.promise
      // Different passphrase: wait for the active derivation to settle, then
      // re-check the throttle/state (and any newly started verification)
      // before running our own.
      await this.verifyInFlight.promise.catch(() => false)
      if (!this.hash || this.settingPassphrase || Date.now() < this.nextAttempt) return false
    }
    if (!this.hash || this.settingPassphrase || Date.now() < this.nextAttempt) return false
    const hash = this.hash, salt = this.salt, epoch = this.lockEpoch
    const promise = (async () => {
      const candidate = Buffer.from(await this.derive(passphrase, salt), 'hex')
      const stored = Buffer.from(hash, 'hex')
      const unchanged = this.lockEpoch === epoch && this.hash === hash
      const valid = unchanged && candidate.length === stored.length && timingSafeEqual(candidate, stored)
      if (valid) {
        this.failures = 0
        this.nextAttempt = 0
        this.unlocked = true
      } else if (unchanged) {
        this.nextAttempt = Date.now() + Math.min(30_000, 500 * 2 ** Math.min(this.failures++, 6))
      }
      // A lock()/passphrase change during the derivation is not a wrong
      // password: return false without counting a failure or throttling.
      return valid
    })()
    this.verifyInFlight = { key, promise }
    try {
      return await promise
    } finally {
      if (this.verifyInFlight?.promise === promise) this.verifyInFlight = undefined
    }
  }

  /** Enables (or changes) the master passphrase. The caller just succeeded in
   *  setting it, so the app stays unlocked for this session.
   *  While the lock is on but the app is locked, refuse: changing the
   *  passphrase from a locked state would let anyone at the desk replace it
   *  with their own and walk straight in — the same threat `reset()` guards
   *  against, which is why that one requires the passphrase too. */
  async setPassphrase(passphrase: string): Promise<void> {
    if (!passphrase) throw new Error('passphrase-empty')
    if (this.enabled && !this.unlocked) throw new Error('app-locked')
    if (this.settingPassphrase || this.setPassphrasePending) throw new Error('app-locked')
    this.setPassphrasePending = true
    // Capture the lock epoch at request time: a lock() while the queued
    // operation waits or derives must leave the new passphrase locked.
    const epoch = this.lockEpoch
    return this.enqueueStateWrite(async () => {
      this.setPassphrasePending = false
      this.settingPassphrase = true
      try {
        while (this.verifyInFlight) {
          await this.verifyInFlight.promise.catch(() => false)
        }
        const salt = randomBytes(16).toString('hex')
        const hash = await this.derive(passphrase, salt)
        await this.settings.set(KEY, { salt, hash })
        this.salt = salt
        this.hash = hash
        this.unlocked = this.lockEpoch === epoch
        this.failures = 0
        this.nextAttempt = 0
      } finally { this.settingPassphrase = false }
    })
  }

  /** Verifies the current passphrase, then removes the lock record. */
  async disable(passphrase: string): Promise<boolean> {
    return this.forget(passphrase)
  }

  /** Attempts to unlock with the passphrase. Returns true on success. */
  async unlock(passphrase: string): Promise<boolean> {
    const epoch = this.lockEpoch
    if (!(await this.verify(passphrase))) return false
    // A lock() while the derivation was finishing (or while this call waited
    // on another in-flight derivation) supersedes this attempt. verify() may
    // have flipped `unlocked` when it completed after that lock, so restore it.
    if (this.lockEpoch !== epoch) {
      this.unlocked = false
      return false
    }
    this.unlocked = true
    return true
  }

  /** Locks the app immediately (no-op when no passphrase is set). */
  lock(): void {
    this.lockEpoch++
    if (this.enabled) this.unlocked = false
  }

  /** The "I forgot it" escape hatch: same effect as [disable], kept as its own
   *  entry point because the UI wording and intent differ. Passing the correct
   *  passphrase is still required — a casual user at the desk can't wipe the
   *  lock with one click. (The safeStorage encryption of the secrets file is
   *  unaffected either way: the lock is a gate, not the encryption.) */
  async reset(passphrase: string): Promise<boolean> {
    return this.forget(passphrase)
  }

  /** Drop the lock record after checking the passphrase. */
  private async forget(passphrase: string): Promise<boolean> {
    return this.enqueueStateWrite(async () => {
      const epoch = this.lockEpoch
      // Capture before verify(): verify() sets unlocked = true on success, so
      // reading it afterwards and restoring on a failed settings write left the
      // app half-unlocked (hash restored, unlocked still true) despite the error.
      const unlockedBefore = this.unlocked
      if (!(await this.verify(passphrase))) return false
      if (this.lockEpoch !== epoch) {
        this.unlocked = false
        return false
      }
      // Only drop the record in memory once the write lands: a failed write
      // used to leave the session unlocked with no hash while disk still held
      // the lock record — and the caller only saw an error.
      const hashBefore = this.hash
      const saltBefore = this.salt
      this.hash = null
      this.salt = ''
      this.unlocked = true
      try {
        await this.settings.set(KEY, undefined)
      } catch (e) {
        this.hash = hashBefore
        this.salt = saltBefore
        this.unlocked = unlockedBefore
        throw e
      }
      return true
    })
  }
}
