import { validatePublicKey } from '../shared/publicKey'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
// Default import, not `import { utils }`: this file is bundled as ESM and ssh2
// is CommonJS. Node's named-export detection (cjs-module-lexer) finds `Client`
// but not `utils`, so a named import compiles fine and then throws at startup
// with "Named export 'utils' not found". The default export is module.exports,
// which always has it.
import ssh2 from 'ssh2'
import type { ManagedKey } from '../shared/types'
import { isPrivateKey, sanitizeKeyName, shouldSkipKeyFile } from '../shared/fsUtils'
import { parseJson, readDurable, writeDurable } from './durableFile'

const execFileAsync = promisify(execFile)

/** `ssh-keygen -lf`'s parenthesised algorithm token → public-key algorithm name. */
const SSH_KEYGEN_TYPE_NAMES: Record<string, string> = {
  ED25519: 'ssh-ed25519',
  RSA: 'ssh-rsa',
  DSA: 'ssh-dss',
  'ED25519-SK': 'sk-ssh-ed25519@openssh.com',
  'ECDSA-SK': 'sk-ecdsa-sha2-nistp256@openssh.com'
}

/**
 * Parses `ssh-keygen -lf` output: `<bits> <fingerprint> <comment> (<TYPE>)`.
 * Field 3 is the comment (`x-ssh-<id>`, `user@host`) — NOT the algorithm, which
 * is the trailing parenthesised token. Reporting the comment as `type` put it
 * in HostEditor's key chip and PublishKeyDialog's picker.
 */
export function parseKeygenInfo(stdout: string): { fingerprint?: string; type?: string } | undefined {
  const m = stdout.trim().match(/^(\d+) (\S+) (.*?)\(([^()]+)\)\s*$/)
  if (!m) return undefined
  return { fingerprint: m[2], type: SSH_KEYGEN_TYPE_NAMES[m[4].trim().toUpperCase()] }
}

/**
 * Injectable seam around the two ssh2 keygen entry points `generate()` needs.
 * Production wires ssh2 itself; unit tests inject fakes to drive the
 * round-trip retry loop deterministically (the real ssh2 bug fires on only
 * ~1/256 of generated keys, so a test cannot wait for it).
 */
export interface Ssh2Keygen {
  generateKeyPair(
    type: 'rsa' | 'ecdsa' | 'ed25519',
    options: { bits?: number; passphrase?: string; cipher?: string; comment: string }
  ): Promise<{ private: string; public: string }>
  parseKey(
    key: string,
    passphrase?: string
  ): { getPublicSSH?: () => Buffer } | Error
}

const defaultSsh2Keygen: Ssh2Keygen = {
  generateKeyPair: (type, options) =>
    new Promise((resolve, reject) =>
      ssh2.utils.generateKeyPair(type, options, (error, result) =>
        error ? reject(error) : resolve(result)
      )
    ),
  parseKey: (key, passphrase) => ssh2.utils.parseKey(key, passphrase)
}

/**
 * Cap on generate-and-verify attempts. The ssh2@1.17.0 keygen bug is
 * per-call random (~1/256 observed), so the loop converges immediately: 64
 * consecutive failures with an independent per-call failure rate is
 * (1/256)^64 ≈ 10^-154 — if it ever happens, something is systematically
 * broken, and we must fail loudly instead of looping forever.
 */
export const MAX_KEYGEN_VERIFY_ATTEMPTS = 64

/**
 * Cipher used for passphrase-encrypted keys in the OpenSSH "new" format.
 *
 * ssh2@1.17.0 no longer picks one for you: `convertKeys()` throws
 * `Error('Missing cipher name')` whenever `opts.passphrase` is set and
 * `opts.cipher` is undefined (ssh2/lib/keygen.js:380-381), so a passphrase
 * request that does not name a cipher fails 100%. The name must be a key of
 * ssh2's CIPHER_INFO table (keygen.js:20,258).
 *
 * Chosen: `aes256-gcm@openssh.com` because
 *  - it is AEAD (AES-256-GCM): authenticated at rest — tampering is detected
 *    on decrypt, and there is no padding oracle / ciphertext-stitching
 *    surface, unlike the CBC rows and (unauthenticated) CTR rows;
 *  - ssh2's keygen actually implements the AEAD serialization path for it
 *    (its CIPHER_INFO row supplies keyLen 32 / ivLen 12 / authLen 16 to the
 *    createCipheriv + getAuthTag branch in keygen.js:483-493). Note the
 *    counter-intuitive part of the selection: OpenSSH's *own* default for
 *    new-format keys, `chacha20-poly1305@openssh.com`, cannot be produced
 *    by ssh2@1.17.0 keygen at all — CIPHER_INFO gives it ivLen 0 and Node's
 *    createCipheriv rejects the empty IV ('Invalid initialization vector',
 *    probed live);
 *  - both readers in this app agree on it: ssh2's `parseKey(private,
 *    passphrase)` decrypts it (used by the round-trip check and by ssh2
 *    connections), and the system `ssh-keygen` reads the resulting file
 *    (`-y -P … -f`, probed against OpenSSH_10.5p1). OpenSSH ≥ 6.5 knows
 *    this cipher name for private keys, so keys stay usable with OpenSSH.
 *
 * Probe (ssh2@1.17.0, this repo's node_modules): gcm/ctr/cbc all round-trip
 * through both readers; AES-256-GCM is the strongest of that set. If a
 * future ssh2 ever drops the gcm row, `aes256-ctr` is the known-good
 * fallback (matches ssh-keygen's own default serialization cipher).
 */
export const KEYGEN_PASSPHRASE_CIPHER = 'aes256-gcm@openssh.com'

/**
 * Default RSA modulus size when the caller supplies none. ssh2@1.17.0 makes
 * bits mandatory for RSA — `makeArgs()` throws `TypeError('RSA bits must be
 * an integer')` on undefined (keygen.js:34-35) — and the key-generation UI
 * sends no bits field, so without a default here every RSA request dies.
 * 3072 is `ssh-keygen -t rsa`'s own default since OpenSSH 7.0 (~128-bit
 * security), so in-app and CLI keys are equivalent.
 */
export const DEFAULT_RSA_BITS = 3072
/** ssh2 happily generates RSA 1024 (only rejects <=0 / >16384, probed). The
 *  guard has to be ours: NIST SP 800-57 disallows <2048-bit RSA. */
export const MIN_RSA_BITS = 2048
/** Hard ceiling from ssh2 keygen.js:36-37 (RangeError beyond it); rejecting
 *  here turns that raw RangeError into our readable 'invalid-bits' marker. */
export const MAX_RSA_BITS = 16384
/** Default ECDSA curve when bits are omitted. ssh2 accepts exactly
 *  256/384/521 (prime256v1/secp384r1/secp521r1, keygen.js:46-60). 256 = P-256
 *  = `ssh-keygen -t ecdsa`'s default, ~128-bit security, and the curve with
 *  the widest server support (old OpenSSH builds cap out below P-521). */
export const DEFAULT_ECDSA_BITS = 256
/** The only bit values ssh2 maps to curves (keygen.js:46-57). */
export const ECDSA_ALLOWED_BITS: readonly number[] = [256, 384, 521]

/** Stable marker for bad keygen parameters; details ride in `cause`. */
function invalidBits(detail: string): Error {
  return Object.assign(new Error('invalid-bits'), { cause: new Error(detail) })
}

/**
 * Normalize caller input into safe ssh2 keygen options, in the main process,
 * before ssh2 ever sees them. Two ssh2@1.17.0 contracts get satisfied here:
 *  - bits are mandatory for rsa/ecdsa (raw TypeErrors otherwise, see
 *    DEFAULT_RSA_BITS / DEFAULT_ECDSA_BITS) → fill the default when omitted;
 *  - a passphrase is rejected without a cipher name (see
 *    KEYGEN_PASSPHRASE_CIPHER) → always pair them. No passphrase → neither
 *  key is added, keeping the pre-existing unencrypted behavior byte-identical.
 * Ed25519 ignores `bits` (its key size is fixed) — same as before.
 * Invalid bits (non-integer, out of range) throw the stable 'invalid-bits'
 * marker with a human-readable cause instead of crashing inside ssh2.
 */
export function buildKeygenOptions(
  type: 'rsa' | 'ecdsa' | 'ed25519',
  opts: { bits?: unknown; passphrase?: string },
  comment: string
): { bits?: number; passphrase?: string; cipher?: string; comment: string } {
  const out: { bits?: number; passphrase?: string; cipher?: string; comment: string } = { comment }
  if (type === 'rsa') {
    if (opts.bits === undefined || opts.bits === null) {
      out.bits = DEFAULT_RSA_BITS
    } else if (typeof opts.bits !== 'number' || !Number.isInteger(opts.bits)) {
      throw invalidBits(`RSA bits must be a whole number, got ${JSON.stringify(opts.bits) ?? 'undefined'}`)
    } else if (opts.bits < MIN_RSA_BITS || opts.bits > MAX_RSA_BITS) {
      throw invalidBits(
        `RSA bits must be between ${MIN_RSA_BITS} and ${MAX_RSA_BITS}, got ${opts.bits}`
      )
    } else {
      out.bits = opts.bits
    }
  } else if (type === 'ecdsa') {
    if (opts.bits === undefined || opts.bits === null) {
      out.bits = DEFAULT_ECDSA_BITS
    } else if (typeof opts.bits !== 'number' || !Number.isInteger(opts.bits)) {
      throw invalidBits(
        `ECDSA bits must be a whole number (${ECDSA_ALLOWED_BITS.join('/')}), got ${JSON.stringify(opts.bits) ?? 'undefined'}`
      )
    } else if (!ECDSA_ALLOWED_BITS.includes(opts.bits)) {
      throw invalidBits(`ECDSA bits must be one of ${ECDSA_ALLOWED_BITS.join('/')}, got ${opts.bits}`)
    } else {
      out.bits = opts.bits
    }
  }
  // Truthiness mirrors the previous behavior (`opts.passphrase ? …`): an
  // empty string meant "no passphrase" then and still does.
  if (opts.passphrase) {
    out.passphrase = opts.passphrase
    out.cipher = KEYGEN_PASSPHRASE_CIPHER
  }
  return out
}

/**
 * Round-trip check for a freshly generated pair:
 *   1. `parseKey(private)` (with the passphrase when the key is encrypted)
 *      must return a parsed key, not an Error;
 *   2. the parsed key's `getPublicSSH()` wire blob must equal the base64 blob
 *      on the `public` line, byte for byte.
 *
 * This is the exact failure mode of the ssh2@1.17.0 keygen bug: `parseDERs`
 * strips *all* leading 0x00 bytes off the public key while converting Node's
 * DER output (it only means to drop the DER BIT STRING unused-bits prefix),
 * so ~1/256 of keys are serialized into an OpenSSH private key whose public
 * blob is truncated to 31 bytes — ssh2's own parseKey rejects those with
 * 'Malformed OpenSSH private key' (same bug the test-only
 * `testHostKey.ts:genTestHostKey()` works around; 340 real keys sampled on
 * 1.17.0 produced 2 such rejections). A key that passes here is loadable by
 * ssh2 and by ssh-keygen/OpenSSH alike; a key that fails must never be
 * written out. Verified invariant (340-key sample): for every *valid* pair,
 * getPublicSSH() equals the .pub line blob, so an inequality means the pair
 * is one of the malformed ones.
 */
export function keyPairRoundTrips(
  keygen: Ssh2Keygen,
  pair: { private: string; public: string },
  passphrase?: string
): { ok: true } | { ok: false; why: string } {
  let parsed: ReturnType<Ssh2Keygen['parseKey']>
  try {
    parsed = keygen.parseKey(pair.private, passphrase)
  } catch (e) {
    return { ok: false, why: `parseKey threw: ${String((e as Error)?.message ?? e)}` }
  }
  if (!parsed || parsed instanceof Error) {
    return { ok: false, why: `parseKey: ${parsed instanceof Error ? parsed.message : 'no key returned'}` }
  }
  if (typeof parsed.getPublicSSH !== 'function') {
    return { ok: false, why: 'parsed key has no getPublicSSH()' }
  }
  const parts = pair.public.trim().split(/\s+/)
  const blob = parts.length > 1 ? Buffer.from(parts[1], 'base64') : null
  if (!blob || blob.length === 0) {
    return { ok: false, why: 'public key line has no base64 key blob' }
  }
  let wire: Buffer
  try {
    wire = parsed.getPublicSSH()
  } catch (e) {
    return { ok: false, why: `getPublicSSH threw: ${String((e as Error)?.message ?? e)}` }
  }
  if (!Buffer.isBuffer(wire) || !wire.equals(blob)) {
    return { ok: false, why: 'getPublicSSH() does not match the public key line blob' }
  }
  return { ok: true }
}

/**
 * A small library of user-managed SSH keys, stored under <dir>/keys/<id>.
 * The private key file is copied here (mode 0600) so users can generate a
 * keypair in-app and reuse it across hosts without pointing each host at a
 * separately-managed file. This never decrypts or stores passphrases.
 *
 * Failures the UI can name are thrown with a stable English marker as the
 * message (`'invalid-key'`, `'bad-id'` — see KeyErrorCode in shared/types), so
 * main can hand the renderer a code to translate instead of a hard-coded
 * Chinese string that an English UI would show raw.
 */
export class KeyManager {
  private readonly keysDir: string
  private readonly labelsPath: string
  /** ssh2 keygen seam (defaults to ssh2 itself; tests inject fakes). */
  private readonly keygen: Ssh2Keygen
  /** .labels.json (+.bak) existed but none parsed — do not overwrite with {}. */
  private labelsLoadFailed = false

  constructor(dir: string, keygen: Ssh2Keygen = defaultSsh2Keygen) {
    this.keysDir = join(dir, 'keys')
    // Sidecar of friendly key labels (id → label) so displayed names aren't the
    // auto-generated ids. A dotfile, so KeyManager.list() ignores it.
    this.labelsPath = join(this.keysDir, '.labels.json')
    this.keygen = keygen
  }

  private async ensureDir(): Promise<string> {
    await mkdir(this.keysDir, { recursive: true })
    return this.keysDir
  }

  async list(): Promise<ManagedKey[]> {
    await this.ensureDir()
    const names = await readdir(this.keysDir)
    const labels = await this.readLabels()
    const candidates = names.filter((name) => !shouldSkipKeyFile(name))
    const out: ManagedKey[] = []
    const worker = async (): Promise<void> => {
      for (;;) {
        const n = candidates.shift()
        if (n === undefined) return
        const p = join(this.keysDir, n)
        try {
          if ((await stat(p)).isFile()) out.push(await this.describe(p, n, labels[n]))
        } catch { /* vanished or unreadable */ }
      }
    }
    await Promise.all([worker(), worker()])
    // Newest first; equal mtimes (coarse filesystem timestamps, rapid imports)
    // fall back to id so the parallel workers cannot shuffle the list.
    return out.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || a.id.localeCompare(b.id))
  }

  private async describe(p: string, id: string, label?: string): Promise<ManagedKey> {
    const s = await stat(p)
    const key: ManagedKey = {
      id,
      name: label || id,
      path: p,
      mtime: s.mtimeMs
    }
    // One `ssh-keygen -lf` yields both the fingerprint and the algorithm, so
    // run it together with the passphrase probe (two child processes total
    // instead of three) and parse the line once for both fields.
    const [info, passphraseProtected] = await Promise.all([
      this.describeKey(p),
      this.isPassphraseProtected(p)
    ])
    key.fingerprint = info?.fingerprint
    key.type = info?.type
    key.passphraseProtected = passphraseProtected
    return key
  }

  /** Best-effort { fingerprint, type } from one `ssh-keygen -lf` invocation.
   *  The `.pub` companion, when present, names the exact algorithm (the
   *  `-lf` token only says `ECDSA`, not the curve). */
  private async describeKey(p: string): Promise<{ fingerprint?: string; type?: string } | undefined> {
    try {
      const { stdout } = await this.sshKeygen(['-lf', p])
      const info = parseKeygenInfo(stdout)
      if (!info) return undefined
      return { fingerprint: info.fingerprint, type: (await this.typeFromPub(p)) ?? info.type }
    } catch {
      return undefined
    }
  }

  /** Algorithm name from the `.pub` companion's first field, when present. */
  private async typeFromPub(p: string): Promise<string | undefined> {
    try {
      const first = (await readFile(`${p}.pub`, 'utf8')).trim().split(/\s+/)[0]
      return first && /^(?:ssh-|ecdsa-|sk-)/.test(first) ? first : undefined
    } catch {
      return undefined
    }
  }

  /** Reads the id → friendly-label sidecar (absent when none have been set). */
  private async readLabels(): Promise<Record<string, string>> {
    try {
      const r = await readDurable(this.labelsPath, (buf) => {
        const v = parseJson<unknown>(buf)
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a labels map')
        const out: Record<string, string> = {}
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (typeof val === 'string') out[k] = val
        }
        return out
      })
      if (r.status === 'bad') {
        this.labelsLoadFailed = true
        return {}
      }
      if (r.status === 'missing') {
        this.labelsLoadFailed = false
        return {}
      }
      this.labelsLoadFailed = false
      return r.value
    } catch {
      // Unexpected throw: keep prior flag (do not clear); treat as empty map.
      return {}
    }
  }

  private async writeLabels(labels: Record<string, string>): Promise<void> {
    // A sidecar this launch could not parse must not be replaced blindly.
    //
    // The resolve path deliberately keeps the flag when the file is corrupt
    // (readLabels returns {} and leaves names intact on disk rather than
    // rewriting them away), so writing here would discard every existing
    // friendly name in exchange for the one key just handled.
    if (this.labelsLoadFailed) {
      throw new Error('labels-corrupt')
    }
    // One write, and it must be allowed to fail.
    //
    // This used to write three times in a row: once, then again inside
    // `.catch(() => undefined)` (so a real failure was swallowed and the call
    // reported success), then once more. Three truncating writes of the same
    // content — a crash between any two leaves a half-written file, which is
    // what readLabels' corrupt path then has to recover from. Callers surface
    // the error themselves (keyGenFail / keyImportFail / delete toast).
    //
    // writeDurable, not writeFile: readDurable above already falls back to
    // `<file>.bak`, but a plain writeFile never produced one, so that recovery
    // path could never actually fire. A crash mid-write lost every friendly
    // name with nothing to fall back to.
    await writeDurable(this.labelsPath, JSON.stringify(labels), 0o600)
  }

  /** Whether the labels sidecar failed to parse this session (friendly names at risk). */
  async labelsStatus(): Promise<{ loadFailed: boolean }> {
    await this.readLabels()
    return { loadFailed: this.labelsLoadFailed }
  }

  private async sshKeygen(args: string[]): Promise<{ stdout: string }> {
    return execFileAsync('ssh-keygen', args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }) as unknown as { stdout: string }
  }

  /** Best-effort check whether the private key at `p` is passphrase-protected.
   *  `false` = opens with an empty passphrase (unprotected); `true` = refused
   *  an empty passphrase (likely encrypted); `undefined` = couldn't determine
   *  (e.g. ssh-keygen unavailable or a read error), so callers don't assume.
   *  Only used to surface a security hint in the UI, never to restrict usage. */
  private async isPassphraseProtected(p: string): Promise<boolean | undefined> {
    try {
      await this.sshKeygen(['-y', '-P', '', '-f', p])
      // Successfully printed the public key with an empty passphrase → unprotected.
      return false
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      // A numeric exit code means ssh-keygen actually ran and refused the key,
      // i.e. it is passphrase-protected. ENOENT/EACCES/etc. mean we couldn't
      // even run it, so the protection state is unknown.
      if (code === 'ENOENT' || code === 'EACCES') return undefined
      return true
    }
  }

  /** Generates a new key pair. `type` is the algorithm (default ed25519); a
   *  non-empty passphrase leaves the private key encrypted on disk (with
   *  KEYGEN_PASSPHRASE_CIPHER). Omitted `bits` fall back to the per-type
   *  defaults (RSA 3072, ECDSA P-256); invalid bits reject with 'invalid-bits'. */
  async generate(opts: { name: string; type?: string; passphrase?: string; bits?: number }): Promise<ManagedKey> {
    const dir = await this.ensureDir()
    await this.readLabels()
    if (this.labelsLoadFailed) throw new Error('labels-corrupt')
    const safe = sanitizeKeyName(opts.name)
    const id = `${safe}-${randomUUID().slice(0, 8)}`
    const priv = join(dir, id)
    const requested = (opts.type || 'ed25519').toLowerCase()
    const type: 'rsa' | 'ecdsa' | 'ed25519' =
      requested === 'rsa' || requested === 'ecdsa' ? requested : 'ed25519'
    // Generate in-process. The old code ran `ssh-keygen -N <passphrase>`, which
    // put the passphrase on the command line where /proc/<pid>/cmdline (or WMI
    // on Windows) exposes it to other local users — defeating the very
    // protection the passphrase is for.
    //
    // Parameters are normalized here, in the main process: ssh2@1.17.0 throws
    // raw TypeErrors for missing rsa/ecdsa bits and 'Missing cipher name' for
    // a passphrase without a cipher — none of which the renderer can
    // translate. buildKeygenOptions supplies the per-type defaults and the
    // passphrase cipher, and turns bad bits into the stable 'invalid-bits'
    // marker before any ssh2 call happens.
    const keygenOptions = buildKeygenOptions(type, opts, `x-ssh-${id}`)
    // Every candidate must survive a parseKey/getPublicSSH round-trip before it
    // is written out (see keyPairRoundTrips): ssh2@1.17.0's keygen serializes
    // ~1/256 of ed25519 keys with a truncated public blob, and one bad key in
    // the user's library is permanent until they notice. Regenerating gets a
    // fresh random key, which fixes the random bug; a hard cap turns a
    // systematic failure into a loud one — never a silently-degraded write.
    let pair: { private: string; public: string } | null = null
    let lastVerifyFailure = '(never reached verify)'
    for (let attempt = 1; attempt <= MAX_KEYGEN_VERIFY_ATTEMPTS && pair === null; attempt++) {
      let candidate: { private: string; public: string }
      try {
        candidate = await this.keygen.generateKeyPair(type, keygenOptions)
      } catch (e) {
        // Key generation itself failed: stable marker for the UI, full original
        // error as cause (developer-facing).
        throw Object.assign(new Error('keygen-failed'), { cause: e })
      }
      const verdict = keyPairRoundTrips(this.keygen, candidate, opts.passphrase)
      if (verdict.ok) {
        pair = candidate
      } else {
        lastVerifyFailure = `attempt ${attempt}: ${verdict.why}`
      }
    }
    if (!pair) {
      throw Object.assign(new Error('keygen-failed'), {
        cause: new Error(
          `ssh2.utils.generateKeyPair produced ${MAX_KEYGEN_VERIFY_ATTEMPTS} consecutive ${type} keys that ` +
            `fail the parseKey round-trip (${lastVerifyFailure}); refusing to write a possibly-malformed ` +
            `private key to the key library (ssh2@1.17 keygen bug: parseDERs strips leading 0x00 bytes ` +
            `off the public blob)`
        )
      })
    }
    await this.writePrivateKey(priv, pair.private)
    const pub = `${priv}.pub`
    let pubText: string
    try {
      await writeFile(pub, pair.public.endsWith('\n') ? pair.public : `${pair.public}\n`, {
        mode: 0o644
      })
      pubText = await readFile(pub, 'utf8')
    } catch (e) {
      // The private key is already on disk: clean the half-written pair up so
      // list() does not show a key with no label that generate() reported failed.
      await rm(priv, { force: true }).catch(() => {})
      await rm(pub, { force: true }).catch(() => {})
      throw e
    }
    // Extract type and fingerprint from the public key line; fall back to ssh-keygen -lf.
    let typeOut: string | undefined
    let fp: string | undefined
    const first = pubText.trim().split(/\s+/)[0]
    if (first) typeOut = first
    try {
      const { stdout } = await this.sshKeygen(['-lf', pub])
      fp = stdout.trim().split(/\s+/)[1]
    } catch {
      /* ignore */
    }
    // Remember the friendly label so the UI never shows the auto-generated id.
    // If the sidecar write fails, delete the new keypair — otherwise generate
    // looks successful with the typed name, then list() shows the raw id forever.
    try {
      const labels = await this.readLabels()
      labels[id] = opts.name
      await this.writeLabels(labels)
    } catch (e) {
      await rm(priv, { force: true }).catch(() => {})
      await rm(`${priv}.pub`, { force: true }).catch(() => {})
      throw e
    }
    return this.describe(priv, id, opts.name).then((k) => {
      k.type = typeOut ?? k.type
      k.fingerprint = fp ?? k.fingerprint
      return k
    })
  }

  /** Copies an existing private key file (and its .pub if present) into the
   *  library. Returns the new ManagedKey. */
  async import(srcPath: string): Promise<ManagedKey> {
    const dir = await this.ensureDir()
    await this.readLabels()
    if (this.labelsLoadFailed) throw new Error('labels-corrupt')
    const id = `${sanitizeKeyName(basename(srcPath))}-${randomUUID().slice(0, 8)}`
    const priv = join(dir, id)
    // Cap before reading: a multi-GB file (or a FIFO) must not be pulled into
    // main memory just to be rejected as not-a-key.
    const srcInfo = await stat(srcPath)
    if (!srcInfo.isFile() || srcInfo.size > 1024 * 1024) throw new Error('invalid-key')
    const buf = await readFile(srcPath)
    await this.writePrivateKey(priv, buf)
    const pubSrc = `${srcPath}.pub`
    let pubText: string | undefined
    try {
      pubText = await readFile(pubSrc, 'utf8')
    } catch (error) {
      // A missing companion .pub is allowed only when the public half can still
      // be derived later (unprotected key). Other read errors are real failures,
      // not silently imported keys with no public half.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        await rm(priv, { force: true }).catch(() => {})
        throw error
      }
      // 带口令的私钥没有 .pub 就永远算不出公钥(查看 / 发布都会失败):和下面
      // 「.pub 格式不对」的分支一样直接拒掉,别导进一把永远用不了公钥的密钥。
      try {
        await this.sshKeygen(['-y', '-P', '', '-f', priv])
      } catch {
        await rm(priv, { force: true }).catch(() => {})
        throw new Error('invalid-key')
      }
    }
    if (pubText !== undefined) {
      let pubLine: string | undefined
      try {
        pubLine = validatePublicKey(pubText)
      } catch {
        // Malformed companion .pub: derive the public half from the private
        // key when it is unprotected. A passphrase-protected key cannot be
        // derived here, so fail loudly instead of keeping a key whose public
        // half (publish/revoke) is permanently unavailable.
        try {
          const { stdout } = await this.sshKeygen(['-y', '-P', '', '-f', priv])
          pubLine = validatePublicKey(stdout)
        } catch {
          await rm(priv, { force: true }).catch(() => {})
          await rm(`${priv}.pub`, { force: true }).catch(() => {})
          throw new Error('invalid-key')
        }
      }
      try {
        await writeFile(`${priv}.pub`, pubLine + '\n', { mode: 0o644 })
      } catch (error) {
        await rm(priv, { force: true }).catch(() => {})
        await rm(`${priv}.pub`, { force: true }).catch(() => {})
        throw error
      }
    }
    // Reject a copy without a valid key marker (matches PEM / OpenSSH private keys).
    if (!isPrivateKey(buf)) {
      await rm(priv, { force: true }).catch(() => {})
      await rm(`${priv}.pub`, { force: true }).catch(() => {})
      // Stable marker: main turns this into KeyErrorCode 'invalid-key'.
      throw new Error('invalid-key')
    }
    const label = basename(srcPath).replace(/\.(pem|key|pub)$/i, '')
    try {
      const labels = await this.readLabels()
      labels[id] = label
      await this.writeLabels(labels)
    } catch (e) {
      await rm(priv, { force: true }).catch(() => {})
      await rm(`${priv}.pub`, { force: true }).catch(() => {})
      throw e
    }
    return this.describe(priv, id, label)
  }

  /** 写私钥文件:先写同目录临时文件再 rename —— 写失败(磁盘满等)不会在 keys/ 里
   *  留下半截私钥被 list() 当成一把密钥。 */
  private async writePrivateKey(path: string, data: string | Buffer): Promise<void> {
    // Hidden temp name: shouldSkipKeyFile skips dotfiles, so a crash between the
    // write and the rename never leaves a file list() would show as a key.
    const dir = path.slice(0, path.length - basename(path).length)
    const tmp = `${dir}.${basename(path)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, path)
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {})
      throw e
    }
  }

  /** Returns the public key line for a managed key (from the .pub file, or
   *  derived from an unprotected private key). Used by "publish key to hosts". */
  async publicKey(id: string): Promise<string> {
    await this.ensureDir()
    // Stable marker: main turns this into KeyErrorCode 'bad-id'. Reject hidden
    // sidecar names ('.labels.json'), dot segments and path separators too.
    if (!id || basename(id) !== id || id.startsWith('.') || id.includes('\\')) throw new Error('bad-id')
    const priv = join(this.keysDir, id)
    try {
      return validatePublicKey(await readFile(`${priv}.pub`, 'utf8'))
    } catch {
      // Missing or malformed .pub alongside — derive it, which only works for
      // passphrase-free keys.
      const { stdout } = await this.sshKeygen(['-y', '-P', '', '-f', priv])
      return validatePublicKey(stdout)
    }
  }

  async remove(id: string): Promise<void> {
    await this.ensureDir()
    // Only ever operate inside the key dir: refuse path traversal in the id,
    // since it arrives over IPC from the renderer. Hidden sidecars and dot
    // segments are not keys either.
    if (!id || basename(id) !== id || id.startsWith('.') || id.includes('\\')) throw new Error('bad-id')
    const priv = join(this.keysDir, id)
    await rm(priv, { force: true })
    await rm(`${priv}.pub`, { force: true })
    const labels = await this.readLabels()
    if (id in labels) {
      delete labels[id]
      await this.writeLabels(labels)
    }
  }
}
