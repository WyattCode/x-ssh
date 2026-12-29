import { it, expect } from 'vitest'
import { validatePublicKey, publishKeyCommand } from './publicKey'
it('B22 rejects multiline public keys and quotes shell metacharacters as data', () => {
  expect(() => validatePublicKey('ssh-ed25519 AAAA\nXSSH\ntouch /tmp/pwn')).toThrow('invalid-key')
  expect(() => validatePublicKey('ssh-ed25519 !bad')).toThrow('invalid-key')
  const key = 'ssh-ed25519 AAAA comment\u0027;touch /tmp/pwn'
  expect(publishKeyCommand(key)).not.toContain('<<')
  expect(publishKeyCommand(key)).toContain("printf '%s\\n'")
})
it('F7 accepts tabs/multiple spaces, certificates and ssh-dss while rejecting bad types', () => {
  const blob = 'AAAA'
  expect(validatePublicKey(`ssh-ed25519\t${blob} comment`)).toContain('ssh-ed25519')
  expect(validatePublicKey(`ssh-rsa    ${blob}`)).toContain('ssh-rsa')
  expect(validatePublicKey(`ssh-ed25519-cert-v01@openssh.com ${blob}`)).toContain('cert-v01')
  expect(validatePublicKey(`ssh-dss ${blob}`)).toContain('ssh-dss')
  expect(() => validatePublicKey(`not-a-key ${blob}`)).toThrow('invalid-key')
  expect(() => validatePublicKey('ssh-ed25519')).toThrow('invalid-key')
  // Not a multiple of 4: never valid base64.
  expect(() => validatePublicKey('ssh-ed25519 A')).toThrow('invalid-key')
  expect(() => validatePublicKey('ssh-ed25519 AAAAA')).toThrow('invalid-key')
  expect(validatePublicKey(`ssh-ed25519\t${blob}   comment`)).toBe(`ssh-ed25519 ${blob} comment`)
})
