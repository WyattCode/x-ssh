import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

/**
 * Regression cover for 0956f63: the tab bar's "+" and the new-tab shortcut open
 * the command palette, where Enter on an already-connected host jumped to the
 * existing tab — so a second tab for that host could never be opened. The store
 * now carries a one-shot `paletteNewTab` flag that splits the behaviour: Ctrl+K
 * keeps jumping, "+" / new-tab means "connect even if it is live".
 *
 * This file covers the store half at runtime (the flag's lifecycle). The branch
 * itself lives inside CommandPalette.vue, which cannot be mounted here (no DOM
 * environment, no @vue/test-utils, vitest.config.ts compiles no .vue files and
 * no dependency may be added), so it is pinned by a source scan instead — see
 * components/paletteNewTabWiring.test.ts.
 */

// sessions.ts pulls in lib/i18n.ts, which touches window.api and
// document.documentElement while it is being imported. Vitest runs under
// environment 'node' (vitest.config.ts), so stand up the preload surface
// before importing, the way lib/shortcuts.test.ts does for window.api.
// The pool=singleFork setting reuses one process for every test file, so the
// original descriptors are restored in afterAll: a fake window must not leak
// into whichever file runs next.
const saved = new Map<string, PropertyDescriptor | undefined>()
function stubGlobal(name: string, value: unknown): void {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}

stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => 'zh', set: async () => ({ ok: true }) }
  }
})
stubGlobal('document', { documentElement: { lang: '' } })
stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })

// Imported after the stubs: a static import would be hoisted above them.
const { useSessions } = await import('./sessions')
const { translate } = await import('../lib/i18n')

afterAll(() => {
  for (const [name, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete (globalThis as unknown as Record<string, unknown>)[name]
  }
})

describe('sessions: the palette new-tab flag', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('starts closed and not in new-tab mode', () => {
    const s = useSessions()
    expect(s.paletteOpen).toBe(false)
    expect(s.paletteNewTab).toBe(false)
  })

  it('openNewTabPalette opens the palette in new-tab mode', () => {
    // Exactly what the tab bar "+" and the newTab shortcut now call.
    const s = useSessions()
    s.openNewTabPalette()
    expect(s.paletteOpen).toBe(true)
    expect(s.paletteNewTab, 'the flag the palette reads to keep live hosts on the connect path').toBe(true)
  })

  it('Ctrl+K (togglePalette(true)) opens without new-tab mode', () => {
    // Ctrl+K keeps the old behaviour: Enter on a live host jumps to it.
    const s = useSessions()
    s.togglePalette(true)
    expect(s.paletteOpen).toBe(true)
    expect(s.paletteNewTab).toBe(false)
  })

  it('a bare togglePalette() never turns new-tab mode on either', () => {
    const s = useSessions()
    s.togglePalette()
    expect(s.paletteOpen).toBe(true)
    expect(s.paletteNewTab).toBe(false)
    s.togglePalette()
    expect(s.paletteOpen).toBe(false)
  })

  it('does not leak into the next Ctrl+K after a new-tab open was consumed', () => {
    const s = useSessions()
    s.openNewTabPalette()
    // The watch on paletteOpen in CommandPalette.vue copies the flag into its
    // own newTabMode and clears the store copy immediately ("Consumed on open"
    // in sessions.ts). That step lives in the component; the wiring test pins
    // it — mirrored here so the sequence below is the real one.
    s.paletteNewTab = false
    s.togglePalette(false) // Esc closes the palette
    s.togglePalette(true) // next Ctrl+K
    expect(s.paletteOpen).toBe(true)
    expect(s.paletteNewTab, 'the next Ctrl+K is jump-to-session mode again').toBe(false)
  })

  it('the new-tab shortcut over an already-open palette leaves no flag behind', () => {
    // Ctrl+K, then the new-tab shortcut while the palette is up: the palette's
    // open watch does not fire again, so a flag set here would never be consumed
    // and the next Ctrl+K would silently open duplicates instead of jumping.
    const s = useSessions()
    s.togglePalette(true)
    s.openNewTabPalette()
    expect(s.paletteOpen).toBe(true)
    expect(s.paletteNewTab).toBe(false)
    s.togglePalette(false)
    s.togglePalette(true)
    expect(s.paletteNewTab).toBe(false)
  })

  it('closing the palette drops a new-tab request that was never consumed', () => {
    const s = useSessions()
    s.openNewTabPalette()
    s.togglePalette(false)
    expect(s.paletteNewTab).toBe(false)
  })

  it('the two paths the flag picks between show different verbs', () => {
    // enterVerb() falls through to pal.connect when newTabMode skips the
    // live-pane lookup, and to pal.switch when it does not. If the two ever
    // read the same, the mode is invisible to the user while every line of
    // code stays correct.
    expect(translate('zh', 'pal.connect')).toBe('连接')
    expect(translate('zh', 'pal.switch')).toBe('切换')
    expect(translate('en', 'pal.connect')).toBe('Connect')
    expect(translate('en', 'pal.switch')).toBe('Switch')
  })
})
