import { it, expect } from 'vitest'
import { MasterLock } from './lock'
it('B20 derives asynchronously and throttles repeated verification', async () => {
  const lock = new MasterLock({ set: async () => {} } as never) as any
  const deriving = lock.derive('secret', 'salt')
  expect(deriving).toBeInstanceOf(Promise)
  await deriving
  await lock.setPassphrase('secret'); lock.lock()
  expect(await lock.unlock('wrong')).toBe(false)
  expect(await lock.unlock('secret')).toBe(false)
})
it('F11 shares an in-flight verification between concurrent identical passphrase attempts', async () => {
  const lock = new MasterLock({ set: async () => {} } as never)
  // Private seam: tests drive scrypt completion deterministically.
  const internals = lock as unknown as {
    derive(p: string, s: string): Promise<string>
    salt: string
  }
  await lock.setPassphrase('secret')
  lock.lock()
  const realDerive = internals.derive.bind(lock)
  const realHash = await realDerive('secret', internals.salt)
  let release: (v: string) => void = () => {}
  let calls = 0
  internals.derive = () => {
    calls++
    return new Promise<string>(resolve => { release = resolve })
  }
  const a = lock.unlock('secret')
  const b = lock.unlock('secret')
  expect(calls).toBe(1)
  release(realHash)
  expect(await Promise.all([a, b])).toEqual([true, true])
})
it('F11 does not throttle a correct attempt when lock() changes the epoch mid-derivation', async () => {
  const lock = new MasterLock({ set: async () => {} } as never)
  const internals = lock as unknown as {
    derive(p: string, s: string): Promise<string>
    salt: string
  }
  await lock.setPassphrase('secret')
  lock.lock()
  const realDerive = internals.derive.bind(lock)
  const realHash = await realDerive('secret', internals.salt)
  let release: (v: string) => void = () => {}
  internals.derive = () => new Promise<string>(resolve => { release = resolve })
  const pending = lock.unlock('secret')
  lock.lock()
  release(realHash)
  expect(await pending).toBe(false)
  internals.derive = realDerive
  expect(await lock.unlock('secret')).toBe(true)
})
it('F11 a lock while unlock waits on another verification keeps the app locked', async () => {
  const lock = new MasterLock({ set: async () => {} } as never)
  const internals = lock as unknown as {
    derive(p: string, s: string): Promise<string>
    salt: string
  }
  await lock.setPassphrase('secret')
  lock.lock()
  const realDerive = internals.derive.bind(lock)
  const realHash = await realDerive('secret', internals.salt)
  let releaseFirst!: (v: string) => void
  let releaseSecond!: (v: string) => void
  let calls = 0
  internals.derive = () => {
    calls++
    return new Promise<string>((resolve) => {
      if (calls === 1) releaseFirst = resolve
      else releaseSecond = resolve
    })
  }
  const wrong = lock.unlock('wrong')
  const correct = lock.unlock('secret')
  lock.lock()
  releaseFirst('00'.repeat(64))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(calls).toBe(2)
  releaseSecond(realHash)
  expect(await wrong).toBe(false)
  expect(await correct).toBe(false)
  expect(lock.locked).toBe(true)
})
it('F11 serializes passphrase replacement with disable', async () => {
  const writes: unknown[] = []
  const lock = new MasterLock({
    set: async (_key: string, value: unknown) => { writes.push(value) }
  } as never)
  const internals = lock as unknown as {
    derive(p: string, s: string): Promise<string>
    salt: string
  }
  await lock.setPassphrase('old')
  const realDerive = internals.derive.bind(lock)
  let release!: (v: string) => void
  let first = true
  internals.derive = (p: string, s: string) => {
    if (first) {
      first = false
      return new Promise<string>((resolve) => { release = resolve })
    }
    return realDerive(p, s)
  }
  const replacing = lock.setPassphrase('new')
  const disabling = lock.disable('old')
  release('11'.repeat(64))
  await replacing
  expect(await disabling).toBe(false)
  expect(writes.at(-1)).toMatchObject({ hash: '11'.repeat(64) })
})
it('B20 does not unlock when the user locks during asynchronous passphrase replacement', async () => {
  const lock = new MasterLock({ set: async () => {} } as never) as any
  await lock.setPassphrase('old')
  let complete: (hash: string) => void = () => {}
  lock.derive = () => new Promise<string>(resolve => { complete = resolve })
  const pending = lock.setPassphrase('new')
  lock.lock()
  complete('00'.repeat(64)); await pending
  expect(lock.locked).toBe(true)
})
