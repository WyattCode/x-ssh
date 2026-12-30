<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, reactive, computed, watch, nextTick } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { SearchAddon } from '@xterm/addon-search'
import { useTheme } from '../composables/theme'
import { useFontSize } from '../composables/fontSize'
import { useConfirm } from '../composables/confirm'
import { useToast } from '../composables/toast'
import { themeFor } from '../lib/terminalThemes'
import { useI18n } from '../lib/i18n'
import { mainErrorOr } from '../lib/mainError'
import { isImeKey } from '../lib/ime'
import { createOsc52Gate, programOwnsTerminal } from '../lib/osc52'
import { TERMINAL_URL_REGEX } from '../lib/terminalLinks'
import { terminalBufferText } from '../lib/terminalBuffer'
import { createReleaseCopy } from '../lib/releaseCopy'
import { patchWebglAddon } from '../lib/webglAtlasPatch'
import { saveTerminalModes, takeTerminalModes } from '../lib/terminalModes'
import { useSessions } from '../stores/sessions'
import {
  DEFAULT_BINDINGS,
  REBINDABLE_ACTIONS,
  chordMatches,
  type RebindableAction
} from '../lib/shortcuts'
import { sanitizePasteText } from '../../../shared/fsUtils'
import { pasteLineCount } from '../lib/pasteLines'
import { isMac } from '../composables/platform'
import { connectedSessionIds, isBroadcastInputEvent } from '../lib/broadcast'
import { ANY_MODAL_SELECTOR } from '../lib/modals'
import { loggingSessions } from '../lib/logSessions'

const modKey = isMac ? '⌘' : 'Ctrl'
import { attachImeBridge, type ImeBridge } from '../lib/imeBridge'
import Icon from './Icon.vue'

const props = withDefaults(
  defineProps<{
    sessionId: string
    visible: boolean
    /** Whether this pane holds focus (only one pane per tab does). */
    focused?: boolean
    /** Side by side with another pane: the input target shows a solid block
     *  cursor (the others keep xterm's hollow outline), whatever cursor style
     *  the user picked for single sessions. */
    solidCursor?: boolean
  }>(),
  { focused: true, solidCursor: false }
)
const emit = defineEmits<{ (e: 'cwd', payload: { sessionId: string; path: string }): void }>()

const { mode } = useTheme()
const { size: fontSize } = useFontSize()
const store = useSessions()
const { t } = useI18n()
const { toast } = useToast()

// Per-host terminal overrides (fall back to the global settings).
const host = computed(() => {
  const h = store.paneBySession(props.sessionId)?.params.hostId
  return h ? store.hosts.find((x) => x.id === h) : undefined
})
/** Live panes in this session's tab when input broadcast is on (0 = off). */
const broadcastCount = computed(() => {
  const pane = store.paneBySession(props.sessionId)
  if (!pane) return 0
  const tab = store.tabs.find((t) => t.panes.includes(pane))
  if (!tab?.broadcastInput) return 0
  return connectedSessionIds(tab.panes).length
})
const hostThemeId = computed(() => host.value?.terminalTheme || '')
const hostFontFamily = computed(() => host.value?.terminalFontFamily || '')
const currentTheme = (): ReturnType<typeof themeFor> =>
  themeFor(mode.value, hostThemeId.value || store.terminalTheme)

const DEFAULT_FONT =
  "'SFMono-Regular','Cascadia Code','JetBrains Mono',Menlo,Consolas,monospace"
const fontFamilyFor = (f: string): string => (f.trim() ? `${f}, ${DEFAULT_FONT}` : DEFAULT_FONT)

// Rolling tail so an OSC 7 sequence split across data chunks is still caught.
let oscTail = ''
function scanCwd(data: string): void {
  const combined = oscTail + data
  if (!combined.includes('\x1b]7;')) {
    // The prefix itself (`\x1b]7;`) can be split across chunks too (tail is
    // `\x1b]` or `\x1b]7`): without keeping that tail the sequence never
    // matches and the SFTP / terminal cwd stays stale.
    oscTail = combined.slice(-3)
    return
  }
  oscTail = combined.slice(-1024)
  const re = /\x1b\]7;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
  let m: RegExpExecArray | null
  let last: string | undefined
  let lastEnd = 0
  while ((m = re.exec(oscTail))) {
    last = m[1]
    lastEnd = m.index + m[0].length
  }
  if (last === undefined) return
  // Keep what follows the last complete sequence: it may be the start of
  // another OSC 7 split across chunks that the next chunk completes.
  oscTail = oscTail.slice(lastEnd)
  let p = last
  if (p.startsWith('file://')) {
    const slash = p.indexOf('/', 7)
    p = slash >= 0 ? p.slice(slash) : ''
  }
  try {
    p = decodeURIComponent(p)
  } catch {
    /* leave as-is if not valid percent-encoding */
  }
  if (p) emit('cwd', { sessionId: props.sessionId, path: p })
}

const el = ref<HTMLDivElement>()
/** Tells the remote-clipboard gate the user just acted on this terminal (set on mount). */
let markUserAction: () => void = () => {}
let term: Terminal | null = null
/** Voice-input wiring; pastes go through it so they are never mistaken for dictation. */
let imeBridge: ImeBridge | null = null
let fit: FitAddon | null = null
let search: SearchAddon | null = null
let webgl: WebglAddon | null = null
let ro: ResizeObserver | null = null
let canvasRo: ResizeObserver | null = null
/** Draws the terminal right now instead of on xterm's next animation frame. Uses the render
 *  service's own row painter (private, hence the guarded access): a miss only means the
 *  usual next-frame redraw. */
function paintNow(): void {
  if (!term || !props.visible) return
  try {
    const rs = (term as unknown as { _core?: { _renderService?: { _renderRows?: (a: number, b: number) => void } } })._core?._renderService
    rs?._renderRows?.(0, term.rows - 1)
  } catch {
    /* next frame's redraw covers it */
  }
}
let offData: (() => void) | null = null
let offLogFailed: (() => void) | null = null
/** Removes the IME listeners added to xterm's textarea (and cancels a pending catch-up). */
const imeAbort = new AbortController()

// ---- Clipboard actions ----
const { confirm } = useConfirm()
/** Guards against stacking paste-confirm dialogs when paste is triggered twice. */
let pasteBusy = false



async function copySelection(): Promise<void> {
  const sel = term?.getSelection()
  if (!sel) return
  try {
    if (!window.api.clipboard.writeText(sel)) toast(t('term.copyFail'), 'error')
  } catch {
    toast(t('term.copyFail'), 'error')
  }
}
/** Right-click Copy: the terminal's own selection, else what the program last copied (see [lastAppCopy]). */
async function copyFromMenu(): Promise<void> {
  if (term?.hasSelection()) return copySelection()
  if (!menu.appCopy) return
  try {
    if (!window.api.clipboard.writeText(menu.appCopy)) toast(t('term.copyFail'), 'error')
  } catch {
    toast(t('term.copyFail'), 'error')
  }
}
async function pasteClipboard(): Promise<void> {
  if (pasteBusy) return
  let text: string
  try {
    text = window.api.clipboard.readText()
  } catch {
    toast(t('term.pasteFail'), 'error')
    return
  }
  if (!text || !term) return
  // Strip terminal control characters that could act on the shell beyond what
  // was copied (e.g. bracketed-paste markers, OSC sequences, other C0 controls
  // beyond tab/newline). Guarded by the sanitizePaste setting.
  const clean = store.sanitizePaste ? sanitizePasteText(text) : text
  if (!clean) return
  // Multi-line paste into a shell can be destructive (a command runs per line
  // without waiting) — confirm before sending anything more than one line.
  // pasteLineCount ignores a trailing newline, so copying one line from an
  // editor doesn't ask.
  const lineCount = pasteLineCount(clean)
  if (lineCount > 1 && store.confirmPaste) {
    pasteBusy = true
    try {
      const targets = broadcastCount.value
      const ok = await confirm(
        targets > 1
          ? t('term.pasteConfirmBroadcast', { n: lineCount, m: targets })
          : t('term.pasteConfirm', { n: lineCount }),
        { title: t('term.pasteConfirmTitle'), confirmText: t('term.pasteConfirmOk'), cancelText: t('term.cancel') }
      )
      if (!ok) {
        term?.focus()
        return
      }
    } finally {
      pasteBusy = false
    }
  }
  // Confirm awaited: term/session may have gone away or been replaced.
  if (!term) return
  const pane = store.paneBySession(props.sessionId)
  if (!pane || pane.status !== 'connected' || pane.sshSessionId !== props.sessionId) return
  if (imeBridge) imeBridge.paste(clean)
  else term.paste(clean)
  term.focus()
}

/** Arrowing along the tab strip switches tabs as it goes: the terminal that comes up must not
 *  pull the keyboard off the strip. Enter (or a click) hands it over via `termFocusTick`. */
function focusInTabStrip(): boolean {
  return !!document.activeElement?.closest?.('[role="tablist"]')
}
/** Move DOM focus into the terminal unless a dialog is up: a background reconnect
 *  completing (or a pane becoming visible) must not pull the keyboard out of
 *  HostEditor / Settings — typing meant for a password field would go to the shell. */
function focusTerminal(): void {
  if (document.querySelector(ANY_MODAL_SELECTOR)) return
  term?.focus()
}

// Keep printable text and whitespace; drop any C0/C1 control sequence (ESC,
// bracketed-paste ESC[200~/201~, OSC, and other non-printing bytes). Tabs and
// newlines are legitimately part of a multi-line paste.
function selectAll(): void {
  term?.selectAll()
  // Selecting copies, same as a mouse selection (no mouse release to trigger it here).
  void copySelection()
}
function clearTerm(): void {
  term?.clear()
}

const paneConnected = computed(() => store.paneBySession(props.sessionId)?.status === 'connected')
function disconnectFromMenu(): void {
  const pane = store.paneBySession(props.sessionId)
  if (pane) store.disconnectPane(pane.id)
}
function reconnectFromMenu(): void {
  const pane = store.paneBySession(props.sessionId)
  if (pane) void store.reconnect(pane.id)
}

/** Full scrollback + viewport as plain text (logical lines, soft wraps joined). */
function currentOutput(): string {
  return term ? terminalBufferText(term.buffer.active) : ''
}
function copyAllOutput(): void {
  const text = currentOutput()
  if (!text) {
    toast(t('term.noOutput'), 'info')
    return
  }
  try {
    if (!window.api.clipboard.writeText(text)) toast(t('term.copyTooLarge'), 'error')
  } catch {
    toast(t('term.copyFail'), 'error')
  }
}
async function saveOutput(): Promise<void> {
  const text = currentOutput()
  if (!text) {
    toast(t('term.noOutput'), 'info')
    return
  }
  try {
    const res = await window.api.terminal.saveBuffer(text)
    if (res.ok) toast(t('term.saveOk'), 'success')
    else if (!res.canceled) toast(mainErrorOr(res.error, 'term.saveFail', t), 'error')
  } catch {
    toast(t('term.saveFail'), 'error')
  }
}

// ---- Right-click context menu ----
const menu = reactive({ open: false, x: 0, y: 0, hasSel: false, appCopy: null as string | null, mouseApp: false })

/**
 * The last text a program copied through OSC 52 (Codex / Claude Code / vim …).
 * Those programs take over the mouse: a drag selects inside *their* UI, the
 * terminal itself has no selection, and the right-click Copy used to be greyed
 * out even though the text is highlighted on screen. Copy uses this text while
 * the program still owns the terminal — it is deliberately NOT cleared on key
 * presses (typing right after selecting is the normal Codex/tmux flow) nor
 * expired after a timeout: both used to turn the menu's Copy grey again. It is
 * dropped whenever no program owns the terminal any more (see syncProgramOwnership).
 */
let lastAppCopy: string | null = null
/** The context menu element — measured after it opens so it can be kept inside the window. */
const menuEl = ref<HTMLElement | null>(null)

// ---- Auto-scroll follow ----
// While the user hasn't scrolled up, new output keeps the view pinned to the
// bottom. Scrolling up freezes it (so you can read scrollback as it grows), and
// a "jump to bottom" pill lets you snap back. `followOutput` disables this
// entirely if the user turns it off in the context menu.
const followOutput = ref(true)
const scrolledUp = ref(false)
function updateScrollState(): void {
  if (!term) return
  const buf = term.buffer.active
  scrolledUp.value = buf.viewportY < buf.baseY
}
function scrollToBottom(): void {
  term?.scrollToBottom()
  scrolledUp.value = false
}
/** Pill: jump to bottom and resume auto-follow (matches followTip copy). */
function jumpFollow(): void {
  followOutput.value = true
  scrollToBottom()
}
function toggleFollow(): void {
  followOutput.value = !followOutput.value
  scrolledUp.value = false
}

// ---- Session log-to-file ----
// Toggles appending the live session output to a local log file. The actual
// file is chosen once via a save dialog (main), then caption follows main.
// State lives in lib/logSessions (module-level, keyed by session id): splitting
// the pane remounts TerminalView for the same live session while main keeps the
// file open, and component-local state used to forget the recording.
const logOn = computed({
  get: () => loggingSessions.has(props.sessionId),
  set: (v: boolean) => {
    if (v) loggingSessions.add(props.sessionId)
    else loggingSessions.delete(props.sessionId)
  }
})
async function toggleLog(): Promise<void> {
  if (logOn.value) {
    window.api.ssh.stopLog(props.sessionId)
    logOn.value = false
    // Stopping is complete here: without this return the tail of the function
    // started a *new* log, i.e. "stop recording" popped a save dialog.
    return
  }
  // Starting the log can fail (window not ready, session gone) — say so with
  // the real reason when main gives one instead of a generic failure.
  const res = await window.api.ssh.startLog(props.sessionId)
  if (res.ok) logOn.value = true
  else if (!res.canceled) toast(res.error ? String(res.error) : t('term.logFail'), 'error')
}

// Main stops the session log on disconnect; keep the menu badge in sync so
// "停止记录" does not linger on a dead pane.
watch(
  () => store.paneBySession(props.sessionId)?.status,
  (s) => {
    if (s !== 'connected') logOn.value = false
  }
)

/** Does a full-screen / mouse-owning program have this terminal right now? */
function terminalOwnedByProgram(): boolean {
  return (
    !!term &&
    programOwnsTerminal({
      mouseTracking: term.modes.mouseTrackingMode,
      altScreen: term.buffer.active.type === 'alternate'
    })
  )
}

/**
 * lastAppCopy only makes sense while a program owns the terminal (alternate
 * screen or mouse tracking). Once none does — the program exited, or a shell
 * script printed OSC 52 at the prompt — forget the text: the next program
 * (vim, less…) has no copy of its own and must not offer an old one.
 */
function syncProgramOwnership(): void {
  if (!terminalOwnedByProgram()) lastAppCopy = null
}

function openMenu(e: MouseEvent): void {
  e.preventDefault()
  menu.hasSel = !!term?.hasSelection()
  // A program owns the mouse (Codex, vim, tmux mouse mode…): a plain drag goes to
  // it, Shift+drag makes a terminal selection. Say so when Copy has nothing to copy.
  menu.mouseApp = !!term && term.modes.mouseTrackingMode !== 'none'
  // A program that owns the terminal (alternate screen or mouse tracking) draws its
  // own selection — the terminal has none of its own. Copy then uses the program's
  // last OSC 52 copy, for as long as the program still owns the terminal.
  const owns = terminalOwnedByProgram()
  menu.appCopy = menu.hasSel || !owns ? null : lastAppCopy
  menu.x = e.clientX
  menu.y = e.clientY
  menu.open = true
  // Keep the whole menu inside the window. It used to be clamped with a fixed
  // 240px guess while the real menu is ~310px, so near the bottom its last items
  // were cut off. Measure it once it's rendered.
  void nextTick(() => {
    const r = menuEl.value?.getBoundingClientRect()
    if (!r) return
    menu.x = Math.max(8, Math.min(menu.x, window.innerWidth - r.width - 8))
    menu.y = Math.max(8, Math.min(menu.y, window.innerHeight - r.height - 8))
  })
}
/** 右键 / 中键落在搜索栏、「回到最新输出」条或右键菜单上:那是它们自己的,别弹终端菜单 / 粘贴。 */
function inTerminalChrome(e: MouseEvent): boolean {
  return !!(e.target as HTMLElement | null)?.closest?.('.search-bar, .follow-bar, .ctx-overlay, .ctx')
}
/** Right-click pastes when that option is on; otherwise shows the menu. */
function onContextMenu(e: MouseEvent): void {
  if (inTerminalChrome(e)) return
  if (store.rightClickPaste) {
    e.preventDefault()
    void pasteClipboard()
    return
  }
  openMenu(e)
}
/** Middle-click pastes the clipboard when that option is on. */
function onAuxClick(e: MouseEvent): void {
  if (inTerminalChrome(e)) return
  if (e.button === 1 && store.middleClickPaste) {
    e.preventDefault()
    void pasteClipboard()
  }
}
function runMenu(action: () => void): void {
  // The menu sits outside the terminal element, so the listeners there never see
  // its clicks — but choosing an item (Paste…) is the user acting on this terminal.
  markUserAction()
  action()
  menu.open = false
  term?.focus()
}

// ---- In-terminal search ----
const searchBar = reactive({ open: false, query: '', caseSensitive: false, regex: false, invalid: false })
const searchEl = ref<HTMLInputElement>()
/** Match position reported by the addon: 1 of N, or 0 of 0 when nothing matches. */
const searchHits = reactive({ index: 0, count: 0 })
/** 「1/N」;SearchAddon 的高亮上限是 1000,超过后 resultCount 封顶 1000,选中的
 *  匹配落在高亮集合外时 resultIndex 恒为 -1 —— 那时显示「1000+」而不是假的「1/1000」。 */
const searchCountLabel = computed(() => {
  const { index, count } = searchHits
  if (!count) return '0/0'
  const plus = count >= 1000 ? '+' : ''
  if (index < 0 && count >= 1000) return `${count}${plus}`
  return `${index >= 0 ? index + 1 : 1}/${count}${plus}`
})

/** Highlight colours for matches. The addon only fires `onDidChangeResults`
 *  when `decorations` is present, so this is also what makes the counter work. */
const SEARCH_DECORATIONS = {
  matchBackground: 'rgba(110, 168, 254, 0.22)',
  matchBorder: 'rgba(110, 168, 254, 0.55)',
  matchOverviewRuler: 'rgba(110, 168, 254, 0.65)',
  activeMatchBackground: 'rgba(255, 176, 32, 0.55)',
  activeMatchBorder: 'rgba(255, 176, 32, 0.95)',
  activeMatchColorOverviewRuler: 'rgba(255, 176, 32, 0.95)'
} as const

function runSearch(forward: boolean): void {
  if (!search || !searchBar.query) {
    // Clearing the box must also clear the highlights, the selection left by
    // the last match, and the count.
    search?.clearDecorations?.()
    term?.clearSelection()
    searchHits.index = 0
    searchHits.count = 0
    searchBar.invalid = false
    return
  }
  if (searchBar.regex) {
    try {
      new RegExp(searchBar.query)
    } catch {
      searchBar.invalid = true
      search?.clearDecorations?.()
      term?.clearSelection()
      searchHits.index = 0
      searchHits.count = 0
      return
    }
  }
  searchBar.invalid = false
  const opts = {
    // SearchAddon lowercases both the pattern and the line when caseSensitive
    // is false, which turns regex escapes like \D into \d. Regex mode is
    // therefore always case-sensitive (the Aa button is disabled while on).
    caseSensitive: searchBar.caseSensitive || searchBar.regex,
    regex: searchBar.regex,
    decorations: SEARCH_DECORATIONS
  }
  if (forward) search.findNext(searchBar.query, opts)
  else search.findPrevious(searchBar.query, opts)
}
/** Enter / Shift+Enter in the search box. Bound plainly and cancelled here so
 *  that the Enter which commits an IME candidate is left to the input method —
 *  searching on it would jump to a match for the half-composed query. */
function onSearchEnter(e: KeyboardEvent, forward: boolean): void {
  if (isImeKey(e)) return
  e.preventDefault()
  runSearch(forward)
}
function onSearchEsc(e: KeyboardEvent): void {
  if (isImeKey(e)) return
  e.preventDefault()
  closeSearch()
}
function openSearch(): void {
  searchBar.open = true
  nextTick(() => {
    searchEl.value?.select()
    // Reopening keeps the last query: run it again so the highlights and the
    // count match what the box shows instead of staying at 0/0.
    if (searchBar.query) runSearch(true)
  })
}
/** Search input: skip the half-composed IME draft (pinyin etc.); the commit
 *  runs the search once. */
const searchComposing = ref(false)
function onSearchInput(e: Event): void {
  if (searchComposing.value || (e as InputEvent).isComposing) return
  runSearch(true)
}
function onSearchCompositionEnd(): void {
  searchComposing.value = false
  runSearch(true)
}
function closeSearch(): void {
  searchBar.open = false
  searchBar.invalid = false
  searchComposing.value = false
  search?.clearDecorations?.()
  // 关掉搜索时把最后一个匹配的选区也清掉:留着的话随后 Ctrl+C / 复制会复制到它。
  term?.clearSelection()
  searchHits.index = 0
  searchHits.count = 0
  // findNext() scrolls the viewport, which flips `scrolledUp` on. Leaving it
  // set meant new output stopped following the prompt after closing search —
  // it looked like the terminal had frozen.
  if (followOutput.value) {
    term?.scrollToBottom()
    scrolledUp.value = false
  }
  term?.focus()
}
function toggleCase(): void {
  if (searchBar.regex) return
  searchBar.caseSensitive = !searchBar.caseSensitive
  runSearch(true)
}
function toggleRegex(): void {
  searchBar.regex = !searchBar.regex
  // SearchAddon corrupts uppercase regex escapes when case-insensitive; the
  // effective case flag is forced true while regex is on (without clobbering
  // the user's literal-search Aa preference, restored when regex turns off).
  runSearch(true)
}


/** Container size changes. A one-off jump (专注模式, collapsing the sidebar)
 *  is fitted at once, so the text doesn't sit at the old width for a beat and
 *  then jump. A stream of changes (dragging the sidebar edge, resizing the
 *  window) is fitted once it settles: refitting every frame reflowed the text
 *  frame by frame, which read as the terminal's text jittering. */
let fitTimer: ReturnType<typeof setTimeout> | null = null
let lastSizeChange = 0
function scheduleFit(): void {
  const now = performance.now()
  const oneOff = now - lastSizeChange > 150
  lastSizeChange = now
  if (fitTimer) clearTimeout(fitTimer)
  if (oneOff) fitDeferred()
  fitTimer = setTimeout(() => {
    fitTimer = null
    // A stream that has settled; a one-off already has its own deferred fit waiting.
    if (!pendingFit) fitDeferred()
  }, 90)
}
/** The size last sent to the server, so a fit that changes nothing doesn't
 *  send it again. */
let sentSize = ''

/**
 * Fits the grid to its container and pushes the size to the server if it moved.
 *
 * `fit.fit()` is enough — no extra row clamp. FitAddon measures `.term` (which
 * carries no CSS padding any more; that lives on `.term-pad`), reads the cell
 * height xterm already rounded per DEVICE pixel, and FLOORS `available / cell`
 * into a row count. `rows × cellHeight` is therefore always ≤ available, so a
 * hand-written clamp on top of it can only ever be a no-op (its condition can
 * never be true under the same measurement). The clipped last row was padding
 * sitting on the measured element, which is gone — not something a clamp fixes.
 *
 * fit.fit() also clears the renderer before resizing, so the old-sized frame
 * never flashes stretched over the new grid.
 */
function doFit(paint = true): void {
  cancelPendingFit()
  if (!fit || !term || !props.visible) return
  try {
    fit.fit()
    // fit() clears the renderer; repaint in this same frame.
    if (paint) paintNow()
    sendSize(term.cols, term.rows)
  } catch {
    /* container not measurable yet */
  }
}
function sendSize(cols: number, rows: number): void {
  const size = `${props.sessionId}:${cols}x${rows}`
  if (size === sentSize) return
  sentSize = size
  window.api.ssh.resize(props.sessionId, cols, rows)
}

/**
 * A one-step width change (folding / showing the host rail, the file panel) with a
 * full-screen program running: resizing the local grid at once reflows every line to the new
 * width, and the program's own redraw only lands a round trip later — in between, the screen
 * shows wrapped, scrolled garbage (read as the terminal "flashing", worst on the right).
 *
 * So the server is told the new size first and the local grid keeps its old one until the
 * answer arrives; resize and redraw are then applied together and painted as one frame. A
 * program that sends nothing back (idle `cat`, a dead session) is resized after a short wait.
 */
const DEFER_FIT_MS = 120
let pendingFit: ReturnType<typeof setTimeout> | null = null
function cancelPendingFit(): void {
  if (pendingFit) clearTimeout(pendingFit)
  pendingFit = null
}
function fitDeferred(): void {
  if (!fit || !term || !props.visible) return
  let d: { cols: number; rows: number } | undefined
  try {
    d = fit.proposeDimensions()
  } catch {
    d = undefined
  }
  if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return
  if (d.cols === term.cols && d.rows === term.rows) {
    // Back at the size the grid already has (toggled twice quickly).
    cancelPendingFit()
    sendSize(d.cols, d.rows)
    return
  }
  sendSize(d.cols, d.rows)
  if (pendingFit) clearTimeout(pendingFit)
  pendingFit = setTimeout(() => {
    pendingFit = null
    if (!unmounted) doFit()
  }, DEFER_FIT_MS)
}
/** Output while a deferred fit waits: apply the fit, then this output, then paint once.
 *  `after` runs once the data has been parsed (synchronously with writeSync) and
 *  receives the follow-off pin captured AFTER the fit (the fit reflows the
 *  buffer, so a line number read before it would be stale). */
function writeWithPendingFit(data: string, after?: (pin: number | null) => void): void {
  if (!term) return
  doFit(false)
  const pin = !followOutput.value && !scrolledUp.value ? term.buffer.active.viewportY : null
  const done = (): void => after?.(pin)
  let syncDone = false
  try {
    const core = (term as unknown as { _core?: { writeSync?: (d: string) => void } })._core
    if (core?.writeSync) {
      // writeSync parses directly and never fires onWriteParsed — sync here too.
      core.writeSync(data)
      syncProgramOwnership()
      syncDone = true
    } else term.write(data, done)
  } catch {
    if (!syncDone) term.write(data, done)
  }
  // Outside the try: a throw from `after` must not fall into the catch and
  // write the same payload a second time.
  if (syncDone) done()
  paintNow()
}

/**
 * Re-fit when the device pixel ratio changes (window dragged to another
 * display, Windows setting "Make text and apps bigger").
 *
 * xterm re-renders for the new DPR internally, but nothing recomputes the row
 * count: FitAddon has no DPR listener (verified against its source), and the
 * ResizeObserver above does not fire because the CSS pixel size of the box
 * did not change. The rounded cell height shifts, so the box that fitted
 * exactly a moment ago overflows by a fraction — the clipped last row again.
 *
 * The MediaQueryList has to be rebuilt after every change: its query holds the
 * OLD ratio, and "screen and (resolution: Xdppx)" fires once on leaving that
 * value, never again.
 */
let dprMql: MediaQueryList | null = null
let dprSeen = window.devicePixelRatio
let unmounted = false
function watchDpr(): void {
  dprMql?.removeEventListener('change', onDprChange)
  dprMql = window.matchMedia(`screen and (resolution: ${window.devicePixelRatio}dppx)`)
  dprMql.addEventListener('change', onDprChange)
}
/** The change has landed and the ratio is readable: record it, re-arm on the
 *  new value, and re-fit. The fit is deferred a macro task because xterm
 *  recomputes its cell metrics in its OWN MediaQueryList listener and the
 *  order between independent lists is not specified — a timeout runs after
 *  both listeners' synchronous work has landed. */
function refitForDpr(): void {
  dprSeen = window.devicePixelRatio
  watchDpr()
  setTimeout(() => {
    if (!unmounted) doFit()
  }, 0)
}
function onDprChange(): void {
  // Some Chromium versions deliver the change event one beat before
  // devicePixelRatio reports the new value. Re-check shortly — and the retry
  // itself has to do the work: if the property settles without a second
  // event (the old query already fired and a re-arm on the current value
  // would match from the start), this poll is the only discovery path, and
  // fitting nothing would let the clipped row survive until some unrelated
  // resize.
  if (window.devicePixelRatio === dprSeen) {
    setTimeout(() => {
      if (unmounted) return
      if (window.devicePixelRatio !== dprSeen) refitForDpr()
      else watchDpr()
    }, 150)
    return
  }
  refitForDpr()
}

/** Opens a link clicked in the output. Main restricts this to http/https, so a
 *  URL the remote host printed can't launch a local protocol handler. A refusal
 *  (bad scheme / no OS handler) is surfaced instead of silently doing nothing. */
function openLink(uri: string): void {
  void window.api
    .openExternal(uri)
    .then((ok) => {
      if (!ok) toast(t('term.linkOpenFail'), 'error')
    })
    .catch(() => toast(t('term.linkOpenFail'), 'error'))
}

onMounted(() => {
  if (!el.value) return
  term = new Terminal({
    fontFamily: fontFamilyFor(hostFontFamily.value || store.terminalFontFamily),
    // Left at the stock value on purpose. xterm derives the cell height from
    // the MEASURED glyph height (floor(glyphHeight × lineHeight)), not from
    // fontSize, so "round it to whole pixels via fontSize" changes nothing at
    // 13px (floor(15.6 × 1.25) and floor(15.6 × 1.2308) are both 19) while
    // shifting the row ratio at other sizes. FitAddon floors available/cell
    // into the row count, so the last row is not clipped as long as nothing
    // steals height off the measured box (the padding that used to do that now
    // lives on .term-pad, outside it).
    lineHeight: 1.25,
    letterSpacing: 0,
    cursorBlink: true,
    cursorStyle: props.solidCursor ? 'block' : store.terminalCursor,
    cursorInactiveStyle: 'outline',
    scrollback: 10000,
    fontSize: fontSize.value,
    theme: currentTheme(),
    allowProposedApi: true,
    // macOS: Option+drag is the "select anyway" gesture while a program owns the
    // mouse (Shift is the one on Windows/Linux and is built into xterm).
    macOptionClickForcesSelection: true,
    // OSC 8 hyperlinks (what a program like Codex emits). Without this, xterm's
    // own default pops a native confirm() and then tries window.open(), which
    // the app denies — so the link asked scarily and then never opened.
    linkHandler: { activate: (_e, uri) => openLink(uri) }
  })

  fit = new FitAddon()
  term.loadAddon(fit)
  search = new SearchAddon()
  term.loadAddon(search)
  // Without this the bar gave no signal at all: "no match" and "match outside
  // the viewport" looked identical, so a typo seemed like a broken search.
  search.onDidChangeResults((e) => {
    searchHits.index = e.resultIndex
    searchHits.count = e.resultCount
  })
  // Plain http(s) text in the output takes the same route.
  // The pattern must stay global-free: addon-web-links appends its own `g`
  // flag, so a `g` here became `gig` and threw on every link scan.
  term.loadAddon(new WebLinksAddon((_e, uri) => openLink(uri), { urlRegex: TERMINAL_URL_REGEX }))
  term.open(el.value)

  // Whatever gets selected is copied when the mouse is released — always, on every
  // platform (see lib/releaseCopy). While a program owns the mouse, the selection
  // itself needs Shift (Windows/Linux) or Option (macOS) held while dragging.
  const releaseCopy = createReleaseCopy({
    getSelection: () => term?.getSelection() ?? '',
    write: (text) => window.api.clipboard.writeText(text),
    onError: () => toast(t('term.copyFail'), 'error')
  })
  term.onSelectionChange(() => releaseCopy.selectionChanged())
  // Remote clipboard writes (OSC 52) are honoured only right after the user did
  // something in THIS terminal — see lib/osc52. Real DOM input only: xterm's
  // onData also fires for the terminal's automatic replies to remote queries,
  // which the remote could use to open the window for itself.
  const remoteClipboard = createOsc52Gate()
  // Only an action made while a program already has the terminal opens the window:
  // Enter on `cat file` at a shell prompt is a key press too, and must not.
  markUserAction = () => {
    remoteClipboard.userActed(terminalOwnedByProgram())
  }
  /** A press that started on this terminal is still held. */
  let pressedHere = false
  el.value?.addEventListener('keydown', () => markUserAction(), {
    capture: true,
    signal: imeAbort.signal
  })
  // Runs before the terminal's own listener below (document capture comes first).
  document.addEventListener(
    'mousedown',
    (e) => {
      const inside = !!el.value && e.target instanceof Node && el.value.contains(e.target)
      pressedHere = inside
      if (inside) markUserAction()
      // A press elsewhere: drop a terminal gesture whose release never arrived.
      else releaseCopy.cancel()
    },
    { capture: true, signal: imeAbort.signal }
  )
  el.value?.addEventListener(
    'mousedown',
    (e) => {
      // Capture phase: runs before xterm's own mousedown handler, which may already
      // select (double / triple click, Shift+click) — that change must count.
      if (e.button === 0) releaseCopy.down()
    },
    { capture: true, signal: imeAbort.signal }
  )
  // One permanent listener (a per-press one-shot piles up when a release is lost
  // outside the window). It ignores releases that did not start on the terminal.
  document.addEventListener(
    'mouseup',
    (e) => {
      // A program's own copy (Codex) is sent when the drag is released, wherever
      // the pointer ended up.
      if (pressedHere) markUserAction()
      pressedHere = false
      if (e.button !== 0) return
      // xterm finalises the selection in its own mouseup handler; look after it.
      setTimeout(() => {
        if (!unmounted) releaseCopy.up()
      }, 0)
    },
    { capture: true, signal: imeAbort.signal }
  )

  // The WebGL renderer sizes its canvas from its own device-pixel ResizeObserver and then
  // asks for a redraw on the NEXT frame — resizing a canvas clears it, so one black frame
  // was presented in between (folding the host rail made the whole terminal blink). This
  // observer is created after xterm's, so it runs after it in the same delivery, and it
  // repaints before the frame is shown.
  const observeCanvases = (): void => {
    if (!canvasRo || !el.value) return
    for (const c of el.value.querySelectorAll('.xterm-screen canvas')) {
      try {
        canvasRo.observe(c, { box: 'device-pixel-content-box' })
      } catch {
        canvasRo.observe(c)
      }
    }
  }
  try {
    webgl = new WebglAddon()
    term.loadAddon(webgl)
    patchWebglAddon(webgl) // glyph-atlas workarounds for addon-webgl 0.18, see lib/webglAtlasPatch
    webgl.onContextLoss(() => {
      webgl?.dispose()
      webgl = null
      // xterm falls back to its DOM/canvas renderer with a fresh canvas: observe
      // it too, or the one-frame black flash comes back for the rest of the session.
      setTimeout(() => {
        if (!unmounted) observeCanvases()
      }, 0)
    })
  } catch {
    webgl = null
    /* WebGL unavailable — falls back to canvas/DOM renderer */
  }
  try {
    canvasRo = new ResizeObserver(() => paintNow())
    observeCanvases()
  } catch {
    canvasRo = null
  }

  // Honor OSC 52 clipboard writes from remote programs (tmux, vim, nvim's
  // clipboard=osc52, Claude Code, etc.) so their "copy" lands on the local
  // system clipboard. Payload is "<selection>;<base64>" ('?' = query, ignored).
  // The base64 is decoded by lib/osc52, which tolerates the whitespace/newlines
  // some remotes (tmux wrapping, multi-line OSC) put inside it — atob() alone
  // threw on those and the copy failed silently.
  term.parser.registerOscHandler(52, (data) => {
    const semi = data.indexOf(';')
    const payload = semi >= 0 ? data.slice(semi + 1) : data
    const text = remoteClipboard.accept(payload, store.allowRemoteClipboard)
    // Query, empty, oversized, undecodable or not user-triggered: nothing to copy,
    // but the sequence is still ours — don't let xterm fall through to its own handling.
    if (text === null) return true
    try {
      if (!window.api.clipboard.writeText(text)) {
        toast(t('term.copyFail'), 'error')
        return true
      }
    } catch {
      toast(t('term.copyFail'), 'error')
      return true
    }
    lastAppCopy = text
    return true
  })

  // Ownership changes are escape sequences in the output, so onWriteParsed is
  // where the new state is visible (writeWithPendingFit's writeSync path calls
  // syncProgramOwnership itself).
  term.onWriteParsed(() => syncProgramOwnership())

  // Terminal-style copy/paste shortcuts. Ctrl+C only copies when text is
  // selected, otherwise it passes through as SIGINT.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true
    const c = e.code
    // Letter chords match the logical key (e.key), like the app-level handler and
    // chordMatches: on Dvorak/Colemak Ctrl+C is not physical KeyC. Only fall back
    // to the physical key when e.key is not a Latin letter (e.g. Russian layout
    // reports "с" for Ctrl+C).
    const k = e.key.length === 1 ? e.key.toLowerCase() : ''
    const phys = c.startsWith('Key') ? c.slice(3).toLowerCase() : ''
    const latin = /^[a-z]$/.test(k)
    const letter = (ch: string): boolean => (latin ? k === ch : phys === ch)
    // The app-level modifier differs by OS: ⌘ on macOS, which leaves every
    // Ctrl combo to the shell, and Ctrl on Windows/Linux. otherMod must be
    // clear too, or Ctrl+⌘+K would count as the app chord on macOS.
    const mod = isMac ? e.metaKey : e.ctrlKey
    const otherMod = isMac ? e.ctrlKey : e.metaKey
    // Ctrl+Shift+C/V is the copy/paste pair on Windows/Linux. macOS uses plain
    // ⌘C/⌘V below, so leave Ctrl+Shift there alone.
    if (!isMac && e.ctrlKey && e.shiftKey && (letter('c') || letter('v'))) {
      if (letter('c')) copySelection()
      else {
        // preventDefault, not just `return false`: returning false only stops
        // xterm from handling the key, while the browser still runs its paste
        // accelerator and xterm's own paste listener fires — pasting twice.
        e.preventDefault()
        pasteClipboard()
      }
      return false
    }
    // Split / close-pane belong to the app; don't send them to the shell.
    // Same modifier the window handler uses, so a chord it ignores (Ctrl+Shift+W
    // on macOS) is not swallowed here for nothing.
    if (mod && !otherMod && e.shiftKey && (letter('d') || letter('w'))) {
      return false
    }
    if (mod && !otherMod && !e.shiftKey && !e.altKey && letter('c')) {
      if (term?.hasSelection()) {
        // preventDefault as well as returning false: on macOS the app menu's
        // Copy role would otherwise still run, and it copies the *document*
        // selection — xterm draws its own, so that is empty.
        e.preventDefault()
        copySelection()
        term.clearSelection()
        return false
      }
      // No selection: on Windows/Linux Ctrl+C must still reach the shell as an
      // interrupt. On macOS ⌘C is not an interrupt (Ctrl+C is, and we never
      // touch it), so swallow it rather than sending a stray ^C.
      return !isMac
    }
    if (mod && !otherMod && !e.shiftKey && !e.altKey && letter('v')) {
      e.preventDefault() // see above: otherwise the browser pastes a second time
      pasteClipboard()
      return false
    }
    // Find opens the search bar; Mod+Shift+F is the global history search, so
    // only the bare chord belongs to the terminal.
    if (mod && !otherMod && !e.altKey && !e.shiftKey && letter('f')) {
      openSearch()
      return false
    }
    // +/-/0 is handled globally as page zoom; keep the terminal from
    // swallowing these keys so the app-level handler runs.
    if (
      mod &&
      !otherMod &&
      !e.altKey &&
      ['Equal', 'NumpadAdd', 'Minus', 'NumpadSubtract', 'Digit0', 'Numpad0'].includes(c)
    ) {
      return false
    }
    // Reserve app navigation (palette, new tab) — let them bubble to the app
    // rather than going to the shell. On Windows/Linux Ctrl+W stays with the
    // shell (werase) and the app handler ignores it while a live terminal is
    // focused; on macOS ⌘W is not werase, so it bubbles and closes the tab.
    if (mod && !otherMod && !e.shiftKey && !e.altKey && (letter('k') || letter('t'))) {
      return false
    }
    if (isMac && mod && !otherMod && !e.shiftKey && !e.altKey && letter('w')) {
      return false
    }
    // Ctrl+Tab / Ctrl+Shift+Tab cycle tabs on Windows/Linux (the default binding
    // there). On macOS the tab chords are ⌥⌘→/← (matched by the rebindable loop
    // below), so Ctrl+Tab belongs to the shell — swallowing it here only lost it.
    if (!isMac && e.ctrlKey && !e.altKey && c === 'Tab') {
      return false
    }
    // More app chords that must reach the window handler. Every one of these
    // was measured to send nothing to the shell today, so nothing is taken
    // away from remote programs: mod+1..9 (tab N), mod+, (settings),
    // mod+Shift+E (file drawer), mod+Shift+P (palette), mod+Shift+O
    // (other pane).
    // Matched on e.key, exactly like the window handler — matching on e.code
    // here would let the two disagree: a numpad key with NumLock off reports
    // e.key "End" (so nothing would act on it) and a non-QWERTY layout puts
    // the letters elsewhere. Either way the key would be swallowed for
    // nothing, and the shell would lose it.
    if (
      mod &&
      !otherMod &&
      !e.altKey &&
      (e.key === '/' || e.key === '?' || (!e.shiftKey && (e.key === ',' || (e.key >= '1' && e.key <= '9'))))
    ) {
      return false
    }
    if (mod && !otherMod && e.shiftKey && !e.altKey && ['e', 'p', 'o'].includes(e.key.toLowerCase())) {
      return false
    }
    // Any user-remapped app chord must also bubble to the window handler.
    for (const id of REBINDABLE_ACTIONS) {
      // closeTab (Ctrl+W) is deliberately left to a live shell as werase; the
      // app-level handler ignores it while a terminal is connected, so bubbling
      // it here would swallow the key from the shell for nothing.
      if (id === 'closeTab' && store.paneBySession(props.sessionId)?.status === 'connected') continue
      const chord = store.keybindings[id] ?? DEFAULT_BINDINGS[id as RebindableAction]
      if (chordMatches(e, chord)) return false
    }
    return true
  })

  // IME text (pinyin, and especially voice input that rewrites its own
  // draft) goes through a mirror of xterm's hidden textarea rather than
  // straight from xterm — see lib/imeSync and lib/imeBridge.
  /** Large payloads are split. One multi-kilobyte write lands in the main
   *  process stream buffer as a single burst; cutting it keeps memory bounded
   *  and lets the remote shell read it in order. Cut on a code-point boundary
   *  so an emoji is never split across two writes. */
  const SEND_CHUNK = 8192
  const send = (data: string, eventType?: string): void => {
    const userInput = isBroadcastInputEvent(eventType)
    if (data.length <= SEND_CHUNK) {
      store.sendInput(props.sessionId, data, userInput)
      return
    }
    let i = 0
    while (i < data.length) {
      let end = Math.min(i + SEND_CHUNK, data.length)
      const unit = data.charCodeAt(end - 1)
      if (end < data.length && unit >= 0xd800 && unit <= 0xdbff) end--
      store.sendInput(props.sessionId, data.slice(i, end), userInput)
      i = Math.max(end, i + 1)
    }
  }
  imeBridge = attachImeBridge(term, send, imeAbort.signal)
  offData = window.api.ssh.onData((payload) => {
    if (payload.sessionId !== props.sessionId) return
    const t = term
    if (!t) return
    // Runs after the payload has been parsed; `pin` is the viewport line read
    // after any deferred fit (doFit reflows the buffer) and before the write.
    const after = (pin: number | null): void => {
      if (term !== t) return
      if (followOutput.value) {
        if (!scrolledUp.value) t.scrollToBottom()
        return
      }
      if (pin === null) return
      // 「跟随输出:关」:xterm 在「贴底且不是用户滚动状态」时会自己跟着新行滚。
      // 缓冲增长过就钉回写之前那一行(scrollToLine 往上是负位移,顺带把 xterm 置成
      // 用户滚动状态);缓冲已满(ybase 不增长)时按行号回钉差值是 0 —— 往上一行离开跟随。
      const b = t.buffer.active
      if (b.baseY > pin) t.scrollToLine(pin)
      else if (b.viewportY >= b.baseY) t.scrollLines(-1)
    }
    if (pendingFit) writeWithPendingFit(payload.data, after)
    else {
      const pin = !followOutput.value && !scrolledUp.value ? t.buffer.active.viewportY : null
      t.write(payload.data, () => after(pin))
    }
    scanCwd(payload.data)
  })
  // A live log stream can fail mid-write (disk full, dir removed). Main stops
  // logging and tells us; clear the toggle so the caption and the next
  // Start/Stop click match reality.
  offLogFailed = window.api.ssh.onLogFailed((payload) => {
    if (payload.sessionId === props.sessionId) {
      logOn.value = false
      toast(t('term.logWriteFail'), 'error')
    }
  })
  // Track whether the user has scrolled the terminal's scrollback, so follow
  // can pause while they read (and show a "jump to bottom" pill).
  term.onScroll(() => updateScrollState())
  // Now that the listener exists, let main release what the shell printed
  // before this component mounted (MOTD, first prompt). On a remount (pane
  // split) the modes saved by the previous instance are re-asserted first.
  window.api.ssh.attach(props.sessionId, takeTerminalModes(props.sessionId))

  ro = new ResizeObserver(() => scheduleFit())
  ro.observe(el.value)
  watchDpr()

  nextTick(() => {
    doFit()
    if (props.focused && !focusInTabStrip()) focusTerminal()
  })
})

// The sidebar toggling (专注模式, collapse) changes our width in one step:
// fit straight away rather than wait for the ResizeObserver, whose
// notifications only arrive with the next rendered frame. The observer's own
// call that follows is then a no-op (nothing changed, nothing sent).
watch(
  () => [store.termSidebarHidden, store.sidebarCollapsed],
  () =>
    nextTick(() => {
      lastSizeChange = performance.now()
      fitDeferred()
    })
)

watch(
  () => props.visible,
  (v) => {
    if (v) nextTick(() => { doFit(); if (props.focused && !focusInTabStrip()) focusTerminal() })
    // Hidden behind another page (v-show) but still mounted: without this the
    // xterm textarea keeps document.activeElement and swallows typing meant
    // for the page now on screen.
    else {
      term?.blur()
      // A menu left open while hidden would reappear over the terminal on return.
      menu.open = false
    }
  }
)

// Asked from outside (a host opened from the rail): take the keyboard if this
// is the pane that should have it. Twice: once now, once after a connect that
// is still mounting the terminal has settled.
watch(
  () => store.termFocusTick,
  () => {
    // Checked after the render, not before: a click on another tab switches it and asks for
    // focus in one go, and this pane only learns it is the focused one with that render.
    const take = (): void => {
      if (props.focused && props.visible) focusTerminal()
    }
    nextTick(take)
    setTimeout(take, 120)
  }
)

// Clicking a sibling pane makes this one active → pull focus to it.
watch(
  () => props.focused,
  (f) => {
    if (f && props.visible) nextTick(() => { if (!focusInTabStrip()) focusTerminal() })
    // Leaving this pane (another pane clicked, or the terminal page left):
    // drop DOM focus so keystrokes don't keep going to this live SSH session.
    else {
      term?.blur()
      menu.open = false
    }
  }
)

// Restyle live terminals when the day/night theme changes.
watch(mode, () => {
  if (term) term.options.theme = currentTheme()
})

// Apply a user-selected terminal color scheme (global or per-host) live.
watch([() => store.terminalTheme, hostThemeId], () => {
  if (term) term.options.theme = currentTheme()
})

// Keep every terminal's font size in sync with the shared setting.
watch(fontSize, (s) => {
  if (term) {
    term.options.fontSize = s
    webgl?.clearTextureAtlas()
    doFit()
  }
})

// Live-apply terminal appearance settings. The WebGL renderer caches glyphs in a
// texture atlas; a font-family change at the same size leaves stale glyphs unless
// we clear it, so the switch would otherwise appear to do nothing.
watch(
  () => store.terminalFontFamily,
  (f) => {
    if (term) {
      term.options.fontFamily = fontFamilyFor(hostFontFamily.value || f)
      webgl?.clearTextureAtlas()
      doFit()
    }
  }
)
watch(
  hostFontFamily,
  (f) => {
    if (term) {
      term.options.fontFamily = fontFamilyFor(f || store.terminalFontFamily)
      webgl?.clearTextureAtlas()
      doFit()
    }
  }
)
watch(
  () => [store.terminalCursor, props.solidCursor] as const,
  ([c, solid]) => {
    if (term) term.options.cursorStyle = solid ? 'block' : c
  }
)

defineExpose({
  focus: () => focusTerminal()
})

onBeforeUnmount(() => {
  unmounted = true
  // Remember the terminal modes so a remounted terminal (pane split) can
  // re-assert them on top of the replayed history.
  if (term) saveTerminalModes(props.sessionId, term)
  if (fitTimer) clearTimeout(fitTimer)
  dprMql?.removeEventListener('change', onDprChange)
  dprMql = null
  imeAbort.abort()
  offData?.()
  offLogFailed?.()
  ro?.disconnect()
  canvasRo?.disconnect()
  cancelPendingFit()
  term?.dispose()
  term = null
  webgl = null
})
</script>

<template>
  <div class="term-wrap" @contextmenu="onContextMenu" @auxclick="onAuxClick">
    <!-- Padding lives on this wrapper, NOT on `.term`. FitAddon measures
         `.term` and subtracts only the padding of xterm's own root, so padding
         on `.term` was invisible to it: rows were computed for the full height
         while the grid had 16px less, and the last row was clipped. With the
         padding outside, the measured height and the usable height agree. -->
    <div class="term-pad" :style="{ background: currentTheme().background }">
      <div ref="el" class="term" />
    </div>

    <div v-if="searchBar.open" class="search-bar" @mousedown.stop>
      <input
        ref="searchEl"
        v-model="searchBar.query"
        class="sb-input"
        :class="{ 'no-match': searchBar.query && (searchHits.count === 0 || searchBar.invalid) }"
        :title="searchBar.invalid ? t('term.regexInvalid') : ''"
        :placeholder="t('term.searchPlaceholder')"
        spellcheck="false"
        @keydown.enter.exact="onSearchEnter($event, true)"
        @keydown.shift.enter="onSearchEnter($event, false)"
        @keydown.esc="onSearchEsc($event)"
        @compositionstart="searchComposing = true"
        @compositionend="onSearchCompositionEnd"
        @input="onSearchInput"
      />
      <span v-if="searchBar.query" class="sb-count" :class="{ none: searchHits.count === 0 }" role="status" aria-live="polite">
        {{ searchCountLabel }}
      </span>
      <button class="sb-btn case" :class="{ on: searchBar.caseSensitive || searchBar.regex }" :disabled="searchBar.regex" :title="searchBar.regex ? t('term.regexCaseTip') : t('term.caseTip')" @click="toggleCase">Aa</button>
      <button class="sb-btn regex" :class="{ on: searchBar.regex, bad: searchBar.invalid }" :title="t('term.regexTip')" :aria-label="t('term.regexTip')" :aria-pressed="searchBar.regex" @click="toggleRegex">.*</button>
      <button class="sb-btn" :title="t('term.prevTip')" :aria-label="t('term.prevTip')" @click="runSearch(false)"><Icon name="chevron-up" :size="15" /></button>
      <button class="sb-btn" :title="t('term.nextTip')" :aria-label="t('term.nextTip')" @click="runSearch(true)"><Icon name="chevron-down" :size="15" /></button>
      <button class="sb-btn" :title="t('term.closeTip')" :aria-label="t('term.closeTip')" @click="closeSearch"><Icon name="close" :size="15" /></button>
    </div>

    <div v-if="scrolledUp" class="follow-bar" @mousedown.stop>
      <button class="follow-btn" :title="t('term.followTip')" @click="jumpFollow">
        <Icon name="arrow-down" :size="13" />
        <span>{{ t('term.follow') }}</span>
      </button>
    </div>

    <div v-if="menu.open" class="ctx-overlay" @mousedown="menu.open = false" @contextmenu.prevent.stop="menu.open = false" @auxclick.stop>
      <div ref="menuEl" class="ctx" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @mousedown.stop>
        <button :disabled="!menu.hasSel && !menu.appCopy" @click="runMenu(copyFromMenu)">
          <span>{{ t('term.copy') }}</span><span class="k">{{ modKey }}+C</span>
        </button>
        <div v-if="!menu.hasSel && !menu.appCopy && menu.mouseApp" class="hint">{{ t(isMac ? 'term.optionSelectHint' : 'term.shiftSelectHint') }}</div>
        <button @click="runMenu(pasteClipboard)">
          <span>{{ t('term.paste') }}</span><span class="k">{{ modKey }}+V</span>
        </button>
        <div class="sep" />
        <button @click="runMenu(openSearch)"><span>{{ t('term.find') }}</span><span class="k">{{ modKey }}+F</span></button>
        <button @click="runMenu(selectAll)"><span>{{ t('term.selectAll') }}</span></button>
        <button @click="runMenu(copyAllOutput)"><span>{{ t('term.copyAll') }}</span></button>
        <button @click="runMenu(() => void saveOutput())"><span>{{ t('term.saveOutput') }}</span></button>
        <button @click="runMenu(scrollToBottom)"><span>{{ t('term.scrollBottom') }}</span></button>
        <button @click="runMenu(toggleFollow)">
          <span>{{ t('term.follow') }}</span>
          <span class="k" :class="followOutput ? 'on' : ''">{{ followOutput ? t('term.on') : t('term.off') }}</span>
        </button>
        <button @click="runMenu(clearTerm)"><span>{{ t('term.clear') }}</span></button>
        <div class="sep" />
        <button @click="runMenu(toggleLog)">
          <span>{{ logOn ? t('term.logStop') : t('term.logStart') }}</span>
          <span class="k" :class="logOn ? 'on' : ''">{{ logOn ? t('term.on') : t('term.off') }}</span>
        </button>
        <button @click="runMenu(reconnectFromMenu)">
          <span>{{ t('app.reconnect') }}</span>
        </button>
        <button :disabled="!paneConnected" @click="runMenu(disconnectFromMenu)">
          <span>{{ t('term.disconnect') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.term-wrap {
  position: relative;
  width: 100%;
  height: 100%;
}
.term-pad {
  width: 100%;
  height: 100%;
  padding: 8px 4px 8px 12px;
  /* The background comes from the inline style (the current terminal theme).
     `--bg` is the app background, which differs from a preset theme's own
     colour: with the row count now exact, the band under the last row is up to
     a full line tall, so it was a visible stripe of the wrong colour. */
}
.term {
  width: 100%;
  height: 100%;
}
.search-bar {
  position: absolute;
  top: 10px;
  right: 16px;
  /* Never wider than the pane: at ~355px it was clipped on any split. */
  max-width: calc(100% - 32px);
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 5px 6px;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow);
}
.sb-input {
  flex: 1 1 auto;
  width: 180px;
  min-width: 60px;
  height: 26px;
  padding: 0 8px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 5px;
  outline: none;
  font-size: 12.5px;
}
.sb-input:focus {
  border-color: var(--accent);
}
/* A query that matches nothing gets the same red as a failed action. */
.sb-input.no-match {
  border-color: var(--danger);
}
.sb-count {
  min-width: 48px;
  padding: 0 2px;
  text-align: center;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-dim);
  user-select: none;
}
.sb-count.none {
  color: var(--danger);
}
.sb-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 13px;
  color: var(--text-dim);
}
.sb-btn:hover {
  background: var(--bg-elev-2);
  color: var(--text);
}
.sb-btn.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.sb-btn.bad {
  color: var(--danger);
}
.sb-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.ctx-overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
}
.ctx {
  position: fixed;
  min-width: 172px;
  padding: 5px;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-menu);
  box-shadow: var(--shadow);
}
.ctx button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  width: 100%;
  padding: 7px 10px;
  border-radius: var(--r-item);
  font-size: 13px;
  color: var(--text);
  text-align: left;
}
.ctx button:hover:not(:disabled) {
  background: var(--accent-soft);
}
.ctx button:disabled {
  color: var(--text-faint);
  cursor: default;
}
.ctx .k {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
}
.ctx .k.on {
  color: var(--accent);
}
.ctx .hint {
  padding: 0 10px 6px;
  font-size: 11.5px;
  color: var(--text-faint);
}
.ctx .sep {
  height: 1px;
  margin: 5px 4px;
  background: var(--border);
}
.follow-bar {
  position: absolute;
  bottom: 12px;
  right: 16px;
  z-index: 55;
}
.follow-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border-radius: 999px;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow);
  color: var(--text-dim);
  font-size: 12px;
  transition: background 0.12s, color 0.12s;
}
.follow-btn:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
