import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const saved = new Map<string, PropertyDescriptor | undefined>()
function stubGlobal(name: string, value: unknown): void {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
const settingsSet = vi.fn(async () => ({ ok: true }))
stubGlobal('window', {
  api: {
    prefs: { lang: 'zh' },
    settings: { get: async () => undefined, set: settingsSet },
    hosts: { list: async () => [] },
    ssh: { input: vi.fn(), disconnect: vi.fn(async () => ({ ok: true })) },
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

describe('sessions: collapsed host groups', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    settingsSet.mockClear()
  })

  it('folds and unfolds a group, persisting the list', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.collapsedGroups = []

    s.setGroupCollapsed('prod', true)
    expect(s.collapsedGroups).toEqual(['prod'])
    await Promise.resolve()
    expect(settingsSet).toHaveBeenLastCalledWith('collapsedGroups', ['prod'])

    s.setGroupCollapsed('prod', true)
    expect(settingsSet).toHaveBeenCalledTimes(1)

    s.setGroupCollapsed('prod', false)
    expect(s.collapsedGroups).toEqual([])
    await vi.waitFor(() =>
      expect(settingsSet).toHaveBeenLastCalledWith('collapsedGroups', [])
    )
  })

  it('does not let an earlier failed write roll back a newer toggle', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.collapsedGroups = []
    settingsSet.mockResolvedValueOnce({ ok: false })
    s.setGroupCollapsed('prod', true)
    s.setGroupCollapsed('db', true)
    expect(s.collapsedGroups).toEqual(['prod', 'db'])
    await vi.waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    expect(s.collapsedGroups).toEqual(['prod', 'db'])
    expect(settingsSet).toHaveBeenLastCalledWith('collapsedGroups', ['prod', 'db'])
  })

  it('rolls back when the settings write is refused', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.collapsedGroups = []
    settingsSet.mockResolvedValueOnce({ ok: false })
    s.setGroupCollapsed('prod', true)
    expect(s.collapsedGroups).toEqual(['prod'])
    await vi.waitFor(() => expect(s.collapsedGroups).toEqual([]))
  })

  it('stores the ungrouped group under the stable empty key', async () => {
    const s = useSessions()
    s.restoreTabs = false
    s.collapsedGroups = []
    s.setGroupCollapsed('', true)
    expect(s.collapsedGroups).toEqual([''])
    await Promise.resolve()
    expect(settingsSet).toHaveBeenLastCalledWith('collapsedGroups', [''])
  })
})
