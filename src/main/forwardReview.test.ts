import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
const { SshManager } = await import('./ssh')
it('B5 rejects duplicate remote forwards without replacing the live handler', async () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const client = Object.assign(new EventEmitter(), { forwardIn: vi.fn((_: string, __: number, cb: Function) => cb(new Error('busy'))) })
  const old = vi.fn()
  const session = { client, remoteForwards: new Map([[9000, old]]) }
  mgr.sessions.set('s', session)
  mgr.remoteForwardTable(client).set(9000, old)
  expect(await mgr.addForward('s', { mode: 'remote', localPort: 9000, remotePort: 22 })).toMatchObject({ ok: false, code: 'already' })
  expect(session.remoteForwards.get(9000)).toBe(old)
  expect(mgr.remoteForwardTable(client).get(9000)).toBe(old)
  expect(client.forwardIn).not.toHaveBeenCalled()
})
it('B3 closes listeners that finish binding after their session was removed', async () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const session = { id: 's' }
  const server = { close: vi.fn() }
  mgr.sessions.set('s', session)
  mgr.openRule = () => [server]
  mgr.waitForListen = async () => { mgr.sessions.delete('s'); return true }
  await mgr.openForwards(session, [{ localPort: 9000 }])
  expect(server.close).toHaveBeenCalled()
  expect((session as any).forwardServers?.length ?? 0).toBe(0)
})
it('B3 bounds remote forward negotiation and discards late success', async () => {
  vi.useFakeTimers()
  try {
    const mgr = new SshManager({} as never, {} as never) as any
    mgr.forwardOutTimeoutMs = 10
    let callback: Function = () => {}
    const client = Object.assign(new EventEmitter(), { forwardIn: (_: string, __: number, cb: Function) => { callback = cb }, unforwardIn: vi.fn() })
    const session = { id: 's', client }
    mgr.sessions.set('s', session)
    const pending = mgr.openRemoteForward(session, { localPort: 9000 })
    await vi.advanceTimersByTimeAsync(11)
    expect(await pending).toBe(false)
    callback(null)
    expect(mgr.remoteForwardTable(client).size).toBe(0)
    expect(client.unforwardIn).toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})
it('B4 converts synchronous ssh2 forwarding throws into callback errors', () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const callback = vi.fn()
  const client = { forwardOut: () => { throw new Error('Not connected') } }
  expect(() => mgr.safeForwardOut(client, '127.0.0.1', 0, 'host', 22, callback)).not.toThrow()
  expect(callback).toHaveBeenCalledWith(expect.objectContaining({ message: 'Not connected' }), undefined)
})
it('B16 tracks both SOCKS endpoints for session teardown', () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), pipe: vi.fn(), destroy: vi.fn() })
  const channel = Object.assign(new EventEmitter(), { pipe: vi.fn(), destroy: vi.fn() })
  socket.pipe.mockReturnValue(channel); channel.pipe.mockReturnValue(socket)
  const session = { client: { forwardOut: (...args: any[]) => args.at(-1)(null, channel) } }
  mgr.handleSocks(session, socket)
  socket.emit('data', Buffer.from([5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0, 22]))
  mgr.closeForwards(session)
  expect(socket.destroy).toHaveBeenCalled()
  expect(channel.destroy).toHaveBeenCalled()
})
it('B17 reports missing rules and destroys only sockets owned by a removed rule', () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const old = { destroy: vi.fn() }, other = { destroy: vi.fn() }
  const handler = vi.fn()
  const client = { unforwardIn: vi.fn() }
  mgr.sessions.set('s', { client, remoteForwards: new Map([[9000, handler]]), ruleSockets: new Map([['remote:9000', new Set([old])], ['remote:9001', new Set([other])]]) })
  expect(mgr.removeForward('s', { mode: 'remote', localPort: 9000 })).toMatchObject({ ok: true, removed: true })
  expect(old.destroy).toHaveBeenCalled()
  expect(other.destroy).not.toHaveBeenCalled()
  expect(mgr.removeForward('s', { mode: 'remote', localPort: 9000 })).toMatchObject({ removed: false })
})
it('B5 reserves an in-flight remote port so concurrent requests cannot replace each other', async () => {
  const mgr = new SshManager({} as never, {} as never) as any
  let cb: Function = () => {}
  const client = Object.assign(new EventEmitter(), { forwardIn: vi.fn((_: string, __: number, callback: Function) => { cb = callback }) })
  const session = { id: 's', client }
  mgr.sessions.set('s', session)
  const first = mgr.openRemoteForward(session, { localPort: 9000 })
  const second = mgr.openRemoteForward(session, { localPort: 9000 })
  cb(null)
  expect(await first).toBe(true)
  expect(await second).toBe(false)
  expect(client.forwardIn).toHaveBeenCalledTimes(1)
})
it('answers unsupported SOCKS5 requests and refuses a greeting without NOAUTH', async () => {
  const { parseSocksRequest } = await import('./ssh')
  // BIND / UDP ASSOCIATE / unknown ATYP are "unsupported" with the reply code
  // (not "wait for more bytes", which left the client hanging forever).
  expect(parseSocksRequest(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 22]))).toEqual({ status: 'unsupported', reply: 0x07 })
  expect(parseSocksRequest(Buffer.from([5, 1, 0, 9]))).toEqual({ status: 'unsupported', reply: 0x08 })
  expect(parseSocksRequest(Buffer.from([4, 1]))).toEqual({ status: 'unsupported', reply: 0x01 })
  expect(parseSocksRequest(Buffer.from([5, 1]))).toEqual({ status: 'incomplete' })
  expect(parseSocksRequest(Buffer.from([5, 1, 0, 1, 10, 0, 0, 5, 0, 22]))).toEqual({ status: 'request', host: '10.0.0.5', port: 22 })

  const mgr = new SshManager({} as never, {} as never) as any
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() })
  mgr.handleSocks({ client: {} }, socket)
  // Greeting offering only USER/PASS (0x02): answer "no acceptable methods".
  socket.emit('data', Buffer.from([5, 1, 2]))
  expect(socket.write).toHaveBeenCalledWith(Buffer.from([5, 0xff]))
  expect(socket.end).toHaveBeenCalled()
})
it('answers a SOCKS5 BIND request with 0x07 instead of leaving the client waiting', () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() })
  mgr.handleSocks({ client: {} }, socket)
  socket.emit('data', Buffer.from([5, 1, 0]))
  socket.emit('data', Buffer.from([5, 2, 0, 1, 1, 2, 3, 4, 0, 80]))
  expect(socket.write).toHaveBeenLastCalledWith(Buffer.from([5, 0x07, 0, 1, 0, 0, 0, 0, 0, 0]))
  expect(socket.end).toHaveBeenCalled()
})
it('B16 tears down SOCKS clients even while their handshake is pending', () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  const session = { client: {} }
  mgr.handleSocks(session, socket, 1080)
  mgr.closeForwards(session)
  expect(socket.destroy).toHaveBeenCalled()
})
type ForwardTestManager = {
  forwardOutTimeoutMs: number
  sessions: Map<string, { id: string; client: unknown }>
  openRemoteForward(session: { id: string; client: unknown }, rule: { localPort: number }): Promise<boolean>
  closeForwards(session: { id: string; client: unknown }): void
}
it('F4 releases a timed-out remote forward reservation when the callback never arrives', async () => {
  vi.useFakeTimers()
  try {
    const mgr = new SshManager({} as never, {} as never) as unknown as ForwardTestManager
    mgr.forwardOutTimeoutMs = 10
    const callbacks: Array<(err: Error | null) => void> = []
    const client = Object.assign(new EventEmitter(), {
      forwardIn: vi.fn((_: string, __: number, cb: (err: Error | null) => void) => { callbacks.push(cb) }),
      unforwardIn: vi.fn()
    })
    const session = { id: 's', client }
    mgr.sessions.set('s', session)
    const first = mgr.openRemoteForward(session, { localPort: 9000 })
    await vi.advanceTimersByTimeAsync(11)
    expect(await first).toBe(false)
    const second = mgr.openRemoteForward(session, { localPort: 9000 })
    expect(client.forwardIn).toHaveBeenCalledTimes(2)
    // The timed-out attempt's late success still owns a server listener; it
    // must be closed even though a retry is currently pending.
    callbacks[0](null)
    expect(client.unforwardIn).toHaveBeenCalledTimes(1)
    callbacks[1](null)
    expect(await second).toBe(true)
  } finally { vi.useRealTimers() }
})
it('F4 closeForwards cancels an in-flight remote forward and frees the port for another session', async () => {
  const mgr = new SshManager({} as never, {} as never) as unknown as ForwardTestManager
  mgr.forwardOutTimeoutMs = 60_000
  const callbacks: Array<(err: Error | null) => void> = []
  const client = Object.assign(new EventEmitter(), {
    forwardIn: vi.fn((_: string, __: number, cb: (err: Error | null) => void) => { callbacks.push(cb) }),
    unforwardIn: vi.fn()
  })
  const first = { id: 's1', client }
  mgr.sessions.set('s1', first)
  const pending = mgr.openRemoteForward(first, { localPort: 9000 })
  mgr.closeForwards(first)
  expect(await pending).toBe(false)
  const second = { id: 's2', client }
  mgr.sessions.set('s2', second)
  const retry = mgr.openRemoteForward(second, { localPort: 9000 })
  expect(client.forwardIn).toHaveBeenCalledTimes(2)
  callbacks[1](null)
  expect(await retry).toBe(true)
})
it('B17 removing a remote rule does not close a same-numbered local listener', () => {
  const mgr = new SshManager({} as never, {} as never) as any
  const server = { address: () => ({ port: 9000 }), close: vi.fn() }
  mgr.sessions.set('s', { client: {}, forwardServers: [server] })
  mgr.removeForward('s', { mode: 'remote', localPort: 9000 })
  expect(server.close).not.toHaveBeenCalled()
})
