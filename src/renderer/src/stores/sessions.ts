import { defineStore } from 'pinia'
import { reactive, toRaw } from 'vue'
import { useI18n } from '../lib/i18n'
import { useToast } from '../composables/toast'
import { useConfirm } from '../composables/confirm'
import { useSnippetVars } from '../composables/snippetVars'
import { clampConcurrency } from '../../../shared/fsUtils'
import { DEFAULT_COMPARE_SERVICE, compareCommandLabels, isValidService, type CompareMetric } from '../../../shared/compare'
import {
  DEFAULT_HOSTS_SORT,
  buildGroups,
  insertBefore,
  isHostsSort,
  patchesForOrder,
  reorderGroupNames,
  type HostPatch,
  type HostsSort
} from '../../../shared/hostGroups'
import {
  decideStatusEvent,
  isPermanentConnectCode,
  nextReconnectFloorMs,
  retryDelayMs,
  shouldReviveOnOnline
} from '../lib/reconnect'
import { isCancelled, formatTransferError } from '../lib/transferFormat'
import { hostKeyName } from '../../../shared/hostKey'
import { liveSnippetSessionId } from '../lib/snippetSession'
import { hasLiveConnectedPane, closeOthersNeedsConfirm } from '../lib/snapshotGuard'
import { closeAllNeedsConfirm } from '../lib/tabCloseGuard'
import { broadcastInputTargets, connectedSessionIds } from '../lib/broadcast'

import { formatTransferName } from '../lib/transferFormat'
import { toPlain } from '../lib/plain'
import { connectFailureMessage, sessionEventMessage } from '../lib/connectFailure'
import { ipcReason } from '../lib/ipcError'
import {
  buildFlatTree,
  buildGrid,
  collectPaneIds,
  plainLayout,
  splitLeaf,
  removePane,
  setPaneRatio
} from '../lib/paneLayout'
import type { LayoutNode, SplitDir } from '../lib/paneLayout'
import type {
  ConnectParams,
  Host,
  HostForward,
  ForwardMode,
  KnownHostEntry,
  SessionStatus,
  Snippet,
  SftpProgress,
  TransferHistoryItem,
  DownloadItem,
  Reachability,
  ForwardErrorCode
} from '../../../shared/types'

const { t } = useI18n()
const { toast } = useToast()
const { confirm } = useConfirm()

let counter = 0
const uid = (p: string): string => `${p}-${Date.now()}-${counter++}`

/** A live port-forward failure, in the UI language. */
function forwardError(r: { error?: string; code?: ForwardErrorCode }): string {
  switch (r.code) {
    case 'no-session':
      return t('app.needLiveSession')
    case 'bad-port':
      return t('fw.badPort')
    case 'already':
      return t('fw.errAlready')
    case 'in-use':
      return t('fw.errInUse')
    default:
      if (r.error === 'window-not-ready') return t('app.windowNotReady')
      return r.error || t('fw.fail')
  }
}

// Background online probe: one full round at a time, and results from a round
// that started before a newer probe of the same host are dropped.
let probeRoundBusy = false
// loadHosts: toast only on the first failure in a streak (boot + onChanged).
let hostsLoadFailToasted = false
// secretsStatus: toast only once per launch when the vault is unreadable.
let secretsLoadFailToasted = false
let lastFullProbe = 0
let settingsLoadFailToasted = false
let probeSeq = 0
const probeSeqOf = new Map<string, number>()

// loadKnownHosts runs on every successful connect; toast only on ok→fail.
let knownHostsLoadFailed = false

export const forwardKey = (f: HostForward): string => `${f.mode ?? 'local'}:${f.localPort}`
export interface ForwardRow {
  rule: HostForward
  saved: boolean
  running: boolean
  /** Pane that owns a temporary rule (one host can have several live panes). */
  pane?: Pane
  /** Every connected pane carrying this temporary rule (cloned panes included). */
  panes?: Pane[]
}
/** One host's (or one unsaved session's) port forwards on the 端口转发 page. */
export interface ForwardGroup {
  id: string
  host?: Host
  title: string
  sub: string
  /** A connected pane of this host, when there is one. */
  pane?: Pane
  /** Every connected pane of this host (saved rules run on all of them). */
  panes?: Pane[]
  rows: ForwardRow[]
}


// Panes with a connect currently in flight. Guards against overlapping connects
// (double-clicked "reconnect", a manual retry racing a scheduled one) which
// would otherwise orphan a live SSH session by overwriting its id.
const inFlight = new Set<string>()

// Panes whose host key is being trusted right now. A double-click (or Enter +
// click) on the trust button used to run trustAndReconnect twice: the first
// call consumes the rejection, the second gets `{ ok: false }` and still
// reconnects while the first write is in flight. Android's HostKeyGate has
// ignored re-entry since M3.105; this is the desktop equivalent.
// Multi-click guard. Wrapped in `reactive` so the card can disable its button
// while the write is in flight — a plain Set left the button looking ready, so
// a user whose first click appeared to do nothing (it was writing) kept
// clicking, and each click stacked another error toast.
const trustingPanes = reactive(new Set<string>())

/** Whether this pane's "trust key" write is currently in flight. */
export function isTrustingPane(paneId: string): boolean {
  return trustingPanes.has(paneId)
}

/** Stable owner key for a connection target. Saved hosts use their id; an
 *  unsaved quick connect has no id, so fall back to the endpoint it dials. */
export function connectOwnerKey(
  params: Pick<ConnectParams, 'hostId' | 'host' | 'port' | 'username'>
): string {
  return params.hostId
    ? `id:${params.hostId}`
    : `addr:${params.username}@${params.host}:${params.port || 22}`
}

/** Recent session id -> owner mapping. `pane.sshSessionId` is cleared as soon
 *  as the link drops, but transfer error events arrive around the same time and
 *  need to know which host/session the failed transfer belonged to. */
const sessionOwners = new Map<string, { hostId?: string; key: string }>()
function rememberSessionOwner(sessionId: string, owner: { hostId?: string; key: string }): void {
  sessionOwners.set(sessionId, owner)
  while (sessionOwners.size > 256) {
    const oldest = sessionOwners.keys().next().value
    if (oldest === undefined) break
    sessionOwners.delete(oldest)
  }
}

// Sessions the store has deliberately closed (a reconnect replacing a dead
// session, a tab being torn down). Main still emits their final error/closed
// event, which would otherwise be attributed to whatever pane now holds that
// id — or, worse, read as a fresh drop and restart the reconnect loop.
//
// Bounded: an id is normally removed when its event arrives, but a session that
// is gone without a word would accumulate forever. Only the most recent few
// matter — an event later than that belongs to a session nothing is waiting on.
const retiredSessions = new Set<string>()
const RETIRED_KEEP = 64

/** Per-store write queue for collapsed host groups: rapid folds/unfolds must
 *  not let an older failed write roll back a newer toggle, and a retry after a
 *  failed write has to persist the full latest list. */
interface CollapsePersist {
  saved: string[]
  rev: number
  chain: Promise<void>
}
const collapsePersist = new WeakMap<object, CollapsePersist>()
function collapseState(store: object, initial: string[]): CollapsePersist {
  let st = collapsePersist.get(store)
  if (!st) {
    st = { saved: [...initial], rev: 0, chain: Promise.resolve() }
    collapsePersist.set(store, st)
  }
  return st
}

function retireSession(sessionId: string): void {
  retiredSessions.add(sessionId)
  while (retiredSessions.size > RETIRED_KEEP) {
    const oldest = retiredSessions.values().next().value
    if (oldest === undefined) break
    retiredSessions.delete(oldest)
  }
}

/**
 * The current tabs as the persisted shape: layout tree + panes in depth-first
 * order, with secrets stripped. Shared by `persistTabs` and `saveSnapshot`,
 * which had grown two identical copies.
 */
function serializeTab(
  t: { title: string; layout: LayoutNode; panes: Pane[]; activePaneId: string },
  stripSecrets = true
): PersistedTab {
  const byId = new Map(t.panes.map((p) => [p.id, p]))
  // A predicate rather than `.filter(p => !!p)`: it drops the panes a stale
  // layout still refers to and tells the compiler they are gone, so nothing
  // below needs a non-null assertion.
  const ordered = collectPaneIds(t.layout)
    .map((id) => byId.get(id))
    .filter((p): p is Pane => p !== undefined)
  return {
    title: t.title,
    tree: plainLayout(t.layout),
    activeIndex: Math.max(0, ordered.findIndex((p) => p.id === t.activePaneId)),
    panes: ordered.map((p) => {
      // 深拷贝:浅拷贝后嵌套数组(portForwards 等)里还可能是 Vue 代理,跨 IPC 结构化克隆
      // 会失败 —— openTabs 就一直存不下去。
      const params = toPlain(p.params)
      if (stripSecrets) {
        delete params.password
        delete params.passphrase
      }
      return { params, cwd: p.lastSftpPath }
    })
  }
}

function serializeTabs(tabs: { title: string; layout: LayoutNode; panes: Pane[]; activePaneId: string }[]): PersistedTab[] {
  return tabs.map((t) => serializeTab(t, true))
}

// Guards the global sftp:progress subscription so it's registered exactly once
// regardless of how many components/actions request it.
let sftpProgressInit = false
const sftpSpeedMeta = new Map<string, { bytes: number; time: number }>()
// Timers that prune finished transfers from the live list.
const sftpCleanupTimers = new Set<number>()
// Whether a refused openTabs write has already been toasted this streak.
let tabsPersistFailToasted = false

/** One terminal session. A tab holds one or more panes (split view). */
export interface Pane {
  id: string
  status: SessionStatus
  /** ssh2 session id from the main process, set once connected. */
  sshSessionId?: string
  message?: string
  /** Machine-readable failure code from the last connect attempt. */
  errorCode?: string
  /** Fingerprint the last host-key rejection reported (to trust on confirm). */
  hostKey?: string
  /** Which host a host-key rejection concerns (jump hop — the target's own
   *  address is already in `params` and needs no copy). */
  hostKeyHost?: string
  hostKeyPort?: number
  /** Params used to open the session; retained in-memory for reconnect. */
  params: ConnectParams
  /** Auto-reconnect state (set while retrying after an unexpected drop). */
  reconnectAttempt?: number
  reconnectTimer?: number
  /** Floor (ms) for the next reconnect wait, set when the last attempt was
   *  refused by the server's connection-rate limiting (PerSourcePenalties).
   *  Cleared on a successful connect or when the loop is cancelled. */
  reconnectMinDelayMs?: number
  /** Last directory shown in the SFTP drawer, for path restore on reconnect. */
  lastSftpPath?: string
  /** Forward keys (`mode:localPort`) actually bound on the last connect. */
  openedForwards?: string[]
}

export interface Tab {
  id: string
  title: string
  hostId?: string
  /** Split layout tree of the panes (leaves are panes, branches are splits). */
  layout: LayoutNode
  panes: Pane[]
  activePaneId: string
  /** Live input broadcast: keyboard/paste input typed in any pane of this tab
   *  is sent to every connected pane of the tab. Runtime-only; cleared as soon
   *  as fewer than two panes stay connected. */
  broadcastInput?: boolean
}

/** Turns broadcast input off once a tab no longer has two live shells, so a
 *  later reconnect never silently re-arms it. */
function normalizeBroadcast(tab: Tab): void {
  if (tab.broadcastInput && connectedSessionIds(tab.panes).length < 2) tab.broadcastInput = false
}

/** One host's answer to a comparison probe, shown under the side-by-side panes. */
export interface CompareItem {
  paneId: string
  /** What the panes are called in the summary (the host's name). */
  name: string
  /** The commands as a person would type them (same order as `outputs`). */
  commands: string[]
  /** null = that command failed or the pane was not connected. */
  outputs: (string | null)[]
}
export interface CompareResult {
  metric: CompareMetric
  service: string
  items: CompareItem[]
  at: number
}

export type CursorStyle = 'bar' | 'block' | 'underline'

/** A serializable tab layout (secrets stripped) used for persistence/snapshots. */
export interface PersistedTab {
  title: string
  /** Legacy flat direction (pre-nested builds). Superseded by `tree`. */
  layout?: 'row' | 'col'
  /** Nested split tree referencing pane indices (in the same DFS order as panes). */
  tree?: LayoutNode
  activeIndex: number
  panes: { params: ConnectParams; cwd?: string }[]
  /** Back-compat for pre-layout builds that stored a single pane's params. */
  params?: ConnectParams
}

/** A named, restorable capture of the whole tab layout. */
export interface Snapshot {
  id: string
  name: string
  savedAt: number
  tabs: PersistedTab[]
}

/** An interrupted upload queued for resume after a reconnect. */
export interface TransferOp {
  id: string
  remoteDir: string
  localPaths: string[]
  at: number
  /** The host it ran against; resume only on a session of that host. */
  hostId?: string
  /** Unsaved quick-connect endpoint key (session ids change on reconnect). */
  hostKey?: string
  /** Session that produced it (legacy fallback when no host identity exists). */
  sessionId?: string
}

/** An interrupted download waiting to be resumed (fixed local destination). */
export interface DownloadQueueOp {
  id: string
  sessionId: string
  /** The host the download ran against. A reconnect replaces the session id,
   *  so resume maps through this instead — ops whose session is gone and that
   *  carry no hostId are kept (never dropped) until their host connects. */
  hostId?: string
  /** Unsaved quick-connect endpoint key (same reconnect remapping). */
  hostKey?: string
  items: DownloadItem[]
  localDir: string
  at: number
}

export type SettingsTab = 'general' | 'terminal' | 'connection' | 'keys' | 'security'

/** What the app can be asked to show. There is one shell (host rail, tabs, status
 *  line); 'settings' and 'forwards' open as side sheets over it, 'sftp' expands
 *  the file view, and 'hosts' / 'terminal' just mean "the shell, nothing on top". */
export type AppPage = 'hosts' | 'terminal' | 'sftp' | 'forwards' | 'settings'
export type Sheet = 'settings' | 'forwards' | null
export const SIDEBAR_DEFAULT_W = 280
export const SIDEBAR_MIN_W = 220
export const SIDEBAR_MAX_W = 420
export const clampSidebarWidth = (w: number): number =>
  Math.round(Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, w)))
export type { HostsSort }

/** Startup layout from main's launch prefs (read synchronously by the preload),
 *  so the first frame already has the saved sidebar / view — loading them
 *  later from settings painted the defaults first and then jumped. */
const bootPrefs = (typeof window !== 'undefined' ? window.api?.prefs : undefined) ?? {}
const bootWidth = Number(bootPrefs.sidebarWidth)
/** Last sidebar width known on disk (or the startup default). Drag/persist failures roll back here. */
let savedSidebarWidth = bootWidth > 0 ? clampSidebarWidth(bootWidth) : SIDEBAR_DEFAULT_W

interface State {
  hosts: Host[]
  /** hosts.json existed but could not be read: saving is refused until the
   *  user explicitly starts over (Settings -> Security). */
  hostsBad: boolean
  tabs: Tab[]
  activeId: string | null
  /** The side sheet over the shell, if any. */
  sheet: Sheet
  /** The file view fills the stage instead of docking as a side panel. */
  sftpFull: boolean
  sidebarCollapsed: boolean
  /** On the 终端 page the sidebar can be hidden entirely (terminal full width);
   *  remembered, so every session opens the way it was last left. */
  termSidebarHidden: boolean
  /** Sidebar width when expanded (dragged by its right edge). */
  sidebarWidth: number
  hostsSort: HostsSort
  /** Hosts whose names share a prefix and a trailing number form a group by themselves. */
  autoGroup: boolean
  /** Sort 自定义: locked = the order cannot be changed by accident (no handles, no dragging). */
  sortLocked: boolean
  /** The hand-made order of the groups (names), used by the sort 自定义. */
  groupOrder: string[]
  /** Group headings the user folded in the host rail (names, persisted). */
  collapsedGroups: string[]
  termFocusTick: number
  /** Round-trip time per live ssh session id, in ms (null = not measurable). */
  latency: Record<string, number | null>
  /** Last side-by-side comparison per tab, and which probe is running. */
  compare: Record<string, CompareResult | undefined>
  comparing: string
  /** Background online probe results, by host id (see main/reachability.ts). */
  reach: Record<string, Reachability>
  /** Saved host being connected from 打开 SFTP (buttons show busy meanwhile). */
  sftpConnecting: string
  paletteOpen: boolean
  sftpOpen: boolean
  settingsOpen: boolean
  historyOpen: boolean
  /** Which settings section is showing. */
  settingsTab: SettingsTab
  /** A saved host whose editor a connect-failure card asked to open (see lib/connectActions.ts). */
  hostEditorIntent: string | null
  externalEditor: string | null
  snippets: Snippet[]
  knownHosts: KnownHostEntry[]
  sftpBookmarks: string[]
  /** Recently-visited SFTP remote dirs (MRU, capped), persisted. */
  sftpRecent: string[]
  snapshots: Snapshot[]
  transferQueue: TransferOp[]
  /** Interrupted downloads waiting to be resumed into a fixed local dir. */
  downloadQueue: DownloadQueueOp[]
  /** Finished SFTP transfers, persisted across restarts (newest first). */
  transferHistory: TransferHistoryItem[]
  /** Live SFTP transfers (all sessions), tracked globally so they update and
   *  notify even when the drawer is closed or the window is minimized. */
  transfers: SftpProgress[]
  /** Smoothed transfer speed (bytes/sec) per job id. */
  transferSpeeds: Record<string, number>
  /** Whether the global transfers panel (overlays) is open. */
  transferPanelOpen: boolean
  // Preferences (persisted in settings.json).
  keepaliveSec: number
  connectTimeoutSec: number
  connectRetries: number
  transferConcurrency: number
  /** Verify each downloaded file's SHA-256 against the remote copy. */
  verifyChecksums: boolean
  /** Identify hosts' OS in the background (quiet read-only login). */
  autoDetectOs: boolean
  shellIntegration: boolean
  terminalFontFamily: string
  terminalCursor: CursorStyle
  terminalTheme: string
  restoreTabs: boolean
  autoReconnect: boolean
  /** Auto-reconnect restored tabs on launch (rather than showing them closed). */
  restoreConnect: boolean
  /** `cd` into the last-browsed directory on reconnect / restore. */
  restoreCwd: boolean
  notifications: boolean
  /** Play a system sound on desktop notifications (transfer done / disconnect). */
  notifySound: boolean
  /** Scheduled automatic backups (dir + interval hours). */
  autoBackup: boolean
  autoBackupDir: string | null
  autoBackupEveryHours: number
  /** Per-extension default opener program path (ext → executable). */
  fileOpeners: Record<string, string>
  /** Custom UI accent color ('' = default per theme). */
  accentColor: string
  /** User overrides for rebindable app shortcuts (action → chord). */
  keybindings: Record<string, string>
  /** Whether a master-lock passphrase has been configured. */
  lockEnabled: boolean
  /** Whether the app is currently locked (secrets gated until unlocked). */
  lockLocked: boolean
  /** True when tabs were restored while locked, so they reconnect after unlock. */
  restorePendingUnlock: boolean
  /** Pre-filled palette query (from a launch CLI/URL target), consumed on open. */
  paletteSeed: string | null
  /** With paletteSeed: jump straight to the seeded quick connect's password step. */
  paletteQuick: boolean
  /** Opened from "+" / the new-tab shortcut: Enter on a host that is already open opens it in a
   *  new tab instead of jumping to the open one. Consumed on open. */
  paletteNewTab: boolean
  /** Open the palette on this saved host's password step (no password saved). */
  palettePasswordFor: string | null
  confirmPaste: boolean
  /** Strip non-printing control characters from pasted text (default on). */
  sanitizePaste: boolean
  /** Auto-copy the terminal selection to the clipboard on select. */
  allowRemoteClipboard: boolean
  /** Middle mouse button pastes the clipboard (default on). */
  middleClickPaste: boolean
  /** Right mouse button pastes the clipboard instead of the context menu. */
  rightClickPaste: boolean
  /** Confirm before closing a tab that still has a live session (default off). */
  confirmClose: boolean
  /** Default per-transfer rate cap (KiB/s; 0 = unlimited). */
  transferRateKbps: number
  /** Minimize to the system tray on close (instead of quitting), so transfers
   *  keep running (default off). */
  minimizeToTray: boolean
  /** Silently check GitHub Releases for a newer build on startup (default on). */
  autoUpdateCheck: boolean
  /** Reuse a shared connection to the same host (ControlMaster-style
   *  multiplexing; default off). */
  connectionMultiplex: boolean
  /** Auto-attach-or-create a tmux session after connecting (default off). */
  tmuxOnConnect: boolean
  /** Name of the tmux session to auto-attach ('' = derive from the host). */
  tmuxSessionName: string
  /** Whether the tmux session-manager dialog is open. */
  tmuxOpen: boolean
  /** Whether the port-forward manager dialog is open. */
  forwardOpen: boolean
  /** Whether the "publish public key to hosts" dialog is open. */
  publishOpen: boolean
  /** Whether the session-recording replay dialog is open. */
  replayOpen: boolean
  /** Global show/hide hotkey (Electron accelerator, '' = disabled). */
  globalShowHide: string
  /** Whether the OS reports the network as online (drives an offline banner). */
  networkOnline: boolean
  /** Recently closed tabs (newest last) for Mod+Shift+T. Runtime-only, and
   *  snapshots keep quick-connect secrets in memory until locked/closed. */
  closedTabs: PersistedTab[]
}

export const useSessions = defineStore('sessions', {
  state: (): State => ({
    hosts: [],
  hostsBad: false,
    tabs: [],
    activeId: null,
    sheet: null,
    sftpFull: false,
    sidebarCollapsed: bootPrefs.sidebarCollapsed === true,
    termSidebarHidden: bootPrefs.termSidebarHidden === true,
    sidebarWidth: bootWidth > 0 ? clampSidebarWidth(bootWidth) : SIDEBAR_DEFAULT_W,
    latency: {},
    /** Bumped to ask the focused terminal to take the keyboard (after a host is opened from the rail). */
    termFocusTick: 0,
    compare: {},
    comparing: '',
    hostsSort: isHostsSort(bootPrefs.hostsSort) ? bootPrefs.hostsSort : DEFAULT_HOSTS_SORT,
    autoGroup: true,
    sortLocked: true,
    groupOrder: [],
    collapsedGroups: [],
    reach: {},
    sftpConnecting: '',
    paletteOpen: false,
    sftpOpen: false,
    settingsOpen: false,
    historyOpen: false,
    settingsTab: 'general',
    hostEditorIntent: null,
    externalEditor: null,
    snippets: [],
    knownHosts: [],
    sftpBookmarks: [],
    sftpRecent: [],
    snapshots: [],
    transferQueue: [],
    downloadQueue: [],
    transferHistory: [],
    transfers: [],
    transferSpeeds: {},
    transferPanelOpen: false,
    keepaliveSec: 20,
    connectTimeoutSec: 20,
    connectRetries: 6,
    transferConcurrency: 4,
    verifyChecksums: false,
    autoDetectOs: true,
    shellIntegration: true,
    terminalFontFamily: '',
    terminalCursor: 'bar',
    terminalTheme: '',
    restoreTabs: true,
    autoReconnect: true,
    restoreConnect: false,
    restoreCwd: true,
    notifications: true,
    notifySound: false,
    autoBackup: false,
    autoBackupDir: null,
    autoBackupEveryHours: 24,
    fileOpeners: {},
    accentColor: '',
    keybindings: {},
    lockEnabled: false,
    lockLocked: false,
    restorePendingUnlock: false,
    paletteSeed: null,
    paletteQuick: false,
    paletteNewTab: false,
    palettePasswordFor: null,
    confirmPaste: true,
    sanitizePaste: true,
    // On by default: TUIs that own the mouse (Codex, tmux, vim) copy by sending
    // OSC 52, so with it off their own "copy" silently did nothing and users never
    // knew why. Only an explicitly saved `false` turns it off.
    allowRemoteClipboard: true,
    middleClickPaste: true,
    rightClickPaste: false,
    confirmClose: false,
    transferRateKbps: 0,
    minimizeToTray: false,
    autoUpdateCheck: true,
    connectionMultiplex: false,
    tmuxOnConnect: false,
    tmuxSessionName: '',
    tmuxOpen: false,
    forwardOpen: false,
    publishOpen: false,
    replayOpen: false,
    globalShowHide: '',
    networkOnline: true,
    closedTabs: []
  }),

  getters: {
    /** Saved rules per host plus the temporary ones added to any of its live
     *  sessions, then live sessions that aren't saved hosts. A rule is
     *  "running" only on a connected pane where main actually bound it
     *  (`pane.openedForwards`). */
    forwardGroups(s): ForwardGroup[] {
      const panesByHost = new Map<string, Pane[]>()
      const loose: { pane: Pane; title: string }[] = []
      for (const tab of s.tabs) {
        for (const p of tab.panes) {
          if (p.status !== 'connected') continue
          const hid = p.params.hostId
          if (hid && s.hosts.some((h) => h.id === hid)) panesByHost.set(hid, [...(panesByHost.get(hid) ?? []), p])
          else loose.push({ pane: p, title: tab.title })
        }
      }
      const out: ForwardGroup[] = []
      for (const h of s.hosts) {
        const panes = panesByHost.get(h.id) ?? []
        const saved = h.portForwards ?? []
        const savedKeys = new Set(saved.map(forwardKey))
        const tempByKey = new Map<string, { rule: HostForward; panes: Pane[] }>()
        const temp: { rule: HostForward; panes: Pane[] }[] = []
        for (const p of panes) {
          for (const f of p.params.portForwards ?? []) {
            const k = forwardKey(f)
            if (savedKeys.has(k)) continue
            const existing = tempByKey.get(k)
            if (existing) {
              existing.panes.push(p)
              continue
            }
            const entry = { rule: f, panes: [p] }
            tempByKey.set(k, entry)
            temp.push(entry)
          }
        }
        if (!saved.length && !temp.length) continue
        out.push({
          id: h.id,
          host: h,
          title: h.label,
          sub: `${h.username}@${h.host}${h.port && h.port !== 22 ? ':' + h.port : ''}`,
          pane: panes[0],
          panes,
          rows: [
            ...saved.map((rule) => ({
              rule,
              saved: true,
              running: panes.some((p) => (p.openedForwards ?? []).includes(forwardKey(rule)))
            })),
            ...temp.map(({ rule, panes: tempPanes }) => ({
              rule,
              saved: false,
              running: tempPanes.some((p) => (p.openedForwards ?? []).includes(forwardKey(rule))),
              pane: tempPanes[0],
              panes: tempPanes
            }))
          ]
        })
      }
      for (const { pane, title } of loose) {
        const temp = pane.params.portForwards ?? []
        if (!temp.length) continue
        out.push({
          id: pane.id,
          title,
          sub: `${pane.params.username}@${pane.params.host}`,
          pane,
          panes: [pane],
          rows: temp.map((rule) => ({
            rule,
            saved: false,
            running: (pane.openedForwards ?? []).includes(forwardKey(rule)),
            pane,
            panes: [pane]
          }))
        })
      }
      return out
    },
    active: (s): Tab | undefined => s.tabs.find((t) => t.id === s.activeId),
    activePane(s): Pane | undefined {
      const t = s.tabs.find((x) => x.id === s.activeId)
      if (!t) return undefined
      return t.panes.find((p) => p.id === t.activePaneId) ?? t.panes[0]
    }
  },

  actions: {
    /** Locates a pane (and its tab) by pane id. */
    findPane(paneId: string): { tab: Tab; pane: Pane } | null {
      for (const tab of this.tabs) {
        const pane = tab.panes.find((p) => p.id === paneId)
        if (pane) return { tab, pane }
      }
      return null
    },
    paneBySession(sessionId: string): Pane | undefined {
      for (const tab of this.tabs) {
        const pane = tab.panes.find((p) => p.sshSessionId === sessionId)
        if (pane) return pane
      }
      return undefined
    },
    /** Owner of a session id, even after the pane cleared its dead id. */
    sessionOwner(sessionId: string): { hostId?: string; key: string } | undefined {
      const pane = this.paneBySession(sessionId)
      if (pane) return { hostId: pane.params.hostId, key: connectOwnerKey(pane.params) }
      return sessionOwners.get(sessionId)
    },

    async loadHosts(): Promise<void> {
      try {
        this.hosts = await window.api.hosts.list()
        hostsLoadFailToasted = false
        this.hostsBad = false
      } catch (e) {
        // Keep the previous list: [] reads as "no hosts" on the Connect page.
        // Do not rethrow — App.vue boot Promise.all must keep loading settings.
        if (!hostsLoadFailToasted) {
          hostsLoadFailToasted = true
          toast(t('hosts.loadFail'), 'error')
        }
        // list() rejects only when the file could not be read (and .bak too).
        // Saving is refused from here on, so the settings page needs to offer
        // the way out rather than letting every save fail silently.
        this.hostsBad = true
        console.error('hosts: load failed', e)
      }
    },

    async loadSecretsStatus(): Promise<void> {
      try {
        const s = await window.api.hosts.secretsStatus()
        if (s === 'bad' && !secretsLoadFailToasted) {
          secretsLoadFailToasted = true
          // Say what this means for the user, not just that something is wrong:
          // saving a password now fails on purpose (overwriting the unreadable
          // vault would destroy passwords that may still be recoverable on the
          // machine it came from), so the message has to name the way out.
          toast(t('app.secretsLoadFail'), 'error')
        }
      } catch (e) {
        console.error('hosts: secretsStatus failed', e)
      }
    },

    /** Discards an unreadable vault after the user has explicitly agreed. */
    async resetSecrets(): Promise<boolean> {
      try {
        // main 写盘失败时 resolve { ok: false } 而不是 reject:必须看返回值,
        // 否则会谎报「已重置」并把唯一的重置入口收起来。
        const r = await window.api.hosts.resetSecrets()
        if (!r?.ok) {
          toast(t('app.secretsResetFail'), 'error')
          return false
        }
        secretsLoadFailToasted = false
        toast(t('app.secretsResetOk'), 'success')
        return true
      } catch (e) {
        console.error('hosts: resetSecrets failed', e)
        toast(t('app.secretsResetFail'), 'error')
        return false
      }
    },

    /** Whether hosts.json could be read. 'bad' means saving is refused until
     *  the user chooses to start over (see resetHosts). */
    async loadHostsStatus(): Promise<void> {
      try {
        this.hostsBad = (await window.api.hosts.status()) === 'bad'
      } catch {
        this.hostsBad = false
      }
    },

    /** Discards an unreadable hosts.json after the user has explicitly agreed. */
    async resetHosts(): Promise<boolean> {
      try {
        const r = await window.api.hosts.reset()
        if (!r?.ok) {
          toast(t('app.hostsResetFail'), 'error')
          return false
        }
        this.hostsBad = false
        hostsLoadFailToasted = false
        toast(t('app.hostsResetOk'), 'success')
        await this.loadHosts()
        return true
      } catch (e) {
        console.error('hosts: reset failed', e)
        toast(t('app.hostsResetFail'), 'error')
        return false
      }
    },

    async loadSettings(): Promise<void> {
      try {
        if ((await window.api.settings.status()) === 'bad' && !settingsLoadFailToasted) {
          settingsLoadFailToasted = true
          toast(t('app.settingsLoadFail'), 'error')
        }
      } catch (e) {
        console.error('settings: status failed', e)
      }
      const [editor, ka, ct, cr, tc, vcs, ados, si, ff, cur, thm, rt, ar, rcn, rcw, nt, ns, cp, sp, tq, dq, tfh, abk, abd, abh] = await Promise.all([
        window.api.settings.get<string>('externalEditor'),
        window.api.settings.get<number>('keepaliveSec'),
        window.api.settings.get<number>('connectTimeoutSec'),
        window.api.settings.get<number>('connectRetries'),
        window.api.settings.get<number>('transferConcurrency'),
        window.api.settings.get<boolean>('verifyChecksums'),
        window.api.settings.get<boolean>('autoDetectOs'),
        window.api.settings.get<boolean>('shellIntegration'),
        window.api.settings.get<string>('terminalFontFamily'),
        window.api.settings.get<CursorStyle>('terminalCursor'),
        window.api.settings.get<string>('terminalTheme'),
        window.api.settings.get<boolean>('restoreTabs'),
        window.api.settings.get<boolean>('autoReconnect'),
        window.api.settings.get<boolean>('restoreConnect'),
        window.api.settings.get<boolean>('restoreCwd'),
        window.api.settings.get<boolean>('notifications'),
        window.api.settings.get<boolean>('notifySound'),
        window.api.settings.get<boolean>('confirmPaste'),
        window.api.settings.get<boolean>('sanitizePaste'),
        window.api.settings.get<TransferOp[]>('transferQueue'),
        window.api.settings.get<DownloadQueueOp[]>('downloadQueue'),
        window.api.settings.get<TransferHistoryItem[]>('sftpTransferHistory'),
        window.api.settings.get<boolean>('autoBackup'),
        window.api.settings.get<string>('autoBackupDir'),
        window.api.settings.get<number>('autoBackupEveryHours')
      ])
      this.externalEditor = editor ?? null
      this.keepaliveSec = typeof ka === 'number' ? ka : 20
      this.connectTimeoutSec = typeof ct === 'number' && ct > 0 ? ct : 20
      this.connectRetries = typeof cr === 'number' && cr >= 0 ? cr : 6
      this.transferConcurrency = clampConcurrency(typeof tc === 'number' ? tc : 4, 4)
      this.verifyChecksums = vcs === true
      this.autoDetectOs = ados !== false
      this.shellIntegration = si !== false
      this.transferQueue = tq ?? []
      this.downloadQueue = dq ?? []
      this.transferHistory = tfh ?? []
      this.terminalFontFamily = ff ?? ''
      this.terminalCursor = cur ?? 'bar'
      this.terminalTheme = thm ?? ''
      this.restoreTabs = rt !== false
      this.autoReconnect = ar !== false
      this.restoreConnect = rcn === true
      this.restoreCwd = rcw !== false
      this.notifications = nt !== false
      this.notifySound = ns === true
      this.autoBackup = abk === true
      this.autoBackupDir = abd ?? null
      this.autoBackupEveryHours = typeof abh === 'number' && abh > 0 ? abh : 24
      this.fileOpeners = (await window.api.settings.get<Record<string, string>>('fileOpeners')) ?? {}
      this.accentColor = (await window.api.settings.get<string>('accentColor')) ?? ''
      this.keybindings = (await window.api.settings.get<Record<string, string>>('keybindings')) ?? {}
      this.confirmPaste = cp !== false
      this.sanitizePaste = sp !== false
      this.allowRemoteClipboard = (await window.api.settings.get<boolean>('allowRemoteClipboard')) !== false
      this.middleClickPaste = (await window.api.settings.get<boolean>('middleClickPaste')) !== false
      this.rightClickPaste = (await window.api.settings.get<boolean>('rightClickPaste')) === true
      this.confirmClose = (await window.api.settings.get<boolean>('confirmClose')) === true
      // Sidebar collapsed / width / focus mode and the hosts view + sort start
      // from the launch prefs in state(), so the first frame is already right.
      // Re-read here only to catch up after a renderer reload (main reloads once
      // after a crash, and the launch prefs are from window creation): applied
      // only when the stored value exists and differs — on a normal launch they
      // match and nothing moves.
      const [sc, ts, swRaw, hs] = await Promise.all([
        window.api.settings.get<boolean>('sidebarCollapsed'),
        window.api.settings.get<boolean>('termSidebarHidden'),
        window.api.settings.get<number>('sidebarWidth'),
        window.api.settings.get<string>('hostsSort')
      ])
      if (typeof sc === 'boolean' && sc !== this.sidebarCollapsed) this.sidebarCollapsed = sc
      if (typeof ts === 'boolean' && ts !== this.termSidebarHidden) this.termSidebarHidden = ts
      const sw = Number(swRaw)
      if (sw > 0 && clampSidebarWidth(sw) !== this.sidebarWidth) this.sidebarWidth = clampSidebarWidth(sw)
      if (isHostsSort(hs) && hs !== this.hostsSort) this.hostsSort = hs
      // On unless switched off; the hand-made group order is a list of names.
      this.autoGroup = (await window.api.settings.get<boolean>('autoGroup')) !== false
      this.sortLocked = (await window.api.settings.get<boolean>('sortLocked')) !== false
      const go = await window.api.settings.get<unknown>('groupOrder')
      this.groupOrder = Array.isArray(go) ? go.filter((x): x is string => typeof x === 'string') : []
      const cg = await window.api.settings.get<unknown>('collapsedGroups')
      const loadedGroups = Array.isArray(cg) ? cg.filter((x): x is string => typeof x === 'string') : []
      this.collapsedGroups = loadedGroups
      collapseState(this, loadedGroups).saved = loadedGroups
      this.transferRateKbps =
        (await window.api.settings.get<number>('transferRateKbps')) ?? 0
      this.minimizeToTray = (await window.api.settings.get<boolean>('minimizeToTray')) === true
      // 更新自动检查:默认开(仅显式存过 false 才关)。
      this.autoUpdateCheck = (await window.api.settings.get<boolean>('autoUpdateCheck')) !== false
      this.connectionMultiplex = (await window.api.settings.get<boolean>('connectionMultiplex')) === true
      this.tmuxOnConnect = (await window.api.settings.get<boolean>('tmuxOnConnect')) === true
      this.tmuxSessionName = (await window.api.settings.get<string>('tmuxSessionName')) ?? ''
      this.globalShowHide = (await window.api.settings.get<string>('globalShowHideAccel')) ?? ''
    },

    async loadSnippets(): Promise<void> {
      try {
        this.snippets = await window.api.snippets.list()
      } catch {
        // Keep the previous list — blanking would look like "no snippets".
        toast(t('snip.loadFail'), 'error')
      }
    },
    async saveSnippet(snippet: Snippet): Promise<void> {
      // Same rule as saveHost: nothing reactive crosses IPC.
      this.snippets = await window.api.snippets.save(toPlain(snippet))
    },
    async deleteSnippet(id: string): Promise<void> {
      this.snippets = await window.api.snippets.delete(id)
    },
    /** Sends a snippet (+ trailing newline) to the focused terminal. If the
     *  snippet contains `{var}` placeholders, prompts for each before sending. */
    async sendSnippet(snippet: Snippet): Promise<void> {
      const sid = this.activePane?.sshSessionId
      if (!sid) {
        // The palette closes first, so with no live terminal the item used to
        // vanish without a word — it looked like the app ignored the click.
        toast(t('app.needLiveSession'), 'info')
        return
      }
      // Never type into a terminal that isn't on screen.
      this.setPage('terminal')
      if (snippet.confirm) {
        const ok = await confirm(
          t('snip.confirm', { title: snippet.title })
        )
        if (!ok) return
      }
      const text = await useSnippetVars().prompt(snippet)
      if (text == null) return
      // The dialogs above awaited: the session may have dropped, its pane
      // closed, or the user switched away in the meantime. Re-check that the
      // captured id is still the live session of a connected pane before typing
      // into it — otherwise the snippet lands in a dead (or reused) session.
      const live = liveSnippetSessionId(sid, this.paneBySession(sid))
      if (!live) {
        toast(t('app.needLiveSession'), 'info')
        return
      }
      const send = text.endsWith('\n') ? text : text + '\n'
      window.api.ssh.input(live, send)
    },

    async loadKnownHosts(): Promise<void> {
      try {
        this.knownHosts = await window.api.knownHosts.list()
        knownHostsLoadFailed = false
      } catch {
        // Keep the previous list: [] reads as "no trusted keys" in Settings
        // and makes hostKeyKnown() treat every host as new.
        if (!knownHostsLoadFailed) {
          knownHostsLoadFailed = true
          toast(t('set.sec.knownLoadFail'), 'error')
        }
      }
    },
    /** Whether a host:port key has ever been recorded (trusted once). */
    hostKeyKnown(host: string, port: number): boolean {
      // 和 main 的 KnownHosts.key 同一套归一化(trim、小写、去掉 IPv6 方括号):
      // 旧文件里没归一化过的条目也要认得出。
      const want = hostKeyName(host, port)
      return this.knownHosts.some((k) => hostKeyName(k.host, k.port || 22) === want)
    },

    async loadSftpBookmarks(): Promise<void> {
      this.sftpBookmarks = (await window.api.settings.get<string[]>('sftpBookmarks')) ?? []
    },
    async loadSftpRecent(): Promise<void> {
      this.sftpRecent = (await window.api.settings.get<string[]>('sftpRecent')) ?? []
    },
    /** Records a visited remote dir into the MRU list (capped at 10). */
    async addSftpRecent(path: string): Promise<void> {
      const next = [path, ...this.sftpRecent.filter((p) => p !== path)].slice(0, 10)
      if (JSON.stringify(next) === JSON.stringify(this.sftpRecent)) return
      const prev = this.sftpRecent
      this.sftpRecent = next
      try {
        const r = await window.api.settings.set('sftpRecent', next)
        if (r && r.ok === false) this.sftpRecent = prev
      } catch {
        this.sftpRecent = prev
      }
    },
    /** Adds/removes a remote dir from the SFTP bookmarks (capped at 20). */
    async toggleSftpBookmark(path: string): Promise<void> {
      const i = this.sftpBookmarks.indexOf(path)
      let next: string[]
      if (i >= 0) {
        next = this.sftpBookmarks.slice()
        next.splice(i, 1)
      } else {
        next = [...this.sftpBookmarks, path].slice(-20)
      }
      const prev = this.sftpBookmarks
      this.sftpBookmarks = next
      try {
        const r = await window.api.settings.set('sftpBookmarks', next)
        if (r && r.ok === false) {
          this.sftpBookmarks = prev
          toast(t('sfp.bookmarkFail'), 'error')
        }
      } catch {
        // A rejected invoke (IPC gone, window tearing down) must roll back too,
        // or the star flips while nothing was written.
        this.sftpBookmarks = prev
        toast(t('sfp.bookmarkFail'), 'error')
      }
    },

    async saveSetting(key: string, value: unknown): Promise<boolean> {
      // Main refuses keys outside its allowlist. Swallowing that would recreate
      // the "interface said it saved but nothing was written" bug class — toast
      // so the user sees it (a rejected key usually means the allowlist is stale).
      try {
        const r = await window.api.settings.set(key, toPlain(value))
        if (r && r.ok === false) {
          console.error(`settings: not saved — main refused key "${key}": ${r.error ?? ''}`)
          toast(t('set.gen.writeFail'), 'error')
          return false
        }
        return true
      } catch {
        toast(t('set.gen.writeFail'), 'error')
        return false
      }
    },

    /** Registers the global show/hide hotkey ('' = disable). Persists on success. */
    async setGlobalShowHide(accel: string): Promise<{ ok: boolean; error?: string }> {
      const r = await window.api.setGlobalShortcut(accel)
      if (!r.ok) return r
      const prev = this.globalShowHide
      this.globalShowHide = accel.trim()
      const saved = await this.saveSetting('globalShowHideAccel', this.globalShowHide)
      if (!saved) {
        this.globalShowHide = prev
        // Best-effort: put the OS hotkey back so this session matches what will
        // load on the next launch.
        await window.api.setGlobalShortcut(prev)
        return { ok: false, error: t('set.gen.writeFail') }
      }
      return { ok: true }
    },

    /** The OS network went offline: flag it (drives the top-bar warning). */
    handleNetworkOffline(): void {
      if (!this.networkOnline) return
      this.networkOnline = false
      toast(t('app.networkOffline'), 'info')
    },
    /** The OS network came back: drop the offline flag and retry dropped panes.
     *  The per-pane backoff already retries on a session drop, but that loop is
     *  blind to the network coming back while waiting — this gives a pane that
     *  gave up (or is mid-backoff) a fresh retry the moment the link returns. */
    handleNetworkOnline(): void {
      const wasOffline = !this.networkOnline
      this.networkOnline = true
      if (!wasOffline) return
      toast(t('app.networkOnline'), 'success')
      for (const tab of this.tabs) {
        for (const pane of tab.panes) {
          // Only revive genuinely-dropped sessions. A pane whose last attempt
          // returned a code (bad credentials, changed host key, locked app) is
          // skipped — but runConnect clears errorCode as a new attempt starts,
          // so one that has since been retried is eligible again.
          if (
            shouldReviveOnOnline({
              status: pane.status,
              errorCode: pane.errorCode,
              sessionId: pane.sshSessionId,
              autoReconnect: this.autoReconnect
            }) &&
            pane.params &&
            // Already waiting out a backoff (possibly the server's rate-limit
            // penalty). Cancelling it here reset the floor and attempt count,
            // so every unlock re-triggered an early retry and fed the penalty.
            !pane.reconnectTimer
          ) {
            this.cancelReconnect(pane)
            this.scheduleReconnect(pane.id)
          }
        }
      }
    },

    /** Machine woke from sleep / screen unlocked (main powerMonitor). The network
     *  may have dropped while suspended, but the OS usually stays "online", so
     *  handleNetworkOnline's wasOffline-gate would no-op here. Force a fresh
     *  retry of any genuinely-dropped pane; App.vue re-checks connectivity too. */
    handleWake(): void {
      for (const tab of this.tabs) {
        for (const pane of tab.panes) {
          // Same guard as handleNetworkOnline: a pane whose last attempt returned
          // a code (bad credentials, changed host key, locked app) stays skipped —
          // waking the machine changes nothing about those.
          if (
            shouldReviveOnOnline({
              status: pane.status,
              errorCode: pane.errorCode,
              sessionId: pane.sshSessionId,
              autoReconnect: this.autoReconnect
            }) &&
            pane.params &&
            // Already waiting out a backoff (possibly the server's rate-limit
            // penalty). Cancelling it here reset the floor and attempt count,
            // so every unlock re-triggered an early retry and fed the penalty.
            !pane.reconnectTimer
          ) {
            this.cancelReconnect(pane)
            this.scheduleReconnect(pane.id)
          }
        }
      }
    },

    /** Re-reads auto-backup prefs in the main process and restarts its timer. */
    async rescheduleBackup(): Promise<void> {
      await window.api.data.rescheduleBackup()
    },

    // ---- App master-lock ----
    async loadLockStatus(): Promise<void> {
      const s = await window.api.lock.status()
      this.lockEnabled = s.enabled
      this.lockLocked = s.locked
      if (this.lockLocked) this.closedTabs = []
    },
    async setMasterPassphrase(passphrase: string): Promise<{ ok: boolean; error?: string }> {
      const r = await window.api.lock.setPassphrase(passphrase)
      // 失败响应(如 app-locked)不带 enabled/locked:别把状态写成 undefined。
      if (typeof r.enabled === 'boolean') this.lockEnabled = r.enabled
      if (typeof r.locked === 'boolean') this.lockLocked = r.locked
      return { ok: r.ok, error: r.error }
    },
    async unlockApp(passphrase: string): Promise<boolean> {
      const r = await window.api.lock.unlock(passphrase)
      this.lockLocked = r.locked
      return r.ok
    },
    async disableMasterLock(passphrase: string): Promise<boolean> {
      const r = await window.api.lock.disable(passphrase)
      this.lockEnabled = r.enabled
      this.lockLocked = r.locked
      return r.ok
    },
    async lockNow(): Promise<void> {
      const r = await window.api.lock.lockNow()
      this.lockLocked = r.locked
      // Closed-tab snapshots may hold quick-connect secrets; drop them on lock.
      if (this.lockLocked) this.closedTabs = []
      // Hide the hasSavedPassword flags in the in-memory host list while locked.
      if (this.lockLocked) await this.loadHosts()
    },
    async resetMasterLock(passphrase: string): Promise<boolean> {
      const r = await window.api.lock.reset(passphrase)
      this.lockEnabled = r.enabled
      this.lockLocked = r.locked
      return r.ok
    },

    /** Persists every tab (layout + panes, minus secrets) so it can be restored. */
    persistTabs(): void {
      if (!this.restoreTabs) return
      void (async () => {
        const idx = this.tabs.findIndex((t) => t.id === this.activeId)
        try {
          // Both keys have to land: restoreSavedTabs reads the active index to
          // put the user back on the tab they were on, so writing only the list
          // silently resets the selection on every launch.
          const r1 = await window.api.settings.set('openTabs', serializeTabs(this.tabs))
          const r2 = await window.api.settings.set('openTabsActiveIndex', idx >= 0 ? idx : 0)
          if ((r1 && r1.ok === false) || (r2 && r2.ok === false)) throw new Error('refused')
          tabsPersistFailToasted = false
        } catch {
          // A refused write leaves disk with the old layout while memory has the
          // new one — the next launch silently loses splits/order. Toast once per
          // streak so a burst of tab mutations doesn't spam.
          if (!tabsPersistFailToasted) {
            tabsPersistFailToasted = true
            toast(t('app.tabsPersistFail'), 'error')
          }
        }
      })()
    },

    /** Recreates last session's tabs (layout + splits). If `restoreConnect` is
     *  on, reconnects every restored pane in the background so the previous
     *  sessions come back to life on launch. */
    async restoreSavedTabs(): Promise<void> {
      if (!this.restoreTabs) return
      const list = await window.api.settings.get<PersistedTab[]>('openTabs')
      if (!list?.length) return
      this.restoreTabsFrom(list)
      const activeIdx = await window.api.settings.get<number>('openTabsActiveIndex')
      if (
        typeof activeIdx === 'number' &&
        activeIdx >= 0 &&
        activeIdx < this.tabs.length
      ) {
        this.activeId = this.tabs[activeIdx].id
      }
      if (this.restoreConnect) {
        // While the app is locked, don't reconnect (saved secrets are gated and
        // every attempt fails with code 'locked'). Defer to after unlock.
        if (this.lockLocked) {
          this.restorePendingUnlock = true
          return
        }
        for (const tab of this.tabs) {
          for (const pane of tab.panes) {
            // Background (non-user-initiated) attempt: no toast on launch, but
            // a transient failure still enters the retry loop. Pre-setting
            // reconnectAttempt used to suppress both, leaving the pane stuck on
            // "reconnecting" with a permanently disabled button.
            void this.runConnect(pane.id, { quiet: true })
          }
        }
      }
    },

    /** After unlocking, reconnect any tabs that were deferred while locked. */
    connectPendingAfterUnlock(): void {
      if (!this.restorePendingUnlock) return
      this.restorePendingUnlock = false
      if (!this.restoreConnect) return
      for (const tab of this.tabs) {
        for (const pane of tab.panes) {
          void this.runConnect(pane.id, { quiet: true })
        }
      }
    },

    /** Builds tabs from a persisted layout (used by restore & openSnapshot). */
    restoreTabsFrom(list: PersistedTab[]): void {
      for (const item of list) {
        // Back-compat: older builds persisted a single `{ title, params }`
        // shape; treat it as a one-pane tab whose main pane is that params.
        const panesList: { params: ConnectParams; cwd?: string }[] = item.panes?.length
          ? item.panes
          : item.params
            ? [{ params: item.params }]
            : []
        if (!panesList.length) continue
        const tabId = uid('tab')
        // Fresh ids for every pane. A nested tree's leaves (in DFS order) map to
        // the persisted panes column one-for-one; a legacy flat layout lays all
        // panes in one direction.
        const paneIds = panesList.map(() => uid('pane'))
        let layout: LayoutNode
        if (item.tree && collectPaneIds(item.tree).length === paneIds.length) {
          let i = 0
          const reassign = (n: LayoutNode): LayoutNode =>
            n.kind === 'leaf'
              ? { kind: 'leaf', paneId: paneIds[i++] }
              : { ...n, children: n.children.map(reassign) }
          layout = reassign(item.tree)
        } else {
          const dir: SplitDir = item.layout === 'col' ? 'col' : 'row'
          layout = buildFlatTree(paneIds, dir)
        }
        const panes = panesList.map((p, i) => ({
          id: paneIds[i],
          status: 'closed' as const,
          // 克隆一份:直接引用快照里的 params 时,之后对窗格的修改会改到内存里的快照本身。
          params: toPlain(p.params),
          lastSftpPath: p.cwd
        }))
        this.tabs.push({
          id: tabId,
          title: item.title,
          hostId: item.panes?.[0]?.params.hostId ?? panes[0].params.hostId,
          layout,
          panes,
          activePaneId: paneIds[item.activeIndex ?? 0] ?? paneIds[0]
        })
      }
      this.activeId = this.tabs[0]?.id ?? null
    },

    async loadSnapshots(): Promise<void> {
      this.snapshots = (await window.api.settings.get<Snapshot[]>('snapshots')) ?? []
    },
    /** Reloads the persisted transfer history (after a full import). */
    loadTransferHistory(): Promise<void> {
      return window.api.settings.get<TransferHistoryItem[]>('sftpTransferHistory').then((h) => {
        this.transferHistory = h ?? []
      })
    },
    /** Records an interrupted upload so it can be resumed after a reconnect. */
    async queueUpload(
      remoteDir: string,
      localPaths: string[],
      hostId?: string,
      sessionId?: string,
      hostKey?: string
    ): Promise<void> {
      if (!localPaths.length) return
      const prev = this.transferQueue
      this.transferQueue = [
        { id: uid('xfer'), remoteDir, localPaths, at: Date.now(), hostId, hostKey, sessionId },
        ...this.transferQueue
      ].slice(0, 20)
      try {
        const r = await window.api.settings.set('transferQueue', toPlain(this.transferQueue))
        if (r && r.ok === false) this.transferQueue = prev
      } catch {
        this.transferQueue = prev
      }
    },
    async clearTransferQueue(): Promise<void> {
      const prev = this.transferQueue
      this.transferQueue = []
      try {
        const r = await window.api.settings.set('transferQueue', toPlain(this.transferQueue))
        if (r && r.ok === false) {
          this.transferQueue = prev
          toast(t('sfp.persistFail'), 'error')
        }
      } catch {
        this.transferQueue = prev
        toast(t('sfp.persistFail'), 'error')
      }
    },
    /** Rewrites the upload queue minus the ops a resume consumed; failed ops
     *  stay so a later resume can retry (same policy as setDownloadQueue). */
    async setTransferQueue(ops: TransferOp[]): Promise<void> {
      const prev = this.transferQueue
      this.transferQueue = ops.slice(0, 20)
      try {
        const r = await window.api.settings.set('transferQueue', toPlain(this.transferQueue))
        if (r && r.ok === false) {
          this.transferQueue = prev
          toast(t('sfp.persistFail'), 'error')
        }
      } catch {
        this.transferQueue = prev
        toast(t('sfp.persistFail'), 'error')
      }
    },
    /** Records an interrupted download so it can be resumed into its local dir. */
    async queueDownload(
      sessionId: string,
      items: DownloadItem[],
      localDir: string,
      hostId?: string,
      hostKey?: string
    ): Promise<void> {
      if (!items.length || !localDir) return
      const prev = this.downloadQueue
      this.downloadQueue = [
        { id: uid('xfer'), sessionId, hostId, hostKey, items, localDir, at: Date.now() },
        ...this.downloadQueue
      ].slice(0, 20)
      try {
        const r = await window.api.settings.set('downloadQueue', toPlain(this.downloadQueue))
        if (r && r.ok === false) this.downloadQueue = prev
      } catch {
        this.downloadQueue = prev
      }
    },
    /** Rewrites the queue minus the ops a resume consumed; failed / unmapped
     *  ops stay so a later resume (after the host reconnects) can take them. */
    async setDownloadQueue(ops: DownloadQueueOp[]): Promise<void> {
      const prev = this.downloadQueue
      this.downloadQueue = ops.slice(0, 20)
      try {
        const r = await window.api.settings.set('downloadQueue', toPlain(this.downloadQueue))
        if (r && r.ok === false) this.downloadQueue = prev
      } catch {
        this.downloadQueue = prev
      }
    },
    async clearDownloadQueue(): Promise<void> {
      const prev = this.downloadQueue
      this.downloadQueue = []
      try {
        const r = await window.api.settings.set('downloadQueue', toPlain(this.downloadQueue))
        if (r && r.ok === false) {
          this.downloadQueue = prev
          toast(t('sfp.persistFail'), 'error')
        }
      } catch {
        this.downloadQueue = prev
        toast(t('sfp.persistFail'), 'error')
      }
    },
    /** Records a finished transfer into the persisted history (newest first). */
    async pushTransferHistory(item: TransferHistoryItem): Promise<void> {
      const prev = this.transferHistory
      this.transferHistory = [item, ...this.transferHistory].slice(0, 100)
      try {
        const r = await window.api.settings.set('sftpTransferHistory', toPlain(this.transferHistory))
        if (r && r.ok === false) this.transferHistory = prev
      } catch {
        this.transferHistory = prev
      }
    },
    async clearTransferHistory(): Promise<void> {
      const prev = this.transferHistory
      this.transferHistory = []
      try {
        const r = await window.api.settings.set('sftpTransferHistory', toPlain(this.transferHistory))
        if (r && r.ok === false) {
          this.transferHistory = prev
          toast(t('sfp.persistFail'), 'error')
        }
      } catch {
        this.transferHistory = prev
        toast(t('sfp.persistFail'), 'error')
      }
    },
    /** Removes a single transfer entry from the persisted history. */
    async removeTransferHistory(id: string): Promise<void> {
      const prev = this.transferHistory
      this.transferHistory = this.transferHistory.filter((h) => h.id !== id)
      try {
        const r = await window.api.settings.set('sftpTransferHistory', toPlain(this.transferHistory))
        if (r && r.ok === false) {
          this.transferHistory = prev
          toast(t('sfp.persistFail'), 'error')
        }
      } catch {
        this.transferHistory = prev
        toast(t('sfp.persistFail'), 'error')
      }
    },

    /** Registers the single global sftp:progress listener. Transfers keep
     *  running in the main process regardless of the UI, so this tracks every
     *  job, notifies on completion, and records history even when the drawer is
     *  closed or the window is minimized. Idempotent. */
    initSftpProgress(): void {
      if (sftpProgressInit) return
      sftpProgressInit = true
      window.api.sftp.onProgress((p) => {
        const i = this.transfers.findIndex((t) => t.id === p.id)
        if (i >= 0) this.transfers[i] = { ...this.transfers[i], ...p }
        else this.transfers.push({ ...p })
        // Live speed: exponential moving average of the instantaneous rate.
        if (!p.done && !p.error) {
          const now = Date.now()
          const prev = sftpSpeedMeta.get(p.id)
          if (prev && now > prev.time) {
            const inst = ((p.transferred - prev.bytes) / (now - prev.time)) * 1000
            this.transferSpeeds[p.id] = this.transferSpeeds[p.id]
              ? this.transferSpeeds[p.id] * 0.6 + inst * 0.4
              : Math.max(0, inst)
          }
          sftpSpeedMeta.set(p.id, { bytes: p.transferred, time: now })
        } else {
          delete this.transferSpeeds[p.id]
          sftpSpeedMeta.delete(p.id)
        }
        const cancelled = isCancelled(p)
        const transferOwner = p.sessionId ? this.sessionOwner(p.sessionId) : undefined
        // An upload that errored (usually a dropped session) is queued for
        // resume once the link returns.
        if (p.error && !cancelled && p.direction === 'up' && p.localPaths?.length) {
          void this.queueUpload(
            p.remoteDir ?? '',
            p.localPaths,
            transferOwner?.hostId,
            p.sessionId,
            transferOwner?.key
          )
        }
        // A failed download is queued so it can be batch-resumed into the same
        // local destination once the link returns.
        if (p.error && !cancelled && p.direction === 'down' && p.items?.length) {
          void this.queueDownload(
            p.sessionId ?? '',
            p.items,
            p.localDir ?? '',
            transferOwner?.hostId,
            transferOwner?.key
          )
        }
        if (p.done || p.error) {
          if (!cancelled) {
            const displayName = formatTransferName(p.name, t)
            window.api.notify(
              p.error ? t('sfp.notifyError') : t('sfp.notifyDone'),
              `${displayName}\n${p.direction === 'up' ? t('sfp.up') : t('sfp.down')}${p.error ? ` · ${formatTransferError(p.error, t)}` : ''}`
            )
            toast(
              p.error ? `${displayName} · ${t('sfp.failed')}` : `${displayName} · ${t('sfp.done')}`,
              p.error ? 'error' : 'success'
            )
          }
          // Record into the persisted history (newest first, capped in store).
          void this.pushTransferHistory({
            id: p.id,
            sessionId: p.sessionId,
            hostId: transferOwner?.hostId,
            hostKey: transferOwner?.key,
            name: p.name,
            direction: p.direction,
            bytes: p.transferred,
            count: p.count,
            status: cancelled ? 'cancelled' : p.error ? 'error' : 'done',
            error: p.error && !cancelled ? p.error : undefined,
            remoteDir: p.remoteDir,
            localDir: p.localDir,
            isDir: p.isDir,
            remotePath: p.remotePath,
            items: p.items,
            localPaths: p.localPaths,
            at: Date.now()
          })
          const id = p.id
          const tid = window.setTimeout(() => {
            sftpCleanupTimers.delete(tid)
            this.transfers = this.transfers.filter((t) => t.id !== id)
          }, p.error ? 4000 : 1200)
          sftpCleanupTimers.add(tid)
        }
      })
    },

    /** Cancels a running transfer by job id (from a panel row `x` button). */
    cancelTransfer(id: string): void {
      window.api.sftp.cancel(id)
    },
    toggleTransferPanel(open?: boolean): void {
      this.transferPanelOpen = open ?? !this.transferPanelOpen
    },    /** Captures the current tab layout (minus secrets) as a named snapshot. */
    async saveSnapshot(name: string): Promise<void> {
      // An empty layout is not worth storing: restoring it would wipe the workspace.
      if (!this.tabs.length) return
      const snap: Snapshot = {
        id: uid('snap'),
        name,
        savedAt: Date.now(),
        tabs: serializeTabs(this.tabs)
      }
      // Optimistic update, but main can refuse the key or fail the disk write —
      // then the snapshot would show up here and be gone on the next launch.
      const prev = this.snapshots
      this.snapshots = [snap, ...this.snapshots].slice(0, 30)
      try {
        const r = await window.api.settings.set('snapshots', toPlain(this.snapshots))
        if (r && r.ok === false) throw new Error(r.error ?? 'refused')
      } catch {
        // A refused write would leave the new snapshot in memory only — it
        // vanishes on the next launch. Roll back and say so.
        this.snapshots = prev
        toast(t('app.snapPersistFail'), 'error')
      }
    },
    async deleteSnapshot(id: string): Promise<void> {
      const prev = this.snapshots
      this.snapshots = this.snapshots.filter((s) => s.id !== id)
      try {
        const r = await window.api.settings.set('snapshots', toPlain(this.snapshots))
        if (r && r.ok === false) throw new Error(r.error ?? 'refused')
      } catch {
        // Same rollback as save: a refused delete leaves the entry on disk, so
        // keeping it on screen is the honest state.
        this.snapshots = prev
        toast(t('pal.snapDeleteFail'), 'error')
      }
    },
    /** Replaces the current tabs with a saved snapshot (disconnected). */
    async openSnapshot(id: string): Promise<void> {
      const s = this.snapshots.find((x) => x.id === id)
      if (!s) return
      if (hasLiveConnectedPane(this.tabs)) {
        const ok = await confirm(t('pal.snapRestoreConfirm'), {
          danger: true,
          title: t('pal.snapRestoreTitle'),
          confirmText: t('pal.snapRestoreOk'),
          cancelText: t('confirm.cancel')
        })
        if (!ok) return
        // Restoring a snapshot replaces the whole workspace, so wind the live
        // shells down first — otherwise they linger with no tab pointing at them.
        for (const tab of this.tabs) {
          for (const p of tab.panes) {
            if (p.status === 'connected' && p.sshSessionId) {
              void window.api.ssh.input(p.sshSessionId, 'exit\n')
            }
          }
        }
      }
      const ids = this.tabs.map((t) => t.id)
      ids.forEach((tid) => this.closeTab(tid))
      this.restoreTabsFrom(s.tabs)
      // closeTab persisted the emptied list along the way; without this the
      // snapshot workspace lives in memory only and the next start comes back
      // to zero tabs.
      this.persistTabs()
    },

    /** Records the SFTP drawer's current dir so a reconnect can reopen there.
     *  Kept in-memory only (and captured by persistTabs on tab mutations) so
     *  browsing directories doesn't spam the settings file. */
    setSftpPath(sessionId: string, path: string): void {
      const pane = this.paneBySession(sessionId)
      if (pane) pane.lastSftpPath = path
    },

    setActive(id: string): void {
      if (this.activeId === id) return
      this.activeId = id
      // Another tab: its terminal, not the expanded file view of the last one.
      this.sftpFull = false
      this.persistTabs()
    },
    setActivePane(tabId: string, paneId: string): void {
      const tab = this.tabs.find((t) => t.id === tabId)
      if (!tab || !tab.panes.some((p) => p.id === paneId)) return
      if (tab.activePaneId === paneId) return
      tab.activePaneId = paneId
      this.persistTabs()
    },

    togglePalette(open?: boolean): void {
      this.paletteOpen = open ?? !this.paletteOpen
      // A new-tab request nobody consumed dies with the palette, never with the next open.
      if (!this.paletteOpen) this.paletteNewTab = false
    },
    /** "+" / new-tab shortcut: the palette, where picking a host always opens a new tab. */
    openNewTabPalette(): void {
      // Already open (the shortcut pressed over a Ctrl+K palette): the palette's open watch does
      // not run again, so the flag would sit there and turn the NEXT Ctrl+K into new-tab mode.
      if (this.paletteOpen) return
      this.paletteNewTab = true
      this.togglePalette(true)
    },
    /** A saved host needs its password typed: the palette opens right on it,
     *  instead of empty (where the host had to be found again). */
    askPasswordFor(host: Host): void {
      this.palettePasswordFor = host.id
      this.togglePalette(true)
    },
    toggleSftp(open?: boolean): void {
      this.sftpOpen = open ?? !this.sftpOpen
      if (!this.sftpOpen) this.sftpFull = false
    },
    setSftpFull(v: boolean): void {
      this.sftpFull = v
      if (v) this.sftpOpen = true
    },
    /** A connect-failure card asked the user to fix this saved host; App.vue
     *  opens the editor for it (see lib/connectActions.ts). */
    requestHostEditor(id: string): void {
      this.hostEditorIntent = id
    },
    clearHostEditorIntent(): void {
      this.hostEditorIntent = null
    },
    /** Settings is a side sheet over the shell; toggling it off just closes it. */
    toggleSettings(open?: boolean, tab?: SettingsTab): void {
      if (tab) this.settingsTab = tab
      const want = open ?? this.sheet !== 'settings'
      this.openSheet(want ? 'settings' : null)
    },
    /** One side sheet at a time. */
    openSheet(sheet: Sheet): void {
      this.sheet = sheet
      this.settingsOpen = sheet === 'settings'
      if (sheet) this.paletteOpen = false
    },
    /** Kept for the places that still ask for a "page": there is only the shell, so
     *  this closes any sheet, and the pages that became views open as such. */
    setPage(page: AppPage): void {
      // Not the palette: a password prompt the caller just opened is the palette.
      if (page === 'settings' || page === 'forwards') {
        this.openSheet(page)
        return
      }
      this.openSheet(null)
      if (page === 'sftp' && this.activePane?.status === 'connected') this.setSftpFull(true)
    },
    setSidebarCollapsed(v: boolean): void {
      const prev = this.sidebarCollapsed
      this.sidebarCollapsed = v
      void window.api.settings.set('sidebarCollapsed', v).then((r) => {
        if (r && r.ok === false) {
          this.sidebarCollapsed = prev
          toast(t('set.gen.writeFail'), 'error')
        }
      }).catch(() => {
        this.sidebarCollapsed = prev
        toast(t('set.gen.writeFail'), 'error')
      })
    },
    /** Live while dragging (`persist` false), saved on release. */
    setSidebarWidth(w: number, persist = true): void {
      this.sidebarWidth = clampSidebarWidth(w)
      if (!persist) return
      const next = this.sidebarWidth
      if (next === savedSidebarWidth) return
      // Keep settings.set('sidebarWidth' on one line for settingsKeys allowlist scan.
      void window.api.settings.set('sidebarWidth', next).then((r) => {
        if (r && r.ok === false) this.sidebarWidth = savedSidebarWidth
        else savedSidebarWidth = next
      }).catch(() => {
        this.sidebarWidth = savedSidebarWidth
      })
    },
    /** 设置 → 常规 → 重置边栏: default width, expanded, out of 专注模式. */
    resetSidebar(): void {
      this.setSidebarWidth(SIDEBAR_DEFAULT_W)
      this.setSidebarCollapsed(false)
      this.setTermSidebarHidden(false)
    },
    setTermSidebarHidden(v: boolean): void {
      const prev = this.termSidebarHidden
      this.termSidebarHidden = v
      void window.api.settings.set('termSidebarHidden', v).then((r) => {
        if (r && r.ok === false) {
          this.termSidebarHidden = prev
          toast(t('set.gen.writeFail'), 'error')
        }
      }).catch(() => {
        this.termSidebarHidden = prev
        toast(t('set.gen.writeFail'), 'error')
      })
    },
    setSortLocked(v: boolean): void {
      const prev = this.sortLocked
      this.sortLocked = v
      void window.api.settings.set('sortLocked', v).then((r) => {
        if (r && r.ok === false) {
          this.sortLocked = prev
          toast(t('set.gen.writeFail'), 'error')
        }
      }).catch(() => {
        this.sortLocked = prev
        toast(t('set.gen.writeFail'), 'error')
      })
    },
    /** Folds/unfolds a host-rail group heading; persisted so it survives restarts. */
    setGroupCollapsed(name: string, collapsed: boolean): void {
      const prev = this.collapsedGroups
      if (prev.includes(name) === collapsed) return
      const st = collapseState(this, prev)
      const next = collapsed ? [...prev, name] : prev.filter((x) => x !== name)
      this.collapsedGroups = next
      const rev = ++st.rev
      st.chain = st.chain.then(async () => {
        try {
          const r = await window.api.settings.set('collapsedGroups', next)
          if (r && r.ok === false) throw new Error('refused')
          st.saved = next
        } catch {
          if (rev === st.rev) {
            this.collapsedGroups = st.saved
            toast(t('set.gen.writeFail'), 'error')
          }
        }
      })
    },
    setHostsSort(v: HostsSort): void {
      const prev = this.hostsSort
      // Coming to 自定义 means "I am going to arrange": the handles are there from the start.
      if (v === 'custom' && prev !== 'custom' && this.sortLocked) this.setSortLocked(false)
      this.hostsSort = v
      void window.api.settings.set('hostsSort', v).then((r) => {
        if (r && r.ok === false) {
          this.hostsSort = prev
          toast(t('set.gen.writeFail'), 'error')
        }
      }).catch(() => {
        this.hostsSort = prev
        toast(t('set.gen.writeFail'), 'error')
      })
    },
    setAutoGroup(v: boolean): void {
      const prev = this.autoGroup
      this.autoGroup = v
      void window.api.settings.set('autoGroup', v).then((r) => {
        if (r && r.ok === false) {
          this.autoGroup = prev
          toast(t('set.gen.writeFail'), 'error')
        }
      }).catch(() => {
        this.autoGroup = prev
        toast(t('set.gen.writeFail'), 'error')
      })
    },
    /** The groups as the rail shows them (names, members, sort). */
    railGroups(): ReturnType<typeof buildGroups> {
      return buildGroups(this.hosts, {
        sort: this.hostsSort,
        autoOn: this.autoGroup,
        groupOrder: this.groupOrder,
        ungroupedLabel: t('app.ungrouped')
      })
    },
    /** Group / order changes for several hosts in one write. */
    async patchHosts(patches: HostPatch[]): Promise<boolean> {
      if (!patches.length) return true
      try {
        this.hosts = await window.api.hosts.patch(patches)
        return true
      } catch {
        toast(t('rail.moveFail'), 'error')
        return false
      }
    },
    /** Puts hosts in a group (or in none: '') as the user's own decision. */
    async moveHostsToGroup(ids: string[], group: string): Promise<boolean> {
      return this.patchHosts(ids.map((id) => ({ id, group, groupLocked: true })))
    },
    /** Drag and drop: put `ids` into `group` ('' = none) before `beforeId` (null = at the end),
     *  and make the result the hand-made order. */
    async dropHosts(ids: string[], group: string, beforeId: string | null): Promise<boolean> {
      const target = this.railGroups().find((g) => (g.name === t('app.ungrouped') ? '' : g.name).toLowerCase() === group.toLowerCase())
      const current = (target?.hosts ?? []).map((h) => h.id)
      // "Before one of the hosts being moved" means before the next one that stays.
      let before = beforeId
      while (before && ids.includes(before)) {
        const i: number = current.indexOf(before)
        before = i >= 0 ? (current[i + 1] ?? null) : null
      }
      const ordered = insertBefore(current, ids, before)
      const ok = await this.patchHosts(patchesForOrder(ordered, group, ids))
      // A dropped order only means something under the sort that reads it.
      if (ok && this.hostsSort !== 'custom') this.setHostsSort('custom')
      return ok
    },
    /** Drag a group heading before another (null = last); only the hand-made order reads this. */
    reorderGroup(name: string, beforeName: string | null): void {
      const shown = this.railGroups().map((g) => g.name).filter((n) => n !== t('app.ungrouped'))
      const prev = this.groupOrder
      this.groupOrder = reorderGroupNames(shown, name, beforeName)
      void window.api.settings.set('groupOrder', [...this.groupOrder]).then((r) => {
        if (r && r.ok === false) {
          this.groupOrder = prev
          toast(t('set.gen.writeFail'), 'error')
        }
      }).catch(() => {
        this.groupOrder = prev
        toast(t('set.gen.writeFail'), 'error')
      })
      if (this.hostsSort !== 'custom') this.setHostsSort('custom')
    },
    /** Drop cached probe results so the UI shows unknown until a fresh probe lands. */
    clearReach(ids: string[]): void {
      if (!ids.length) return
      const next = { ...this.reach }
      let changed = false
      for (const id of ids) {
        if (id in next) {
          delete next[id]
          changed = true
        }
      }
      if (changed) this.reach = next
    },
    /** Probes the given saved hosts (all when omitted) and merges the results. */
    async probeReach(ids?: string[], opts: { maxAge?: number } = {}): Promise<void> {
      const full = !ids
      if (full) {
        // Coming back to 连接 shouldn't knock on every server again.
        if (probeRoundBusy || Date.now() - lastFullProbe < (opts.maxAge ?? 0)) return
        probeRoundBusy = true
        lastFullProbe = Date.now()
      }
      const seq = ++probeSeq
      for (const id of ids ?? this.hosts.map((h) => h.id)) probeSeqOf.set(id, seq)
      try {
        const r = await window.api.hosts.probe(ids)
        const fresh: Record<string, Reachability> = {}
        for (const [id, v] of Object.entries(r)) if ((probeSeqOf.get(id) ?? 0) <= seq) fresh[id] = v
        this.reach = { ...this.reach, ...fresh }
      } catch {
        /* keep what we had */
      } finally {
        if (full) probeRoundBusy = false
      }
    },
    /** 打开 SFTP for a saved host: its live session if there is one, else
     *  connect in the background and open the page only once it's up — a
     *  failed connect stays put (its error is already toasted) instead of
     *  showing some other host's files. */
    async openSftpFor(host: Host): Promise<void> {
      const live = this.tabs
        .flatMap((tab) => tab.panes.map((pane) => ({ tab, pane })))
        .find((x) => x.pane.status === 'connected' && x.pane.params.hostId === host.id)
      if (live) {
        this.setActive(live.tab.id)
        this.setActivePane(live.tab.id, live.pane.id)
        this.setPage('sftp')
        return
      }
      if (this.sftpConnecting) return
      this.sftpConnecting = host.id
      try {
        if ((await this.quickConnect(host, { stay: true })) === 'needs-password') {
          this.askPasswordFor(host)
          return
        }
      } finally {
        this.sftpConnecting = ''
      }
      const tab = [...this.tabs].reverse().find((x) => x.hostId === host.id)
      const pane = tab?.panes[0]
      if (tab && pane?.status === 'connected') {
        this.setActive(tab.id)
        this.setActivePane(tab.id, pane.id)
        this.setPage('sftp')
        return
      }
      // Connect failed (or tab vanished): surface it — stay:true kept us off the
      // terminal page, so the error card would otherwise be invisible.
      if (tab && pane) {
        this.setActive(tab.id)
        this.setActivePane(tab.id, pane.id)
        this.setPage('terminal')
      }
      toast(pane?.message ?? t('app.connectFail'), 'error')
    },
    /** Saves a host's profile fields (tags, forward rules…) without touching its secrets. */
    async saveHost(host: Host): Promise<void> {
      try {
        this.hosts = await window.api.hosts.save(toPlain(host) as Host)
      } catch {
        toast(t('hosts.saveFail'), 'error')
        throw new Error('hosts-save-failed')
      }
    },
    async removeHost(id: string): Promise<void> {
      try {
        this.hosts = await window.api.hosts.delete(id)
      } catch {
        // Main rejects when the hosts file cannot be written (disk full,
        // unreadable file). HostsPage and any other caller must not look like
        // the delete succeeded.
        toast(t('hosts.deleteFail'), 'error')
        return
      }
      // Drop the deleted host's probe result too — nothing else ever removes an
      // id from `reach`, so it would sit there for the life of the process and
      // the online/offline counts would keep including it.
      this.clearReach([id])
    },
    /** A copy under a fresh id. Saved passwords stay with the original (they're
     *  keyed by id); the copy asks on first connect. */
    async duplicateHost(host: Host): Promise<void> {
      const { hasSavedPassword: _p, hasSavedPassphrase: _pp, lastUsedAt: _u, ...rest } = toPlain(host) as Host
      await this.saveHost({ ...rest, id: uid('host'), label: t('hosts.copyOf', { name: host.label }) })
    },
    toggleHistory(open?: boolean): void {
      this.historyOpen = open ?? !this.historyOpen
      this.paletteOpen = false
    },
    toggleTmux(open?: boolean): void {
      this.tmuxOpen = open ?? !this.tmuxOpen
      this.paletteOpen = false
    },
    toggleForwards(open?: boolean): void {
      this.forwardOpen = open ?? !this.forwardOpen
      this.paletteOpen = false
    },
    togglePublish(open?: boolean): void {
      this.publishOpen = open ?? !this.publishOpen
    },

    toggleReplay(open?: boolean): void {
      this.replayOpen = open ?? !this.replayOpen
    },
    /** Opens a port forward on the active session now, and records it on its
     *  pane so the status bar reflects it for the life of the session. */
    async addForward(rule: HostForward): Promise<{ ok: boolean; error?: string }> {
      return this.addForwardTo(this.activePane, rule)
    },
    /** Same, on a given pane's session (the 端口转发 page works on any session). */
    async addForwardTo(pane: Pane | undefined, rule: HostForward): Promise<{ ok: boolean; error?: string }> {
      const sid = pane?.sshSessionId
      if (!pane || !sid) return { ok: false, error: t('app.needLiveSession') }
      const r = await window.api.ssh.forwardAdd(sid, rule)
      if (!r.ok) return { ok: false, error: forwardError(r) }
      pane.params.portForwards = [...(pane.params.portForwards ?? []), rule]
      const key = forwardKey(rule)
      pane.openedForwards = [...new Set([...(pane.openedForwards ?? []), key])]
      return { ok: true }
    },
    /** Stops a port forward on the active session and drops it from its pane. */
    async removeForward(mode: ForwardMode | undefined, localPort: number): Promise<{ ok: boolean; error?: string }> {
      return this.removeForwardFrom(this.activePane, mode, localPort)
    },
    async removeForwardFrom(
      pane: Pane | undefined,
      mode: ForwardMode | undefined,
      localPort: number
    ): Promise<{ ok: boolean; error?: string }> {
      const sid = pane?.sshSessionId
      if (!pane || !sid) return { ok: false, error: t('app.needLiveSession') }
      const r = await window.api.ssh.forwardRemove(sid, { mode: mode ?? 'local', localPort })
      if (!r.ok) return { ok: false, error: forwardError(r) }
      const mm = mode ?? 'local'
      if (pane.params.portForwards) {
        pane.params.portForwards = pane.params.portForwards.filter(
          (f) => !((f.mode ?? 'local') === mm && f.localPort === localPort)
        )
      }
      const key = `${mm}:${localPort}`
      if (pane.openedForwards?.includes(key)) {
        pane.openedForwards = pane.openedForwards.filter((k) => k !== key)
      }
      return { ok: true }
    },
    /** Focuses the tab/pane owning a live session id (history-result jump).
     *  Returns false when the session is already closed (nothing to jump to). */
    focusSession(sessionId: string): boolean {
      for (const tab of this.tabs) {
        const p = tab.panes.find((x) => x.sshSessionId === sessionId)
        if (p) {
          const changed = this.activeId !== tab.id || tab.activePaneId !== p.id
          this.activeId = tab.id
          tab.activePaneId = p.id
          this.setPage('terminal')
          if (changed) this.persistTabs()
          return true
        }
      }
      return false
    },

    /** Opens a tab (single pane) and connects it. Returns the new tab id.
     *  Switches to the 终端 page unless `stay` (e.g. connecting from the SFTP page). */
    async openConnection(params: ConnectParams, title: string, opts: { stay?: boolean } = {}): Promise<string> {
      if (!opts.stay) {
        this.setPage('terminal')
        // Opening a host means "show me its terminal", not its files.
        this.sftpFull = false
      }
      const paneId = uid('pane')
      const tab: Tab = {
        id: uid('tab'),
        title,
        hostId: params.hostId,
        layout: buildFlatTree([paneId], 'row'),
        panes: [{ id: paneId, status: 'connecting', params }],
        activePaneId: paneId
      }
      this.tabs.push(tab)
      this.activeId = tab.id
      this.persistTabs()
      await this.runConnect(paneId)
      if (params.hostId) void this.loadHosts()
      return tab.id
    },

    /** Sets the split ratio between two adjacent panes while dragging a divider. */
    resizePane(tabId: string, path: number[], i: number, ratio: number): void {
      const tab = this.tabs.find((t) => t.id === tabId)
      if (!tab) return
      tab.layout = setPaneRatio(tab.layout, path, i, ratio)
    },

    /** Splits the active tab's focused pane, opening a new pane to the same
     *  target beside it. Splitting a pane repeatedly yields a 2×2 grid. */
    async splitPane(tabId: string, dir: SplitDir): Promise<void> {
      const tab = this.tabs.find((t) => t.id === tabId)
      if (!tab || tab.panes.length >= 8) return
      const src = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
      if (!src) return
      const paneId = uid('pane')
      tab.layout = splitLeaf(tab.layout, src.id, dir, paneId)
      tab.panes.push({ id: paneId, status: 'connecting', params: { ...toRaw(src.params) } })
      // Keep focus (and SFTP/editor binding) on the source pane while the new
      // one connects; hand focus over only once it's live.
      await this.runConnect(paneId)
      const t = this.tabs.find((x) => x.id === tabId)
      const p = t?.panes.find((x) => x.id === paneId)
      if (t && p?.status === 'connected') t.activePaneId = paneId
      // Same as applyLayoutPreset: without this, restoreTabs comes back to a
      // single pane after a split-only session.
      this.persistTabs()
    },

    /** The focused terminal takes the keyboard: opening a host from the rail leaves
     *  DOM focus on the rail's button, and typing would go nowhere. */
    focusTerminal(): void {
      this.termFocusTick++
    },

    /** Puts another saved host beside the focused pane of a tab: the side-by-side
     *  view for comparing two machines. The new pane connects with that host's
     *  own settings (jump host, key, saved password) exactly like opening it from
     *  the library. A password host with no saved password cannot be asked for
     *  inside a split, so it answers 'needs-password' and the caller says so.
     *  The new pane takes the keyboard at once (a host-key card or a slow connect
     *  must not leave typing going to the old pane); if the connect fails, focus
     *  goes back and the pane shows its own error card ('failed'). */
    async splitWithHost(tabId: string, host: Host, dir: SplitDir = 'row'): Promise<'connected' | 'failed' | 'needs-password' | 'unavailable'> {
      const tab = this.tabs.find((t) => t.id === tabId)
      if (!tab || tab.panes.length >= 8) return 'unavailable'
      if (host.auth === 'password' && !host.hasSavedPassword) return 'needs-password'
      const src = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
      if (!src) return 'unavailable'
      const paneId = uid('pane')
      tab.layout = splitLeaf(tab.layout, src.id, dir, paneId)
      tab.panes.push({
        id: paneId,
        status: 'connecting',
        params: {
          host: host.host,
          port: host.port,
          username: host.username,
          auth: host.auth,
          keyPath: host.keyPath,
          hostId: host.id,
          agentForward: host.agentForward,
          x11Forward: host.x11Forward,
          onConnect: host.onConnect,
          onConnectDelayMs: host.onConnectDelayMs
        }
      })
      tab.activePaneId = paneId
      await this.runConnect(paneId)
      const t = this.tabs.find((x) => x.id === tabId)
      const p = t?.panes.find((x) => x.id === paneId)
      const failed = p?.status === 'error'
      // An unknown / changed host key is not a failure yet: the pane waits for
      // the user's trust, and keeps the keyboard so the connection lands focused.
      const waitingForTrust =
        failed && (p?.errorCode === 'host_key_unknown' || p?.errorCode === 'host_key_changed')
      if (t && failed && !waitingForTrust && t.activePaneId === paneId && t.panes.some((x) => x.id === src.id)) t.activePaneId = src.id
      this.persistTabs()
      return failed && !waitingForTrust ? 'failed' : 'connected'
    },

    /** Measures the round trip of these live sessions (one at a time per session;
     *  a failure just leaves null, the footer then shows a dash). */
    async refreshLatency(sessionIds: string[]): Promise<void> {
      await Promise.all(
        sessionIds.map(async (id) => {
          const ms = await window.api.ssh.ping(id).catch(() => null)
          // The session may have closed while we waited: do not resurrect its entry.
          if (this.paneBySession(id)?.status === 'connected') this.latency[id] = ms
          else delete this.latency[id]
        })
      )
    },

    /** Runs one comparison probe on every connected pane of the tab and keeps the
     *  answers for the results strip. Probes go over their own exec channels, never
     *  the terminals, so nothing is typed into a shell and a half-typed command at
     *  a prompt is left alone. */
    async runCompare(tabId: string, metric: CompareMetric, serviceName?: string): Promise<boolean> {
      const tab = this.tabs.find((t) => t.id === tabId)
      if (!tab || this.comparing) return false
      const service = (serviceName ?? this.compare[tabId]?.service ?? DEFAULT_COMPARE_SERVICE).trim()
      if (metric === 'service' && !isValidService(service)) return false
      const live = tab.panes.filter((p) => p.status === 'connected' && p.sshSessionId)
      if (!live.length) return false
      this.comparing = tabId
      try {
        const labels = compareCommandLabels(metric, service)
        const items: CompareItem[] = await Promise.all(
          live.map(async (p) => {
            const host = p.params.hostId ? this.hosts.find((h) => h.id === p.params.hostId) : undefined
            const name = host?.label ?? (p.params.username ? p.params.username + '@' : '') + p.params.host
            const r = await window.api.ssh.compare(p.sshSessionId!, metric, service).catch(() => null)
            return { paneId: p.id, name, commands: labels, outputs: r && r.ok ? r.outputs : labels.map(() => null) }
          })
        )
        // The tab may have closed while the probes ran: don't retain its output.
        if (this.tabs.some((t) => t.id === tabId)) this.compare[tabId] = { metric, service, items, at: Date.now() }
        return true
      } finally {
        this.comparing = ''
      }
    },

    /** Routes one input chunk to its pane — or to every connected pane of the
     *  tab when live broadcast is on. Terminal-generated reports pass
     *  `userInput: false` and stay on their own shell. */
    sendInput(sessionId: string, data: string, userInput = true): void {
      if (!data) return
      const tab = this.tabs.find((t) => t.panes.some((p) => p.sshSessionId === sessionId))
      const targets = broadcastInputTargets(
        tab?.panes ?? [],
        sessionId,
        !!tab?.broadcastInput,
        userInput
      )
      for (const id of targets) window.api.ssh.input(id, data)
    },

    /** Toggles live input broadcast for a tab (the active one by default).
     *  Needs at least two connected panes; returns the new state, or null when
     *  it could not be toggled. */
    toggleBroadcastInput(tabId?: string): boolean | null {
      const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.active
      if (!tab) return null
      const count = connectedSessionIds(tab.panes).length
      if (count < 2) {
        toast(t('app.broadcastNeedTwo'), 'error')
        return null
      }
      tab.broadcastInput = !tab.broadcastInput
      if (tab.broadcastInput) toast(t('app.broadcastOn', { n: count }), 'info')
      else toast(t('app.broadcastOff'), 'info')
      return tab.broadcastInput
    },

    /** Sends a single command line to every connected pane across all tabs
     *  (broadcast). Silently skips panes that aren't live. */
    broadcastCommand(cmd: string): number {
      if (!cmd.trim()) return 0
      const text = cmd.endsWith('\n') ? cmd : cmd + '\n'
      let sent = 0
      for (const tab of this.tabs) {
        for (const pane of tab.panes) {
          if (pane.status === 'connected' && pane.sshSessionId) {
            window.api.ssh.input(pane.sshSessionId, text)
            sent++
          }
        }
      }
      return sent
    },

    /** Resets the active tab to a clean rows×cols grid of the same target. Any
     *  panes beyond the source are closed first, then new panes are opened to
     *  fill the grid — all identical to the focused pane. */
    async applyLayoutPreset(rows: number, cols: number): Promise<void> {
      const tab = this.tabs.find((t) => t.id === this.activeId)
      if (!tab) return
      const src = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
      if (!src) return
      const cells = Math.min(rows * cols, 8)
      if (cells <= 0) return
      const keep = src.id
      const victims = tab.panes.filter((p) => p.id !== keep)
      const live = victims.some((p) => p.status === 'connected')
      if (live && this.confirmClose) {
        const ok = await confirm(t('tabbar.layoutConfirm'), {
          title: t('app.closeExitTitle'),
          confirmText: t('app.closeExitOk'),
          cancelText: t('confirm.cancel')
        })
        if (!ok) return
        for (const p of victims) {
          if (p.status === 'connected' && p.sshSessionId) {
            void window.api.ssh.input(p.sshSessionId, 'exit\n')
          }
        }
      }
      // Close every pane except the source so the grid is clean.
      for (const pane of victims) {
        this.cancelReconnect(pane)
        if (pane.sshSessionId) {
          delete this.latency[pane.sshSessionId]
          void window.api.ssh.disconnect(pane.sshSessionId)
        }
      }
      tab.panes = tab.panes.filter((p) => p.id === keep)
      normalizeBroadcast(tab)
      // Open the remaining panes to fill the grid.
      const fillRows = Math.max(1, rows)
      // Columns, not the total cell count: using `cells` here put every pane in
      // the first row and left the second row an empty half of the tab.
      const fillCols = Math.max(1, cols)
      const fills = [keep]
      while (fills.length < cells) {
        const paneId = uid('pane')
        fills.push(paneId)
        tab.panes.push({ id: paneId, status: 'connecting', params: { ...toRaw(src.params) } })
      }
      tab.layout = buildGrid(fills, fillRows, fillCols)
      tab.activePaneId = keep
      // Connect the new panes; keep source focus until each goes live.
      for (let i = 1; i < fills.length; i++) {
        await this.runConnect(fills[i])
        const t = this.tabs.find((x) => x.id === tab.id)
        const p = t?.panes.find((x) => x.id === fills[i])
        if (t && p?.status === 'connected') t.activePaneId = p.id
      }
      this.persistTabs()
    },

    /** (Re)connects a pane using its stored params. */
    async reconnect(paneId: string): Promise<void> {
      const found = this.findPane(paneId)
      if (!found) return
      this.cancelReconnect(found.pane)
      // Mark the session as deliberately retired *before* asking main to drop
      // it. Disconnecting is asynchronous: its `error`/`closed` event can land
      // after runConnect started, and if it were still attributed to a live
      // session it would tear down the replacement we just opened. Recording
      // the id here lets applyEvent recognise the stale event and ignore it.
      const retiring = found.pane.sshSessionId
      if (retiring) {
        retireSession(retiring)
        delete this.latency[retiring]
        void window.api.ssh.disconnect(retiring)
        found.pane.sshSessionId = undefined
      }
      await this.runConnect(paneId)
    },

    /** Drops the SSH session while keeping the pane (and its terminal output)
     *  on screen as a clean `closed` pane that can be reconnected later. */
    disconnectPane(paneId: string): void {
      const found = this.findPane(paneId)
      if (!found) return
      const pane = found.pane
      if (pane.status !== 'connected' || !pane.sshSessionId) return
      this.cancelReconnect(pane)
      const sid = pane.sshSessionId
      retireSession(sid)
      delete this.latency[sid]
      void window.api.ssh.disconnect(sid)
      pane.status = 'closed'
      pane.message = undefined
      pane.errorCode = undefined
      pane.openedForwards = []
      normalizeBroadcast(found.tab)
      this.persistTabs()
    },

    /** Shared connect routine: sets connecting → connected/error on the pane. */
    /** Connects (or reconnects) one pane. `quiet` suppresses the toast for a
     *  background attempt (tab restore on launch) while still letting a
     *  transient failure enter the retry loop. */
    async runConnect(paneId: string, opts: { quiet?: boolean } = {}): Promise<void> {
      const found = this.findPane(paneId)
      if (!found || inFlight.has(paneId)) return // ignore overlapping connects
      found.pane.status = 'connecting'
      found.pane.message = undefined
      normalizeBroadcast(found.tab)
      // Clear the previous failure's code as we start. Leaving it set kept
      // handleNetworkOnline's `!errorCode` guard permanently false for a pane
      // that had failed once (e.g. with 'locked'), so the automatic revivers
      // went blind to it even after the cause was gone. The outcome of *this*
      // attempt is what should decide the state, not the last one's.
      found.pane.errorCode = undefined

      inFlight.add(paneId)
      let result: Awaited<ReturnType<typeof window.api.ssh.connect>>
      try {
        // Pass a plain object: a Vue reactive proxy can't be structured-cloned
        // across the IPC boundary and would make invoke() reject.
        result = await window.api.ssh.connect({
          ...toRaw(found.pane.params),
          keepaliveMs: this.keepaliveSec > 0 ? this.keepaliveSec * 1000 : 0,
          readyTimeoutMs: this.connectTimeoutSec * 1000,
          shellIntegration: this.shellIntegration
        })
      } catch (e) {
        // A rejected invoke (e.g. hosts.json unreadable -> hosts-load-failed)
        // used to leave the pane on "connecting" forever with an unhandled
        // rejection. Treat it like any other failed connect.
        result = { ok: false, error: ipcReason(e) || t('app.connectFail') }
      } finally {
        inFlight.delete(paneId)
      }
      const live = this.findPane(paneId)
      if (!live) {
        // Pane was closed mid-connect — don't leak the session we just opened.
        if (result.ok && result.sessionId) void window.api.ssh.disconnect(result.sessionId)
        return
      }

      if (result.ok && result.sessionId) {
        live.pane.sshSessionId = result.sessionId
        rememberSessionOwner(result.sessionId, {
          hostId: live.pane.params.hostId,
          key: connectOwnerKey(live.pane.params)
        })
        live.pane.status = 'connected'
        live.pane.errorCode = undefined
        live.pane.openedForwards = result.openedForwards ?? []
        // A restore/unlock retry pre-set the attempt counter; leaving it set
        // would make the next real drop skip the 1s backoff tier.
        live.pane.reconnectAttempt = undefined
        live.pane.reconnectMinDelayMs = undefined
        // A rejected first/changed key may have been confirmed since the error
        // card was drawn: drop the stale trust payload.
        live.pane.hostKey = undefined
        live.pane.hostKeyHost = undefined
        live.pane.hostKeyPort = undefined
        // The SSH link is up, but a connect-time port forward could not bind its
        // local port; main reports which ones so the user isn't left thinking
        // the forward is live.
        if (result.code === 'forward:in-use') {
          toast(t('fw.connectBindFail', { ports: result.error || '?' }), 'error')
        }
        // A first-ever connection may have just recorded the host key.
        void this.loadKnownHosts()
        // Return to the directory the pane last browsed (on restore / reconnect /
        // re-split), so the shell lands where the user left off. Safe single
        // quoted escape; no-op if shell integration / cwd unknown.
        const savedCwd = live.pane.lastSftpPath
        if (savedCwd && this.restoreCwd) {
          const quoted = `'${savedCwd.replace(/'/g, `'\\''`)}'`
          window.api.ssh.input(result.sessionId, `cd ${quoted}\n`)
        }
        // Auto-attach-or-create a tmux session (default off). Name falls back to
        // the host label so a reconnection re-joins the same window.
        if (this.tmuxOnConnect) {
          const name = this.tmuxSessionName.trim() || live.pane.params.host
          if (name) window.api.ssh.tmuxAttach(result.sessionId, name)
        }
      } else {
        live.pane.status = 'error'
        normalizeBroadcast(live.tab)
        // Map the codes main uses to their own wording. Anything unmapped keeps
        // main's message, which is already user-facing (friendlyError).
        const keyCode = result.code === 'host_key_unknown' || result.code === 'host_key_changed'
        // A refused key names the machine it came from: the target, or the
        // jump host when keyHost differs from the pane's own address.
        const keyHost = result.keyHost ?? found.pane.params.host
        const keyPort = result.keyPort ?? (found.pane.params.port || 22)
        const viaJump = keyCode && keyHost !== found.pane.params.host
        const keyWhere = `${keyHost}${keyPort !== 22 ? ':' + keyPort : ''}`
        const msg = connectFailureMessage(result, { viaJump, keyWhere }, t)
        // Only a code that retrying cannot fix is recorded as the pane's error.
        // A transient one (socks5 / proxy handshake / jump hop dropping) must
        // NOT land here: `shouldReviveOnOnline` refuses to revive a pane that
        // carries any code, and the reconnect loop below stops on one — so
        // recording it would strand the pane exactly when the network came back.
        live.pane.errorCode = isPermanentConnectCode(result.code) ? result.code : undefined
        // A refusal that carries a retry delay (the server's connection-rate
        // limiting) must raise the *next* wait, even mid-loop: the drop itself
        // is not a penalty, but retrying inside the penalty window feeds it.
        live.pane.reconnectMinDelayMs = nextReconnectFloorMs(result.retryDelayMs)
        // Host-key rejection: stash what the user is being asked to trust —
        // the presented fingerprint and which host it belongs to (a rejected
        // jump hop reports itself via keyHost; the target does not need one,
        // its address is the pane's own). trustAndReconnect uses these to
        // write the key back to the right entry.
        if (keyCode) {
          // All three together, so a key can never be paired with another host.
          live.pane.hostKey = result.key
          live.pane.hostKeyHost = keyHost
          live.pane.hostKeyPort = keyPort
        }
        // A locked app is not a connection failure — it needs the unlock screen.
        // Re-read the lock status so LockScreen (gated on `lockLocked`) appears
        // even if this pane was started before the app was locked.
        if (result.code === 'locked') void this.loadLockStatus()
        // Avoid stacking toasts during an auto-reconnect storm (each attempt
        // re-enters runConnect); only shout for the first, user-initiated try.
        // A refused host key already explains itself on the pane's card
        // (with the fingerprint); a toast would only repeat it.
        if (!live.pane.reconnectAttempt && !keyCode) {
          if (!opts.quiet) toast(msg, 'error')
          // A transient failure (reset / timeout / the server's rate limiting)
          // is worth riding out automatically even for the first, user-initiated
          // attempt — the reconnect loop only existed for established sessions.
          // A quiet restore attempt also retries on any *uncoded* failure: it
          // used to pre-set reconnectAttempt=1, which skipped this block
          // entirely, disabled the Reconnect button and left the pane stuck.
          // The reconnectAttempt guard keeps the loop's own failures scheduling
          // themselves exactly once; a manual reconnect cancels the timer.
          const retryable = result.transient || (opts.quiet && !result.code)
          if (retryable && this.autoReconnect) {
            live.pane.message = msg + ' — ' + t('app.autoRetrySoon')
            this.scheduleReconnect(paneId, { minDelayMs: result.retryDelayMs, keepError: !!result.retryDelayMs })
          }
        } else if (live.pane.reconnectAttempt && live.pane.reconnectMinDelayMs) {
          // Mid-loop refusal: the loop's own timer retries, but the wait is now
          // the penalty floor — say so instead of leaving a bare error card.
          live.pane.message = msg + ' — ' + t('app.autoRetrySoon')
        }
      }
    },

    /** Connects a saved host directly. Returns 'needs-password' when it must be
     *  finished in the palette (password auth with no stored secret). */
    async quickConnect(host: Host, opts: { stay?: boolean } = {}): Promise<'connected' | 'needs-password'> {
      if (host.auth === 'password' && !host.hasSavedPassword) return 'needs-password'
      await this.openConnection(
        {
          host: host.host,
          port: host.port,
          username: host.username,
          auth: host.auth,
          keyPath: host.keyPath,
          hostId: host.id,
          agentForward: host.agentForward,
          x11Forward: host.x11Forward,
          onConnect: host.onConnect,
          onConnectDelayMs: host.onConnectDelayMs
        },
        host.label,
        opts
      )
      return 'connected'
    },

    /** Registers the host key the user just confirmed, then reconnects.
     *  Used for both an unrecognized key (first connect) and a changed one.
     *
     *  Trusting **adds** the presented fingerprint to that host:port's trusted
     *  set — it never wipes the keys already recorded there. That makes
     *  "trust new" after a `host_key_changed` rotation-safe: a server that
     *  presents two keys during a rotation window stays connectable on both,
     *  and rolling back to the old key needs no second confirmation.
     *
     *  Dropping the old key(s) is a separate, explicit action: forget the entry
     *  (settings → known hosts) and trust again. There is deliberately no
     *  "replace" path here.
     *
     *  The fingerprint comes from the last rejection (result of connect), not
     *  from the saved host, so it lands on the right entry even when a jump hop
     *  is the one rejected. */
    async trustAndReconnect(paneId: string): Promise<void> {
      // Ignore re-entry: the second click would find the rejection already
      // consumed and reconnect on top of the first call's in-flight write.
      if (trustingPanes.has(paneId)) return
      trustingPanes.add(paneId)
      try {
        const found = this.findPane(paneId)
        if (!found) return
        const { hostKey, hostKeyHost, hostKeyPort } = found.pane
        // Main only accepts the key it just refused for that host:port; with no
        // fingerprint captured there is nothing to trust — reconnecting shows the
        // card again with the key the server presents.
        if (hostKey) {
          const host = hostKeyHost ?? found.pane.params.host
          const r = await window.api.ssh.trustHostKey(host, hostKeyPort ?? (found.pane.params.port || 22), hostKey)
          if (!r?.ok) {
            // The key was not written (stale rejection, persist failure, bad
            // args). Reconnecting here would look like the trust worked and then
            // bring the rejection card back with no explanation.
            toast(r?.code === 'corrupt' ? t('app.trustFailCorrupt') : t('app.trustFail'), 'error')
            return
          }
        }
        await this.loadKnownHosts()
        await this.reconnect(paneId)
      } finally {
        trustingPanes.delete(paneId)
      }
    },

    /** Reconnects a tab's currently-active pane (used by the tab context menu). */
    reconnectTab(tabId: string): void {
      const tab = this.tabs.find((t) => t.id === tabId)
      if (tab) void this.reconnect(tab.activePaneId)
    },

    /** Reconnects every failed/closed pane across all tabs. Returns how many
     *  were started (0 while the app is locked). */
    reconnectFailedPanes(): number {
      if (this.lockLocked) {
        toast(t('app.locked'), 'error')
        return 0
      }
      let count = 0
      for (const tab of this.tabs) {
        for (const pane of tab.panes) {
          if (pane.status !== 'error' && pane.status !== 'closed') continue
          // Canonical path: retires any stale session id left by a clean close
          // (the terminal would otherwise stay mounted over the new attempt).
          void this.reconnect(pane.id)
          count++
        }
      }
      return count
    },

    /** Opens a fresh tab to the same target as an existing tab. */
    duplicate(tabId: string): void {
      const tab = this.tabs.find((t) => t.id === tabId)
      // 分屏时复制的是当前聚焦的那一栏,不是永远第 0 栏。
      const pane = tab ? (tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]) : undefined
      if (tab && pane) void this.openConnection({ ...pane.params }, tab.title)
    },

    /** Applies a status event coming from the main process. */
    applyEvent(sessionId: string, status: SessionStatus, message?: string): void {
      // A session this store retired on purpose (a reconnect replacing it, or its
      // tab closing). Its trailing event says nothing about whatever pane now holds
      // that id, and acting on it would cancel the replacement we just opened.
      if (retiredSessions.delete(sessionId)) return
      const pane = this.paneBySession(sessionId)
      if (!pane) return
      const action = decideStatusEvent({
        paneSessionId: pane.sshSessionId,
        status,
        autoReconnect: this.autoReconnect
      })
      if (action.kind === 'ignore') return
      if (action.kind === 'setStatus') {
        // A clean `closed` (e.g. the user typed `exit`) keeps sshSessionId set
        // so the "session closed · reconnect" banner shows; no auto-reconnect.
        pane.status = status
        if (message) pane.message = sessionEventMessage(message, t)
        const owner = this.findPane(pane.id)
        if (owner) normalizeBroadcast(owner.tab)
        return
      }
      // Drop the dead id so the terminal unmounts and the error / reconnect UI
      // shows — regardless of whether auto-reconnect is enabled. Clearing it
      // also makes any trailing `closed` for this session a no-op.
      pane.sshSessionId = undefined
      delete this.latency[sessionId]
      pane.status = 'error'
      const owner = this.findPane(pane.id)
      if (owner) normalizeBroadcast(owner.tab)
      // A multiplexed bridge that was already closed reports a machine code
      // (older builds sent the Chinese literal); show it in the UI language
      // instead of leaking either into the pane / toast / notification.
      const lostMsg = sessionEventMessage(message, t)
      pane.message = lostMsg ?? t('app.sessionLost')
      // When auto-reconnect is on, the "reconnecting…" banner communicates the
      // drop without us flooding a toast per attempt.
      if (!this.autoReconnect) toast(lostMsg ?? t('app.sessionLost'), 'error')
      if (this.notifications) {
        window.api.notify(
          t('app.sessionDisconnected'),
          `${pane.params.username}@${pane.params.host}${pane.params.port !== 22 ? `:${pane.params.port}` : ''}\n${lostMsg ?? t('app.sessionLost')}`,
          true
        )
      }
      if (action.scheduleRetry) this.scheduleReconnect(pane.id)
    },

    cancelReconnect(pane: Pane): void {
      if (pane.reconnectTimer) clearTimeout(pane.reconnectTimer)
      pane.reconnectTimer = undefined
      pane.reconnectAttempt = undefined
      pane.reconnectMinDelayMs = undefined
    },

    /**
     * Retries a dropped connection with exponential backoff (1,2,4,8,16,20s).
     * `minDelayMs` raises the first wait — the rate-limit refusal needs ~30s
     * so the server's penalty decays (retrying sooner feeds it); `keepError`
     * keeps the failure card up during that wait instead of flashing
     * "reconnecting" over a wait the user cannot shorten. A floor recorded on
     * the pane by a mid-loop refusal (`reconnectMinDelayMs`) does the same for
     * every later attempt until one succeeds.
     */
    scheduleReconnect(paneId: string, opts: { minDelayMs?: number; keepError?: boolean } = {}): void {
      const found = this.findPane(paneId)
      if (!found || !this.autoReconnect) return
      const { pane } = found
      const attempt = (pane.reconnectAttempt ?? 0) + 1
      if (attempt > this.connectRetries) {
        pane.reconnectAttempt = undefined
        pane.reconnectMinDelayMs = undefined
        pane.status = 'error'
        pane.message = t('app.reconnectFail')
        return
      }
      pane.reconnectAttempt = attempt
      // A penalty floor recorded by the last attempt (or passed in) raises the
      // wait, and keeps the failure card up rather than flashing "reconnecting"
      // over a wait the user cannot shorten.
      const floor = Math.max(opts.minDelayMs ?? 0, pane.reconnectMinDelayMs ?? 0)
      const keep = opts.keepError || !!pane.reconnectMinDelayMs
      if (!keep) {
        pane.status = 'connecting'
        pane.message = t('app.reconnecting', { attempt })
      }
      // Add ~±20% jitter so simultaneous dropped sessions don't reconnect in
      // lockstep (which can hammer the network and stack server-side timeouts).
      const delay = retryDelayMs(attempt, Math.random, floor)
      // One timer per pane: wake/online revival can schedule while a retry is
      // in flight, and the in-flight attempt schedules again on failure — the
      // old timer must be cleared or it is orphaned (cancelReconnect can no
      // longer reach it) and fires a duplicate connect.
      if (pane.reconnectTimer) window.clearTimeout(pane.reconnectTimer)
      pane.reconnectTimer = window.setTimeout(async () => {
        const cur = this.findPane(paneId)
        if (!cur) return
        cur.pane.reconnectTimer = undefined
        await this.runConnect(paneId)
        const after = this.findPane(paneId)
        if (!after) return
        if (after.pane.status === 'connected') {
          after.pane.reconnectAttempt = undefined
          after.pane.reconnectMinDelayMs = undefined
        } else if (isPermanentConnectCode(after.pane.errorCode)) {
          // Wrong credentials / changed host key / locked app: retrying cannot
          // help and may hammer the credentials. Android's ReconnectPolicy
          // already treats auth as permanent; desktop must match. Leaving the
          // card up lets the user act instead of watching a loop that can never
          // succeed.
          after.pane.reconnectAttempt = undefined
          after.pane.reconnectMinDelayMs = undefined
        } else this.scheduleReconnect(paneId)
      }, delay)
    },

    /** Closes a single pane; closes the whole tab if it was the last pane. */
    async closePane(paneId: string): Promise<void> {
      const found = this.findPane(paneId)
      if (!found) return
      const { tab, pane } = found
      // Closing any connected pane is destructive when confirmClose is on
      // (setting copy covers tab/pane; last-pane-only was a confirmClose bypass
      // for splits). Send exit first so the remote shell winds down.
      if (this.confirmClose && pane.status === 'connected') {
        const ok = await confirm(t('app.closePaneConfirm', { title: tab.title }), {
          title: t('app.closeExitTitle'),
          confirmText: t('app.closeExitOk'),
          cancelText: t('confirm.cancel')
        })
        if (!ok) return
        // Re-read the id: `confirm` awaited, and the session may have dropped in
        // the meantime — asserting it here would send `undefined` over IPC.
        const live = pane.sshSessionId
        if (live) void window.api.ssh.input(live, 'exit\n')
      }
      this.cancelReconnect(pane)
      if (pane.sshSessionId) {
        delete this.latency[pane.sshSessionId]
        void window.api.ssh.disconnect(pane.sshSessionId)
      }
      // Nearest pane in visual (layout DFS) order, so closing one focuses its
      // on-screen neighbour rather than an arbitrary insertion-order one.
      const order = collectPaneIds(tab.layout)
      const oi = order.indexOf(paneId)
      const neighbour = order[oi + 1] ?? order[oi - 1]
      const idx = tab.panes.findIndex((p) => p.id === paneId)
      if (tab.panes.length === 1) this.rememberClosedTab(tab)
      tab.panes.splice(idx, 1)
      normalizeBroadcast(tab)
      if (tab.panes.length === 0) {
        this.closeTab(tab.id, false)
        return
      }
      // Prune the pane from the layout tree, collapsing any single-child branch.
      const pruned = removePane(tab.layout, paneId)
      tab.layout = pruned ?? buildFlatTree(tab.panes.map((p) => p.id), 'row')
      if (tab.activePaneId === paneId) {
        tab.activePaneId = neighbour ?? tab.panes[0].id
      }
      this.persistTabs()
    },

    closeTab(id: string, remember = true): void {
      const tab = this.tabs.find((t) => t.id === id)
      if (tab) {
        if (remember) this.rememberClosedTab(tab)
        for (const pane of tab.panes) {
          this.cancelReconnect(pane)
          if (pane.sshSessionId) {
            delete this.latency[pane.sshSessionId]
            void window.api.ssh.disconnect(pane.sshSessionId)
          }
        }
      }
      const idx = this.tabs.findIndex((t) => t.id === id)
      if (idx < 0) return
      this.tabs.splice(idx, 1)
      delete this.compare[id]
      if (this.activeId === id) {
        const next = this.tabs[idx] ?? this.tabs[idx - 1]
        this.activeId = next?.id ?? null
      }
      this.persistTabs()
    },

    /** Pushes a closed tab snapshot onto the runtime reopen stack (max 10). */
    rememberClosedTab(tab: Tab): void {
      if (!tab.panes.length) return
      this.closedTabs = [...this.closedTabs, serializeTab(tab, false)].slice(-10)
    },

    /** Reopens the most recently closed tab and reconnects its panes. */
    reopenClosedTab(): boolean {
      const item = this.closedTabs[this.closedTabs.length - 1]
      if (!item) {
        toast(t('app.reopenNone'), 'info')
        return false
      }
      const before = this.tabs.length
      this.restoreTabsFrom([item])
      if (this.tabs.length === before) return false
      this.closedTabs = this.closedTabs.slice(0, -1)
      const tab = this.tabs[this.tabs.length - 1]
      this.activeId = tab.id
      this.sftpFull = false
      this.setPage('terminal')
      this.persistTabs()
      if (!this.lockLocked) {
        for (const pane of tab.panes) void this.runConnect(pane.id)
      }
      return true
    },

    /** Confirms (when enabled) before closing a tab that has a live session,
     *  sending `exit` so the remote shell winds down gracefully. */
    async closeTabSafe(id: string): Promise<void> {
      const tab = this.tabs.find((t) => t.id === id)
      if (!tab) return
      const live = tab.panes.some((p) => p.status === 'connected')
      if (live && this.confirmClose) {
        const ok = await confirm(t('app.closeTabConfirm', { title: tab.title }), {
          title: t('app.closeExitTitle'),
          confirmText: t('app.closeExitOk'),
          cancelText: t('confirm.cancel')
        })
        if (!ok) return
        for (const p of tab.panes) {
          if (p.status === 'connected' && p.sshSessionId) void window.api.ssh.input(p.sshSessionId, 'exit\n')
        }
      }
      this.closeTab(id)
    },

    async closeOthers(id: string): Promise<void> {
      const otherTabs = this.tabs.filter((t) => t.id !== id)
      if (closeOthersNeedsConfirm(this.confirmClose, this.tabs, id)) {
        const ok = await confirm(t('tabbar.closeOthersConfirm', { n: otherTabs.length }), {
          title: t('app.closeExitTitle'),
          confirmText: t('app.closeExitOk'),
          cancelText: t('confirm.cancel'),
          danger: true
        })
        if (!ok) return
        // Wind the live shells down before the tabs go away, so the remote
        // side sees a clean exit rather than a dropped connection.
        for (const tab of otherTabs) {
          for (const p of tab.panes) {
            if (p.status === 'connected' && p.sshSessionId) {
              void window.api.ssh.input(p.sshSessionId, 'exit\n')
            }
          }
        }
      }
      otherTabs.forEach((t) => this.closeTab(t.id))
      this.activeId = id
      this.persistTabs()
    },

    /** Closes every tab. Confirms first when any of them has a live session,
     *  and sends `exit` to each live shell so it winds down gracefully. */
    async closeAll(): Promise<void> {
      if (closeAllNeedsConfirm(this.confirmClose, this.tabs)) {
        const ok = await confirm(t('tabbar.closeAllConfirm'), {
          title: t('app.closeExitTitle'),
          confirmText: t('app.closeExitOk'),
          cancelText: t('confirm.cancel'),
          danger: true
        })
        if (!ok) return
        for (const tab of this.tabs) {
          for (const p of tab.panes) {
            if (p.status === 'connected' && p.sshSessionId) void window.api.ssh.input(p.sshSessionId, 'exit\n')
          }
        }
      }
      const ids = this.tabs.map((t) => t.id)
      ids.forEach((id) => this.closeTab(id))
    },

    /** Reorders a tab by dragging it onto another tab. */
    moveTab(fromId: string, toId: string): void {
      if (fromId === toId) return
      const from = this.tabs.findIndex((t) => t.id === fromId)
      const to = this.tabs.findIndex((t) => t.id === toId)
      if (from < 0 || to < 0) return
      const [tab] = this.tabs.splice(from, 1)
      this.tabs.splice(to, 0, tab)
      this.persistTabs()
    },

    /** Renames a tab (label only; does not touch the underlying host). */
    renameTab(id: string, title: string): void {
      const tab = this.tabs.find((t) => t.id === id)
      if (!tab) return
      const next = title.trim()
      tab.title = next || tab.title
      this.persistTabs()
    },

    nextTab(dir: 1 | -1): void {
      if (this.tabs.length < 2) return
      const idx = this.tabs.findIndex((t) => t.id === this.activeId)
      const next = (idx + dir + this.tabs.length) % this.tabs.length
      this.setActive(this.tabs[next].id)
    },

    /** Moves the active tab one slot left/right, wrapping at the ends. */
    moveTabOffset(dir: 1 | -1): void {
      if (this.tabs.length < 2) return
      const idx = this.tabs.findIndex((t) => t.id === this.activeId)
      if (idx < 0) return
      const tab = this.tabs[idx]!
      const to = (idx + dir + this.tabs.length) % this.tabs.length
      this.moveTab(tab.id, this.tabs[to]!.id)
      // moveTab keeps the active tab when it moves under the pointer; the
      // shortcut should feel like the tab itself slides, so re-assert focus.
      this.setActive(tab.id)
    }
  }
})
