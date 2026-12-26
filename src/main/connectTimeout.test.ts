import { EventEmitter } from 'node:events'
import { it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => 'tmp-local' } }))

const mock = vi.hoisted(() => ({
  mode: 'never' as 'never' | 'ready',
  shellCallback: undefined as ((err: Error | null, stream: unknown) => void) | undefined
}))

vi.mock('ssh2', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    Client: class extends Emitter {
      connect(): void {
        if (mock.mode === 'ready') queueMicrotask(() => this.emit('ready'))
      }
      shell(...args: unknown[]): void {
        mock.shellCallback = args.at(-1) as (err: Error | null, stream: unknown) => void
      }
      end(): void {
        this.emit('close')
      }
    }
  }
})

const { SshManager } = await import('./ssh')

const params = {
  host: 'h',
  port: 22,
  username: 'u',
  auth: 'password' as const,
  password: 'p',
  readyTimeoutMs: 10
}

it('F12 reports a transient connect-timeout and tears the client down when the handshake never finishes', async () => {
  vi.useFakeTimers()
  try {
    mock.mode = 'never'
    const mgr = new SshManager(
      { isDestroyed: () => false, send: vi.fn() } as never,
      { load: async () => undefined } as never
    )
    const pending = mgr.connect(params)
    await vi.advanceTimersByTimeAsync(11)
    await expect(pending).resolves.toMatchObject({ ok: false, error: 'connect-timeout', transient: true })
    // Private field: inspect the session map to prove the timed-out session is gone.
    const internals = mgr as unknown as { sessions: Map<string, unknown> }
    expect(internals.sessions.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('F12 closes a shell stream that arrives after the connect timeout and never marks it connected', async () => {
  vi.useFakeTimers()
  try {
    mock.mode = 'ready'
    mock.shellCallback = undefined
    const mgr = new SshManager(
      { isDestroyed: () => false, send: vi.fn() } as never,
      { load: async () => undefined } as never
    )
    const pending = mgr.connect(params)
    await vi.advanceTimersByTimeAsync(1)
    expect(mock.shellCallback).toBeTypeOf('function')
    await vi.advanceTimersByTimeAsync(11)
    await expect(pending).resolves.toMatchObject({ ok: false, error: 'connect-timeout' })
    const close = vi.fn()
    mock.shellCallback!(null, Object.assign(new EventEmitter(), { close, stderr: new EventEmitter() }))
    expect(close).toHaveBeenCalledTimes(1)
    const internals = mgr as unknown as { sessions: Map<string, unknown> }
    expect(internals.sessions.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
