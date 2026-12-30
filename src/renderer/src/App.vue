<script setup lang="ts">
import {
  onMounted,
  onBeforeUnmount,
  ref,
  reactive,
  computed,
  watch,
  nextTick,
  defineAsyncComponent
} from 'vue'
import { useSessions } from './stores/sessions'
import { appMod, isMac } from './composables/platform'
import { ANY_MODAL_SELECTOR, modalCount } from './lib/modals'
import { mainErrorOr } from './lib/mainError'
import TabBar from './components/TabBar.vue'
import CommandPalette from './components/CommandPalette.vue'
import HostEditor from './components/HostEditor.vue'
import TextEditor from './components/TextEditor.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import ToastHost from './components/ToastHost.vue'
import HistorySearch from './components/HistorySearch.vue'
import TmuxDialog from './components/TmuxDialog.vue'
import ForwardDialog from './components/ForwardDialog.vue'
import PublishKeyDialog from './components/PublishKeyDialog.vue'
import SessionReplayDialog from './components/SessionReplayDialog.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import StatusBar from './components/StatusBar.vue'
import CompareBar from './components/CompareBar.vue'
import ModalShell from './components/ModalShell.vue'
import StartScreen from './components/StartScreen.vue'
import PaneNode from './components/PaneNode.vue'
import TransferPanel from './components/TransferPanel.vue'
import SnippetVarsDialog from './components/SnippetVarsDialog.vue'
import TooltipLayer from './components/TooltipLayer.vue'
import LockScreen from './components/LockScreen.vue'
import ZoomHud from './components/ZoomHud.vue'
import { useZoom } from './composables/zoom'
import { watchCaptionDim } from './composables/captionDim'
import { useI18n } from './lib/i18n'
import { useToast } from './composables/toast'
import { collectPaneIds } from './lib/paneLayout'
import {
  DEFAULT_BINDINGS,
  REBINDABLE_ACTIONS,
  chordMatches,
  type RebindableAction
} from './lib/shortcuts'
import AppSidebar from './components/AppSidebar.vue'
import ForwardsPage from './components/ForwardsPage.vue'
import type { Host } from '../../shared/types'

// Neither of these can be on screen at startup — a restored tab comes back
// disconnected, and the file drawer needs a live session — so keep them (and
// the whole xterm bundle behind TerminalView) out of the first-paint chunk.
// They are prefetched once the window is up, so opening one still feels instant.
const TerminalView = defineAsyncComponent(() => import('./components/TerminalView.vue'))
const SftpDrawer = defineAsyncComponent(() => import('./components/SftpDrawer.vue'))

const store = useSessions()
const { t } = useI18n()
const { toast } = useToast()
// The Windows caption strip is OS-painted above the page; keep it in step with
// the top bar's offline tint (TabBar.vue / HostRail.vue).
watch(
  () => store.networkOnline,
  (online) => window.api.setCaptionOffline(!online),
  { immediate: true }
)
/** Maps a main-process error code from editExternal / openWith to a message. */
function openErr(err?: string): string {
  // editExternal / openWith 的 invalid-name 覆盖空名、. / ..、Windows 保留名等,
  // 不是 err.invalidName(「不能包含路径分隔符」)那一句。
  if (err === 'invalid-name') return t('sfp.invalidName')
  return mainErrorOr(err, 'sfp.openFail', t)
}

// Modifier symbol shown in hints (⌘ on macOS, Ctrl elsewhere).
const modKey = isMac ? '⌘' : 'Ctrl'

const editorOpen = ref(false)
const editingHost = ref<Host | null>(null)
const editorFileOpen = ref(false)
const editFilePayload = ref<{ path: string; name: string }>({ path: '', name: '' })
const sftpReloadKey = ref(0)

function onEditFile(p: { path: string; name: string }): void {
  editFilePayload.value = p
  editorFileOpen.value = true
}
function onEditorSaved(): void {
  // The file was rewritten remotely — refresh the SFTP listing so the drawer
  // reflects the new size / mtime.
  sftpReloadKey.value++
}
async function onEditExternal(p: { path: string; name: string }): Promise<void> {
  const sid = store.activePane?.sshSessionId
  if (!sid) return
  const r = await window.api.sftp.editExternal(sid, p.path, p.name)
  if (!r.ok) toast(openErr(r.error), 'error')
}
async function onOpenWith(p: { path: string; name: string; ext: string }): Promise<void> {
  const sid = store.activePane?.sshSessionId
  if (!sid) return
  const program = store.fileOpeners[p.ext] || undefined
  const r = await window.api.sftp.openWith(sid, p.path, p.name, program)
  if (!r.ok) toast(openErr(r.error), 'error')
}

// Per-session working directory reported by shell integration (OSC 7).
const cwds = reactive<Record<string, string>>({})
function onCwd(p: { sessionId: string; path: string }): void {
  cwds[p.sessionId] = p.path
  // Drop entries for sessions that no longer exist (reconnect mints a new id).
  const live = new Set(
    store.tabs.flatMap((t) => t.panes.map((pane) => pane.sshSessionId)).filter(Boolean)
  )
  for (const k of Object.keys(cwds)) if (!live.has(k)) delete cwds[k]
}
const activeCwd = computed(() => {
  const sid = store.activePane?.sshSessionId
  return sid ? cwds[sid] : undefined
})
// Send a `cd` to the active terminal (single-quoted, with safe escaping).
function onCdTerminal(path: string): void {
  const sid = store.activePane?.sshSessionId
  if (!sid) return
  const quoted = `'${path.replace(/'/g, `'\\''`)}'`
  window.api.ssh.input(sid, `cd ${quoted}\n`)
}

// The "session closed" banner. Focus its button as soon as it appears: the
// dead terminal still holds focus otherwise, so Enter (and any key) goes
// nowhere — the banner would be reachable by mouse only.
const bannerShown = computed(
  () => store.activePane?.status === 'closed' && !!store.activePane?.sshSessionId
)
const bannerBtn = ref<HTMLButtonElement>()
watch(bannerShown, (shown) => {
  if (!shown) return
  // Check after Vue flushes: a palette action (Disconnect) closes the palette
  // and flips this flag in the same tick, so the pre-flush DOM still contains
  // the palette overlay. Checking later lets the banner take focus once that
  // overlay is gone, while a genuinely open modal still blocks it.
  nextTick(() => {
    // Never pull focus out of a modal: the palette, host editor and every
    // other dialog bind Esc/Enter on their own element, so taking focus away
    // silently disables those keys while the dialog is still up. One selector
    // list so a new dialog class is not missed here.
    if (document.querySelector(ANY_MODAL_SELECTOR)) return
    // Nor from someone mid-word in any other field (a rename box, the SFTP
    // filter…). The dead terminal is exactly what we do want to take it from,
    // and focus sits in its hidden textarea — hence the .xterm exception.
    const el = document.activeElement as HTMLElement | null
    const typing =
      !el?.closest?.('.xterm') &&
      (el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.isContentEditable === true)
    if (typing) return
    bannerBtn.value?.focus()
  })
})

function openNewHost(): void {
  editingHost.value = null
  editorOpen.value = true
}
function openEditHost(h: Host): void {
  editingHost.value = h
  editorOpen.value = true
}

// The editor's open state lives here, but a connect-failure card deep inside a
// pane is the one that knows which host needs fixing — so it leaves a request
// in the store and we open the profile for it here.
watch(
  () => store.hostEditorIntent,
  (id) => {
    if (!id) return
    store.clearHostEditorIntent()
    const h = store.hosts.find((x) => x.id === id)
    if (h) openEditHost(h)
    else toast(t('app.actHostGone'), 'error')
  }
)

// Zoom (shortcuts, Ctrl+wheel, the pill's own buttons) goes through one place,
// which also shows the percentage pill — see composables/zoom.ts.
const zoom = useZoom()

// One mouse-wheel notch is 100 units; a touchpad sends dozens of small ones per
// gesture. Collect them and step once per 100, so a flick does not run the whole
// ladder. A pause forgets the remainder.
let wheelAcc = 0
let wheelIdle: ReturnType<typeof setTimeout> | undefined
function onWheel(e: WheelEvent): void {
  // ⌘ (macOS) / Ctrl (elsewhere) + wheel zooms the whole UI. On macOS we require
  // ⌘ specifically so Ctrl+wheel stays free for macOS's system screen zoom.
  if (!appMod(e)) return
  e.preventDefault()
  e.stopPropagation()
  // deltaMode 1 = lines (three lines per notch → 102), 2 = pages.
  const unit = e.deltaMode === 1 ? 34 : e.deltaMode === 2 ? 100 : 1
  const d = e.deltaY * unit
  if (!d) return
  if (Math.sign(d) !== Math.sign(wheelAcc)) wheelAcc = 0
  wheelAcc += d
  clearTimeout(wheelIdle)
  wheelIdle = setTimeout(() => (wheelAcc = 0), 250)
  while (Math.abs(wheelAcc) >= 100) {
    zoom.step(wheelAcc < 0 ? 1 : -1)
    wheelAcc -= Math.sign(wheelAcc) * 100
  }
}

// Chromium's navigator.onLine follows the OS/NLA "internet" verdict, which on
// Windows can be false while real internet works. When it says offline, confirm
// with main (OS interface list) before showing the warning. While offline — or
// while Chromium still claims offline — poll so both a stale state and a later
// real interface loss are noticed even if no `online`/`offline` event arrives.
let networkCheckSeq = 0
let offlinePoll: ReturnType<typeof setInterval> | undefined
function stopOfflinePoll(): void {
  if (offlinePoll === undefined) return
  clearInterval(offlinePoll)
  offlinePoll = undefined
}
function startOfflinePoll(): void {
  if (offlinePoll !== undefined) return
  offlinePoll = setInterval(() => void refreshNetworkStatus(), 5000)
}
async function refreshNetworkStatus(): Promise<void> {
  const seq = ++networkCheckSeq
  let online = typeof navigator === 'undefined' ? true : navigator.onLine
  if (!online) {
    try {
      online = await window.api.networkStatus()
    } catch {
      /* keep the navigator verdict when the IPC check fails */
    }
  }
  if (seq !== networkCheckSeq) return
  if (online) {
    // Chromium may still be stuck reporting offline (the false-negative this
    // check exists for). Keep polling so a later real interface loss is seen
    // even though no `offline` event will fire (`false` -> `false`).
    if (typeof navigator === 'undefined' || navigator.onLine) stopOfflinePoll()
    else startOfflinePoll()
    store.handleNetworkOnline()
  } else {
    store.handleNetworkOffline()
    startOfflinePoll()
  }
}
function onNetworkOnline(): void {
  networkCheckSeq++
  stopOfflinePoll()
  store.handleNetworkOnline()
}
function onNetworkOffline(): void {
  void refreshNetworkStatus()
}

function onGlobalKey(e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null
  const inTerminal = !!t?.closest?.('.xterm')
  const inEditable =
    !inTerminal &&
    (t?.tagName === 'INPUT' || t?.tagName === 'TEXTAREA' || t?.isContentEditable === true)
  const effective = (id: string): string => store.keybindings[id] ?? DEFAULT_BINDINGS[id as RebindableAction]

  // The palette's own chord closes it again — its search box has focus while
  // it is open, so this has to run before the "typing in a field" guard (the
  // early return below made the chord a no-op inside the palette).
  if (
    store.paletteOpen &&
    modalCount() === 1 &&
    (chordMatches(e, effective('palette')) || chordMatches(e, effective('palette2')))
  ) {
    e.preventDefault()
    store.togglePalette(false)
    return
  }
  // Don't hijack typing in form fields (editors, rename, search…).
  if (inEditable) return

  // A dialog owns the keyboard while it is up: firing a shortcut behind it acts
  // on something the user cannot see (the palette opens *under* the editor, so
  // typing lands in a hidden search box). The palette is the one exception —
  // its own chord closes it again.
  const modals = modalCount()
  if (modals > 0) {
    const paletteChord = chordMatches(e, effective('palette')) || chordMatches(e, effective('palette2'))
    if (!(store.paletteOpen && modals === 1 && paletteChord)) return
  }

  // Number-jump and terminal copy/paste are hard-wired (not rebindable).
  // ⌘ on macOS, Ctrl elsewhere — leaves Ctrl+1..9 free for the shell on macOS.
  const mod = appMod(e)
  // The opposite platform modifier must not be held either: on macOS Ctrl+⌘+1
  // belongs to the shell, on Windows Ctrl+Win+B is not our chord.
  const wrongMod = isMac ? e.ctrlKey : e.metaKey
  // Behind a sheet (settings / forwards) only the sheet chords are allowed;
  // jumping tabs there would close the sheet the user is looking at.
  if (mod && !wrongMod && !e.shiftKey && !e.altKey && !store.sheet && e.key >= '1' && e.key <= '9') {
    e.preventDefault()
    const n = Number(e.key)
    const tab = n === 9 ? store.tabs[store.tabs.length - 1] : store.tabs[n - 1]
    if (tab) {
      store.setActive(tab.id)
      store.setPage('terminal')
    }
    return
  }

  // Ctrl/⌘+B folds the host rail on the terminal page. Hard-wired: Ctrl+B is
  // tmux's prefix, so inside a live terminal it still goes to the shell.
  if (mod && !wrongMod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b' && !store.sheet) {
    if (!(inTerminal && store.activePane?.status === 'connected')) {
      e.preventDefault()
      store.setTermSidebarHidden(!store.termSidebarHidden)
      return
    }
  }

  // Dispatch a matching chord to its handler. Ctrl+W respects a live terminal
  // (werase) via a flag on the handler.
  // Terminals stay mounted behind a sheet; the shortcuts that act on one (close,
  // split, focus…) only apply while you can see it.
  const onTerm = !store.sheet
  const handlers: Record<RebindableAction, () => void> = {
    palette: () => store.togglePalette(),
    palette2: () => store.togglePalette(),
    newTab: () => store.openNewTabPalette(),
    closeTab: () => {
      if (!onTerm) return
      if (inTerminal && store.activePane?.status === 'connected') return
      if (store.activeId) void store.closeTabSafe(store.activeId)
    },
    reopenTab: () => {
      if (onTerm) store.reopenClosedTab()
    },
    reconnect: () => {
      if (onTerm && store.activePane) void store.reconnect(store.activePane.id)
    },
    nextTab: () => {
      store.nextTab(1)
      if (store.tabs.length) store.setPage('terminal')
    },
    prevTab: () => {
      store.nextTab(-1)
      if (store.tabs.length) store.setPage('terminal')
    },
    moveTabLeft: () => {
      if (onTerm) store.moveTabOffset(-1)
    },
    moveTabRight: () => {
      if (onTerm) store.moveTabOffset(1)
    },
    split: () => {
      if (onTerm && store.active && store.activePane?.status === 'connected') void store.splitPane(store.active.id, 'row')
    },
    splitCol: () => {
      if (onTerm && store.active && store.activePane?.status === 'connected') void store.splitPane(store.active.id, 'col')
    },
    focus: () => {
      if (!onTerm) return
      const tab = store.active
      const order = tab ? collectPaneIds(tab.layout) : []
      if (order.length > 1) {
        const i = order.indexOf(tab!.activePaneId)
        const next = order[(i + 1) % order.length]
        store.setActivePane(tab!.id, next)
      }
    },
    closePane: () => {
      if (onTerm && store.activePane) store.closePane(store.activePane.id)
    },
    broadcast: () => {
      if (onTerm) store.toggleBroadcastInput()
    },
    sftp: () => store.toggleSftp(),
    history: () => store.toggleHistory(),
    settings: () => store.toggleSettings(),
    shortcuts: () => store.toggleSettings(true, 'keys'),
    zoomIn: () => zoom.step(1),
    zoomOut: () => zoom.step(-1),
    zoomReset: () => zoom.reset()
  }
  // Settings / forwards is a dialog over the shell: only the chords that belong to
  // it (open/close, zoom) work behind it. Ctrl+K would open the palette under the
  // dim layer, Ctrl+W would close a tab nobody can see.
  const SHEET_CHORDS: RebindableAction[] = ['settings', 'shortcuts', 'zoomIn', 'zoomOut', 'zoomReset']
  for (const id of REBINDABLE_ACTIONS) {
    if (chordMatches(e, effective(id))) {
      e.preventDefault()
      if (store.sheet && !SHEET_CHORDS.includes(id)) return
      handlers[id]()
      return
    }
  }
}

let offEvent: (() => void) | null = null
let offOpenTarget: (() => void) | null = null
let offOnlineChanged: (() => void) | null = null
let offUpdateState: (() => void) | null = null
let offHostsChanged: (() => void) | null = null
/** Converts a #rrggbb hex color into an rgba() string at the given alpha. */
function accentSoft(hex: string, alpha = 0.14): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) return ''
  const n = parseInt(m[1], 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
}
/** Picks black or white text for a filled accent surface: a light custom
 *  accent (e.g. pale yellow) needs dark labels to stay readable. */
function accentContrast(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) return '#fff'
  const n = parseInt(m[1], 16)
  const srgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  const lum = 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2]
  // Black and white are equally readable at relative luminance 0.179; above
  // that dark text wins (a mid-grey accent got white text at 3.9:1 before).
  return lum > 0.179 ? '#0b0d11' : '#fff'
}
// Apply the custom accent (or reset to the theme default) whenever it changes.
watch(
  () => store.accentColor,
  (hex) => {
    const root = document.documentElement
    if (hex) {
      root.style.setProperty('--accent', hex)
      root.style.setProperty('--accent-soft', accentSoft(hex))
      root.style.setProperty('--accent-contrast', accentContrast(hex))
    } else {
      root.style.removeProperty('--accent')
      root.style.removeProperty('--accent-soft')
      root.style.removeProperty('--accent-contrast')
    }
  },
  { immediate: true }
)

// Round-trip time of the sessions on screen, for the footer / pane meta rows.
// Only the active tab's live sessions, only while the window is visible: each reading is a throwaway exec channel.
const LATENCY_EVERY = 15_000
const liveSessionIds = computed(() =>
  (store.active?.panes ?? []).filter((p) => p.status === 'connected' && p.sshSessionId).map((p) => p.sshSessionId as string)
)
function pollLatency(): void {
  if (document.visibilityState === 'hidden') return
  const ids = liveSessionIds.value
  if (ids.length) void store.refreshLatency(ids)
}
let latencyTimer: ReturnType<typeof setInterval> | undefined
watch(liveSessionIds, (ids, old) => {
  if (ids.join() !== (old ?? []).join()) pollLatency()
})
onMounted(() => {
  latencyTimer = setInterval(pollLatency, LATENCY_EVERY)
})
onBeforeUnmount(() => {
  if (latencyTimer) clearInterval(latencyTimer)
})

let stopCaptionDim: (() => void) | undefined
onMounted(() => {
  stopCaptionDim = watchCaptionDim(document.body)
})
onBeforeUnmount(() => stopCaptionDim?.())

const booted = ref(false)
onMounted(async () => {
  // Subscribe to main→renderer events before the first await: booting awaits
  // several IPC round-trips (and restoreSavedTabs starts connections), while
  // did-finish-load may already deliver a launch target or session event.
  offEvent = window.api.ssh.onEvent((ev) => {
    // Non-fatal, session-scoped advisories (X11 refused / no local X server)
    // never touch the connection state machine — just tell the user once.
    if (ev.notice) {
      const notices: Record<string, [string, 'info' | 'error']> = {
        'x11-no-server': ['app.x11NoServer', 'error'],
        'x11-refused': ['app.x11Refused', 'error'],
        'x11-starting': ['app.x11Starting', 'info']
      }
      const entry = notices[ev.notice]
      if (entry) toast(t(entry[0]), entry[1])
      return
    }
    store.applyEvent(ev.sessionId, ev.status, ev.message)
  })
  // A launch target (CLI `-c user@host` or a x-ssh:// URL) arrives from main:
  // seed the command palette with it so the existing connect/password flow runs.
  offOpenTarget = window.api.onOpenTarget((target) => {
    if (/\s/.test(target)) return
    store.paletteSeed = target
    store.togglePalette(true)
  })
  // Machine woke from sleep / screen unlocked: the network may have dropped while
  // suspended, so re-evaluate connectivity and let dropped sessions retry.
  offOnlineChanged = window.api.onOnlineChanged(() => {
    store.handleWake()
    void refreshNetworkStatus()
  })
  // electron-updater state → 轻量提示。Windows 会自动后台下载、退出时安装;mac 只
  // 提示,让用户去设置里的更新卡片「前往下载」覆盖安装(见 src/main/updater.ts)。
  offUpdateState = window.api.onUpdateState((s) => {
    if (s.phase === 'available') {
      const v = s.latest ?? ''
      toast(t(isMac ? 'app.updateAvailableMac' : 'app.updateAvailableWin', { v }), 'info')
    } else if (s.phase === 'downloaded') {
      toast(t('app.updateDownloaded', { v: s.latest ?? '' }), 'info')
    }
  })
  // Main updated a saved host on its own (the OS detected on connect).
  offHostsChanged = window.api.hosts.onChanged(() => void store.loadHosts())
  // The preload already applied the launch-time zoom before the first paint;
  // the stored value wins if it differs (a renderer reload after the user
  // zoomed carries stale launch prefs).
  const storedRaw = await window.api.settings.get<number>('zoom')
  // Never saved: keep the default the preload applied (Number(null) would read as 0).
  const storedZoom = storedRaw === undefined || storedRaw === null ? NaN : Number(storedRaw)
  if (Number.isFinite(storedZoom)) zoom.restore(storedZoom)
  await Promise.all([
    store.loadHosts(),
    store.loadSecretsStatus(),
    store.loadSettings(),
    store.loadSnippets(),
    store.loadKnownHosts(),
    store.loadSftpBookmarks(),
    store.loadSftpRecent(),
    store.loadSnapshots(),
    store.loadLockStatus()
  ])
  await store.restoreSavedTabs()
  // Tabs restored from last time: open on them rather than the host list.
  if (store.tabs.length) store.setPage('terminal')
  booted.value = true
  store.initSftpProgress()
  void refreshNetworkStatus()
  window.addEventListener('keydown', onGlobalKey)
  window.addEventListener('wheel', onWheel, { passive: false, capture: true })
  window.addEventListener('online', onNetworkOnline)
  window.addEventListener('offline', onNetworkOffline)
  // Pull the deferred chunks in while the app is idle, so the first connection
  // never waits on them.
  const prefetch = (): void => {
    void import('./components/TerminalView.vue')
    void import('./components/SftpDrawer.vue')
  }
  if (window.requestIdleCallback) window.requestIdleCallback(prefetch, { timeout: 2000 })
  else setTimeout(prefetch, 200)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKey)
  window.removeEventListener('wheel', onWheel, { capture: true } as EventListenerOptions)
  window.removeEventListener('online', onNetworkOnline)
  window.removeEventListener('offline', onNetworkOffline)
  stopOfflinePoll()
  window.api.setCaptionOffline(false)
  offEvent?.()
  offOpenTarget?.()
  offOnlineChanged?.()
  offUpdateState?.()
  offHostsChanged?.()
})
</script>

<template>
  <div class="app" :class="{ 'no-sidebar': store.termSidebarHidden }">
    <AppSidebar :hidden="store.termSidebarHidden" @new-host="openNewHost" @edit-host="openEditHost" />

    <div class="workspace">
      <!-- The one shell: tabs, the stage, the status line. Settings and port forwarding
           open as sheets over it; the host rail is the only list of hosts. -->
      <section class="page term-page">
        <TabBar />
        <main class="stage">
          <div class="console">
          <div class="main-area">
            <!-- A tab holds a nested split tree of panes rendered recursively. -->
            <template v-for="tab in store.tabs" :key="tab.id">
              <PaneNode
                v-show="tab.id === store.activeId"
                :node="tab.layout"
                :tab="tab"
                :root="true"
                :path="[]"
                :tab-active="tab.id === store.activeId"
                :mod-key="modKey"
                @cwd="onCwd"
              />
            </template>

            <StartScreen v-if="!store.tabs.length" @new-host="openNewHost" />

            <!-- Disconnected banner for the active pane -->
            <div v-if="bannerShown" class="closed-banner">
              <span>{{ t('app.sessionClosed') }}</span>
              <button
                ref="bannerBtn"
                class="banner-btn"
                @click="store.activePane && store.reconnect(store.activePane.id)"
              >{{ t('app.reconnect') }}</button>
              <span class="banner-dim">{{ t('app.orClose', { keys: `${modKey}+W` }) }}</span>
            </div>
          </div>
          </div>

          <!-- Files: docked beside the terminal, or expanded to fill the stage.
               One instance either way: two v-if branches unmounted/remounted
               the drawer on expand/dock, and its onBeforeUnmount stopped the
               continuous sync the user had just started. -->
          <div
            v-if="store.sftpOpen && store.activePane?.status === 'connected'"
            :class="store.sftpFull ? 'files-full' : 'files-dock'"
          >
            <SftpDrawer
              :page="store.sftpFull"
              :session-id="store.activePane?.sshSessionId"
              :open="store.sftpOpen"
              :terminal-cwd="activeCwd"
              :reload-key="sftpReloadKey"
              @close="store.toggleSftp(false)"
              @toggle-full="store.setSftpFull(!store.sftpFull)"
              @edit-file="onEditFile"
              @edit-external="onEditExternal"
              @open-with="onOpenWith"
              @cd-terminal="onCdTerminal"
            />
          </div>
        </main>
        <CompareBar />
        <StatusBar />
      </section>

    </div>

    <ModalShell :open="store.sheet === 'settings'" :width="940" tall @close="store.toggleSettings(false)"><SettingsDialog /></ModalShell>
    <ModalShell :open="store.sheet === 'forwards'" :width="760" tall @close="store.openSheet(null)"><ForwardsPage /></ModalShell>

    <CommandPalette @new-host="openNewHost" @edit-host="openEditHost" />
        <HostEditor :open="editorOpen" :host="editingHost" @close="editorOpen = false" />
    <TextEditor
      :open="editorFileOpen"
      :session-id="store.activePane?.sshSessionId"
      :path="editFilePayload.path"
      :name="editFilePayload.name"
      @close="editorFileOpen = false"
      @saved="onEditorSaved"
    />
    <TransferPanel />
    <SnippetVarsDialog />
    <TooltipLayer />
    <ConfirmDialog />
    <ToastHost />
    <ZoomHud />
    <HistorySearch />
    <TmuxDialog />
    <ForwardDialog />
    <PublishKeyDialog />
    <SessionReplayDialog />
    <LockScreen v-if="store.lockLocked" />
  </div>
</template>

<style scoped>
.app {
  display: flex;
  height: 100%;
}
.workspace {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  background: var(--bg);
}
.page {
  flex: 1;
  min-height: 0;
}
.term-page {
  display: flex;
  flex-direction: column;
}
.stage {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  background: var(--console);
}
/* Docked: display: contents makes the drawer a direct flex item of the stage
   again, exactly as it was when it was the v-if branch itself. */
.files-dock {
  display: contents;
}
/* The file view expanded over the stage (the terminals stay mounted underneath). */
.files-full {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  padding: 10px 14px 12px;
  background: var(--bg);
}
.files-full > :deep(.sftp) {
  flex: 1;
  min-height: 0;
}
/* The terminal block. One session: a framed console with its own bar. Side by
   side: no frame here, each pane is its own framed box (see PaneNode). */
.console {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}
.main-area {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  height: 100%;
  color: var(--text-dim);
}
.spinner {
  width: 26px;
  height: 26px;
  border: 2.5px solid var(--border-strong);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.closed-banner {
  position: absolute;
  bottom: 14px;
  left: 50%;
  transform: translateX(-50%);
  /* Above the pane chrome it overlaps — a split's focused cell (1), the
     unfocused scrim (3) and the per-pane close button (6) all sit in this same
     stacking context and would otherwise paint over the banner and swallow the
     click. Still below the terminal's search bar (60) and menu (90). */
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px 6px 16px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 999px;
  font-size: 12px;
  color: var(--text-dim);
}
.banner-btn {
  padding: 4px 12px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 500;
}
.banner-btn:hover {
  background: var(--accent);
  color: var(--accent-contrast);
}
.banner-dim {
  color: var(--text-faint);
}
</style>
