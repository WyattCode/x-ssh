/** Minimal structural view of an xterm buffer, so this stays unit-testable. */
export interface BufferLineLike {
  isWrapped?: boolean
  translateToString(trimRight?: boolean): string
}

export interface TerminalBufferLike {
  length: number
  getLine(y: number): BufferLineLike | undefined
}

/**
 * Plain text of the whole scrollback + viewport, rebuilding logical lines that
 * xterm soft-wrapped (continuation rows are joined back without a newline).
 * Trailing blank rows (the empty screen below the prompt) are dropped.
 */
export function terminalBufferText(buffer: TerminalBufferLike): string {
  const lines: string[] = []
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    // xterm's trimRight removes only NULL fill cells, not real spaces, so a
    // wrapped row keeps spaces before the soft wrap while wide-char wraps do
    // not gain a spurious space from the empty trailing cell.
    const text = line.translateToString(true)
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text
    else lines.push(text)
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}
