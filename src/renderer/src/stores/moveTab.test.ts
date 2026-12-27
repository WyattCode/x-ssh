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
const disconnect = vi.fn(async () => ({ ok: true }))
const settingsSet = vi.fn(async () => ({ ok: true }))
stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => 'zh', set: settingsSet },
    hosts: { list: async () => [] },
    ssh: { input: vi.fn(), disconnect, connect: vi.fn(async () => ({ ok: false, error: 'test' })) },
    lock: { status: async () => ({ enabled: false, locked: false }), lockNow: async () => ({ locked: true }) },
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

function makeTab(id: string, host: string): Tab {
  const paneId = `${id}-p1`
  return {
    id,
    title: `tab-${id}`,
    layout: buildFlatTree([paneId], 'row'),
    panes: [{ id: paneId, status: 'connected', sshSessionId: `${id}-s1`, params: params(host) }],
    activePaneId: paneId
  }
}

describe('sessions: moveTabOffset', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    disconnect.mockClear()
    settingsSet.mockClear()
  })

  it('moves the active tab right and keeps it active', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.tabs = [makeTab('a', 'one'), makeTab('b', 'two'), makeTab('c', 'three')]
    s.activeId = 'a'
    s.moveTabOffset(1)
    expect(s.tabs.map((t) => t.id)).toEqual(['b', 'a', 'c'])
    expect(s.activeId).toBe('a')
    expect(s.persistTabs).toBeTruthy()
  })

  it('wraps from the last slot back to the front', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.tabs = [makeTab('a', 'one'), makeTab('b', 'two')]
    s.activeId = 'b'
    s.moveTabOffset(1)
    expect(s.tabs.map((t) => t.id)).toEqual(['b', 'a'])
    expect(s.activeId).toBe('b')
  })

  it('is a no-op with a single tab', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.tabs = [makeTab('a', 'one')]
    s.activeId = 'a'
    s.moveTabOffset(1)
    s.moveTabOffset(-1)
    expect(s.tabs.map((t) => t.id)).toEqual(['a'])
  })
})
