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
stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => 'zh', set: async () => ({ ok: true }) },
    hosts: { list: async () => [] },
    ssh: { input: vi.fn(), disconnect, connect: vi.fn(async () => ({ ok: false, error: 'test' })) },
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
      sshSessionId: statuses[i] === 'connected' || statuses[i] === 'closed' ? `${id}-s${i + 1}` : undefined,
      params: params(`${id}-${i}.example`)
    })),
    activePaneId: paneIds[0]
  }
}

describe('sessions: disconnectPane', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    disconnect.mockClear()
  })

  it('drops the session but keeps the pane and its session id for the closed banner', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.autoReconnect = false
    const t = tab('a', ['connected'])
    t.panes[0].openedForwards = ['local:8080']
    s.tabs = [t]
    s.latency['a-s1'] = 42

    s.disconnectPane('a-p1')

    expect(disconnect).toHaveBeenCalledWith('a-s1')
    expect(t.panes[0].status).toBe('closed')
    expect(t.panes[0].sshSessionId).toBe('a-s1')
    expect(t.panes[0].openedForwards).toEqual([])
    expect(s.latency['a-s1']).toBeUndefined()
    // A second call on the already-closed pane is a no-op.
    s.disconnectPane('a-p1')
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending reconnect timer and turns broadcast off when too few remain', () => {
    const s = useSessions()
    s.restoreTabs = false
    s.autoReconnect = false
    const t = tab('a', ['connected', 'connected'])
    t.broadcastInput = true
    t.panes[0].reconnectTimer = setTimeout(() => undefined, 10_000) as unknown as number
    s.tabs = [t]

    s.disconnectPane('a-p1')

    expect(t.panes[0].reconnectTimer).toBeUndefined()
    // One connected pane is left, so broadcast must switch off.
    expect(t.broadcastInput).toBe(false)
  })
})
