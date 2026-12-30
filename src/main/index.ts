import { publishKeyCommand } from '../shared/publicKey'
import { renameNoReplace } from './localRename'
import { LocalAccess } from './localAccess'
import { app, shell, BrowserWindow, ipcMain, dialog, nativeImage, nativeTheme, screen, Menu, Notification, Tray, globalShortcut, powerMonitor, clipboard, session, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { join, dirname, basename, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { tmpdir, homedir, networkInterfaces } from 'node:os'
import { mkdtemp, rm, readFile, stat, readdir, mkdir, unlink, rename, writeFile, access, cp } from 'node:fs/promises'
import { existsSync, watchFile, unwatchFile } from 'node:fs'
import { spawn } from 'node:child_process'
import { IPC, PREFS_ARG } from '../shared/ipc'
import { COMPARE_METRICS, DEFAULT_COMPARE_SERVICE, isValidService, type CompareMetric } from '../shared/compare'
import { dimHex, mixHex } from '../shared/dim'
import { hasActiveNetworkInterface } from '../shared/network'
import { resolveConnectTimeoutMs, resolveKeepaliveMs } from '../shared/hostTiming'
import type { HostPatch } from '../shared/hostGroups'
import type { ConnectParams, Host, HostForward, ForwardMode, JumpConfig, KeyErrorCode, LocalEntry, Snippet, ThemePref, UiPrefs, UploadOverwrite } from '../shared/types'
import { readLaunchTarget, targetFromUrl, PROTOCOL } from '../shared/launchTarget'
import { isRendererSettableKey, isRendererReadableKey } from '../shared/settingsKeys'
import { resolveLang, type LangPref, type UiLang } from '../shared/lang'
import { isSafeEntryName, resolveDir, resolveInside } from '../shared/localPaths'
import { extractBackupHosts } from '../shared/backup'
import { parseSshConfig, type SshConfigHost } from './sshConfigParse'
import { expandIncludes } from './sshConfigInclude'
import { SshManager } from './ssh'
import { createImeTrace } from './imeTrace'
import { probeHosts } from './reachability'
import { isTrustedFrame } from './ipcGuard'
import { OS_PROBE_COMMAND, parseOsProbe } from '../shared/hostOs'
import { writeFileAtomic } from './durableFile'
import { HostStore } from './store'
import { KnownHosts, KnownHostsCorruptError } from './knownHosts'
import { parseKnownHosts } from './knownHostsImport'
import { isFingerprintHex } from '../shared/hostKey'
import { SettingsStore } from './settings'
import { friendlyError } from './friendlyError'
import { KeyManager } from './keyManager'
import { MasterLock } from './lock'
import { registerUserVerifyIpc, gateKeyConnect, userVerifyBlocksQuiet } from './userVerifyIpc'
import { capHistory } from './sessionHistory'
import { displayIdForBounds, pickWindowPlacement } from './windowPlacement'
import { macLightPosition } from './macLights'
import { localX11Target } from './x11'
import { ensureLocalXServer, findXServer } from './x11Server'
import { createUpdater } from './updater'

const store = new HostStore()
const knownHosts = new KnownHosts()
const settings = new SettingsStore()
const keyManager = new KeyManager(app.getPath('userData'))
const imeTrace = createImeTrace(app.getPath('userData'))
const masterLock = new MasterLock(settings)
const userVerify = registerUserVerifyIpc({ settings, lang: uiLang, isTrusted: isTrustedIpcSender })
/**
 * 更新链路(状态机与平台策略见 src/main/updater.ts)。tag 命名 vX.Y.Z,
 * 发布页直接给「前往下载」按钮用。feed 覆盖只认 XSSH_UPDATE_FEED_URL,
 * 且【仅未打包构建生效】—— 打包形态一律用默认 GitHub Releases(理由见 updater.ts
 * 文件头:electron-builder 26 不签更新清单,打包版接受 env 覆盖=任意代码执行面)。
 */
const appUpdater = createUpdater({
  isPackaged: app.isPackaged,
  platform: process.platform,
  currentVersion: app.getVersion(),
  env: process.env,
  releasesUrl: (v) => `https://github.com/WyattCode/x-ssh/releases/tag/v${v}`,
  autoCheckEnabled: async () => (await settings.get<boolean>('autoUpdateCheck')) !== false,
  broadcast: (s) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IPC.appUpdateState, s)
    }
  },
  log: (m) => console.warn(m)
})
const activeEdits = new Set<string>()
/** Per-path stop callbacks for in-flight external edits (clear debounce + unwatch +
 *  final push + rm). Resolves once the file is safely off the local disk. */
const editCleanups = new Map<string, () => Promise<void>>()
let sshManager: SshManager | null = null
const localAccess = new LocalAccess()

/**
 * The window's SSH manager, for handlers that cannot run before it exists.
 *
 * Handlers that can be reached before the window is up (a stray IPC from a
 * reloading renderer, a fire-and-forget `send`) must check `sshManager`
 * themselves rather than using this — otherwise they would throw inside the
 * handler instead of failing cleanly.
 */
function requireSshManager(): SshManager {
  if (!sshManager) throw new Error('window-not-ready')
  return sshManager
}

/** Detached spawn that settles on 'spawn' (ok) or 'error' (missing binary, etc.). */
function spawnDetached(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

// ---- System tray ----
// A minimized/closed window can be tucked into the tray instead of quitting, so
// long-running transfers keep running. Controlled by the `minimizeToTray`
// setting and the tray's context menu. The menu is localized from the `lang`
// setting and rebuilt when it opens, so a language change takes effect live.
let tray: Tray | null = null
let quitting = false
// Windows toast notifications are attributed to the app via its AppUserModelID;
// it must be set as early as possible (before notifications are created) so
// toasts show under X-SSH's name and icon rather than a generic "Electron".
if (process.platform === 'win32') app.setAppUserModelId('com.x-ssh.app')
/** The currently-visible main window (single-window app), for tray balloon use. */
let mainWindow: BrowserWindow | null = null

/** Only the app's own top frame may talk to main. A navigated window (or an
 *  injected iframe) would otherwise inherit the privileged preload API. */
function isTrustedIpcSender(e: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const w = mainWindow
  if (!w || w.isDestroyed()) return false
  // The comparison itself is pure and unit-tested (ipcGuard.test.ts): identity,
  // not URL, so a same-origin iframe cannot get through. The URL check is a
  // second line of defence: a main frame navigated elsewhere must not keep the
  // preload API just because it is still the same frame object.
  const frame = e.senderFrame
  return !!frame && isTrustedFrame(frame, w.webContents.mainFrame) && isAppUrl(frame.url)
}

/** Registers an invoke handler behind the sender check. `any` keeps the dozens
 *  of existing handlers assignable without rewriting every signature. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (e, ...args) => {
    if (!isTrustedIpcSender(e)) throw new Error('untrusted-sender')
    return fn(e, ...args)
  })
}

/** Same guard for fire-and-forget channels: a foreign frame gets silence. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function on(channel: string, fn: (...args: any[]) => void): void {
  ipcMain.on(channel, (e, ...args) => {
    if (!isTrustedIpcSender(e)) return
    fn(e, ...args)
  })
}

/** The only URLs the window may navigate to: the dev server, or our own bundle. */
function isAppUrl(url: string): boolean {
  const dev = process.env['ELECTRON_RENDERER_URL']
  try {
    const parsed = new URL(url)
    if (dev) return parsed.origin === new URL(dev).origin
    if (parsed.protocol !== 'file:') return false
    return resolve(fileURLToPath(parsed)) === resolve(join(__dirname, '../renderer/index.html'))
  } catch {
    return false
  }
}
/** Cached copy of the `minimizeToTray` setting, kept in sync by the setter. */
let minimizeToTray = false

/** Programs the user picked through the native executable dialog. Seeded once
 *  from the persisted settings (values chosen through the dialog in an earlier
 *  run) and extended only by pickExecutable. */
let executableGrants: Promise<Set<string>> | null = null
async function ensureExecutableGrants(): Promise<Set<string>> {
  if (!executableGrants) {
    executableGrants = (async () => {
      const grants = new Set<string>()
      const editor = await settings.get<string>('externalEditor')
      if (typeof editor === 'string' && editor) grants.add(resolve(editor))
      const openers = await settings.get<Record<string, string>>('fileOpeners')
      if (openers && typeof openers === 'object') {
        for (const program of Object.values(openers)) {
          if (typeof program === 'string' && program) grants.add(resolve(program))
        }
      }
      return grants
    })().catch((error) => {
      // A transient settings read failure must not cache the rejection.
      executableGrants = null
      throw error
    })
  }
  return executableGrants
}

/** Extensions the OS would execute/open as a program rather than display. */
const DANGEROUS_OPEN_EXT =
  /\.(exe|com|bat|cmd|ps1|psm1|psd1|psc1|ps1xml|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|pif|lnk|reg|hta|jar|app|command|sh|bash|zsh|desktop|run|bin|dll|dylib|so|py|pyw|scf|cpl|msc|pl|rb|lua|terminal|workflow|scpt|applescript|action|inetloc|appref-ms|xbap)$/i
/** True for a name whose effective extension is dangerous. Windows strips
 *  trailing dots/spaces when resolving a path, so `evil.exe.` still launches. */
function isDangerousOpenName(name: string): boolean {
  // On Windows a colon selects an alternate data stream (`evil.exe::$DATA`);
  // the OS resolves the base file, so the extension check alone would miss it.
  if (process.platform === 'win32' && name.includes(':')) return true
  return DANGEROUS_OPEN_EXT.test(name.replace(/[. ]+$/, ''))
}
/** Programs that run their file argument as code (or hand it to the OS
 *  default handler). They must never be accepted as an editor/opener even if
 *  picked through the native dialog: a remote `.sh`/`.exe` would then execute. */
const UNSAFE_PROGRAM =
  /^(cmd|powershell|pwsh|wscript|cscript|mshta|bash|sh|zsh|fish|csh|ksh|regsvr32|rundll32|explorer|open|xdg-open|python|python3|node|nodejs|perl|ruby|php|lua|osascript)(\.exe)?$/i
function isUnsafeProgram(program: string): boolean {
  return UNSAFE_PROGRAM.test(basename(program))
}
/** The OS's preferred locales, most preferred first, for the "follow system" language. */
function systemLocales(): string[] {
  let preferred: string[] = []
  try {
    preferred = app.getPreferredSystemLanguages()
  } catch {
    // Older platforms may not report a list; getLocale() below still works.
  }
  return [...preferred, app.getLocale()].filter(Boolean)
}
/** The interface language actually in use, resolved from the `lang` setting. */
async function uiLang(): Promise<UiLang> {
  return resolveLang(await settings.get<LangPref>('lang'), systemLocales())
}
/* i18n-allow-start: 托盘与原生对话框由 OS 绘制，不经渲染层，所以主进程自带一份三语表 */
const TRAY_LABELS: Record<UiLang, { show: string; hide: string; palette: string; quit: string }> = {
  zh: { show: '显示 X-SSH', hide: '隐藏', palette: '打开命令栏', quit: '退出' },
  'zh-TW': { show: '顯示 X-SSH', hide: '隱藏', palette: '開啟命令面板', quit: '結束' },
  en: { show: 'Show X-SSH', hide: 'Hide', palette: 'Open command palette', quit: 'Quit' }
}

/**
 * Native dialog strings. These are drawn by the OS, not by the renderer, so
 * they need their own table — the tray menu above already localizes, and a
 * dialog that ignored the setting showed Chinese to an English user.
 * Keys are looked up as NL[key][lang] with an English fallback.
 */
const NL: Record<string, Record<UiLang, string>> = {
  overwriteLocalMsg: {
    zh: '以下本地文件已存在，下载将覆盖：',
    'zh-TW': '以下本機檔案已存在，下載將覆寫：',
    en: 'These local files already exist and will be overwritten:'
  },
  overwrite: { zh: '覆盖', 'zh-TW': '覆寫', en: 'Overwrite' },
  skip: { zh: '跳过', 'zh-TW': '略過', en: 'Skip' },
  keepBoth: { zh: '保留两者', 'zh-TW': '兩者都保留', en: 'Keep both' },
  cancel: { zh: '取消', 'zh-TW': '取消', en: 'Cancel' },
  overwriteRemoteMsg: {
    zh: '以下远端文件已存在，请选择处理方式：',
    'zh-TW': '以下遠端檔案已存在，請選擇處理方式：',
    en: 'These remote files already exist — choose how to handle them:'
  },
  exportHostsJson: { zh: '备份主机到 JSON', 'zh-TW': '備份主機為 JSON', en: 'Back up hosts to JSON' },
  exportSshConfig: { zh: '导出 OpenSSH 配置', 'zh-TW': '匯出 OpenSSH 設定', en: 'Export OpenSSH config' },
  importHostsJson: { zh: '从 JSON 恢复主机', 'zh-TW': '從 JSON 還原主機', en: 'Restore hosts from JSON' },
  exportAll: { zh: '导出全部数据', 'zh-TW': '匯出全部資料', en: 'Export all data' },
  importAll: { zh: '导入全部数据', 'zh-TW': '匯入全部資料', en: 'Import all data' },
  exportLog: { zh: '导出历史日志', 'zh-TW': '匯出歷史日誌', en: 'Export history log' },
  saveSessionLog: { zh: '保存会话日志', 'zh-TW': '儲存工作階段日誌', en: 'Save session log' },
  saveTerminalBuffer: { zh: '保存终端输出', 'zh-TW': '儲存終端機輸出', en: 'Save terminal output' },
  pickDownloadDir: { zh: '选择下载到的文件夹', 'zh-TW': '選擇下載資料夾', en: 'Choose the download folder' },
  pickUploadDir: { zh: '选择要上传的文件夹', 'zh-TW': '選擇要上傳的資料夾', en: 'Choose the folder to upload' },
  pickPackDir: { zh: '选择保存打包文件的文件夹', 'zh-TW': '選擇儲存封裝檔的資料夾', en: 'Choose where to save the archive' },
  pickArchive: { zh: '选择要上传并解压的归档文件', 'zh-TW': '選擇要上傳並解壓縮的封存檔', en: 'Choose the archive to upload and extract' },
  pickEditor: { zh: '选择外部编辑器程序', 'zh-TW': '選擇外部編輯器程式', en: 'Choose the external editor' },
  pickBackupDir: { zh: '选择备份目录', 'zh-TW': '選擇備份目錄', en: 'Choose the backup folder' },
  backupDisabled: {
    zh: '自动备份未启用',
    'zh-TW': '自動備份未啟用',
    en: 'Scheduled auto-backup is turned off'
  },
  backupNoDir: {
    zh: '未选择自动备份目录',
    'zh-TW': '未選擇自動備份目錄',
    en: 'No auto-backup folder is set'
  },
  backupWriteFail: {
    zh: '写入备份失败（目录不可用或磁盘已满）',
    'zh-TW': '寫入備份失敗（目錄不可用或磁碟已滿）',
    en: 'Could not write the backup (folder unavailable or disk full)'
  },
  backupWriteFailTitle: {
    zh: '自动备份失败',
    'zh-TW': '自動備份失敗',
    en: 'Auto-backup failed'
  },
  backupWriteFailBody: {
    zh: '无法写入备份文件，请检查备份目录权限或磁盘空间',
    'zh-TW': '無法寫入備份檔，請檢查備份目錄權限或磁碟空間',
    en: 'Could not write the backup file — check folder permissions or disk space'
  },
  globalShortcutFailTitle: {
    zh: '全局快捷键未生效',
    'zh-TW': '全域快捷鍵未生效',
    en: 'Global hotkey not registered'
  },
  globalShortcutFailBody: {
    zh: '已保存的呼出快捷键无法注册（可能被占用或不合法）',
    'zh-TW': '已儲存的呼出快捷鍵無法註冊（可能已被佔用或不合法）',
    en: 'The saved show/hide hotkey could not be registered (taken or invalid)'
  },
  pickPrivateKey: { zh: '选择私钥', 'zh-TW': '選擇私鑰', en: 'Choose a private key' },
  importPrivateKey: { zh: '导入私钥', 'zh-TW': '匯入私鑰', en: 'Import a private key' },
  importKnownHosts: { zh: '导入 OpenSSH known_hosts', 'zh-TW': '匯入 OpenSSH known_hosts', en: 'Import OpenSSH known_hosts' },
  editSaveFailTitle: {
    zh: '外部编辑保存失败',
    'zh-TW': '外部編輯儲存失敗',
    en: 'External edit save failed'
  },
  editSaveFailBody: {
    zh: '无法把 {name} 写回远端',
    'zh-TW': '無法把 {name} 寫回遠端',
    en: 'Could not write {name} back to the remote host'
  },
  filterArchive: { zh: '归档文件', 'zh-TW': '封存檔', en: 'Archives' },
  filterExecutable: { zh: '程序', 'zh-TW': '程式', en: 'Programs' }
}
/* i18n-allow-end */
/** Localized dialog string for the current UI language (English fallback). */
async function dl(key: string): Promise<string> {
  const lang = resolveLang(await settings.get<LangPref>('lang'), systemLocales())
  return NL[key]?.[lang] ?? NL[key]?.en ?? key
}

async function buildTrayMenu(win: BrowserWindow): Promise<Electron.Menu> {
  const lang = resolveLang(await settings.get<LangPref>('lang'), systemLocales())
  const L = TRAY_LABELS[lang]
  return Menu.buildFromTemplate([
    {
      label: L.show,
      click: () => {
        win.show()
        win.focus()
      }
    },
    {
      label: L.hide,
      click: () => win.hide()
    },
    { type: 'separator' },
    {
      label: L.palette,
      click: () => {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        win.webContents.send(IPC.appOpenTarget, '')
      }
    },
    { type: 'separator' },
    {
      label: L.quit,
      click: () => {
        quitting = true
        app.quit()
      }
    }
  ])
}
// Tray icon at the size each platform actually shows. Windows: the .ico, so the shell
// picks the frame rendered for the current DPI (Electron's own recommendation) instead
// of shrinking the 1024px PNG. macOS: a monochrome *template* image (black + alpha only,
// 18pt canvas with an @2x file; the system tints it for the light/dark menu bar, so it must
// carry no color). Generated by build/icon-src/make_icons.py. Linux: 24px with an @2x
// representation — handing it the raw 1024px image shows it oversized or coarsely scaled.
function trayImage(): Electron.NativeImage {
  const dir = join(__dirname, '../../build')
  if (process.platform === 'win32') return nativeImage.createFromPath(join(dir, 'icon.ico'))
  if (process.platform === 'darwin') {
    // The "Template" suffix + @2x sibling is picked up by createFromPath; the explicit flag is belt and braces.
    const t = nativeImage.createFromPath(join(dir, 'trayTemplate.png'))
    if (!t.isEmpty()) t.setTemplateImage(true)
    return t
  }
  const big = nativeImage.createFromPath(join(dir, 'icon.png'))
  if (big.isEmpty()) return big
  const pt = 24
  const img = nativeImage.createEmpty()
  for (const scaleFactor of [1, 2]) {
    const px = pt * scaleFactor
    img.addRepresentation({ scaleFactor, buffer: big.resize({ width: px, height: px, quality: 'best' }).toPNG() })
  }
  return img
}
async function setupTray(win: BrowserWindow): Promise<void> {
  if (tray) return
  let image = trayImage()
  if (image.isEmpty()) image = nativeImage.createFromDataURL(BLANK_ICON.toDataURL())
  tray = new Tray(image)
  tray.setToolTip('X-SSH')
  tray.setContextMenu(await buildTrayMenu(win))
  tray.on('click', () => {
    if (win.isVisible() && win.isFocused()) win.hide()
    else {
      win.show()
      win.focus()
    }
  })
  // Re-localize the context menu right before it's shown.
  tray.on('right-click', () => void buildTrayMenu(win).then((m) => tray?.setContextMenu(m)))
}

// ---- Launch targets (CLI `-c user@host` / `x-ssh://` URL) ----
// A connection spec the user passed at launch, handed to the renderer once its
// window is up (or immediately, if a target arrives after startup via the
// single-instance handler). The main side only parses-plausible targets out of
// the command line / URL; the renderer re-parses & opens the connection.
const pendingTargets: string[] = []
/** True once the current window has been created and the initial targets sent. */
let launchTargetFetchDone = false
/** The active window's webContents, used to push late-arriving targets. */
let targetSender: Electron.WebContents | null = null
/** Pending last-pushes of external-edit saves (window close / crash teardown); will-quit awaits them all. */
const pendingEditFlushes = new Set<Promise<void>>()

/** A remote file name used as a path segment under the staging temp dir. Windows
 *  gets the full reserved-name / ADS rules; on POSIX a backslash is an ordinary
 *  character and stays legal (remote names may contain it). */
function isSafeStagedName(name: unknown): boolean {
  if (typeof name !== 'string' || !name) return false
  if (process.platform === 'win32') return isSafeEntryName(name).ok
  return name !== '.' && name !== '..' && basename(name) === name && !name.includes('\0')
}

// macOS delivers protocol URLs via open-url, and emits it BEFORE 'ready' on a
// cold launch — the listener must exist at module scope or that first URL is
// lost (registering it inside whenReady() missed it).
app.on('open-url', (_e, url) => {
  const t = targetFromUrl(url)
  if (t) pushLaunchTarget(t)
})

/** Hand a resolved target to the renderer (queued until the window is up). */
function pushLaunchTarget(target: string): void {
  if (launchTargetFetchDone && targetSender && !targetSender.isDestroyed()) {
    targetSender.send(IPC.appOpenTarget, target)
  } else {
    pendingTargets.push(target)
  }
}

/** Flushes queued launch targets to the renderer once a window can receive them. */
function flushLaunchTargets(win: BrowserWindow): void {
  launchTargetFetchDone = true
  const targets = pendingTargets.splice(0)
  for (const t of targets) {
    if (!win.isDestroyed()) win.webContents.send(IPC.appOpenTarget, t)
  }
}

// Drag-out to the desktop was retired in 0.6.36 (every file has a hover
// download button, every folder an inline action, and Chromium can only be
// handed a file that already exists on local disk — so a big item could never
// be a single gesture). Its staging cache, `sftp:startDrag` and
// `sftp:prefetchDrag` channels went with it: an IPC surface that accepts an
// arbitrary session id plus remote paths and writes them to temp, with nothing
// in the app left to call it, is only ever attack surface. Re-enabling drag-out
// means restoring them from git (see HANDOVER M3.192 §三 for the five-round
// post-mortem, and M3.195 for why downloadTree's directory branch survived).

// Temp dirs this app creates for staging remote files (see sweepTempDirs).
const TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000

// A 1x1 transparent PNG. Only left as the tray's fallback if the real icon
// resource is missing (it used to double as the native drag cursor, which went
// out with drag-out).
const BLANK_ICON = nativeImage.createFromDataURL(
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
)

// Temp dirs we create under the OS temp dir for drag-out / edit / open-with.
// Those that have no timer (or whose timer didn't fire before the app closed)
// are swept on startup so they can't accumulate disk garbage across restarts.
const TMP_PREFIXES = ['xssh-drag-', 'xssh-edit-', 'xssh-open-']
async function sweepTempDirs(): Promise<void> {
  const base = tmpdir()
  try {
    const names = await readdir(base)
    const now = Date.now()
    await Promise.all(
      names
        .filter((n) => TMP_PREFIXES.some((p) => n.startsWith(p)))
        // Age-gated, which the original unconditional `rm` was not: a second
        // instance of this app (no single-instance lock existed) starting
        // while an external editor still has one of these open would delete
        // the live staging directory out from under the first instance. A
        // directory whose mtime moves is being used; one untouched for
        // TEMP_MAX_AGE_MS is garbage. (The check lives here rather than in a
        // second .filter() because Array.filter never awaits a predicate — an
        // async one returns a truthy Promise and would keep every entry.)
        .map(async (n) => {
          const p = join(base, n)
          try {
            const st = await stat(p)
            if (now - Math.max(st.mtimeMs, st.birthtimeMs) < TEMP_MAX_AGE_MS) return
            await rm(p, { recursive: true, force: true })
          } catch {
            /* unreadable right now — leave it for the next start */
          }
        })
    )
  } catch {
    /* temp dir unreadable — nothing we can do */
  }
}

interface SavedBounds {
  width: number
  height: number
  maximized?: boolean
  /** Top-left of the restored (non-maximised) window, in screen coordinates. */
  x?: number
  y?: number
  /** Display the window was last on — lets us reopen on the same monitor even
   *  if the saved coordinates no longer land there (resolution change, monitor
   *  reordered, unplugged and plugged back in). */
  displayId?: number
}

/** True for plain web URLs — the only thing we hand to the OS to open. */
function isWebUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol
    return p === 'http:' || p === 'https:'
  } catch {
    return false
  }
}

/**
 * Before a download-to-folder overwrites existing local files, ask once. Returns
 * true to proceed (nothing exists, or the user confirms), false to cancel.
 * Only existing regular files trigger (a target folder merges its children, so
 * it isn't a destructive overwrite and shouldn't prompt).
 */
/** Shape check for the renderer-supplied download list. `name` must be one
 *  path segment: the overwrite probe stats `join(dir, name)`, so a `../x` name
 *  would reach outside the granted directory before downloadJob rejects it. */
function validDownloadItems(items: unknown): items is { path: string; name: string; isDir: boolean }[] {
  return (
    Array.isArray(items) &&
    items.every(
      (it) =>
        !!it &&
        typeof it === 'object' &&
        typeof (it as { path?: unknown }).path === 'string' &&
        typeof (it as { name?: unknown }).name === 'string' &&
        isSafeEntryName((it as { name: string }).name).ok
    )
  )
}

async function confirmOverwriteLocal(targets: string[]): Promise<boolean> {
  const existing = (await Promise.all(
    targets.map((p) =>
      stat(p)
        .then((s) => (s.isDirectory() ? null : p))
        .catch((e) => {
          // Only a genuinely absent file is "nothing to overwrite". Any other
          // error (EACCES/EPERM on a locked file) means it exists but we can't
          // stat it — treat it as existing so the prompt still fires.
          return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : p
        })
    )
  )).filter((p): p is string => !!p)
  if (!existing.length) return true
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: [await dl('overwrite'), await dl('cancel')],
    defaultId: 1,
    cancelId: 1,
    message: await dl('overwriteLocalMsg'),
    detail: existing.map((p) => basename(p)).join(', ')
  })
  return response === 0
}

async function notifyEnabled(): Promise<boolean> {
  return (await settings.get<boolean>('notifications')) !== false
}

/**
 * Asks how to handle an upload whose top-level files already exist at remoteDir.
 * Returns the policy, or 'cancel'. When nothing conflicts (or a policy was given
 * explicitly) it returns 'overwrite' without prompting.
 */
async function resolveUploadOverwrite(
  sessionId: string,
  remoteDir: string,
  names: string[],
  overwrite?: UploadOverwrite
): Promise<UploadOverwrite | 'cancel'> {
  if (overwrite) return overwrite
  if (!names.length) return 'overwrite'
  let conflicts: string[]
  try {
    conflicts = await requireSshManager().remoteConflicts(sessionId, remoteDir, names)
  } catch {
    // The conflict check failed (dir unreadable / link dropped). Fail closed:
    // treating it as "nothing conflicts" would overwrite remote files the user
    // was never asked about.
    return 'cancel'
  }
  if (!conflicts.length) return 'overwrite'
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: [await dl('overwrite'), await dl('skip'), await dl('keepBoth'), await dl('cancel')],
    defaultId: 0,
    cancelId: 3,
    message: await dl('overwriteRemoteMsg'),
    detail: conflicts.join(', ')
  })
  if (response === 0) return 'overwrite'
  if (response === 1) return 'skip'
  if (response === 2) return 'keep'
  return 'cancel'
}

async function notifySoundEnabled(): Promise<boolean> {
  return (await settings.get<boolean>('notifySound')) === true
}

/** Default per-transfer byte-rate cap (bytes/sec) from the user setting, or 0
 *  for unlimited. Applied to every new transfer job unless overridden per-job. */
async function defaultTransferRate(): Promise<number> {
  const kbps = await settings.get<number>('transferRateKbps')
  return typeof kbps === 'number' && kbps > 0 ? Math.round(kbps * 1024) : 0
}

async function verifyChecksumsEnabled(): Promise<boolean> {
  return (await settings.get<boolean>('verifyChecksums')) === true
}

function notify(title: string, body: string, sound = false): void {
  if (Notification.isSupported()) {
    const n = new Notification({
      title,
      body,
      silent: !sound,
      // Keep a toast visible long enough to be read, and let the action center
      // manage it like any other app toast.
      timeoutType: 'default'
    })
    // Clicking the toast brings the app forward — otherwise it's a dead-end.
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
      }
    })
    n.show()
  }
  // When the main window is hidden/minimized to the tray (or in the background),
  // also pop a balloon off the tray icon so the event isn't missed (Windows).
  const hidden =
    !mainWindow ||
    mainWindow.isDestroyed() ||
    (mainWindow.isMinimized() ? true : !mainWindow.isVisible())
  if (hidden && tray && process.platform === 'win32') {
    try {
      tray.displayBalloon({ title, content: body, iconType: 'info' })
    } catch {
      /* balloon unsupported (old Windows) — the system notification above covers it */
    }
  }
}

// ---- Scheduled automatic backups ----
// Writes a full data snapshot (hosts+secrets+snippets+snapshots+known hosts)
// to a chosen directory on a timer, so a deleted profile is never unrecoverable.
// Controlled by settings keys: autoBackup (bool), autoBackupDir (string),
// autoBackupEveryHours (number).
let backupTimer: NodeJS.Timeout | null = null

async function buildBackupPayload(): Promise<string> {
  await knownHosts.load()
  // 读不出来的 known_hosts 不能当成空的写进备份:恢复时会把信任过的指纹全清掉。
  if (knownHosts.status().loadFailed) throw new Error('known-hosts-unreadable')
  return JSON.stringify(
    {
      app: 'x-ssh',
      version: 2,
      exportedAt: new Date().toISOString(),
      hosts: JSON.parse(await store.exportJson()),
      snippets: (await settings.get<Snippet[]>('snippets')) ?? [],
      snapshots: (await settings.get<unknown[]>('snapshots')) ?? [],
      transferHistory: (await settings.get<unknown[]>('sftpTransferHistory')) ?? [],
      knownHosts: await knownHosts.list()
    },
    null,
    2
  )
}

export type AutoBackupResult =
  | { ok: true }
  | { ok: false; reason: 'disabled' | 'no-dir' | 'locked' | 'write' }

export async function writeAutoBackupSync(manual = false): Promise<AutoBackupResult> {
  const enabled = (await settings.get<boolean>('autoBackup')) === true
  // 手动「立即备份」不要求打开定时开关,只要目录已配置(调用方已检查)。
  if (!manual && !enabled) return { ok: false, reason: 'disabled' }
  const dir = await settings.get<string>('autoBackupDir')
  if (!dir) return { ok: false, reason: 'no-dir' }
  // A backup is plaintext by design (it must be restorable on another machine),
  // so it must never run while the app is locked — that is exactly when nobody
  // is watching where it lands.
  if (store.isLocked) return { ok: false, reason: 'locked' }
  try {
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const target = join(dir, `x-ssh-backup-${stamp}.json`)
    await writeFileAtomic(target, await buildBackupPayload())
    return { ok: true }
  } catch (e) {
    // Distinguish a lock that raced the check above from a real write failure.
    return { ok: false, reason: (e as Error)?.message === 'app-locked' ? 'locked' : 'write' }
  }
}

async function scheduleAutoBackup(): Promise<void> {
  if (backupTimer) clearInterval(backupTimer)
  backupTimer = null
  const enabled = (await settings.get<boolean>('autoBackup')) === true
  if (!enabled) return
  const hours = Math.max(1, (await settings.get<number>('autoBackupEveryHours')) || 24)
  // A concurrent reschedule can install its timer while we awaited the two
  // settings reads; clear it before assigning so no interval is orphaned.
  if (backupTimer) {
    clearInterval(backupTimer)
    backupTimer = null
  }
  backupTimer = setInterval(() => {
    void (async () => {
      const r = await writeAutoBackupSync()
      if (r.ok || r.reason !== 'write') return
      if (await notifyEnabled()) {
        notify(await dl('backupWriteFailTitle'), await dl('backupWriteFailBody'))
      }
    })()
  }, hours * 60 * 60 * 1000)
  backupTimer.unref?.()
}

// ---- Connection audit log ----
interface ConnLogEntry {
  at: number
  event: 'connect' | 'disconnect' | 'error' | 'transfer' | 'forward'
  host: string
  port: number
  username: string
  /** Free-form detail (transfer name/direction, forward rule…). */
  detail?: string
  /** Byte count for transfer events. */
  bytes?: number
}
async function pushConnLog(e: ConnLogEntry): Promise<void> {
  // One queued read-modify-write: two audit events in quick succession used to
  // read the same list and each write `[e, ...old]`, dropping the other's entry.
  await settings.update<ConnLogEntry[]>('connectionLog', (cur) => [e, ...(cur ?? [])].slice(0, 200))
}

/** Global timing defaults with any per-host override applied. */
async function hostConnectTiming(h: Host): Promise<{ keepaliveMs: number; readyTimeoutMs: number }> {
  const ka = await settings.get<number>('keepaliveSec')
  const ct = await settings.get<number>('connectTimeoutSec')
  const fallbackKa = typeof ka === 'number' && ka >= 0 ? ka * 1000 : 20_000
  const fallbackCt = typeof ct === 'number' && ct > 0 ? ct * 1000 : 20_000
  return {
    keepaliveMs: resolveKeepaliveMs(h, fallbackKa),
    readyTimeoutMs: resolveConnectTimeoutMs(h, fallbackCt)
  }
}

// ---- One-shot multi-host operations (publish / revoke a key) ----
// Connects to each saved host with its own credentials, runs `fn` on a
// one-shot session, tears that session down, and collects per-host results.
async function withTempHosts(
  hostIds: string[],
  fn: (sessionId: string, host: Host) => Promise<void>
): Promise<{ host: string; ok: boolean; error?: string }[]> {
  const results: { host: string; ok: boolean; error?: string }[] = []
  for (const [index, hostId] of hostIds.entries()) {
    const h = (await store.list()).find((x) => x.id === hostId)
    const hostLabel = h ? `${h.username}@${h.host}${h.port && h.port !== 22 ? `:${h.port}` : ''}` : hostId
    if (!h) {
      results.push({ host: hostLabel, ok: false, error: 'host-missing' })
      continue
    }
    const params: ConnectParams = {
      host: h.host,
      port: h.port,
      username: h.username,
      auth: h.auth,
      keyPath: h.keyPath,
      hostId: h.id,
      agentForward: h.agentForward,
      x11Forward: h.x11Forward,
      ...(await hostConnectTiming(h))
    }
    try {
      if (store.isLocked && !params.password && !params.passphrase) {
        results.push({ host: hostLabel, ok: false, error: 'app-locked' })
        continue
      }
      if (h.auth === 'password' && !params.password) params.password = await store.getPassword(h.id)
      if (h.auth === 'key' && !params.passphrase) params.passphrase = await store.getPassphrase(h.id)
      if (h.portForwards?.length) params.portForwards = h.portForwards
      if (h.proxy) {
        params.proxy = h.proxy
        // list() strips the vault-held proxy password (same as sshConnect):
        // without it a host behind an authenticated proxy fails the handshake.
        if (!params.proxy.password) params.proxy.password = await store.getProxyPassword(h.id)
      }
      params.multiplex = (await settings.get<boolean>('connectionMultiplex')) === true
      if (h.jumpHostId) {
        const jh = (await store.list()).find((x) => x.id === h.jumpHostId)
        // A deleted jump host must not silently turn into a direct connection:
        // the batch path (publish / revoke) would then reach the target from
        // the wrong network position without a word.
        if (!jh) {
          results.push({
            host: hostLabel,
            ok: false,
            error: 'jump-missing'
          })
          continue
        }
        const jump: JumpConfig = {
          host: jh.host,
          port: jh.port,
          username: jh.username,
          auth: jh.auth,
          keyPath: jh.keyPath,
          ...(await hostConnectTiming(jh))
        }
        if (jh.auth === 'password') jump.password = store.isLocked ? undefined : await store.getPassword(jh.id)
        if (jh.auth === 'key') jump.passphrase = store.isLocked ? undefined : await store.getPassphrase(jh.id)
        // Same fail-closed checks the interactive connect path makes: without
        // them the hop fails deep in the handshake (or throws late as a missing
        // key file) and the per-host result says nothing actionable. This is a
        // batch loop, so record the failure against this host and move on.
        if (jh.auth === 'password' && !jump.password) {
          results.push({
            host: hostLabel,
            ok: false,
            error: 'jump-needs-password'
          })
          continue
        }
        if (jh.auth === 'key' && !jh.keyPath) {
          results.push({
            host: hostLabel,
            ok: false,
            error: 'jump-needs-key'
          })
          continue
        }
        params.jump = jump
      }
      {
        // Batch path: tell the user which of N hosts this prompt is for, so a
        // run of identical Hello dialogs doesn't look like a stuck loop.
        const gate = await gateKeyConnect(userVerify, params, {
          lang: uiLang,
          nth: index + 1,
          total: hostIds.length
        })
        if (!gate.proceed) {
          results.push({ host: hostLabel, ok: false, error: gate.result.code ?? 'userVerifyFailed' })
          continue
        }
      }
      const r = await requireSshManager().connect(params)
      if (!r.ok || !r.sessionId) {
        results.push({ host: hostLabel, ok: false, error: r.error ?? 'connect-failed' })
        continue
      }
      const sid = r.sessionId
      try {
        await fn(sid, h)
        results.push({ host: hostLabel, ok: true })
      } finally {
        try {
          requireSshManager().disconnect(sid)
        } catch {
          /* ignore */
        }
      }
    } catch (e) {
      results.push({ host: hostLabel, ok: false, error: friendlyError((e as Error).message) })
    }
  }
  return results
}

// ---- Command snippets (stored in settings.json under 'snippets') ----
async function listSnippets(): Promise<Snippet[]> {
  return (await settings.get<Snippet[]>('snippets')) ?? []
}
async function saveSnippet(snippet: Snippet): Promise<Snippet[]> {
  const clean: Snippet = {
    id: snippet.id,
    title: snippet.title,
    text: snippet.text,
    confirm: snippet.confirm,
    ...(snippet.group ? { group: snippet.group } : {}),
    ...(snippet.defaultVars && Object.keys(snippet.defaultVars).length ? { defaultVars: snippet.defaultVars } : {}),
    ...(snippet.hostId ? { hostId: snippet.hostId } : {})
  }
  // Read-modify-write inside the settings write queue: two overlapping saves
  // used to read the same old list and drop one of the changes.
  let result: Snippet[] = []
  await settings.update<Snippet[]>('snippets', (cur) => {
    const all = [...(cur ?? [])]
    const i = all.findIndex((s) => s.id === snippet.id)
    if (i >= 0) all[i] = clean
    else all.unshift(clean)
    result = all
    return all
  })
  return result
}
async function deleteSnippet(id: string): Promise<Snippet[]> {
  let result: Snippet[] = []
  await settings.update<Snippet[]>('snippets', (cur) => {
    const all = (cur ?? []).filter((s) => s.id !== id)
    result = all
    return all
  })
  return result
}

// ---- OpenSSH ~/.ssh/config import ----
/** Imports hosts from the user's OpenSSH config, skipping ones already present. */
async function importSshConfig(): Promise<{
  ok: boolean
  count: number
  /** Host blocks found (Include expanded) — lets the UI explain a zero result. */
  parsed?: number
  /** Blocks already present, which is the common reason for "imported 0". */
  skipped?: number
  error?: string
}> {
  const cfgPath = join(homedir(), '.ssh', 'config')
  let raw: string
  try {
    raw = await readFile(cfgPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, count: 0, error: 'ssh-config-missing' }
    }
    return { ok: false, count: 0, error: friendlyError((e as Error).message) }
  }
  // `Include config.d/*` is the layout ssh recommends; without this, hosts
  // living in included files silently failed to import.
  raw = await expandIncludes(raw, dirname(cfgPath))
  const parsed = parseSshConfig(raw, homedir())
  // Keyed by ALIAS, not address: two aliases for the same machine are two
  // legitimate entries (one may route through a bastion), and deduping on the
  // address silently dropped the second one along with its ProxyJump.
  const before = await store.list()
  const existing = new Set(before.map((h) => `${h.label}:${h.port}:${h.username}`))
  // Every Host block, by alias, so a `ProxyJump bastion` can be resolved to the
  // block it actually names instead of being treated as a hostname.
  const byAlias = new Map(parsed.map((c) => [c.host, c]))
  /** alias → saved host id, filled as blocks are imported. */
  const savedByAlias = new Map<string, string>()

  let count = 0
  const pendingJump: { hostId: string; spec: string }[] = []
  for (const c of parsed) {
    const user = c.user || 'root'
    const port = c.port || 22
    const key = `${c.host}:${port}:${user}`
    if (existing.has(key)) {
      // Already imported before: remember its id so a jump can point at it.
      const prev = before.find(
        (h) => h.label === c.host && (h.port || 22) === port && h.username === user
      )
      if (prev) savedByAlias.set(c.host, prev.id)
      continue
    }
    const host: Host = {
      id: `host-import-${Date.now()}-${count}`,
      label: c.host,
      host: c.hostname || c.host,
      port,
      username: user,
      auth: c.identityFile ? 'key' : 'password',
      keyPath: c.identityFile,
      group: 'OpenSSH',
      agentForward: c.agentForward || undefined,
      x11Forward: c.x11Forward || undefined,
      keepaliveSec: c.keepaliveSec,
      connectTimeoutSec: c.connectTimeoutSec,
      portForwards: c.forwards?.length ? c.forwards : undefined
    }
    await store.save(host)
    savedByAlias.set(c.host, host.id)
    existing.add(key)
    count++
    if (c.proxyJump) pendingJump.push({ hostId: host.id, spec: c.proxyJump })
  }

  // Second pass: `ProxyJump` may name a block that appears later in the file,
  // so jumps are resolved once every host has an id.
  let jumpCounter = 0
  for (const { hostId, spec } of pendingJump) {
    const jid = await resolveJump(spec, byAlias, savedByAlias, () => jumpCounter++)
    if (!jid) continue
    const target = (await store.list()).find((h) => h.id === hostId)
    if (target) await store.save({ ...target, jumpHostId: jid })
  }
  return { ok: true, count, parsed: parsed.length, skipped: Math.max(0, parsed.length - count) }
}

/**
 * Resolves a `ProxyJump` spec to a saved host id.
 *
 * The spec names a *config alias*, but the imported Host stores the address in
 * `host` and the alias in `label` — comparing the two never matched, so every
 * jump silently became a bogus host literally named after the alias. Now the
 * alias is looked up in the parsed blocks first, and the jump host is created
 * from that block's real address/user/port.
 */
async function resolveJump(
  spec: string,
  byAlias: Map<string, SshConfigHost>,
  savedByAlias: Map<string, string>,
  nextId: () => number
): Promise<string | undefined> {
  const jm = /^(?:([^@]+)@)?([^:]+)(?::(\d+))?$/.exec(spec.trim())
  if (!jm) return undefined
  const name = jm[2]
  // `ProxyJump none` means "do not use a jump host at all".
  if (/^none$/i.test(name)) return undefined

  // 1) The alias is one of the blocks we just imported (or had already).
  const alreadySaved = savedByAlias.get(name)
  if (alreadySaved) return alreadySaved
  const ref = byAlias.get(name)
  const address = ref?.hostname || name
  const port = Number(jm[3]) || ref?.port || 22
  const user = jm[1] || ref?.user || 'root'

  // 2) A host for that address is already on file.
  const found = (await store.list()).find(
    (h) => h.host === address && (h.port || 22) === port && h.group === 'OpenSSH'
  )
  if (found) return found.id

  // 3) Nothing matches: a bare hostname in ProxyJump. Create it, using the
  //    referenced block's identity so it is actually connectable.
  const jump: Host = {
    id: `host-jump-${Date.now()}-${nextId()}`,
    label: ref?.host || name,
    host: address,
    port,
    username: user,
    auth: ref?.identityFile ? 'key' : 'password',
    keyPath: ref?.identityFile,
    group: 'OpenSSH'
  }
  await store.save(jump)
  return jump.id
}

/** Reads the connected host's OS (read-only, own exec channel — never the
 *  user's shell) and stores it for the host card's icon. Best effort: a
 *  non-POSIX shell or a slow server just leaves the card icon as it was. */
async function detectHostOs(hostId: string, sessionId: string | undefined, at?: { host: string; port?: number }): Promise<void> {
  if (!sessionId || !sshManager) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const out = await Promise.race([
      sshManager.execCommand(sessionId, OS_PROBE_COMMAND, 7500),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), 8000)
      })
    ])
    const os = parseOsProbe(out)
    if (os && (await store.setOs(hostId, os, at))) notifyHostsChanged()
  } catch {
    /* leave the icon as it was */
  } finally {
    clearTimeout(timer)
  }
}

function notifyHostsChanged(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(IPC.hostsChanged)
  }
}

/** Best-effort: traditional PEM marks ENCRYPTED; OpenSSH v1 encrypted keys name bcrypt. */
function keyLikelyEncrypted(buf: Buffer): boolean {
  const s = buf.toString('utf8', 0, Math.min(buf.length, 8192))
  if (/ENCRYPTED/i.test(s)) return true
  if (/openssh-key-v1/i.test(s) && /\bbcrypt\b/i.test(s)) return true
  return false
}

/** A saved host's jump hop, with its saved secret; null when it can't be used
 *  unattended (missing, or a password hop with no saved password). */
async function quietJumpConfig(jumpId: string): Promise<JumpConfig | null> {
  const jh = (await store.list()).find((x) => x.id === jumpId)
  if (!jh) return null
  const jump: JumpConfig = {
    host: jh.host,
    port: jh.port,
    username: jh.username,
    auth: jh.auth,
    keyPath: jh.keyPath,
    ...(await hostConnectTiming(jh))
  }
  if (jh.auth === 'password') {
    jump.password = await store.getPassword(jh.id)
    if (!jump.password) return null
  }
  if (jh.auth === 'key') {
    // A key hop with no key file can't be used unattended: it would throw
    // 「未选择私钥文件」 deep in the handshake and mark the address failed.
    if (!jh.keyPath) return null
    jump.passphrase = await store.getPassphrase(jh.id)
    if (!jump.passphrase && jh.keyPath) {
      try {
        const buf = await readFile(jh.keyPath)
        if (keyLikelyEncrypted(buf)) return null
      } catch {
        return null
      }
    }
  }
  return jump
}

/** Connect params for an unattended login with the host's saved credentials;
 *  null when there's nothing to log in with (password auth, none saved). */
async function quietParams(h: Host): Promise<ConnectParams | null> {
  const p: ConnectParams = {
    host: h.host,
    port: h.port,
    username: h.username,
    auth: h.auth,
    keyPath: h.keyPath,
    hostId: h.id,
    ...(await hostConnectTiming(h))
  }
  if (h.auth === 'password') {
    p.password = await store.getPassword(h.id)
    if (!p.password) return null
  }
  if (h.auth === 'key') {
    if (!h.keyPath) return null
    p.passphrase = await store.getPassphrase(h.id)
    if (!p.passphrase) {
      try {
        const buf = await readFile(h.keyPath)
        if (keyLikelyEncrypted(buf)) return null
      } catch {
        return null
      }
    }
  }
  if (h.jumpHostId) {
    const jump = await quietJumpConfig(h.jumpHostId)
    if (!jump) return null
    p.jump = jump
  } else if (h.proxy) {
    p.proxy = h.proxy
    // list() strips the vault-held proxy password; without it the quiet probe
    // fails the proxy handshake and the host never gets an OS icon.
    if (!p.proxy.password) p.proxy.password = await store.getProxyPassword(h.id)
  }
  return p
}

/** Hosts that were connected before the OS icons existed (or never since)
 *  have no OS on record, so their cards showed the generic glyph while the
 *  rest had logos. Fill them in with a quiet read-only login using the saved
 *  credentials (SshManager.quietExec: no terminal, host key must already be on
 *  record). Two at a time, each address at most once per run; skipped while
 *  locked or when turned off in 设置 → 连接. */
const osTried = new Set<string>()
let osDetectBusy = false
/** Addresses whose background login was refused (wrong saved password) or
 *  whose shell couldn't answer: not retried for a week, so a stale password
 *  doesn't cost one failed login per launch. Kept in settings (main only). */
const OS_BACKOFF_MS = 7 * 24 * 3600_000
async function detectMissingOs(onlineIds: string[]): Promise<void> {
  if (!sshManager || store.isLocked || osDetectBusy || !onlineIds.length) return
  // Claimed before the first await: a second probe finishing meanwhile must
  // not start a parallel run over the same hosts.
  osDetectBusy = true
  try {
    if ((await settings.get<boolean>('autoDetectOs')) === false) return
    const failed = (await settings.get<Record<string, number>>('osDetectFailed')) ?? {}
    const online = new Set(onlineIds)
    const addr = (h: Host): string => `${h.host}:${h.port || 22}`
    const key = (h: Host): string => `${h.id}|${addr(h)}`
    const now = Date.now()
    const todo = (await store.list()).filter(
      (h) => !h.os && online.has(h.id) && !osTried.has(key(h)) && !(now - (failed[addr(h)] ?? 0) < OS_BACKOFF_MS)
    )
    let next = 0
    const markFailed = async (h: Host): Promise<void> => {
      failed[addr(h)] = Date.now()
      await settings.set('osDetectFailed', failed).catch(() => undefined)
    }
    const worker = async (): Promise<void> => {
      while (next < todo.length) {
        if (store.isLocked || !sshManager) return
        if ((await settings.get<boolean>('autoDetectOs')) === false) return
        const h = todo[next++]
        const log = (event: 'connect' | 'error'): void => {
          void pushConnLog({ at: Date.now(), event, host: h.host, port: h.port, username: h.username, detail: 'os-detect' }).catch(() => undefined)
        }
        try {
          const params = await quietParams(h)
          if (!params) continue // nothing to log in with (yet): try again once there is
          if (await userVerifyBlocksQuiet(userVerify)) continue
          osTried.add(key(h))
          const out = await sshManager.quietExec(params, OS_PROBE_COMMAND)
          log('connect')
          const os = parseOsProbe(out)
          if (!os) await markFailed(h)
          else if (await store.setOs(h.id, os, { host: h.host, port: h.port })) notifyHostsChanged()
        } catch (e) {
          if (!osTried.has(key(h))) continue // failed before any login (params)
          log('error')
          // A refused login backs off; timeouts / drops just wait for the next run.
          if ((e as { level?: string })?.level === 'client-authentication') await markFailed(h)
        }
      }
    }
    await Promise.all([worker(), worker()])
  } finally {
    osDetectBusy = false
  }
}

/** Pins Chromium's native theme to the user's appearance choice: the Windows
 *  title bar, native menus and scrollbars follow it (a light app under a dark
 *  OS no longer keeps a black title bar). 'system' / unset tracks the OS. */
function applyThemeSource(pref: unknown): void {
  nativeTheme.themeSource = pref === 'light' || pref === 'dark' ? pref : 'system'
}

/** Reads the handful of preferences the renderer needs before its first paint. */
async function readUiPrefs(): Promise<UiPrefs> {
  const [theme, fontSize, zoom, sftpShowHidden, sftpWidth, lang, sidebarCollapsed, sidebarWidth, termSidebarHidden, hostsSort] =
    await Promise.all([
      settings.get<ThemePref>('theme'),
      settings.get<number>('fontSize'),
      settings.get<number>('zoom'),
      settings.get<boolean>('sftpShowHidden'),
      settings.get<number>('sftpWidth'),
      settings.get<UiPrefs['lang']>('lang'),
      settings.get<boolean>('sidebarCollapsed'),
      settings.get<number>('sidebarWidth'),
      settings.get<boolean>('termSidebarHidden'),
      settings.get<string>('hostsSort')
    ])
  return {
    theme,
    fontSize,
    zoom,
    sftpShowHidden,
    sftpWidth,
    lang,
    systemLocales: systemLocales(),
    sidebarCollapsed,
    sidebarWidth,
    termSidebarHidden,
    hostsSort
  }
}

function createWindow(saved?: SavedBounds, prefs: UiPrefs = {}): void {
  // Where the window opens.
  //
  // It used to be "whichever display the mouse pointer is on", centred there,
  // with the position never saved. That reads as a feature (a second monitor
  // gets the window) but in practice the window jumped to a secondary display
  // whenever the pointer happened to rest there — with no way to tell the app
  // which screen it belongs on, because the position was never remembered.
  //
  // Now: reopen where the window was last closed, on the display it was on.
  // The pointer only decides for a first run, when there is nothing saved yet.
  const target = pickWindowPlacement(saved, {
    displays: screen.getAllDisplays().map((d) => ({ id: d.id, workArea: d.workArea })),
    primaryId: screen.getPrimaryDisplay().id,
    cursor: screen.getCursorScreenPoint()
  })
  const { x: dx, y: dy, width: sw, height: sh } = target.workArea
  // A saved size is only used when it is large enough to be usable; below that
  // it is as if there were none. Narrowed here so the rest of the function can
  // use `restore` directly instead of asserting the same thing three times.
  const restore = saved && saved.width >= 680 && saved.height >= 440 ? saved : undefined
  // Whatever the source, the size is clamped to that display's work area: one
  // saved on a larger monitor (or before a scaling change) would otherwise
  // centre half off-screen, putting the title bar out of reach above the top
  // edge. The 1440/920 cap shapes only the first-run default — a size the user
  // picked themselves comes back as-is.
  // reqW/reqH: what we asked the OS for, kept for persistBounds() below.
  const reqW = Math.min(restore ? restore.width : Math.min(1440, Math.round(sw * 0.66)), sw)
  const reqH = Math.min(restore ? restore.height : Math.min(920, Math.round(sh * 0.8)), sh)
  // reqX/reqY: the top-left we asked for, kept for persistBounds() so the
  // fractional-scale rounding above can be recognised on x/y too.
  const reqX = target.x ?? dx + Math.round((sw - reqW) / 2)
  const reqY = target.y ?? dy + Math.round((sh - reqH) / 2)
  const win = new BrowserWindow({
    width: reqW,
    height: reqH,
    // On a first run, centre by hand rather than with `center: true`, which
    // would ignore the display we chose and use the primary one. When a
    // position was saved it is used verbatim — already validated against the
    // live display layout by pickWindowPlacement.
    x: reqX,
    y: reqY,
    minWidth: 680,
    minHeight: 440,
    show: false,
    autoHideMenuBar: true,
    icon: join(__dirname, '../../build/icon.ico'),
    // The first frame, before the renderer paints: match the theme it will use
    // (themeSource is already pinned to the saved choice) so a light-theme
    // launch doesn't flash dark. Same colors as --bg in styles/global.css.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#f7f8fa',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : process.platform === 'win32' ? 'hidden' : 'default',
    // Windows: no separate OS title bar — the tab bar is the title bar, and only
    // the system's min / max / close buttons are drawn over its right end.
    ...(process.platform === 'win32' ? { titleBarOverlay: windowOverlay() } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Hand the renderer its startup preferences as a launch argument: the
      // preload can read them synchronously, before any app code runs.
      additionalArguments: [`${PREFS_ARG}${JSON.stringify(prefs)}`]
    }
  })

  if (restore?.maximized) win.maximize()
  mainWindow = win
  if (process.platform === 'win32') {
    // The caption buttons follow the theme (the overlay's colours are ours to set).
    const syncOverlay = (): void => {
      if (!win.isDestroyed()) win.setTitleBarOverlay(windowOverlay())
    }
    nativeTheme.on('updated', syncOverlay)
    win.once('closed', () => nativeTheme.removeListener('updated', syncOverlay))
  }
  if (process.platform === 'darwin') {
    // Entering or leaving full screen can hand the traffic lights back to the
    // OS default, so push our position again after every transition, using the
    // zoom factor last reported by the renderer. (No push needed at creation:
    // the preload reports the startup zoom over IPC, which lands in the
    // windowZoom handler below.)
    const pushLights = (): void => setMacLights(win, overlayFactor)
    win.on('enter-full-screen', pushLights)
    win.on('leave-full-screen', pushLights)
  }

  // Dragging a URL onto the window navigates by default, and the newly loaded
  // page still gets `window.api` (the preload runs again). Refuse anything that
  // is not our own bundle, and never attach a <webview>.
  win.webContents.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) e.preventDefault()
  })
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())

  // Remember the size (debounced) so it restores next launch. Position is
  // deliberately not saved: the window always opens centered.
  let saveTimer: NodeJS.Timeout | null = null
  const persistBounds = (): void => {
    // 退出时会等设置写完(见 will-quit)才真正结束进程 —— 这段时间里窗口已经销毁,
    // 迟到的缩放防抖回调再读 bounds 会抛「Object has been destroyed」,主进程弹错误框。
    if (win.isDestroyed()) return
    // getNormalBounds() ignores the maximised state, which is exactly what we
    // want for both size and position: restoring a maximised window must reuse
    // the size it had before, not the full work area.
    const b = win.getNormalBounds()
    // On a fractional-scale display the OS hands back a slightly larger rect
    // than we asked for (measured +3w/+2h at 175%). Storing that verbatim grew
    // the window a few px on every single launch, so treat a difference within
    // rounding noise as "unchanged" and keep our own figure; a real resize is
    // always larger than that and passes through. Same reasoning for x/y, where
    // the OS may shave a pixel off a work-area edge.
    const near = (actual: number, asked: number): number =>
      Math.abs(actual - asked) <= 8 ? asked : actual
    const width = near(b.width, reqW)
    const height = near(b.height, reqH)
    const displays = screen.getAllDisplays().map((d) => ({ id: d.id, workArea: d.workArea }))
    void settings
      .set('windowBounds', {
        width,
        height,
        maximized: win.isMaximized(),
        x: near(b.x, reqX),
        y: near(b.y, reqY),
        displayId: displayIdForBounds(displays, screen.getPrimaryDisplay().id, b)
      })
      .catch(() => undefined)
  }
  const schedulePersist = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(persistBounds, 400)
  }
  win.on('resize', schedulePersist)
  win.on('close', () => {
    // 关窗时立刻存一次,别让还没到点的防抖回调在窗口销毁后再跑。
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    persistBounds()
  })

  win.on('ready-to-show', () => win.show())

  // Tuck a "minimized to tray" window away instead of letting it quit: with the
  // setting on, closing the window hides it (transfers keep running) rather
  // than exiting; the tray menu's Quit (or the platform's normal close path
  // when the setting is off) still exits for real.
  win.on('close', (e) => {
    if (quitting || minimizeToTray === false) return
    e.preventDefault()
    win.hide()
  })

  void setupTray(win).catch(() => undefined)

  // Recover from a one-off renderer/GPU process crash instead of showing a
  // blank window (can happen under RDP or with flaky GPU drivers).
  let reloadedOnce = false
  win.webContents.on('render-process-gone', (_e, details) => {
    if (!reloadedOnce && details.reason !== 'clean-exit') {
      reloadedOnce = true
      // The reloaded renderer comes back with no session ids: whatever this one
      // owned would leak for the life of the window (authenticated sessions,
      // forwards, watchers, transfers). Push pending external-edit saves first,
      // then tear down exactly the sessions that existed now — not ones the
      // reloaded renderer opens while the push is in flight.
      const manager = sshManager
      const ids = manager?.sessionIds() ?? []
      const stops = [...editCleanups.values()]
      editCleanups.clear()
      activeEdits.clear()
      const teardown = (): void => {
        if (!manager) return
        for (const id of ids) manager.disconnect(id)
        manager.cancelTransfersForSessions(ids)
      }
      if (!stops.length) teardown()
      else {
        const flush = Promise.race([
          Promise.all(stops.map((s) => s().catch(() => undefined))),
          new Promise((r) => setTimeout(r, 3000))
        ]).then(() => undefined)
        pendingEditFlushes.add(flush)
        void flush.finally(() => {
          pendingEditFlushes.delete(flush)
          teardown()
        })
      }
      win.reload()
    }
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    // Same restriction as the openExternal channel: never pass a non-web scheme
    // to the OS. (xterm's built-in link handling calls window.open() with no
    // URL, which lands here as about:blank — nothing to open.)
    if (isWebUrl(url)) shell.openExternal(url).catch(() => undefined)
    return { action: 'deny' }
  })

  sshManager = new SshManager(win.webContents, knownHosts, pushConnLog, path => localAccess.assert(path))
  targetSender = win.webContents

  // Flush any launch target (CLI `-c` / `x-ssh://`) once the renderer's listener
  // is ready — after the page loads and its onOpenTarget handler is registered.
  win.webContents.on('did-finish-load', () => flushLaunchTargets(win))

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.on('closed', () => {
    localAccess.clear()
    // The tray menu closes over this window; after it is destroyed the tray
    // must go too (recreated with the next window) or its clicks throw.
    if (tray) {
      tray.destroy()
      tray = null
    }
    const closedManager = sshManager
    const closedSender = targetSender
    // Persist session output so history search still finds it after a restart.
    //
    // Bounded by BYTES, not by entry count. A scrollback buffer for a busy
    // session is ~330 KB of ANSI-laden text (measured on real data: 142 saved
    // entries filled 30 MB, median entry 327 KB). The old `slice(-300)` cap
    // allowed ~100 MB, and settings.json is rewritten in full — twice, plus a
    // temp file — on EVERY settings write. At that size a single edit to a
    // 4.9 KB hosts.json could fail on a Windows rename, which surfaced as
    // "保存失败" in the host editor even though the host itself saved.
    const live = closedManager?.historyList() ?? []
    if (live.length) {
      // Queued synchronously (will-quit's flush() then waits for it) and
      // merged in place: the old get().then(set) joined the write queue only
      // after a microtask, so the final write missed the quit flush and the
      // last session's output never reached disk.
      void settings
        .update<{ label: string; text: string }[]>('sessionHistory', (existing) =>
          capHistory([...(existing ?? []), ...live.map((s) => ({ label: s.label, text: s.text }))])
        )
        .catch(() => undefined)
    }
    const stops = [...editCleanups.values()]
    editCleanups.clear()
    activeEdits.clear()
    const closeSessions = (): void => {
      closedManager?.disposeAll()
      // Only clear globals that still belong to this window: a new window can
      // be created while the 10s external-edit flush is still pending.
      if (sshManager === closedManager) sshManager = null
      if (targetSender === closedSender) targetSender = null
      if (mainWindow === win) mainWindow = null
    }
    // Wait for every pending external-edit flush (this window's, or a crashed
    // renderer's still in flight) before disposing sessions: a save the user
    // already made must not be cut off by a close or quit.
    let closing = false
    const closeOnce = (): void => {
      if (closing) return
      closing = true
      closeSessions()
    }
    const finish = (): void => {
      if (pendingEditFlushes.size) void Promise.all([...pendingEditFlushes]).finally(closeOnce)
      else closeOnce()
    }
    if (!stops.length) return finish()
    // An open external edit may hold bytes the server has not seen. Give each
    // one last push BEFORE the session goes away — disposing first would turn
    // "saved in Notepad++" into a silently dropped save. Bounded: a dead
    // connection must not hang shutdown, and the sweep on next start collects
    // whatever this leaves behind. will-quit awaits these promises so quitting
    // does not cut the push off mid-flight.
    const flush = Promise.race([
      Promise.all(stops.map((s) => s().catch(() => undefined))),
      new Promise((r) => setTimeout(r, 10_000))
    ]).then(() => undefined)
    pendingEditFlushes.add(flush)
    void flush.finally(() => {
      pendingEditFlushes.delete(flush)
      finish()
    })
  })
}

/** The renderer's app zoom factor (1 = 100 %), as last reported over IPC. */
let overlayFactor = 1

/** How dark the dialogs' dim layers make the page (0 = none): the page's own scrim cannot reach
 *  the OS-drawn caption buttons, so they are painted this much darker too. */
let overlayDim = 0

/** Whether the renderer is showing the offline warning tint in the top bar. */
let overlayOffline = false

/** The offline tint used by TabBar.vue / HostRail.vue (`--warn` 25% over `--chrome`). */
function offlineBarColor(dark: boolean): string {
  return dark ? mixHex('#e5c07b', '#050505', 0.25) : mixHex('#9d671b', '#eef0f3', 0.25)
}

/** Windows caption-button strip: the tab bar's colour and height (TabBar.vue, --chrome), darkened
 *  like the page while a dialog is up. The bar is 40 CSS px with a 1 px hairline as its last row;
 *  the strip stops one px short of it (39 × the zoom factor), so the hairline runs under the
 *  buttons too instead of ending where they begin. */
function windowOverlay(): { color: string; symbolColor: string; height: number } {
  // The strip is sized in DIPs but painted in whole device pixels, and Windows paints one row
  // more than asked for. Leave that row (and the rounding) out of the strip, measured on the
  // screen the window is on, so it never reaches the bar's 1 px hairline: at 120, 180 and 200 %
  // a plain Math.floor(39 * factor) still covered the hairline's top row.
  const scale = (() => {
    try {
      const w = mainWindow
      return (w && !w.isDestroyed() ? screen.getDisplayMatching(w.getBounds()) : screen.getPrimaryDisplay()).scaleFactor || 1
    } catch {
      return 1
    }
  })()
  const height = Math.max(8, Math.floor((39 * overlayFactor * scale - 1) / scale))
  const dark = nativeTheme.shouldUseDarkColors
  const base = dark
    ? {
        color: overlayOffline ? offlineBarColor(true) : '#050505',
        symbolColor: '#e6e6e6'
      }
    : {
        color: overlayOffline ? offlineBarColor(false) : '#eef0f3',
        symbolColor: '#1a1d23'
      }
  return overlayDim > 0
    ? { color: dimHex(base.color, overlayDim), symbolColor: dimHex(base.symbolColor, overlayDim), height }
    : { ...base, height }
}

/** macOS: the OS-drawn traffic lights sit at a fixed spot while page zoom moves
 *  the top band's centre away from them, so we move the lights instead. The
 *  position is an absolute inset (macLights.ts); getWindowButtonPosition can read
 *  it back, but a full-screen transition can hand the buttons back to the OS, so
 *  every change is a fresh push. */
function setMacLights(w: BrowserWindow | null, factor: number): void {
  if (!w || w.isDestroyed()) return
  try {
    const pos = macLightPosition(factor)
    w.setWindowButtonPosition(pos)
    // The constants in macLights.ts are pixel measurements, so let a run prove
    // the push landed: XSSH_MAC_LIGHTS=1 logs what we asked for and what the
    // window reports back.
    if (process.env.XSSH_MAC_LIGHTS) {
      console.log('[mac-lights]', factor, 'set', JSON.stringify(pos), 'readback', JSON.stringify(w.getWindowButtonPosition()))
    }
  } catch (e) {
    // A macOS/Electron build without the API: the lights stay put, but say so —
    // the positions come from pixel measurements, and silence hides the drift.
    console.error('[mac-lights]', e)
  }
}

function registerIpc(): void {
  on(IPC.windowDim, (_e, dim: unknown) => {
    if (process.platform !== 'win32' || typeof dim !== 'number' || !Number.isFinite(dim)) return
    const next = Math.min(0.9, Math.max(0, Math.round(dim * 100) / 100))
    if (next === overlayDim) return
    overlayDim = next
    const w = mainWindow
    if (w && !w.isDestroyed()) w.setTitleBarOverlay(windowOverlay())
  })
  on(IPC.windowZoom, (_e, factor: unknown) => {
    if (typeof factor !== 'number' || !Number.isFinite(factor)) return
    // The ladder is 50…250 %; anything else is not ours.
    if (factor < 0.4 || factor > 3.1) return
    overlayFactor = factor
    const w = mainWindow
    if (process.platform === 'win32') {
      if (w && !w.isDestroyed()) w.setTitleBarOverlay(windowOverlay())
    } else if (process.platform === 'darwin') {
      setMacLights(w, factor)
    }
  })
  on(IPC.windowOffline, (_e, offline: unknown) => {
    if (typeof offline !== 'boolean' || offline === overlayOffline) return
    overlayOffline = offline
    const w = mainWindow
    if (process.platform === 'win32' && w && !w.isDestroyed()) {
      w.setTitleBarOverlay(windowOverlay())
    }
  })
  handle(IPC.appNetworkStatus, () => hasActiveNetworkInterface(networkInterfaces()))
  on(IPC.clipboardRead, (e) => { e.returnValue = clipboard.readText() })
  on(IPC.clipboardWrite, (e, text: unknown) => {
    const ok = typeof text === 'string' && text.length <= 2_000_000
    if (ok) clipboard.writeText(text)
    e.returnValue = ok
  })
  // ---- Host store ----
  handle(IPC.hostsList, () => store.list())
  handle(IPC.hostsSecretsStatus, () => store.secretsStatus())
  handle(
    IPC.hostsSave,
    (_e, host: Host, password?: string, passphrase?: string) =>
      store.save(host, password, passphrase)
  )
  handle(IPC.hostsDelete, (_e, id: string) => store.delete(id))
  handle(IPC.hostsPatch, (_e, raw: unknown) => {
    // Only group / order fields cross this door, whatever the renderer sends.
    if (!Array.isArray(raw) || raw.length > 1000) throw new Error('invalid-patch')
    const patches: HostPatch[] = []
    for (const p of raw) {
      if (!p || typeof p !== 'object' || typeof (p as HostPatch).id !== 'string') continue
      const q = p as HostPatch
      const o: HostPatch = { id: q.id }
      if (typeof q.group === 'string') o.group = q.group
      if (typeof q.groupLocked === 'boolean') o.groupLocked = q.groupLocked
      if (q.order === null || (typeof q.order === 'number' && Number.isFinite(q.order))) o.order = q.order
      patches.push(o)
    }
    return store.patch(patches)
  })
  handle(IPC.hostsStatus, () => store.hostsStatus())
  handle(IPC.hostsReset, async () => {
    // Explicit recovery from an unreadable hosts.json, mirroring resetSecrets.
    // persist() refuses to overwrite one (the file is still on disk and may be
    // repairable by hand), so without this the app could never save a host
    // again. The old file is renamed aside, not deleted.
    try {
      await store.resetHosts()
      return { ok: true }
    } catch (e) {
      console.error('resetHosts failed:', (e as Error).message)
      return { ok: false }
    }
  })
  handle(IPC.hostsResetSecrets, async () => {
    // Explicit recovery from an undecryptable vault. persist() refuses to
    // overwrite one (that would destroy passwords still recoverable on the
    // machine it came from), so without this the app could never store a
    // password again. The old file is kept beside the new one, not deleted.
    try {
      await store.resetSecrets()
      return { ok: true }
    } catch (e) {
      console.error('resetSecrets failed:', (e as Error).message)
      return { ok: false }
    }
  })
  handle(IPC.hostsImportSshConfig, async () => {
    try {
      return await importSshConfig()
    } catch (e) {
      // hosts.json 读不出来 / 写盘失败:别让 invoke 直接 reject(渲染层没有 catch,用户什么都看不到)。
      const msg = (e as Error)?.message ?? ''
      return {
        ok: false,
        count: 0,
        parsed: 0,
        error: msg.startsWith('hosts-load-failed') ? 'hosts-load-failed' : friendlyError(msg)
      }
    }
  })
  handle(IPC.hostsExportJson, async () => {
    const res = await dialog.showSaveDialog({
      title: await dl('exportHostsJson'),
      defaultPath: 'x-ssh-hosts.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return { ok: false, canceled: true }
    try {
      const json = await store.exportJson()
      await writeFileAtomic(res.filePath, json)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.hostsExportSshConfig, async () => {
    const res = await dialog.showSaveDialog({
      title: await dl('exportSshConfig'),
      defaultPath: 'config',
      filters: [{ name: 'OpenSSH config', extensions: ['config'] }]
    })
    if (res.canceled || !res.filePath) return { ok: false, canceled: true }
    try {
      const text = await store.exportSshConfig()
      await writeFileAtomic(res.filePath, text)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.hostsImportJson, async () => {
    const res = await dialog.showOpenDialog({
      title: await dl('importHostsJson'),
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    try {
      const json = await readFile(res.filePaths[0], 'utf8')
      const r = await store.importJson(json)
      return { ok: true, count: r.count }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  // ---- Full data backup (hosts + secrets + snippets + snapshots + history) ----
  handle(IPC.dataExportAll, async () => {
    const res = await dialog.showSaveDialog({
      title: await dl('exportAll'),
      defaultPath: `x-ssh-backup-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return { ok: false, canceled: true }
    try {
      await knownHosts.load()
      if (knownHosts.status().loadFailed) throw new Error('known-hosts-unreadable')
      const data = {
        app: 'x-ssh',
        version: 2,
        exportedAt: new Date().toISOString(),
        hosts: JSON.parse(await store.exportJson()),
        snippets: (await settings.get<Snippet[]>('snippets')) ?? [],
        snapshots: (await settings.get<unknown[]>('snapshots')) ?? [],
        transferHistory: (await settings.get<unknown[]>('sftpTransferHistory')) ?? [],
        knownHosts: await knownHosts.list()
      }
      await writeFileAtomic(res.filePath, JSON.stringify(data, null, 2))
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.dataImportAll, async () => {
    const res = await dialog.showOpenDialog({
      title: await dl('importAll'),
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    try {
      const buf = await readFile(res.filePaths[0], 'utf8')
      const data = JSON.parse(buf)
      const hosts = extractBackupHosts(data.hosts)
      if (!hosts) return { ok: false, error: 'invalid-backup' }
      await store.importJson(JSON.stringify({ hosts }))
      if (Array.isArray(data.snippets)) await settings.set('snippets', data.snippets)
      if (Array.isArray(data.snapshots)) await settings.set('snapshots', data.snapshots)
      if (Array.isArray(data.transferHistory)) await settings.set('sftpTransferHistory', data.transferHistory)
      // Restore the trusted host-key map too, so a full restore is symmetric
      // with the export instead of silently re-trusting every server.
      if (Array.isArray(data.knownHosts)) {
        await knownHosts.load()
        await knownHosts.importAll(data.knownHosts)
      }
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  // The folder can only be chosen here: the renderer selects it through a native
  // dialog and main writes the setting, so a compromised renderer cannot point
  // a plaintext credential backup at a network share.
  handle(IPC.backupPickDir, async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    const dir = res.filePaths[0]
    try {
      await settings.set('autoBackupDir', dir)
    } catch {
      // settings.json 读不出来 / 写盘失败:返回稳定错误码,别让 invoke reject。
      return { ok: false, error: 'settings-write-failed' }
    }
    return { ok: true, dir }
  })

  handle(IPC.dataBackupNow, async () => {
    if (store.isLocked) return { ok: false, error: 'app-locked' }
    // writeAutoBackupSync() answers false both for "nothing configured" and for
    // a failed write; tell them apart here so the renderer can say which it was
    // (and in the user's own language) instead of showing one Chinese string.
    // 「立即备份」只要选了目录就能用(界面也是这么写的:一次性备份不该先打开定时开关)。
    const dir = await settings.get<string>('autoBackupDir')
    if (!dir) return { ok: false, error: 'backup-not-configured' }
    const r = await writeAutoBackupSync(true)
    if (r.ok) return { ok: true }
    // A lock that raced the check above is not "auto-backup disabled" — the
    // renderer maps 'app-locked' to its own lock message.
    if (r.reason === 'locked') return { ok: false, error: 'app-locked' }
    const key =
      r.reason === 'write'
        ? 'backupWriteFail'
        : r.reason === 'no-dir'
          ? 'backupNoDir'
          : 'backupDisabled'
    return { ok: false, error: await dl(key) }
  })
  handle(IPC.dataRescheduleBackup, async () => {
    await scheduleAutoBackup()
    return { ok: true }
  })

  // ---- Known hosts (settings page) ----
  handle(IPC.knownHostsList, async () => {
    await knownHosts.load()
    return knownHosts.list()
  })
  handle(IPC.knownHostsForget, async (_e, host: string, port: number) => {
    try {
      await knownHosts.load()
      await knownHosts.forget(host, port)
      return { ok: true as const }
    } catch (e) {
      if (e instanceof KnownHostsCorruptError) {
        return { ok: false as const, error: 'known-hosts-corrupt' }
      }
      return { ok: false as const, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.knownHostsImport, async () => {
    const defaultFile = join(homedir(), '.ssh', 'known_hosts')
    const res = await dialog.showOpenDialog({
      title: await dl('importKnownHosts'),
      ...(existsSync(defaultFile) ? { defaultPath: defaultFile } : {}),
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    try {
      const file = res.filePaths[0]
      const info = await stat(file)
      if (!info.isFile()) return { ok: false, error: 'known-hosts-not-file' }
      if (info.size > 8 * 1024 * 1024) return { ok: false, error: 'known-hosts-too-large' }
      const text = await readFile(file, 'utf8')
      await knownHosts.load()
      let savedHosts: { host: string; port?: number }[] = []
      try {
        savedHosts = (await store.list()).map((h) => ({ host: h.host, port: h.port }))
      } catch {
        /* hashed entries need saved hosts; plain entries still import without them */
      }
      const parsed = parseKnownHosts(text, savedHosts)
      const merged = await knownHosts.merge(parsed.entries)
      return {
        ok: true,
        hosts: parsed.hosts,
        keys: parsed.keys,
        addedHosts: merged.addedHosts,
        addedKeys: merged.addedKeys,
        skippedHashed: parsed.skippedHashed,
        skippedMarkers: parsed.skippedMarkers,
        skippedPatterns: parsed.skippedPatterns,
        skippedInvalid: parsed.skippedInvalid
      }
    } catch (e) {
      if (e instanceof KnownHostsCorruptError) return { ok: false, error: 'known-hosts-corrupt' }
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })

  // ---- Cross-session history search (live + persisted across restart) ----
  handle(IPC.historyList, async () => {
    const persisted = ((await settings.get<{ label: string; text: string }[]>(
      'sessionHistory'
    )) ?? []).map((x, i) => ({
      sessionId: `persisted-${i}`,
      label: x.label,
      text: x.text
    }))
    return [...persisted, ...(sshManager?.historyList() ?? [])]
  })
  handle(IPC.historyExport, async (_e, text: string) => {
    const res = await dialog.showSaveDialog({
      title: await dl('exportLog'),
      defaultPath: `x-ssh-log-${new Date().toISOString().slice(0, 10)}.txt`,
      filters: [{ name: 'Text', extensions: ['txt', 'log'] }]
    })
    if (res.canceled || !res.filePath) return { ok: false, canceled: true }
    try {
      await writeFileAtomic(res.filePath, text)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })

  // ---- Local FS browsing for the dual-panel SFTP drawer ----
  // Every handler below takes its paths from the renderer. `resolveDir` /
  // `resolveInside` are what keep a name from walking out of the directory it
  // was meant for — see shared/localPaths.ts for why `join()` alone is not
  // enough.
  /**
   * Directories the local pane has actually listed, with the entry names it
   * saw. Mutations are limited to what was on screen — the renderer still names
   * both the directory and the entry, but a path invented out of thin air is
   * refused. This is the difference between "delete what the user is looking
   * at" and "delete anything the user can reach".
   */
  // A renderer path is a request, never a grant. Native selections authorize
  // only the chosen root/file; canceled or changed selections do not authorize
  // the original caller-supplied path.
  async function chooseLocalDirectory(defaultPath?: string): Promise<string | undefined> {
    const res = await dialog.showOpenDialog({ defaultPath, properties: ['openDirectory', 'createDirectory'] })
    if (res.canceled || !res.filePaths[0]) return
    await localAccess.grantDirectory(res.filePaths[0])
    return res.filePaths[0]
  }
  async function requireLocalDirectory(path: string): Promise<void> {
    if (!await localAccess.allows(path)) {
      const chosen = await chooseLocalDirectory(path)
      if (!chosen || resolveDir(chosen) !== resolveDir(path)) throw new Error('local-path-denied')
    }
    await localAccess.assertTree(path)
  }
  async function requireLocalSources(paths: string[]): Promise<void> {
    if (!Array.isArray(paths) || !paths.length || paths.length > 500 || paths.some(p => typeof p !== 'string' || !isAbsolute(p) || p.includes('\0'))) throw new Error('local-path-denied')
    if (!(await Promise.all(paths.map(p => localAccess.allows(p)))).every(Boolean)) {
      const directories = await Promise.all(paths.map(async p => (await stat(p)).isDirectory()))
      if (directories.some(Boolean) && !directories.every(Boolean)) {
        // Windows/Linux cannot select files and directories in one open dialog.
        // A mixed drop can instead authorize its containing workspace root.
        if (!await chooseLocalDirectory(dirname(paths[0]))) throw new Error('local-path-denied')
      } else {
        const res = await dialog.showOpenDialog({ defaultPath: paths[0], properties: [directories.every(Boolean) ? 'openDirectory' : 'openFile', 'multiSelections'] })
        if (res.canceled || paths.length !== res.filePaths.length || paths.some(p => !res.filePaths.some(selected => resolveDir(selected) === resolveDir(p)))) throw new Error('local-path-denied')
        for (const selected of res.filePaths) {
          if ((await stat(selected)).isDirectory()) await localAccess.grantDirectory(selected)
          else await localAccess.grantFile(selected)
        }
      }
    }
    for (const path of paths) await localAccess.assertTree(path)
  }

  let localHomeRoot: string | undefined
  const localListed = new Map<string, Set<string>>()
  function rememberLocalListing(dir: string, names: string[]): void {
    localListed.delete(dir)
    localListed.set(dir, new Set(names))
    if (localListed.size > 64) {
      const oldest = localListed.keys().next().value
      if (oldest !== undefined) localListed.delete(oldest)
    }
  }

  handle(IPC.localHome, async () => {
    if (localHomeRoot && await localAccess.allows(localHomeRoot)) return localHomeRoot
    localHomeRoot = await chooseLocalDirectory(homedir())
    return localHomeRoot ?? ''
  })
  handle(
    IPC.localList,
    async (_e, dir: string): Promise<{ path: string; entries: LocalEntry[] }> => {
      let resolved = resolveDir(dir)
      if (resolved && !await localAccess.allows(resolved)) resolved = await chooseLocalDirectory(resolved) ?? null
      if (resolved) await localAccess.assert(resolved)
      // Echo the caller's own path back rather than an empty one: the drawer
      // assigns `r.path` to its current directory, so returning '' would blank
      // the pane and make every later navigation a no-op with no explanation.
      if (!resolved) return { path: dir, entries: [] }
      try {
        const st = await stat(resolved)
        if (!st.isDirectory()) return { path: resolved, entries: [] }
        const names = await readdir(resolved, { withFileTypes: true })
        rememberLocalListing(resolved, names.map((d) => d.name))
        const withMeta = await Promise.all(
          names.map(async (d) => {
            try {
              await localAccess.assert(join(resolved, d.name))
              const s = await stat(join(resolved, d.name))
              return {
                name: d.name,
                isDir: d.isDirectory(),
                size: d.isDirectory() ? 0 : s.size,
                mtime: s.mtimeMs
              }
            } catch {
              return { name: d.name, isDir: d.isDirectory() }
            }
          })
        )
        const dirs = withMeta.filter((d) => d.isDir)
        const files = withMeta.filter((d) => !d.isDir)
        const sort = (a: LocalEntry, b: LocalEntry): number =>
          a.name.localeCompare(b.name, 'zh')
        const entries = dirs.sort(sort).concat(files.sort(sort))
        return { path: resolved, entries }
      } catch (e) {
        // Surface to the drawer (refreshLocal catch → sfp.localErr). Returning
        // an empty listing made EACCES / ENOENT look like an empty folder.
        throw e
      }
    }
  )
  // Read a local file's text (for comparing against a remote file).
  handle(IPC.localReadText, async (_e, p: string) => {
    try {
      // A path the user picked via `localPickFile`, or one already inside a
      // listed directory. Normalize, and refuse embedded NULs.
      const target = resolveDir(p)
      if (!target) return { ok: false, error: 'path-invalid' }
      await requireLocalSources([target])
      // Same ceiling as the remote side (sftpReadText): this feeds the compare
      // view, and an unbounded read of a big file stalls the whole main process.
      const info = await stat(target)
      if (info.size > 2 * 1024 * 1024) return { ok: false, error: 'file-too-large' }
      const content = await readFile(target, 'utf8')
      return { ok: true, content }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  // Let the user pick a local file (for the "compare with local" action).
  handle(IPC.localPickFile, async () => {
    const res = await dialog.showOpenDialog({ properties: ['openFile'] })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    await localAccess.grantFile(res.filePaths[0])
    return { ok: true, path: res.filePaths[0] }
  })
  // ---- Local FS mutations (create / rename / delete) for the local pane ----
  handle(
    IPC.localCreate,
    async (_e, dir: string, name: string, kind: 'file' | 'folder') => {
      const base = resolveDir(dir)
      // Only inside a directory this pane has actually listed.
      if (!base || !localListed.has(base)) return { ok: false, error: 'dir-not-listed' }
      const target = resolveInside(base, name)
      if (!target) return { ok: false, error: 'invalid-name' }
      try {
        // 'wx' refuses an existing file: `writeFile(target, '')` silently
        // truncated whatever happened to share the name.
        await localAccess.assert(target)
        if (kind === 'folder') await mkdir(target)
        else await writeFile(target, '', { flag: 'wx' })
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.localRename,
    async (_e, dir: string, oldName: string, newName: string) => {
      const base = resolveDir(dir)
      if (!base || !localListed.get(base)?.has(String(oldName))) {
        return { ok: false, error: 'not-listed' }
      }
      const from = resolveInside(base, oldName)
      const to = resolveInside(base, newName)
      if (!from || !to) return { ok: false, error: 'invalid-name' }
      try {
        await localAccess.assert(from)
        await localAccess.assert(to)
        await renameNoReplace(from, to)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.localDelete,
    async (_e, dir: string, name: string, isDir: boolean) => {
      const base = resolveDir(dir)
      // Same rule: the entry has to be one the pane listed. `name` alone was
      // already a single segment, but `dir` could be any path.
      if (!base || !localListed.get(base)?.has(String(name))) {
        return { ok: false, error: 'not-listed' }
      }
      const target = resolveInside(base, name)
      if (!target) return { ok: false, error: 'invalid-name' }
      try {
        await localAccess.assertTree(target)
        await rm(target, { recursive: isDir, force: isDir })
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )

  /** Local pane drop target: copy files the user dragged in (from the
   *  desktop, Explorer, or our own remote pane's native drag-out) into the
   *  pane's current directory. Sources are absolute paths the renderer read
   *  off real dropped File objects; the DESTINATION is the guarded side —
   *  only a directory this pane has listed, names resolved one segment at a
   *  time, and an existing entry is never overwritten (a ` (n)` suffix is
   *  picked instead, the same rule a file manager follows on copy). */
  handle(
    IPC.localCopyIn,
    async (_e, dir: unknown, sources: unknown) => {
      const base = resolveDir(dir)
      if (!base || !localListed.has(base)) return { ok: false, error: 'dir-not-listed' }
      if (!Array.isArray(sources) || sources.length === 0 || sources.length > 500) {
        return { ok: false, error: 'bad-input' }
      }
      try {
        await localAccess.assert(base)
        await requireLocalSources(sources)
        for (const srcRaw of sources) {
          if (typeof srcRaw !== 'string' || !isAbsolute(srcRaw) || srcRaw.includes('\u0000')) {
            return { ok: false, error: 'bad-input' }
          }
          const info = await stat(srcRaw)
          // Refuse to copy a directory into itself (or a dragged temp dir on
          // top of its own staged parent would recurse while reading).
          if (info.isDirectory() && (srcRaw === base || srcRaw.startsWith(base + sep))) {
            return { ok: false, error: 'copy-into-self' }
          }
          const name = basename(srcRaw)
          if (!name) return { ok: false, error: 'bad-input' }
          let target = resolveInside(base, name)
          if (!target) return { ok: false, error: 'invalid-name' }
          // Never overwrite: bump to `name (1).ext`, `name (2).ext`, …
          for (let n = 1; existsSync(target); n++) {
            const dot = name.lastIndexOf('.')
            const stem = dot > 0 ? name.slice(0, dot) : name
            const ext = dot > 0 ? name.slice(dot) : ''
            target = resolveInside(base, `${stem} (${n})${ext}`)
            if (!target || n > 999) return { ok: false, error: 'invalid-name' }
          }
          await localAccess.assert(target)
          await cp(srcRaw, target, {
            recursive: true,
            // Preserve timestamps where the platform can; a copy that lands
            // "newer" on a sync-aware workflow is worse than losing owner bits.
            force: false,
            errorOnExist: true
          })
        }
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )

  // ---- Command snippets ----
  handle(IPC.snippetsList, () => listSnippets())
  handle(IPC.snippetsSave, (_e, snippet: Snippet) => saveSnippet(snippet))
  handle(IPC.snippetsDelete, (_e, id: string) => deleteSnippet(id))

  // ---- SSH lifecycle ----
  handle(IPC.sshConnect, async (_e, params: ConnectParams) => {
    if (!sshManager) return { ok: false, error: 'window-not-ready' }
    // Resolve a saved password when connecting to a stored host. When the app
    // is locked, don't auto-fill a saved secret — return a clear 'locked' error
    // so the renderer surfaces the unlock prompt instead of failing obscurely.
    if (store.isLocked && !params.password && !params.passphrase) {
      return { ok: false, code: 'locked', error: 'locked' }
    }
    // Vault secrets belong to the saved profile they were stored for: look the
    // profile up first and only hand its password / passphrase out when the
    // connection really targets that host. A renderer that sends a saved
    // `hostId` with its own `host` / `port` / `username` (or `proxy`) would
    // otherwise have the stored password — or the stored proxy password — sent
    // to a server of its own.
    const allHosts = params.hostId ? await store.list() : []
    const savedHost = params.hostId ? allHosts.find((x) => x.id === params.hostId) : undefined
    const targetMatchesSaved =
      !!savedHost &&
      params.host === savedHost.host &&
      (params.port ?? 22) === (savedHost.port ?? 22) &&
      params.username === savedHost.username
    if (savedHost && targetMatchesSaved && params.auth === 'password' && !params.password) {
      // Corrupt secrets.bin: don't dial with an empty password (looks like auth_failed).
      if ((await store.secretsStatus()) === 'bad') {
        return {
          ok: false,
          code: 'secrets_load_failed',
          error: 'secrets_load_failed'
        }
      }
      params.password = await store.getPassword(savedHost.id)
    }
    if (
      savedHost &&
      targetMatchesSaved &&
      params.auth === 'key' &&
      !params.passphrase &&
      params.keyPath === savedHost.keyPath
    ) {
      if ((await store.secretsStatus()) === 'bad') {
        return {
          ok: false,
          code: 'secrets_load_failed',
          error: 'secrets_load_failed'
        }
      }
      params.passphrase = await store.getPassphrase(savedHost.id)
    }
    // Pull port-forwards and jump-host spec from the saved profile when the
    // renderer didn't already supply them (quick connect / palette).
    if (params.hostId) {
      const h = savedHost
      if (h) {
        if (h.portForwards?.length) {
          const fk = (f: { mode?: string; localPort: number }): string => `${f.mode ?? 'local'}:${f.localPort}`
          const extra = (params.portForwards ?? []).filter((f) => !h.portForwards!.some((s) => fk(s) === fk(f)))
          params.portForwards = [...h.portForwards, ...extra]
        }
        if (params.agentForward === undefined) params.agentForward = h.agentForward
        if (params.x11Forward === undefined) params.x11Forward = h.x11Forward
        if (params.onConnect === undefined) params.onConnect = h.onConnect
        if (params.onConnectDelayMs === undefined) params.onConnectDelayMs = h.onConnectDelayMs
        // A saved host's proxy always comes from the profile: a renderer-chosen
        // proxy would receive the stored proxy password meant for the profile's.
        params.proxy = h.proxy ? { ...h.proxy } : undefined
        // list() never returns the stored proxy password (it lives in the
        // vault), so fetch it here for the same reason as the SSH password.
        if (params.proxy && !params.proxy.password) {
          params.proxy.password = await store.getProxyPassword(h.id)
        }
        if (params.multiplex === undefined) params.multiplex = (await settings.get<boolean>('connectionMultiplex')) === true
        // Per-host timing overrides win over the global values the renderer sent.
        if (h.keepaliveSec !== undefined) params.keepaliveMs = resolveKeepaliveMs(h, params.keepaliveMs ?? 20_000)
        if (h.connectTimeoutSec !== undefined) params.readyTimeoutMs = resolveConnectTimeoutMs(h, params.readyTimeoutMs ?? 20_000)
        const jumpId = params.jumpHostId ?? h.jumpHostId
        if (jumpId) {
          const jh = allHosts.find((x) => x.id === jumpId)
          if (!jh) {
            // Jump host was deleted (or never imported). Must NOT fall through to
            // a direct connect — that looks like a network failure on an
            // internal address. Android already refuses this path.
            return {
              ok: false,
              code: 'jump_missing',
              error: 'jump_missing'
            }
          }
          const jump: JumpConfig = {
            host: jh.host,
            port: jh.port,
            username: jh.username,
            auth: jh.auth,
            keyPath: jh.keyPath,
            ...(await hostConnectTiming(jh))
          }
          if (jh.auth === 'password') jump.password = store.isLocked ? undefined : await store.getPassword(jh.id)
          if (jh.auth === 'key') jump.passphrase = store.isLocked ? undefined : await store.getPassphrase(jh.id)
          params.jump = jump
          // A password jump host with no usable secret would fail obscurely deep
          // in the handshake; surface it now with actionable guidance (the jump
          // host's saved password, or the host's own — set it in the profile).
          if (jh.auth === 'password' && !jump.password) {
            return {
              ok: false,
              code: 'jump_needs_password',
              error: 'jump_needs_password'
            }
          }
          // A key jump host with no key file would throw late, after the target's
          // handshake already started; refuse it up front with the same
          // classification Android uses.
          if (jh.auth === 'key' && !jh.keyPath) {
            return {
              ok: false,
              code: 'jump_needs_key',
              error: 'jump_needs_key'
            }
          }
        }
      }
    }
    // A key-auth target with no key file, or a password-auth target with no
    // usable secret, would otherwise fail deep in the handshake with a
    // hard-coded Chinese message. Refuse early with a code the renderer can
    // translate (Android already blocks both before connecting).
    if (params.auth === 'key' && !params.keyPath) {
      return {
        ok: false,
        code: 'needs_key',
        error: 'needs_key'
      }
    }
    if (params.auth === 'password' && !params.password) {
      return {
        ok: false,
        code: 'needs_password',
        error: 'needs_password'
      }
    }
    if (params.multiplex === undefined) params.multiplex = (await settings.get<boolean>('connectionMultiplex')) === true
    {
      const gate = await gateKeyConnect(userVerify, params, { lang: uiLang })
      if (!gate.proceed) return gate.result
      if (gate.warned) {
        void pushConnLog({
          at: Date.now(),
          event: 'error',
          host: params.host,
          port: params.port,
          username: params.username,
          detail: 'userVerifyUnavailable'
        }).catch(() => undefined)
      }
    }
    const result = await sshManager.connect(params)
    if (result.ok && params.hostId) {
      await store.touch(params.hostId)
      void detectHostOs(params.hostId, result.sessionId, { host: params.host, port: params.port })
    }
    // Audit the connection attempt (success or failure) for the security log.
    void pushConnLog({
      at: Date.now(),
      event: result.ok ? 'connect' : 'error',
      host: params.host,
      port: params.port,
      username: params.username
    }).catch(() => undefined)
    return result
  })
  handle(IPC.sshDisconnect, (_e, sessionId: string) => {
    const label = sshManager?.label(sessionId)
    sshManager?.disconnect(sessionId)
    if (label) {
      const m = /^(?:([^@]+)@)?([^:]+)(?::(\d+))?$/.exec(label)
      void pushConnLog({
        at: Date.now(),
        event: 'disconnect',
        host: m?.[2] ?? label,
        port: Number(m?.[3] ?? 22) || 22,
        username: m?.[1] ?? ''
      }).catch(() => undefined)
    }
  })
  handle(
    IPC.sshForgetHostKey,
    async (_e, host: string, port: number) => {
      try {
        await knownHosts.load()
        await knownHosts.forget(host, port)
        return { ok: true as const }
      } catch (e) {
        return { ok: false as const, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sshTrustHostKey,
    async (
      _e,
      host: unknown,
      port: unknown,
      fingerprint: unknown
    ): Promise<{ ok: boolean; code?: 'corrupt' | 'rejected' | 'error'; error?: string }> => {
      // Only a key a connection actually presented and we refused — and only
      // for the host:port it came from. Anything else is refused, so a buggy
      // or hostile renderer can't write keys into known_hosts.
      if (typeof host !== 'string' || !host || !isFingerprintHex(fingerprint)) {
        return { ok: false, code: 'rejected' }
      }
      const p = typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : 22
      // Gate on a non-consuming check: the pending rejection is only consumed
      // once the key is actually persisted. Consuming it first meant a failed
      // write (disk full, durable-write error) left the slot empty, so a second
      // click on "Trust" answered { ok: false } until the user reconnected.
      const mgr = sshManager
      if (!mgr?.matchesRejectedKey(host, p, fingerprint)) return { ok: false }
      try {
        await knownHosts.load()
        await knownHosts.set(host, p, fingerprint.toLowerCase())
      } catch (e) {
        // A corrupt known_hosts.json is refused rather than overwritten, so the
        // user's other trusted fingerprints survive; tell the renderer which.
        // A plain write failure keeps the rejection alive so the click can be
        // retried — but say so with a code, not a bare { ok: false }.
        const corrupt = e instanceof KnownHostsCorruptError || knownHosts.status().loadFailed
        return {
          ok: false as const,
          code: corrupt ? ('corrupt' as const) : ('error' as const),
          error: friendlyError((e as Error).message)
        }
      }
      // Written: now consume the rejection so it can't be trusted twice.
      //
      // This block used to be duplicated straight after — the second
      // takeRejectedKey() could never succeed (the first call deleted the
      // entry), so every trust returned { ok: false } and the renderer showed
      // "无法保存主机密钥" while the key had in fact been saved. The user
      // re-clicked, each click stacking another toast.
      mgr.takeRejectedKey(host, p, fingerprint)
      void pushConnLog({ at: Date.now(), event: 'connect', host, port: p, username: '', detail: 'trust-host-key' }).catch(() => undefined)
      return { ok: true as const }
    }
  )

  // ---- Session log-to-file ----
  // Start capturing a live session's output to a user-chosen log file.
  handle(
    IPC.sessionLogStart,
    async (e, sessionId: string) => {
      const res = await dialog.showSaveDialog({
        title: await dl('saveSessionLog'),
        defaultPath: `session-${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
        filters: [{ name: 'Log', extensions: ['log', 'txt'] }]
      })
      if (res.canceled || !res.filePath) return { ok: false, canceled: true }
      // `sshManager` is null until the window is created; a non-null assertion
      // here would throw inside the IPC handler instead of failing cleanly.
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      const ok = sshManager.startLog(sessionId, res.filePath)
      return { ok, canceled: false, path: res.filePath }
    }
  )
  on(IPC.sessionLogStop, (_e, sessionId: string) => {
    sshManager?.stopLog(sessionId)
  })
  // Save the terminal's current scrollback (already rendered in the renderer)
  // to a file chosen through the native dialog. The renderer only supplies the
  // text; the path always comes from the OS dialog.
  handle(IPC.terminalSaveBuffer, async (_e, text: unknown) => {
    if (typeof text !== 'string') return { ok: false, error: 'bad-input' }
    if (text.length > 32 * 1024 * 1024) return { ok: false, error: 'file-too-large' }
    const res = await dialog.showSaveDialog({
      title: await dl('saveTerminalBuffer'),
      defaultPath: `terminal-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`,
      filters: [{ name: 'Text', extensions: ['txt', 'log'] }]
    })
    if (res.canceled || !res.filePath) return { ok: false, canceled: true }
    try {
      await writeFileAtomic(res.filePath, text)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })

  // ---- SSH stream (fire-and-forget) ----
  on(IPC.sshInput, (_e, sessionId: string, data: string) => {
    sshManager?.write(sessionId, data)
  })
  // Voice-input diagnostics (see imeTrace.ts): off unless a fresh flag file exists.
  handle(IPC.imeTraceEnabled, () => imeTrace.enabled())
  on(IPC.imeTrace, (_e, line: unknown) => {
    if (typeof line === 'string') imeTrace.write(line)
  })
  on(IPC.sshResize, (_e, sessionId: string, cols: number, rows: number) => {
    sshManager?.resize(sessionId, cols, rows)
  })
  on(IPC.sshAttach, (_e, sessionId: string, preamble?: unknown) => {
    sshManager?.attach(sessionId, typeof preamble === 'string' ? preamble.slice(0, 256) : undefined)
  })
  handle(IPC.sshPing, async (_e, sessionId: unknown) => {
    if (!sshManager || typeof sessionId !== 'string') return null
    return sshManager.pingSession(sessionId)
  })
  handle(IPC.sshCompare, async (_e, sessionId: unknown, metric: unknown, service: unknown) => {
    if (!sshManager || typeof sessionId !== 'string') return { ok: false, error: 'no-session' }
    if (typeof metric !== 'string' || !(COMPARE_METRICS as string[]).includes(metric)) return { ok: false, error: 'invalid-metric' }
    if (metric === 'service' && !isValidService(service)) return { ok: false, error: 'invalid-service' }
    try {
      const outputs = await sshManager.compareRun(sessionId, metric as CompareMetric, typeof service === 'string' ? service : DEFAULT_COMPARE_SERVICE)
      return { ok: true, outputs }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })
  handle(IPC.sshTmuxList, async (_e, sessionId: string) => {
    if (!sshManager) throw new Error('no-session')
    return sshManager.tmuxListSessions(sessionId)
  })
  handle(IPC.sshTmuxAttach, (_e, sessionId: string, name: string) => {
    if (!sshManager) return { ok: false }
    return { ok: sshManager.tmuxAttachOrCreate(sessionId, name) }
  })
  handle(IPC.sshForwardAdd, (_e, sessionId: string, rule: HostForward) => {
    if (!sshManager) return { ok: false, error: 'window-not-ready' }
    return sshManager.addForward(sessionId, rule)
  })
  handle(IPC.sshForwardRemove, (_e, sessionId: string, rule: { mode?: ForwardMode; localPort: number }) => {
    if (!sshManager) return { ok: false, error: 'window-not-ready' }
    return sshManager.removeForward(sessionId, rule)
  })

  // ---- SFTP ----
  handle(IPC.sftpList, async (_e, sessionId: string, path?: string) => {
    if (!sshManager) throw new Error('window-not-ready')
    try {
      return await sshManager.listDir(sessionId, path)
    } catch (e) {
      // 抛裸机器码(session-missing / fs-permission / raw-error:…):ipcReason 会剥掉
      // Electron 的 `Error invoking remote method` 外壳,渲染层才能翻译。
      throw new Error(friendlyError((e as Error).message))
    }
  })
  handle(
    IPC.sftpDownload,
    async (_e, sessionId: string, remotePath: string, name: string, concurrency?: number) => {
      // The renderer supplies only a file name: an absolute/relative path here
      // would let a compromised renderer pre-target any local file in the
      // save dialog. Keep one plain segment (or no default name at all).
      const safeName = typeof name === 'string' && name && name !== '.' && name !== '..' && basename(name) === name ? name : undefined
      const res = await dialog.showSaveDialog(safeName ? { defaultPath: safeName } : {})
      if (res.canceled || !res.filePath) return { ok: false, canceled: true }
      try {
        await localAccess.grantOutputFile(res.filePath)
        // Save-As: one file into the chosen path (dir + chosen basename).
        const r = await requireSshManager().downloadJob(
          sessionId,
          [{ path: remotePath, name: basename(res.filePath), isDir: false }],
          dirname(res.filePath),
          randomUUID(),
          concurrency,
          await defaultTransferRate(),
          await verifyChecksumsEnabled()
        )
        if (r.cancelled) return { ok: false, canceled: true }
        if (r.failures) return { ok: false, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, error: r.walkError }
        if (r.checksumFails) return { ok: false, error: `checksum-mismatch:${r.checksumFails}` }
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpUpload,
    async (_e, sessionId: string, remoteDir: string, concurrency?: number, overwrite?: UploadOverwrite) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready', count: 0 }
      const res = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections']
      })
      if (res.canceled) return { ok: false, canceled: true, count: 0 }
      try {
        for (const selected of res.filePaths) {
          if ((await stat(selected)).isDirectory()) await localAccess.grantDirectory(selected)
          else await localAccess.grantFile(selected)
          await localAccess.assertTree(selected)
        }
        const policy = await resolveUploadOverwrite(sessionId, remoteDir, res.filePaths.map((p) => basename(p)), overwrite)
        if (policy === 'cancel') return { ok: false, canceled: true, count: 0 }
        const r = await sshManager.uploadJob(sessionId, res.filePaths, remoteDir, randomUUID(), concurrency, await defaultTransferRate(), policy)
        // Order matters: a cancelled job has neither failures nor a walk error,
        // so it must be tested before those; and a partial failure is reported
        // with the count that did land.
        if (r.cancelled) return { ok: false, canceled: true, count: r.files }
        if (r.failures) return { ok: false, count: r.files, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, count: r.files, error: r.walkError }
        return { ok: true, count: r.files }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message), count: 0 }
      }
    }
  )
  handle(
    IPC.sftpDownloadMany,
    async (
      _e,
      sessionId: string,
      items: { path: string; name: string; isDir: boolean }[],
      concurrency?: number,
      /** True when the caller already decided (resume after a drop); a prompt
       *  there would hang every unattended call. */
      overwriteLocal?: boolean
    ) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      if (!validDownloadItems(items)) return { ok: false, error: 'bad-input' }
      const res = await dialog.showOpenDialog({
        title: await dl('pickDownloadDir'),
        properties: ['openDirectory']
      })
      if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
      try {
        // Inside the try: assertTree throws on symlinks escaping the grant /
        // unreadable subdirs, and that used to reject the invoke instead of
        // answering {ok:false} like every sibling handler.
        await localAccess.grantDirectory(res.filePaths[0])
        await localAccess.assertTree(res.filePaths[0])
        // Confirmation before overwriting existing local files in the target dir.
        if (!overwriteLocal && !(await confirmOverwriteLocal(items.map((it) => join(res.filePaths[0], it.name))))) {
          return { ok: false, canceled: true }
        }
        const r = await sshManager.downloadJob(sessionId, items, res.filePaths[0], randomUUID(), concurrency, await defaultTransferRate(), await verifyChecksumsEnabled())
        if (r.cancelled) return { ok: false, canceled: true }
        if (r.failures) return { ok: false, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, error: r.walkError }
        if (r.checksumFails) return { ok: false, error: `checksum-mismatch:${r.checksumFails}` }
        return { ok: true, count: r.files }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  // Reveal a finished transfer's local path in the OS file manager.
  handle(
    IPC.sftpRevealLocal,
    async (_e, target: string) => {
      try {
        if (!target || !isAbsolute(target)) return { ok: false, error: 'path-invalid' }
        // showItemInFolder does not throw for a missing path — it just opens the
        // parent (or does nothing useful). Fail closed so the drawer toast fires.
        await localAccess.assert(target)
        await access(target)
        shell.showItemInFolder(target)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  // Download into a fixed local directory (no dialog) — used by dragging remote
  // entries onto the drawer's local pane.
  handle(
    IPC.sftpDownloadTo,
    async (
      _e,
      sessionId: string,
      items: { path: string; name: string; isDir: boolean }[],
      targetDir: string,
      concurrency?: number,
      /** See sftp:downloadMany — resume must not ask again. */
      overwriteLocal?: boolean
    ) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      if (!validDownloadItems(items)) return { ok: false, error: 'bad-input' }
      try { await requireLocalDirectory(targetDir) } catch { return { ok: false, error: 'local-path-denied' } }
      // Confirmation before overwriting existing local files in the target dir.
      if (!overwriteLocal && !(await confirmOverwriteLocal(items.map((it) => join(targetDir, it.name))))) {
        return { ok: false, canceled: true }
      }
      try {
        const r = await sshManager.downloadJob(sessionId, items, targetDir, randomUUID(), concurrency, await defaultTransferRate(), await verifyChecksumsEnabled())
        if (r.cancelled) return { ok: false, canceled: true }
        if (r.failures) return { ok: false, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, error: r.walkError }
        if (r.checksumFails) return { ok: false, error: `checksum-mismatch:${r.checksumFails}` }
        return { ok: true, count: r.files }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpUploadDir,
    async (_e, sessionId: string, remoteDir: string, concurrency?: number, overwrite?: UploadOverwrite) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready', count: 0 }
      const res = await dialog.showOpenDialog({
        title: await dl('pickUploadDir'),
        properties: ['openDirectory', 'multiSelections']
      })
      if (res.canceled) return { ok: false, canceled: true, count: 0 }
      try {
        for (const selected of res.filePaths) {
          if ((await stat(selected)).isDirectory()) await localAccess.grantDirectory(selected)
          else await localAccess.grantFile(selected)
          await localAccess.assertTree(selected)
        }
        const policy = await resolveUploadOverwrite(sessionId, remoteDir, res.filePaths.map((p) => basename(p)), overwrite)
        if (policy === 'cancel') return { ok: false, canceled: true, count: 0 }
        const r = await sshManager.uploadJob(sessionId, res.filePaths, remoteDir, randomUUID(), concurrency, await defaultTransferRate(), policy)
        // Order matters: a cancelled job has neither failures nor a walk error,
        // so it must be tested before those; and a partial failure is reported
        // with the count that did land.
        if (r.cancelled) return { ok: false, canceled: true, count: r.files }
        if (r.failures) return { ok: false, count: r.files, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, count: r.files, error: r.walkError }
        return { ok: true, count: r.files }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message), count: 0 }
      }
    }
  )
  handle(
    IPC.sftpUploadPaths,
    async (_e, sessionId: string, remoteDir: string, paths: string[], concurrency?: number, overwrite?: UploadOverwrite) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready', count: 0 }
      try {
        await requireLocalSources(paths)
        const policy = await resolveUploadOverwrite(sessionId, remoteDir, paths.map((p) => basename(p)), overwrite)
        if (policy === 'cancel') return { ok: false, canceled: true, count: 0 }
        const r = await sshManager.uploadJob(sessionId, paths, remoteDir, randomUUID(), concurrency, await defaultTransferRate(), policy)
        if (r.cancelled) return { ok: false, canceled: true, count: r.files }
        if (r.failures) return { ok: false, count: r.files, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, count: r.files, error: r.walkError }
        return { ok: true, count: r.files }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message), count: 0 }
      }
    }
  )
  handle(
    IPC.sftpSync,
    async (
      _e,
      sessionId: string,
      localDir: string,
      remoteDir: string,
      mode: 'up' | 'down' | 'both',
      deleteExtras: boolean,
      concurrency?: number
    ) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready', count: 0 }
      try {
        await requireLocalDirectory(localDir)
        const r = await sshManager.syncJob(sessionId, localDir, remoteDir, mode, deleteExtras, randomUUID(), concurrency, await defaultTransferRate())
        // A cancelled sync used to answer ok:true, so the UI reported success.
        if (r.cancelled) return { ok: false, canceled: true, count: 0 }
        // A sync that lost files must not answer ok — the drawer would show it as
        // a success. The count travels in the error so the UI can localize it.
        if (r.errors) return { ok: false, error: `sync-items-failed:${r.errors}`, count: 0 }
        return { ok: true, count: 0 }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message), count: 0 }
      }
    }
  )
  handle(
    IPC.sftpWatchStart,
    async (
      _e,
      sessionId: string,
      localDir: string,
      remoteDir: string,
      mode: 'up' | 'down' | 'both',
      deleteExtras: boolean,
      intervalSec: number
    ) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      try {
        await requireLocalDirectory(localDir)
        const watchId = await sshManager.startWatchSync(sessionId, localDir, remoteDir, mode, deleteExtras, intervalSec)
        return { ok: true, watchId }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(IPC.sftpWatchStop, (_e, sessionId: string) => {
    if (!sshManager) return { ok: false }
    sshManager.stopWatchSyncsForSession(sessionId)
    return { ok: true }
  })
  handle(
    IPC.sftpDiffDirs,
    async (_e, sessionId: string, localDir: string, remoteDir: string) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      try {
        await requireLocalDirectory(localDir)
        const r = await sshManager.diffDirs(sessionId, localDir, remoteDir)
        return { ok: true, ...r }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpPackDownload,
    async (
      _e,
      sessionId: string,
      items: { path: string; name: string; isDir: boolean }[],
      archiveName?: string
    ) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      if (!validDownloadItems(items)) return { ok: false, error: 'bad-input' }
      if (archiveName !== undefined && !isSafeEntryName(archiveName).ok) return { ok: false, error: 'bad-input' }
      const res = await dialog.showOpenDialog({
        title: await dl('pickPackDir'),
        properties: ['openDirectory']
      })
      if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
      // Same contract as the sibling SFTP handlers: always resolve an
      // SftpResult, never reject (a dropped session while packing used to
      // surface as an IPC rejection and skip the drawer's error path).
      try {
        // The chosen directory is a user grant like any other: downloadJob's
        // assertLocal would otherwise reject every file with local-path-denied.
        await localAccess.grantDirectory(res.filePaths[0])
        return await sshManager.packAndDownload(sessionId, items, res.filePaths[0], archiveName)
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpExtract,
    async (_e, sessionId: string, remoteDir: string, archiveFileName: string) => {
      try {
        const r = await requireSshManager().extractArchive(sessionId, remoteDir, archiveFileName)
        return r
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpUploadExtract,
    async (_e, sessionId: string, remoteDir: string, concurrency?: number, overwrite?: UploadOverwrite) => {
      if (!sshManager) return { ok: false, error: 'window-not-ready' }
      const res = await dialog.showOpenDialog({
        title: await dl('pickArchive'),
        properties: ['openFile'],
        filters: [
          { name: await dl('filterArchive'), extensions: ['zip', 'tar', 'gz', 'tgz', 'tar.gz'] }
        ]
      })
      if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
      try {
        for (const selected of res.filePaths) {
          if ((await stat(selected)).isDirectory()) await localAccess.grantDirectory(selected)
          else await localAccess.grantFile(selected)
          await localAccess.assertTree(selected)
        }
        const policy = await resolveUploadOverwrite(sessionId, remoteDir, res.filePaths.map((p) => basename(p)), overwrite)
        if (policy === 'cancel') return { ok: false, canceled: true }
        // Upload the archive into remoteDir, then extract it there.
        const r = await sshManager.uploadJob(sessionId, res.filePaths, remoteDir, randomUUID(), concurrency, await defaultTransferRate(), policy)
        // A cancelled upload must not fall through to the extract below.
        if (r.cancelled) return { ok: false, canceled: true }
        // Both a failed file and an unwalkable source dir have to stop the
        // extract: unpacking the archive over a half-finished upload would leave
        // the remote in a state neither path intended.
        if (r.failures) return { ok: false, error: `files-failed:${r.failures}` }
        if (r.walkError) return { ok: false, error: r.walkError }
        const name = basename(res.filePaths[0])
        return await sshManager.extractArchive(sessionId, remoteDir, name)
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(IPC.sftpMkdir, async (_e, sessionId: string, path: string) => {
    try {
      await requireSshManager().mkdir(sessionId, path)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.sftpCreateFile, async (_e, sessionId: string, path: string) => {
    try {
      await requireSshManager().createFile(sessionId, path)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(
    IPC.sftpRename,
    async (_e, sessionId: string, oldPath: string, newPath: string) => {
      try {
        await requireSshManager().rename(sessionId, oldPath, newPath)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpDelete,
    async (_e, sessionId: string, path: string, isDir: boolean) => {
      try {
        await requireSshManager().deletePath(sessionId, path, isDir)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(
    IPC.sftpChmod,
    async (
      _e,
      sessionId: string,
      path: string,
      mode: number,
      recursive: boolean,
      isDir: boolean
    ) => {
      try {
        await requireSshManager().chmod(sessionId, path, mode, recursive, isDir)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  on(IPC.sftpCancel, (_e, id: string) => {
    sshManager?.cancelTransfer(id)
  })
  on(IPC.sftpPause, (_e, id: string, paused: boolean) => {
    sshManager?.pauseTransfer(id, paused)
  })
  on(IPC.sftpPauseAll, (_e, paused: boolean) => {
    sshManager?.pauseAll(paused)
  })
  on(IPC.sftpSetRate, (_e, id: string, bytesPerSec: number) => {
    sshManager?.setTransferRate(id, bytesPerSec)
  })
  handle(IPC.sftpReadText, async (_e, sessionId: string, path: string) => {
    try {
      return { ok: true, content: await requireSshManager().readTextFile(sessionId, path) }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.sftpReadBinary, async (_e, sessionId: string, path: string) => {
    try {
      const base64 = await requireSshManager().readBinaryFile(sessionId, path)
      return { ok: true, base64 }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(
    IPC.sftpWriteText,
    async (_e, sessionId: string, path: string, content: string) => {
      try {
        await requireSshManager().writeTextFile(sessionId, path, content)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  // Download to a temp file, open in the configured/system editor, and watch
  // for saves to push the file back to the server automatically.
  handle(
    IPC.sftpEditExternal,
    async (_e, sessionId: string, remotePath: string, name: string) => {
      try {
        // `name` becomes a path segment under the temp dir.
        if (!isSafeStagedName(name)) {
          return { ok: false, error: 'invalid-name' }
        }
        // Refuse a stale setting BEFORE touching the network. The sibling
        // open-with handler already required the binary to exist; this one
        // spawned whatever was stored, with no 'error' listener, so an
        // uninstalled editor emitted 'error' on a ChildProcess with nobody
        // watching — an uncaught exception in the MAIN process (there is no
        // process.on('uncaughtException') anywhere in src/main).
        const editor = await settings.get<string>('externalEditor')
        if (editor && (!isAbsolute(editor) || !existsSync(editor))) {
          return { ok: false, error: 'editor-missing' }
        }
        if (editor && isUnsafeProgram(editor)) {
          return { ok: false, error: 'program-not-allowed' }
        }
        if (editor && !(await ensureExecutableGrants()).has(resolve(editor))) {
          return { ok: false, error: 'program-not-allowed' }
        }
        if (!editor && isDangerousOpenName(name)) {
          return { ok: false, error: 'program-not-allowed' }
        }
        const dir = await mkdtemp(join(tmpdir(), 'xssh-edit-'))
        const local = join(dir, name)
        try {
          await requireSshManager().downloadTree(sessionId, remotePath, dir, name, false)
        } catch (e) {
          // Don't leave a half-downloaded temp dir behind on a failed download.
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
          throw e
        }

        // Launch exactly ONCE. Both a raw `.unref()` spawn and the guarded
        // spawnDetached were in here, so the editor opened the same temp file
        // twice — and two editors racing saves on one path means the buffer
        // that happens to write last wins, then gets pushed to the server.
        if (editor) {
          try {
            await spawnDetached(editor, [local])
          } catch (e) {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined)
            return { ok: false, error: friendlyError((e as Error).message) }
          }
        } else {
          const openErr = await shell.openPath(local)
          if (openErr) {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined)
            return { ok: false, error: friendlyError(openErr) }
          }
        }

        const slash = remotePath.lastIndexOf('/')
        const remoteDir = slash > 0 ? remotePath.slice(0, slash) : '/'
        const mtimeNow = async (): Promise<number> =>
          (await stat(local).catch(() => null))?.mtimeMs ?? 0
        let debounce: NodeJS.Timeout | null = null
        let sweep: NodeJS.Timeout | null = null
        let stopped = false
        // mtime of the newest bytes known to be on the server. The download
        // itself is trivially "uploaded"; every later save has to get there.
        let uploaded = await mtimeNow()
        let chain: Promise<void> = Promise.resolve()
        const push = (): Promise<void> => {
          chain = chain.then(async () => {
            // Sample the mtime BEFORE the upload reads the file. Measuring it
            // afterwards (as the first version did) credited the server with
            // bytes it never received: a save landing while an upload was in
            // flight set `uploaded` to that newer mtime, so stop()'s final
            // "is anything unsent?" check came out even and the edit was
            // dropped — exactly the silent loss this whole block exists to
            // prevent.
            const sending = await mtimeNow()
            try {
              await sshManager?.putFileSilent(sessionId, local, remoteDir, name)
              if (sending > uploaded) uploaded = sending
            } catch {
              if (stopped) return
              void (async () => {
                if (!(await notifyEnabled())) return
                const title = await dl('editSaveFailTitle')
                const body = (await dl('editSaveFailBody')).replace('{name}', name)
                notify(title, body)
              })()
            }
          })
          return chain
        }
        // 30 minutes of INACTIVITY, not 30 minutes of editing: every detected
        // save re-arms it. The old single setTimeout armed at open time could
        // fire while the user was mid-edit, deleting the file under them; the
        // editor kept its buffer, the next save wrote a NEW file nobody was
        // watching any more, and the change was lost with no message.
        const armSweep = (): void => {
          if (sweep) clearTimeout(sweep)
          sweep = setTimeout(() => void stop(), 30 * 60 * 1000)
        }
        const stop = async (): Promise<void> => {
          if (stopped) return
          stopped = true
          if (debounce) clearTimeout(debounce)
          if (sweep) clearTimeout(sweep)
          unwatchFile(local)
          activeEdits.delete(local)
          editCleanups.delete(local)
          // Last chance for bytes that changed after the final upload — the
          // sweep (or a window close) used to drop them silently with the temp
          // dir. Bounded, because a dead session must not hang the cleanup.
          if ((await mtimeNow()) > uploaded) await push()
          await Promise.race([chain, new Promise((r) => setTimeout(r, 20_000))])
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        }
        // watchFile polls mtime, so it also catches editors that save atomically
        // (write temp + rename), which fs.watch on the original path can miss.
        watchFile(local, { interval: 1000 }, (curr, prev) => {
          if (stopped) return
          if (curr.mtimeMs === prev.mtimeMs) return
          if (debounce) clearTimeout(debounce)
          debounce = setTimeout(() => {
            if (stopped) return
            armSweep()
            void push()
          }, 300)
        })
        activeEdits.add(local)
        editCleanups.set(local, stop)
        armSweep()
        return { ok: true }
      } catch (e) {
        return { ok: false, error: friendlyError((e as Error).message) }
      }
    }
  )
  handle(IPC.sftpOpenWith, async (_e, sessionId: string, path: string, name: string, program?: string) => {
    try {
      const remotePath = path
      // `name` becomes a path segment under the temp dir.
      if (!isSafeStagedName(name)) {
        return { ok: false, error: 'invalid-name' }
      }
      // Only an editor the user stored in settings may be launched from here;
      // otherwise this channel is a way to run any binary on the machine.
      // Checked before the download so a refusal costs nothing.
      if (program) {
        // The allow-list lives in main (native picker grants), not in settings:
        // a compromised renderer can write settings, but not add a grant.
        // Refuse script hosts/launchers: they would run the downloaded file.
        if (isUnsafeProgram(program) || !isAbsolute(program) || !existsSync(program)) {
          return { ok: false, error: 'program-not-allowed' }
        }
        if (!(await ensureExecutableGrants()).has(resolve(program))) {
          return { ok: false, error: 'program-not-allowed' }
        }
      } else if (isDangerousOpenName(name)) {
        return { ok: false, error: 'program-not-allowed' }
      }
      const dir = await mkdtemp(join(tmpdir(), 'xssh-open-'))
      const local = join(dir, name)
      try {
        await requireSshManager().downloadTree(sessionId, remotePath, dir, name, false)
      } catch (e) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        throw e
      }
      // One launch. The raw `.unref()` spawn that used to sit next to these two
      // calls opened the same file a second time (and, for an invalid binary,
      // emitted an unobserved 'error' on the ChildProcess).
      if (program) {
        try {
          await spawnDetached(program, [local])
        } catch (e) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
          return { ok: false, error: friendlyError((e as Error).message) }
        }
      } else {
        const openErr = await shell.openPath(local)
        if (openErr) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
          return { ok: false, error: friendlyError(openErr) }
        }
      }
      setTimeout(() => void rm(dir, { recursive: true, force: true }).catch(() => undefined), 30 * 60 * 1000)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })

  // (Drag-out IPC removed — see the note by the retired staging cache above.)

  // ---- Settings ----
  handle(IPC.settingsGet, (_e, key: string) => isRendererReadableKey(key) ? settings.get(key) : undefined)
  handle(IPC.settingsStatus, () => settings.status())
  handle(IPC.settingsSet, async (_e, key: string, value: unknown) => {
    // The settings map also holds the master-lock record, the connection audit
    // log and the persisted session history. Without this check the renderer
    // could overwrite any of them by key name.
    if (!isRendererSettableKey(key)) {
      return { ok: false, error: `refusing to write settings key: ${String(key)}` }
    }
    if (key === 'externalEditor') {
      if (
        typeof value !== 'string' ||
        (value !== '' && (isUnsafeProgram(value) || !(await ensureExecutableGrants()).has(resolve(value))))
      ) {
        return { ok: false, error: 'program-not-allowed' }
      }
    }
    if (key === 'fileOpeners') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'program-not-allowed' }
      }
      const grants = await ensureExecutableGrants()
      for (const [ext, program] of Object.entries(value as Record<string, unknown>)) {
        if (
          !/^[A-Za-z0-9._+-]{1,32}$/.test(ext) ||
          typeof program !== 'string' ||
          isUnsafeProgram(program) ||
          !grants.has(resolve(program))
        ) {
          return { ok: false, error: 'program-not-allowed' }
        }
      }
    }
    try {
      await settings.set(key, value)
    } catch {
      // A durable-write failure must reach the renderer: it optimistically
      // updated its copy, and "saved" that vanishes on the next launch is the
      // bug class this whole store exists to prevent.
      return { ok: false, error: 'settings-write-failed' }
    }
    // Only after the write landed: the renderer reverts its toggle on failure,
    // so main's behaviour must not change either.
    if (key === 'minimizeToTray') minimizeToTray = Boolean(value)
    return { ok: true }
  })
  handle(IPC.hostsProbe, async (_e, ids?: unknown) => {
    const all = await store.list()
    const want = Array.isArray(ids) ? new Set(ids.filter((x): x is string => typeof x === 'string')) : null
    const result = await probeHosts(want ? all.filter((h) => want.has(h.id)) : all)
    // Online hosts with no OS on record get identified in the background
    // (jump / proxy hosts aren't probed, so they're simply tried).
    const viaHop = new Set(all.filter((h) => h.jumpHostId || h.proxy).map((h) => h.id))
    void detectMissingOs(Object.keys(result).filter((id) => result[id] === 'online' || viaHop.has(id))).catch(() => undefined)
    return result
  })
  handle(IPC.themeSet, async (_e, pref: unknown) => {
    const value: ThemePref = pref === 'light' || pref === 'dark' ? pref : 'system'
    // Persist first: pinning the native theme before the write means a refused
    // or failed write still flips the title bar / scrollbars, and the renderer
    // would show a theme that the next launch silently reverts.
    try {
      await settings.set('theme', value)
    } catch {
      return {
        ok: false as const,
        dark: nativeTheme.shouldUseDarkColors,
        error: 'settings-write-failed'
      }
    }
    applyThemeSource(value)
    return { ok: true as const, dark: nativeTheme.shouldUseDarkColors }
  })
  handle(IPC.connLogList, async () => (await settings.get<ConnLogEntry[]>('connectionLog')) ?? [])
  handle(IPC.connLogClear, async () => {
    try {
      await settings.set('connectionLog', [])
      return { ok: true }
    } catch {
      // Durable write failed (or will, once SettingsStore propagates). Do not
      // tell the renderer the audit trail is gone.
      return { ok: false }
    }
  })

  // ---- App master-lock ----
  // Lock state lives in main; gating saved secrets is enforced in the HostStore
  // (getPassword/getPassphrase/exportJson) and in sshConnect below.
  handle(IPC.lockStatus, () => masterLock.status())
  handle(IPC.lockSetPassphrase, async (_e, passphrase: string) => {
    try {
      if (!passphrase) return { ok: false, error: 'passphrase-empty' }
      await masterLock.setPassphrase(passphrase)
      store.setLocked(masterLock.locked)
      return { ok: true, ...masterLock.status() }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  })
  handle(IPC.lockDisable, async (_e, passphrase: string) => {
    const ok = await masterLock.disable(passphrase)
    store.setLocked(masterLock.locked)
    return { ok, ...masterLock.status() }
  })
  handle(IPC.lockUnlock, async (_e, passphrase: string) => {
    const ok = await masterLock.unlock(passphrase)
    store.setLocked(masterLock.locked)
    return { ok, ...masterLock.status() }
  })
  handle(IPC.lockLockNow, () => {
    masterLock.lock()
    userVerify.clearSession()
    store.setLocked(masterLock.locked)
    // Locking can also close any sessions that used saved secrets? No — leave
    // live sessions running; the door is just shut for new discovery.
    return masterLock.status()
  })
  handle(IPC.lockReset, async (_e, passphrase: string) => {
    const ok = await masterLock.reset(passphrase)
    store.setLocked(masterLock.locked)
    return { ok, ...masterLock.status() }
  })
  handle(IPC.pickExecutable, async () => {
    const res = await dialog.showOpenDialog({
      title: await dl('pickEditor'),
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: await dl('filterExecutable'), extensions: ['exe', 'cmd', 'bat'] }]
          : []
    })
    if (res.canceled || !res.filePaths[0]) return
    // Only a program the user picked through the native dialog may ever be
    // launched by the editor/open-with channels. The renderer can read the
    // setting but cannot invent a new executable path.
    (await ensureExecutableGrants()).add(resolve(res.filePaths[0]))
    return res.filePaths[0]
  })
  handle(IPC.pickDirectory, async () => {
    const res = await dialog.showOpenDialog({
      title: await dl('pickBackupDir'),
      properties: ['openDirectory', 'createDirectory']
    })
    if (!res.canceled && res.filePaths[0]) await localAccess.grantDirectory(res.filePaths[0])
    return res.canceled ? undefined : res.filePaths[0]
  })

  // Opens a link from terminal output in the default browser. Restricted to
  // http/https on purpose: the URL comes from whatever the remote host printed,
  // and handing an arbitrary scheme to the OS would let it launch local
  // protocol handlers (file:, smb:, ms-*:).
  handle(IPC.openExternal, async (_e, url: string) => {
    if (!isWebUrl(url)) return false
    // openExternal REJECTS when the OS has no handler for the URL; an
    // unhandled rejection in main is fatal on current Node defaults.
    try {
      await shell.openExternal(url)
      return true
    } catch {
      return false
    }
  })

  // Native notification (session drop, transfer completion…). The renderer
  // decides when; main just honors the user's toggle.
  on(IPC.notify, async (_e, title: string, body: string, sound = false) => {
    if (await notifyEnabled()) notify(title, body, sound && (await notifySoundEnabled()))
  })

  // ---- Dialogs ----
  handle(IPC.pickKeyFile, async () => {
    const res = await dialog.showOpenDialog({
      title: await dl('pickPrivateKey'),
      properties: ['openFile', 'showHiddenFiles']
    })
    return res.canceled ? undefined : res.filePaths[0]
  })
  // ---- SSH key library ----
  /** Maps a KeyManager failure to a stable code the renderer can translate;
   *  anything else keeps the friendly message. */
  function keyFail(e: unknown): { ok: false; code?: KeyErrorCode; error?: string } {
    const msg = (e as Error)?.message ?? ''
    if (msg === 'invalid-key' || msg === 'bad-id' || msg === 'labels-corrupt' || msg === 'invalid-bits') return { ok: false, code: msg }
    return { ok: false, error: friendlyError(msg) }
  }
  handle(IPC.keysList, () => keyManager.list())
  handle(IPC.keysLabelsStatus, () => keyManager.labelsStatus())
  handle(
    IPC.keysGenerate,
    async (_e, opts: { name: string; type?: string; passphrase?: string; bits?: number }) => {
      try {
        return { ok: true, key: await keyManager.generate(opts) }
      } catch (e) {
        return keyFail(e)
      }
    }
  )
  handle(IPC.keysImport, async () => {
    const res = await dialog.showOpenDialog({
      title: await dl('importPrivateKey'),
      properties: ['openFile', 'showHiddenFiles']
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    try {
      return { ok: true, key: await keyManager.import(res.filePaths[0]) }
    } catch (e) {
      return keyFail(e)
    }
  })
  handle(IPC.keysDelete, async (_e, id: string) => {
    try {
      await keyManager.remove(id)
      return { ok: true }
    } catch (e) {
      return keyFail(e)
    }
  })
  handle(IPC.keysPublicKey, async (_e, id: string) => {
    try {
      const text = await keyManager.publicKey(id)
      if (!text) return { ok: false, code: 'no-pubkey' }
      return { ok: true, text }
    } catch (e) {
      return keyFail(e)
    }
  })
  // Appends a public key to the authorized_keys of several saved hosts. Each is
  // connected with its own saved credentials, the key written via a shell
  // quoted printf data, then the one-shot session is torn down.
  handle(IPC.keysPublish, async (_e, keyId: string, hostIds: string[]) => {
    let pub: string
    try {
      pub = (await keyManager.publicKey(keyId)).trim()
    } catch (e) {
      return keyFail(e)
    }
    if (!pub) return { ok: false, code: 'no-pubkey' }
    if (!sshManager) return { ok: false, code: 'not-ready' }
    let results: { host: string; ok: boolean; error?: string }[]
    try {
      results = await withTempHosts(hostIds, async (sid) => {
        const cmd = publishKeyCommand(pub)
        await requireSshManager().execCommand(sid, cmd)
      })
    } catch (e) {
      return keyFail(e)
    }
    return { ok: true, results }
  })

  // The inverse of publish: removes this key's line from authorized_keys on the
  // given hosts. Only the key type + base64 are used as the match (the comment
  // may contain arbitrary text that would break shell quoting). A host whose
  // authorized_keys doesn't contain the key is reported ok (nothing to do).
  handle(IPC.keysRevoke, async (_e, keyId: string, hostIds: string[]) => {
    let pub: string
    try {
      pub = (await keyManager.publicKey(keyId)).trim()
    } catch (e) {
      return keyFail(e)
    }
    if (!pub) return { ok: false, code: 'no-pubkey' }
    if (!sshManager) return { ok: false, code: 'not-ready' }
    const keyPart = pub.split(/\s+/).slice(0, 2).join(' ')
    let results: { host: string; ok: boolean; error?: string }[]
    try {
      results = await withTempHosts(hostIds, async (sid) => {
        // if/fi (not a bare &&-chain) so a host without authorized_keys exits 0
        // ("nothing to do") while a real failure (permissions, disk) exits non-zero.
        const cmd = `k=${JSON.stringify(keyPart)}; if [ -f "$HOME/.ssh/authorized_keys" ]; then awk -v k="$k" 'index($0,k)==0' "$HOME/.ssh/authorized_keys" > "$HOME/.ssh/authorized_keys.xssh" && cat "$HOME/.ssh/authorized_keys.xssh" > "$HOME/.ssh/authorized_keys" && rm -f "$HOME/.ssh/authorized_keys.xssh"; fi`
        await requireSshManager().execCommand(sid, cmd)
      })
    } catch (e) {
      return keyFail(e)
    }
    return { ok: true, results }
  })

  // ---- Update check (electron-updater, GitHub Releases feed) ----
  // 打包形态走 electron-updater(状态机见 src/main/updater.ts:检查、Windows 后台
  // 下载、下次退出安装;mac 只到 available 提示为止);开发模式返回稳定机器码
  // update-dev-mode。error 一律是 updater.ts 分类出的稳定机器码(原始异常全文只进
  // 主进程日志),friendlyError 对 kebab 码原样透传,三语文案由 renderer 出。
  handle(IPC.appCheckUpdate, async () => {
    const r = await appUpdater.check()
    if (r.ok) return r
    return { ...r, error: friendlyError(r.error ?? 'update-check-failed') }
  })
  // 更新状态机快照:设置面板打开时回读一次(自动检查可能早已跑完,广播只发增量,
  // 不回读就永远显示「版本未知」)。信任检查由 handle 内置的 isTrustedIpcSender 做。
  handle(IPC.appGetUpdateState, () => appUpdater.state())
  handle(IPC.appGlobalShortcut, (_e, accelerator: string) => setGlobalShowHide(accelerator))
}

// ---- Global (system-wide) show/hide hotkey ----
let globalAccel = ''
/** Toggles the main window: focused+visible -> hide, otherwise show+focus. */
function toggleMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isVisible() && mainWindow.isFocused()) mainWindow.hide()
  else {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
}
/** Registers (or clears, with '') the global show/hide accelerator. */
function setGlobalShowHide(accel: string): { ok: boolean; error?: string } {
  const acc = accel.trim()
  if (acc === globalAccel) return { ok: true }
  const prev = globalAccel
  // Register the new accelerator before dropping the old one: a failed
  // replacement (taken by another app, invalid chord) used to leave the
  // previously working hotkey unregistered while the UI still showed it.
  if (acc) {
    try {
      const okReg = globalShortcut.register(acc, toggleMainWindow)
      // No message: the renderer has a translated one for exactly this case, and
      // a hard-coded Chinese string here would override it for English users.
      if (!okReg) return { ok: false }
    } catch (e) {
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  }
  if (prev) globalShortcut.unregister(prev)
  globalAccel = acc
  return { ok: true }
}
async function applyGlobalShowHideFromSettings(): Promise<void> {
  const accel = (await settings.get<string>('globalShowHideAccel')) ?? ''
  if (!accel) return
  const r = setGlobalShowHide(accel)
  if (r.ok) return
  if (await notifyEnabled()) {
    notify(await dl('globalShortcutFailTitle'), await dl('globalShortcutFailBody'))
  }
}

// Several instances may run side by side, so nothing here may touch storage
// that Chromium locks to a single process (see UiPrefs in shared/types).
// ---- Single instance ----
// There was no lock, so double-clicking the icon — or launching while the app is
// tucked into the tray, which is the whole point of `minimizeToTray` — started a
// SECOND process over the same userData. Both hold their own in-memory copy of
// hosts.json / settings.json, and every save replaces the whole file, so
// whichever instance writes last silently drops the other's new host while BOTH
// writes report success. A second process also re-ran the startup temp sweep and
// the master-lock secret discovery against live state.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    // A second launch means "bring the app to me", not "open another one".
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      if (!mainWindow.isVisible()) mainWindow.show()
      mainWindow.focus()
    }
    // Honour what this launch actually asked for (an x-ssh:// URL, a -c target)
    // by routing it into the window that is already open.
    const target = readLaunchTarget(argv.slice(1))
    if (target) pushLaunchTarget(target)
  })
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return
  // Windows/Linux: no native menu bar (Alt should not reveal File/Edit/View…).
  // macOS: keep a minimal role-based menu so Cmd+C/V/X/A/Z still work in DOM
  // inputs (on macOS those route through the application menu's key equivalents).
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
    )
  } else {
    Menu.setApplicationMenu(null)
  }
  registerIpc()
  // Defense in depth: the renderer uses no permission-gated web APIs (clipboard
  // and file dialogs go through IPC), and Electron's default handler grants
  // permission requests. Deny everything explicitly.
  const appSession = session.defaultSession
  appSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  appSession.setPermissionCheckHandler(() => false)
  // VcXsrv needs ~15 s to bind :6000 on a cold start — much longer than a
  // remote clipboard read will wait. If one is installed, boot it now so the
  // first paste after ticking "X11 forwarding" already succeeds. Set
  // XSSH_X11_AUTOSTART=0 to manage the server yourself.
  void (async () => {
    try {
      if (!findXServer()) return
      const t = localX11Target()
      // Warm the server we would actually spawn, i.e. on loopback: $DISPLAY
      // may name another host, which this machine cannot start a server for.
      void ensureLocalXServer({ host: '127.0.0.1', port: t.port, display: t.display })
    } catch {
      /* X server discovery must never delay startup. */
    }
  })()
  // Shrink a settings.json that grew under the old count-only history cap.
  // Existing installs carry up to ~100 MB of session buffers; settings.json is
  // rewritten whole on every settings write, and at that size the rename step
  // starts failing on Windows — which surfaced as unrelated saves reporting
  // failure. Best-effort: a pruned history must never block startup.
  void (async () => {
    try {
      const existing = await settings.get<{ label: string; text: string }[]>('sessionHistory')
      if (!Array.isArray(existing) || existing.length === 0) return
      const capped = capHistory(existing)
      const size = (xs: { text?: string }[]): number =>
        xs.reduce((n, e) => n + (e.text?.length ?? 0), 0)
      // Same count does not mean same size — entries may have been trimmed.
      if (capped.length === existing.length && size(capped) >= size(existing)) return
      await settings.set('sessionHistory', capped)
    } catch {
      /* ignore */
    }
  })()
  // Register as the handler for x-ssh:// URLs so a link/`start x-ssh:…` can
  // launch the app straight into a connection. Kept best-effort: registration
  // needs a packaged exe path and may fail harmlessly in dev.
  try {
    if (process.defaultApp) {
      if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [process.argv[1]])
      }
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL)
    }
  } catch {
    /* protocol registration unsupported here — CLI -c still works */
  }
  // (open-url is registered at module scope — it fires before 'ready' on a
  // cold launch.)
  // macOS relaunches the app with a URL when already running.
  const initialTarget = readLaunchTarget(process.argv.slice(1))
  if (initialTarget) pendingTargets.push(initialTarget)
  // Load the master-lock state so a locked app stays locked across restarts;
  // store.setLocked() gates saved-secret discovery immediately.
  await masterLock.load()
  store.setLocked(masterLock.locked)
  minimizeToTray = (await settings.get<boolean>('minimizeToTray')) === true
  // Warm the hosts cache while the window is still being built, so the
  // renderer's first list() call answers from memory instead of the disk.
  void store.list().catch(() => undefined)
  // Kick off the auto-backup timer (no-op unless autoBackup is enabled).
  void scheduleAutoBackup().catch(() => undefined)
  void applyGlobalShowHideFromSettings().catch(() => undefined)
  // Sweep temp dirs left by drag-out / edit / open-with from a prior run.
  void sweepTempDirs()
  const [saved, prefs] = await Promise.all([
    settings.get<SavedBounds>('windowBounds'),
    readUiPrefs()
  ])
  applyThemeSource(prefs.theme)
  createWindow(saved, prefs)
  // 更新链路:打包形态按「启动时自动检查更新」设置做静默检查(Windows 后台下载,
  // 下次退出安装;mac 只提示)。开发模式直接短路。永不阻塞启动。
  // 必须排在 createWindow 之后:broadcast 只发给已存在的窗口,早于建窗的自动检查
  // 结果(available/error)会整个丢掉,设置面板又只在挂载时收不到回读就只能显示「版本未知」。
  void appUpdater.start().catch(() => undefined)

  // Finer network-health trigger: when the machine wakes from sleep the network
  // may have dropped while the app was suspended. Nudge every renderer to
  // re-evaluate connectivity so dropped sessions retry (mirrors the online/offline
  // listeners already wired in the renderer).
  powerMonitor.on('resume', () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IPC.appOnlineChanged, true)
    }
  })
  powerMonitor.on('unlock-screen', () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IPC.appOnlineChanged, true)
    }
  })
  powerMonitor.on('lock-screen', () => {
    userVerify.clearSession()
  })
  powerMonitor.on('suspend', () => {
    userVerify.clearSession()
  })

  app.on('activate', () => {
    // Re-read: the theme / language and the window bounds may have changed
    // since launch (macOS keeps the app alive with no window; bounds are saved
    // on close, so the startup snapshot would reopen the old size / position).
    const existing = BrowserWindow.getAllWindows()[0]
    if (existing && !existing.isDestroyed()) {
      // Hidden by "minimize to tray" close or minimized: bring it back instead
      // of doing nothing (a Dock click on a hidden window used to look dead).
      if (existing.isMinimized()) existing.restore()
      if (!existing.isVisible()) existing.show()
      existing.focus()
      return
    }
    void Promise.all([settings.get<SavedBounds>('windowBounds'), readUiPrefs()]).then(([bounds, p]) =>
      createWindow(bounds, p)
    )
  })
})

// 退出前等设置写完。关窗时会存 windowBounds(不 await),紧接着 app 退出 —— 进程在写
// settings.json 的半路被结束,文件只剩半截,下次启动所有设置都读不出来(外部编辑器、片段……
// 「过一阵就丢」就是这么来的)。这里拦一下,最多等 3 秒再真正退出。
// 拦在 will-quit:它在所有窗口都关掉之后才来,关窗时排进去的那次写已经在队列里了
// (托盘「退出」也是先关窗再到这里)。
app.on('before-quit', () => {
  quitting = true
  // 「下次退出时安装」不在这里手动触发 quitAndInstall,完全交给
  // autoInstallOnAppQuit:electron-updater 在启用该选项时自己挂了退出钩子
  // (node_modules/electron-updater/out/BaseUpdater.js:69-89 addQuitHandler,
  // 装的时候 install(true, false) —— 静默、不弹向导)。这里曾手动再调一次
  // quitAndInstall(false, true),有两宗罪:①本仓 will-quit 为等设置写完会
  // preventDefault 后再 quit 一次,before-quit 会派发多轮,手动那次撞上
  // 「已调过」分支时 electron-updater 会把 quitAndInstallCalled 重置回 false
  // (BaseUpdater.js:24-26),重新给内建钩子放行 → 可能并发起两个安装器;
  // ②isSilent=false 会弹安装向导,与「下次退出自动安装」的界面文案相左。
  // (mac 本来就走不到安装:allowsAutoDownload 对非 win32 恒 false,不触发下载/安装。)
  // 0.8.2 补充:光删手动调用只修好【0.8.1 起的客户端】的调用形态;旧客户端(≤0.8.0)
  // 拉安装器时仍带非静默参数,而当时产物是 oneClick:false 辅助向导 → 退出照样弹三页
  // 向导。所以 0.8.2 把产物本身钉成 oneClick:true(package.json build.nsis):模板里
  // 没有任何可选页,谁来拉都不弹向导;仍是 per-user,老安装(%LOCALAPPDATA%\Programs\
  // X-SSH)从注册表读路径原地升级。这里依旧不许再手动调 quitAndInstall。
})

let settingsFlushed = false
app.on('will-quit', (e) => {
  if (settingsFlushed) return
  e.preventDefault()
  settingsFlushed = true
  // A window's external-edit last push (win.on('closed')) or a crashed
  // renderer's may still be in flight; wait for them too, or quitting silently
  // drops the save. Longer bound when one is pending (its own cap is 10 s).
  const pending = [...pendingEditFlushes]
  const timeout = new Promise<void>((r) => setTimeout(r, pending.length ? 10_000 : 3000))
  void Promise.race([Promise.all([settings.flush(), ...pending]), timeout]).finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
