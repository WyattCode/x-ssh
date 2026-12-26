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
const lockStatus = vi.fn(async () => ({ enabled: false, locked: false }))
const lockNow = vi.fn(async () => ({ locked: true }))
stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => 'zh', set: settingsSet },
    hosts: { list: async () => [] },
    ssh: { input: vi.fn(), disconnect, connect: vi.fn(async () => ({ ok: false, error: 'test' })) },
    lock: { status: lockStatus, lockNow },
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

const params = (host: string, extra: Partial<ConnectParams> = {}): ConnectParams => ({
  host,
  port: 22,
  username: 'u',
  auth: 'password',
  ...extra
})

function makeTab(id: string, hosts: string[], extra: Partial<ConnectParams> = {}): Tab {
  const paneIds = hosts.map((_, i) => `${id}-p${i + 1}`)
  return {
    id,
    title: `tab-${id}`,
    layout: buildFlatTree(paneIds, 'row'),
    panes: paneIds.map((paneId, i) => ({
      id: paneId,
      status: 'connected',
      sshSessionId: `${id}-s${i + 1}`,
      params: params(hosts[i], extra)
    })),
    activePaneId: paneIds[0]
  }
}

describe('sessions: reopen closed tab', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    disconnect.mockClear()
    settingsSet.mockClear()
  })

  it('remembers a closed tab and restores it with fresh ids on reopen', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.lockLocked = true // keep the test offline; panes stay closed
    const tab = makeTab('a', ['one.example', 'two.example'], { password: 'secret' })
    s.tabs = [tab]
    s.activeId = 'a'
    s.closeTab('a')
    expect(s.tabs).toHaveLength(0)
    expect(s.closedTabs).toHaveLength(1)
    s.sftpFull = true

    expect(s.reopenClosedTab()).toBe(true)
    expect(s.sftpFull).toBe(false)
    expect(s.closedTabs).toHaveLength(0)
    expect(s.tabs).toHaveLength(1)
    const restored = s.tabs[0]
    expect(restored.id).not.toBe('a')
    expect(restored.title).toBe('tab-a')
    expect(restored.panes.map((p) => p.params.host)).toEqual(['one.example', 'two.example'])
    // Runtime snapshots keep quick-connect secrets in memory until locked.
    expect(restored.panes[0].params.password).toBe('secret')
    expect(restored.panes.map((p) => p.id)).not.toContain('a-p1')
    expect(s.activeId).toBe(restored.id)
  })

  it('remembers the last pane when closePane closes the whole tab', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.lockLocked = true
    const tab = makeTab('solo', ['solo.example'])
    s.tabs = [tab]
    s.activeId = 'solo'
    await s.closePane('solo-p1')
    expect(s.tabs).toHaveLength(0)
    expect(s.closedTabs).toHaveLength(1)
    expect(s.reopenClosedTab()).toBe(true)
    expect(s.tabs[0].panes[0].params.host).toBe('solo.example')
  })

  it('pops the newest tab first and reports when the stack is empty', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.lockLocked = true
    s.tabs = [makeTab('a', ['a.example']), makeTab('b', ['b.example'])]
    s.activeId = 'b'
    s.closeTab('a')
    s.closeTab('b')
    expect(s.reopenClosedTab()).toBe(true)
    expect(s.tabs[0].title).toBe('tab-b')
    expect(s.reopenClosedTab()).toBe(true)
    expect(s.tabs[1].title).toBe('tab-a')
    expect(s.reopenClosedTab()).toBe(false)
  })

  it('drops closed-tab snapshots when the app locks', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.tabs = [makeTab('a', ['a.example'], { password: 'secret' })]
    s.activeId = 'a'
    s.closeTab('a')
    expect(s.closedTabs).toHaveLength(1)
    await s.lockNow()
    expect(s.closedTabs).toHaveLength(0)
  })
})
