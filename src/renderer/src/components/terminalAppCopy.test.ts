import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// 占用鼠标的程序(Codex / tmux / vim)自己画选区,终端没有选区,右键「复制」靠程序上一次
// OSC 52 复制的文本(lastAppCopy)。原来它在任意按键(term.onKey)和 2 分钟 TTL 后就被清掉,
// 在 Codex 里选完字接着打字、或稍等一会儿再右键,「复制」就灰了。这里按源码钉住:
// 程序仍占着终端时,菜单「复制」一直可用 lastAppCopy,不因按键或时间失效;程序释放终端
// (离开备用屏且不再跟踪鼠标)后清掉它,免得下一个没复制过的程序(vim / less)里右键
// 「复制」把上一个程序的旧文本写进剪贴板。
const src = readFileSync(join(__dirname, 'TerminalView.vue'), 'utf8')

describe('终端右键菜单的程序复制回退(Codex / tmux)', () => {
  it('不再在按键时清掉 lastAppCopy', () => {
    expect(src).not.toMatch(/term\.onKey\([^)]*\)\s*\{[^}]*lastAppCopy\s*=\s*null/)
  })

  it('不再按时间让 lastAppCopy 过期', () => {
    expect(src).not.toContain('APP_COPY_TTL_MS')
    expect(src).not.toMatch(/lastAppCopy\s*=\s*\{[^}]*at:/)
  })

  it('「程序是否占着终端」按备用屏或鼠标跟踪判定', () => {
    expect(src).toMatch(
      /function terminalOwnedByProgram\(\): boolean \{\s*return \(\s*!!term &&\s*programOwnsTerminal\(\{\s*mouseTracking: term\.modes\.mouseTrackingMode,\s*altScreen: term\.buffer\.active\.type === 'alternate'\s*\}\)\s*\)\s*\}/
    )
  })

  it('菜单打开时按「程序是否占着终端」决定是否使用 lastAppCopy', () => {
    expect(src).toMatch(/const owns = terminalOwnedByProgram\(\)/)
    expect(src).toMatch(/menu\.appCopy\s*=\s*menu\.hasSel\s*\|\|\s*!owns\s*\?\s*null\s*:\s*lastAppCopy/)
  })

  it('程序不占用终端时清掉 lastAppCopy(含 writeSync 路径)', () => {
    expect(src).toMatch(
      /function syncProgramOwnership\(\): void \{\s*if \(!terminalOwnedByProgram\(\)\) lastAppCopy = null\s*\}/
    )
    expect(src).toMatch(/term\.onWriteParsed\(\(\) => syncProgramOwnership\(\)\)/)
    expect(src).toMatch(/core\.writeSync\(data\)\s*syncProgramOwnership\(\)/)
  })
})
