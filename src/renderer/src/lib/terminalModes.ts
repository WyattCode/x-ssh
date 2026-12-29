import type { Terminal } from '@xterm/xterm'

/**
 * Terminal modes captured when a TerminalView unmounts.
 *
 * A pane split / unsplit changes the pane tree's shape, which tears down and
 * remounts the TerminalView for a live session. The new instance gets the
 * retained output replayed by main (`ssh.attach`), but that tail is capped
 * (256 KiB, trimmed from the head) — the sequences that switched the terminal
 * into the alternate screen, enabled bracketed paste or application cursor
 * keys may be gone, leaving tmux / vim / Codex input broken after a split.
 *
 * The unmounting terminal knows its real state, so it saves a short preamble
 * that the next instance prepends to the replay.
 */
const preambles = new Map<string, string>()
const MAX_SAVED = 64

/** The escape sequences that re-assert the modes `t` currently has. */
export function terminalModePreamble(t: Terminal): string {
  let s = ''
  if (t.buffer.active.type === 'alternate') s += '\x1b[?1049h'
  const m = t.modes
  if (m.applicationCursorKeysMode) s += '\x1b[?1h'
  if (m.applicationKeypadMode) s += '\x1b[?66h'
  if (m.bracketedPasteMode) s += '\x1b[?2004h'
  if (m.sendFocusMode) s += '\x1b[?1004h'
  return s
}

export function saveTerminalModes(sessionId: string, t: Terminal): void {
  const p = terminalModePreamble(t)
  if (!p) {
    preambles.delete(sessionId)
    return
  }
  preambles.delete(sessionId)
  preambles.set(sessionId, p)
  if (preambles.size > MAX_SAVED) {
    const oldest = preambles.keys().next().value
    if (oldest !== undefined) preambles.delete(oldest)
  }
}

/** The saved preamble for `sessionId` (consumed: one replay only). */
export function takeTerminalModes(sessionId: string): string | undefined {
  const p = preambles.get(sessionId)
  preambles.delete(sessionId)
  return p
}
