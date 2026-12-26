import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Source-level pins for the live input broadcast UI wiring. The repo's Vitest
 * setup runs in Node (no DOM, no @vue/test-utils, no plugin-vue), so Vue files
 * cannot be mounted; the pure routing rules are covered in
 * lib/broadcast.test.ts and the store in stores/broadcastInput.test.ts. These
 * pins catch a revert of the wiring that would silently disable the feature.
 */

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (rel: string): string => readFileSync(join(here, rel), 'utf8')
const withoutComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
const norm = (s: string): string => s.replace(/\s+/g, ' ').replace(/;/g, '').trim()

describe('live input broadcast wiring', () => {
  it('TerminalView routes input through the broadcast-aware store action', () => {
    const src = norm(withoutComments(read('TerminalView.vue')))
    expect(src).toContain('const userInput = isBroadcastInputEvent(eventType)')
    expect(src).toContain('store.sendInput(props.sessionId, data, userInput)')
    expect(src).not.toContain('window.api.ssh.input(props.sessionId, data')
  })

  it('imeBridge passes the DOM event type through and tags timer-driven DEL as user input', () => {
    const src = norm(withoutComments(read('../lib/imeBridge.ts')))
    expect(src).toContain('rawSend(data, eventType)')
    expect(src).toContain("send(bracketMultiline(out, term.modes.bracketedPasteMode), 'ime')")
    expect(src).toContain("const sendEvent = eventType ?? (data === DEL ? 'ime' : undefined)")
  })

  it('the status bar and palette only offer broadcast with two connected panes', () => {
    const status = norm(withoutComments(read('StatusBar.vue')))
    expect(status).toContain('tabConnected >= 2 || tab?.broadcastInput')
    expect(status).toContain('@click="store.toggleBroadcastInput()"')
    const palette = norm(withoutComments(read('CommandPalette.vue')))
    expect(palette).toContain(
      'store.active.broadcastInput || connectedSessionIds(store.active.panes).length >= 2'
    )
  })

  it('the shortcut and App handler toggle broadcast on the active tab', () => {
    const app = norm(withoutComments(read('../App.vue')))
    expect(app).toContain('broadcast: () => { if (onTerm) store.toggleBroadcastInput() }')
    const shortcuts = norm(withoutComments(read('../lib/shortcuts.ts')))
    expect(shortcuts).toContain("broadcast: 'Mod+Shift+B'")
  })
})
