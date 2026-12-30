import { formatTransferError } from './transferFormat'
import { mainErrorText } from './mainError'

type Translate = (key: string, vars?: Record<string, string | number>) => string

/** Codes with a fixed wording, independent of which operation failed. */
const SFTP_ERROR_KEYS: Record<string, string> = {
  'session-missing': 'sfp.sessionMissing',
  'session-gone': 'sfp.sessionGone',
  'remote-timeout': 'sfp.remoteTimeout',
  'unsafe-filename': 'sfp.unsafeFilename',
  'extract-failed': 'sfp.extractFail',
  'sync-list-failed': 'sfp.syncListFailed',
  'window-not-ready': 'app.windowNotReady',
  'path-invalid': 'sfp.pathInvalid',
  'file-too-large': 'sfp.fileTooLarge',
  'pack-failed': 'sfp.packFail',
  'nothing-to-pack': 'sfp.packEmpty'
}

/**
 * Turn a machine error code from the main process into UI text.
 *
 * Main reports SFTP failures as stable codes rather than prose so the renderer
 * can localize them; anything it does not recognize is already user-facing
 * (friendlyError) and is passed through, with the caller's fallback key used
 * only when there is no message at all.
 *
 * This lived inline in SftpDrawer.vue, where it was reachable only through the
 * component and therefore untestable — the kind of mapping that rots quietly
 * when a code is added to main and forgotten here.
 */
export function sftpErrorText(
  err: string | undefined,
  fallbackKey: string,
  t: Translate
): string {
  if (err) {
    // friendlyError wraps markers with a colon (delete-failed:3 / files-failed:2) into
    // `raw-error:…`: strip the prefix before matching markers.
    const raw = err.startsWith('raw-error:') ? err.slice('raw-error:'.length) : err
    // `raw-error:` / `raw-error:   `: mainErrorText would return undefined/whitespace; say "unknown".
    if (!raw.trim()) return t('err.unknown')
    const fixed = SFTP_ERROR_KEYS[raw]
    if (fixed) return t(fixed)

    // "delete-failed:3" — some of the batch failed; 3 is the count.
    const del = /^delete-failed:(\d+)$/.exec(raw)
    if (del) return t('sfp.deletePartial', { n: Number(del[1]) })

    // Transfer markers (files-failed:N / checksum-mismatch:N / sync-items-failed:N) carry
    // their own wording (see transferFormat).
    if (
      raw.startsWith('files-failed:') ||
      raw.startsWith('checksum-mismatch:') ||
      raw.startsWith('sync-items-failed:')
    ) {
      return formatTransferError(raw, t)
    }

    // Codes from friendlyError (fs-permission, conn-reset, …) and the tagged
    // raw-error:<text> carry. Before this, an unrecognized fs error reached an
    // English UI as Chinese prose written by the main process.
    const mapped = mainErrorText(raw, t)
    if (mapped) return mapped

    return raw
  }
  return t(fallbackKey)
}