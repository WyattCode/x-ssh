// Live input broadcast (per tab): when enabled, keyboard/paste input typed in
// one pane is sent to every connected pane of that tab. Terminal-generated
// reports (cursor position, device attributes, mouse/focus reports) must never
// be broadcast — they answer a query from that pane's own remote and would
// corrupt the other shells.

export interface BroadcastPane {
  status: string
  sshSessionId?: string
}

/** Event types xterm's onData carries for genuine user input. The IME bridge
 *  tags committed IME text as `ime`; automatic replies have no DOM event
 *  (`undefined`) or a non-input event such as `mousedown`/`focus`. */
export function isBroadcastInputEvent(eventType: string | undefined): boolean {
  return (
    eventType === 'keydown' ||
    eventType === 'keypress' ||
    eventType === 'paste' ||
    eventType === 'drop' ||
    eventType === 'input' ||
    eventType === 'ime' ||
    eventType === 'compositionend'
  )
}

/** Live ssh session ids in a tab, in pane order. */
export function connectedSessionIds(panes: readonly BroadcastPane[]): string[] {
  const ids: string[] = []
  for (const p of panes) {
    if (p.status === 'connected' && p.sshSessionId) ids.push(p.sshSessionId)
  }
  return ids
}

/** Where one input chunk should go. With broadcast off (or a terminal report),
 *  only the originating pane. With broadcast on, every connected pane — but
 *  only when the originating session is one of them and at least two are live;
 *  otherwise the input still reaches its own shell. */
export function broadcastInputTargets(
  panes: readonly BroadcastPane[],
  originSessionId: string,
  broadcast: boolean,
  userInput: boolean
): string[] {
  if (!broadcast || !userInput) return [originSessionId]
  const ids = connectedSessionIds(panes)
  return ids.includes(originSessionId) && ids.length > 1 ? ids : [originSessionId]
}
