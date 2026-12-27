import { describe, expect, it } from 'vitest'
import { createHash, createHmac } from 'node:crypto'
import { parseKnownHosts } from './knownHostsImport'

const blob = Buffer.from('ssh-ed25519 test-key-blob', 'utf8')
const b64 = blob.toString('base64')
const fp = createHash('sha256').update(blob).digest('hex')

function hashed(host: string, salt = Buffer.from('0123456789abcdef')): string {
  const mac = createHmac('sha1', salt).update(host).digest('base64').replace(/=+$/, '')
  const saltB64 = salt.toString('base64').replace(/=+$/, '')
  return `|1|${saltB64}|${mac}`
}

describe('parseKnownHosts', () => {
  it('imports plain host and [host]:port entries with sha256 hex fingerprints', () => {
    const r = parseKnownHosts(
      [
        `web.example.com ssh-ed25519 ${b64} comment`,
        `[git.example.com]:2222 ssh-ed25519 ${b64}`,
        `host1,host2 ssh-ed25519 ${b64}`
      ].join('\n')
    )
    expect(r.hosts).toBe(4)
    expect(r.keys).toBe(4)
    expect(r.entries).toEqual(
      expect.arrayContaining([
        { host: 'web.example.com', port: 22, fingerprints: [fp] },
        { host: 'git.example.com', port: 2222, fingerprints: [fp] },
        { host: 'host1', port: 22, fingerprints: [fp] },
        { host: 'host2', port: 22, fingerprints: [fp] }
      ])
    )
    expect(r.skippedInvalid + r.skippedMarkers + r.skippedHashed + r.skippedPatterns).toBe(0)
  })

  it('matches hashed entries against saved hosts only, including non-default ports', () => {
    const r = parseKnownHosts(
      [
        `${hashed('box.lan')} ssh-ed25519 ${b64}`,
        `${hashed('[git.lan]:2222')} ssh-ed25519 ${b64}`,
        `${hashed('unknown.lan')} ssh-ed25519 ${b64}`
      ].join('\n'),
      [
        { host: 'box.lan', port: 22 },
        { host: 'git.lan', port: 2222 }
      ]
    )
    expect(r.entries).toEqual(
      expect.arrayContaining([
        { host: 'box.lan', port: 22, fingerprints: [fp] },
        { host: 'git.lan', port: 2222, fingerprints: [fp] }
      ])
    )
    expect(r.hosts).toBe(2)
    expect(r.skippedHashed).toBe(1)

    const explicitPort = parseKnownHosts(
      `${hashed('[box.lan]:22')} ssh-ed25519 ${b64}`,
      [{ host: 'box.lan', port: 22 }]
    )
    expect(explicitPort.entries).toEqual([{ host: 'box.lan', port: 22, fingerprints: [fp] }])
  })

  it('skips cert-authority/revoked markers, wildcards and malformed lines', () => {
    const r = parseKnownHosts(
      [
        '# comment',
        `@cert-authority *.example.com ssh-ed25519 ${b64}`,
        `@revoked bad.example.com ssh-ed25519 ${b64}`,
        `*.wild.example.com ssh-ed25519 ${b64}`,
        `!neg.example.com ssh-ed25519 ${b64}`,
        'not enough fields',
        `bad-key-type ${b64}`,
        `host.example.com ssh-ed25519 !!!not-base64!!!`,
        `[bad]:99999 ssh-ed25519 ${b64}`,
        `good.example.com ssh-ed25519 ${b64}`
      ].join('\n')
    )
    expect(r.entries).toEqual([{ host: 'good.example.com', port: 22, fingerprints: [fp] }])
    expect(r.skippedMarkers).toBe(2)
    expect(r.skippedPatterns).toBe(2)
    expect(r.skippedInvalid).toBe(4)
  })

  it('matches hashed entries for saved hosts with uppercase letters', () => {
    const r = parseKnownHosts(`${hashed('box.lan')} ssh-ed25519 ${b64}`, [
      { host: 'Box.LAN', port: 22 }
    ])
    expect(r.entries).toEqual([{ host: 'Box.LAN', port: 22, fingerprints: [fp] }])
  })

  it('never imports a key blob that also appears on a @revoked line', () => {
    const revokedBlob = Buffer.from('revoked-key-blob', 'utf8')
    const revokedB64 = revokedBlob.toString('base64')
    const revokedFp = createHash('sha256').update(revokedBlob).digest('hex')
    const r = parseKnownHosts(
      [
        `@revoked * ssh-ed25519 ${revokedB64}`,
        `host.example.com ssh-ed25519 ${revokedB64}`,
        `good.example.com ssh-ed25519 ${b64}`
      ].join('\n')
    )
    expect(r.entries).toEqual([{ host: 'good.example.com', port: 22, fingerprints: [fp] }])
    expect(r.entries[0].fingerprints).not.toContain(revokedFp)
    expect(r.skippedMarkers).toBe(1)
  })

  it('skips the whole line when any host token is negated', () => {
    const r = parseKnownHosts(
      [
        `good.example.com,!*.example.com ssh-ed25519 ${b64}`,
        `*.example.com,!bad.example.com ssh-ed25519 ${b64}`,
        `plain.example.com ssh-ed25519 ${b64}`
      ].join('\n')
    )
    expect(r.entries).toEqual([{ host: 'plain.example.com', port: 22, fingerprints: [fp] }])
    expect(r.skippedPatterns).toBe(2)
  })

  it('merges multiple keys for the same host without duplicate fingerprints', () => {
    const blob2 = Buffer.from('second-key', 'utf8')
    const b642 = blob2.toString('base64')
    const fp2 = createHash('sha256').update(blob2).digest('hex')
    const r = parseKnownHosts(
      [
        `host ssh-ed25519 ${b64}`,
        `host ssh-ed25519 ${b642}`,
        `host ssh-ed25519 ${b64}`
      ].join('\n')
    )
    expect(r.hosts).toBe(1)
    expect(r.keys).toBe(2)
    expect(r.entries[0].fingerprints).toEqual([fp, fp2])
  })

  it('counts a malformed multi-token host line once', () => {
    const r = parseKnownHosts(`[bad]:99999,[bad2]:99999 ssh-ed25519 ${b64}`)
    expect(r.skippedInvalid).toBe(1)
    expect(r.hosts).toBe(0)
  })
})
