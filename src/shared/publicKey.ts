/** Accept exactly one OpenSSH public-key line; comments are data, never shell code. */
export function validatePublicKey(value: string): string {
  const line = value.trim()
  if (/[\r\n\0]/.test(line)) throw new Error('invalid-key')
  // OpenSSH accepts any whitespace between the algorithm and the base64 blob
  // (tabs and multiple spaces are common in authorized_keys exports).
  const m = /^(\S+)\s+([A-Za-z0-9+/]+={0,2})(?:\s+([^\r\n\0]*))?$/.exec(line)
  if (!m) throw new Error('invalid-key')
  const type = m[1]
  // Include certificates and the legacy DSA type so existing key libraries
  // can be imported; the wire format still has to be valid base64.
  const known =
    /^(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256))(?:(?:-cert-v01)?@openssh\.com)?$/
  if (!known.test(type)) throw new Error('invalid-key')
  // Normalize the type/blob separator: keysRevoke matches `type blob` with
  // index($0,k) in authorized_keys, so tabs or repeated spaces would make a
  // published key impossible to revoke.
  const comment = m[3]?.trim()
  return comment ? `${type} ${m[2]} ${comment}` : `${type} ${m[2]}`
}

export function publishKeyCommand(value: string): string {
  const line = validatePublicKey(value).replace(/'/g, "'\\''")
  return `umask 077; mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '%s\\n' '${line}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`
}
