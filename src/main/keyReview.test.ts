import { it, expect, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import { KeyManager } from './keyManager'
it('B21 generates asynchronously without invoking synchronous key generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xssh-key-'))
  const sync = vi.spyOn(ssh2.utils, 'generateKeyPairSync')
  try {
    await new KeyManager(dir).generate({ name: 'test' })
    expect(sync).not.toHaveBeenCalled()
  } finally { sync.mockRestore(); await rm(dir, { recursive: true, force: true }) }
})
it('B21 bounds concurrent key descriptions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xssh-keys-'))
  try {
    await mkdir(join(dir, 'keys'))
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeFile(join(dir, 'keys', `${i}`), 'key')))
    const mgr = new KeyManager(dir) as any
    let active = 0, max = 0
    mgr.describe = async () => { max = Math.max(max, ++active); await new Promise(r => setTimeout(r, 5)); active--; return { id: 'a' } }
    await mgr.list()
    expect(max).toBeLessThanOrEqual(2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
it('F13 keeps key list order deterministic for equal mtimes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xssh-keys-order-'))
  try {
    await mkdir(join(dir, 'keys'))
    for (const id of ['z-key', 'a-key', 'm-key']) await writeFile(join(dir, 'keys', id), 'key')
    const mgr = new KeyManager(dir)
    const internals = mgr as unknown as {
      describe(p: string, id: string): Promise<{ id: string; name: string; path: string; mtime: number }>
    }
    internals.describe = async (_p, id) => ({ id, name: id, path: id, mtime: 1000 })
    expect((await mgr.list()).map((k) => k.id)).toEqual(['a-key', 'm-key', 'z-key'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
it('F7 imports a private key with an invalid companion .pub instead of deleting it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xssh-key-pub-'))
  try {
    // Source key comes from KeyManager.generate, not raw ssh2.utils.generateKeyPairSync:
    // ssh2@1.17.0 emits a corrupt public blob for ~1/256 ed25519 keys, which
    // would randomly make this import test fail with invalid-key.
    const generated = await new KeyManager(join(dir, 'gen')).generate({ name: 'src' })
    const privText = await readFile(generated.path, 'utf8')
    const srcDir = join(dir, 'src')
    await mkdir(srcDir)
    const src = join(srcDir, 'id_ed25519')
    await writeFile(src, privText)
    await writeFile(`${src}.pub`, 'not a public key')
    const km = new KeyManager(join(dir, 'lib'))
    const key = await km.import(src)
    const priv = join(dir, 'lib', 'keys', key.id)
    expect(await readFile(priv, 'utf8')).toBe(privText)
    await writeFile(`${priv}.pub`, 'not a public key')
    expect(await km.publicKey(key.id)).toContain('ssh-ed25519')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
it('F7 rejects importing an encrypted key with a malformed .pub', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xssh-key-enc-'))
  try {
    const src = join(dir, 'id_encrypted')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'secret', '-f', src])
    await writeFile(`${src}.pub`, 'not a public key')
    const km = new KeyManager(join(dir, 'lib'))
    await expect(km.import(src)).rejects.toThrow('invalid-key')
    expect(await readdir(join(dir, 'lib', 'keys')).catch(() => [])).toEqual([])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
it('B23 has one stable invalid-private-key rejection', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile('src/main/keyManager.ts', 'utf8')
  expect(source.includes("throw new Error('invalid-private-key')")).toBe(false)
})
