import { describe, expect, it } from 'vitest'
import { buildSshConfig, quoteConfigValue } from './sshConfigExport'
import { parseSshConfig } from '../main/sshConfigParse'
import type { Host } from './types'

function host(over: Partial<Host>): Host {
  return {
    id: 'h1',
    label: 'web',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    auth: 'password',
    ...over
  } as Host
}

/** One `Host <alias>` block per host, in order. */
const hostLines = (cfg: string): string[] => cfg.split('\n').filter((l) => l.startsWith('Host '))

describe('buildSshConfig', () => {
  it('gives duplicate labels distinct aliases', () => {
    const cfg = buildSshConfig([
      host({ id: 'a', label: 'web', host: '10.0.0.1' }),
      host({ id: 'b', label: 'web', host: '10.0.0.2' })
    ])
    expect(hostLines(cfg)).toEqual(['Host web', 'Host web-2'])
  })

  it('points ProxyJump at the alias of the right host, not the first duplicate', () => {
    const cfg = buildSshConfig([
      host({ id: 'a', label: 'web', host: '10.0.0.1' }),
      host({ id: 'b', label: 'web', host: '10.0.0.2' }),
      host({ id: 'c', label: 'db', host: '10.0.0.3', jumpHostId: 'b' })
    ])
    // The bug: `ProxyJump web` resolved to 10.0.0.1 in OpenSSH.
    expect(cfg).toContain('ProxyJump web-2')
  })

  it('round-trips quoted usernames and key paths through the parser', () => {
    const cfg = buildSshConfig([
      host({ username: 'John Smith', auth: 'key', keyPath: 'C:\\Users\\John Smith\\.ssh\\id_rsa' })
    ])
    const [h] = parseSshConfig(cfg)
    expect(h.user).toBe('John Smith')
    expect(h.identityFile).toBe('C:\\Users\\John Smith\\.ssh\\id_rsa')
  })

  it('quotes values that contain spaces', () => {
    const cfg = buildSshConfig([
      host({ username: 'John Smith', keyPath: 'C:\\Users\\John Smith\\.ssh\\id_rsa', auth: 'key' })
    ])
    expect(cfg).toContain('User "John Smith"')
    // Inside double quotes OpenSSH treats `\\` as an escape: a single backslash
    // would be eaten (`C:\Users` → `C:Users`) and a trailing one would swallow
    // the closing quote. Backslashes must be doubled.
    expect(cfg).toContain('IdentityFile "C:\\\\Users\\\\John Smith\\\\.ssh\\\\id_rsa"')
  })

  it('quotes values ending in a backslash without breaking the config', () => {
    expect(quoteConfigValue('C:\\Users\\John Smith\\')).toBe('"C:\\\\Users\\\\John Smith\\\\"')
  })

  it('strips quotes and backslashes from aliases so Host lines stay parseable', () => {
    const cfg = buildSshConfig([
      host({ id: 'a', label: "Bob's server" }),
      host({ id: 'b', label: 'web"' }),
      host({ id: 'c', label: 'web' })
    ])
    for (const l of hostLines(cfg)) expect(l).not.toMatch(/["'\\]/)
    // 3 distinct aliases, none normalized to the same token by ssh.
    expect(new Set(hostLines(cfg)).size).toBe(3)
  })

  it('omits an empty User instead of emitting a syntax error', () => {
    const cfg = buildSshConfig([host({ username: '' })])
    expect(cfg).not.toContain('User')
    expect(cfg).toContain('HostName 10.0.0.1')
  })

  it('never lets a newline in group start a new directive', () => {
    const cfg = buildSshConfig([host({ group: 'prod\nProxyCommand evil' })])
    // A real directive, not the text inside a comment.
    const live = cfg.split('\n').filter((l) => /^\s*ProxyCommand\b/.test(l))
    expect(live).toEqual([])
    expect(cfg).toContain('# group: prod ProxyCommand evil')
  })

  it('strips glob characters from an alias', () => {
    const cfg = buildSshConfig([host({ label: '*' }), host({ id: 'b', label: '!bad' })])
    const lines = hostLines(cfg)
    expect(lines[0]).not.toContain('*')
    expect(lines[1]).not.toContain('!')
  })

  it('falls back to user@host when the label is empty, and to host when both are', () => {
    expect(buildSshConfig([host({ label: '', username: 'root' })])).toContain('Host root@10.0.0.1')
    expect(buildSshConfig([host({ label: '', username: '' })])).toContain('Host 10.0.0.1')
  })

  it('exports per-host keepalive and connect timeout overrides', () => {
    const cfg = buildSshConfig([host({ keepaliveSec: 0, connectTimeoutSec: 45 })])
    expect(cfg).toContain('ServerAliveInterval 0')
    expect(cfg).toContain('ConnectTimeout 45')
  })

  it('exports local, remote and dynamic forwards', () => {
    const cfg = buildSshConfig([
      host({
        portForwards: [
          { mode: 'local', localPort: 8080, remoteHost: 'db.local', remotePort: 5432 },
          { mode: 'local', localPort: 9000, remoteHost: '', remotePort: 80 },
          { mode: 'remote', localPort: 7000, remoteHost: '127.0.0.1', remotePort: 22 },
          { mode: 'dynamic', localPort: 1080, remoteHost: '', remotePort: 0 }
        ]
      })
    ])
    expect(cfg).toContain('\tLocalForward 8080 db.local:5432')
    expect(cfg).toContain('\tLocalForward 9000 127.0.0.1:80')
    expect(cfg).toContain('\tRemoteForward 7000 127.0.0.1:22')
    expect(cfg).toContain('\tDynamicForward 1080')
  })

  it('brackets IPv6 forward endpoints and skips invalid rules', () => {
    const cfg = buildSshConfig([
      host({
        portForwards: [
          { mode: 'local', localPort: 8080, remoteHost: '2001:db8::1', remotePort: 80 },
          { mode: 'local', localPort: 0, remoteHost: 'x', remotePort: 80 },
          { mode: 'local', localPort: 8081, remoteHost: 'bad host', remotePort: 80 },
          { mode: 'local', localPort: 8082, remoteHost: 'ok', remotePort: 70000 }
        ]
      })
    ])
    expect(cfg).toContain('\tLocalForward 8080 [2001:db8::1]:80')
    expect(cfg).not.toContain('LocalForward 0 ')
    expect(cfg).not.toContain('bad host')
    expect(cfg).not.toContain('LocalForward 8082')
  })

  it('quotes forward endpoints containing quotes and skips backslashes', () => {
    const cfg = buildSshConfig([
      host({
        portForwards: [
          { mode: 'local', localPort: 8080, remoteHost: 'foo"bar', remotePort: 80 },
          { mode: 'local', localPort: 8081, remoteHost: 'foo\\bar', remotePort: 80 }
        ]
      })
    ])
    expect(cfg).toContain('\tLocalForward 8080 "foo\\"bar:80"')
    expect(cfg).not.toContain('LocalForward 8081')
  })

  it('round-trips quoted forward endpoints through the parser', () => {
    const cfg = buildSshConfig([
      host({
        portForwards: [{ mode: 'local', localPort: 8080, remoteHost: 'foo"bar', remotePort: 80 }]
      })
    ])
    const [h] = parseSshConfig(cfg)
    expect(h.forwards).toEqual([{ mode: 'local', localPort: 8080, remoteHost: 'foo"bar', remotePort: 80 }])
  })

  it('round-trips all forward modes through the OpenSSH parser', () => {
    const cfg = buildSshConfig([
      host({
        portForwards: [
          { mode: 'local', localPort: 8080, remoteHost: 'db.local', remotePort: 5432 },
          { mode: 'remote', localPort: 7000, remoteHost: '10.0.0.9', remotePort: 22 },
          { mode: 'dynamic', localPort: 1080, remoteHost: '', remotePort: 0 }
        ]
      })
    ])
    const [h] = parseSshConfig(cfg)
    expect(h.forwards).toEqual([
      { mode: 'local', localPort: 8080, remoteHost: 'db.local', remotePort: 5432 },
      { mode: 'remote', localPort: 7000, remoteHost: '10.0.0.9', remotePort: 22 },
      { mode: 'dynamic', localPort: 1080, remoteHost: '', remotePort: 0 }
    ])
  })

  it('writes HostName/Port always, and never a stored password', () => {
    const cfg = buildSshConfig([host({ port: 2222 })])
    expect(cfg).toContain('HostName 10.0.0.1')
    expect(cfg).toContain('Port 2222')
    expect(cfg.toLowerCase()).not.toContain('password ')
  })
})

describe('quoteConfigValue', () => {
  it('leaves a plain token alone', () => {
    expect(quoteConfigValue('root')).toBe('root')
  })

  it('quotes spaces and escapes an embedded quote', () => {
    expect(quoteConfigValue('a b')).toBe('"a b"')
    expect(quoteConfigValue('a"b')).toBe('"a\\"b"')
  })

  it('collapses newlines rather than emitting two directives', () => {
    expect(quoteConfigValue('a\nb')).toBe('"a b"')
  })

  it('returns empty for blank input so the caller can skip the line', () => {
    expect(quoteConfigValue('   ')).toBe('')
  })
})
