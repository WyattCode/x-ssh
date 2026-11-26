import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Regression cover for the component half of 0956f63: a palette opened by the
 * tab bar "+" / new-tab shortcut must connect a live host in a new tab, while
 * a palette opened by Ctrl+K jumps to the open session.
 *
 * CommandPalette.vue cannot be mounted in this repo's test setup: no jsdom or
 * happy-dom, no @vue/test-utils, and vitest.config.ts loads no @vitejs/plugin-vue
 * (a .vue import would not even transform), and adding a dependency is out. So —
 * the same trade focusTrapCoverage.test.ts makes — this is a source scan: it
 * pins the exact call sites and the two branch expressions, so reverting to
 * "always jump to the live pane" fails here. What it cannot do is run them; the
 * store half runs in stores/paletteNewTab.test.ts.
 */

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (rel: string): string => readFileSync(join(here, rel), 'utf8')

/** Comments removed: a commented-out old line must not satisfy a check (the
 *  trap focusTrapCoverage.test.ts documents), and neither may the fix survive
 *  only inside a comment. */
function withoutComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/** Whitespace collapsed, semicolons dropped: reformatting alone cannot break a pin. */
const norm = (s: string): string => s.replace(/\s+/g, ' ').replace(/;/g, '').trim()

/** The body of a top-level `function name(...)` up to the next top-level
 *  declaration, so an expression must live in the right function to pass. */
function fnBody(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`)
  expect(start, `${name}() no longer exists in this file`).toBeGreaterThanOrEqual(0)
  const rest = src.slice(start)
  const next = rest.search(/\n(?:async )?function |\nwatch\(|\nconst [a-zA-Z]|\n<\/script>/)
  return norm(next > 0 ? rest.slice(0, next) : rest)
}

describe('palette new-tab wiring (0956f63)', () => {
  it('activate() goes straight to activateHost in new-tab mode, skipping switchTo', () => {
    const body = fnBody(withoutComments(read('CommandPalette.vue')), 'activate')
    expect(
      body,
      'a new-tab-mode open must not pre-empt the connect with the jump-to-live-pane'
    ).toContain('if (newTabMode.value || !switchTo(item.host.id)) activateHost(item.host)')
    expect(body, 'the unconditional jump-to-live-pane is back').not.toContain('if (!switchTo(item.host.id))')
  })

  it('enterVerb() reads a live host as connect-new, not switch, in new-tab mode', () => {
    const body = fnBody(withoutComments(read('CommandPalette.vue')), 'enterVerb')
    expect(
      body,
      'without the newTabMode guard the verb shows 切换/当前标签 where 连接 belongs'
    ).toContain('item.live && !newTabMode.value ? livePane(item.host.id) : null')
  })

  it('the flag is adopted and cleared when the palette opens (consumed on open)', () => {
    const src = withoutComments(read('CommandPalette.vue'))
    expect(norm(src), 'newTabMode must be per-component state, reset at mount').toContain(
      'const newTabMode = ref(false)'
    )
    const at = src.indexOf('newTabMode.value = store.paletteNewTab')
    expect(at, 'the open watch no longer seeds newTabMode from the store').toBeGreaterThanOrEqual(0)
    expect(
      norm(src.slice(at, at + 90)),
      'the store copy must be cleared right after reading it, or the mode leaks into the next Ctrl+K'
    ).toContain('newTabMode.value = store.paletteNewTab store.paletteNewTab = false')
  })

  it('the store action behind both entry points sets the flag and opens', () => {
    const src = norm(withoutComments(read('../stores/sessions.ts')))
    const at = src.indexOf('openNewTabPalette(): void {')
    expect(at, 'openNewTabPalette() is gone from the store').toBeGreaterThanOrEqual(0)
    const body = src.slice(at, src.indexOf('}', at))
    expect(body).toContain('this.paletteNewTab = true')
    expect(body).toContain('this.togglePalette(true)')
  })

  it('the tab bar "+" and the newTab shortcut open the new-tab palette', () => {
    const tab = norm(withoutComments(read('TabBar.vue')))
    expect(tab).toContain('@click="store.openNewTabPalette()"')
    expect(tab, 'the plus button fell back to a plain palette open').not.toContain('togglePalette(true)')

    const app = norm(withoutComments(read('../App.vue')))
    expect(app).toContain('newTab: () => store.openNewTabPalette()')
    expect(app, 'the newTab shortcut fell back to a plain palette open').not.toContain(
      'newTab: () => store.togglePalette'
    )
  })

  it('the Ctrl+K handlers still open the plain palette', () => {
    // Behaviour 3's entry point: Ctrl+K must not gain the new-tab flag.
    // (Which the opened palette then honours is covered by the branch above
    // plus stores/paletteNewTab.test.ts's "Ctrl+K opens without new-tab mode".)
    const app = norm(withoutComments(read('../App.vue')))
    expect(app).toContain('palette: () => store.togglePalette()')
    expect(app).toContain('palette2: () => store.togglePalette()')
  })
})
