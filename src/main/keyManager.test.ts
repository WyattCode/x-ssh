import { describe, it, expect } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import {
  buildKeygenOptions,
  DEFAULT_ECDSA_BITS,
  DEFAULT_RSA_BITS,
  KEYGEN_PASSPHRASE_CIPHER,
  KeyManager,
  MAX_KEYGEN_VERIFY_ATTEMPTS,
  keyPairRoundTrips,
  parseKeygenInfo,
  type Ssh2Keygen
} from './keyManager'

describe('parseKeygenInfo', () => {
  it('takes the algorithm from the trailing (TYPE) token, not the comment', () => {
    // Real `ssh-keygen -lf` output: field 3 is the comment (here the key's
    // own x-ssh-<id>), which used to be reported as the key type.
    expect(
      parseKeygenInfo(
        '256 SHA256:dVvRaO1U3w+Syx2InA4cT1VPAcwuBbvDwMmeOUsDq0U x-ssh-abcd1234 (ED25519)\n'
      )
    ).toEqual({
      fingerprint: 'SHA256:dVvRaO1U3w+Syx2InA4cT1VPAcwuBbvDwMmeOUsDq0U',
      type: 'ssh-ed25519'
    })
    expect(parseKeygenInfo('2048 SHA256:abc user@host (RSA)')?.type).toBe('ssh-rsa')
    expect(parseKeygenInfo('256 SHA256:abc key (ED25519-SK)')?.type).toBe(
      'sk-ssh-ed25519@openssh.com'
    )
    // ECDSA's curve is not in the -lf token; callers fall back to the .pub file.
    expect(parseKeygenInfo('256 SHA256:abc key (ECDSA)')?.type).toBeUndefined()
    expect(parseKeygenInfo('garbage')).toBeUndefined()
  })
})

// Preventive hardening for the ssh2@1.17.0 keygen bug (see keyPairRoundTrips):
// ~1/256 of generated ed25519 keys serialize with a truncated public blob that
// ssh2's own parseKey rejects. generate() must regenerate such candidates and
// must NEVER write one out. The real bug is too rare for a unit test to wait
// for, so these tests inject a fake keygen that fails parseKey a fixed number
// of times. testHostKey.ts:genTestHostKey() works around the same bug on the
// test side; this file covers the production-side guard.

/** A synthetic "wire blob" the fake pair and its fake parsed key share. */
const FAKE_WIRE = Buffer.from([0x00, 0x00, 0x33, 0x00, 0x0a, 0x73, 0x73, 0x68]) // leading 0x00s on purpose

function fakeKeygen(parseFailures: number): {
  keygen: Ssh2Keygen
  calls: { generate: number; parse: number; passphrases: Array<string | undefined> }
} {
  const calls = { generate: 0, parse: 0, passphrases: [] as Array<string | undefined> }
  let seq = 0
  return {
    calls,
    keygen: {
      generateKeyPair: async (_type, options) => {
        calls.generate++
        seq++
        return {
          private: `FAKE-PRIVATE-${seq}`,
          public: `ssh-ed25519 ${FAKE_WIRE.toString('base64')} ${options.comment}`
        }
      },
      parseKey: (_key, passphrase) => {
        calls.parse++
        calls.passphrases.push(passphrase)
        if (calls.parse <= parseFailures) return new Error('Malformed OpenSSH private key')
        return { getPublicSSH: () => FAKE_WIRE }
      }
    }
  }
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'xssh-keymgr-'))
}

describe('KeyManager.generate — parseKey round-trip retry (ssh2@1.17 keygen bug)', () => {
  it('first parseKey attempts fail → regenerates and returns a usable key', async () => {
    const dir = await tempDir()
    try {
      const fake = fakeKeygen(3)
      const mgr = new KeyManager(dir, fake.keygen)
      const key = await mgr.generate({ name: 'retry-key' })
      // 3 rejected candidates + 1 accepted: each rejected one triggered a fresh generate.
      expect(fake.calls.parse).toBe(4)
      expect(fake.calls.generate).toBe(4)
      // The written key is the 4th (surviving) candidate, not a rejected one.
      const priv = join(dir, 'keys', key.id)
      expect(await readFile(priv, 'utf8')).toBe('FAKE-PRIVATE-4')
      expect(await readFile(`${priv}.pub`, 'utf8')).toContain(FAKE_WIRE.toString('base64'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('public blob mismatch (parseKey OK but getPublicSSH differs) also retries', async () => {
    const dir = await tempDir()
    try {
      let seq = 0
      const calls = { generate: 0, parse: 0 }
      const keygen: Ssh2Keygen = {
        generateKeyPair: async (_t, o) => {
          calls.generate++
          seq++
          return {
            private: `FAKE-PRIVATE-${seq}`,
            public: `ssh-ed25519 ${FAKE_WIRE.toString('base64')} ${o.comment}`
          }
        },
        parseKey: () => {
          calls.parse++
          // Candidate 1: parses fine but its wire blob differs from the .pub line.
          if (calls.parse === 1) return { getPublicSSH: () => Buffer.from([1, 2, 3]) }
          return { getPublicSSH: () => FAKE_WIRE }
        }
      }
      const key = await new KeyManager(dir, keygen).generate({ name: 'mismatch' })
      expect(calls.parse).toBe(2)
      expect(calls.generate).toBe(2)
      const priv = join(dir, 'keys', key.id)
      expect(await readFile(priv, 'utf8')).toBe('FAKE-PRIVATE-2')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('every attempt fails → throws keygen-failed with context, writes nothing, caps at the bound', async () => {
    const dir = await tempDir()
    try {
      const fake = fakeKeygen(MAX_KEYGEN_VERIFY_ATTEMPTS + 10)
      const mgr = new KeyManager(dir, fake.keygen)
      const err = await mgr.generate({ name: 'never' }).then(
        () => null,
        (e: unknown) => e as Error & { cause?: Error }
      )
      expect(err).not.toBeNull()
      // Stable UI marker is exactly 'keygen-failed' (renderer maps it to a
      // localized message); the retry context rides along in cause.
      expect(err!.message).toBe('keygen-failed')
      expect(String(err!.cause?.message)).toContain(String(MAX_KEYGEN_VERIFY_ATTEMPTS))
      expect(String(err!.cause?.message)).toMatch(/round-trip/i)
      expect(String(err!.cause?.message)).toMatch(/attempt 64: .*Malformed OpenSSH private key/)
      // Hard cap: exactly the bound, no infinite loop, one parse per candidate.
      expect(fake.calls.generate).toBe(MAX_KEYGEN_VERIFY_ATTEMPTS)
      expect(fake.calls.parse).toBe(MAX_KEYGEN_VERIFY_ATTEMPTS)
      // Nothing was written — no silently-degraded key in the library.
      expect(await readdir(join(dir, 'keys'))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('passphrase is forwarded to parseKey for the round-trip check', async () => {
    const dir = await tempDir()
    try {
      const fake = fakeKeygen(0)
      await new KeyManager(dir, fake.keygen).generate({ name: 'enc', passphrase: 'pw123' })
      expect(fake.calls.passphrases).toEqual(['pw123'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('keyPairRoundTrips — direct checks against real ssh2', () => {
  it('accepts a freshly generated real key pair (ed25519)', () => {
    const real: Ssh2Keygen = {
      generateKeyPair: async () => {
        throw new Error('not used')
      },
      parseKey: (key, passphrase) => ssh2.utils.parseKey(key, passphrase)
    }
    // ssh2@1.17.0 keygen emits a corrupt public blob for ~1/256 ed25519 keys
    // (the bug KeyManager.generate retries around), so draw a few candidates and
    // assert the accept path on one that is actually a valid pair.
    let verdict: { ok: true } | { ok: false; why: string } | undefined
    for (let attempt = 0; attempt < 16 && verdict?.ok !== true; attempt++) {
      const kp = ssh2.utils.generateKeyPairSync('ed25519', { comment: 'x-ssh-test' })
      verdict = keyPairRoundTrips(real, kp)
    }
    expect(verdict).toEqual({ ok: true })
  })

  it('rejects a pair whose private key is unparseable / blob-mismatched', () => {
    const real: Ssh2Keygen = {
      generateKeyPair: async () => ({ private: '', public: '' }),
      parseKey: () => new Error('Malformed OpenSSH private key')
    }
    const bad = keyPairRoundTrips(real, {
      private: 'x',
      public: `ssh-ed25519 ${FAKE_WIRE.toString('base64')} c`
    })
    expect(bad.ok).toBe(false)
    expect((bad as { ok: false; why: string }).why).toMatch(/Malformed/)
  })
})

describe('KeyManager.generate — real ssh2 end to end', () => {
  it('default seam (no injection) produces a key that survives parseKey and matches its .pub blob', async () => {
    const dir = await tempDir()
    try {
      const key = await new KeyManager(dir).generate({ name: 'real' })
      const priv = join(dir, 'keys', key.id)
      const privText = await readFile(priv, 'utf8')
      const parsed = ssh2.utils.parseKey(privText)
      expect(parsed instanceof Error).toBe(false)
      const pubText = await readFile(`${priv}.pub`, 'utf8')
      const blob = Buffer.from(pubText.trim().split(/\s+/)[1], 'base64')
      expect((parsed as { getPublicSSH(): Buffer }).getPublicSSH().equals(blob)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ssh2@1.17.0 broke two more keygen paths that KeyManager used to call
// correctly: (A) a passphrase without an explicit cipher throws
// 'Missing cipher name' (keygen.js convertKeys:380-381) — every in-app
// "generate with passphrase" died; (B) rsa/ecdsa without `bits` throw raw
// TypeErrors (keygen.js makeArgs:34-44) and the key-generation UI never
// sends bits — every non-ed25519 generation died. Both are fixed by
// buildKeygenOptions() in the main process before ssh2 is called.

describe('buildKeygenOptions — ssh2@1.17 cipher/bits contract (unit)', () => {
  it('no passphrase → options carry only `comment` (pre-fix behavior preserved)', () => {
    expect(buildKeygenOptions('ed25519', {}, 'c1')).toEqual({ comment: 'c1' })
    // An empty string meant "no passphrase" before and still means that now.
    expect(Object.keys(buildKeygenOptions('ed25519', { passphrase: '' }, 'c'))).toEqual(['comment'])
  })

  it('passphrase is always paired with the chosen cipher', () => {
    // The constant is pinned literally so a silent cipher swap trips this test.
    expect(KEYGEN_PASSPHRASE_CIPHER).toBe('aes256-gcm@openssh.com')
    expect(buildKeygenOptions('ed25519', { passphrase: 'pw' }, 'c')).toEqual({
      comment: 'c',
      passphrase: 'pw',
      cipher: 'aes256-gcm@openssh.com'
    })
  })

  it('omitted bits fall back to the safe defaults (RSA 3072, ECDSA 256); ed25519 ignores bits', () => {
    expect(DEFAULT_RSA_BITS).toBe(3072)
    expect(DEFAULT_ECDSA_BITS).toBe(256)
    expect(buildKeygenOptions('rsa', {}, 'c')).toEqual({ comment: 'c', bits: 3072 })
    expect(buildKeygenOptions('ecdsa', {}, 'c')).toEqual({ comment: 'c', bits: 256 })
    // ed25519 key size is fixed; ssh2 ignores bits and we never send them.
    expect('bits' in buildKeygenOptions('ed25519', { bits: 1234 }, 'c')).toBe(false)
  })

  it('valid explicit bits pass through unchanged', () => {
    expect(buildKeygenOptions('rsa', { bits: 2048 }, 'c').bits).toBe(2048) // min bound
    expect(buildKeygenOptions('rsa', { bits: 4096 }, 'c').bits).toBe(4096)
    expect(buildKeygenOptions('ecdsa', { bits: 384 }, 'c').bits).toBe(384)
    expect(buildKeygenOptions('ecdsa', { bits: 521 }, 'c').bits).toBe(521)
  })

  it('invalid bits → stable invalid-bits marker with a readable cause (no raw ssh2 error)', () => {
    const cases: Array<[type: 'rsa' | 'ecdsa', bits: unknown, want: RegExp]> = [
      ['rsa', 1024, /2048/], // too small for ssh2, must be rejected by us
      ['rsa', 2047, /2048/],
      ['rsa', 16385, /16384/], // beyond ssh2's own ceiling
      ['rsa', '4096', /whole number/], // non-numeric (IPC can carry strings)
      ['rsa', 2048.5, /whole number/],
      ['ecdsa', 300, /256\/384\/521/], // not a curve ssh2 knows
      ['ecdsa', 128, /256\/384\/521/]
    ]
    for (const [type, bits, want] of cases) {
      let caught: (Error & { cause?: Error }) | null = null
      try {
        buildKeygenOptions(type, { bits }, 'c')
      } catch (e) {
        caught = e as Error & { cause?: Error }
      }
      expect(caught, `${type} bits=${String(bits)} must be rejected`).not.toBeNull()
      // Stable marker for the UI (KeyErrorCode 'invalid-bits'); detail in cause.
      expect(caught!.message).toBe('invalid-bits')
      expect(caught!.cause).toBeInstanceOf(Error)
      expect(String(caught!.cause?.message)).toMatch(want)
    }
  })
})

/** Fake keygen that records the exact options KeyManager hands to ssh2. */
function capturingKeygen(): {
  keygen: Ssh2Keygen
  generateOpts: Array<{ bits?: number; passphrase?: string; cipher?: string; comment: string }>
  parsePassphrases: Array<string | undefined>
} {
  const generateOpts: Array<{ bits?: number; passphrase?: string; cipher?: string; comment: string }> = []
  const parsePassphrases: Array<string | undefined> = []
  let seq = 0
  return {
    generateOpts,
    parsePassphrases,
    keygen: {
      generateKeyPair: async (_type, options) => {
        generateOpts.push(options)
        seq++
        return {
          private: `FAKE-PRIVATE-${seq}`,
          public: `ssh-ed25519 ${FAKE_WIRE.toString('base64')} ${options.comment}`
        }
      },
      parseKey: (_key, passphrase) => {
        parsePassphrases.push(passphrase)
        return { getPublicSSH: () => FAKE_WIRE }
      }
    }
  }
}

describe('KeyManager.generate — cipher/bits through the Ssh2Keygen seam', () => {
  it('① passphrase path forwards passphrase AND cipher down to ssh2', async () => {
    const dir = await tempDir()
    try {
      const cap = capturingKeygen()
      await new KeyManager(dir, cap.keygen).generate({ name: 'pw', passphrase: 'pw123' })
      expect(cap.generateOpts).toHaveLength(1)
      expect(cap.generateOpts[0]).toMatchObject({
        passphrase: 'pw123',
        cipher: KEYGEN_PASSPHRASE_CIPHER
      })
      // The round-trip check keeps receiving the passphrase too.
      expect(cap.parsePassphrases).toEqual(['pw123'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('② no passphrase → ssh2 receives neither passphrase nor cipher', async () => {
    const dir = await tempDir()
    try {
      const cap = capturingKeygen()
      await new KeyManager(dir, cap.keygen).generate({ name: 'plain' })
      expect(cap.generateOpts).toHaveLength(1)
      expect(Object.keys(cap.generateOpts[0]).sort()).toEqual(['comment'])
      expect(cap.parsePassphrases).toEqual([undefined])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('③ rsa/ecdsa without bits are generated with the defaults and written out', async () => {
    const dir = await tempDir()
    try {
      const cap = capturingKeygen()
      const mgr = new KeyManager(dir, cap.keygen)
      const rsa = await mgr.generate({ name: 'r', type: 'rsa' })
      const ec = await mgr.generate({ name: 'e', type: 'ecdsa' })
      expect(cap.generateOpts[0].bits).toBe(3072)
      expect(cap.generateOpts[1].bits).toBe(256)
      // Both pairs actually landed in the library.
      expect(await readFile(join(dir, 'keys', rsa.id), 'utf8')).toBe('FAKE-PRIVATE-1')
      expect(await readFile(join(dir, 'keys', ec.id), 'utf8')).toBe('FAKE-PRIVATE-2')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('④ bad bits reject with invalid-bits before any keygen call, writing nothing', async () => {
    const dir = await tempDir()
    try {
      const cap = capturingKeygen()
      const mgr = new KeyManager(dir, cap.keygen)
      for (const [type, bits] of [
        ['rsa', 1024],
        ['rsa', '4096'],
        ['ecdsa', 300]
      ] as Array<[string, unknown]>) {
        const err = await mgr.generate({ name: 'x', type, bits: bits as number }).then(
          () => null,
          (e: unknown) => e as Error & { cause?: Error }
        )
        expect(err, `${type} bits=${String(bits)} must be rejected`).not.toBeNull()
        expect(err!.message).toBe('invalid-bits')
        expect(String(err!.cause?.message)).toMatch(/2048|whole number|256\/384\/521/)
      }
      // Rejection happened in the main-process wrapper — ssh2 was never called.
      expect(cap.generateOpts).toHaveLength(0)
      expect(await readdir(join(dir, 'keys'))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('KeyManager.generate — real ssh2 end to end (passphrase + defaults)', () => {
  it('⑤ passphrase-encrypted key: generated, stored, read back, parseKey decrypts it', async () => {
    const dir = await tempDir()
    try {
      const passphrase = 's3cret-pw!'
      const key = await new KeyManager(dir).generate({ name: 'e2e-enc', passphrase })
      const priv = join(dir, 'keys', key.id)
      const privText = await readFile(priv, 'utf8')
      // The file really is encrypted: parsing without the passphrase fails.
      expect(ssh2.utils.parseKey(privText) instanceof Error).toBe(true)
      const parsed = ssh2.utils.parseKey(privText, passphrase)
      expect(parsed instanceof Error).toBe(false)
      const pubText = await readFile(`${priv}.pub`, 'utf8')
      const blob = Buffer.from(pubText.trim().split(/\s+/)[1], 'base64')
      expect((parsed as { getPublicSSH(): Buffer }).getPublicSSH().equals(blob)).toBe(true)
      // OpenSSH itself must read the file (the app shells out to ssh-keygen
      // for fingerprints/public extraction, and users take these keys to ssh).
      const probe = spawnSync('ssh-keygen', ['-H'], { encoding: 'utf8' })
      if (!probe.error) {
        const out = execFileSync('ssh-keygen', ['-y', '-P', passphrase, '-f', priv], {
          encoding: 'utf8'
        })
        expect(out.trim().split(/\s+/)[0]).toBe('ssh-ed25519')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rsa with no bits (default 3072) generates for real and round-trips', async () => {
    const dir = await tempDir()
    try {
      const key = await new KeyManager(dir).generate({ name: 'e2e-rsa', type: 'rsa' })
      const priv = join(dir, 'keys', key.id)
      const parsed = ssh2.utils.parseKey(await readFile(priv, 'utf8'))
      expect(parsed instanceof Error).toBe(false)
      const pubText = await readFile(`${priv}.pub`, 'utf8')
      expect(pubText.trim().split(/\s+/)[0]).toBe('ssh-rsa')
      const blob = Buffer.from(pubText.trim().split(/\s+/)[1], 'base64')
      expect((parsed as { getPublicSSH(): Buffer }).getPublicSSH().equals(blob)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses dot/sidecar ids so remove cannot delete .labels.json', async () => {
    const dir = await tempDir()
    try {
      const km = new KeyManager(dir)
      await km.list()
      const labels = join(dir, 'keys', '.labels.json')
      await writeFile(labels, '{}')
      await expect(km.remove('.labels.json')).rejects.toThrow('bad-id')
      await expect(km.remove('..')).rejects.toThrow('bad-id')
      await expect(km.publicKey('.labels.json')).rejects.toThrow('bad-id')
      expect(await readFile(labels, 'utf8')).toBe('{}')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ecdsa with no bits (default P-256) generates for real and reports nistp256', async () => {
    const dir = await tempDir()
    try {
      const key = await new KeyManager(dir).generate({ name: 'e2e-ec', type: 'ecdsa' })
      const priv = join(dir, 'keys', key.id)
      const parsed = ssh2.utils.parseKey(await readFile(priv, 'utf8'))
      expect(parsed instanceof Error).toBe(false)
      const pubText = await readFile(`${priv}.pub`, 'utf8')
      expect(pubText.trim().split(/\s+/)[0]).toBe('ecdsa-sha2-nistp256')
      const blob = Buffer.from(pubText.trim().split(/\s+/)[1], 'base64')
      expect((parsed as { getPublicSSH(): Buffer }).getPublicSSH().equals(blob)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
