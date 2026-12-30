<script setup lang="ts">
import { formatFingerprint } from '../../../shared/hostKey'
import { ref, computed, watch, nextTick, reactive, onMounted, onBeforeUnmount } from 'vue'
import { useSessions } from '../stores/sessions'
import Icon from './Icon.vue'
import {
  SHORTCUT_GROUPS,
  DEFAULT_BINDINGS,
  REBINDABLE_ACTIONS,
  canonicalChord,
  basePhysicalKey,
  type RebindableAction
} from '../lib/shortcuts'
import { splitShortcutChips } from '../lib/shortcutChips'
import { contrastRatio, formatRatio, meetsAA, nudgeToContrast } from '../lib/contrast'
import { PRESETS } from '../lib/terminalThemes'
import { useI18n } from '../lib/i18n'
import { mainErrorOr } from '../lib/mainError'
import { ipcReason } from '../lib/ipcError'
import { useToast } from '../composables/toast'
import { useConfirm } from '../composables/confirm'
import { useTheme } from '../composables/theme'
import type { SettingsTab } from '../stores/sessions'
import type { KnownHostEntry, KnownHostsImportResult } from '../../../shared/types'
import { isMac, isWin } from '../composables/platform'
import { isImeKey } from '../lib/ime'

const store = useSessions()
const { langPref, setLang, t } = useI18n()
const { pref: themePref, setPref: setThemePref, mode: themeMode } = useTheme()
const { toast } = useToast()
const { confirm } = useConfirm()

const TABS: { id: SettingsTab; label: string; icon: string }[] = [
  { id: 'general', label: '', icon: 'settings' },
  { id: 'terminal', label: '', icon: 'terminal' },
  { id: 'connection', label: '', icon: 'server' },
  { id: 'security', label: '', icon: 'shield' },
  { id: 'keys', label: '', icon: 'keyboard' }
]

const modKey = isMac ? '⌘' : 'Ctrl'
const withMod = (t: string): string => t.split('Mod').join(modKey)

// Chip labels. macOS spells its modifiers as symbols, and DOM key names
// (ArrowRight…) would otherwise be shown to the user verbatim.
const MAC_MOD_SYMBOL: Record<string, string> = { Shift: '⇧', Alt: '⌥', Ctrl: '⌃' }
const KEY_LABEL: Record<string, string> = {
  ArrowRight: '→',
  ArrowLeft: '←',
  ArrowUp: '↑',
  ArrowDown: '↓'
}
function chipLabel(part: string): string {
  if (part === 'Mod') return modKey
  // Pointer "keys" are words, not glyphs, so they go through i18n. Spelled out
  // as literals so the i18n linter can see them.
  if (part === 'MouseRight') return t('kbd.mouseRight')
  if (part === 'MouseWheel') return t('kbd.mouseWheel')
  if (isMac && MAC_MOD_SYMBOL[part]) return MAC_MOD_SYMBOL[part]
  return KEY_LABEL[part] ?? part
}

/** Splits a spec into chip groups and the separators between them:
 *  "Mod+1 … Mod+8" renders as [Ctrl][1] … [Ctrl][8]. */
function parts(keys: string): { chord?: string[]; sep?: string }[] {
  return splitShortcutChips(keys).map((piece) =>
    'sep' in piece
      ? { sep: piece.sep === 'or' ? t('kbd.or') : '…' }
      : { chord: piece.chord.map(chipLabel) }
  )
}

const groups = SHORTCUT_GROUPS
// Returns the translated note for a shortcut key, or '' when none exists.
function hintOf(key: string): string {
  const k = 'sck.' + key + 'Hint'
  const v = t(k)
  return v !== k ? v : ''
}

// ---- rebindable app shortcuts ----
const recording = ref<RebindableAction | null>(null)
const recCaptureEl = ref<HTMLElement>()
watch(recording, async (r) => {
  if (r) {
    await nextTick()
    recCaptureEl.value?.focus()
  }
})
// Maps a rebindable action to its i18n description key in the shortcut list.
const DESC_KEY: Record<RebindableAction, string> = {
  palette: 'palette',
  palette2: 'palette2',
  newTab: 'newTab',
  closeTab: 'closeTab',
  reopenTab: 'reopenTab',
  reconnect: 'reconnect',
  nextTab: 'nextTab',
  prevTab: 'prevTab',
  moveTabLeft: 'moveTabLeft',
  moveTabRight: 'moveTabRight',
  split: 'split',
  splitCol: 'splitCol',
  focus: 'focus',
  closePane: 'closePane',
  broadcast: 'broadcast',
  sftp: 'sftp',
  history: 'history',
  settings: 'settings',
  shortcuts: 'shortcuts',
  zoomIn: 'zoom',
  zoomOut: 'zoom',
  zoomReset: 'resetZoom'
}
function bindingOf(id: RebindableAction): string {
  return store.keybindings[id] ?? DEFAULT_BINDINGS[id]
}
function startRecord(id: RebindableAction): void {
  recording.value = id
}
/** Chords the app acts on regardless of the rebindable table: the number jump in
   *  App.vue, and the terminal's copy / paste / find. Recording one of these used
   *  to be accepted and then never fired, while the action's old binding was gone. */
const RESERVED_CHORDS = [
  ...Array.from({ length: 9 }, (_, i) => `Mod+${i + 1}`),
  'Mod+c',
  'Mod+v',
  'Mod+f',
  // App.vue 里写死的侧栏折叠(Mod+B),不经过可重绑表。
  'Mod+b',
  // 非 macOS 上终端里写死的 Ctrl+Shift+C/V 复制 / 粘贴(TerminalView 拦下后事件仍会冒到窗口)。
  ...(isMac ? [] : ['Mod+Shift+c', 'Mod+Shift+v'])
]
function isReservedChord(chord: string): boolean {
  const canon = canonicalChord(chord, isMac)
  return !!canon && RESERVED_CHORDS.some((r) => canonicalChord(r, isMac) === canon)
}
function recordChord(e: KeyboardEvent, id: RebindableAction): void {
  // The chord being recorded must not also run (Ctrl+1 jumping to tab 1).
  e.preventDefault()
  e.stopPropagation()
  if (e.key === 'Escape') {
    recording.value = null
    return
  }
  const mods = []
  // Mod is ⌘ on macOS and Ctrl elsewhere. On a Mac the two must stay distinct:
  // folding Ctrl into Mod stored a Ctrl chord as a ⌘ one, so the keys the user
  // had just pressed then did nothing. Off macOS the old reading is kept, where
  // Mod already matches either.
  if (isMac ? e.metaKey : e.ctrlKey || e.metaKey) mods.push('Mod')
  if (isMac && e.ctrlKey) mods.push('Ctrl')
  if (e.shiftKey) mods.push('Shift')
  if (e.altKey) mods.push('Alt')
  // A chord has to end in a real key. Ctrl+Shift alone used to store
  // "Mod+Shift+Shift" — nothing can ever match that, and it had already
  // replaced the action's working default.
  if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta' || e.key === 'AltGraph') return
  // Dead / Unidentified / Process never match a real key, and '+' is the chord
  // separator: storing "Mod+Shift++" parsed to an empty key, which then matched
  // every event with those modifiers.
  if (e.key === 'Dead' || e.key === 'Unidentified' || e.key === 'Process' || e.key === '+') return
  if (!mods.length) return // require at least one modifier to avoid eating typing
  let key = e.key
  if (key === ' ') key = 'Space'
  // macOS composes Option+letter into a glyph — ⌥D arrives as "∂" — which would
  // be stored and shown to the user in place of the letter. Take the physical
  // key instead; chordMatches knows to fall back to it the same way.
  const physical = basePhysicalKey(e)
  if (isMac && e.altKey && physical) key = physical
  const chord = [...mods, key].join('+')
  // Reject a collision with another action's effective binding (a user override
  // on another action, or a default we haven't overridden). Same action is fine.
  const owner = conflictOwner(chord, id)
  if (owner) {
    toast(t('set.sc.conflict', { other: t('sck.' + DESC_KEY[owner]) }), 'error')
    return
  }
  if (isReservedChord(chord)) {
    toast(t('set.sc.reserved'), 'error')
    return
  }
  const prev = store.keybindings
  const next = { ...store.keybindings, [id]: chord }
  store.keybindings = next
  recording.value = null
  // 写盘失败要把键位改回去:否则这次会话能用、重启就没了,和对话框显示的对不上。
  void store.saveSetting('keybindings', next).then((ok) => {
    if (!ok) store.keybindings = prev
  })
}
/** Returns another rebindable action whose effective chord collides, if any. */
function conflictOwner(chord: string, id: RebindableAction): RebindableAction | undefined {
  for (const action of REBINDABLE_ACTIONS) {
    if (action === id) continue
    if (canonicalChord(chord, isMac) && canonicalChord(chord, isMac) === canonicalChord(bindingOf(action), isMac)) {
      return action
    }
  }
  return undefined
}
async function resetBinding(id: RebindableAction): Promise<void> {
  const prev = store.keybindings
  const next = { ...store.keybindings }
  delete next[id]
  store.keybindings = next
  if (!(await store.saveSetting('keybindings', next))) store.keybindings = prev
}
const dialogEl = ref<HTMLElement>()

// Each tab is its own page: opening one must start at its top, not wherever
// the previous tab happened to be scrolled to.
watch(
  () => store.settingsTab,
  () => {
    if (dialogEl.value) dialogEl.value.scrollTop = 0
    // The key-capture element lives inside the Shortcuts tab: leaving the tab
    // unmounts it, so a recording in progress would be stuck with no input.
    recording.value = null
  }
)

// Focus the dialog on open so Esc (bound below) works without a prior click.
watch(
  () => store.settingsOpen,
  (o) => {
    if (o) nextTick(() => dialogEl.value?.focus())
  }
)
// Load the connection audit log each time the security tab is shown.
// The dialog is only mounted while open, so opening 设置 straight onto the
// security tab starts with `true` already and this watcher never fires —
// `onMounted` below covers that case (an immediate watch here would run during
// setup before the refs used by the loaders are initialized).
watch(
  () => store.settingsOpen && store.settingsTab === 'security',
  (show) => {
    if (show) {
      void loadConnLog()
      void loadHelloStatus()
      void loadSecretsStatus()
    }
  }
)

async function pickEditor(): Promise<void> {
  const p = await window.api.pickExecutable()
  if (!p) return
  // Optimistic, with rollback: a refused write used to leave the input showing
  // a program that was never stored.
  const prev = store.externalEditor
  store.externalEditor = p
  try {
    const r = await window.api.settings.set('externalEditor', p)
    if (r && r.ok === false) throw new Error(r.error ?? '')
  } catch {
    store.externalEditor = prev
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function clearEditor(): Promise<void> {
  const prev = store.externalEditor
  store.externalEditor = null
  try {
    const r = await window.api.settings.set('externalEditor', '')
    if (r && r.ok === false) throw new Error(r.error ?? '')
  } catch {
    store.externalEditor = prev
    toast(t('set.gen.writeFail'), 'error')
  }
}


// ---- per-extension default openers ----
const openerForm = reactive({ ext: '', program: '' })
async function pickOpenerProgram(): Promise<void> {
  const p = await window.api.pickExecutable()
  if (p) openerForm.program = p
}
async function upsertOpener(): Promise<void> {
  const ext = openerForm.ext.trim().toLowerCase().replace(/^\./, '')
  if (!ext || !openerForm.program) return
  const prev = store.fileOpeners
  const next = { ...store.fileOpeners, [ext]: openerForm.program }
  store.fileOpeners = next
  try {
    const r = await window.api.settings.set('fileOpeners', next)
    if (r && r.ok === false) throw new Error(r.error ?? '')
  } catch {
    store.fileOpeners = prev
    toast(t('set.gen.writeFail'), 'error')
    return
  }
  openerForm.ext = ''
  openerForm.program = ''
}
async function setOpenerProgram(ext: string): Promise<void> {
  const p = await window.api.pickExecutable()
  if (!p) return
  const prev = store.fileOpeners
  const next = { ...store.fileOpeners, [ext]: p }
  store.fileOpeners = next
  try {
    const r = await window.api.settings.set('fileOpeners', next)
    if (r && r.ok === false) throw new Error(r.error ?? '')
  } catch {
    store.fileOpeners = prev
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function removeOpener(ext: string): Promise<void> {
  const prev = store.fileOpeners
  const next = { ...store.fileOpeners }
  delete next[ext]
  store.fileOpeners = next
  try {
    const r = await window.api.settings.set('fileOpeners', next)
    if (r && r.ok === false) throw new Error(r.error ?? '')
  } catch {
    store.fileOpeners = prev
    toast(t('set.gen.writeFail'), 'error')
  }
}

// ---- custom accent color ('' = theme default) ----
/** 上一次确认落盘的颜色(失败时回滚到这里)。 */
let savedAccent: string | null = null
function onAccent(e: Event): void {
  if (savedAccent === null) savedAccent = store.accentColor
  store.accentColor = (e.target as HTMLInputElement).value
}
function commitAccent(): void {
  const v = store.accentColor
  const prev = savedAccent ?? ''
  void store.saveSetting('accentColor', v).then((ok) => {
    if (ok) savedAccent = v
    else if (store.accentColor === v) store.accentColor = prev
  })
}
async function clearAccent(): Promise<void> {
  const prev = store.accentColor
  store.accentColor = ''
  if (!(await store.saveSetting('accentColor', ''))) store.accentColor = prev
  else savedAccent = ''
}

/** Swatch shown when no custom accent is set — must match the theme default
 *  in global.css (--accent is #d4d4d4 dark / #2c68df light; both clear 4.5:1 as label text, which scripts/check-contrast.mjs enforces). */
const accentSwatch = computed(() =>
  store.accentColor || (themeMode.value === 'light' ? '#2c68df' : '#d4d4d4')
)

/** The surface the accent is read against when it is used as label text (66
 *  places). Mirrors the tokens in global.css. */
const accentBg = computed(() => (themeMode.value === 'light' ? '#f7f8fa' : '#0e0f12'))
const accentRatio = computed(() => contrastRatio(accentSwatch.value, accentBg.value))
/** Only a CUSTOM accent can be unreadable — the two built-ins were chosen to
 *  clear AA, and scripts/check-contrast.mjs guards them in CI. That script can
 *  only see static CSS, though: a color picked at runtime is set inline by
 *  App.vue and bypasses it entirely, so the picker carries its own floor. */
const accentLow = computed(
  () => !!store.accentColor && !meetsAA(store.accentColor, accentBg.value)
)
/** The smallest move (toward black on light, white on dark) that clears the
 *  floor, so the user's hue survives instead of being replaced. */
function fixAccent(): void {
  const prev = store.accentColor
  store.accentColor = nudgeToContrast(store.accentColor, accentBg.value)
  const v = store.accentColor
  void store.saveSetting('accentColor', v).then((ok) => {
    if (ok) savedAccent = v
    else if (store.accentColor === v) store.accentColor = prev
  })
}

const cursorOptions = computed(() => [
  { v: 'bar', label: t('set.term.cursorBar') },
  { v: 'block', label: t('set.term.cursorBlock') },
  { v: 'underline', label: t('set.term.cursorUnderline') }
] as const)

// Common monospace fonts to pick from; empty value = app default stack.
const fontOptions = [
  'Cascadia Code',
  'Cascadia Mono',
  'JetBrains Mono',
  'Fira Code',
  'Source Code Pro',
  'Consolas',
  'Courier New',
  'Menlo',
  'Monaco',
  'Ubuntu Mono',
  'SF Mono'
]
// Include a previously-saved custom font so the select reflects the real value.
const fontList = computed(() => {
  const f = store.terminalFontFamily
  return f && !fontOptions.includes(f) ? [f, ...fontOptions] : fontOptions
})

function setCursor(c: 'bar' | 'block' | 'underline'): void {
  const prev = store.terminalCursor
  store.terminalCursor = c
  void store.saveSetting('terminalCursor', c).then((ok) => {
    if (!ok) store.terminalCursor = prev
  })
}
function onFont(e: Event): void {
  const prev = store.terminalFontFamily
  const v = (e.target as HTMLInputElement).value
  store.terminalFontFamily = v
  void store.saveSetting('terminalFontFamily', v).then((ok) => {
    if (!ok) store.terminalFontFamily = prev
  })
}
function onTheme(e: Event): void {
  const prev = store.terminalTheme
  const v = (e.target as HTMLInputElement).value
  store.terminalTheme = v
  void store.saveSetting('terminalTheme', v).then((ok) => {
    if (!ok) store.terminalTheme = prev
  })
}
async function toggleConfirmPaste(): Promise<void> {
  const next = !store.confirmPaste
  store.confirmPaste = next
  try {
    const r = await window.api.settings.set('confirmPaste', next)
    if (r && r.ok === false) {
      store.confirmPaste = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.confirmPaste = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleSanitizePaste(): Promise<void> {
  const next = !store.sanitizePaste
  store.sanitizePaste = next
  try {
    const r = await window.api.settings.set('sanitizePaste', next)
    if (r && r.ok === false) {
      store.sanitizePaste = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.sanitizePaste = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleAllowRemoteClipboard(): Promise<void> {
  const next = !store.allowRemoteClipboard
  store.allowRemoteClipboard = next
  try {
    const r = await window.api.settings.set('allowRemoteClipboard', next)
    if (r && r.ok === false) {
      store.allowRemoteClipboard = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.allowRemoteClipboard = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}

async function toggleMiddleClickPaste(): Promise<void> {
  const next = !store.middleClickPaste
  store.middleClickPaste = next
  try {
    const r = await window.api.settings.set('middleClickPaste', next)
    if (r && r.ok === false) {
      store.middleClickPaste = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.middleClickPaste = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleRightClickPaste(): Promise<void> {
  const next = !store.rightClickPaste
  store.rightClickPaste = next
  try {
    const r = await window.api.settings.set('rightClickPaste', next)
    if (r && r.ok === false) {
      store.rightClickPaste = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.rightClickPaste = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
/** 夹到边界后的值若和 store 原值相同,Vue 不会回写 DOM(:value 没变),输入框会留着
 *  用户打的 0 / 6000 —— 手动同步一次。 */
function syncNumberBox(el: HTMLInputElement, n: number): void {
  if (el.value !== String(n)) el.value = String(n)
}
function onKeepalive(e: Event): void {
  // Clearing mid-edit must not persist a default (0 = keepalive off) and must
  // not get the box forced back to the stored value before retyping.
  const el = e.target as HTMLInputElement
  const raw = el.value
  if (raw.trim() === '') return
  const p = parseInt(raw, 10)
  const n = Math.max(0, Math.min(600, Number.isNaN(p) ? 0 : p))
  const prev = store.keepaliveSec
  store.keepaliveSec = n
  syncNumberBox(el, n)
  void store.saveSetting('keepaliveSec', n).then((ok) => {
    if (!ok) store.keepaliveSec = prev
  })
}
function onTimeout(e: Event): void {
  const el = e.target as HTMLInputElement
  const raw = el.value
  if (raw.trim() === '') return
  const p = parseInt(raw, 10)
  const n = Math.max(1, Math.min(300, Number.isNaN(p) ? 20 : p))
  const prev = store.connectTimeoutSec
  store.connectTimeoutSec = n
  syncNumberBox(el, n)
  void store.saveSetting('connectTimeoutSec', n).then((ok) => {
    if (!ok) store.connectTimeoutSec = prev
  })
}
function onRetries(e: Event): void {
  const el = e.target as HTMLInputElement
  const raw = el.value
  if (raw.trim() === '') return
  const p = parseInt(raw, 10)
  const n = Math.max(0, Math.min(30, Number.isNaN(p) ? 0 : p))
  const prev = store.connectRetries
  store.connectRetries = n
  syncNumberBox(el, n)
  void store.saveSetting('connectRetries', n).then((ok) => {
    if (!ok) store.connectRetries = prev
  })
}
function onConcurrency(e: Event): void {
  const el = e.target as HTMLInputElement
  const raw = el.value
  if (raw.trim() === '') return
  const p = parseInt(raw, 10)
  const n = Math.max(1, Math.min(32, Number.isNaN(p) ? 4 : p))
  const prev = store.transferConcurrency
  store.transferConcurrency = n
  syncNumberBox(el, n)
  void store.saveSetting('transferConcurrency', n).then((ok) => {
    if (!ok) store.transferConcurrency = prev
  })
}
async function toggleAutoDetectOs(): Promise<void> {
  const next = !store.autoDetectOs
  store.autoDetectOs = next
  try {
    const r = await window.api.settings.set('autoDetectOs', next)
    if (r && r.ok === false) {
      store.autoDetectOs = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.autoDetectOs = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleVerifyChecksums(): Promise<void> {
  const next = !store.verifyChecksums
  store.verifyChecksums = next
  try {
    const r = await window.api.settings.set('verifyChecksums', next)
    if (r && r.ok === false) {
      store.verifyChecksums = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.verifyChecksums = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
function onRate(e: Event): void {
  const el = e.target as HTMLInputElement
  const raw = el.value
  if (raw.trim() === '') return
  const p = parseInt(raw, 10)
  const n = Math.max(0, Math.min(131072, Number.isNaN(p) ? 0 : p))
  const prev = store.transferRateKbps
  store.transferRateKbps = n
  syncNumberBox(el, n)
  void store.saveSetting('transferRateKbps', n).then((ok) => {
    if (!ok) store.transferRateKbps = prev
  })
}
async function toggleShell(): Promise<void> {
  const next = !store.shellIntegration
  store.shellIntegration = next
  try {
    const r = await window.api.settings.set('shellIntegration', next)
    if (r && r.ok === false) {
      store.shellIntegration = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.shellIntegration = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleRestore(): Promise<void> {
  const next = !store.restoreTabs
  store.restoreTabs = next
  try {
    const r = await window.api.settings.set('restoreTabs', next)
    if (r && r.ok === false) {
      store.restoreTabs = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.restoreTabs = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleAutoReconnect(): Promise<void> {
  const next = !store.autoReconnect
  store.autoReconnect = next
  try {
    const r = await window.api.settings.set('autoReconnect', next)
    if (r && r.ok === false) {
      store.autoReconnect = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.autoReconnect = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleRestoreConnect(): Promise<void> {
  const next = !store.restoreConnect
  store.restoreConnect = next
  try {
    const r = await window.api.settings.set('restoreConnect', next)
    if (r && r.ok === false) {
      store.restoreConnect = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.restoreConnect = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleRestoreCwd(): Promise<void> {
  const next = !store.restoreCwd
  store.restoreCwd = next
  try {
    const r = await window.api.settings.set('restoreCwd', next)
    if (r && r.ok === false) {
      store.restoreCwd = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.restoreCwd = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleNotifications(): Promise<void> {
  const next = !store.notifications
  store.notifications = next
  try {
    const r = await window.api.settings.set('notifications', next)
    if (r && r.ok === false) {
      store.notifications = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.notifications = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleNotifySound(): Promise<void> {
  const next = !store.notifySound
  store.notifySound = next
  try {
    const r = await window.api.settings.set('notifySound', next)
    if (r && r.ok === false) {
      store.notifySound = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.notifySound = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleConfirmClose(): Promise<void> {
  const next = !store.confirmClose
  store.confirmClose = next
  try {
    const r = await window.api.settings.set('confirmClose', next)
    if (r && r.ok === false) {
      store.confirmClose = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.confirmClose = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleMinimizeToTray(): Promise<void> {
  const next = !store.minimizeToTray
  store.minimizeToTray = next
  try {
    const r = await window.api.settings.set('minimizeToTray', next)
    if (r && r.ok === false) {
      store.minimizeToTray = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.minimizeToTray = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleConnectionMultiplex(): Promise<void> {
  const next = !store.connectionMultiplex
  store.connectionMultiplex = next
  try {
    const r = await window.api.settings.set('connectionMultiplex', next)
    if (r && r.ok === false) {
      store.connectionMultiplex = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.connectionMultiplex = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
async function toggleTmuxOnConnect(): Promise<void> {
  const next = !store.tmuxOnConnect
  store.tmuxOnConnect = next
  try {
    const r = await window.api.settings.set('tmuxOnConnect', next)
    if (r && r.ok === false) {
      store.tmuxOnConnect = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.tmuxOnConnect = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}
function onTmuxSessionName(e: Event): void {
  const prev = store.tmuxSessionName
  const v = (e.target as HTMLInputElement).value
  store.tmuxSessionName = v
  void store.saveSetting('tmuxSessionName', v).then((ok) => {
    if (!ok) store.tmuxSessionName = prev
  })
}
const globalHotkey = reactive({ error: '' })
// The example has to be an Electron accelerator, and macOS spells it
// differently — a Mac user shown "Ctrl+Alt+X" would reasonably type "⌘⌥X",
// which Electron does not accept.
const globalShowHidePh = computed(() =>
  isMac ? t('set.gen.globalShowHidePhMac') : t('set.gen.globalShowHidePh')
)
const globalShowHideDesc = computed(() =>
  isMac ? t('set.gen.globalShowHideDescMac') : t('set.gen.globalShowHideDesc')
)
async function onGlobalShowHide(e: Event): Promise<void> {
  const v = (e.target as HTMLInputElement).value
  const r = await store.setGlobalShowHide(v)
  globalHotkey.error = r.ok
    ? ''
    : mainErrorOr(r.error, 'set.gen.globalShortcutErr', t)
}

// ---- Update check (electron-updater; GitHub releases feed) ----
const updateState = reactive({
  checking: false,
  fresh: false,
  latest: '',
  url: '',
  error: '',
  phase: '' as '' | 'available' | 'downloading' | 'downloaded',
  percent: 0
})
/** 展示文案按当前语言现取:error 里存的始终是主进程的稳定机器码(不是文案),
 *  所以切换语言时这句会跟着重新翻译 —— 存成品文案的话,切完语言它还停在旧语言。 */
const updateErrText = computed((): string => {
  const code = updateState.error
  if (!code) return ''
  return code === 'update-dev-mode'
    ? t('set.gen.updateDevMode')
    : mainErrorOr(code, 'set.gen.updateErr', t)
})
/** main 推来的状态迁移(自动检查、后台下载都走这里),与手动检查结果共用一份展示。
 *  error 只存稳定机器码(分类见 src/main/updater.ts),文案一律走 updateErrText。 */
function applyUpdateState(s: { phase: string; latest?: string; url?: string; percent?: number; error?: string; fresh?: boolean }): void {
  if (s.phase === 'checking') {
    updateState.checking = true
    updateState.error = ''
    // A new check supersedes the previous result: showing "Restart to install"
    // / "Up to date" / "Update available" next to "Checking…" is wrong.
    updateState.phase = ''
    updateState.percent = 0
    updateState.fresh = false
    updateState.latest = ''
    updateState.url = ''
    return
  }
  updateState.checking = false
  if (s.phase === 'available' || s.phase === 'downloading' || s.phase === 'downloaded') {
    updateState.fresh = false
    updateState.latest = s.latest ?? updateState.latest
    updateState.url = s.url ?? updateState.url
    updateState.phase = s.phase as typeof updateState.phase
    updateState.percent = s.percent ?? updateState.percent
    updateState.error = ''
  } else if (s.phase === 'idle') {
    updateState.phase = ''
    // 主进程的「无更新」带 fresh=true + latest=当前版本(见 updater.ts 的 not-available
    // 迁移):检查确认无更新后重开面板,回读到它显示「已是最新版本 X」,而不是
    // 「版本未知」;同时清掉过期错误(迟到的「无更新」清掉之前的「检查超时」)。
    // 无 fresh 的裸 idle = 从未检查过,照旧「版本未知」。
    updateState.fresh = !!s.fresh
    updateState.latest = s.fresh ? (s.latest ?? updateState.latest) : ''
    updateState.error = ''
  } else if (s.phase === 'error') {
    updateState.error = s.error ?? 'update-check-failed'
    // Main drops these on error; keeping them showed "Up to date" / "Restart to
    // install" / "Update available" together with the failure (and diverged
    // from getUpdateState).
    updateState.fresh = false
    updateState.phase = ''
    updateState.latest = ''
    updateState.url = ''
  }
}
let offUpdateState: (() => void) | null = null
onMounted(() => {
  // 先注册增量订阅,再发回读请求(顺序不能反):回读先发的话,若快照回包晚于一条
  // 已到达的广播,晚到的旧快照会把新态覆盖掉;先订阅再回读则广播不会落在空窗里。
  offUpdateState = window.api.onUpdateState(applyUpdateState)
  void window.api
    .getUpdateState()
    .then(applyUpdateState)
    .catch(() => undefined)
  // 打开设置时就直接落在「安全」页:上面的 watch 不会触发,在这里加载一次。
  if (store.settingsOpen && store.settingsTab === 'security') {
    void loadConnLog()
    void loadHelloStatus()
    void loadSecretsStatus()
  }
})
onBeforeUnmount(() => {
  offUpdateState?.()
  offUpdateState = null
})
async function checkForUpdates(): Promise<void> {
  if (updateState.checking) return
  updateState.checking = true
  updateState.error = ''
  updateState.phase = ''
  updateState.percent = 0
  updateState.fresh = false
  updateState.latest = ''
  updateState.url = ''
  try {
    const r = await window.api.checkUpdate()
    if (!r.ok) {
      // 只存码(update-dev-mode 也是一种码),文案交给 updateErrText 按当前语言取。
      updateState.error = r.error ?? 'update-check-failed'
      updateState.fresh = false
      return
    }
    updateState.fresh = !!r.fresh
    updateState.latest = r.latest ?? ''
    updateState.url = r.url ?? ''
    if (!r.fresh) updateState.phase = 'available'
  } finally {
    updateState.checking = false
  }
}
function openUpdatePage(): void {
  if (!updateState.url) return
  void window.api.openExternal(updateState.url).then((ok) => {
    if (!ok) toast(t('set.gen.updateOpenFail'), 'error')
  })
}
async function toggleAutoUpdateCheck(): Promise<void> {
  const next = !store.autoUpdateCheck
  store.autoUpdateCheck = next
  try {
    const r = await window.api.settings.set('autoUpdateCheck', next)
    if (!r.ok) {
      store.autoUpdateCheck = !next
      toast(t('set.gen.writeFail'), 'error')
    }
  } catch {
    store.autoUpdateCheck = !next
    toast(t('set.gen.writeFail'), 'error')
  }
}

// ---- command snippets ----
const snippetForm = reactive({
  open: false,
  id: '',
  title: '',
  text: '',
  confirm: false,
  group: '',
  hostId: '',
  defaultVars: ''
})
const savingSnippet = ref(false)
function startNewSnippet(): void {
  snippetForm.open = true
  snippetForm.id = ''
  snippetForm.title = ''
  snippetForm.text = ''
  snippetForm.confirm = false
  snippetForm.group = ''
  snippetForm.hostId = ''
  snippetForm.defaultVars = ''
}
function editSnippet(s: { id: string; title: string; text: string; confirm?: boolean; group?: string; hostId?: string; defaultVars?: Record<string, string> }): void {
  snippetForm.open = true
  snippetForm.id = s.id
  snippetForm.title = s.title
  snippetForm.text = s.text
  snippetForm.confirm = !!s.confirm
  snippetForm.group = s.group ?? ''
  snippetForm.hostId = s.hostId ?? ''
  snippetForm.defaultVars = Object.entries(s.defaultVars ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
}
function parseDefaultVars(s: string): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const line of s.split(/\n/)) {
    const idx = line.indexOf('=')
    if (idx < 0) continue
    const key = line.slice(0, idx).trim()
    if (key) out[key] = line.slice(idx + 1)
  }
  return Object.keys(out).length ? out : undefined
}
async function saveSnippet(): Promise<void> {
  if (savingSnippet.value || !snippetForm.title.trim() || !snippetForm.text.trim()) return
  savingSnippet.value = true
  try {
    await store.saveSnippet({
      id: snippetForm.id || `snip-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      title: snippetForm.title.trim(),
      text: snippetForm.text,
      confirm: snippetForm.confirm || undefined,
      group: snippetForm.group.trim() || undefined,
      defaultVars: parseDefaultVars(snippetForm.defaultVars),
      hostId: snippetForm.hostId || undefined
    })
    snippetForm.open = false
  } catch {
    toast(t('snip.saveFail'), 'error')
  } finally {
    savingSnippet.value = false
  }
}
async function deleteSnippet(id: string): Promise<void> {
  // Deleting a snippet is one-way; confirm first, naming it so a misclick on
  // the wrong row is obvious. Fall back to the id if the row is already gone.
  const title = store.snippets.find((s) => s.id === id)?.title ?? id
  const ok = await confirm(t('set.gen.snipDeleteConfirm', { title }), {
    title: t('set.gen.delete'),
    confirmText: t('set.gen.delete'),
    danger: true
  })
  if (!ok) return
  try {
    await store.deleteSnippet(id)
  } catch {
    toast(t('snip.deleteFail'), 'error')
  }
}
function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 54)
}
function hostLabel(id: string): string {
  return store.hosts.find((h) => h.id === id)?.label ?? id
}

async function importKnownHosts(): Promise<void> {
  let r: KnownHostsImportResult
  try {
    r = await window.api.knownHosts.import()
  } catch {
    toast(t('set.sec.knownImportFail'), 'error')
    return
  }
  if (!r.ok) {
    if (r.canceled) return
    if (r.error === 'known-hosts-corrupt') toast(t('set.sec.knownImportCorrupt'), 'error')
    else if (r.error === 'known-hosts-too-large') toast(t('set.sec.knownImportTooLarge'), 'error')
    else if (r.error === 'known-hosts-not-file') toast(t('set.sec.knownImportNotFile'), 'error')
    else toast(t('set.sec.knownImportFail'), 'error')
    return
  }
  await store.loadKnownHosts()
  const skipped =
    (r.skippedHashed ?? 0) +
    (r.skippedMarkers ?? 0) +
    (r.skippedPatterns ?? 0) +
    (r.skippedInvalid ?? 0)
  let msg = t('set.sec.knownImported', {
    hosts: r.hosts ?? 0,
    keys: r.keys ?? 0,
    added: r.addedKeys ?? 0
  })
  if (skipped) msg += ` · ${t('set.sec.knownImportSkipped', { n: skipped })}`
  toast(msg, (r.addedKeys ?? 0) > 0 ? 'success' : 'info')
}

async function forgetKnownHost(k: KnownHostEntry): Promise<void> {
  // Forgetting a trusted key is destructive: the next connect re-prompts (and
  // a changed key would otherwise be silently accepted). Confirm first.
  const ok = await confirm(t('set.sec.forgetConfirm', { host: `${k.host}:${k.port}` }), {
    title: t('set.sec.delete'),
    confirmText: t('set.sec.delete'),
    danger: true
  })
  if (!ok) return
  const r = await window.api.knownHosts.forget(k.host, k.port)
  if (!r?.ok) {
    toast(
      r?.error === 'known-hosts-corrupt'
        ? t('err.knownHostsUnreadable')
        : mainErrorOr(r?.error, 'set.sec.forgetFail', t),
      'error'
    )
    return
  }
  await store.loadKnownHosts()
}
/** Human age of a trusted host key ('' for unknown/too young to matter). */
function keyAge(firstSeen?: number): string {
  if (!firstSeen) return ''
  const days = Math.floor((Date.now() - firstSeen) / 86400000)
  if (days < 1) return ''
  if (days < 30) return `${days}d`
  if (days < 365) return `${Math.floor(days / 30)}mo`
  return `${Math.floor(days / 365)}y`
}
/** A host key trusted for more than a year is flagged — stale keys should be
 *  re-verified in case the host was rebuilt / re-keyed. */
function keyStale(firstSeen?: number): boolean {
  return !!firstSeen && Date.now() - firstSeen > 365 * 86400000
}
// ---- connection audit log ----
const connLog = ref<{ at: number; event: string; host: string; port: number; username: string; detail?: string; bytes?: number }[]>([])
const connLogError = ref('')
async function loadConnLog(): Promise<void> {
  try {
    connLog.value = await window.api.connLog.list()
    connLogError.value = ''
  } catch {
    connLogError.value = t('set.sec.connLogLoadFail')
    toast(connLogError.value, 'error')
  }
}
async function clearConnLog(): Promise<void> {
  // One-way wipe of the audit trail; everything else destructive here confirms
  // first, and a misclick on a danger button shouldn't erase the record.
  const ok = await confirm(t('set.sec.connLogClearConfirm'))
  if (!ok) return
  const r = await window.api.connLog.clear()
  if (!r.ok) {
    toast(t('set.sec.connLogClearFail'), 'error')
    return
  }
  connLog.value = []
}
const eventLabel = (e: string): string =>
  e === 'connect'
    ? t('set.sec.connConnect')
    : e === 'disconnect'
      ? t('set.sec.connDisconnect')
      : e === 'transfer'
        ? t('set.sec.connTransfer')
        : e === 'forward'
          ? t('set.sec.connForward')
          : t('set.sec.connError')
const connTime = (at: number): string => new Date(at).toLocaleString()
function fmtBytes(n: number): string {
  if (!n) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`
}
async function importSshConfig(): Promise<void> {
  let r: Awaited<ReturnType<typeof window.api.hosts.importSshConfig>>
  try {
    r = await window.api.hosts.importSshConfig()
  } catch (e) {
    toast(mainErrorOr(ipcReason(e), 'set.sec.importFail', t), 'error')
    return
  }
  if (!r.ok) {
    toast(
      r.error === 'ssh-config-missing'
        ? t('set.sec.sshConfigMissing')
        : mainErrorOr(r.error, 'set.sec.importFail', t),
      'error'
    )
    return
  }
  await store.loadHosts()
  await store.loadKnownHosts()
  if (r.count > 0) {
    toast(t('set.sec.importSshOk', { n: r.count }), 'success')
  } else if (!r.parsed) {
    // "Imported 0" has two very different causes; naming them saves a support
    // round-trip when the user just wrote ten hosts.
    toast(t('set.sec.importSshNoHost'), 'info')
  } else {
    toast(t('set.sec.importSshAllKnown', { n: r.parsed }), 'info')
  }
}
/** Maps the machine codes main returns for backup/restore into UI wording. */
function backupErr(err: string | undefined, fallbackKey: 'set.sec.exportFail' | 'set.sec.importFail'): string {
  if (err === 'app-locked') return t('app.locked')
  if (err === 'invalid-backup') return t('set.sec.invalidBackup')
  return mainErrorOr(err, fallbackKey, t)
}
async function exportHostsJson(): Promise<void> {
  const r = await window.api.hosts.exportJson()
  if (!r.ok && !r.canceled) toast(backupErr(r.error, 'set.sec.exportFail'), 'error')
  else if (r.ok) toast(`${t('set.sec.exported')} ${store.hosts.length} ${t('set.sec.hosts')}`, 'success')
}
async function importHostsJson(): Promise<void> {
  const res = await confirm(t('set.sec.importJsonConfirm'))
  if (!res) return
  const r = await window.api.hosts.importJson()
  if (!r.ok && !r.canceled) toast(backupErr(r.error, 'set.sec.importFail'), 'error')
  else if (r.ok) {
    await store.loadHosts()
    toast(`${t('set.sec.imported')} ${r.count ?? 0} ${t('set.sec.hosts')}`, 'success')
  }
}
async function exportSshConfig(): Promise<void> {
  const r = await window.api.hosts.exportSshConfig()
  if (!r.ok && !r.canceled) toast(backupErr(r.error, 'set.sec.exportFail'), 'error')
  else if (r.ok) toast(t('set.sec.exportedSsh'), 'success')
}

// ---- full data backup (hosts + secrets + snippets + snapshots + history) ----
const backupBusy = ref(false)
async function exportAllData(): Promise<void> {
  if (backupBusy.value) return
  backupBusy.value = true
  try {
    const r = await window.api.data.exportAll()
    if (!r.ok && !r.canceled) toast(backupErr(r.error, 'set.sec.exportFail'), 'error')
    else if (r.ok) toast(t('set.sec.exportedAll'), 'success')
  } finally {
    backupBusy.value = false
  }
}
async function importAllData(): Promise<void> {
  if (backupBusy.value) return
  const res = await confirm(t('set.sec.importAllConfirm'))
  if (!res) return
  backupBusy.value = true
  try {
    const r = await window.api.data.importAll()
    if (!r.ok && !r.canceled) {
      toast(backupErr(r.error, 'set.sec.importFail'), 'error')
    } else if (r.ok) {
      await Promise.all([
        store.loadHosts(),
        store.loadKnownHosts(),
        store.loadSnippets(),
        store.loadSnapshots(),
        store.loadTransferHistory()
      ])
      toast(t('set.sec.importedAll'), 'success')
    }
  } finally {
    backupBusy.value = false
  }
}
async function toggleAutoBackup(): Promise<void> {
  const prev = store.autoBackup
  store.autoBackup = !prev
  // Main reads the setting when rescheduling, so the write must land first.
  // A refused write must not leave the toggle claiming the new state.
  if (!(await store.saveSetting('autoBackup', store.autoBackup))) {
    store.autoBackup = prev
    return
  }
  await store.rescheduleBackup()
}
async function pickBackupDir(): Promise<void> {
  // Main owns this setting: it shows the dialog and stores the path itself.
  // The renderer naming a path would let a compromised UI point a plaintext
  // credential backup anywhere (including a UNC share).
  let r: { ok: boolean; canceled?: boolean; dir?: string; error?: string }
  try {
    r = await window.api.data.pickBackupDir()
  } catch {
    toast(t('set.sec.backupWriteFail'), 'error')
    return
  }
  if (r.ok && r.dir) {
    store.autoBackupDir = r.dir
    void store.rescheduleBackup()
  } else if (!r.ok && !r.canceled) {
    // Cancelling is not an error; a refused write is, and used to be silent.
    toast(t('set.sec.backupWriteFail'), 'error')
  }
}
async function onBackupHours(e: Event): Promise<void> {
  // Clearing must not snap back to 24h; values beyond the box's max were
  // persisted verbatim before (5000h ran the backup… never).
  const el = e.target as HTMLInputElement
  const raw = el.value
  if (raw.trim() === '') return
  const n = Math.round(Number(raw))
  if (!Number.isFinite(n) || n <= 0) {
    // Invalid text must not stay in the box while the stored value is unchanged.
    syncNumberBox(el, store.autoBackupEveryHours)
    return
  }
  const prev = store.autoBackupEveryHours
  const next = Math.min(720, Math.max(1, n))
  store.autoBackupEveryHours = next
  if (!(await store.saveSetting('autoBackupEveryHours', next))) {
    store.autoBackupEveryHours = prev
    el.value = String(prev)
    return
  }
  // Typing 5000 stored 720 but the box kept showing 5000 (the clamped value
  // equalled the stored one, so no re-render happened).
  syncNumberBox(el, next)
  await store.rescheduleBackup()
}
async function backupNow(): Promise<void> {
  if (backupBusy.value) return
  backupBusy.value = true
  try {
    // One call. A merge left a second implementation below, so a single click
    // wrote two backups (the toast de-duplicated, which hid it).
    const r = await window.api.data.backupNow()
    if (r.ok) {
      toast(t('set.sec.backupDone'), 'success')
      return
    }
    // Main answers with a code, not a sentence: "not configured" and "the write
    // failed" are different problems and must not share one message.
    const msg =
      r.error === 'app-locked'
        ? t('app.locked')
        : r.error === 'backup-not-configured'
          ? t('set.sec.backupNotConfigured')
          : r.error === 'backup-failed'
            ? t('set.sec.backupWriteFail')
            : (r.error ?? t('set.sec.backupFail'))
    toast(msg, 'error')
  } catch {
    // A rejected invoke must not leave backupBusy stuck (every backup button
    // disabled) with nothing said.
    toast(t('set.sec.backupFail'), 'error')
  } finally {
    backupBusy.value = false
  }
}

// ---- App master-lock ----
const lockNewPass = ref('')
const lockBusy = ref(false)

// ---- Secrets vault ----
// An unreadable vault makes save() refuse to write passwords (overwriting it
// would destroy data that may still be recoverable on the originating machine),
// so this is the only path back to being able to save a password again.
const secretsBad = ref(false)
const vaultBusy = ref(false)
async function loadSecretsStatus(): Promise<void> {
  try {
    secretsBad.value = (await window.api.hosts.secretsStatus()) === 'bad'
  } catch {
    // A transient status-IPC failure must not hide the Reset-vault recovery
    // section after a bad vault was already detected: keep the previous value.
  }
}
async function resetVault(): Promise<void> {
  if (vaultBusy.value) return
  const ok = await confirm(t('vault.resetConfirm'), { danger: true, confirmText: t('vault.reset') })
  if (!ok) return
  vaultBusy.value = true
  try {
    const done = await store.resetSecrets()
    if (done) secretsBad.value = false
  } finally {
    vaultBusy.value = false
  }
}
async function resetHostsFile(): Promise<void> {
  if (vaultBusy.value) return
  const ok = await confirm(t('vault.hostsResetConfirm'), {
    danger: true,
    confirmText: t('vault.hostsReset')
  })
  if (!ok) return
  vaultBusy.value = true
  try {
    await store.resetHosts()
  } finally {
    vaultBusy.value = false
  }
}
const helloSupported = ref(false)
const helloEnabled = ref(false)
const helloAvailable = ref<'available' | 'unavailable' | 'unsupported'>('unsupported')
const helloBusy = ref(false)
async function loadHelloStatus(): Promise<void> {
  if (!isWin) return
  try {
    const s = await window.api.userVerify.status()
    helloSupported.value = s.supported
    helloEnabled.value = s.enabled
    helloAvailable.value = s.available
  } catch { /* ignore */ }
}
/** 开关行是带 role=switch 的 label:键盘按空格时等同于点击它(只绑空格:ARIA switch 只要求空格,回车留给输入法)。 */
function clickSelf(e: Event): void {
  // 只处理焦点就在开关行自己身上的按键;行里将来若嵌了输入框 / 按钮,它们的空格不能被抢走。
  if (e.target !== e.currentTarget) return
  e.preventDefault()
  ;(e.currentTarget as HTMLElement).click()
}

async function toggleHello(): Promise<void> {
  if (!helloSupported.value || helloAvailable.value === 'unavailable' || helloBusy.value) return
  helloBusy.value = true
  try {
    const s = await window.api.userVerify.setEnabled(!helloEnabled.value)
    helloEnabled.value = s.enabled
    helloAvailable.value = s.available
    if (s.ok === false) toast(t('hello.saveFail'), 'error')
  } finally { helloBusy.value = false }
}
async function testHello(): Promise<void> {
  helloBusy.value = true
  try {
    const r = await window.api.userVerify.test()
    if (r.outcome === 'verified') toast(t('hello.testOk'), 'success')
    else toast(t('hello.testFail'), 'error')
  } finally { helloBusy.value = false }
}
const currentPass = ref('')
async function saveMasterLock(): Promise<void> {
  if (lockBusy.value) return
  if (!lockNewPass.value) {
    toast(t('lock.passReq'), 'error')
    return
  }
  lockBusy.value = true
  try {
    const r = await store.setMasterPassphrase(lockNewPass.value)
    if (r.ok) {
      lockNewPass.value = ''
      toast(t('lock.saved'), 'success')
    } else {
      toast(
        r.error === 'passphrase-empty'
          ? t('lock.passReq')
          : r.error === 'app-locked'
            ? t('app.locked')
            : (r.error ?? t('lock.saveFail')),
        'error'
      )
    }
  } finally {
    lockBusy.value = false
  }
}
async function unlockNow(): Promise<void> {
  if (lockBusy.value) return
  if (!currentPass.value) {
    toast(t('lock.passReq'), 'error')
    return
  }
  if (!currentPass.value || lockBusy.value) return
  lockBusy.value = true
  try {
    const ok = await store.unlockApp(currentPass.value)
    if (ok) {
      currentPass.value = ''
      await store.loadHosts()
      store.connectPendingAfterUnlock()
      toast(t('lock.unlocked'), 'success')
    } else {
      toast(t('lock.wrong'), 'error')
    }
  } finally {
    lockBusy.value = false
  }
}
async function lockApp(): Promise<void> {
  await store.lockNow()
  // 锁屏后对话框还挂在下面:别把刚才输入的当前口令留在输入框里。
  currentPass.value = ''
  toast(t('lock.lockedNow'), 'success')
}
async function disableMasterLock(): Promise<void> {
  if (lockBusy.value) return
  if (!currentPass.value) {
    toast(t('lock.passReq'), 'error')
    return
  }
  lockBusy.value = true
  try {
    const ok = await store.disableMasterLock(currentPass.value)
    if (ok) {
      currentPass.value = ''
      // Same refresh as unlockNow: while locked, host secrets are hidden, and
      // tabs deferred by restorePendingUnlock still wait for a reconnect.
      await store.loadHosts()
      store.connectPendingAfterUnlock()
      toast(t('lock.disabled'), 'success')
    } else {
      toast(t('lock.wrong'), 'error')
    }
  } catch {
    toast(t('lock.saveFail'), 'error')
  } finally {
    lockBusy.value = false
  }
}
async function resetMasterLock(): Promise<void> {
  if (lockBusy.value) return
  // Reset is verification-gated: enter the passphrase to confirm intent, so a
  // casual user cannot wipe the lock with one unguarded click.
  if (!currentPass.value) {
    toast(t('lock.passReq'), 'error')
    return
  }
  // Busy is held across the confirm too, so a double-click cannot stack two
  // confirmation dialogs (and two resets) on top of each other.
  lockBusy.value = true
  try {
    const res = await confirm(t('lock.resetConfirm'), { danger: true })
    if (!res) return
    const ok = await store.resetMasterLock(currentPass.value)
    if (ok) {
      currentPass.value = ''
      await store.loadHosts()
      store.connectPendingAfterUnlock()
      toast(t('lock.resetDone'), 'success')
    } else {
      toast(t('lock.wrong'), 'error')
    }
  } catch {
    toast(t('lock.saveFail'), 'error')
  } finally {
    lockBusy.value = false
  }
}
/** Enter in either master-lock password field. Bound without `.prevent` so the
 *  Enter that commits an IME candidate is left to the input method (see lib/ime). */
function onLockPassEnter(e: KeyboardEvent): void {
  if (isImeKey(e)) return
  e.preventDefault()
  if (!store.lockEnabled) {
    void saveMasterLock()
    return
  }
  if (store.lockLocked) void unlockNow()
  // Enabled and already unlocked: Enter alone does nothing — disabling or
  // resetting the lock needs an explicit click.
}

</script>

<template>
  <!-- 设置: a sidebar page in the 连接 page's language — title, pill tabs, then
       grouped cards of rows (name + one line on the left, the control on the right). -->
  <div v-if="store.settingsOpen" class="settings">
    <div class="page-col">
      <header class="page-head">
        <h1>{{ t('set.title') }}</h1>
      </header>
      <nav class="stabs">
        <button
          v-for="tabItem in TABS"
          :key="tabItem.id"
          :class="{ on: store.settingsTab === tabItem.id }"
          @click="store.settingsTab = tabItem.id"
        >
          <Icon :name="tabItem.icon" :size="14" />{{ t('tab.' + tabItem.id) }}
        </button>
      </nav>

      <div ref="dialogEl" class="content" tabindex="-1">
        <div class="inner">
          <!-- ================= 通用 ================= -->
          <template v-if="store.settingsTab === 'general'">
            <section class="group">
              <h3>{{ t('set.grp.appearance') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.lang') }}</span>
                    <span class="r-desc">{{ t('set.gen.langDesc') }}</span>
                  </div>
                  <div class="seg">
                    <button :class="{ on: langPref === 'system' }" @click="setLang('system')">{{ t('lang.system') }}</button>
                    <button :class="{ on: langPref === 'zh' }" lang="zh-CN" @click="setLang('zh')">{{ t('lang.zh') }}</button>
                    <button :class="{ on: langPref === 'zh-TW' }" lang="zh-TW" @click="setLang('zh-TW')">{{ t('lang.zhTW') }}</button>
                    <button :class="{ on: langPref === 'en' }" lang="en" @click="setLang('en')">{{ t('lang.en') }}</button>
                  </div>
                </div>
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('theme.label') }}</span></div>
                  <div class="seg">
                    <button :class="{ on: themePref === 'system' }" @click="setThemePref('system')">{{ t('theme.system') }}</button>
                    <button :class="{ on: themePref === 'light' }" @click="setThemePref('light')">{{ t('theme.light') }}</button>
                    <button :class="{ on: themePref === 'dark' }" @click="setThemePref('dark')">{{ t('theme.dark') }}</button>
                  </div>
                </div>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.sidebar') }}</span>
                    <span class="r-desc">{{ t('set.gen.sidebarDesc') }}</span>
                  </div>
                  <button class="btn sm" @click="store.resetSidebar()">{{ t('set.gen.sidebarReset') }}</button>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.hostList') }}</h3>
              <div class="card">
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.autoGroup)" @keydown.space="clickSelf" @click="store.setAutoGroup(!store.autoGroup)">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.autoGroup') }}</span>
                    <span class="r-desc">{{ t('set.autoGroupDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.autoGroup }"><i /></span>
                </label>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.hostSort') }}</span>
                    <span class="r-desc">{{ t('set.hostSortDesc') }}</span>
                  </div>
                  <div class="seg">
                    <button :class="{ on: store.hostsSort === 'name' }" @click="store.setHostsSort('name')">{{ t('hosts.sortName') }}</button>
                    <button :class="{ on: store.hostsSort === 'recent' }" @click="store.setHostsSort('recent')">{{ t('hosts.sortRecent') }}</button>
                    <button :class="{ on: store.hostsSort === 'address' }" @click="store.setHostsSort('address')">{{ t('hosts.sortAddress') }}</button>
                    <button :class="{ on: store.hostsSort === 'custom' }" @click="store.setHostsSort('custom')">{{ t('hosts.sortCustom') }}</button>
                  </div>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.grp.files') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.editor') }}</span>
                    <span class="r-desc">{{ t('set.gen.editorDesc') }}</span>
                  </div>
                  <span class="value" :class="{ dim: !store.externalEditor }" :title="store.externalEditor || ''">
                    {{ store.externalEditor || t('set.gen.systemDefault') }}
                  </span>
                  <button class="btn sm" @click="pickEditor">{{ t('set.gen.pickEditor') }}</button>
                  <button v-if="store.externalEditor" class="btn sm" @click="clearEditor">{{ t('set.gen.restoreDefault') }}</button>
                </div>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.openers') }}</span>
                    <span class="r-desc">{{ t('set.gen.openersDesc') }}</span>
                  </div>
                </div>
                <div v-for="(prog, ext) in store.fileOpeners" :key="ext" class="row list">
                  <span class="chip mono">.{{ ext }}</span>
                  <span class="mono grow ellipsis" :title="prog">{{ prog }}</span>
                  <button class="btn sm" @click="setOpenerProgram(ext)">{{ t('set.gen.openerSet') }}</button>
                  <button class="icon-x" :title="t('set.gen.delete')" :aria-label="t('set.gen.delete')" @click="removeOpener(ext)"><Icon name="trash" :size="14" /></button>
                </div>
                <div class="row form-row">
                  <input v-model="openerForm.ext" class="box mono ext-in" :placeholder="t('set.gen.openerExt')" spellcheck="false" />
                  <span class="box mono grow ellipsis" :class="{ dim: !openerForm.program }" :title="openerForm.program || ''">
                    {{ openerForm.program || t('set.gen.openerProg') }}
                  </span>
                  <button class="btn sm" @click="pickOpenerProgram">{{ t('set.gen.openerSet') }}</button>
                  <button class="btn sm" :disabled="!openerForm.program" @click="upsertOpener">{{ t('set.gen.openerAdd') }}</button>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.gen.startup') }}</h3>
              <div class="card">
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.restoreTabs)" @keydown.space="clickSelf" @click="toggleRestore">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.restoreTabs') }}</span>
                    <span class="r-desc">{{ t('set.gen.restoreTabsDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.restoreTabs }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.restoreConnect)" @keydown.space="clickSelf" @click="toggleRestoreConnect">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.restoreConnect') }}</span>
                    <span class="r-desc">{{ t('set.gen.restoreConnectDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.restoreConnect }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.restoreCwd)" @keydown.space="clickSelf" @click="toggleRestoreCwd">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.restoreCwd') }}</span>
                    <span class="r-desc">{{ t('set.gen.restoreCwdDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.restoreCwd }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.minimizeToTray)" @keydown.space="clickSelf" @click="toggleMinimizeToTray">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.minimizeToTray') }}</span>
                    <span class="r-desc">{{ t('set.gen.minimizeToTrayDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.minimizeToTray }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.connectionMultiplex)" @keydown.space="clickSelf" @click="toggleConnectionMultiplex">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.connectionMultiplex') }}</span>
                    <span class="r-desc">{{ t('set.gen.connectionMultiplexDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.connectionMultiplex }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.tmuxOnConnect)" @keydown.space="clickSelf" @click="toggleTmuxOnConnect">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.tmuxOnConnect') }}</span>
                    <span class="r-desc">{{ t('set.gen.tmuxOnConnectDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.tmuxOnConnect }"><i /></span>
                </label>
                <div v-if="store.tmuxOnConnect" class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.gen.tmuxSessionName') }}</span></div>
                  <input
                    class="box text-in"
                    :value="store.tmuxSessionName"
                    :placeholder="t('set.gen.tmuxSessionNamePh')"
                    spellcheck="false"
                    @change="onTmuxSessionName"
                    @keyup.enter="onTmuxSessionName"
                  />
                </div>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.globalShowHide') }}</span>
                    <span v-if="globalHotkey.error" class="r-desc err">{{ globalHotkey.error }}</span>
                    <span v-else class="r-desc">{{ globalShowHideDesc }}</span>
                  </div>
                  <input
                    class="box text-in mono"
                    :value="store.globalShowHide"
                    :placeholder="globalShowHidePh"
                    spellcheck="false"
                    @change="onGlobalShowHide"
                    @keyup.enter="onGlobalShowHide"
                  />
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.gen.snippets') }}</h3>
              <p class="g-desc">{{ t('set.gen.snippetsDesc') }}</p>
              <div class="card">
                <div v-for="s in store.snippets" :key="s.id" class="row list">
                  <div class="r-text">
                    <span class="r-title">{{ s.title }}<span v-if="s.group" class="faint"> · {{ s.group }}</span></span>
                    <span class="r-desc mono ellipsis">{{ oneLine(s.text) }}</span>
                  </div>
                  <span v-if="s.hostId" class="chip">{{ hostLabel(s.hostId) }}</span>
                  <button class="btn sm" @click="editSnippet(s)">{{ t('set.gen.edit') }}</button>
                  <button class="icon-x" :title="t('set.gen.delete')" :aria-label="t('set.gen.delete')" @click="deleteSnippet(s.id)"><Icon name="trash" :size="14" /></button>
                </div>
                <div v-if="snippetForm.open" class="sub">
                  <input v-model="snippetForm.title" class="box" :placeholder="t('set.gen.snipName')" spellcheck="false" />
                  <textarea v-model="snippetForm.text" class="box mono ta" :placeholder="t('set.gen.snipPlaceholder')" spellcheck="false" />
                  <div class="sub-grid">
                    <input v-model="snippetForm.group" class="box grow" :placeholder="t('set.gen.snipGroup')" spellcheck="false" />
                    <div class="select-box grow">
                      <select v-model="snippetForm.hostId" :aria-label="t('set.gen.snipHostScope')">
                        <option value="">{{ t('set.gen.snipHostAll') }}</option>
                        <option v-for="h in store.hosts" :key="h.id" :value="h.id">{{ h.label }}</option>
                      </select>
                      <Icon name="chevron-down" :size="14" class="caret" />
                    </div>
                  </div>
                  <span class="sub-label">{{ t('set.gen.snipDefaultVars') }}</span>
                  <textarea v-model="snippetForm.defaultVars" class="box mono ta short" :placeholder="t('set.gen.snipDefaultVarsPh')" spellcheck="false" />
                  <div class="sub-foot">
                    <label class="check">
                      <input v-model="snippetForm.confirm" type="checkbox" class="switch-input" />
                      <span>{{ t('set.gen.snipConfirm') }}</span>
                    </label>
                    <span class="spacer" />
                    <button class="btn sm" @click="snippetForm.open = false">{{ t('set.gen.cancel') }}</button>
                    <button class="btn sm btn-primary" :disabled="savingSnippet || !snippetForm.title.trim() || !snippetForm.text.trim()" @click="saveSnippet">{{ t('set.gen.save') }}</button>
                  </div>
                </div>
                <button v-else class="row add-row" @click="startNewSnippet"><Icon name="plus" :size="14" />{{ t('set.gen.newSnippet') }}</button>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.gen.update') }}</h3>
              <p class="g-desc">{{ t('set.gen.updateDesc') }}</p>
              <div class="card">
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.autoUpdateCheck)" @keydown.space="clickSelf" @click="toggleAutoUpdateCheck">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.gen.autoUpdateCheck') }}</span>
                    <span class="r-desc">{{ t('set.gen.autoUpdateCheckDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.autoUpdateCheck }"><i /></span>
                </label>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title" :class="{ faint: !updateState.latest }">
                      <template v-if="updateState.checking">{{ t('set.gen.updateChecking') }}</template>
                      <template v-else-if="updateState.phase === 'downloading'">{{ t('set.gen.updateDownloading', { v: updateState.latest, p: updateState.percent }) }}</template>
                      <template v-else-if="updateState.phase === 'downloaded'">{{ t('set.gen.updateQuitInstall', { v: updateState.latest }) }}</template>
                      <template v-else-if="updateState.fresh">{{ t('set.gen.upToDate', { v: updateState.latest }) }}</template>
                      <template v-else-if="updateState.latest">{{ t('set.gen.updateAvail', { v: updateState.latest }) }}</template>
                      <template v-else>{{ t('set.gen.updateUnknown') }}</template>
                    </span>
                    <span v-if="updateErrText" class="r-desc err">{{ updateErrText }}</span>
                  </div>
                  <button class="btn sm" :disabled="updateState.checking" @click="checkForUpdates">
                    {{ updateState.checking ? t('set.gen.updateChecking') : t('set.gen.updateCheck') }}
                  </button>
                  <button v-if="updateState.url && updateState.phase !== 'downloaded' && !updateState.fresh" class="btn sm btn-tinted" @click="openUpdatePage">{{ t('set.gen.updateOpen') }}</button>
                </div>
              </div>
            </section>
          </template>

          <!-- ================= 终端 ================= -->
          <template v-else-if="store.settingsTab === 'terminal'">
            <section class="group">
              <h3>{{ t('set.term.appearance') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.term.font') }}</span></div>
                  <div class="select-box">
                    <select :value="store.terminalFontFamily" @change="onFont">
                      <option value="">{{ t('set.term.systemDefault') }}</option>
                      <option v-for="f in fontList" :key="f" :value="f">{{ f }}</option>
                    </select>
                    <Icon name="chevron-down" :size="14" class="caret" />
                  </div>
                </div>
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.term.cursor') }}</span></div>
                  <div class="seg">
                    <button v-for="o in cursorOptions" :key="o.v" :class="{ on: store.terminalCursor === o.v }" @click="setCursor(o.v)">
                      {{ o.label }}
                    </button>
                  </div>
                </div>
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.term.theme') }}</span></div>
                  <div class="select-box">
                    <select :value="store.terminalTheme" @change="onTheme">
                      <option value="">{{ t('set.term.themeSystem') }}</option>
                      <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
                    </select>
                    <Icon name="chevron-down" :size="14" class="caret" />
                  </div>
                </div>
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.term.accent') }}</span></div>
                  <button v-if="store.accentColor" class="btn sm" @click="clearAccent">{{ t('set.term.accentReset') }}</button>
                  <!-- One picker. There were two after a merge, and the visible
                       one (#accentSwatch) only committed on @input — it changed
                       the UI but never saved, so the choice was lost on restart. -->
                  <input type="color" class="color-in" :value="accentSwatch" @input="onAccent" @change="commitAccent" />
                </div>
                <p v-if="accentLow" class="foot-note accent-warn">
                  {{ t('set.term.accentLowContrast', { ratio: formatRatio(accentRatio) }) }}
                  <button class="btn sm" @click="fixAccent">{{ t('set.term.accentFix') }}</button>
                </p>
              </div>
              <p class="foot-note">{{ t('set.term.fontHint', { keys: `${modKey}+= / ${modKey}+-` }) }}</p>
            </section>

            <section class="group">
              <h3>{{ t('set.term.safety') }}</h3>
              <div class="card">
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.confirmPaste)" @keydown.space="clickSelf" @click="toggleConfirmPaste">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.term.confirmPaste') }}</span>
                    <span class="r-desc">{{ t('set.term.confirmPasteDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.confirmPaste }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.sanitizePaste)" @keydown.space="clickSelf" @click="toggleSanitizePaste">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.term.sanitizePaste') }}</span>
                    <span class="r-desc">{{ t('set.term.sanitizePasteDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.sanitizePaste }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.allowRemoteClipboard)" @keydown.space="clickSelf" @click="toggleAllowRemoteClipboard">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.term.allowRemoteClipboard') }}</span>
                    <span class="r-desc">{{ t('set.term.allowRemoteClipboardDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.allowRemoteClipboard }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.middleClickPaste)" @keydown.space="clickSelf" @click="toggleMiddleClickPaste">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.term.middleClickPaste') }}</span>
                    <span class="r-desc">{{ t('set.term.middleClickPasteDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.middleClickPaste }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.rightClickPaste)" @keydown.space="clickSelf" @click="toggleRightClickPaste">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.term.rightClickPaste') }}</span>
                    <span class="r-desc">{{ t('set.term.rightClickPasteDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.rightClickPaste }"><i /></span>
                </label>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.term.integration') }}</h3>
              <div class="card">
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.shellIntegration)" @keydown.space="clickSelf" @click="toggleShell">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.term.cwdSync') }}</span>
                    <span class="r-desc">{{ t('set.term.cwdSyncDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.shellIntegration }"><i /></span>
                </label>
              </div>
            </section>
          </template>

          <!-- ================= 连接 ================= -->
          <template v-else-if="store.settingsTab === 'connection'">
            <section class="group">
              <h3>{{ t('set.conn.keepalive') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.interval') }}</span>
                    <span class="r-desc">{{ t('set.conn.keepaliveDesc') }}</span>
                  </div>
                  <span class="num">
                    <input class="box mono" type="number" min="0" max="600" :value="store.keepaliveSec" @input="onKeepalive" />
                    <span class="unit">{{ t('set.conn.seconds') }}</span>
                  </span>
                </div>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.autoDetectOs)" @keydown.space="clickSelf" @click="toggleAutoDetectOs">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.autoDetectOs') }}</span>
                    <span class="r-desc">{{ t('set.conn.autoDetectOsDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.autoDetectOs }"><i /></span>
                </label>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.conn.timeout') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.timeoutVal') }}</span>
                    <span class="r-desc">{{ t('set.conn.timeoutDesc') }}</span>
                  </div>
                  <span class="num">
                    <input class="box mono" type="number" min="1" max="300" :value="store.connectTimeoutSec" @input="onTimeout" />
                    <span class="unit">{{ t('set.conn.seconds') }}</span>
                  </span>
                </div>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.retriesVal') }}</span>
                    <span class="r-desc">{{ t('set.conn.retriesDesc') }}</span>
                  </div>
                  <span class="num">
                    <input class="box mono" type="number" min="0" max="30" :value="store.connectRetries" @input="onRetries" />
                    <span class="unit">{{ t('set.conn.times') }}</span>
                  </span>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.conn.xfer') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.conn.xferConc') }}</span></div>
                  <span class="num">
                    <input class="box mono" type="number" min="1" max="32" :value="store.transferConcurrency" @input="onConcurrency" />
                    <span class="unit">{{ t('set.conn.files') }}</span>
                  </span>
                </div>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.xferRate') }}</span>
                    <span class="r-desc">{{ t('set.conn.xferRateDesc') }}</span>
                  </div>
                  <span class="num">
                    <input class="box mono" type="number" min="0" max="131072" :value="store.transferRateKbps" @input="onRate" />
                    <span class="unit">{{ t('set.conn.kbps') }}</span>
                  </span>
                </div>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.verifyChecksums)" @keydown.space="clickSelf" @click="toggleVerifyChecksums">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.verifyChecksums') }}</span>
                    <span class="r-desc">{{ t('set.conn.verifyChecksumsDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.verifyChecksums }"><i /></span>
                </label>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.conn.drop') }}</h3>
              <div class="card">
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.autoReconnect)" @keydown.space="clickSelf" @click="toggleAutoReconnect">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.autoReconnect') }}</span>
                    <span class="r-desc">{{ t('set.conn.autoReconnectDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.autoReconnect }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.notifications)" @keydown.space="clickSelf" @click="toggleNotifications">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.notify') }}</span>
                    <span class="r-desc">{{ t('set.conn.notifyDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.notifications }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.notifySound)" @keydown.space="clickSelf" @click="toggleNotifySound">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.notifySound') }}</span>
                    <span class="r-desc">{{ t('set.conn.notifySoundDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.notifySound }"><i /></span>
                </label>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.confirmClose)" @keydown.space="clickSelf" @click="toggleConfirmClose">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.conn.confirmClose') }}</span>
                    <span class="r-desc">{{ t('set.conn.confirmCloseDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.confirmClose }"><i /></span>
                </label>
              </div>
            </section>
          </template>

          <!-- ================= 安全 ================= -->
          <template v-else-if="store.settingsTab === 'security'">
            <!-- Saving is refused while hosts.json is unreadable, so this is the
                 only way back that does not involve editing the data folder. -->
            <section v-if="store.hostsBad" class="group">
              <h3>{{ t('vault.hostsTitle') }}</h3>
              <div class="card">
                <p class="g-desc">{{ t('vault.hostsBad') }}</p>
                <div class="row actions-row">
                  <span class="spacer" />
                  <button class="btn sm btn-danger" :disabled="vaultBusy" @click="resetHostsFile">
                    {{ t('vault.hostsReset') }}
                  </button>
                </div>
              </div>
            </section>

            <!-- Only shown when the vault is actually unreadable. Saving a
                 password fails on purpose in that state, so the user needs a
                 way out that is not "delete the app's data folder". -->
            <section v-if="secretsBad" class="group">
              <h3>{{ t('vault.title') }}</h3>
              <div class="card">
                <p class="g-desc">{{ t('app.secretsLoadFail') }}</p>
                <div class="row actions-row">
                  <span class="spacer" />
                  <button class="btn sm btn-danger" :disabled="vaultBusy" @click="resetVault">
                    {{ t('vault.reset') }}
                  </button>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('lock.title') }}</h3>
              <p class="g-desc">{{ t('lock.desc') }}</p>
              <div class="card">
                <template v-if="store.lockEnabled">
                  <label class="row">
                    <div class="r-text"><span class="r-title">{{ t('lock.current') }}</span></div>
                    <input v-model="currentPass" type="password" class="box text-in" autocomplete="off" :placeholder="t('lock.placeholder')" @keydown.enter="onLockPassEnter" />
                  </label>
                  <div class="row actions-row">
                    <button v-if="store.lockLocked" class="btn sm btn-primary" :disabled="lockBusy" @click="unlockNow">{{ t('lock.unlock') }}</button>
                    <button class="btn sm" :disabled="lockBusy" @click="lockApp">{{ t('lock.lockNow') }}</button>
                    <button class="btn sm" :disabled="lockBusy" @click="disableMasterLock">{{ t('lock.disable') }}</button>
                    <span class="spacer" />
                    <button class="btn sm btn-danger" :disabled="lockBusy" @click="resetMasterLock">{{ t('lock.reset') }}</button>
                  </div>
                </template>
                <label v-else class="row">
                  <div class="r-text"><span class="r-title">{{ t('lock.new') }}</span></div>
                  <input v-model="lockNewPass" type="password" class="box text-in" autocomplete="off" :placeholder="t('lock.placeholder')" @keydown.enter="onLockPassEnter" />
                  <button class="btn sm btn-primary" :disabled="lockBusy" @click="saveMasterLock">{{ t('lock.save') }}</button>
                </label>
              </div>
              <p class="foot-note">{{ t('lock.setHint') }}</p>
            </section>

            <section v-if="isWin && helloSupported" class="group">
              <h3>{{ t('hello.title') }}</h3>
              <p class="g-desc">{{ t('hello.desc') }}</p>
              <div class="card">
                <label
                  class="row toggle"
                  role="switch" tabindex="0" :aria-checked="!!(helloEnabled)" @keydown.space="clickSelf"
                  :class="{ disabled: helloAvailable === 'unavailable' || helloBusy }"
                  :aria-disabled="helloAvailable === 'unavailable' || helloBusy"
                  @click="toggleHello"
                >
                  <div class="r-text">
                    <span class="r-title">{{ t('hello.toggle') }}</span>
                    <span v-if="helloAvailable === 'unavailable'" class="r-desc">{{ t('hello.unavailable') }}</span>
                  </div>
                  <span class="switch" :class="{ on: helloEnabled }"><i /></span>
                </label>
                <div class="row actions-row">
                  <button class="btn sm" :disabled="helloBusy || helloAvailable === 'unavailable'" @click="testHello">{{ t('hello.test') }}</button>
                </div>
              </div>
            </section>
            <section class="group">
              <h3>{{ t('set.sec.backup') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.sec.hostsJson') }}</span>
                    <span class="r-desc">{{ t('set.sec.backupDesc') }}</span>
                  </div>
                  <button class="btn sm" @click="exportHostsJson">{{ t('set.sec.export') }}</button>
                  <button class="btn sm" @click="importHostsJson">{{ t('set.sec.restore') }}</button>
                </div>
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.sec.fullBackup') }}</span>
                    <span class="r-desc">{{ t('set.sec.fullBackupDesc') }}</span>
                  </div>
                  <button class="btn sm" :disabled="backupBusy" @click="exportAllData">{{ t('set.sec.exportAll') }}</button>
                  <button class="btn sm" :disabled="backupBusy" @click="importAllData">{{ t('set.sec.importAll') }}</button>
                </div>
                <label class="row toggle" role="switch" tabindex="0" :aria-checked="!!(store.autoBackup)" @keydown.space="clickSelf" @click="toggleAutoBackup">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.sec.autoBackup') }}</span>
                    <span class="r-desc">{{ t('set.sec.autoBackupDesc') }}</span>
                  </div>
                  <span class="switch" :class="{ on: store.autoBackup }"><i /></span>
                </label>
                <!-- Folder + "back up now" stay available with the timer off:
                     wanting a single backup should not require enabling a
                     recurring one. Only the interval follows the switch. -->
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.sec.backupDir') }}</span></div>
                  <span class="value" :class="{ dim: !store.autoBackupDir }" :title="store.autoBackupDir || ''">{{ store.autoBackupDir || t('set.sec.backupDirNone') }}</span>
                  <button class="btn sm" @click="pickBackupDir">{{ t('host.browse') }}</button>
                </div>
                <template v-if="store.autoBackup">
                  <div class="row">
                    <div class="r-text"><span class="r-title">{{ t('set.sec.backupEvery') }}</span></div>
                    <span class="num">
                      <input :value="store.autoBackupEveryHours" class="box mono" type="number" min="1" max="720" @change="onBackupHours" />
                      <span class="unit">{{ t('set.sec.hours') }}</span>
                    </span>
                  </div>
                </template>
                <div class="row">
                  <div class="r-text"><span class="r-title">{{ t('set.sec.backupNow') }}</span></div>
                  <button class="btn sm" :disabled="backupBusy" @click="backupNow">{{ t('set.sec.backupNow') }}</button>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.sec.sshConfig') }}</h3>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">~/.ssh/config</span>
                    <span class="r-desc">{{ t('set.sec.sshConfigDesc') }}</span>
                  </div>
                  <button class="btn sm" @click="importSshConfig">{{ t('set.sec.importShort') }}</button>
                  <button class="btn sm" @click="exportSshConfig">{{ t('set.sec.exportShort') }}</button>
                </div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.sec.known') }}</h3>
              <p class="g-desc">{{ t('set.sec.knownDesc') }}</p>
              <div class="card">
                <div class="row">
                  <div class="r-text">
                    <span class="r-title">{{ t('set.sec.knownImport') }}</span>
                    <span class="r-desc">{{ t('set.sec.knownImportDesc') }}</span>
                  </div>
                  <button class="btn sm" @click="importKnownHosts">{{ t('set.sec.knownImportBtn') }}</button>
                </div>
                <div v-for="k in store.knownHosts" :key="`${k.host}:${k.port}`" class="row list">
                  <div class="r-text">
                    <span class="r-title mono">{{ k.host }}:{{ k.port }}</span>
                    <span
                      v-for="(fp, i) in (k.fingerprints?.length ? k.fingerprints : [k.fingerprint])"
                      :key="i"
                      class="r-desc mono ellipsis"
                      :title="formatFingerprint(fp)"
                    >{{ formatFingerprint(fp) }}</span>
                  </div>
                  <span
                    v-if="keyAge(k.firstSeen)"
                    class="chip"
                    :class="{ warn: keyStale(k.firstSeen) }"
                    :title="keyStale(k.firstSeen) ? t('set.sec.keyStaleTip') : t('set.sec.keyAge')"
                  >{{ keyAge(k.firstSeen) }}</span>
                  <button class="icon-x" :title="t('set.sec.delete')" :aria-label="t('set.sec.delete')" @click="forgetKnownHost(k)"><Icon name="trash" :size="14" /></button>
                </div>
                <div v-if="!store.knownHosts.length" class="row empty">{{ t('set.sec.empty') }}</div>
              </div>
            </section>

            <section class="group">
              <h3>{{ t('set.sec.connLog') }}</h3>
              <p class="g-desc">{{ t('set.sec.connLogDesc') }}</p>
              <div class="card">
                <div v-if="connLog.length" class="log-list">
                  <div v-for="(l, i) in connLog" :key="i" class="row log">
                    <span class="log-time">{{ connTime(l.at) }}</span>
                    <span class="log-event" :class="l.event">{{ eventLabel(l.event) }}</span>
                    <span class="mono grow ellipsis">{{ l.username }}@{{ l.host }}:{{ l.port }}</span>
                    <span v-if="l.detail" class="mono faint ellipsis log-detail">{{ l.detail }}<template v-if="l.bytes != null"> · {{ fmtBytes(l.bytes) }}</template></span>
                  </div>
                </div>
                <div v-if="connLogError" class="row empty err">{{ connLogError }}</div>
                <div v-if="!connLog.length && !connLogError" class="row empty">{{ t('set.sec.connLogEmpty') }}</div>
                <div v-else-if="connLog.length" class="row actions-row">
                  <span class="spacer" />
                  <button class="btn sm btn-danger" @click="clearConnLog">{{ t('set.sec.connLogClear') }}</button>
                </div>
              </div>
            </section>
          </template>

          <!-- ================= 快捷键 ================= -->
          <template v-else>
            <section class="group">
              <h3>{{ t('set.sc.custom') }}</h3>
              <p class="g-desc">{{ t('set.sc.customDesc') }}</p>
              <div class="card">
                <div v-for="id in REBINDABLE_ACTIONS" :key="id" class="row sc">
                  <div class="r-text"><span class="r-title">{{ t('sck.' + DESC_KEY[id]) }}</span></div>
                  <template v-if="recording !== id">
                    <span class="keys">
                      <template v-for="(part, pi) in parts(bindingOf(id))" :key="pi">
                        <span v-if="part.sep" class="sep">{{ part.sep }}</span>
                        <span v-for="(k, ki) in part.chord || []" :key="ki" class="kbd">{{ k }}</span>
                      </template>
                    </span>
                    <button v-if="store.keybindings[id]" class="btn sm" @click="resetBinding(id)">{{ t('set.sc.reset') }}</button>
                    <button class="btn sm" @click="startRecord(id)">{{ t('set.sc.rebind') }}</button>
                  </template>
                  <template v-else>
                    <span class="kbd rec">{{ t('set.sc.recording') }}</span>
                    <button class="btn sm" @click="recording = null">{{ t('set.sc.cancel') }}</button>
                  </template>
                </div>
              </div>
              <div v-if="recording" ref="recCaptureEl" class="rec-capture" tabindex="-1" @keydown="recordChord($event, recording)" @mousedown="recording = null"></div>
            </section>

            <section v-for="g in groups" :key="g.id" class="group">
              <h3>{{ t('group.' + g.id) }}</h3>
              <div class="card">
                <div v-for="item in g.items" :key="item.keys" class="row sc">
                  <div class="r-text">
                    <span class="r-title">{{ t('sck.' + item.key) }}</span>
                    <span v-if="hintOf(item.key)" class="r-desc">{{ withMod(hintOf(item.key)) }}</span>
                  </div>
                  <span class="keys">
                    <template v-for="(part, pi) in parts(item.keys)" :key="pi">
                      <span v-if="part.sep" class="sep">{{ part.sep }}</span>
                      <span v-for="(k, ki) in part.chord || []" :key="ki" class="kbd">{{ k }}</span>
                    </template>
                  </span>
                </div>
              </div>
            </section>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Same page frame as 连接 / 端口转发 / SFTP; content as grouped cards of rows. */
.settings {
  display: flex;
  justify-content: center;
  height: 100%;
  padding: 24px 36px 0;
  background: var(--bg);
}
.page-col {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  max-width: 1320px;
  min-height: 0;
}

/* Tabs: the 连接 page's pill tabs. */
.stabs {
  flex: none;
  display: flex;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: none;
}
.stabs button {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 14px;
  border-radius: var(--r-pill);
  font-size: 13px;
  color: var(--text-dim);
  white-space: nowrap;
  transition: background 0.16s var(--ease), color 0.16s var(--ease);
}
.stabs button:hover {
  background: var(--hover);
  color: var(--text);
}
.stabs button.on {
  color: var(--text);
  background: var(--selected);
}
.stabs button.on :deep(svg) {
  color: var(--accent);
}

.content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  outline: none;
  /* Room for the scrollbar without shifting the column. */
  margin-right: -12px;
  padding-right: 12px;
}
/* Full width of the page column, like 连接 / SFTP / 端口转发: the cards'
   right edge lines up with the title row's on every page. */
.inner {
  container-type: inline-size;
  padding: 4px 0 48px;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

/* ---- Groups & rows ---- */
.group h3 {
  margin: 0 0 8px 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-faint);
}
.g-desc,
.foot-note {
  margin: -2px 4px 10px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-faint);
}
/* Only shown for a CUSTOM accent that is too dim to read as label text. */
.accent-warn {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--warn);
}

.foot-note {
  margin: 8px 4px 0;
}
.card {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--r-card);
  overflow: hidden;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 52px;
  padding: 10px 16px;
  text-align: left;
  font-size: 13px;
  color: var(--text);
}
.row + .row,
.row + .sub,
.sub + .row {
  border-top: 1px solid var(--border);
}
.r-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-right: 12px;
}
.r-title {
  font-size: 13.5px;
  color: var(--text);
}
.r-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-faint);
  /* No last line of one or two characters ("响。" on a line of its own). */
  text-wrap: pretty;
  /* A slash-joined list with no spaces ("HostName/User/Port/…") may break anywhere rather than
     run past the row's edge. */
  overflow-wrap: anywhere;
}
.r-desc.solo {
  font-size: 12.5px;
  color: var(--text-dim);
}
.err {
  color: var(--danger) !important;
}
.faint {
  color: var(--text-faint);
}
.mono {
  font-family: var(--font-mono);
}
.grow {
  flex: 1;
  min-width: 0;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.spacer {
  flex: 1;
}
.row.toggle {
  cursor: pointer;
  transition: background 0.16s var(--ease);
}
.row.toggle:hover {
  background: var(--hover);
}
.row.toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
/* 点了没反应的开关行(Windows Hello 不可用 / 正在切换)得看得出来:原来只挂了 class、没有样式,
   它和能点的行长得一模一样(手型光标、悬停变色)。 */
.row.toggle.disabled {
  cursor: not-allowed;
}
.row.toggle.disabled:hover {
  background: none;
}
.row.toggle.disabled .switch {
  opacity: 0.45;
}
.row.list {
  min-height: 48px;
}
.row.empty {
  justify-content: center;
  min-height: 56px;
  font-size: 12.5px;
  color: var(--text-faint);
}
.row.actions-row {
  min-height: 48px;
}

/* ---- Controls ---- */
.btn.sm {
  height: 30px;
  padding: 0 11px;
  font-size: 12.5px;
}
/* Segmented control: compact rounded rectangle, thumb concentric (8 − 2). */
.seg {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 30px;
  padding: 2px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.seg button {
  height: 24px;
  padding: 0 12px;
  border-radius: 5px;
  font-size: 12.5px;
  color: var(--text-dim);
  transition: background 0.16s var(--ease), color 0.16s var(--ease);
}
.seg button:hover {
  color: var(--text);
}
.seg button.on {
  color: var(--text);
  background: var(--thumb);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
}
/* Switch */
.switch {
  flex: none;
  position: relative;
  width: 36px;
  height: 22px;
  border-radius: var(--r-pill);
  background: var(--border-strong);
  transition: background 0.18s var(--ease);
}
.switch i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
  transition: transform 0.18s var(--ease);
}
.switch.on {
  background: var(--accent);
}
.switch.on i {
  transform: translateX(14px);
  background: var(--accent-contrast);
}
/* Boxed fields */
.box {
  height: 30px;
  padding: 0 10px;
  font-size: 12.5px;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  outline: none;
  transition: border-color 0.16s var(--ease);
}
.box:focus {
  border-color: var(--accent);
}
.text-in {
  flex: none;
  width: 240px;
}
.ext-in {
  flex: none;
  width: 96px;
}
.ta {
  height: auto;
  min-height: 76px;
  padding: 8px 10px;
  line-height: 1.5;
  resize: vertical;
}
.ta.short {
  min-height: 54px;
}
.num {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.num input {
  width: 76px;
  text-align: right;
}
.num input::-webkit-outer-spin-button,
.num input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
/* Fixed width so the number fields line up down the card whatever the unit. */
/* Short units in a fixed column, so the number fields line up. */
.unit {
  width: 52px;
  font-size: 12px;
  color: var(--text-faint);
}
.select-box {
  position: relative;
  flex: none;
  width: 240px;
  height: 30px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  transition: border-color 0.16s var(--ease);
}
.select-box:focus-within {
  border-color: var(--accent);
}
.select-box.grow {
  flex: 1;
  width: auto;
}
.select-box select {
  width: 100%;
  height: 100%;
  padding: 0 28px 0 10px;
  font-size: 12.5px;
  color: var(--text);
  background: none;
  border: none;
  outline: none;
  appearance: none;
  cursor: pointer;
}
.select-box .caret {
  position: absolute;
  top: 50%;
  right: 9px;
  transform: translateY(-50%);
  color: var(--text-faint);
  pointer-events: none;
}
.color-in {
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: var(--r-pill);
  background: none;
  cursor: pointer;
}
.color-in::-webkit-color-swatch-wrapper {
  padding: 3px;
}
.color-in::-webkit-color-swatch {
  border: none;
  border-radius: var(--r-pill);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.2);
}
.value {
  flex: 0 1 auto;
  max-width: 300px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-dim);
}
.value.dim {
  font-family: inherit;
  color: var(--text-faint);
}
.chip {
  flex: none;
  padding: 0 9px;
  font-size: 12px;
  line-height: 22px;
  color: var(--text-dim);
  background: var(--hover);
  border-radius: var(--r-pill);
  white-space: nowrap;
}
.chip.mono {
  color: var(--accent);
  background: var(--accent-soft);
}
.chip.warn {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.icon-x {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--r-pill);
  color: var(--text-faint);
  transition: background 0.16s var(--ease), color 0.16s var(--ease);
}
.icon-x:hover {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.form-row {
  background: color-mix(in srgb, var(--bg) 55%, var(--bg-elev));
}
.add-row {
  justify-content: center;
  gap: 6px;
  min-height: 46px;
  font-size: 13px;
  color: var(--accent);
  transition: background 0.16s var(--ease);
}
.add-row:hover {
  background: var(--accent-soft);
}

/* Editing area opened inside a card (snippet form). */
.sub {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  background: color-mix(in srgb, var(--bg) 55%, var(--bg-elev));
}
.sub-grid {
  display: flex;
  gap: 8px;
}
.sub-label {
  margin: 2px 2px 0;
  font-size: 12px;
  color: var(--text-faint);
}
.sub-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}
.check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-dim);
  cursor: pointer;
}
.switch-input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}

/* Connection log */
.row.log {
  min-height: 40px;
  padding-top: 7px;
  padding-bottom: 7px;
  font-size: 12.5px;
}
.log-time {
  flex: none;
  width: 132px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.log-event {
  flex: none;
  min-width: 64px;
  padding: 0 8px;
  font-size: 11.5px;
  line-height: 20px;
  text-align: center;
  border-radius: var(--r-pill);
  color: var(--text-dim);
  background: var(--hover);
}
.log-event.connect {
  color: var(--ok);
  background: color-mix(in srgb, var(--ok) 13%, transparent);
}
.log-event.error {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.log-event.transfer,
.log-event.forward {
  color: var(--accent);
  background: var(--accent-soft);
}
/* Disconnect is neutral, not a failure: grey chip, distinct from connect/error. */
.log-event.disconnect {
  color: var(--text-dim);
  background: color-mix(in srgb, var(--text-dim) 14%, transparent);
}
.log-list {
  max-height: 320px;
  overflow-y: auto;
}
.log-detail {
  max-width: 240px;
  font-size: 12px;
}

/* Shortcuts */
.row.sc {
  min-height: 46px;
}
.keys {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 320px;
}
.sep {
  padding: 0 3px;
  font-size: 11.5px;
  color: var(--text-faint);
}
.kbd.rec {
  padding: 0 10px;
  color: var(--accent);
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 35%, transparent);
}
/* Invisible full-window catcher while recording a chord. */
.rec-capture {
  position: fixed;
  inset: 0;
  z-index: 130;
  outline: none;
}

/* The column narrows with the window and the sidebar, so ask the column. */
@container (max-width: 640px) {
  .text-in,
  .select-box {
    width: 180px;
  }
  .value {
    max-width: 160px;
  }
  /* Narrow column (big app zoom): the control drops under its label instead of
     squeezing the label into a column one character wide. */
  .row {
    flex-wrap: wrap;
  }
  .r-text {
    flex: 1 1 200px;
    min-width: 200px;
  }
}

/* ================= C3 layer: flat, mono labels, hairlines ================= */
.settings {
  padding: 18px 28px 0;
}
.page-col {
  gap: 12px;
}
.stabs {
  gap: 2px;
  border-bottom: 1px solid var(--chrome-line);
  /* Narrow dialog (big app zoom): the tabs scroll sideways instead of being cut off. */
  overflow-x: auto;
  scrollbar-width: none;
}
.stabs button {
  flex: none;
}
.stabs button {
  height: 28px;
  padding: 0 10px;
  font-family: var(--font-chrome);
  font-size: 13.5px;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
}
.stabs button.on {
  background: none;
  box-shadow: inset 0 -2px 0 var(--cursor);
}
.stabs button.on :deep(svg) {
  color: var(--cursor);
}
.inner {
  gap: 20px;
}
.group h3 {
  margin: 0 0 6px 2px;
  font-family: var(--font-chrome);
  font-size: 12px;
  font-weight: 400;
}
.group h3::before {
  content: '# ';
}
.card {
  border-radius: var(--r-card);
}
.row {
  min-height: 44px;
  padding: 8px 14px;
}
.r-title {
  font-family: var(--font-chrome);
  font-size: 13.5px;
  font-weight: 600;
}
.r-desc {
  font-size: 12.5px;
}
.btn.sm {
  height: 26px;
  padding: 0 10px;
  font-size: 13px;
}
.seg {
  height: 28px;
  background: var(--bg-elev-2);
  border-color: transparent;
}
.seg button {
  height: 22px;
  padding: 0 10px;
  border-radius: 4px;
  font-family: var(--font-chrome);
  font-size: 13px;
}
.seg button.on {
  box-shadow: none;
  background: var(--selected);
}
.switch.on {
  background: var(--cursor);
}
.switch.on i {
  background: var(--console);
}
.box {
  height: 28px;
  font-family: var(--font-chrome);
  background: var(--bg-elev-2);
  border-color: transparent;
  caret-color: var(--cursor);
}
.box:focus {
  border-color: var(--text);
}
.select-box {
  height: 28px;
  background: var(--bg-elev-2);
  border-color: transparent;
}
.select-box:focus-within {
  border-color: var(--text);
}
.select-box select {
  font-family: var(--font-chrome);
}
.chip,
.chip.mono,
.chip.warn {
  border-radius: 4px;
  line-height: 20px;
}
.icon-x {
  border-radius: var(--radius-sm);
}
</style>
