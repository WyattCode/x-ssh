import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { buildFlatTree } from '../lib/paneLayout'
import type { Tab } from './sessions'
import type { ConnectParams } from '../../../shared/types'

const saved = new Map<string, PropertyDescriptor | undefined>()
function stubGlobal(name: string, value: unknown): void {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
const connect = vi.fn(async (_p: ConnectParams) => ({ ok: false, error: 'test-failure' }))
stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => 'zh', set: async () => ({ ok: true }) },
    hosts: { list: async () => [] },
    ssh: { input: vi.fn(), disconnect: vi.fn(async () => ({ ok: true })), connect },
    notify: vi.fn()
  }
})
stubGlobal('document', { documentElement: { lang: '' } })
stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })

const { useSessions } = await import('./sessions')

afterAll(() => {
  for (const [name, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete (globalThis as unknown as Record<string, unknown>)[name]
  }
})

const params = (host: string): ConnectParams => ({
  host,
  port: 22,
  username: 'u',
  auth: 'password'
})

function tab(id: string, statuses: ('connected' | 'error' | 'closed' | 'connecting')[]): Tab {
  const paneIds = statuses.map((_, i) => `${id}-p${i + 1}`)
  return {
    id,
    title: id,
    layout: buildFlatTree(paneIds, 'row'),
    panes: paneIds.map((paneId, i) => ({
      id: paneId,
      status: statuses[i],
      // A clean `exit` keeps its old session id (the closed banner uses it).
      sshSessionId: statuses[i] === 'connected' || statuses[i] === 'closed' ? `${id}-s${i + 1}` : undefined,
      params: params(`${id}-${i}.example`)
    })),
    activePaneId: paneIds[0]
  }
}

describe('sessions: reconnectFailedPanes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    connect.mockClear()
  })

  it('starts a reconnect for every failed or closed pane across tabs', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.autoReconnect = false
    s.tabs = [
      tab('a', ['connected', 'error']),
      tab('b', ['closed', 'connecting'])
    ]
    expect(s.reconnectFailedPanes()).toBe(2)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connect).toHaveBeenCalledTimes(2)
    expect(connect.mock.calls.map((c) => c[0].host).sort()).toEqual([
      'a-1.example',
      'b-0.example'
    ])
    // The cleanly-closed pane's stale id is retired so the failure card shows.
    expect(s.tabs[1].panes[0].sshSessionId).toBeUndefined()
    expect(s.tabs[1].panes[0].status).toBe('error')
  })

  it('does nothing while the app is locked', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.autoReconnect = false
    s.lockLocked = true
    s.tabs = [tab('a', ['error'])]
    expect(s.reconnectFailedPanes()).toBe(0)
    expect(connect).not.toHaveBeenCalled()
  })
})
