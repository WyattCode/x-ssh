import { readFile, stat, lstat, readdir, mkdir, unlink, rename } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { randomUUID, createHash, randomBytes } from 'node:crypto'
import { createServer, createConnection, type Server, Socket } from 'node:net'
import { Duplex, Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Client, type ClientChannel, type SFTPWrapper } from 'ssh2'
import type { Writable } from 'node:stream'
import type { WriteStream } from 'node:fs'
import type { WebContents } from 'electron'
import { IPC } from '../shared/ipc'
import { isValidForwardPort, isValidForwardRule } from '../shared/forwards'
import type {
  ConnectParams,
  ConnectResult,
  HostForward,
  ForwardMode,
  ForwardErrorCode,
  JumpConfig,
  ProxyConfig,
  SessionEvent,
  SftpList,
  SftpProgress,
  UploadOverwrite
} from '../shared/types'
import { KnownHosts } from './knownHosts'
import {
  friendlyError,
  isAuthConnectError,
  isTransientConnectError,
  penaltyRetryDelayMs,
  passphraseConnectCode
} from './friendlyError'
import { COMPARE_METRICS, compareCommands, type CompareMetric } from '../shared/compare'
import { posixJoin, parentOf, clampConcurrency, buildPackCommand, buildExtractCommand, treeDirMode, uploadStreamOptions } from '../shared/fsUtils'
import { isLoopbackHost, localX11Target, parseX11Hello, readLocalX11Cookie, rewriteX11Hello } from './x11'
import { ensureLocalXServer } from './x11Server'

/** Streams a local file through SHA-256 and resolves its lowercase hex digest. */
function sha256File(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    const s = createReadStream(p)
    s.on('data', (d: Buffer | string) => h.update(d))
    s.on('end', () => resolve(h.digest('hex')))
    s.on('error', reject)
  })
}

interface AuditEntry {
  at: number
  event: 'transfer' | 'forward'
  host: string
  port: number
  username: string
  detail: string
  bytes?: number
}

interface Session {
  auditIdentity?: Pick<AuditEntry, 'host' | 'port' | 'username'>
  id: string
  client: Client
  stream?: ClientChannel
  sftp?: SFTPWrapper
  sftpPromise?: Promise<SFTPWrapper>
  /** While true, stdout is held back until the shell-integration clear marker
   *  appears, so the injected setup line never reaches the terminal (no flash). */
  suppressing?: boolean
  suppressBuf?: string
  suppressTimer?: NodeJS.Timeout
  /** Set once the renderer says it is listening for this session (sshAttach).
   *  Until then output is parked in pendingBuf — an sshData sent before the
   *  renderer's listener exists is silently dropped by ipcRenderer. */
  attached?: boolean
  pendingBuf?: string
  /** Active local port-forward servers, torn down on disconnect. */
  forwardServers?: Server[]
  /** Remote (-R) forwards: remote-listen port → handler for an accepted socket. */
  remoteForwards?: Map<number, (socket: Duplex) => void>
  /** Sockets/channels opened by a forward, destroyed with the session. */
  forwardSockets?: Set<Duplex>
  ruleSockets?: Map<string, Set<Duplex>>
  /** Port forwards added at runtime (keyed `mode:localPort`), so they can be
   *  tracked and removed; also lets us tell runtime from host-configured rules. */
  runtimeRules?: Map<string, { mode: ForwardMode; localPort: number; remoteHost: string; remotePort: number; servers: Server[] }>
  /** Human label for history results (user@host[:port]). */
  label?: string
  /** Recent raw output, capped, for cross-session history search. */
  history?: { chunks: string[]; size: number; head: number }
  /** Set once the shell channel closes normally (e.g. the user typed `exit`),
   *  so a subsequent client close is classified as intentional, not a drop. */
  shellExit?: boolean
  /** Append-only stream writing this session's output to a local log file. */
  logWrite?: WriteStream
  /** Whether output is currently being captured to the log file. */
  logging?: boolean
}

/** One tree entry: size + mtime; `link` marks a local symlink (present, never uploaded). */
type TreeEntry = { size: number; mtimeMs: number; link?: boolean }

/** A running continuous-sync watcher (polls both trees for changes). */
interface WatchSyncState {
  sessionId: string
  localDir: string
  remoteDir: string
  mode: 'up' | 'down' | 'both'
  deleteExtras: boolean
  /** Baseline snapshots (rel → {size, mtimeMs}) from the last completed pass. */
  baselineLocal: Map<string, TreeEntry>
  baselineRemote: Map<string, TreeEntry>
  timer: ReturnType<typeof setTimeout> | null
  busy: boolean
}

/** A connect() failure caused by a host-key rejection. Carries the machine
 *  code and fingerprint (plus which hop, for jumps) so connect() can pass
 *  them on in ConnectResult. */
export class KeyError extends Error {
  code?: string
  key?: string
  keyHost?: string
  keyPort?: number
  transient?: boolean
  retryDelayMs?: number
  constructor(
    message: string,
    opts?: {
      code?: string
      key?: string
      keyHost?: string
      keyPort?: number
      transient?: boolean
      retryDelayMs?: number
    }
  ) {
    super(message)
    Object.assign(this, opts)
  }
}

/**
 * Owns all live SSH connections. One shell channel per session.
 * Data flows: renderer keystroke -> write(); server output -> IPC sshData.
 */
export class SshManager {
  private sessions = new Map<string, Session>()
  /** In-flight file aborts per job id (a job may transfer several files at once). */
  private jobAborts = new Map<string, Set<() => void>>()
  /** Job ids the user asked to cancel; workers stop between files. */
  private cancelledJobs = new Set<string>()
  /** Job ids the user asked to pause; their streams are held mid-file. */
  private pausedJobs = new Set<string>()
  /** jobId → bytes/sec cap (0 = unlimited), applied via a leaky-bucket. */
  private jobRate = new Map<string, number>()
  /** Leaky-bucket state per job, shared by every stream of that job (a folder
   *  transfer runs several files at once; per-stream buckets let
   *  concurrency × rate through). */
  private jobBuckets = new Map<string, { windowStart: number; windowBytes: number; lastRate: number }>()
  /** jobId → sessionId, so progress events can be tagged for the right pane. */
  private jobSession = new Map<string, string>()
  /** Jobs that run silently (continuous sync) — progress is not sent to the UI. */
  private quietJobs = new Set<string>()
  /** Active continuous-sync watchers keyed by watch id. */
  private watchSyncs = new Map<string, WatchSyncState>()
  /** Connection multiplexing: one shared ssh2 Client per host-key, opened on
   *  demand (opt-in via the `multiplex` param). refs counts live sessions. */
  private masters = new Map<string, { client: Client; refs: number; sessions: Set<string>; jumpClient: Client | null; sock?: Duplex }>()
  /** Files transferred concurrently within one job. */
  private static readonly CONCURRENCY = 4
  /** How far a job's tree walk may run ahead of its transfer workers. */
  private static readonly QUEUE_MAX = 2000

  private masterKey(params: ConnectParams): string {
    const port = params.port || 22
    return `${params.username}@${params.host}:${port}`
  }

  /** Pauses/resumes a single transfer job (held mid-file). */
  pauseTransfer(id: string, paused: boolean): void {
    // Only live jobs (same guard as cancelTransfer): pausing an unknown or
    // finished id would leak a set entry for the life of the process.
    if (!this.jobSession.has(id)) return
    if (paused) this.pausedJobs.add(id)
    else this.pausedJobs.delete(id)
  }
  /** Pauses/resumes every live transfer job at once. Bulk mutation of the same
   *  paused set (not an independent flag) so an individual resume after a
   *  pause-all still works — a separate `pausedAll` mask would pin everything
   *  paused and silently swallow per-job resumes. */
  pauseAll(paused: boolean): void {
    if (paused) for (const id of this.jobSession.keys()) this.pausedJobs.add(id)
    else this.pausedJobs.clear()
  }
  /** Sets the byte-rate cap (bytes/sec) for a job; 0 removes the cap. */
  setTransferRate(id: string, bytesPerSec: number): void {
    if (!this.jobSession.has(id)) return
    if (bytesPerSec > 0) this.jobRate.set(id, bytesPerSec)
    else this.clearJobRate(id)
  }
  /** Drops a job's rate cap and its shared leaky-bucket state. */
  private clearJobRate(id: string): void {
    this.jobRate.delete(id)
    this.jobBuckets.delete(id)
  }
  /** True when a job is currently paused (globally or individually). Only live,
   *  panel-tracked jobs are pausable — silent helper transfers (drag-out,
   *  editor save-back) use throwaway ids outside jobSession and must never be
   *  affected by a global pause or a stray pauseAll. */
  private isPaused(id: string): boolean {
    if (!this.jobSession.has(id)) return false
    return this.pausedJobs.has(id)
  }

  /** Cancels a transfer job: stops its loop and aborts every in-flight file. */
  cancelTransfer(id: string): void {
    // Only mark live jobs (jobSession holds an entry for the job's lifetime);
    // a cancel for an already-finished job would otherwise leak a set entry.
    if (!this.jobSession.has(id)) return
    this.cancelledJobs.add(id)
    this.jobAborts.get(id)?.forEach((abort) => abort())
  }
  /** Live session ids (snapshot): used to tear down exactly what a crashed renderer owned. */
  sessionIds(): string[] {
    return [...this.sessions.keys()]
  }
  /** Cancels live transfer jobs belonging to the given sessions only (a reloaded
   *  renderer's fresh jobs must survive a crashed renderer's teardown). */
  cancelTransfersForSessions(sessionIds: Iterable<string>): void {
    const ids = new Set(sessionIds)
    for (const [jobId, sessionId] of [...this.jobSession]) {
      if (ids.has(sessionId)) this.cancelTransfer(jobId)
    }
  }

  constructor(
    private readonly sender: WebContents,
    private readonly knownHosts: KnownHosts,
    private readonly auditSink?: (entry: AuditEntry) => Promise<void> | void,
    private readonly assertLocal?: (path: string) => Promise<void>
  ) {}

  private readonly jobAudits = new Map<string, { identity?: Session['auditIdentity']; direction: 'up' | 'down'; terminal: boolean }>()

  private registerJob(id: string, sessionId: string, direction: 'up' | 'down'): void {
    this.jobSession.set(id, sessionId)
    this.jobAudits.set(id, { identity: this.sessions.get(sessionId)?.auditIdentity, direction, terminal: false })
  }

  private finishJobAudit(id: string): void {
    const job = this.jobAudits.get(id)
    if (job && !job.terminal) this.writeAudit(job.identity, 'transfer', `${job.direction} failed-before-completion`)
    this.jobAudits.delete(id)
  }

  private writeAudit(identity: Session['auditIdentity'], event: AuditEntry['event'], detail: string, bytes?: number): void {
    if (!identity || !this.auditSink) return
    try { void Promise.resolve(this.auditSink({ ...identity, at: Date.now(), event, detail, bytes })).catch(() => undefined) } catch { /* Audit failures must not break transport cleanup. */ }
  }

  private audit(sessionId: string, event: AuditEntry['event'], detail: string, bytes?: number): void {
    this.writeAudit(this.sessions.get(sessionId)?.auditIdentity, event, detail, bytes)
  }

  private emit(event: SessionEvent): void {
    if (!this.sender.isDestroyed()) {
      this.sender.send(IPC.sshEvent, event)
    }
  }

  /** Largest buffer any single session may hold back (suppress + pre-attach). */
  private static readonly MAX_BUF = 65536
  /** Cap of retained output per session for cross-session history search. */
  private static readonly HISTORY_MAX = 256 * 1024

  private sendData(id: string, chunk: string): void {
    const session = this.sessions.get(id)
    if (session && chunk) {
      const h = session.history ??= { chunks: [], size: 0, head: 0 }
      h.chunks.push(chunk)
      h.size += chunk.length
      while (h.size > SshManager.HISTORY_MAX) {
        const excess = h.size - SshManager.HISTORY_MAX
        const first = h.chunks[h.head]
        if (first.length <= excess) { h.size -= first.length; h.chunks[h.head++] = '' }
        else {
          // Cut at a line boundary: a replay (attach after a pane remount) that
          // starts mid-line / mid-escape-sequence / mid-surrogate showed garbage.
          const nl = first.indexOf('\n', excess)
          const cut = nl >= 0 && nl - excess < 4096 ? nl + 1 : excess
          h.chunks[h.head] = first.slice(cut)
          h.size -= cut
        }
      }
      if (h.head > 1024) { h.chunks = h.chunks.slice(h.head); h.head = 0 }
    }
    // Live log-to-file: append every byte to the session's log if enabled.
    if (session?.logWrite && session.logging) {
      session.logWrite.write(chunk)
    }
    // The renderer only subscribes to sshData after connect() resolves and the
    // pane has rendered its terminal, so everything the shell emits before that
    // (MOTD, first prompt) would be dropped. Park it until sshAttach arrives.
    if (session && !session.attached) {
      const buf = (session.pendingBuf ?? '') + chunk
      // Cap like the suppress path does, keeping the tail: if a shell floods
      // before anyone is listening, the freshest output is what's worth showing.
      session.pendingBuf = buf.length > SshManager.MAX_BUF ? buf.slice(-SshManager.MAX_BUF) : buf
      return
    }
    if (!this.sender.isDestroyed()) {
      this.sender.send(IPC.sshData, { sessionId: id, data: chunk })
    }
  }

  /** The renderer's terminal for this session is now listening: stop parking
   *  output and flush what arrived since the shell opened. */
  attach(sessionId: string, preamble = ''): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    if (session.attached) {
      // A terminal was mounted again for a live session (its tab went side by side,
      // so the pane tree changed shape and the old terminal was torn down). Give the
      // new one what the old was showing: the retained output, replayed in order,
      // after the mode preamble the old terminal saved (the head of the retained
      // output may no longer contain the sequences that set those modes).
      const h = session.history
      const text = h ? h.chunks.slice(h.head).join('') : ''
      // Re-assert the alternate screen only when the replay itself no longer
      // contains the switch into it. Prepending ?1049h while the replay still
      // has its own would draw the normal-screen output into the alt buffer and
      // then erase it (the replay's ?1049h clears) — the normal screen would be
      // gone when the app exits.
      const hasAltEnter = /\x1b\[\?(?:1049|1047|47)h/.test(text)
      const pre = hasAltEnter ? preamble.replace('\x1b[?1049h', '') : preamble
      const data = pre + text
      if (data && !this.sender.isDestroyed()) this.sender.send(IPC.sshData, { sessionId, data })
      return
    }
    session.attached = true
    const buf = session.pendingBuf
    session.pendingBuf = undefined
    // Straight to the renderer: sendData would append this text to the history and
    // the log a second time (it was recorded when it first arrived), and a later
    // replay would then show it twice.
    if (buf && !this.sender.isDestroyed()) this.sender.send(IPC.sshData, { sessionId, data: buf })
  }

  /** The human label (user@host[:port]) for a session, if still live. */
  label(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.label
  }

  /** Begins appending a session's live output to a local log file (that file's
   *  dir must exist). Returns false if the session is gone or already logging. */
  startLog(sessionId: string, path: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || session.logWrite) return false
    try {
      const ws = createWriteStream(path, { flags: 'a' })
      session.logWrite = ws
      session.logging = true
      ws.on('error', () => {
        // A failed write (dir removed / disk full) shouldn't crash the session;
        // stop logging and tell the renderer, so its "logging on" caption and
        // the next Start/Stop toggle don't lie. Clearing logWrite also lets a
        // later startLog open a fresh file instead of returning false forever.
        session.logging = false
        try {
          ws.end()
        } catch {
          /* already closed */
        }
        if (session.logWrite === ws) {
          session.logWrite = undefined
          if (!this.sender.isDestroyed()) {
            this.sender.send(IPC.sessionLogFailed, { sessionId })
          }
        }
      })
      return true
    } catch {
      return false
    }
  }

  /** Stops logging a session and flushes/closes its log stream. */
  stopLog(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session?.logWrite) return
    session.logging = false
    session.logWrite.end()
    session.logWrite = undefined
  }

  /** stdout path: while suppressing, buffer until the shell-integration clear
   *  marker, then forward only from that clear onward (drops the echoed setup). */
  private emitData(id: string, chunk: string): void {
    const session = this.sessions.get(id)
    if (session?.suppressing) {
      session.suppressBuf = (session.suppressBuf ?? '') + chunk
      const CLR = '\x1b[2J'
      const mi = session.suppressBuf.indexOf(CLR)
      if (mi === -1) {
        // Cap the buffer so a shell that never emits the marker can't grow it forever.
        if (session.suppressBuf.length > SshManager.MAX_BUF) this.stopSuppress(id, true)
        return
      }
      const after = session.suppressBuf.slice(mi + CLR.length)
      this.stopSuppress(id, false)
      this.sendData(id, '\x1b[2J\x1b[H' + after)
      return
    }
    this.sendData(id, chunk)
  }

  private stopSuppress(id: string, flush: boolean): void {
    const session = this.sessions.get(id)
    if (!session?.suppressing) return
    if (session.suppressTimer) {
      clearTimeout(session.suppressTimer)
      session.suppressTimer = undefined
    }
    session.suppressing = false
    const buf = session.suppressBuf ?? ''
    session.suppressBuf = ''
    if (flush && buf) this.sendData(id, buf)
  }

  /** Base ssh2 config shared by the target and any jump hop. */
  private static baseConfig(
    host: string,
    port: number,
    username: string,
    keepaliveMs: number | undefined,
    readyTimeoutMs?: number
  ): Record<string, unknown> {
    return {
      host,
      port,
      username,
      keepaliveInterval: keepaliveMs ?? 20_000,
      readyTimeout: readyTimeoutMs ?? 20_000,
      hostHash: 'sha256'
    }
  }

  /** Builds the authentication fields of an ssh2 config for a given auth scheme. */
  private async authConfig(
    auth: ConnectParams['auth'],
    keyPath: string | undefined,
    passphrase: string | undefined,
    password: string | undefined
  ): Promise<Record<string, unknown>> {
    if (auth === 'key') {
      if (!keyPath) throw new Error('no-private-key')
      const cfg: Record<string, unknown> = { privateKey: await readFile(keyPath) }
      if (passphrase) cfg.passphrase = passphrase
      return cfg
    }
    if (auth === 'password') return { password: password ?? '' }
    return {
      agent:
        process.env.SSH_AUTH_SOCK ||
        (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)
    }
  }

  /** Pipes a Multiplexed 'read channel' into a stream ssh2's `sock` option can use. */
  private static makeSocketBridge(channel: ClientChannel): Duplex {
    let closed = false
    const bridge = new Duplex({
      read() {
        channel.resume()
      },
      write(chunk, enc, cb) {
        if (closed) return cb(new Error('channel-closed'))
        const ok = channel.write(chunk, enc as BufferEncoding)
        if (ok) cb()
        else channel.once('drain', () => cb())
      },
      final(cb) {
        channel.end()
        cb()
      },
      destroy(err, cb) {
        if (!closed) {
          closed = true
          channel.destroy()
        }
        cb(err)
      }
    })
    channel.on('data', (d: Buffer) => {
      if (!bridge.push(d)) channel.pause()
    })
    channel.on('end', () => bridge.push(null))
    channel.on('error', (e: Error) => bridge.destroy(e))
    channel.on('close', () => {
      if (!bridge.destroyed) bridge.destroy()
    })
    return bridge
  }

  /** Connects to a jump host, authenticates, and returns a tunneled `sock` for
   *  the target ssh2 Client to connect through (ProxyJump).
   *  The jump's host key is verified the same way as the target's: an unknown
   *  or changed key refuses to send the user's credential through a tunnel, and
   *  the reason travels back as {@link KeyError} so connect() surfaces it with a
   *  code + fingerprint. (The verifier here does not record a first key.) */
  private connectJump(
    jump: JumpConfig,
    targetHost: string,
    targetPort: number
  ): Promise<{ sock: Duplex; client: Client }> {
    return new Promise((res, rej) => {
      const client = new Client()
      const config = SshManager.baseConfig(
        jump.host,
        jump.port,
        jump.username,
        jump.keepaliveMs,
        jump.readyTimeoutMs
      )
      let keyRejected = false
      let keyUnknown = false
      let lastKey = ''
      // Same normalization as the target verifier.
      config.hostVerifier = (
        keyOrHash: string | Buffer,
        cb: (valid: boolean) => void
      ): void => {
        // Same normalization as the target's verifier in connect().
        const hashedKey = Buffer.isBuffer(keyOrHash)
          ? createHash('sha256').update(keyOrHash).digest('hex')
          : keyOrHash
        if (!this.knownHosts.get(jump.host, jump.port)) {
          keyRejected = true
          keyUnknown = true
          lastKey = hashedKey
          this.noteRejected(jump.host, jump.port, hashedKey)
          return cb(false)
        }
        if (this.knownHosts.accepts(jump.host, jump.port, hashedKey)) return cb(true)
        this.noteRejected(jump.host, jump.port, hashedKey)
        keyRejected = true
        lastKey = hashedKey
        cb(false)
      }
      let settled = false
      const fail = (
        msg: string,
        keyErr?: {
          code?: string
          key?: string
          keyHost?: string
          keyPort?: number
          transient?: boolean
          retryDelayMs?: number
        }
      ): void => {
        if (settled) return
        settled = true
        client.end()
        rej(new KeyError(msg, keyErr))
      }
      this.authConfig(jump.auth, jump.keyPath, jump.passphrase, jump.password)
        .then((auth) => {
          Object.assign(config, auth)
          client.connect(config)
        })
        .catch((e) => {
          const raw = (e as Error).message
          fail(friendlyError(raw), {
            code: raw === 'no-private-key'
              ? 'no-private-key'
              : (passphraseConnectCode(raw, !!jump.passphrase) ??
                (isAuthConnectError(raw) ? 'auth_failed' : undefined))
          })
        })
      client.on('close', () => {
        // Closed before ready / before the tunnel opened with no 'error' event:
        // settle instead of hanging until the outer connect timeout.
        fail('jump-connect-failed', { code: 'jump-connect-failed' })
      })
      client.on('error', (err) => {
        if (!keyRejected) {
          const raw = err.message
          return fail(friendlyError(raw), {
            code: passphraseConnectCode(raw, !!jump.passphrase) ??
              (isAuthConnectError(raw) ? 'auth_failed' : undefined),
            transient: isTransientConnectError(raw),
            retryDelayMs: penaltyRetryDelayMs(raw)
          })
        }
        const jumpKeyCode = keyUnknown ? 'host_key_unknown' : 'host_key_changed'
        fail(jumpKeyCode, {
          code: jumpKeyCode,
          key: lastKey,
          keyHost: jump.host,
          keyPort: jump.port || 22
        })
      })
      client.on('ready', () => {
        // The hop can accept the SSH connection yet never answer the channel
        // open — a firewall dropping the target is the usual cause — and ssh2
        // has no timeout of its own, so connect() would never settle.
        const timer = setTimeout(() => fail('jump-forward-timeout', { code: 'jump-forward-timeout' }), this.jumpForwardTimeoutMs)
        timer.unref?.()
        this.safeForwardOut(client,
          '127.0.0.1',
          0,
          targetHost,
          targetPort,
          (err, channel) => {
            clearTimeout(timer)
            if (err) return fail('jump-connect-failed', { code: 'jump-connect-failed' })
            if (settled) {
              channel.close()
              client.end()
              return
            }
            settled = true
            const sock = SshManager.makeSocketBridge(channel)
            // When the tunnel dies, make sure the hop connection goes with it.
            sock.on('close', () => {
              if (!sock.destroyed) client.end()
            })
            res({ sock, client })
          }
        )
      })
    })
  }

  /** Establishes a tunneled socket to the SSH target through an HTTP/SOCKS5
   *  proxy, for ssh2's `sock` option. Handles both handshake protocols and
   *  optional proxy auth. */
  private connectProxy(
    proxy: ProxyConfig,
    targetHost: string,
    targetPort: number,
    /** Handed the socket at once, so a caller can close it mid-handshake. */
    track?: (sock: Socket) => void
  ): Promise<Socket> {
    return new Promise((res, rej) => {
      const sock = createConnection({ host: proxy.host, port: proxy.port })
      track?.(sock)
      let settled = false
      // A proxy that accepts the connection but never answers the handshake
      // must not hang the connect forever.
      const handshakeTimer = setTimeout(() => fail('proxy-handshake-timeout'), this.proxyHandshakeTimeoutMs)
      const fail = (msg: string): void => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        sock.destroy()
        rej(new Error(msg))
      }
      sock.on('error', (e) => fail(friendlyError(e.message)))
      // Proxy closed the connection mid-handshake without an error (or the
      // caller destroyed the socket): settle now instead of leaving the promise
      // to the 15 s handshake timer.
      sock.on('close', () => fail('conn-closed'))
      sock.on('connect', () => {
        const ok = (): void => {
          if (settled) return
          settled = true
          clearTimeout(handshakeTimer)
          res(sock)
        }
        if (proxy.type === 'socks5') this.socks5Handshake(sock, proxy, targetHost, targetPort)
          .then(ok)
          .catch((e) => fail((e as Error).message))
        else this.httpConnectHandshake(sock, proxy, targetHost, targetPort)
          .then(ok)
          .catch((e) => fail((e as Error).message))
      })
    })
  }

  /** SOCKS5: greeting + method negotiation, then CONNECT to the target.
   *  Buffers across TCP fragments and re-injects any tunnel bytes that arrive
   *  bundled with the CONNECT reply (via unshift) so none are dropped. */
  private socks5Handshake(
    sock: Socket,
    proxy: ProxyConfig,
    targetHost: string,
    targetPort: number
  ): Promise<void> {
    return new Promise((res, rej) => {
      const methods = proxy.username ? [0, 2] : [0]
      sock.write(Buffer.from([5, methods.length, ...methods]))
      // 0 = greeting reply, 1 = auth reply, 2 = CONNECT reply.
      let phase = 0
      let buf = Buffer.alloc(0)
      const cleanup = (): void => { sock.removeListener('data', onData) }
      const fail = (msg: string): void => { cleanup(); rej(new Error(msg)) }
      const sendConnect = (): void => {
        const addr = Buffer.from(targetHost, 'utf8')
        const req = Buffer.alloc(6 + addr.length + 1)
        req[0] = 5
        req[1] = 1
        req[2] = 0
        req[3] = 3 // domain
        req[4] = addr.length
        addr.copy(req, 5)
        req.writeUInt16BE(targetPort, 5 + addr.length)
        sock.write(req)
      }
      const onData = (d: Buffer): void => {
        buf = Buffer.concat([buf, d])
        try {
          if (phase === 0) {
            // Method-selection reply: [ver, method].
            if (buf.length < 2) return
            if (buf[0] !== 5) return fail('socks5-version')
            const method = buf[1]
            buf = buf.slice(2)
            if (method === 2) {
              const u = Buffer.from(proxy.username ?? '')
              const p = Buffer.from(proxy.password ?? '')
              sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]))
              phase = 1
              return
            }
            if (method === 0) {
              phase = 2
              sendConnect()
              return
            }
            return fail('socks5-auth-required')
          }
          if (phase === 1) {
            // Auth reply: [ver, status].
            if (buf.length < 2) return
            if (buf[1] !== 0) return fail('socks5-auth-failed')
            buf = buf.slice(2)
            phase = 2
            sendConnect()
            return
          }
          // CONNECT reply: [ver, rep, rsv, atyp, ...] — variable length.
          if (buf.length < 4) return
          const rep = buf[1]
          if (rep !== 0) return fail('socks5-connect-failed')
          const atyp = buf[3]
          let hdrLen = 4
          if (atyp === 1) hdrLen += 4
          else if (atyp === 3) {
            // The domain length byte itself may not have arrived yet (a 4-byte
            // chunk): reading buf[4] would be undefined → NaN header length.
            if (buf.length < 5) return
            hdrLen += 1 + buf[4]
          } else if (atyp === 4) hdrLen += 16
          else return fail('socks5-addr-type')
          if (buf.length < hdrLen + 2) return
          const leftover = buf.slice(hdrLen + 2)
          // Pause before detaching the only 'data' listener: removing the last
          // listener does not pause the socket, so bytes arriving in the gap
          // before ssh2 attaches its own listener would be lost. ssh2 resumes
          // the socket once it is listening.
          sock.pause()
          cleanup()
          if (leftover.length) sock.unshift(leftover)
          res()
        } catch (e) {
          fail((e as Error).message)
        }
      }
      sock.on('data', onData)
    })
  }

  /** HTTP CONNECT: request the proxy to open a tunnel to the target host:port.
   *  Buffers fragmented headers and forwards any bytes after the header terminator
   *  (which belong to the tunnel) via unshift so nothing is lost. */
  private httpConnectHandshake(
    sock: Socket,
    proxy: ProxyConfig,
    targetHost: string,
    targetPort: number
  ): Promise<void> {
    return new Promise((res, rej) => {
      const auth = proxy.username
        ? 'Proxy-Authorization: Basic ' + Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64') + '\r\n'
        : ''
      sock.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${targetHost}:${targetPort}\r\n` +
        auth +
        '\r\n'
      )
      let buf = Buffer.alloc(0)
      const cleanup = (): void => { sock.removeListener('data', onData) }
      const onData = (d: Buffer): void => {
        buf = Buffer.concat([buf, d])
        const idx = buf.indexOf('\r\n\r\n')
        if (idx < 0) return
        const head = buf.slice(0, idx + 4).toString('utf8')
        const leftover = buf.slice(idx + 4)
        // Same as the SOCKS5 handshake: pause so no tunneled bytes are lost
        // between detaching our listener and ssh2 resuming the socket.
        sock.pause()
        cleanup()
        const status = /^HTTP\/1\.[01]\s+(\d+)/.exec(head)
        const code = status ? Number(status[1]) : 0
        if (leftover.length) sock.unshift(leftover)
        if (code === 200) res()
        else rej(new Error('http-proxy-failed'))
      }
      sock.on('data', onData)
    })
  }

  private safeForwardOut(client: Client, host: string, port: number, target: string, targetPort: number, cb: (err: Error | undefined, channel: ClientChannel) => void): void {
    let called = false
    const done = (err: Error | undefined, channel: ClientChannel): void => {
      if (called) return
      called = true
      cb(err, channel)
    }
    try { client.forwardOut(host, port, target, targetPort, done) }
    catch (error) {
      // A throw from the callback itself must not be mistaken for a failed
      // forwardOut and answered a second time.
      if (called) throw error
      done(error as Error, undefined as unknown as ClientChannel)
    }
  }

  private safeForwardIn(client: Client, host: string, port: number, cb: (err?: Error) => void): void {
    let called = false
    const done = (err?: Error): void => {
      if (called) return
      called = true
      cb(err)
    }
    try { client.forwardIn(host, port, done) }
    catch (error) {
      if (called) throw error
      done(error as Error)
    }
  }

  /** Opens a single port forward per rule mode (local -L, remote -R, dynamic
   *  SOCKS -D) and returns the local servers it created (none for remote). */
  private openRule(session: Session, rule: HostForward): Server[] {
    if (!rule.localPort) return []
    const mode = rule.mode ?? 'local'
    // Remote forwards are attached to the client's 'tcp connection' handler
    // (one shared listener), which openRemoteForward wires up on first use.
    // The caller awaits openRemoteForward itself (it reports forwardIn errors).
    if (mode === 'remote') return []
    if (mode === 'dynamic') {
      const server = createServer((socket: Socket) => this.handleSocks(session, socket, rule.localPort))
      server.on('error', () => {
        /* local port busy — skip silently */
      })
      server.listen(rule.localPort, '127.0.0.1')
      return [server]
    }
    // Local forward (-L): listen here, tunnel to remoteHost:remotePort.
    const lp = rule.localPort
    const rh = rule.remoteHost || '127.0.0.1'
    const rp = rule.remotePort
    const server = createServer((socket: Socket) => {
      this.trackForwardSocket(session, socket, `local:${lp}`)
      // A reset from the local client must not surface as an unhandled 'error' event.
      socket.on('error', () => socket.destroy())
      // ssh2 has no timeout on the channel open: a remote that silently drops
      // the target would leave this accepted local client hanging forever.
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
      }, this.forwardOutTimeoutMs)
      timer.unref?.()
      this.safeForwardOut(session.client, '127.0.0.1', lp, rh, rp, (err, channel) => {
        clearTimeout(timer)
        if (settled || socket.destroyed) {
          // Timed out already: the local client is gone, so drop the channel.
          channel?.destroy()
          return
        }
        settled = true
        if (err) {
          // Flush, then close: a client that never closes its half would
          // otherwise keep the fd alive for the session lifetime.
          socket.end(() => socket.destroy())
          return
        }
        socket.on('error', () => channel.destroy())
        channel.on('error', () => socket.destroy())
        this.trackForwardSocket(session, socket, `local:${lp}`)
        this.trackForwardSocket(session, channel, `local:${lp}`)
        socket.pipe(channel).pipe(socket)
      })
    })
    server.on('error', () => {
      /* local port busy or not permitted — skip silently */
    })
    server.listen(lp, '127.0.0.1')
    return [server]
  }

  /** Opens port forwards per rule mode (used at connect time). Awaits each
   *  local/dynamic bind (and each remote forwardIn) so a busy port is dropped
   *  instead of silently looking live. Returns the rule keys (`mode:port`)
   *  that failed. */
  private async openForwards(session: Session, rules: HostForward[]): Promise<string[]> {
    const failed: string[] = []
    const servers: Server[] = []
    const opened = new Set<string>()
    for (const rule of rules) {
      if (this.sessions.get(session.id) !== session) break
      if (!rule.localPort) continue
      const mode = rule.mode ?? 'local'
      const key = `${mode}:${rule.localPort}`
      // A rule persisted by an older version can carry a port listen() would
      // reject synchronously (RangeError → unhandled rejection, forward
      // silently gone). Only the listen port matters here: report it like any
      // other bind failure instead of crashing the connect IIFE.
      if (!isValidForwardPort(rule.localPort)) {
        failed.push(key)
        continue
      }
      // Duplicate rules for the same listen port: the first one opens, later
      // ones would just lose the bind race and show a spurious failure.
      if (opened.has(key)) continue
      if (mode === 'remote') {
        if (!(await this.openRemoteForward(session, rule))) failed.push(key)
        else {
          opened.add(key)
          this.audit(session.id, 'forward', `open remote:${rule.localPort}`)
        }
        continue
      }
      opened.add(key)
      let created: Server[] = []
      try {
        created = this.openRule(session, rule)
      } catch {
        // listen() can still throw synchronously (e.g. an invalid host form);
        // treat it as a failed bind rather than escaping the async IIFE.
        failed.push(key)
        opened.delete(key)
        continue
      }
      if (!created.length) continue
      const bound = await Promise.all(created.map((s) => this.waitForListen(s)))
      if (this.sessions.get(session.id) !== session || bound.some((b) => !b)) {
        created.forEach((s) => s.close())
        failed.push(key)
      } else {
        servers.push(...created)
        this.audit(session.id, 'forward', `open ${mode}:${rule.localPort}`)
      }
    }
    if (this.sessions.get(session.id) !== session) {
      servers.forEach((s) => s.close())
      return failed
    }
    if (servers.length) {
      session.forwardServers = (session.forwardServers ?? []).concat(servers)
    }
    return failed
  }

  /** Adds a port forward to a live session at runtime. Returns ok/error.
   *  Unlike connect-time forwards, the bind is awaited so a port already in use
   *  (EADDRINUSE) is reported instead of silently appearing to have succeeded. */
  async addForward(sessionId: string, rule: HostForward): Promise<{ ok: boolean; error?: string; code?: ForwardErrorCode }> {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, code: 'no-session', error: 'session not found' }
    if (!rule.localPort) return { ok: false, code: 'bad-port', error: 'missing local port' }
    const mode = rule.mode ?? 'local'
    if (mode !== 'dynamic' && !rule.remotePort) return { ok: false, code: 'bad-port', error: 'missing remote port' }
    // The dialog validates ports, but this is an IPC boundary: reject anything
    // listen() would throw on instead of escaping a synchronous RangeError.
    if (!isValidForwardRule(rule)) return { ok: false, code: 'bad-port', error: 'invalid port' }
    const key = `${mode}:${rule.localPort}`
    if (session.runtimeRules?.has(key) || (mode === 'remote' && this.remoteForwardTable(session.client).has(rule.localPort))) return { ok: false, code: 'already', error: 'already forwarding' }
    // Remote (-R) forwards have no local listener: openRule returns [] for them,
    // so the forwardIn result has to be awaited here or a refused remote listen
    // port would be recorded as live.
    if (mode === 'remote') {
      const ok = await this.openRemoteForward(session, rule)
      if (!ok) {
        return { ok: false, code: 'in-use', error: `remote listen port ${rule.localPort} in use` }
      }
      if (!session.runtimeRules) session.runtimeRules = new Map()
      session.runtimeRules.set(key, {
        mode,
        localPort: rule.localPort,
        remoteHost: rule.remoteHost || '127.0.0.1',
        remotePort: rule.remotePort || 0,
        servers: []
      })
      this.audit(sessionId, 'forward', `add ${key}`)
      return { ok: true }
    }
    let servers: Server[] = []
    try {
      servers = this.openRule(session, rule)
    } catch {
      return { ok: false, code: 'in-use', error: `local port ${rule.localPort} in use` }
    }
    if (servers.length) {
      // A failed bind surfaces as an async 'error' after listen(); wait for all
      // servers to actually start listening (or roll back the ones that didn't).
      const bound = await Promise.all(servers.map((s) => this.waitForListen(s)))
      if (this.sessions.get(sessionId) !== session || bound.some((b) => !b)) {
        servers.forEach((s) => s.close())
        return { ok: false, code: 'in-use', error: `local port ${rule.localPort} in use` }
      }
      session.forwardServers = (session.forwardServers ?? []).concat(servers)
    }
    if (!session.runtimeRules) session.runtimeRules = new Map()
    session.runtimeRules.set(key, { mode, localPort: rule.localPort, remoteHost: rule.remoteHost || '127.0.0.1', remotePort: rule.remotePort || 0, servers })
    this.audit(sessionId, 'forward', `add ${key}`)
    return { ok: true }
  }

  /** Resolves once a server is listening (true) or failed to bind (false). */
  private waitForListen(server: Server): Promise<boolean> {
    return new Promise((resolve) => {
      if (server.listening) return resolve(true)
      let settled = false
      const done = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        server.removeListener('listening', onListening)
        server.removeListener('error', onError)
        resolve(ok)
      }
      const onListening = (): void => done(true)
      const onError = (): void => done(false)
      // listen() almost always settles quickly; without a cap a stuck bind leaves
      // addForward hanging and the Forwards UI spinner forever.
      const timer = setTimeout(() => done(false), 5_000)
      timer.unref?.()
      server.once('listening', onListening)
      server.once('error', onError)
    })
  }

  /** Removes a port forward from a live session. Handles both runtime-added and
   *  host-configured rules by matching the local listener port. */
  removeForward(sessionId: string, rule: { mode?: ForwardMode; localPort: number }): { ok: boolean; removed?: boolean; error?: string; code?: ForwardErrorCode } {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, code: 'no-session', error: 'session not found' }
    let removed = false
    const mode = rule.mode ?? 'local'
    const key = `${mode}:${rule.localPort}`
    // Close any local/dynamic listener bound to this port (static or runtime).
    const owned = session.runtimeRules?.get(key)?.servers ?? []
    const port = rule.localPort
    const toClose = session.forwardServers?.filter((s) => {
      if (mode === 'remote') return false
      const addr = s.address()
      const boundPort = addr && typeof addr !== 'string' ? addr.port : -1
      return owned.includes(s) || boundPort === port
    }) ?? []
    removed = toClose.length > 0
    toClose.forEach((s) => s.close())
    if (toClose.length) {
      session.forwardServers = (session.forwardServers ?? []).filter((s) => !toClose.includes(s))
    }
    if (mode === 'remote') {
      const handler = session.remoteForwards?.get(port)
      if (handler) { removed = true; this.unregisterRemoteForward(session.client, port, handler) }
      session.remoteForwards?.delete(port)
    }
    if (session.runtimeRules?.delete(key)) removed = true
    for (const socket of session.ruleSockets?.get(key) ?? []) socket.destroy()
    session.ruleSockets?.delete(key)
    if (removed) this.audit(sessionId, 'forward', `remove ${key}`)
    return { ok: true, removed }
  }

  /** Remote (-R) handlers attached to each SSH client. A multiplexed master
   *  serves several sessions, so the 'tcp connection' listener must exist once
   *  per *client*: one listener per session made every inbound connection hit N
   *  accept/reject pairs, and a peer's reject() tore down a channel another
   *  listener had just accepted. */
  private readonly remoteForwardTables = new WeakMap<
    Client,
    Map<number, (socket: Duplex) => void>
  >()

  private remoteForwardTable(client: Client): Map<number, (socket: Duplex) => void> {
    let table = this.remoteForwardTables.get(client)
    if (!table) {
      table = new Map()
      this.remoteForwardTables.set(client, table)
      client.on('tcp connection', (info, accept, reject) => {
        const live = this.remoteForwardTables.get(client)
        const handler = live?.get(info.destPort)
        if (!handler) {
          reject()
          return
        }
        handler(accept())
      })
    }
    return table
  }

  /** Unregisters one port if (and only if) this session still owns it, and
   *  asks the server to stop listening. Safe when the client is already gone. */
  private unregisterRemoteForward(
    client: Client,
    port: number,
    handler: (socket: Duplex) => void
  ): void {
    const table = this.remoteForwardTables.get(client)
    if (table?.get(port) === handler) table.delete(port)
    try {
      client.unforwardIn('127.0.0.1', port, () => {})
    } catch {
      /* already gone */
    }
  }

  /** Remote forward (-R): listen on the server; each inbound connection is
   *  piped to the local destination. ssh2 reports these via a single client
   *  'tcp connection' event, keyed by the remote listen port. */
  private readonly pendingRemoteForwards = new WeakMap<
    Client,
    Map<number, { sessionId: string; token: symbol; cancel: () => void }>
  >()

  private openRemoteForward(session: Session, rule: HostForward): Promise<boolean> {
    const table = this.remoteForwardTable(session.client)
    let pending = this.pendingRemoteForwards.get(session.client)
    if (!pending) { pending = new Map(); this.pendingRemoteForwards.set(session.client, pending) }
    const port = rule.localPort
    if (table.has(port) || pending.has(port)) return Promise.resolve(false)
    // A token identifies this attempt: a late forwardIn callback must never
    // clear a newer attempt's reservation or stop its server listener.
    const token = Symbol('remote-forward')
    const entry = { sessionId: session.id, token, cancel: () => {} }
    pending.set(port, entry)
    if (!session.remoteForwards) session.remoteForwards = new Map()
    const destHost = rule.remoteHost || '127.0.0.1'
    const destPort = rule.remotePort
    const handler = (inSock: Duplex): void => {
      this.trackForwardSocket(session, inSock, `remote:${rule.localPort}`)
      const dest = this.trackForwardSocket(session, new Socket(), `remote:${rule.localPort}`)
      let settled = false
      // ssh2 imposes no connect timeout: a black-holed local destination would
      // leave the accepted remote channel hanging for the life of the session.
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        dest.destroy()
        inSock.destroy()
      }, 30_000)
      timer.unref?.()
      dest.connect(destPort, destHost)
      dest.on('error', () => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        inSock.destroy()
      })
      inSock.on('error', () => {
        clearTimeout(timer)
        dest.destroy()
      })
      // Abrupt close (peer dropped / channel torn down) does not emit 'end':
      // pipe() would leave the other side open until the session ends. On a
      // graceful close pipe() already called end() on the peer — only force it
      // when the peer has not been ended (destroying would drop buffered data).
      inSock.on('close', () => { if (!dest.writableEnded) dest.destroy() })
      dest.on('close', () => { if (!inSock.writableEnded) inSock.destroy() })
      dest.on('connect', () => {
        clearTimeout(timer)
        if (settled) {
          dest.destroy()
          return
        }
        settled = true
        inSock.pipe(dest).pipe(inSock)
      })
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (pending!.get(port)?.token === token) pending!.delete(port)
        resolve(value)
      }
      const timer = setTimeout(() => finish(false), this.forwardOutTimeoutMs)
      timer.unref?.()
      entry.cancel = () => finish(false)
      this.safeForwardIn(session.client, '127.0.0.1', port, (err) => {
        const stillOurs = pending!.get(port)?.token === token
        if (stillOurs) pending!.delete(port)
        clearTimeout(timer)
        if (settled || !stillOurs || this.sessions.get(session.id) !== session) {
          // A callback arriving after a timeout/cancel still opened a
          // server-side listener. Close it unless a live handler now owns the
          // port: a merely pending retry may fail (or never answer) because
          // this old listener is what holds the port, so skipping cleanup for
          // it would leak the listener for the life of the client.
          if (!err && !table.has(port)) {
            this.unregisterRemoteForward(session.client, port, handler)
          }
          finish(false)
          return
        }
        settled = true
        if (err) { resolve(false); return }
        session.remoteForwards!.set(rule.localPort, handler)
        table.set(rule.localPort, handler)
        resolve(true)
      })
    })
  }

  /** Remembers a socket opened by a forward so teardown can destroy it, and
   *  forgets it once the peer closes on its own. */
  private trackForwardSocket<T extends Duplex>(session: Session, sock: T, key?: string): T {
    if (!session.forwardSockets) session.forwardSockets = new Set()
    session.forwardSockets.add(sock)
    if (key) {
      session.ruleSockets ??= new Map()
      if (!session.ruleSockets.has(key)) session.ruleSockets.set(key, new Set())
      session.ruleSockets.get(key)!.add(sock)
    }
    sock.once('close', () => {
      session.forwardSockets?.delete(sock)
      if (key) session.ruleSockets?.get(key)?.delete(sock)
    })
    return sock
  }

  /** Minimal SOCKS5 server for dynamic forwarding (-D). Supports the standard
   *  handshake: version/method negotiation, then a CONNECT request whose
   *  destination is tunneled via forwardOut. NOAUTH only. */
  private handleSocks(session: Session, socket: Socket, port = 0): void {
    this.trackForwardSocket(session, socket, `dynamic:${port}`)
    // A reset from the client must not surface as an unhandled 'error' event.
    socket.on('error', () => socket.destroy())
    let buf = Buffer.alloc(0)
    let greeted = false
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])

      // Greeting: VER(0x05) NMETHODS METHODS…
      if (!greeted) {
        if (buf.length < 2) return
        const nmethods = buf[1]
        if (buf.length < 2 + nmethods) return
        const methods = buf.subarray(2, 2 + nmethods)
        // Only NOAUTH is on offer; answer "no acceptable methods" (0xFF) when
        // the client did not list it (or is not SOCKS5) instead of claiming
        // NOAUTH and continuing with a client that cannot speak it.
        if (buf[0] !== 0x05 || !methods.includes(0x00)) {
          socket.removeListener('data', onData)
          try {
            socket.write(Buffer.from([0x05, 0xff]))
          } catch {
            /* socket already gone */
          }
          socket.end(() => socket.destroy())
          return
        }
        socket.write(Buffer.from([0x05, 0x00]))
        greeted = true
        buf = buf.subarray(2 + nmethods)
      }

      // Request: VER CMD RSV ATYP ADDR PORT (CONNECT only).
      const parsed = parseSocksRequest(buf)
      if (parsed.status === 'incomplete') return
      socket.removeListener('data', onData)
      if (parsed.status === 'unsupported') {
        // BIND / UDP ASSOCIATE / unknown ATYP: answer with the SOCKS5 failure
        // code instead of leaving the client waiting forever.
        try {
          socket.write(Buffer.from([0x05, parsed.reply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        } catch {
          /* socket already gone */
        }
        socket.end(() => socket.destroy())
        return
      }
      const req = parsed
      // Same channel-open timeout as the local (-L) forward: a remote that
      // silently drops the target must not leave the SOCKS client waiting.
      let settled = false
      const failReply = (): void => {
        try {
          // General SOCKS server failure (0x05), best effort.
          socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        } catch {
          /* socket already gone */
        }
        socket.end(() => socket.destroy())
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        failReply()
      }, this.forwardOutTimeoutMs)
      timer.unref?.()
      this.safeForwardOut(session.client, '127.0.0.1', 0, req.host, req.port, (err, channel) => {
        clearTimeout(timer)
        if (settled || socket.destroyed) {
          // Timed out already: the failure reply went out, drop the channel.
          channel?.destroy()
          return
        }
        settled = true
        if (err) {
          failReply()
          return
        }
        // Success reply (ATYP IPv4, bound 0.0.0.0:0).
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        socket.on('error', () => channel.destroy())
        channel.on('error', () => socket.destroy())
        this.trackForwardSocket(session, socket, `dynamic:${port}`)
        this.trackForwardSocket(session, channel, `dynamic:${port}`)
        // After the handshake, raw bytes flow both ways.
        socket.pipe(channel).pipe(socket)
      })
    }
    socket.on('data', onData)
    socket.on('error', () => socket.destroy())
  }

  private closeForwards(session: Session): void {
    session.forwardServers?.forEach((s) => s.close())
    session.forwardServers = undefined
    session.remoteForwards?.forEach((handler, port) => {
      this.unregisterRemoteForward(session.client, port, handler)
    })
    session.remoteForwards = undefined
    // A forwardIn request still in flight belongs to this session; release its
    // reservation so a later session on the same client is not blocked for the
    // full negotiation timeout.
    const pending = this.pendingRemoteForwards.get(session.client)
    if (pending) {
      for (const [port, entry] of pending) {
        if (entry.sessionId === session.id) {
          pending.delete(port)
          entry.cancel()
        }
      }
    }
    // Pipes already accepted by a forward keep their two sockets alive; closing
    // the listener alone leaves them running after the session is gone.
    session.forwardSockets?.forEach((s) => s.destroy())
    session.forwardSockets = undefined
    session.ruleSockets = undefined
  }

  /** Drops everything a session owns apart from the SSH client itself: log
   *  stream, forwards, suppression timer, sync watchers and sftp. Idempotent —
   *  a close handler racing disconnect() must not double-free. */
  private releaseSessionResources(sessionId: string): void {
    // 握手期间 disconnect() 的代理 socket:别让它等到 15 秒握手超时。
    const pending = this.handshakeSockets.get(sessionId)
    if (pending) {
      this.handshakeSockets.delete(sessionId)
      for (const sock of pending) sock.destroy()
    }
    const s = this.sessions.get(sessionId)
    if (!s) return
    if (s.suppressTimer) {
      clearTimeout(s.suppressTimer)
      s.suppressTimer = undefined
    }
    this.closeForwards(s)
    this.stopLog(sessionId)
    this.stopWatchSyncsForSession(sessionId)
    s.sftp?.end()
    s.sftp = undefined
    for (const [k, entry] of [...this.partialDownloads]) {
      if (k.startsWith(`${sessionId}\u0000`)) {
        this.partialDownloads.delete(k)
        // The entry was the only way a retry could resume this staged file:
        // once the session is gone it is an orphaned temp file — remove it.
        if (entry.path) void unlink(this.longPath(entry.path)).catch(() => undefined)
      }
    }
  }

  /** Live sessions still sharing an SSH client (optionally excluding one). */
  private peerCount(client: Client, exceptId?: string): number {
    let n = 0
    for (const [sid, s] of this.sessions) {
      if (sid !== exceptId && s.client === client) n++
    }
    return n
  }

  /** Per-client X11 state. A multiplexed master serves several shells, so the
   *  'x11' listener and the pseudo cookie must be shared, not per-session. */
  private x11Attached = new WeakSet<Client>()
  private x11Cookies = new WeakMap<Client, Buffer>()
  private x11Sockets = new WeakMap<Client, Set<Socket>>()
  /** Notices already shown, keyed by *type*. A single slot per client let an
   *  `x11-starting` info swallow the terminal `x11-no-server` error forever, so
   *  a user whose X server never came up only ever saw "starting". */
  private x11Warned = new WeakMap<Client, Set<string>>()

  /** Registers the client-side half of `ssh -X` once per SSH connection and
   *  returns the request options to put on each shell that wants forwarding. */
  private x11Options(client: Client, sessionId: string): { single: boolean; cookie: string } {
    let pseudo = this.x11Cookies.get(client)
    if (!pseudo) {
      pseudo = randomBytes(16)
      this.x11Cookies.set(client, pseudo)
    }
    if (!this.x11Attached.has(client)) {
      this.x11Attached.add(client)
      this.x11Sockets.set(client, new Set())
      client.on('x11', (_details, accept, reject) => {
        let accepted = false
        const safeAccept = (): Duplex => {
          accepted = true
          return accept()
        }
        void this.pipeX11(client, sessionId, safeAccept, reject).catch(() => {
          // A failed cookie read must not leak an unhandled rejection. Only
          // reject the channel when accept() was never called — rejecting an
          // already-accepted channel would corrupt the SSH connection.
          if (!accepted) reject()
        })
      })
      client.on('close', () => {
        this.x11Sockets.get(client)?.forEach((s) => s.destroy())
        this.x11Sockets.delete(client)
      })
    }
    // ssh2 converts a Buffer cookie to hex on the wire; we pass hex ourselves
    // so the exact bytes are also available to rewriteX11Hello as `expected`.
    return { single: false, cookie: pseudo.toString('hex') }
  }

  /** Pipes one forwarded X11 connection to the local X server, swapping the
   *  pseudo cookie in the setup hello for the machine's real one. */
  private async pipeX11(
    client: Client,
    sessionId: string,
    accept: () => Duplex,
    reject: () => void
  ): Promise<void> {
    const target = localX11Target()
    const warn = (notice: string): void => {
      const seen = this.x11Warned.get(client)
      if (seen?.has(notice)) return
      const next = seen ?? new Set<string>()
      next.add(notice)
      this.x11Warned.set(client, next)
      // On a multiplexed master the session that registered the listener
      // may already be closed; route the toast to a live peer instead.
      let to = sessionId
      if (!this.sessions.has(sessionId)) {
        for (const [sid, s] of this.sessions) {
          if (s.client === client) {
            to = sid
            break
          }
        }
      }
      this.emit({ sessionId: to, status: 'connected', notice })
    }
    // Warm-up normally happens at app startup; this is the fallback for a
    // server installed later or one that was quit while X-SSH was open.
    // A cold VcXsrv boot needs ~15 s, so never hold a clipboard read that
    // long: give it a short grace period, then report once while the boot
    // keeps running in the background (the next paste will succeed).
    // Only a loopback DISPLAY can be served by a server we spawn. For a remote
    // DISPLAY (`otherhost:0`) probing locally was pointless: it waited out the
    // whole boot timeout and then connected to the wrong machine with a cookie
    // this host had just invented.
    const localOnly = isLoopbackHost(target.host)
    let state: 'ready' | 'started' | 'missing' | 'failed' | 'pending' = 'ready'
    if (localOnly) {
      let graceTimer: ReturnType<typeof setTimeout> | undefined
      state = await Promise.race([
        ensureLocalXServer({
          // Always probe loopback here: the server we can start is local even
          // when $DISPLAY names another host.
          host: '127.0.0.1',
          port: target.port,
          display: target.display
        }),
        new Promise<'pending'>((r) => {
          graceTimer = setTimeout(() => r('pending'), 1200)
          graceTimer.unref?.()
        })
      ])
      if (graceTimer) clearTimeout(graceTimer)
      if (state === 'pending') {
        // The server is *booting*, not absent. Say so: telling the user to
        // install VcXsrv while it is already starting sends them chasing a
        // problem that does not exist.
        warn('x11-starting')
        reject()
        return
      }
      if (state !== 'ready' && state !== 'started') {
        warn('x11-no-server')
        reject()
        return
      }
    }
    const localCookie = localOnly ? await readLocalX11Cookie(target.display) : undefined
    const expected = this.x11Cookies.get(client)
    const local = createConnection({ host: target.host, port: target.port })
    this.x11Sockets.get(client)?.add(local)
    const sockets = this.x11Sockets.get(client)
    let settled = false
    let channel: Duplex | undefined
    // A *connect* timer, deliberately not socket.setTimeout(): an idle but
    // healthy X11 session (a GUI window, a clipboard owner) must stay open.
    let connectTimer: ReturnType<typeof setTimeout>

    const fail = (notice: string): void => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      local.destroy()
      sockets?.delete(local)
      reject()
      channel?.destroy()
      // Once per connection, not once per X client (Claude Code reconnects to
      // DISPLAY on every paste, which would otherwise flood the UI).
      warn(notice)
    }
    connectTimer = setTimeout(() => fail('x11-no-server'), 5000)
    connectTimer.unref?.()

    local.on('error', () => {
      if (settled) channel?.destroy()
      else fail('x11-no-server')
    })
    local.on('close', () => sockets?.delete(local))
    local.on('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      const chan = accept()
      channel = chan
      let head: Buffer[] = []
      let headLen = 0
      let forwarded = false
      // A process that accepts TCP but never speaks X11 (a dying server, another
      // service parked on 6000) otherwise hangs the remote X client forever:
      // the connect timer is cleared by now, and an idle *healthy* session must
      // not have one. Bound only the first byte the server sends.
      let responseTimer: ReturnType<typeof setTimeout> | undefined
      const stopResponseTimer = (): void => {
        if (!responseTimer) return
        clearTimeout(responseTimer)
        responseTimer = undefined
      }
      responseTimer = setTimeout(() => {
        if (forwarded) return
        stopResponseTimer()
        local.destroy()
        sockets?.delete(local)
        // Already accepted: reject() here would corrupt the SSH connection, so
        // tear the channel down instead.
        chan.destroy()
        warn('x11-no-server')
      }, 10_000)
      responseTimer.unref?.()
      const flush = (buf: Buffer, hello: Buffer | null): void => {
        forwarded = true
        stopResponseTimer()
        head = []
        headLen = 0
        if (hello) {
          local.write(hello)
          if (buf.length > hello.length) local.write(buf.subarray(hello.length))
        } else {
          local.write(buf)
        }
      }

      chan.on('data', (chunk: Buffer) => {
        if (forwarded) {
          local.write(chunk)
          return
        }
        head.push(chunk)
        headLen += chunk.length
        if (headLen < 12) return // header still incomplete
        const buf = Buffer.concat(head, headLen)
        const h = parseX11Hello(buf)
        if (!h) {
          // Not X11 (or absurd lengths) — forward verbatim rather than stall.
          flush(buf, null)
          return
        }
        if (buf.length < h.needed) return // wait for the whole hello
        const rewritten = rewriteX11Hello(buf.subarray(0, h.needed), localCookie, expected)
        flush(buf, rewritten)
      })
      chan.on('close', () => {
        stopResponseTimer()
        local.end()
      })
      chan.on('error', () => {
        stopResponseTimer()
        local.destroy()
      })
      local.on('data', (d: Buffer) => chan.write(d))
      local.on('close', () => chan.end())
    })
  }

  /** A shell with X11 forwarding requested can be refused outright by sshd
   *  (`X11Forwarding no`, SELinux, missing xauth). Retrying the same shell
   *  without X11 keeps the session usable — exactly what OpenSSH does. */
  private x11Refusal(err: Error | undefined): boolean {
    return !!err && /x11/i.test(err.message)
  }

  async connect(params: ConnectParams): Promise<ConnectResult> {
    const id = randomUUID()

    // Connection multiplexing (opt-in): reuse an already-established link to
    // the same user@host:port instead of a full re-handshake.
    if (params.multiplex) {
      const key = this.masterKey(params)
      const m = this.masters.get(key)
      if (m) {
        m.refs++
        m.sessions.add(id)
        const session: Session = { id, client: m.client, auditIdentity: { host: params.host, port: params.port || 22, username: params.username } }
        this.sessions.set(id, session)
        const port = params.port || 22
        session.label = `${params.username}@${params.host}${port !== 22 ? `:${port}` : ''}`
        return this.openReuseShell(id, m.client, params)
      }
    }

    const client = new Client()
    this.sessions.set(id, { id, client, auditIdentity: { host: params.host, port: params.port || 22, username: params.username } })

    const port = params.port || 22
    this.sessions.get(id)!.label =
      `${params.username}@${params.host}${port !== 22 ? `:${port}` : ''}`
    const config = SshManager.baseConfig(params.host, port, params.username, params.keepaliveMs, params.readyTimeoutMs)

    // Host-key verification: an unrecognized key is never trusted silently —
    // refuse the handshake and hand the fingerprint to the renderer, which asks
    // the user before the user's credential goes anywhere. A changed key does
    // the same with the 'host_key_changed' code.
    await this.knownHosts.load()
    // disconnect() may arrive while we are still waiting on host keys, a jump
    // tunnel, a proxy handshake or a key file: the session entry is gone then,
    // and nothing may dial — a client that connects after that is never closed
    // by disconnect()/disposeAll() (no session entry left to end it).
    const stillWanted = (): boolean => this.sessions.get(id)?.client === client
    if (!stillWanted()) return { ok: false, error: 'session-missing' }
    let keyRejected = false
    let keyUnknown = false
    let lastKey = ''
    config.hostVerifier = (
      keyOrHash: string | Buffer,
      cb: (valid: boolean) => void
    ): void => {
      // Should ssh2 ever hand over the raw wire-format key instead of the hash,
      // normalize it so the verifier always reasons about the same sha256 hex
      // it is asked to compare and later trust.
      const hashedKey = Buffer.isBuffer(keyOrHash)
        ? createHash('sha256').update(keyOrHash).digest('hex')
        : keyOrHash
      if (!this.knownHosts.get(params.host, port)) {
        keyRejected = true
        keyUnknown = true
        lastKey = hashedKey
        this.noteRejected(params.host, port, hashedKey)
        return cb(false)
      }
      if (this.knownHosts.accepts(params.host, port, hashedKey)) return cb(true)
      this.noteRejected(params.host, port, hashedKey)
      keyRejected = true
      lastKey = hashedKey
      cb(false)
    }

    // ProxyJump: tunnel the target connection through a jump host first.
    let jumpClient: Client | null = null
    if (params.jump) {
      try {
        const { sock, client: jc } = await this.connectJump(params.jump, params.host, port)
        if (!stillWanted()) {
          sock.destroy()
          jc.end()
          return { ok: false, error: 'session-missing' }
        }
        config.sock = sock
        sock.on('error', () => undefined)
        jumpClient = jc
      } catch (err) {
        this.sessions.delete(id)
        const e = err as Error & {
          code?: string
          key?: string
          keyHost?: string
          keyPort?: number
          transient?: boolean
          retryDelayMs?: number
        }
        return {
          ok: false,
          error: e.message,
          code: e.code,
          key: e.key,
          keyHost: e.keyHost,
          keyPort: e.keyPort,
          transient: e.transient,
          retryDelayMs: e.retryDelayMs
        }
      }
    }

    // HTTP/SOCKS5 proxy: if no jump tunnel is in use, route the direct link
    // through the proxy so the target reachable only via it can be connected.
    if (params.proxy && !config.sock) {
      try {
        // Track the handshake socket so disconnect() destroys it at once
        // instead of waiting out the 15 s proxy handshake timeout.
        const psock = await this.connectProxy(params.proxy, params.host, port, (s) => this.trackHandshakeSocket(id, s))
        if (!stillWanted()) {
          psock.destroy()
          return { ok: false, error: 'session-missing' }
        }
        psock.on('error', () => undefined)
        config.sock = psock
        // Handshake done, socket handed to ssh2: no longer a handshake socket.
        // disconnect() then goes through client.end() (graceful, and does not
        // destroy a transport shared by other multiplexed sessions).
        this.untrackHandshakeSocket(id, psock)
      } catch (err) {
        // Check whether this session is still wanted BEFORE deleting it: after
        // the delete stillWanted() is always false, so every proxy failure came
        // back as "session-missing" and the proxy code below was unreachable.
        const wanted = stillWanted()
        this.sessions.delete(id)
        const msg = (err as Error).message
        if (!wanted) return { ok: false, error: 'session-missing' }
        const proxyCodes = new Set([
          'proxy-handshake-timeout',
          'socks5-version',
          'socks5-auth-required',
          'socks5-auth-failed',
          'socks5-connect-failed',
          'socks5-addr-type',
          'http-proxy-failed'
        ])
        return { ok: false, error: msg, code: proxyCodes.has(msg) ? msg : undefined }
      }
    }

    try {
      Object.assign(
        config,
        await this.authConfig(params.auth, params.keyPath, params.passphrase, params.password)
      )
    } catch (err) {
      const msg = (err as Error).message
      jumpClient?.end()
      ;(config.sock as Duplex | Socket | undefined)?.destroy()
      this.sessions.delete(id)
      if (msg === 'no-private-key') return { ok: false, code: 'no-private-key', error: msg }
      // A key that cannot be read / parsed (or a missing key path) is a
      // credential failure, not a network one: tag it so the renderer stops the
      // reconnect loop instead of retrying a key that will never load. An
      // encrypted key with no passphrase gets its own code so the UI can ask.
      const raw = (err as Error).message
      return {
        ok: false,
        error: friendlyError(raw),
        code: passphraseConnectCode(raw, !!params.passphrase) ?? 'auth_failed'
      }
    }

    if (!stillWanted()) {
      jumpClient?.end()
      ;(config.sock as Duplex | Socket | undefined)?.destroy()
      return { ok: false, error: 'session-missing' }
    }

    // -A: forward the local agent so the remote host (and any hosts it jumps
    // to) can use our loaded identities. Requires an agent socket to forward.
    if (params.agentForward) {
      config.agentForward = true
      if (!config.agent) {
        config.agent =
          process.env.SSH_AUTH_SOCK ||
          (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)
      }
    }

    return new Promise<ConnectResult>((resolve) => {
      let settled = false
      const settle = (result: ConnectResult): void => {
        if (settled) return
        settled = true
        clearTimeout(connectTimer)
        resolve(result)
      }

      const connectTimer = setTimeout(() => {
        // Settle first: disconnect() ends the client, whose 'close' handler
        // would otherwise settle this promise as session-missing before the
        // timeout result is recorded.
        settle({ ok: false, error: 'connect-timeout', transient: true })
        this.disconnect(id)
      }, params.readyTimeoutMs ?? 60_000)
      connectTimer.unref?.()
      this.emit({ sessionId: id, status: 'connecting' })

      client.on('ready', () => {
        // Multiplex (opt-in): register this fresh link as the master so later
        // sessions to the same host can reuse it. Attach a teardown that, on a
        // drop, closes every session sharing this connection.
        if (params.multiplex && !this.masters.has(this.masterKey(params))) {
          const m = { client, refs: 1, sessions: new Set<string>([id]), jumpClient, sock: config.sock as Duplex | undefined }
          this.masters.set(this.masterKey(params), m)
          client.on('close', () => this.teardownMaster(this.masterKey(params)))
          client.on('error', () => this.teardownMaster(this.masterKey(params)))
        }
        const x11 = params.x11Forward ? this.x11Options(client, id) : undefined
        const openShell = (withX11: boolean): void => {
          try {
          client.shell(
            { term: 'xterm-256color', cols: params.cols ?? 80, rows: params.rows ?? 24 },
            withX11 && x11 ? { x11 } : {},
            (err, stream) => {
            if (err) {
              // sshd without X11Forwarding refuses the whole shell request.
              // Drop X11 and try once more so the terminal still opens.
              if (withX11 && this.x11Refusal(err)) {
                this.emit({ sessionId: id, status: 'connected', notice: 'x11-refused' })
                openShell(false)
                return
              }
              const message = friendlyError(err.message)
              this.emit({ sessionId: id, status: 'error', message })
              client.end()
              return settle({ ok: false, error: message })
            }
            const session = this.sessions.get(id)
            if (!session || settled) {
              // Cancelled (disconnect) or timed out while the shell was opening:
              // close the connection we just established — no session entry is
              // left to end it, and the jump / proxy would stay open with it.
              stream.close()
              jumpClient?.end()
              ;(config.sock as Duplex | Socket | undefined)?.destroy()
              client.end()
              return settle({ ok: false, error: 'session-missing' })
            }
            // Shell establishment ends the connection watchdog; forwards have their own budgets.
            clearTimeout(connectTimer)
            session.stream = stream
            // A shell stream can error (e.g. write after the channel closed);
            // without a listener that becomes an uncaught exception in main.
            stream.on('error', () => undefined)

            // Decode across chunk boundaries: a multi-byte UTF-8 character
            // (CJK, box drawing, emoji) split between two SSH packets used to
            // become U+FFFD in the terminal, the history buffer and the log.
            const outDec = new StringDecoder('utf8')
            const errDec = new StringDecoder('utf8')
            stream.on('data', (data: Buffer) => {
              const text = outDec.write(data)
              if (text) this.emitData(id, text)
            })
            stream.stderr.on('data', (data: Buffer) => {
              const text = errDec.write(data)
              if (text) this.sendData(id, text)
            })
            stream.on('close', () => {
              const tail = outDec.end()
              if (tail) this.emitData(id, tail)
              const errTail = errDec.end()
              if (errTail) this.sendData(id, errTail)
              // Mark a clean shell close (the remote shell ended) so the client
              // 'close' that follows is treated as an intentional exit. The
              // actual status is emitted once, from client 'close', based on it.
              const sess = this.sessions.get(id)
              if (sess) sess.shellExit = true
              // Drop this pane's own resources first, whichever way we exit.
              this.releaseSessionResources(id)
              const key = this.masterKey(params)
              const master = this.masters.get(key)
              // Ending the shared client here would drop every peer. Only a
              // session that actually belongs to the master — or one that still
              // has peers on this client — may keep the client alive. Checking
              // `masters.has(key)` alone leaked the client of a plain session
              // that merely happened to share a host with a multiplexed one.
              if (master && (master.sessions.has(id) || this.peerCount(client, id) > 0)) {
                this.emit({ sessionId: id, status: 'closed' })
                this.releaseMaster(key, id)
                this.sessions.delete(id)
                return
              }
              if (this.peerCount(client, id) > 0) {
                this.emit({ sessionId: id, status: 'closed' })
                this.sessions.delete(id)
                return
              }
              client.end()
            })

            // Opt-in shell integration: append a PROMPT_COMMAND that emits an
            // OSC 7 sequence with $PWD after every prompt, so the renderer can
            // track the shell's working directory. Preserves any existing
            // PROMPT_COMMAND; session-scoped only (never written to disk).
            if (params.shellIntegration && session) {
              // Hold back stdout until the trailing clear marker arrives, so the
              // echoed setup line is dropped before it ever reaches the terminal
              // (prevents the flash of showing-then-clearing).
              session.suppressing = true
              session.suppressBuf = ''
              session.suppressTimer = setTimeout(() => this.stopSuppress(id, true), 2500)
              // Only bash honors PROMPT_COMMAND, so gate the export on
              // $BASH_VERSION (other POSIX shells skip it). The printf clears
              // screen + scrollback (renderer only sees output from there on).
              // bash records a command in history AFTER it runs, so we delete this
              // line on PROMPT_COMMAND's first run instead: `history 1` gives the
              // last entry's displayed number (the offset `history -d` wants on
              // both bash 4.2 and 5.x — unlike HISTCMD), then the __xsi flag
              // disarms it. The `case *__xsi*` guard deletes ONLY when that last
              // entry is actually our setup line, never a real command. So
              // Up-arrow never recalls this setup line.
              stream.write(
                "[ -n \"$BASH_VERSION\" ] && { export PROMPT_COMMAND='printf \"\\033]7;%s\\a\" \"$PWD\"; [ \"$__xsi\" ] && { read -r __n __r < <(history 1); case \"$__r\" in *__xsi*) history -d \"$__n\" 2>/dev/null;; esac; unset __xsi __n __r; }'\"${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"; __xsi=1; }; printf '\\033[3J\\033[2J\\033[H'\n"
              )
            }

            // Open the session's port forwards once the shell is up. The bind is
            // awaited so a busy local port is reported on the connect result
            // instead of silently looking live; the SSH link itself stays up.
            void (async () => {
              let forwardCode: string | undefined
              let forwardError: string | undefined
              let failed: string[] = []
              if (session && params.portForwards?.length) {
                failed = await this.openForwards(session, params.portForwards)
                if (failed.length) {
                  forwardCode = 'forward:in-use'
                  forwardError = failed.map((key) => key.slice(key.indexOf(':') + 1)).join(',')
                }
              }
              const failedSet = new Set(failed)
              const openedForwards = (params.portForwards ?? [])
                .filter((rule) => rule.localPort)
                .map((rule) => `${rule.mode ?? 'local'}:${rule.localPort}`)
                .filter((key) => !failedSet.has(key))

              if (!session || this.sessions.get(id) !== session) return settle({ ok: false, error: 'session-missing' })
              // Send the per-host startup command(s) after the shell is ready. An
              // optional delay lets a slow login shell/MOTD finish first (values
              // up to a few seconds are typical for `wait`-style startup hooks).
              if (params.onConnect) {
                const delay = params.onConnectDelayMs ?? 0
                const sendStartup = (): void => {
                  // The shell may have exited while the delay was pending: a
                  // write after end emits an 'error' on the stream (and used to
                  // crash main). Only write to the session's own live stream.
                  if (this.sessions.get(id)?.stream !== stream || stream.destroyed || !stream.writable || stream.writableEnded) return
                  try { stream.write(params.onConnect + '\n') } catch { /* stream went away */ }
                }
                if (delay > 0) {
                  const t = setTimeout(sendStartup, delay)
                  t.unref?.()
                } else sendStartup()
              }

              if (!session || this.sessions.get(id) !== session) return settle({ ok: false, error: 'session-missing' })
              this.emit({ sessionId: id, status: 'connected' })
              settle({ ok: true, sessionId: id, code: forwardCode, error: forwardError, openedForwards })
            })().catch((error: Error) => { this.disconnect(id); settle({ ok: false, error: friendlyError(error.message) }) })
          }
          )
          } catch (e) {
            // client.shell() throws synchronously when the link is already dead
            // (socket died between 'ready' and the shell request): report a
            // normal connect failure instead of crashing the 'ready' handler.
            const message = friendlyError((e as Error).message)
            this.emit({ sessionId: id, status: 'error', message })
            client.end()
            settle({ ok: false, error: message })
          }
        }
        openShell(!!x11)
      })

      client.on('error', (err) => {
        const raw = err.message
        // Machine codes, not display text: the session error event is shown as-is
        // by the renderer, which translates these two (see sessionEventMessage).
        const message = keyRejected
          ? keyUnknown
            ? 'host_key_unknown'
            : 'host_key_changed'
          : friendlyError(raw)
        this.releaseSessionResources(id)
        this.emit({ sessionId: id, status: 'error', message })
        if (jumpClient) jumpClient.end()
        this.sessions.delete(id)
        settle({
          ok: false,
          error: message,
          transient: !keyRejected && isTransientConnectError(raw),
          retryDelayMs: penaltyRetryDelayMs(raw),
          code: keyRejected
            ? keyUnknown
              ? 'host_key_unknown'
              : 'host_key_changed'
            : (passphraseConnectCode(raw, !!params.passphrase) ??
              (isAuthConnectError(raw) ? 'auth_failed' : undefined)),
          key: keyRejected ? lastKey : undefined,
          keyHost: keyRejected ? params.host : undefined,
          keyPort: keyRejected ? port : undefined
        })
      })

      client.on('close', () => {
        // Distinguish an intentional exit (shell closed first) from an
        // unexpected network drop. A drop is surfaced as `error` so the
        // renderer's auto-reconnect triggers; a clean exit stays `closed`.
        const session = this.sessions.get(id)
        if (session) {
          if (session.shellExit) this.emit({ sessionId: id, status: 'closed' })
          else this.emit({ sessionId: id, status: 'error', message: 'connection-lost' })
        }
        if (jumpClient) jumpClient.end()
        // A dropped link is not an explicit disconnect: forwards, the log
        // stream and sync timers still belong to this session and used to leak
        // (a lingering listener kept its local port busy for the next connect).
        this.releaseSessionResources(id)
        this.sessions.delete(id)
        // Closed before the handshake finished (disconnect() during auth, or
        // the server sent SSH_MSG_DISCONNECT with no error): settle now —
        // waiting for the 60 s connectTimer used to report a cancelled connect
        // as a transient connect-timeout (and auto-retry it).
        if (!settled) {
          settle(
            session
              ? { ok: false, error: 'connection-lost', transient: true }
              : { ok: false, error: 'session-missing' }
          )
        }
      })

      try {
        client.connect(config)
      } catch (err) {
        const raw = (err as Error).message
        if (jumpClient) jumpClient.end()
        ;(config.sock as Duplex | Socket | undefined)?.destroy()
        this.sessions.delete(id)
        // ssh2 parses the key synchronously inside connect(): an encrypted key
        // with no / wrong passphrase throws here, so this path needs the same
        // machine code as the authConfig catch — otherwise the renderer never
        // prompts for the passphrase and keeps retrying a key that can't load.
        settle({
          ok: false,
          error: friendlyError(raw),
          code: passphraseConnectCode(raw, !!params.passphrase) ??
            (isAuthConnectError(raw) ? 'auth_failed' : undefined)
        })
      }
    })
  }

  /** Opens a shell on an existing (multiplexed) master link for a new session,
   *  wiring output exactly like the fresh-connect path. Does not end the shared
   *  client when this session's shell closes — the master stays for its peers. */
  private openReuseShell(id: string, client: Client, params: ConnectParams): Promise<ConnectResult> {
    const key = this.masterKey(params)
    return new Promise<ConnectResult>((resolve) => {
      let settled = false
      const settle = (r: ConnectResult): void => {
        if (settled) return
        settled = true
        clearTimeout(connectTimer)
        resolve(r)
      }
      const connectTimer = setTimeout(() => {
        // Settle first: disconnect() ends the client, whose 'close' handler
        // would otherwise settle this promise as session-missing before the
        // timeout result is recorded.
        settle({ ok: false, error: 'connect-timeout', transient: true })
        this.disconnect(id)
      }, params.readyTimeoutMs ?? 60_000)
      connectTimer.unref?.()
      this.emit({ sessionId: id, status: 'connecting' })
      const x11 = params.x11Forward ? this.x11Options(client, id) : undefined
      const openShell = (withX11: boolean): void => {
      try {
      client.shell(
        { term: 'xterm-256color', cols: params.cols ?? 80, rows: params.rows ?? 24 },
        withX11 && x11 ? { x11 } : {},
        (err, stream) => {
          if (err) {
            if (withX11 && this.x11Refusal(err)) {
              this.emit({ sessionId: id, status: 'connected', notice: 'x11-refused' })
              openShell(false)
              return
            }
            const message = friendlyError(err.message)
            this.emit({ sessionId: id, status: 'error', message })
            this.releaseMaster(key, id)
            this.sessions.delete(id)
            return settle({ ok: false, error: message })
          }
          const session = this.sessions.get(id)
          if (!session || settled) {
            stream.close()
            // The session entry may already be gone (disconnect): drop our
            // reference to the shared master so it can be released.
            this.releaseMaster(key, id)
            return settle({ ok: false, error: 'session-missing' })
          }
          // Shell establishment ends the connection watchdog; forwards have their own budgets.
            clearTimeout(connectTimer)
            session.stream = stream
          stream.on('error', () => undefined)
          // Same cross-chunk UTF-8 decoding as the fresh-connect path.
          const outDec = new StringDecoder('utf8')
          const errDec = new StringDecoder('utf8')
          stream.on('data', (d: Buffer) => {
            const text = outDec.write(d)
            if (text) this.emitData(id, text)
          })
          stream.stderr.on('data', (d: Buffer) => {
            const text = errDec.write(d)
            if (text) this.sendData(id, text)
          })
          stream.on('close', () => {
            const tail = outDec.end()
            if (tail) this.emitData(id, tail)
            const errTail = errDec.end()
            if (errTail) this.sendData(id, errTail)
            const sess = this.sessions.get(id)
            if (sess) {
              sess.shellExit = true
              this.releaseSessionResources(id)
              this.emit({ sessionId: id, status: 'closed' })
            }
            this.releaseMaster(key, id)
            this.sessions.delete(id)
          })
          if (params.shellIntegration && session) {
            session.suppressing = true
            session.suppressBuf = ''
            session.suppressTimer = setTimeout(() => this.stopSuppress(id, true), 2500)
            stream.write(
              "[ -n \"$BASH_VERSION\" ] && { export PROMPT_COMMAND='printf \"\\033]7;%s\\a\" \"$PWD\"; [ \"$__xsi\" ] && { read -r __n __r < <(history 1); case \"$__r\" in *__xsi*) history -d \"$__n\" 2>/dev/null;; esac; unset __xsi __n __r; }'\"${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"; __xsi=1; }; printf '\\033[3J\\033[2J\\033[H'\n"
            )
          }
          // Same fail-closed handling as the fresh-connect path: await the binds
          // and report the ones that lost their port on the connect result.
          void (async () => {
            let forwardCode: string | undefined
            let forwardError: string | undefined
            let failed: string[] = []
            if (session && params.portForwards?.length) {
              failed = await this.openForwards(session, params.portForwards)
              if (failed.length) {
                forwardCode = 'forward:in-use'
                forwardError = failed.map((key) => key.slice(key.indexOf(':') + 1)).join(',')
              }
            }
            const failedSet = new Set(failed)
            const openedForwards = (params.portForwards ?? [])
              .filter((rule) => rule.localPort)
              .map((rule) => `${rule.mode ?? 'local'}:${rule.localPort}`)
              .filter((key) => !failedSet.has(key))
            if (!session || this.sessions.get(id) !== session) return settle({ ok: false, error: 'session-missing' })
            if (params.onConnect) {
              const delay = params.onConnectDelayMs ?? 0
              const sendStartup = (): void => {
                if (this.sessions.get(id)?.stream !== stream || stream.destroyed || !stream.writable || stream.writableEnded) return
                try { stream.write(params.onConnect + '\n') } catch { /* stream went away */ }
              }
              if (delay > 0) {
                const t = setTimeout(sendStartup, delay)
                t.unref?.()
              } else sendStartup()
            }
            if (!session || this.sessions.get(id) !== session) return settle({ ok: false, error: 'session-missing' })
            this.emit({ sessionId: id, status: 'connected' })
            settle({ ok: true, sessionId: id, code: forwardCode, error: forwardError, openedForwards })
          })().catch((error: Error) => { this.disconnect(id); settle({ ok: false, error: friendlyError(error.message) }) })
        }
      )
      } catch (e) {
        // client.shell() throws synchronously when the shared link is no longer
        // writable ("Not connected"): release the master ref and the session
        // entry so neither leaks, and report a normal connect failure.
        const message = friendlyError((e as Error).message)
        this.emit({ sessionId: id, status: 'error', message })
        this.releaseMaster(key, id)
        this.sessions.delete(id)
        settle({ ok: false, error: message })
      }
      }
      openShell(!!x11)
    })
  }

  /** Removes a session from a master's refcount; destroys the master when the
   *  last session goes away. */
  private releaseMaster(key: string, id: string): void {
    const m = this.masters.get(key)
    if (!m) return
    // Removing the id *is* the refcount guard. disconnect() releases a session
    // and then ends its stream; the shell 'close' that follows arrives with the
    // id already gone and used to decrement a second time, killing the master
    // (and every peer pane) while they were still in use.
    if (!m.sessions.delete(id)) return
    m.refs--
    if (m.refs <= 0) this.destroyMaster(key)
  }

  /** Closes every session on a leap that just dropped (network error/close). */
  private teardownMaster(key: string): void {
    const m = this.masters.get(key)
    if (!m) return
    for (const sid of [...m.sessions]) {
      const s = this.sessions.get(sid)
      if (s) {
        this.emit({ sessionId: sid, status: 'error', message: 'connection-lost' })
        this.releaseSessionResources(sid)
        s.stream?.end()
        this.sessions.delete(sid)
      }
    }
    m.jumpClient?.end()
    m.sock?.destroy()
    this.masters.delete(key)
  }

  /** Releases resources of a master whose last session disconnected. */
  private destroyMaster(key: string): void {
    const m = this.masters.get(key)
    if (!m) return
    const { client, jumpClient, sock } = m
    this.masters.delete(key)
    for (const sid of [...m.sessions]) {
      const s = this.sessions.get(sid)
      if (s) {
        this.emit({ sessionId: sid, status: 'closed' })
        this.releaseSessionResources(sid)
        s.stream?.end()
        this.sessions.delete(sid)
      }
    }
    jumpClient?.end()
    sock?.destroy()
    client.end()
  }

  write(sessionId: string, data: string): void {
    const stream = this.sessions.get(sessionId)?.stream
    // ssh2's Channel._write never calls its callback once the channel is no
    // longer open, which leaves the Writable queue stalled forever. Dropping
    // input for a dead session is correct: the UI has already been told it
    // closed, and Node cannot report the loss any other way at this layer.
    if (!stream || stream.destroyed || !stream.writable) return
    stream.write(data)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.sessions.get(sessionId)?.stream?.setWindow(rows, cols, 0, 0)
  }

  // ---- SFTP ----
  sftpTimeoutMs = 15_000

  private getSftp(sessionId: string): Promise<SFTPWrapper> {
    const session = this.sessions.get(sessionId)
    if (!session) return Promise.reject(new Error('session-missing'))
    if (session.sftp) return Promise.resolve(session.sftp)
    // Reuse an in-flight sftp() so concurrent callers don't open extra channels.
    if (session.sftpPromise) return session.sftpPromise
    session.sftpPromise = new Promise<SFTPWrapper>((res, rej) => {
      let expired = false
      const timer = setTimeout(() => {
        expired = true
        session.sftpPromise = undefined
        rej(new Error('sftp-timeout'))
      }, this.sftpTimeoutMs)
      timer.unref?.()
      try { session.client.sftp((err, sftp) => {
        clearTimeout(timer)
        if (expired || this.sessions.get(sessionId) !== session) {
          sftp?.on('error', () => {})
          sftp?.end()
          rej(new Error('session-missing'))
          return
        }
        if (err) {
          session.sftpPromise = undefined
          return rej(err)
        }
        // Drop the cache if the channel dies so the next call opens a fresh one
        // instead of reusing a dead wrapper that would hang forever.
        const invalidate = (): void => {
          // Only clear if this exact channel is still the cached one; a late
          // event from a superseded channel must not wipe a newer one's state.
          if (session.sftp === sftp) {
            session.sftp = undefined
            session.sftpPromise = undefined
          }
        }
        sftp.on('error', invalidate)
        sftp.on('close', invalidate)
        sftp.on('end', invalidate)
        session.sftp = sftp
        res(sftp)
      }) } catch (error) { clearTimeout(timer); rej(error) }
    })
    const attempt = session.sftpPromise
    void attempt.catch(() => {
      if (session.sftpPromise === attempt) session.sftpPromise = undefined
    })
    return attempt
  }

  private posixJoin(dir: string, name: string): string {
    return posixJoin(dir, name)
  }

  /** Parent directory of a remote POSIX path. */
  private parentOf(p: string): string {
    return parentOf(p)
  }

  /** Joins a remote-supplied name into localBase, rejecting path traversal. */
  private safeLocalJoin(localBase: string, name: string): string {
    const base = resolve(localBase)
    const p = resolve(base, name)
    // Reject path traversal. relative() handles drive roots correctly (a naive
    // `base + sep` prefix check wrongly rejects "D:\"). Only a leading path
    // segment that is exactly ".." is traversal — a name merely starting with
    // ".." (e.g. "..cache") is a legitimate file and must be allowed.
    const rel = relative(base, p)
    if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..') {
      // A machine code, not a message: the renderer localizes it. The offending
      // name is already on screen in the listing, so it isn't repeated here.
      throw new Error('unsafe-filename')
    }
    return p
  }

  async listDir(sessionId: string, path?: string): Promise<SftpList> {
    const sftp = await this.getSftp(sessionId)
    const real =
      path && path.trim()
        ? path
        : await new Promise<string>((res, rej) =>
            sftp.realpath('.', (e, p) => (e ? rej(e) : res(p)))
          )
    const list = await new Promise<
      {
        filename: string
        attrs: { size: number; mtime: number; mode: number; isDirectory(): boolean }
      }[]
    >((res, rej) => sftp.readdir(real, (e, l) => (e ? rej(e) : res(l as never))))

    const entries = list
      .map((it) => ({
        name: it.filename,
        isDir: it.attrs.isDirectory(),
        size: it.attrs.size,
        mtime: it.attrs.mtime,
        // Low 12 bits are the permission + setuid/setgid/sticky bits.
        mode: it.attrs.mode & 0o7777
      }))
      .sort((a, b) =>
        a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1
      )
    return { path: real, entries }
  }

  /** Last non-terminal progress send per job, for coalescing. */
  private lastProgressAt = new Map<string, number>()
  private static readonly PROGRESS_INTERVAL = 100

  /** The `error` text used for a cancelled job. Kept as a constant so the
   *  progress event can recognise it when stamping the `cancelled` flag; the
   *  renderer must not depend on this string. */
  private static readonly CANCELLED_TEXT = 'cancelled'

  /** Limit for one-shot remote commands (tar / unzip / sha256sum). A stuck mount
   *  or a command waiting on stdin must not hang the caller forever. Exposed as
   *  a field so tests can shorten it. */
  execTimeoutMs = 5 * 60_000

  /** How long the jump host may take to answer a channel open towards the
   *  target. ssh2 imposes no limit, and a firewall dropping the target on the
   *  hop's side leaves connect() unsettled for good. */
  jumpForwardTimeoutMs = 30_000

  /** How long a proxy may take to finish its SOCKS5/HTTP handshake. */
  proxyHandshakeTimeoutMs = 15_000

  /** How long a local/SOCKS forwardOut may take before the local socket is dropped.
   *  ssh2 has no timeout; a remote that silently drops the target leaves the
   *  accepted local TCP client hanging forever. */
  forwardOutTimeoutMs = 30_000

  private emitProgress(p: SftpProgress): void {
    const owner = this.jobSession.get(p.id)
    const job = this.jobAudits.get(p.id)
    if (owner && (p.done || p.error) && !job?.terminal) {
      this.writeAudit(job?.identity ?? this.sessions.get(owner)?.auditIdentity, 'transfer', `${p.direction} ${p.name} ${p.error || 'complete'}`, p.transferred)
      if (job) job.terminal = true
    }

    // Continuous-sync jobs run silently: no per-file progress, no UI toasts.
    if (this.quietJobs.has(p.id)) return
    // A big folder produces a progress tick per chunk per file — tens of
    // thousands of IPC messages that would starve the renderer for no visible
    // gain. Rate-limit the running updates; done/error always go through.
    if (p.done || p.error) {
      this.lastProgressAt.delete(p.id)
    } else {
      const now = Date.now()
      const last = this.lastProgressAt.get(p.id)
      if (last !== undefined && now - last < SshManager.PROGRESS_INTERVAL) return
      this.lastProgressAt.set(p.id, now)
    }
    // Stamp the owning session so the renderer can route the event to the right
    // pane. The mapping is torn down in each job's finally, not here, so a job
    // that throws before its terminal event still cleans up.
    const sessionId = this.jobSession.get(p.id)
    // Mark cancellation structurally rather than leaving the renderer to match
    // on the message text. It used to compare against the Chinese literal, so
    // an English UI read a cancelled transfer as a failure — and moving the
    // wording into i18n would have broken it for every language at once.
    const cancelled = this.cancelledJobs.has(p.id) && p.error === SshManager.CANCELLED_TEXT
    if (!this.sender.isDestroyed()) this.sender.send(IPC.sftpProgress, { ...p, sessionId, cancelled })
  }

  private readdirFull(
    sftp: SFTPWrapper,
    dir: string
  ): Promise<{ filename: string; attrs: { size: number; isDirectory(): boolean } }[]> {
    return new Promise((res, rej) => sftp.readdir(dir, (e, l) => (e ? rej(e) : res(l as never))))
  }

  /** Downloads this process interrupted. A retry may only continue one of these:
   *  a local file that merely happens to be smaller is often an older copy, and
   *  appending the remote tail to it produces a corrupt file. Key is
   *  `${sessionId}\0${remotePath}`. */
  private partialDownloads = new Map<
    string,
    { localSize: number; remoteSize: number; remoteMtimeMs: number; path?: string }
  >()

  /** 连接握手期间开出来的 socket(代理):会话还没有自己的 client 时,
   *  disconnect() 要能立刻把它们关掉(否则要等 15 秒代理握手超时)。 */
  private handshakeSockets = new Map<string, Set<Socket>>()

  private trackHandshakeSocket(id: string, sock: Socket): void {
    let set = this.handshakeSockets.get(id)
    if (!set) {
      set = new Set()
      this.handshakeSockets.set(id, set)
    }
    set.add(sock)
    sock.once('close', () => this.untrackHandshakeSocket(id, sock))
  }

  private untrackHandshakeSocket(id: string, sock: Socket): void {
    const set = this.handshakeSockets.get(id)
    if (!set) return
    set.delete(sock)
    if (!set.size) this.handshakeSockets.delete(id)
  }

  private statSize(sftp: SFTPWrapper, path: string): Promise<number> {
    return new Promise((res, rej) =>
      sftp.stat(path, (e, s) => (e ? rej(e) : res((s as { size: number }).size)))
    )
  }

  /** Size plus mtime (ms), or null when the file is not there. Uploads use the
   *  mtime to tell "already the same file" from "same length, different
   *  content" — a one-character edit keeps the size. */
  private statFile(sftp: SFTPWrapper, path: string): Promise<{ size: number; mtimeMs: number } | null> {
    return new Promise((res) =>
      sftp.stat(path, (e, s) => {
        if (e || !s) return res(null)
        const st = s as { size: number; mtime?: number }
        res({ size: st.size, mtimeMs: (st.mtime ?? 0) * 1000 })
      })
    )
  }

  /** Names at `dir` that already exist (used to ask the user how to handle an
   *  upload that would overwrite them). Throws if the dir can't be read — the
   *  caller must fail closed (cancel the upload) rather than treat an unreadable
   *  dir as "nothing conflicts" and overwrite silently. */
  async remoteConflicts(sessionId: string, dir: string, names: string[]): Promise<string[]> {
    const sftp = await this.getSftp(sessionId)
    const list = await this.readdirFull(sftp, dir)
    const existing = new Set(list.map((i) => i.filename))
    return names.filter((n) => existing.has(n))
  }

  /** Finds an unused remote path next to `path` by appending " (n)" before the
   *  extension ("report.txt" → "report (1).txt"), for the "keep both" policy. */
  private async uniqueRemote(sftp: SFTPWrapper, path: string): Promise<string> {
    const dir = this.parentOf(path)
    const base = basename(path)
    const dot = base.lastIndexOf('.')
    const stem = dot > 0 ? base.slice(0, dot) : base
    const ext = dot > 0 ? base.slice(dot) : ''
    for (let i = 1; i < 1000; i++) {
      const candidate = this.posixJoin(dir, `${stem} (${i})${ext}`)
      // Only a "no such file" answer means the name is free. Any other stat
      // error (permission, timeout, symlink loop) must NOT be read as free:
      // the caller would then overwrite the existing file through replaceRemote
      // — violating the "keep both" promise.
      const err = await new Promise<(Error & { code?: number }) | null>((res) =>
        sftp.stat(candidate, (e) => res((e as (Error & { code?: number }) | undefined) ?? null))
      )
      if (err === null) continue
      if (err.code === 2) return candidate
      throw err
    }
    return this.posixJoin(dir, `${stem} (${Date.now()})${ext}`)
  }

  /** Full stat incl. mtime, or null on error. ssh2 Stats exposes mtime (sec)
   *  and mtimeMs (ms); convert to ms uniformly for cross-side comparison. */
  private statFull(sftp: SFTPWrapper, path: string): Promise<{ size: number; mtimeMs: number } | null> {
    return new Promise((res) =>
      sftp.stat(path, (e, s) => {
        if (e) return res(null)
        const attrs = s as { size: number; mtime?: number; mtimeMs?: number }
        res({ size: attrs.size, mtimeMs: attrs.mtimeMs ?? (attrs.mtime ?? 0) * 1000 })
      })
    )
  }

  /** Recursively enumerates a local directory into rel-path → {size, mtime}.
   *  Returns false when the directory can't be read (or a file can't be
   *  stat'ed) — the caller must then treat the map as unusable: a partial
   *  snapshot makes "absent on this side" mean "unreadable", which would turn
   *  `deleteExtras` into mass deletion of real files. */
  private async walkLocalTree(dir: string, base: string, map: Map<string, TreeEntry>): Promise<boolean> {
    let items: import('node:fs').Dirent[]
    try {
      await this.assertLocal?.(dir)
      items = await readdir(this.longPath(dir), { withFileTypes: true })
    } catch {
      return false
    }
    for (const it of items) {
      const abs = join(dir, it.name)
      // `posixJoin('', name)` yields "/name", which safeLocalJoin() then reads
      // as a root-relative path and rejects as traversal — the whole sync
      // failed on its first file. Relative keys must not start with a slash.
      const rel = base ? this.posixJoin(base, it.name) : it.name
      if (it.isDirectory()) {
        if (!(await this.walkLocalTree(abs, rel, map))) return false
      } else if (it.isFile()) {
        try {
          await this.assertLocal?.(abs)
          const st = await stat(this.longPath(abs))
          map.set(rel, { size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          return false
        }
      } else if (it.isSymbolicLink()) {
        // A local symlink is recorded as "present" (link: true) without being
        // followed: leaving it out of the map made deleteExtras treat a remote
        // file with the same name as an extra and delete it. syncJob never
        // uploads a link entry. No assertLocal here: it resolves the link
        // (realpath) and would refuse a link pointing outside the granted dir,
        // failing the whole walk; the parent dir was already asserted and lstat
        // does not follow the link.
        try {
          const st = await lstat(this.longPath(abs))
          map.set(rel, { size: st.size, mtimeMs: st.mtimeMs, link: true })
        } catch {
          return false
        }
      }
    }
    return true
  }

  /** Recursively enumerates a remote directory into rel-path → {size, mtime}.
   *  Returns false when anything can't be read — see walkLocalTree for why a
   *  partial snapshot must never be trusted. */
  private async walkRemoteTree(sftp: SFTPWrapper, dir: string, base: string, map: Map<string, TreeEntry>): Promise<boolean> {
    let list: { filename: string; attrs: { size: number; isDirectory(): boolean } }[]
    try {
      list = await this.readdirFull(sftp, dir)
    } catch {
      return false
    }
    for (const it of list) {
      // Same reason as walkLocalTree: the two sides must produce identical,
      // slash-free relative keys or every entry looks changed.
      const rel = base ? this.posixJoin(base, it.filename) : it.filename
      if (it.attrs.isDirectory()) {
        if (!(await this.walkRemoteTree(sftp, this.posixJoin(dir, it.filename), rel, map))) return false
      } else {
        const st = await this.statFull(sftp, this.posixJoin(dir, it.filename))
        if (!st) return false
        map.set(rel, st)
      }
    }
    return true
  }

  /** Mirrors a local <-> remote directory tree, transferring only the files
   *  that differ (size or mtime) — an rsync-style incremental sync. `mode`:
   *   - 'up':   local is the source of truth (newer/different local files win).
   *   - 'down': remote is the source of truth.
   *   - 'both': the newer of the two sides wins per file.
   *  When `deleteExtras` is on for a one-way mode, files absent from the source
   *  are removed at the destination. `keepNewer` (both) avoids deleting. */
  async syncJob(
    sessionId: string,
    localDir: string,
    remoteDir: string,
    mode: 'up' | 'down' | 'both',
    deleteExtras: boolean,
    jobId: string,
    concurrency?: number,
    rateBytesPerSec = 0,
    quiet = false
  ): Promise<{ cancelled: boolean; errors: number }> {
    this.registerJob(jobId, sessionId, mode === 'down' ? 'down' : 'up')
    if (quiet) this.quietJobs.add(jobId)
    if (rateBytesPerSec > 0) this.jobRate.set(jobId, rateBytesPerSec)
    // Release every mapping this method registers. All the exit paths use it:
    // the old per-throw cleanup missed entries (the session-failure path
    // deleted only jobSession, sync-list-failed only cancelled+paused), and a
    // continuous-sync watcher calls this every pass while swallowing the
    // throw — each failed pass grew the sets without bound.
    const releaseJob = (): void => {
      this.cancelledJobs.delete(jobId)
      this.pausedJobs.delete(jobId)
      this.clearJobRate(jobId)
      this.lastProgressAt.delete(jobId)
      this.finishJobAudit(jobId)
      this.jobSession.delete(jobId)
      this.quietJobs.delete(jobId)
    }
    const conc = clampConcurrency(concurrency ?? SshManager.CONCURRENCY, SshManager.CONCURRENCY)
    const sftp = await this.getSftp(sessionId).catch((e) => {
      releaseJob()
      throw e
    })

    const localMap = new Map<string, TreeEntry>()
    const remoteMap = new Map<string, TreeEntry>()
    // Neither walk rejects (readdir/stat failures become `false`), so this
    // await needs no release-on-throw path of its own.
    const [localOk, remoteOk] = await Promise.all([
      this.walkLocalTree(localDir, '', localMap),
      this.walkRemoteTree(sftp, remoteDir, '', remoteMap)
    ])
    // A partial snapshot (unreadable dir / file) would turn "absent on this
    // side" into a deletion — refuse to run the sync off one at all.
    if (!localOk || !remoteOk) {
      releaseJob()
      throw new Error('sync-list-failed')
    }
    // Plan: each entry is a transfer (dir up/down) or a deletion.
    interface FilePlan { dir: 'up' | 'down'; local: string; remote: string; rel: string; size: number }
    const plan: FilePlan[] = []
    const deletions: { rel: string; dir: 'up' | 'down' }[] = []
    const all = new Set<string>([...localMap.keys(), ...remoteMap.keys()])
    try {
      for (const rel of all) {
        const L = localMap.get(rel)
        const R = remoteMap.get(rel)
        const lp = this.safeLocalJoin(localDir, rel)
        const rp = this.posixJoin(remoteDir, rel)
        const newer = (a: { mtimeMs: number }, b: { mtimeMs: number }): boolean => a.mtimeMs > b.mtimeMs
        if (mode === 'up') {
          // Local is the source of truth: push local when it's absent/mismatched/newer.
          // A local symlink is present but never uploaded (and never triggers a
          // remote delete: it is not "missing" on the local side).
          if (L && !L.link && (!R || L.size !== R.size || newer(L, R))) plan.push({ dir: 'up', local: lp, remote: rp, rel, size: L.size })
          if (deleteExtras && !L && R) deletions.push({ rel, dir: 'up' })
        } else if (mode === 'down') {
          // Remote is the source of truth.
          if (R && (!L || R.size !== L.size || newer(R, L))) plan.push({ dir: 'down', local: lp, remote: rp, rel, size: R.size })
          if (deleteExtras && !R && L && !L.link) deletions.push({ rel, dir: 'down' })
        } else if (mode === 'both') {
          // Newer side wins per file; equal mtime (with different size) falls back
          // to the local side, so a divergent file isn't left silently in sync.
          // A local symlink is left alone in both mode.
          if (L?.link) continue
          if (L && !R) plan.push({ dir: 'up', local: lp, remote: rp, rel, size: L.size })
          else if (!L && R) plan.push({ dir: 'down', local: lp, remote: rp, rel, size: R.size })
          else if (L && R) {
            if (newer(L, R)) plan.push({ dir: 'up', local: lp, remote: rp, rel, size: L.size })
            else if (newer(R, L)) plan.push({ dir: 'down', local: lp, remote: rp, rel, size: R.size })
            else if (L.size !== R.size) plan.push({ dir: 'up', local: lp, remote: rp, rel, size: L.size })
          }
        }
      }
    } catch (e) {
      // safeLocalJoin refuses a remote name that traverses: release the job
      // before the throw reaches the IPC layer.
      releaseJob()
      throw e
    }

    let bytesDone = 0
    let filesDone = 0
    let errors = 0
    const knownTotal = plan.reduce((a, p) => a + p.size, 0)
    const totalPlanned = plan.length + deletions.length
    // Terminal / initial progress events describe the whole job: a down sync
    // must not be audited / labelled as "up" (registerJob already records the
    // real direction).
    const syncDir: 'up' | 'down' = mode === 'down' ? 'down' : 'up'
    const emit = (rel: string, dir: 'up' | 'down' = 'up', done?: boolean, error?: string): void =>
      this.emitProgress({
        id: jobId,
        name: rel,
        direction: dir,
        transferred: bytesDone,
        total: knownTotal,
        count: totalPlanned,
        index: filesDone,
        localDir,
        remoteDir,
        done,
        error
      })

    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.cancelledJobs.has(jobId)) return
        const item = plan.shift()
        if (!item) return
        let read: Readable | undefined
        let write: Writable | undefined
        try {
          emit(item.rel, item.dir)
          // Ensure the destination directory exists (files are shuffled, so a
          // deep file may be picked before its parents were created).
          // The remote side is POSIX; the local side is this machine's own (parentOf()
          // on a Windows path returns '/', and mkdir('C:\') fails with EPERM).
          const destDir = item.dir === 'up' ? this.parentOf(item.remote) : dirname(item.local)
          if (item.dir === 'up') await this.ensureRemoteDir(sftp, destDir)
          else await mkdir(this.longPath(destDir), { recursive: true })
          const delta = (n: number): void => { bytesDone += n; emit(item.rel, item.dir) }
          if (item.dir === 'up') await this.stagedUpload(sftp, item.local, item.remote, jobId, delta)
          else await this.stagedDownload(sftp, item.remote, item.local, jobId, delta)
          filesDone++
        } catch {
          read?.destroy()
          write?.destroy()
          if (this.cancelledJobs.has(jobId)) return
          errors++
        }
      }
    }

    emit('', syncDir)
    const workers = Promise.all(Array.from({ length: conc }, () => worker()))
    await workers

    // Apply deletions (asymptotic, after transfers) for one-way + deleteExtras.
    for (const d of deletions) {
      if (this.cancelledJobs.has(jobId)) break
      try {
        if (d.dir === 'up') await this.deletePath(sessionId, this.posixJoin(remoteDir, d.rel), false)
        else {
          const target = this.safeLocalJoin(localDir, d.rel)
          await this.assertLocal?.(target)
          await unlink(this.longPath(target))
        }
      } catch {
        errors++
      }
    }

    // Read the cancel flag before the job state is torn down below: the caller
    // (IPC) must be able to answer "cancelled" instead of a blanket ok.
    const cancelled = this.cancelledJobs.has(jobId)
    // Terminal events carry the 'sync' name (a blank name rendered as " · failed"
    // in toasts and left history entries unnamed) and the same directories as
    // the per-file events so history can locate / reveal the pair.
    if (cancelled) emit('sync', syncDir, false, SshManager.CANCELLED_TEXT)
    else if (errors) emit('sync', syncDir, false, `sync-items-failed:${errors}`)
    else {
      const t = bytesDone || 1
      // A machine token, not display text: the renderer translates it
      // (formatTransferName), so an English UI no longer shows 同步.
      this.emitProgress({
        id: jobId,
        name: 'sync',
        direction: syncDir,
        transferred: t,
        total: t,
        count: totalPlanned,
        index: filesDone,
        localDir,
        remoteDir,
        done: true
      })
    }
    // Report the per-file failure count so the IPC layer can fail closed: a sync
    // that lost files used to answer "ok" and looked like a success. A cancelled
    // job keeps its old answer (cancel handling is a separate concern).
    const errorsCount = this.cancelledJobs.has(jobId) ? 0 : errors
    releaseJob()
    return { cancelled, errors: errorsCount }
  }

  // ---- Continuous sync (watch) ----
  /** Compares two map snapshots for any membership/size/mtime difference. */
  private static mapsDiffer(a: Map<string, TreeEntry>, b: Map<string, TreeEntry>): boolean {
    if (a.size !== b.size) return true
    for (const [k, va] of a) {
      const vb = b.get(k)
      if (!vb || va.size !== vb.size || va.mtimeMs !== vb.mtimeMs) return true
    }
    return false
  }

  /** Refreshes a watch state's baseline snapshot from both trees. */
  private async refreshWatchBaseline(state: WatchSyncState): Promise<void> {
    const local = new Map<string, TreeEntry>()
    const remote = new Map<string, TreeEntry>()
    try {
      const sftp = await this.getSftp(state.sessionId)
      const [localOk, remoteOk] = await Promise.all([
        this.walkLocalTree(state.localDir, '', local),
        this.walkRemoteTree(sftp, state.remoteDir, '', remote)
      ])
      // A partial snapshot would make the next pass think everything missing
      // from it "changed" — keep the previous baseline and retry instead.
      if (!localOk || !remoteOk) return
      state.baselineLocal = local
      state.baselineRemote = remote
    } catch {
      /* link down or dir missing; a later pass will retry */
    }
  }

  /** Starts a background watcher that auto-syncs a local↔remote dir pair
   *  whenever either side changes (polling both trees at `intervalSec`). */
  async startWatchSync(
    sessionId: string,
    localDir: string,
    remoteDir: string,
    mode: 'up' | 'down' | 'both',
    deleteExtras: boolean,
    intervalSec: number
  ): Promise<string> {
    // One watcher per session keeps the UI state unambiguous.
    this.stopWatchSyncsForSession(sessionId)
    const watchId = randomUUID()
    const state: WatchSyncState = {
      sessionId,
      localDir,
      remoteDir,
      mode,
      deleteExtras,
      baselineLocal: new Map(),
      baselineRemote: new Map(),
      timer: null,
      busy: false
    }
    this.watchSyncs.set(watchId, state)
    await this.refreshWatchBaseline(state)
    if (!this.watchSyncs.get(watchId)) return watchId // stopped while priming
    // Clamp: an absurd / non-finite value overflows Node's timer max (~24.8
    // days) and setInterval then fires every 1 ms — a tight SFTP polling loop.
    const secs = Number.isFinite(intervalSec) && intervalSec > 0 ? Math.min(3600, Math.max(1, intervalSec)) : 5
    const interval = secs * 1000
    state.timer = setInterval(() => void this.runWatchPass(watchId), interval)
    return watchId
  }

  stopWatchSync(watchId: string): void {
    const state = this.watchSyncs.get(watchId)
    if (!state) return
    if (state.timer) clearInterval(state.timer)
    this.watchSyncs.delete(watchId)
  }

  /** Stops every watcher bound to a session (called on disconnect/quit). */
  stopWatchSyncsForSession(sessionId: string): void {
    for (const [id, s] of this.watchSyncs) {
      if (s.sessionId === sessionId) {
        if (s.timer) clearInterval(s.timer)
        this.watchSyncs.delete(id)
      }
    }
  }

  /** One polling pass: if either tree changed, run a silent sync of the pair. */
  private async runWatchPass(watchId: string): Promise<void> {
    const state = this.watchSyncs.get(watchId)
    if (!state || state.busy) return
    state.busy = true
    try {
      const local = new Map<string, TreeEntry>()
      const remote = new Map<string, TreeEntry>()
      try {
        const sftp = await this.getSftp(state.sessionId)
        const [localOk, remoteOk] = await Promise.all([
          this.walkLocalTree(state.localDir, '', local),
          this.walkRemoteTree(sftp, state.remoteDir, '', remote)
        ])
        // A partial snapshot makes mapsDiffer see phantom changes; skip the
        // pass (and never run a sync from one) instead.
        if (!localOk || !remoteOk) return
      } catch {
        return // link down or dir missing; retry next pass
      }
      const changed =
        SshManager.mapsDiffer(state.baselineLocal, local) ||
        SshManager.mapsDiffer(state.baselineRemote, remote)
      if (changed) {
        // Run silently (quiet): no progress/toasts for automatic syncs.
        const r = await this.syncJob(
          state.sessionId,
          state.localDir,
          state.remoteDir,
          state.mode,
          state.deleteExtras,
          randomUUID(),
          undefined,
          0,
          true
        ).catch(() => null)
        // A thrown walk failure or a partial sync must not advance the baseline:
        // the files it could not transfer would then look "in sync" and never be
        // retried. Keep the previous baseline and try again on the next pass.
        if (!r || r.errors) return
        // Re-baseline AFTER the sync, not from the stale pre-transfer snapshot.
        // SFTP uploads stamp the destination mtime with the transfer time, so a
        // pre-sync snapshot would report that file as "changed" on the next pass
        // and re-sync it forever.
        const postLocal = new Map<string, TreeEntry>()
        const postRemote = new Map<string, TreeEntry>()
        try {
          const sftp = await this.getSftp(state.sessionId)
          const [lOk, rOk] = await Promise.all([
            this.walkLocalTree(state.localDir, '', postLocal),
            this.walkRemoteTree(sftp, state.remoteDir, '', postRemote)
          ])
          if (!lOk || !rOk) return
        } catch {
          return
        }
        // An edit made on the source side WHILE the sync was running was not
        // propagated by it: keep the pre-sync snapshot for those entries so the
        // next pass re-detects the change (folding the new state into the
        // baseline would silently swallow the edit).
        if (state.mode === 'up') {
          SshManager.keepChanged(local, postLocal)
        } else if (state.mode === 'down') {
          SshManager.keepChanged(remote, postRemote)
        } else {
          // both: re-sync an edit made during the sync only when it is
          // unambiguously newer than the other side — remote mtimes are stamped
          // with the transfer time, so an in-flight edit can look older and a
          // re-sync would overwrite it with the old content. Compare against
          // the untouched post-sync snapshots (the first keepChanged mutates
          // postLocal).
          const postLocalSnap = new Map(postLocal)
          const postRemoteSnap = new Map(postRemote)
          // A deletion during the sync (missing from the post-sync snapshot) is
          // eligible too: the other side still has the file, so the next pass
          // must see the difference instead of leaving the sides divergent.
          SshManager.keepChanged(local, postLocal, (rel) => {
            const l = postLocalSnap.get(rel)
            const r = postRemoteSnap.get(rel)
            return !l || !r || l.mtimeMs > r.mtimeMs
          })
          SshManager.keepChanged(remote, postRemote, (rel) => {
            const r = postRemoteSnap.get(rel)
            const l = postLocalSnap.get(rel)
            return !r || !l || r.mtimeMs > l.mtimeMs
          })
        }
        state.baselineLocal = postLocal
        state.baselineRemote = postRemote
      } else {
        state.baselineLocal = local
        state.baselineRemote = remote
      }
    } finally {
      state.busy = false
    }
  }

  /** For entries whose snapshot changed between the pre-sync walk and the
   *  post-sync walk, restore the pre-sync value (or drop a newly appeared one)
   *  so the next pass sees the change the sync did not propagate. */
  private static keepChanged(
    pre: Map<string, TreeEntry>,
    post: Map<string, TreeEntry>,
    allow: (rel: string) => boolean = () => true
  ): void {
    for (const [rel, before] of pre) {
      const after = post.get(rel)
      if (after && after.size === before.size && after.mtimeMs === before.mtimeMs) continue
      if (allow(rel)) post.set(rel, before)
    }
    for (const rel of [...post.keys()]) {
      if (!pre.has(rel) && allow(rel)) post.delete(rel)
    }
  }


  /** Pipes readable→writable, reporting byte deltas; abortable via the job id
   *  (its abort is one of possibly several registered under that job). Honors
   *  pause and a per-job byte rate (leaky bucket) so a transfer can be stopped
   *  mid-file and resumed, or throttled to keep uplink/downlink sane. */
  private pipeStream(
    jobId: string,
    readable: Readable,
    writable: Writable,
    onDelta: (n: number) => void,
    cleanupOnError?: string
  ): Promise<void> {
    // A cancel can land while the caller is still stat-ing the file, probing
    // the remote or creating directories — before any stream exists to abort.
    // Without this check the transfer ran to completion and "cancel" looked
    // dead until the file finished.
    if (this.cancelledJobs.has(jobId)) {
      readable.destroy()
      writable.destroy()
      return Promise.reject(new Error(SshManager.CANCELLED_TEXT))
    }
    return new Promise<void>((res, rej) => {
      let settled = false
      let set = this.jobAborts.get(jobId)
      if (!set) {
        set = new Set()
        this.jobAborts.set(jobId, set)
      }
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        set!.delete(abort)
        if (set!.size === 0) this.jobAborts.delete(jobId)
        readable.destroy()
        // Delete a half-written local file only AFTER its write fd has closed;
        // on Windows unlinking a still-open handle fails with EPERM and would
        // leave the partial file behind.
        if (err && cleanupOnError) {
          const rm = (): void => void unlink(this.longPath(cleanupOnError)).catch(() => undefined)
          if ((writable as { closed?: boolean }).closed) rm()
          else writable.once('close', rm)
        }
        writable.destroy()
        if (err) rej(err)
        else res()
      }
      const abort = (): void => finish(new Error(SshManager.CANCELLED_TEXT))
      set.add(abort)

      // Waits (with cancellation) until the job is no longer paused.
      const waitUnpaused = async (): Promise<void> => {
        while (!settled && this.isPaused(jobId)) await new Promise((r) => setTimeout(r, 150))
        if (settled) throw new Error(SshManager.CANCELLED_TEXT)
      }
      // Leaky-bucket rate budget shared by every stream of this job: a job can
      // run several files at once (concurrency > 1), and a per-stream bucket let
      // concurrency × rate through. Read per chunk so changing the limit (or
      // clearing it with 0) applies to a transfer already in flight.
      const throttle = async (n: number): Promise<void> => {
        const first = this.jobRate.get(jobId) ?? 0
        if (first <= 0) return
        let bucket = this.jobBuckets.get(jobId)
        if (!bucket) {
          bucket = { windowStart: Date.now(), windowBytes: 0, lastRate: first }
          this.jobBuckets.set(jobId, bucket)
        }
        // A rate change (including 0 → limit mid-transfer) starts a fresh
        // window: keeping the old windowStart would hand out `rate × elapsed`
        // as one burst, ignoring the new cap until it is used up.
        if (first !== bucket.lastRate) {
          bucket.lastRate = first
          bucket.windowStart = Date.now()
          bucket.windowBytes = 0
        }
        bucket.windowBytes += n
        for (;;) {
          const rate = this.jobRate.get(jobId) ?? 0
          if (rate <= 0) return
          if (rate !== bucket.lastRate) {
            bucket.lastRate = rate
            bucket.windowStart = Date.now()
            bucket.windowBytes = 0
            return
          }
          const elapsed = Date.now() - bucket.windowStart
          const budget = (rate * elapsed) / 1000
          if (bucket.windowBytes <= budget) return
          if (settled) throw new Error(SshManager.CANCELLED_TEXT)
          // Sleep in short slices until the shared budget covers the bytes sent
          // so far. The old single 5 s sleep reset the window and dropped the
          // debt, so a low rate (below chunk/5s) ran over the cap.
          const wait = Math.min(1000, ((bucket.windowBytes - budget) / rate) * 1000 + 5)
          await new Promise((r) => setTimeout(r, wait))
        }
      }

      ;(async () => {
        try {
          readable.on('error', (e: Error) => finish(e))
          writable.on('error', (e: Error) => finish(e))
          // ssh2's SFTP WriteStream destroys itself inside _final(), so on a clean
          // end it emits 'close' WITHOUT 'finish' and writableFinished stays
          // false (checked under Electron's Node). "end() was called by us, after
          // every chunk was written and acked, and nothing errored" is the real
          // success condition; a stream torn down before that is a failure.
          writable.on('close', () => {
            const ended = writable.writableFinished || (writable.writableEnded && !writable.errored)
            finish(ended ? undefined : new Error('transfer-closed-before-finish'))
          })
          for await (const chunk of readable) {
            if (settled) return
            await waitUnpaused()
            await throttle((chunk as Buffer).length)
            if (settled) return
            onDelta((chunk as Buffer).length)
            if (!writable.write(chunk)) {
              // A destroyed/errored writable emits 'close'/'error', never
              // 'drain': waiting only for drain leaked this coroutine forever.
              await new Promise<void>((r) => {
                const done = (): void => {
                  writable.removeListener('drain', done)
                  writable.removeListener('close', done)
                  writable.removeListener('error', done)
                  r()
                }
                writable.once('drain', done)
                writable.once('close', done)
                writable.once('error', done)
              })
              if (settled) return
            }
          }
          // The readable ended: signal EOF to the writable so it flushes and
          // emits 'finish' (which finishes the pipe). Without this the promise
          // would hang, since 'finish'/'close' never fire on an open stream.
          if (!settled) writable.end()
        } catch (e) {
          if (!settled) finish(e as Error)
        }
      })()
    })
  }

  /** Downloads files/folders into localBase, streaming: files are downloaded as
   *  the tree is walked (no full pre-scan), so a huge/deep folder starts
   *  immediately instead of hanging on "scanning". knownTotal grows as sizes are
   *  discovered via readdir attrs, giving a moving percentage. Depth-capped
   *  against symlink loops and resilient to unreadable entries. */
  async downloadJob(
    sessionId: string,
    items: { path: string; name: string; isDir: boolean }[],
    localBase: string,
    jobId: string,
    concurrency?: number,
    rateBytesPerSec = 0,
    verifyChecksums = false,
    /** Pack jobs download a temporary /tmp archive: report the source directory as
     *  remoteDir and leave remotePath unset so history's Locate/retry don't target /tmp. */
    historyRemoteDir?: string
  ): Promise<{
    files: number
    failures: number
    cancelled: boolean
    checksumFails: number
    walkError?: string
  }> {
    this.registerJob(jobId, sessionId, 'down')
    if (rateBytesPerSec > 0) this.jobRate.set(jobId, rateBytesPerSec)
    // Release every mapping registered above on any early exit (see syncJob's
    // releaseJob for why partial cleanup is not enough).
    const releaseJob = (): void => {
      this.cancelledJobs.delete(jobId)
      this.pausedJobs.delete(jobId)
      this.clearJobRate(jobId)
      this.finishJobAudit(jobId)
      this.jobSession.delete(jobId)
      this.lastProgressAt.delete(jobId)
    }
    // If the SFTP channel can't be opened the job never emits a terminal event,
    // so drop the mapping here to avoid leaking it.
    const sftp = await this.getSftp(sessionId).catch((e) => {
      releaseJob()
      throw e
    })
    const conc = clampConcurrency(concurrency ?? SshManager.CONCURRENCY, SshManager.CONCURRENCY)
    // A machine token, not display text: the renderer localizes it (sfp.nItems),
    // so an English UI no longer shows the Chinese "N 项".
    const label = items.length === 1 ? items[0].name : `items:${items.length}`
    // The target folder is not guaranteed to exist: a resumed queue may point at
    // a directory the user deleted, and dragging onto a new folder passes one
    // that was never made. Without this every write failed with ENOENT and the
    // job still reported success, having written nothing.
    try {
      await mkdir(this.longPath(localBase), { recursive: true })
    } catch (e) {
      // Fail closed: if the target folder can't be created, every file write
      // would fail anyway — clean up the job mappings and let the IPC report
      // ok:false instead of a silent empty success.
      releaseJob()
      throw e
    }
    let bytesDone = 0
    let filesDone = 0
    let discovered = 0
    let knownTotal = 0
    const failures: string[] = []
    // Files that copied fine but whose SHA-256 didn't match the remote — a
    // silent-corruption signal, kept apart from copy failures (different cause).
    const sumFails: string[] = []
    // A producer (walk) fills this queue; a pool of workers drains it in
    // parallel — streaming (downloads start as files are found) AND concurrent.
    const queue: { remote: string; local: string; name: string }[] = []
    let walkDone = false
    const emit = (name: string, done?: boolean, error?: string, withItems = false): void =>
      this.emitProgress({ id: jobId, name, direction: 'down', transferred: bytesDone, total: knownTotal, count: discovered, index: filesDone, remoteDir: historyRemoteDir ?? (items[0]?.path ? this.parentOf(items[0].path) : undefined), localDir: localBase, isDir: items.length === 1 ? items[0].isDir : undefined, remotePath: historyRemoteDir ? undefined : (items.length === 1 ? items[0].path : undefined), items: withItems ? items : undefined, done, error })

    const walk = async (remote: string, base: string, name: string, isDir: boolean, depth: number): Promise<void> => {
      if (this.cancelledJobs.has(jobId) || depth > 64) return
      const local = this.safeLocalJoin(base, name)
      await this.assertLocal?.(local)
      if (isDir) {
        await mkdir(this.longPath(local), { recursive: true })
        let list: { filename: string; attrs: { size: number; isDirectory(): boolean } }[]
        try {
          list = await this.readdirFull(sftp, remote)
        } catch {
          // A top-level folder that can't be listed would otherwise "succeed"
          // with zero files (an empty local dir, nothing queued) and the IPC
          // would answer ok:true. Report it as a failure instead. Nested
          // unreadable dirs stay best-effort skips.
          if (depth === 0) failures.push(name)
          return
        }
        for (const it of list) if (!it.attrs.isDirectory()) knownTotal += it.attrs.size
        for (const it of list) {
          try {
            await walk(this.posixJoin(remote, it.filename), local, it.filename, it.attrs.isDirectory(), depth + 1)
          } catch {
            // A child that can't be walked (nested mkdir EACCES/EPERM, etc.)
            // must be counted: otherwise a folder whose every child throws
            // reports 0 discovered / 0 failures and the IPC answers ok:true.
            failures.push(it.filename)
          }
        }
      } else {
        while (queue.length >= SshManager.QUEUE_MAX && !this.cancelledJobs.has(jobId)) {
          await new Promise((r) => setTimeout(r, 15))
        }
        if (this.cancelledJobs.has(jobId)) return
        discovered++
        queue.push({ remote, local, name: basename(local) })
      }
    }

    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.cancelledJobs.has(jobId)) return
        const item = queue.shift()
        if (!item) {
          if (walkDone) return
          await new Promise((r) => setTimeout(r, 15))
          continue
        }
        let read: Readable | undefined
        let write: Writable | undefined
        let remoteInfo: { size: number; mtimeMs: number } | null = null
        const partialKey = `${sessionId}\u0000${item.remote}`
        const priorPartial = this.partialDownloads.get(partialKey)
        // A download in progress is not an "interrupted" entry: take it out of
        // the map so the 500-entry eviction can never unlink the staged file
        // this worker is writing to (a failure re-adds it below).
        if (priorPartial) this.partialDownloads.delete(partialKey)
        const stagedLocal = priorPartial?.path ?? `${item.local}.xssh-part-${randomUUID()}`
        let ownsLocalStage = !!priorPartial?.path
        try {
          emit(item.name)
          // Both streams are built here so a throwing constructor can't leave
          // the other one orphaned (a stream nobody listens to turns its
          // 'error' into an uncaught exception).
          // Resume: only a transfer this process interrupted of the *same* remote
          // version continues where it stopped (append); anything else in the
          // local path — an older copy, a different build of the file — is
          // replaced from the start. On error/cancel the partial is kept so the
          // next attempt can pick up from it.
          let offset = 0
          await this.assertLocal?.(item.local)
          remoteInfo = await this.statFile(sftp, item.remote)
          const localSize = await stat(this.longPath(stagedLocal)).then(s => s.size).catch(() => 0)
          if (remoteInfo && priorPartial && priorPartial.localSize === localSize && priorPartial.remoteSize === remoteInfo.size && priorPartial.remoteMtimeMs === remoteInfo.mtimeMs) offset = localSize
          // offset 0 (including a zero-byte partial) must clear the staged file:
          // creating it below with flags 'wx' would fail with EEXIST forever.
          if (offset === 0) await unlink(this.longPath(stagedLocal)).catch(() => undefined)
          read = offset ? sftp.createReadStream(item.remote, { start: offset }) : sftp.createReadStream(item.remote)
          read.on('error', () => undefined)
          // `r+` + start (not `a`): appending must not *create* the partial if
          // it vanished between the stat above and the open — a fresh empty
          // file would receive only the tail and be renamed over the
          // destination as a "successful" download missing its first `offset`
          // bytes. `r+` fails with ENOENT instead.
          write = createWriteStream(
            this.longPath(stagedLocal),
            offset ? { flags: 'r+', start: offset } : { flags: 'wx' }
          )
          write.once('open', () => { ownsLocalStage = true })
          write.on('error', () => undefined)
          const closed = new Promise<void>(resolve => write!.once('close', resolve))
          await this.pipeStream(
            jobId,
            read,
            write,
            (n) => {
              bytesDone += n
              emit(item.name)
            }
          )
          filesDone++
          await closed
          if (this.cancelledJobs.has(jobId)) throw new Error(SshManager.CANCELLED_TEXT)
          await rename(this.longPath(stagedLocal), this.longPath(item.local))
          this.partialDownloads.delete(partialKey)
          if (verifyChecksums) {
            try {
              await this.verifyChecksum(sessionId, item.remote, item.local)
            } catch {
              if (this.cancelledJobs.has(jobId)) return
              sumFails.push(item.name)
            }
          }
        } catch {
          read?.destroy()
          if (write && !(write as Writable & { closed?: boolean }).closed) {
            const closed = new Promise<void>(resolve => write!.once('close', resolve))
            write.destroy()
            await closed
          }
          // Remember what was interrupted, so a retry continues this exact
          // remote version rather than guessing from the file size.
          if (remoteInfo && ownsLocalStage) {
            const localNow = await stat(this.longPath(stagedLocal)).catch(() => null)
            if (localNow) {
              if (!this.sessions.has(sessionId)) {
                // The session died while this download was streaming:
                // releaseSessionResources already ran (before this entry
                // existed), nobody can resume it — drop the staged file.
                await unlink(this.longPath(stagedLocal)).catch(() => undefined)
              } else {
                this.partialDownloads.set(partialKey, {
                  path: stagedLocal,
                  localSize: localNow.size,
                  remoteSize: remoteInfo.size,
                  remoteMtimeMs: remoteInfo.mtimeMs
                })
                // Bound the map: interrupted downloads of closed sessions are
                // cleared above, but a long-lived session could still grow it.
                while (this.partialDownloads.size > 500) {
                  const oldest = this.partialDownloads.keys().next().value
                  if (oldest === undefined) break
                  const dropped = this.partialDownloads.get(oldest)
                  this.partialDownloads.delete(oldest)
                  // Evicted from the resume table = can never be resumed: clean up.
                  if (dropped?.path) void unlink(this.longPath(dropped.path)).catch(() => undefined)
                }
              }
            }
          }
          if (!remoteInfo && ownsLocalStage) await unlink(this.longPath(stagedLocal)).catch(() => undefined)
          if (this.cancelledJobs.has(jobId)) return
          failures.push(item.name)
        }
      }
    }

    emit(label)
    let walkError: Error | null = null
    const walkP = (async () => {
      try {
        for (const it of items) {
          if (this.cancelledJobs.has(jobId)) return
          if (!it.isDir) {
            try {
              knownTotal += await this.statSize(sftp, it.path)
            } catch {
              /* size unknown */
            }
          }
          await walk(it.path, localBase, it.name, it.isDir, 0)
        }
      } catch (e) {
        walkError = e as Error
      } finally {
        walkDone = true
      }
    })()
    let cancelled = false
    try {
      // Promise.all up front: awaiting walkP first would leave a worker
      // rejection unhandled until we got here.
      const workers = Promise.all(Array.from({ length: conc }, () => worker()))
      await walkP
      await workers
      cancelled = this.cancelledJobs.has(jobId)
      if (cancelled) {
        emit(label, false, SshManager.CANCELLED_TEXT)
      } else if (walkError) {
        emit(label, false, friendlyError((walkError as Error).message), true)
      } else if (failures.length) {
        emit(label, false, `files-failed:${failures.length}`, true)
      } else if (sumFails.length) {
        emit(label, false, `checksum-mismatch:${sumFails.length}`, true)
      } else {
        // 成功也带上目标目录 / 条目(和失败那条一样):否则下载历史没有 localDir,
        // 「在文件夹中显示」出不来,多文件下载的 items 也丢了。
        emit(label, true, undefined, true)
      }
    } finally {
      this.cancelledJobs.delete(jobId)
      this.pausedJobs.delete(jobId)
      this.clearJobRate(jobId)
      this.finishJobAudit(jobId)
      this.jobSession.delete(jobId)
      this.lastProgressAt.delete(jobId)
    }
    // Callers report these: a cancelled or failed download used to come back to
    // the renderer as ok with the item count.
    return {
      files: filesDone,
      failures: failures.length,
      cancelled,
      checksumFails: sumFails.length,
      walkError: walkError ? friendlyError((walkError as Error).message) : undefined
    }
  }

  /** Compares a just-downloaded file's SHA-256 against the remote copy.
   *  Throws on a genuine mismatch; silently no-ops when it cannot verify
   *  (exec failed, no sha256sum, unparseable output) so a missing tool never
   *  fails a transfer. */
  private async verifyChecksum(sessionId: string, remotePath: string, localPath: string): Promise<void> {
    // Single-quote the path (escaping embedded quotes) so spaces stay in one
    // token; `--` guards against names that start with a dash.
    // Plain concatenation, not a template inside a template: the nested backticks
    // desynced scripts/lint-i18n-main.mjs's string scanner and hid the rest of the file.
    const q = "'" + remotePath.replace(/'/g, "'\\''") + "'"
    let out: string
    try {
      out = await this.execCommand(sessionId, `sha256sum -- ${q} 2>/dev/null`)
    } catch {
      return
    }
    const remoteHash = out.trim().split(/\s+/)[0]?.toLowerCase()
    if (!remoteHash || !/^[a-f0-9]{64}$/.test(remoteHash)) return
    const localHash = await sha256File(this.longPath(localPath))
    if (localHash !== remoteHash) throw new Error('sha256 mismatch')
  }

  /** Compares a local and a remote directory tree, returning the relative
   *  paths that exist on only one side or differ in size (rsync-style diff). */
  async diffDirs(
    sessionId: string,
    localDir: string,
    remoteDir: string
  ): Promise<{ onlyLocal: string[]; onlyRemote: string[]; sizeDiff: string[] }> {
    const sftp = await this.getSftp(sessionId)
    const localMap = new Map<string, TreeEntry>()
    const remoteMap = new Map<string, TreeEntry>()
    const [localOk, remoteOk] = await Promise.all([
      this.walkLocalTree(localDir, '', localMap),
      this.walkRemoteTree(sftp, remoteDir, '', remoteMap)
    ])
    // A partial snapshot would report files as "only on one side"; say so
    // instead of showing a wrong diff.
    if (!localOk || !remoteOk) throw new Error('sync-list-failed')
    const onlyLocal: string[] = []
    const onlyRemote: string[] = []
    const sizeDiff: string[] = []
    // Cap each list so a huge tree can't produce an unbounded IPC payload / DOM.
    const cap = (arr: string[]): string[] => (arr.length > 2000 ? arr.slice(0, 2000) : arr)
    for (const rel of localMap.keys()) {
      const R = remoteMap.get(rel)
      if (!R) onlyLocal.push(rel)
      else if (R.size !== localMap.get(rel)!.size) sizeDiff.push(rel)
    }
    for (const rel of remoteMap.keys()) if (!localMap.has(rel)) onlyRemote.push(rel)
    return {
      onlyLocal: cap(onlyLocal.sort()),
      onlyRemote: cap(onlyRemote.sort()),
      sizeDiff: cap(sizeDiff.sort())
    }
  }

  /** Uploads local files/folders into remoteDir, streaming like downloadJob: a
   *  producer walks the local tree (creating each remote dir as it reaches it)
   *  while a pool of workers uploads what it finds. A folder with thousands of
   *  entries therefore shows a row and starts transferring at once, instead of
   *  sitting silent through a full pre-scan followed by one serial mkdir
   *  round-trip per directory. Unreadable entries are skipped, not fatal. */
  async uploadJob(
    sessionId: string,
    localPaths: string[],
    remoteDir: string,
    jobId: string,
    concurrency?: number,
    rateBytesPerSec = 0,
    overwrite: UploadOverwrite = 'overwrite'
  ): Promise<{ files: number; failures: number; cancelled: boolean; walkError?: string }> {
    this.registerJob(jobId, sessionId, 'up')
    if (rateBytesPerSec > 0) this.jobRate.set(jobId, rateBytesPerSec)
    const conc = clampConcurrency(concurrency ?? SshManager.CONCURRENCY, SshManager.CONCURRENCY)
    // Machine token (see downloadJob): localized by the renderer.
    const label = localPaths.length === 1 ? basename(localPaths[0]) : `items:${localPaths.length}`
    let bytesDone = 0
    let filesDone = 0
    let discovered = 0
    let knownTotal = 0
    // Only the count is ever reported, and a tree can fail by the hundred
    // thousand — don't retain a name per failure.
    let failures = 0
    // Captured before the job id is cleaned up in the finally blocks below, so
    // the caller can tell a cancelled upload from a completed one (a cancelled
    // job used to come back as ok, and a deploy/extract then ran anyway).
    let cancelled = false
    let walkError: Error | null = null
    const queue: { local: string; remote: string; name: string }[] = []
    let walkDone = false
    const emit = (name: string, done?: boolean, error?: string, withPaths = false): void =>
      this.emitProgress({ id: jobId, name, direction: 'up', transferred: bytesDone, total: knownTotal, count: discovered, index: filesDone, remoteDir, localPaths: withPaths ? localPaths : undefined, done, error })

    // finally guarantees cleanup even if getSftp throws before any event.
    try {
      const sftp = await this.getSftp(sessionId)

      const walk = async (local: string, remoteBase: string, name: string, depth: number): Promise<void> => {
        if (this.cancelledJobs.has(jobId) || depth > 64) return // depth guards symlink loops
        const remote = this.posixJoin(remoteBase, name)
        let st: Awaited<ReturnType<typeof stat>>
        try {
          await this.assertLocal?.(local)
          st = await stat(this.longPath(local))
        } catch {
          failures++ // unreadable / path too long — skip, don't fail the job
          return
        }
        if (st.isDirectory()) {
          try {
            await this.mkdir(sessionId, remote)
          } catch {
            /* already exists, or unwritable — its children will report */
          }
          let items: string[]
          try {
            items = await readdir(this.longPath(local))
          } catch {
            failures++
            return
          }
          for (const item of items) await walk(join(local, item), remote, item, depth + 1)
        } else {
          // The producer runs far ahead of 4 workers, so a huge tree would
          // otherwise queue every file it finds. Let the pool catch up instead
          // of holding the whole listing in memory.
          while (queue.length >= SshManager.QUEUE_MAX && !this.cancelledJobs.has(jobId)) {
            await new Promise((r) => setTimeout(r, 15))
          }
          discovered++
          knownTotal += st.size
          queue.push({ local, remote, name })
        }
      }

      const worker = async (): Promise<void> => {
        for (;;) {
          if (this.cancelledJobs.has(jobId)) return
          const item = queue.shift()
          if (!item) {
            if (walkDone) return
            await new Promise((r) => setTimeout(r, 15))
            continue
          }
          // Everything the loop does stays inside the try: a worker that
          // rejects would take the terminal event (and the job's UI row) with
          // it, and could surface as an unhandled rejection.
          let read: Readable | undefined
          let write: Writable | undefined
          try {
            emit(item.name)
            // Conflict policy for files that already exist at the target.
            // - skip: leave existing remote files alone (counted as done).
            // - keep: upload alongside under a fresh name (name (1).ext, ...).
            // - overwrite (default): resume partials; skip a remote file that is the
            //   same size *and* not older; otherwise write from the start / offset.
            let localSize: number | null = null
            let localMtime = 0
            try {
              const st = await stat(this.longPath(item.local))
              localSize = st.size
              localMtime = st.mtimeMs
            } catch {
              /* source missing — let the stream error below */
            }
            if (localSize !== null) {
              const remote = await this.statFile(sftp, item.remote)
              const remoteSize = remote ? remote.size : -1
              const exists = remote !== null
              if (exists && overwrite === 'skip') {
                filesDone++
                if (localSize) bytesDone += localSize
                emit(item.name)
                continue
              }
              if (exists && overwrite === 'keep') {
                item.remote = await this.uniqueRemote(sftp, item.remote)
              } else if (!exists || overwrite !== 'keep') {
                // overwrite (default) resume/from-scratch. Equal size is not
                // equal content — editing one character keeps the length — so
                // skip only when the remote copy is at least as new. The 1 s
                // slack covers sftp's second-resolution mtime.
                if (remote && remoteSize === localSize && remote.mtimeMs >= localMtime - 1000) {
                  filesDone++
                  if (localSize) bytesDone += localSize
                  emit(item.name)
                  continue
                }
                // A complete staged replacement never resumes from an unrelated destination.
              }
            }
            // Complete staged replacements do not reuse arbitrary remote prefixes.
            await this.stagedUpload(sftp, item.local, item.remote, jobId, (n) => {
              bytesDone += n
              emit(item.name)
            })
            filesDone++
          } catch {
            read?.destroy()
            write?.destroy()
            if (this.cancelledJobs.has(jobId)) return
            failures++
          }
        }
      }

      emit(label)
      const walkP = (async () => {
        try {
          for (const p of localPaths) {
            if (this.cancelledJobs.has(jobId)) return
            // A drive root ("D:\") has no basename; fall back to a usable name.
            await walk(p, remoteDir, basename(p) || p.replace(/[:\\/]/g, ''), 0)
          }
        } catch (e) {
          walkError = e as Error
        } finally {
          walkDone = true
        }
      })()
      try {
        // Promise.all up front: awaiting walkP first would leave a worker
        // rejection unhandled until we got here.
        const workers = Promise.all(
          Array.from({ length: conc }, () => worker())
        )
        await walkP
        await workers
        cancelled = this.cancelledJobs.has(jobId)
        if (cancelled) {
          emit(label, false, SshManager.CANCELLED_TEXT)
        } else if (walkError) {
          emit(label, false, friendlyError((walkError as Error).message), true)
        } else if (failures) {
          emit(label, false, `files-failed:${failures}`, true)
        } else {
          const t = bytesDone || 1
          // remoteDir too: the renderer persists transfer history from this
          // terminal event, and "Locate" is gated on it (same as the error path).
          this.emitProgress({ id: jobId, name: label, direction: 'up', transferred: t, total: t, count: discovered, localPaths, remoteDir, done: true })
        }
      } finally {
        this.cancelledJobs.delete(jobId)
      }
    } finally {
      // Also the cancelled flag: a cancel can land between the jobSession
      // registration and the getSftp rejection, before the inner finally
      // (which only runs once workers start) ever gets there.
      this.cancelledJobs.delete(jobId)
      this.pausedJobs.delete(jobId)
      this.clearJobRate(jobId)
      this.finishJobAudit(jobId)
      this.jobSession.delete(jobId)
      this.lastProgressAt.delete(jobId)
    }
    // Callers report all three. A local path that could not even be stat'ed
    // only bumps `failures`, and the counts used to be dropped on the floor —
    // so uploading a path that does not exist answered "ok, 1 file". A walk
    // error has to surface too, or an unreadable dir reads as "nothing to do".
    return {
      files: filesDone,
      failures,
      cancelled,
      walkError: walkError ? friendlyError((walkError as Error).message) : undefined
    }
  }

  /** Windows caps ordinary paths at 260 chars, which a deep folder (node_modules
   *  and friends) blows past; the \\?\ prefix lifts the limit. No-op elsewhere,
   *  and on already-prefixed or short paths. */
  private longPath(p: string): string {
    if (process.platform !== 'win32' || p.length < 240 || p.startsWith('\\\\')) return p
    return `\\\\?\\${resolve(p)}`
  }

  /** Silent recursive download (no progress) into localBase; used for drag-out
   *  and by the external-editor / open-with staging paths, which await it.
   *
   *  Producer/consumer like downloadJob: the walk stays serial over directories
   *  (one readdir per dir) while files stream through a worker pool, because a
   *  serial walk capped the whole folder at one file per round-trip — ~60 s for a
   *  folder at ~5 MB/s, where the link could saturate several times over.
   *
   *  The walk is depth-capped and best-effort: an entry that cannot be brought
   *  down — unreadable, a name the local filesystem cannot hold, a directory
   *  that cannot be created — costs that one entry, not the folder, and is
   *  counted in the returned `skipped` so a caller can say "3 items were not
   *  copied" instead of handing over a quiet hole. What still throws: the
   *  requested folder itself being unreadable, a failure to create the top
   *  directory, and a folder whose EVERY child was lost (`download-tree-empty`),
   *  because an empty skeleton read back as a complete download is worse than an
   *  error. */
  async downloadTree(
    sessionId: string,
    remotePath: string,
    localBase: string,
    name: string,
    isDir: boolean,
    concurrency?: number
  ): Promise<{ path: string; skipped: number }> {
    const sftp = await this.getSftp(sessionId)
    const top = this.safeLocalJoin(localBase, name)
    // A bare file needs no pool: it used to be the whole (serial) method.
    if (!isDir) {
      await this.pipeStream(randomUUID(), sftp.createReadStream(remotePath), createWriteStream(this.longPath(top)), () => undefined, this.longPath(top))
      return { path: top, skipped: 0 }
    }

    const conc = clampConcurrency(concurrency ?? SshManager.CONCURRENCY, SshManager.CONCURRENCY)
    const queue: { remote: string; local: string; key: string }[] = []
    let walkDone = false
    let cancelled = false
    /** Entries this folder could not bring down (see the method's doc comment). */
    let skipped = 0
    /** Sequences the ghost keys standing in for names the local FS rejects. */
    let ghostSeq = 0
    // The root's key can't be its local path — a same-named nested dir would
    // collide with it — so it gets a marker no path can spell.
    const ROOT = '\u0000'
    // The tree's shape, recorded during the walk; the "did this folder come out
    // empty" verdict is computed once, AFTER the workers drain.
    //
    // The first version of this pool counted each dir's children and decremented
    // as transfers landed. That raced: a nested dir settled inside its own walk
    // — which the parent awaits — before the parent had registered that child in
    // its count, so the parent's tally went negative, its entry was deleted as
    // "fully settled", and the loop re-registered it afterwards with a count
    // nothing would ever decrement again. Every failure below the top level was
    // dropped, and a folder whose only subfolder lost all its files resolved as
    // a success with an empty directory on disk. Recording the shape and deciding
    // at the end removes the ordering problem instead of trying to survive it.
    const kids = new Map<string, string[]>([[ROOT, []]])
    const dirKids = new Set<string>()
    /** A nested dir whose readdir failed: a lost child, not fatal by itself. */
    const brokenDirs = new Set<string>()
    /** File children, by local path: did the bytes land? */
    const fileLanded = new Map<string, boolean>()

    /** A dir is lost when it had children and none of them survived. A dir that
     *  is empty on the remote is legitimately empty, so that is not a loss. */
    const dirLost = (key: string): boolean => {
      const list = kids.get(key) ?? []
      if (list.length === 0) return false
      return list.every((k) =>
        dirKids.has(k) ? brokenDirs.has(k) || dirLost(k) : fileLanded.get(k) === false
      )
    }

    const walk = async (remote: string, local: string, key: string, depth: number): Promise<void> => {
      // A branch the depth cap cut off counts as fine, as it always did: that cap
      // guards against server-reported cyclic dirs, it is not a download failure.
      if (cancelled || depth > 64) return
      await mkdir(this.longPath(local), { recursive: true })
      let list: { filename: string; attrs: { size: number; isDirectory(): boolean } }[]
      try {
        list = await this.readdirFull(sftp, remote)
      } catch (e) {
        // The folder the caller asked for could not be read at all: resolving
        // would hand the caller an empty directory with no error, and a caller
        // like prefetchDrag reads a resolved promise as a complete download.
        // Below the top level one unreadable dir stays best-effort.
        if (key === ROOT) throw e instanceof Error ? e : new Error(String(e))
        brokenDirs.add(key)
        return
      }
      const mine = kids.get(key) ?? []
      kids.set(key, mine)
      for (const it of list) {
        if (cancelled) return
        let childLocal: string
        try {
          childLocal = this.safeLocalJoin(local, it.filename)
        } catch {
          // A name the local filesystem cannot hold (a traversal, or a server
          // reporting a path separator inside a filename). Losing one row must
          // not abandon the folder — but it does have to be counted, or the
          // "everything failed" check below would see an empty dir and call it
          // a success. The ghost key is never a real path.
          mine.push(`\u0001ghost${ghostSeq++}`)
          fileLanded.set(mine[mine.length - 1], false)
          skipped++
          continue
        }
        const childRemote = this.posixJoin(remote, it.filename)
        mine.push(childLocal)
        kids.set(childLocal, [])
        const childIsDir = it.attrs.isDirectory()
        try {
          if (childIsDir) {
            dirKids.add(childLocal)
            await walk(childRemote, childLocal, childLocal, depth + 1)
          } else {
            // Don't let the walk run unboundedly ahead of the transfers.
            while (queue.length > SshManager.QUEUE_MAX && !cancelled) {
              await new Promise((r) => setTimeout(r, 15))
            }
            if (cancelled) return
            queue.push({ remote: childRemote, local: childLocal, key: childLocal })
          }
        } catch {
          if (cancelled) return
          // Reached when the child's own mkdir failed — a reserved Windows name
          // (`CON`, `NUL`), a read-only volume, disk full — or a traversal threw
          // deeper in. Same rule: lose the child, keep the folder.
          if (childIsDir) brokenDirs.add(childLocal)
          else fileLanded.set(childLocal, false)
          skipped++
        }
      }
    }

    const worker = async (): Promise<void> => {
      for (;;) {
        if (cancelled) return
        const item = queue.shift()
        if (!item) {
          if (walkDone) return
          await new Promise((r) => setTimeout(r, 15))
          continue
        }
        let read: Readable | undefined
        let write: Writable | undefined
        try {
          read = sftp.createReadStream(item.remote)
          write = createWriteStream(this.longPath(item.local))
          await this.pipeStream(randomUUID(), read, write, () => undefined, this.longPath(item.local))
          fileLanded.set(item.key, true)
        } catch {
          read?.destroy()
          write?.destroy()
          if (cancelled) return
          // Best-effort: one unreadable entry must not block the whole download.
          fileLanded.set(item.key, false)
          skipped++
        }
      }
    }

    try {
      // Promise.all up front: awaiting the walk first would leave a worker
      // rejection unhandled until we got there (same reason as uploadJob).
      const workers = Promise.all(Array.from({ length: conc }, () => worker()))
      try {
        await walk(remotePath, top, ROOT, 0)
      } finally {
        walkDone = true
      }
      await workers
      // A cancelled run isn't judged: files still queued never reported in, and
      // the caller is tearing this staging down anyway.
      if (cancelled) return { path: top, skipped }
      if (dirLost(ROOT)) throw new Error(`download-tree-empty:${name}`)
    } catch (e) {
      // Stop the pool and drain what's queued: a worker rejection must not
      // become an unhandled rejection after this method already settled.
      cancelled = true
      queue.length = 0
      throw e instanceof Error ? e : new Error(String(e))
    } finally {
      walkDone = true
    }
    return { path: top, skipped }
  }

  private stagingCleanupTimeoutMs = 2000

  /** ssh2 deliberately omits close when CLOSE fails. Cleanup must also finish
   * if a disconnected SFTP peer never answers the outstanding request. */
  private closeStagingStream(write: Writable): Promise<void> {
    if ((write as Writable & { isClosed?: boolean }).isClosed || write.closed) return Promise.resolve()
    return new Promise(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        write.removeListener('close', done)
        write.removeListener('error', done)
        resolve()
      }
      const timer = setTimeout(done, this.stagingCleanupTimeoutMs)
      timer.unref?.()
      write.once('close', done)
      write.once('error', done)
      write.destroy()
    })
  }

  private cleanupRemoteStage(sftp: SFTPWrapper, path: string): Promise<void> {
    return new Promise(resolve => {
      const done = (): void => { clearTimeout(timer); resolve() }
      const timer = setTimeout(done, this.stagingCleanupTimeoutMs)
      timer.unref?.()
      try { sftp.unlink(path, done) } catch { done() }
    })
  }

  /** Never write into the destination inode. An unsupported overwrite extension
   * fails safely: standard SFTP rename may create a new target, but must not
   * remove an existing one to make room. */
  private async stagedUpload(sftp: SFTPWrapper, local: string, requestedTarget: string, job: string, delta: (n: number) => void): Promise<void> {
    if (this.jobSession.has(job)) await this.assertLocal?.(local)
    const target = await new Promise<string>((resolve, reject) => sftp.realpath(requestedTarget, (error, path) => {
      if (!error) resolve(path)
      else if ((error as Error & { code?: number }).code === 2) resolve(requestedTarget)
      else reject(error)
    }))
    const options = await this.remoteWriteOptions(sftp, target)
    const temp = `${target}.xssh-part-${randomUUID()}`
    let read: Readable | undefined
    let write: Writable | undefined
    let ownsTemp = false
    try {
      write = sftp.createWriteStream(temp, { ...options, flags: 'wx' })
      write.once('open', () => { ownsTemp = true })
      write.on('error', () => undefined)
      read = createReadStream(this.longPath(local))
      await this.pipeStream(job, read, write, delta)
      if (this.cancelledJobs.has(job)) throw new Error(SshManager.CANCELLED_TEXT)
      await this.replaceRemote(sftp, temp, target)
    } catch (error) {
      read?.destroy()
      if (write) await this.closeStagingStream(write)
      if (ownsTemp) await this.cleanupRemoteStage(sftp, temp)
      throw error
    }
  }

  /** Moves a fully written temp file onto its destination without ever writing
   *  into the destination. Servers with posix-rename@openssh.com replace it in
   *  one step. Others (Dropbear, many NAS / router firmwares) either answer
   *  OP_UNSUPPORTED or, in ssh2, make the call throw because the extension was
   *  never advertised — both mean "use plain rename". Plain SFTP v3 rename will
   *  not replace an existing file, so an existing destination is first moved
   *  aside and put back if the final rename fails. */
  private replaceRemote(sftp: SFTPWrapper, temp: string, target: string): Promise<void> {
    const rename = (from: string, to: string): Promise<void> =>
      new Promise((resolve, reject) => sftp.rename(from, to, e => (e ? reject(e) : resolve())))
    const unlink = (path: string): Promise<void> =>
      new Promise((resolve, reject) => sftp.unlink(path, e => (e ? reject(e) : resolve())))
    const fallback = async (): Promise<void> => {
      try {
        await rename(temp, target)
        return
      } catch (first) {
        let targetIsDir = false
        const exists = await new Promise<boolean>(resolve =>
          sftp.stat(target, (err, attrs) => {
            if (err) return resolve(false)
            targetIsDir = typeof attrs.isDirectory === 'function' && attrs.isDirectory()
            resolve(true)
          })
        )
        if (!exists) throw first
        // A directory must never be renamed aside and replaced by a file: the
        // backup cleanup would fail (EISDIR) and its contents would be stranded
        // under a hidden .xssh-old-* name.
        if (targetIsDir) throw first
      }
      const old = `${target}.xssh-old-${randomUUID()}`
      await rename(target, old)
      try {
        await rename(temp, target)
      } catch (e) {
        await rename(old, target).catch(() => undefined)
        throw e
      }
      // The new content is already in place: a failed cleanup must not fail the
      // transfer, but it must not vanish silently either — every save would
      // leave another `.xssh-old-<uuid>` copy behind. Retry briefly, then log.
      let cleaned = false
      for (let attempt = 0; attempt < 3 && !cleaned; attempt++) {
        try {
          await unlink(old)
          cleaned = true
        } catch {
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)))
        }
      }
      if (!cleaned) console.warn(`[ssh] could not remove staging backup ${old}`)
    }
    return new Promise<void>((resolve, reject) => {
      const unsupported = (error: unknown): boolean => {
        const e = error as Error & { code?: number }
        return e.code === 8 || (e.code === undefined && /does not support/i.test(e.message))
      }
      const useFallback = (): void => void fallback().then(resolve, reject)
      try {
        sftp.ext_openssh_rename(temp, target, error => {
          if (!error) return resolve()
          if (unsupported(error)) return useFallback()
          reject(error)
        })
      } catch (error) {
        if (unsupported(error)) return useFallback()
        reject(error)
      }
    })
  }

  private async stagedDownload(sftp: SFTPWrapper, remote: string, local: string, job: string, delta: (n: number) => void): Promise<void> {
    await this.assertLocal?.(local)
    const temp = `${local}.xssh-part-${randomUUID()}`
    let read: Readable | undefined
    let write: Writable | undefined
    let ownsTemp = false
    try {
      write = createWriteStream(this.longPath(temp), { flags: 'wx' })
      write.once('open', () => { ownsTemp = true })
      write.on('error', () => undefined)
      const closed = new Promise<void>(resolve => write!.once('close', resolve))
      read = sftp.createReadStream(remote)
      await this.pipeStream(job, read, write, delta)
      await closed
      if (this.cancelledJobs.has(job)) throw new Error(SshManager.CANCELLED_TEXT)
      await rename(this.longPath(temp), this.longPath(local))
    } finally {
      read?.destroy()
      if (write && !(write as Writable & { closed?: boolean }).closed) {
        const closed = new Promise<void>(resolve => write!.once('close', resolve))
        write.destroy()
        await closed
      }
      if (ownsTemp) await unlink(this.longPath(temp)).catch(() => undefined)
    }
  }

  /** Preserve existing permissions; only a missing file gets the creation default. */
  private async remoteWriteOptions(sftp: SFTPWrapper, path: string, offset = 0): Promise<ReturnType<typeof uploadStreamOptions>> {
    const mode = await new Promise<number>((resolve, reject) => {
      sftp.stat(path, (err, attrs) => {
        if (err) {
          if ((err as Error & { code?: number }).code === 2) resolve(0o644)
          else reject(err)
        } else resolve(attrs.mode & 0o7777)
      })
    })
    return { ...uploadStreamOptions(offset), mode }
  }

  /** Silent single-file upload (no progress); used for external-editor save-back. */
  async putFileSilent(sessionId: string, localPath: string, remoteDir: string, name: string): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    const remote = this.posixJoin(remoteDir, name)
    await this.stagedUpload(sftp, localPath, remote, randomUUID(), () => undefined)
    this.audit(sessionId, 'transfer', `up ${remote} complete`)
  }

  async mkdir(sessionId: string, path: string): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    await new Promise<void>((res, rej) => sftp.mkdir(path, (e) => (e ? rej(e) : res())))
  }

  /** Recursively ensures a remote directory (and its ancestors) exist. Errors
   *  on an existing dir are ignored (idempotent); a genuinely unwritable parent
   *  surfaces via the child upload instead. */
  private async ensureRemoteDir(sftp: SFTPWrapper, path: string): Promise<void> {
    const parent = this.parentOf(path)
    if (parent && parent !== path && parent !== '.' && parent !== '/') {
      await this.ensureRemoteDir(sftp, parent)
    }
    await new Promise<void>((res) => {
      sftp.mkdir(path, () => res())
    })
  }

  /** Creates an empty file, failing if it already exists. */
  async createFile(sessionId: string, path: string): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    await new Promise<void>((res, rej) =>
      sftp.open(path, 'wx', (e, handle) => {
        if (e) return rej(e)
        sftp.close(handle, (ce) => (ce ? rej(ce) : res()))
      })
    )
  }

  async rename(sessionId: string, oldPath: string, newPath: string): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    await new Promise<void>((res, rej) =>
      sftp.rename(oldPath, newPath, (e) => (e ? rej(e) : res()))
    )
  }

  /** Largest number of delete round-trips in flight at once. Deletes are tiny
   *  metadata ops, so a wider pool than file transfers turns a many-thousand-file
   *  folder from minutes of serial round-trips into seconds. */
  private static readonly DELETE_CONCURRENCY = 16

  async deletePath(sessionId: string, path: string, isDir: boolean): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    const failed: string[] = []
    const sem = new Semaphore(SshManager.DELETE_CONCURRENCY)
    await this.rmrf(sftp, sem, path, isDir, failed)
    // One unremovable entry (e.g. no permission) must not abort the whole tree:
    // everything deletable is still gone, and we report only what remained.
    if (failed.length) {
      throw new Error(`delete-failed:${failed.length}`)
    }
  }

  /**
   * Changes permissions on a path. When recursive, files get `mode` exactly and
   * directories get [treeDirMode] of it: one mode fanned out over files and
   * folders alike used to strip the search bit from every folder (644 applied to
   * a tree), leaving them impossible to enter. A single, non-recursive change is
   * applied exactly as asked, whatever the entry is.
   */
  async chmod(
    sessionId: string,
    path: string,
    mode: number,
    recursive: boolean,
    isDir: boolean
  ): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    // Post-order: change descendants first, then the path itself. This way we
    // never strip a directory's own r/x before we've finished reading it, which
    // would otherwise abort the walk and leave the tree half-changed.
    if (recursive && isDir) await this.chmodChildren(sftp, path, mode)
    await this.chmodOne(sftp, path, recursive && isDir ? treeDirMode(mode) : mode)
  }

  private chmodOne(sftp: SFTPWrapper, path: string, mode: number): Promise<void> {
    return new Promise((res, rej) => sftp.chmod(path, mode, (e) => (e ? rej(e) : res())))
  }

  private async chmodChildren(sftp: SFTPWrapper, dir: string, mode: number): Promise<void> {
    const list = await new Promise<
      { filename: string; attrs: { isDirectory(): boolean } }[]
    >((res, rej) => sftp.readdir(dir, (e, l) => (e ? rej(e) : res(l as never))))
    for (const it of list) {
      const child = this.posixJoin(dir, it.filename)
      const isFolder = it.attrs.isDirectory()
      if (isFolder) await this.chmodChildren(sftp, child, mode)
      await this.chmodOne(sftp, child, isFolder ? treeDirMode(mode) : mode)
    }
  }

  /** Deletes a path recursively. Children of a directory are removed
   *  concurrently under a shared semaphore (bounded total round-trips), and a
   *  failure on any one entry is recorded rather than thrown, so the rest of the
   *  tree is still cleared. Returns whether the path itself was removed. */
  private async rmrf(
    sftp: SFTPWrapper,
    sem: Semaphore,
    path: string,
    isDir: boolean,
    failed: string[]
  ): Promise<boolean> {
    if (!isDir) {
      try {
        await sem.run(
          () => new Promise<void>((res, rej) => sftp.unlink(path, (e) => (e ? rej(e) : res())))
        )
        return true
      } catch {
        failed.push(path)
        return false
      }
    }
    let list: { filename: string; attrs: { isDirectory(): boolean } }[]
    try {
      list = await sem.run(
        () =>
          new Promise<{ filename: string; attrs: { isDirectory(): boolean } }[]>((res, rej) =>
            sftp.readdir(path, (e, l) => (e ? rej(e) : res(l as never)))
          )
      )
    } catch {
      failed.push(path)
      return false
    }
    // Fire all children at once; each blocks on the semaphore, so in-flight
    // requests stay bounded however wide or deep the tree is. Pending promises
    // (not requests) still scale with the entry count, which is fine for the
    // folders this handles; a multi-million-entry tree would want a work queue.
    const results = await Promise.all(
      list.map((it) =>
        this.rmrf(sftp, sem, this.posixJoin(path, it.filename), it.attrs.isDirectory(), failed)
      )
    )
    // A directory can only be removed once empty, so skip rmdir (and don't
    // double-report it) when a child survived.
    if (results.some((ok) => !ok)) return false
    try {
      await sem.run(
        () => new Promise<void>((res, rej) => sftp.rmdir(path, (e) => (e ? rej(e) : res())))
      )
      return true
    } catch {
      failed.push(path)
      return false
    }
  }

  async readTextFile(sessionId: string, path: string): Promise<string> {
    const sftp = await this.getSftp(sessionId)
    const st = await new Promise<{ size: number }>((res, rej) =>
      sftp.stat(path, (e, s) => (e ? rej(e) : res(s as never)))
    )
    if (st.size > 2 * 1024 * 1024) {
      throw new Error('file-too-large')
    }
    const buf = await new Promise<Buffer>((res, rej) => {
      const stream = sftp.createReadStream(path)
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 2 * 1024 * 1024) {
          stream.destroy(new Error('file-too-large'))
          return
        }
        chunks.push(chunk)
      })
      stream.on('error', rej)
      stream.on('end', () => res(Buffer.concat(chunks)))
    })
    return buf.toString('utf8')
  }

  /** Reads a file as base64 for inline preview (capped at `maxBytes`). */
  async readBinaryFile(sessionId: string, path: string, maxBytes = 12 * 1024 * 1024): Promise<string> {
    const sftp = await this.getSftp(sessionId)
    const st = await new Promise<{ size: number }>((res, rej) =>
      sftp.stat(path, (e, s) => (e ? rej(e) : res(s as never)))
    )
    if (st.size > maxBytes) {
      throw new Error('preview-too-large')
    }
    // Never trust stat alone: a malicious server can report a small size and
    // then stream far more. Count the actual bytes and abort at the cap.
    const buf = await new Promise<Buffer>((res, rej) => {
      const stream = sftp.createReadStream(path)
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          stream.destroy(new Error('preview-too-large'))
          return
        }
        chunks.push(chunk)
      })
      stream.on('error', rej)
      stream.on('end', () => res(Buffer.concat(chunks)))
    })
    return buf.toString('base64')
  }

  async writeTextFile(sessionId: string, path: string, content: string): Promise<void> {
    const sftp = await this.getSftp(sessionId)
    // Resolve symlinks first (like stagedUpload): renaming onto a symlink would
    // replace the link with a regular file; writing through it keeps the link.
    const target = await new Promise<string>((resolve, reject) =>
      sftp.realpath(path, (error, resolved) => {
        if (!error) resolve(resolved)
        else if ((error as Error & { code?: number }).code === 2) resolve(path)
        else reject(error)
      })
    )
    // Stage through a temp file and swap it in, like upload / external-edit
    // (stagedUpload). Writing straight into the destination truncates it on
    // open, so a dropped connection or write error mid-save leaves the remote
    // file empty or half-written — the same defect F3 fixed everywhere else.
    // Exclusive create + `ownsTemp` on 'open' so a refusal never unlinks a
    // temporary file this save did not create.
    const options = await this.remoteWriteOptions(sftp, target)
    const temp = `${target}.xssh-part-${randomUUID()}`
    let write: Writable | undefined
    let ownsTemp = false
    try {
      write = sftp.createWriteStream(temp, { ...options, flags: 'wx' })
      write.once('open', () => { ownsTemp = true })
      write.on('error', () => undefined)
      await this.pipeStream(
        randomUUID(),
        Readable.from([Buffer.from(content, 'utf8')]),
        write,
        () => undefined
      )
      await this.replaceRemote(sftp, temp, target)
    } catch (error) {
      if (write) await this.closeStagingStream(write)
      if (ownsTemp) await this.cleanupRemoteStage(sftp, temp)
      throw error
    }
  }

  /** Runs a remote command on the shell, resolving with its combined output.
   *  Times out: `close` never arrives if the command blocks on stdin or on a
   *  stuck mount, and the IPC waiting on it (pack / unzip / checksum) would
   *  then hang for the rest of the session with no way to cancel. */
  private execRemote(
    sessionId: string,
    command: string,
    timeoutMs = this.execTimeoutMs
  ): Promise<{ code: number; out: string }> {
    const session = this.sessions.get(sessionId)
    if (!session) return Promise.reject(new Error('session-gone'))
    return new Promise((resolve, reject) => {
      let settled = false
      let channel: { close: () => void } | undefined
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(() => {
        finish(() => reject(new Error('remote-timeout')))
        try {
          channel?.close()
        } catch {
          /* already gone */
        }
      }, timeoutMs)
      timer.unref?.()
      session.client.exec(command, (err, ch) => {
        if (err) return finish(() => reject(err))
        if (settled) {
          // Timed out before the server answered: close the late channel.
          try { ch.close() } catch { /* already gone */ }
          return
        }
        channel = ch
        let out = ''
        // One decoder per stream: stdout and stderr interleave, and a partial
        // UTF-8 sequence retained from one must not be glued to the other's bytes.
        const outDec = new StringDecoder('utf8')
        const errDec = new StringDecoder('utf8')
        const append = (dec: StringDecoder) => (d: Buffer): void => {
          if (settled || out.length >= 65536) return
          const text = dec.write(d)
          if (text) out += text.slice(0, 65536 - out.length)
        }
        ch.on('data', append(outDec))
        ch.stderr.on('data', append(errDec))
        ch.on('close', (code: number) => {
          if (out.length < 65536) {
            const tail = outDec.end() + errDec.end()
            if (tail) out += tail.slice(0, 65536 - out.length)
          }
          finish(() => resolve({ code, out }))
        })
        ch.on('error', (e: Error) => finish(() => reject(e)))
      })
    })
  }

  /** Packs selected remote items into an archive on the remote host, then
   *  downloads it as a single file into localDir. Returns the local archive path.
   *  Uses `tar` (universal on Unix) — zip would need `zip` installed elsewhere. */
  async packAndDownload(
    sessionId: string,
    items: { path: string; name: string; isDir: boolean }[],
    localDir: string,
    archiveName?: string
  ): Promise<{ ok: boolean; localPath?: string; error?: string; canceled?: boolean }> {
    if (!items.length) return { ok: false, error: 'nothing-to-pack' }
    const parent = this.parentOf(items[0].path)
    const tmp = `/tmp/xssh-${randomUUID().slice(0, 8)}.tar.gz`
    const names = items.map((i) => i.name)
    // `cd <parent> && tar czf <tmp> <relative names>` — see buildPackCommand.
    // A non-zero exit means tar failed (missing file, no space, no tar at all):
    // the archive is absent or truncated, so downloading it would hand the user
    // a broken file that still looked like a success.
    const pack = await this.execRemote(sessionId, buildPackCommand(parent, tmp, names))
    if (pack.code !== 0) {
      await this.execRemote(sessionId, `rm -f "${tmp}"`).catch(() => {})
      // 原始 tar 输出可能混着路径 / 本地化文本:日志里留一份,给界面的只给稳定机器码。
      console.error('pack failed:', pack.out.trim())
      return { ok: false, error: 'pack-failed' }
    }
    const name = archiveName || (items.length === 1 ? items[0].name : 'archive') + '.tar.gz'
    const outPath = resolve(localDir, name).replace(/\.tar\.gz$/, '.tar.gz')
    try {
      const dl = await this.downloadJob(
        sessionId,
        [{ path: tmp, name, isDir: false }],
        localDir,
        randomUUID(),
        1,
        0,
        false,
        // 归档本身是 /tmp 里的临时文件:历史里记源目录,别让「定位」跳到 /tmp。
        parent
      )
      await this.execRemote(sessionId, `rm -f "${tmp}"`).catch(() => {})
      // downloadJob reports per-file failures / cancellation in its return value
      // instead of throwing, so a partial archive used to come back as ok:true.
      if (dl.cancelled) return { ok: false, canceled: true }
      // Emit the machine marker, not a prose string: the renderer maps
      // `files-failed:N` to the user's language (transferFormat), whereas a
      // Chinese literal would leak through untranslated on an English UI.
      if (dl.failures) return { ok: false, error: `files-failed:${dl.failures}` }
      if (dl.walkError) return { ok: false, error: dl.walkError }
      if (!dl.files) return { ok: false, error: 'pack-empty' }
      return { ok: true, localPath: outPath }
    } catch (e) {
      await this.execRemote(sessionId, `rm -f "${tmp}"`).catch(() => {})
      return { ok: false, error: friendlyError((e as Error).message) }
    }
  }

  /** Extracts an archive on the remote host into remoteDir. `format` is picked
   *  from the archive file extension (tar.gz/tgz → tar, zip → unzip). */
  async extractArchive(
    sessionId: string,
    remoteDir: string,
    archiveFileName: string
  ): Promise<{ ok: boolean; error?: string }> {
    const base = this.posixJoin(remoteDir, archiveFileName)
    const cmd = buildExtractCommand(remoteDir, archiveFileName)
    const { code, out } = await this.execRemote(sessionId, cmd).catch((e) => ({
      code: -1,
      out: (e as Error).message
    }))

    // Empty stderr must not fall back to a Chinese literal: `error` is always
    // non-empty then, so the renderer's `r.error ?? tt('sfp.extractFail')` never
    // fires and an English UI shows Chinese. Use a machine token instead.
    if (code !== 0) return { ok: false, error: out.trim() || 'extract-failed' }
    return { ok: true }
  }

  disconnect(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    // If this session shares a multiplexed master, release the reference rather
    // than ending the shared client (which would drop its peer sessions).
    let masterKey: string | undefined
    for (const [k, m] of this.masters) {
      if (m.sessions.has(sessionId)) {
        masterKey = k
        break
      }
    }
    this.releaseSessionResources(sessionId)
    session.stream?.end()
    if (masterKey) {
      this.releaseMaster(masterKey, sessionId)
      this.sessions.delete(sessionId)
      return
    }
    session.client.end()
    this.sessions.delete(sessionId)
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) {
      if (session.suppressTimer) clearTimeout(session.suppressTimer)
      this.stopLog(session.id)
      this.stopWatchSyncsForSession(session.id)
      // macOS keeps the process alive after the window closes: without this,
      // local/dynamic forwards keep their listeners bound and the jump
      // tunnels keep their sockets until the app fully quits.
      this.closeForwards(session)
      // Mark a clean close so a late client 'close' isn't misread as a drop.
      session.shellExit = true
      session.client.end()
    }
    this.sessions.clear()
    for (const m of this.masters.values()) {
      m.jumpClient?.end()
      ;(m.sock as Socket | Duplex | undefined)?.destroy()
    }
    this.masters.clear()
    for (const w of this.watchSyncs.values()) if (w.timer) clearInterval(w.timer)
    this.watchSyncs.clear()
  }

  /** Cross-session output for the history-search panel (bounded per session). */
  historyList(): { sessionId: string; label: string; text: string }[] {
    const out: { sessionId: string; label: string; text: string }[] = []
    for (const [id, s] of this.sessions) {
      if (s.history) out.push({ sessionId: id, label: s.label ?? '', text: s.history.chunks.slice(s.history.head).join('') })
    }
    return out
  }

  // ---- tmux / screen session helpers (run over a separate exec channel) ----

  /** Runs a command on a dedicated shell channel and returns its stdout. */
  private remoteExec(sessionId: string, cmd: string, timeoutMs = this.execTimeoutMs): Promise<string> {
    const session = this.sessions.get(sessionId)
    if (!session) return Promise.reject(new Error('session-missing'))
    return new Promise((resolve, reject) => {
      let channel: ClientChannel | undefined
      let settled = false
      let out = Buffer.alloc(0)
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(out.toString('utf8'))
      }
      const timer = setTimeout(() => {
        finish(new Error('remote-timeout'))
        try { channel?.close() } catch { /* already closed */ }
      }, timeoutMs)
      timer.unref?.()
      try {
        session.client.exec(cmd, (err, stream) => {
          if (err) return finish(err)
          channel = stream
          if (settled) { stream.close(); return }
          let exitCode: number | null = null
          let exitSignal: string | null = null
          stream.on('data', (data: Buffer) => {
            if (!settled && out.length < 65536) out = Buffer.concat([out, data.subarray(0, 65536 - out.length)])
          })
          stream.on('exit', (code: unknown, signal?: unknown) => {
            if (typeof code === 'number') exitCode = code
            // Killed by a signal (OOM killer, kill, teardown): ssh2 reports
            // code null + signal, which used to be treated as success.
            else if (typeof signal === 'string' && signal) exitSignal = signal
          })
          stream.on('close', () => {
            if (exitCode !== null && exitCode !== 0) return finish(new Error(`remote-exit:${exitCode}`))
            if (exitCode === null && exitSignal) return finish(new Error(`remote-exit:${exitSignal}`))
            finish(undefined)
          })
          stream.on('error', finish)
        })
      } catch (error) { finish(error as Error) }
    })
  }

  /** Keys this manager refused, by host:port: the only ones the user can then
   *  trust (ssh:trustHostKey) — a renderer can't plant an arbitrary key.
   *  A set, not a single slot: two panes opened to the same new host at once
   *  each reject their own key, and the second one used to overwrite the first
   *  so only one of the two "Trust" cards could ever succeed. */
  private readonly rejectedKeys = new Map<string, Set<string>>()
  private static readonly MAX_REJECTED_PER_HOST = 8

  private noteRejected(host: string, port: number | undefined, fp: string): void {
    const k = `${host}:${port || 22}`
    const set = this.rejectedKeys.get(k) ?? new Set<string>()
    const value = String(fp).toLowerCase()
    set.add(value)
    // Bounded: a misbehaving server must not grow this without limit.
    if (set.size > SshManager.MAX_REJECTED_PER_HOST) {
      const oldest = set.values().next().value
      if (oldest !== undefined && oldest !== value) set.delete(oldest)
    }
    this.rejectedKeys.set(k, set)
  }

  /** True (and forgotten) when `fp` was refused for host:port. Consuming one
   *  key leaves the others available to their own panes. */
  takeRejectedKey(host: string, port: number | undefined, fp: string): boolean {
    const k = `${host}:${port || 22}`
    const set = this.rejectedKeys.get(k)
    const value = String(fp).toLowerCase()
    if (!set?.has(value)) return false
    set.delete(value)
    if (!set.size) this.rejectedKeys.delete(k)
    return true
  }

  /** True when `fp` was refused for host:port (does not consume). */
  matchesRejectedKey(host: string, port: number | undefined, fp: string): boolean {
    return this.rejectedKeys.get(`${host}:${port || 22}`)?.has(String(fp).toLowerCase()) === true
  }

  /** Background, read-only: logs in without a terminal, runs one command on an
   *  exec channel, returns its stdout and disconnects. Nothing is emitted to the
   *  renderer and no session is registered. Only for a server whose host key is
   *  already on record — an unknown key is never trusted here (that decision
   *  belongs to the user, on a real connect), a changed one aborts. */
  async quietExec(params: ConnectParams, cmd: string, timeoutMs?: number): Promise<string> {
    const port = params.port || 22
    await this.knownHosts.load()
    if (!this.knownHosts.get(params.host, port)) throw new Error('host key not on record')
    // The hop too: an unknown jump host would get the saved credential through
    // its tunnel with nobody watching, and connectJump does not record first keys.
    if (params.jump && !this.knownHosts.get(params.jump.host, params.jump.port || 22)) {
      throw new Error('jump host key not on record')
    }
    const readyTimeoutMs = params.readyTimeoutMs ?? 12_000
    const config = SshManager.baseConfig(
      params.host,
      port,
      params.username,
      params.keepaliveMs,
      readyTimeoutMs
    )
    config.hostVerifier = (hashedKey: string, cb: (valid: boolean) => void): void => {
      cb(this.knownHosts.accepts(params.host, port, hashedKey))
    }
    const client = new Client()
    let jumpClient: Client | null = null
    let sock: Duplex | Socket | undefined
    return new Promise<string>((resolve, reject) => {
      let done = false
      // One exit for every path — timeout, errors, a throw from connect() —
      // and it always releases the hop, the proxy socket and the client.
      const finish = (err: Error | null, out = ''): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        client.removeAllListeners('close')
        try {
          client.end()
        } catch {
          /* never connected */
        }
        sock?.destroy()
        jumpClient?.end()
        if (err) reject(err)
        else resolve(out)
      }
      // Covers the whole thing, including a proxy or hop that never answers.
      // Each stage has its own timeout (jump handshake, jump channel open,
      // proxy handshake, target handshake); the outer timer must leave room
      // for all of them to finish rather than cutting the probe off early.
      const jumpHandshakeMs = params.jump ? (params.jump.readyTimeoutMs ?? 20_000) : 0
      const jumpForwardMs = params.jump ? this.jumpForwardTimeoutMs : 0
      const proxyMs = !params.jump && params.proxy ? this.proxyHandshakeTimeoutMs : 0
      const timer = setTimeout(
        () => finish(new Error('timeout')),
        timeoutMs ??
          Math.max(20_000, readyTimeoutMs + jumpHandshakeMs + jumpForwardMs + proxyMs + 5_000)
      )
      const run = async (): Promise<void> => {
        if (params.jump) {
          const hop = await this.connectJump(params.jump, params.host, port)
          jumpClient = hop.client
          sock = hop.sock
        } else if (params.proxy) {
          sock = await this.connectProxy(params.proxy, params.host, port, (s) => (sock = s))
        }
        if (done) {
          // Timed out while the hop / proxy was still coming up.
          sock?.destroy()
          jumpClient?.end()
          return
        }
        if (sock) {
          sock.on('error', () => undefined)
          config.sock = sock
        }
        Object.assign(config, await this.authConfig(params.auth, params.keyPath, params.passphrase, params.password))
        if (done) return finish(new Error('timeout'))
        client.on('error', (e) => finish(e))
        client.on('close', () => finish(new Error('closed')))
        client.on('ready', () => {
          client.exec(cmd, (err, stream) => {
            if (err) return finish(err)
            let out = ''
            const dec = new StringDecoder('utf8')
            stream.on('data', (d: Buffer) => {
              out += dec.write(d)
              if (out.length > 64_000) finish(null, out)
            })
            stream.stderr.on('data', () => undefined)
            stream.on('close', () => finish(null, out + dec.end()))
            stream.on('error', (e: Error) => finish(e))
          })
        })
        // ssh2 throws synchronously for an unreadable key (encrypted, no
        // passphrase saved) — that lands in the catch below like any error.
        client.connect(config)
      }
      run().catch((e: Error) => finish(e))
    })
  }

  /** Round-trip time of a live session in ms: how long a no-op exec takes to come
   *  back over the existing link. It is a few protocol round trips rather than one
   *  (ssh2 has no public ping), so it reads a little high, but it is the real path
   *  through any jump host, which a TCP/ICMP probe of the target is not. */
  async pingSession(sessionId: string): Promise<number | null> {
    if (!this.sessions.has(sessionId)) return null
    const t0 = performance.now()
    try {
      await this.remoteExec(sessionId, 'true', 5000)
    } catch {
      return null
    }
    return Math.max(1, Math.round(performance.now() - t0))
  }

  /** One comparison probe: the fixed commands for `metric` (see shared/compare.ts),
   *  each on its own exec channel. A command that fails comes back as null so the
   *  other still shows. */
  async compareRun(sessionId: string, metric: CompareMetric, service: string): Promise<(string | null)[]> {
    if (!this.sessions.has(sessionId)) throw new Error('no-session')
    if (!COMPARE_METRICS.includes(metric)) throw new Error('invalid-metric')
    const commands = compareCommands(metric, service) // throws on a bad service name
    const out: (string | null)[] = []
    for (const cmd of commands) {
      out.push(await this.remoteExec(sessionId, cmd, 8000).then((s) => s.replace(/\r/g, '').trimEnd(), () => null))
    }
    return out
  }

  /** Runs a command on a dedicated exec channel and returns its stdout. */
  execCommand(sessionId: string, cmd: string, timeoutMs = this.execTimeoutMs): Promise<string> {
    return this.remoteExec(sessionId, cmd, timeoutMs)
  }

  /** Lists tmux session names on the remote, via a throwaway exec channel. */
  async tmuxListSessions(sessionId: string): Promise<string[]> {
    if (!this.sessions.has(sessionId)) throw new Error('no-session')
    const out = await this.remoteExec(
      sessionId,
      'tmux list-sessions -F "#{session_name}" 2>/dev/null || true'
    ).catch((e) => {
      // Session dropped mid-call — surface to the dialog. Soft exec failures
      // while still connected (rare with `|| true`) still look like "none".
      if (!this.sessions.has(sessionId)) throw e
      return ''
    })
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  }

  /** Attaches to a tmux session in the live shell, creating it if absent
   *  (`new -A`). Writes to the interactive stream so tmux takes over the pane.
   *  Returns false when there is no live shell to write to, so the caller can
   *  report the failure instead of a silent no-op that looks like success. */
  tmuxAttachOrCreate(sessionId: string, name: string): boolean {
    const session = this.sessions.get(sessionId)
    const stream = session?.stream
    // Same guard as write(): a destroyed / ended stream silently drops the
    // command, and reporting true made the UI claim tmux was attached.
    if (!stream || stream.destroyed || !stream.writable || stream.writableEnded) return false
    // Single-quote the name so host labels/settings with spaces (or quotes) don't
    // split the shell token — tmux would otherwise create a wrongly-named window.
    const safe = name ? `'${name.replace(/'/g, `'\\''`)}'` : ''
    const cmd = name ? `tmux new -A -s ${safe}` : 'tmux new -A'
    try {
      stream.write(cmd + '\n')
    } catch {
      return false
    }
    return true
  }
}

/** Parses a SOCKS5 CONNECT request buffer. `incomplete` means "wait for more
 *  bytes"; `unsupported` carries the SOCKS5 reply code to send back (0x07
 *  command not supported, 0x08 address type not supported) so the client is
 *  answered instead of hanging forever. */
export function parseSocksRequest(
  buf: Buffer
):
  | { status: 'incomplete' }
  | { status: 'request'; host: string; port: number }
  | { status: 'unsupported'; reply: number } {
  if (buf.length < 2) return { status: 'incomplete' }
  if (buf[0] !== 0x05) return { status: 'unsupported', reply: 0x01 }
  if (buf.length < 4) return { status: 'incomplete' }
  if (buf[1] !== 0x01) return { status: 'unsupported', reply: 0x07 } // only CONNECT is supported
  const atyp = buf[3]
  if (atyp === 0x01) {
    if (buf.length < 10) return { status: 'incomplete' }
    const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
    return { status: 'request', host, port: buf.readUInt16BE(8) }
  }
  if (atyp === 0x03) {
    if (buf.length < 5) return { status: 'incomplete' }
    const len = buf[4]
    if (len === 0) return { status: 'unsupported', reply: 0x08 }
    if (buf.length < 5 + len + 2) return { status: 'incomplete' }
    return {
      status: 'request',
      host: buf.subarray(5, 5 + len).toString('utf8'),
      port: buf.readUInt16BE(5 + len)
    }
  }
  if (atyp === 0x04) {
    if (buf.length < 22) return { status: 'incomplete' }
    const g: string[] = []
    for (let i = 4; i < 20; i += 2) g.push(buf.readUInt16BE(i).toString(16))
    return { status: 'request', host: g.join(':'), port: buf.readUInt16BE(20) }
  }
  return { status: 'unsupported', reply: 0x08 }
}

/** Caps how many async operations run at once; a released permit is handed
 *  straight to the next waiter rather than counted back up. */
class Semaphore {  private free: number
  private waiters: (() => void)[] = []

  constructor(max: number) {
    this.free = max
  }

  private acquire(): Promise<void> {
    if (this.free > 0) {
      this.free--
      return Promise.resolve()
    }
    return new Promise<void>((res) => this.waiters.push(res))
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next) next()
    else this.free++
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }
}