import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { buildFlatTree } from '../lib/paneLayout'
import type { ConnectParams } from '../../../shared/types'
import type { Tab } from './sessions'

// sessions.ts imports i18n.ts, which touches window.api/document at module load.
// Stand up the same minimal preload surface as the other store tests and put
// the original globals back afterwards (singleFork pool shares the process).
const saved = new Map<string, PropertyDescriptor | undefined>()
function stubGlobal(name: string, value: unknown): void {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
const input = vi.fn()
const disconnect = vi.fn(async () => ({ ok: true }))
const settingsSet = vi.fn(async () => ({ ok: true }))
stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => 'zh', set: settingsSet },
    ssh: { input, disconnect },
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

function makeTab(s: ReturnType<typeof useSessions>): Tab {
  const tab: Tab = {
    id: 't1',
    title: 'test',
    layout: buildFlatTree(['p1', 'p2', 'p3'], 'row'),
    panes: [
      { id: 'p1', status: 'connected', sshSessionId: 's1', params: params('a') },
      { id: 'p2', status: 'connected', sshSessionId: 's2', params: params('b') },
      { id: 'p3', status: 'connecting', sshSessionId: 's3', params: params('c') }
    ],
    activePaneId: 'p1'
  }
  s.tabs = [tab]
  s.activeId = 't1'
  s.restoreTabs = false
  s.autoReconnect = false
  return tab
}

describe('sessions: live input broadcast', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    input.mockClear()
    disconnect.mockClear()
    settingsSet.mockClear()
  })

  it('cannot enable with fewer than two connected panes', () => {
    const s = useSessions()
    const tab = makeTab(s)
    tab.panes[1].status = 'error'
    expect(s.toggleBroadcastInput()).toBeNull()
    expect(tab.broadcastInput).toBeUndefined()
    expect(input).not.toHaveBeenCalled()
  })

  it('toggles on and off for the active tab and reports the connected count', () => {
    const s = useSessions()
    const tab = makeTab(s)
    expect(s.toggleBroadcastInput()).toBe(true)
    expect(tab.broadcastInput).toBe(true)
    expect(s.toggleBroadcastInput()).toBe(false)
    expect(tab.broadcastInput).toBe(false)
  })

  it('sends user input to every connected pane while enabled, and only the origin otherwise', () => {
    const s = useSessions()
    const tab = makeTab(s)
    s.sendInput('s1', 'a', true)
    expect(input).toHaveBeenCalledTimes(1)
    expect(input).toHaveBeenLastCalledWith('s1', 'a')

    tab.broadcastInput = true
    input.mockClear()
    s.sendInput('s1', 'b', true)
    expect(input.mock.calls).toEqual([
      ['s1', 'b'],
      ['s2', 'b']
    ])
  })

  it('keeps terminal-generated reports on the originating pane even while broadcasting', () => {
    const s = useSessions()
    const tab = makeTab(s)
    tab.broadcastInput = true
    s.sendInput('s1', '\x1b[1;2R', false)
    expect(input.mock.calls).toEqual([['s1', '\x1b[1;2R']])
  })

  it('turns itself off when a pane closes or leaves connected', async () => {
    const s = useSessions()
    const tab = makeTab(s)
    tab.broadcastInput = true
    s.applyEvent('s2', 'closed')
    expect(tab.broadcastInput).toBe(false)

    tab.broadcastInput = true
    await s.closePane('p2')
    expect(tab.broadcastInput).toBe(false)
    expect(tab.panes.map((p) => p.id)).toEqual(['p1', 'p3'])
  })

  it('turns itself off when a pane errors', () => {
    const s = useSessions()
    const tab = makeTab(s)
    tab.broadcastInput = true
    s.applyEvent('s2', 'error', 'lost')
    expect(tab.broadcastInput).toBe(false)
    expect(tab.panes[1].status).toBe('error')
  })
})
