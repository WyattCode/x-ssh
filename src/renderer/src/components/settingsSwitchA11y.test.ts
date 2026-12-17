import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// 设置里的开关行是 <label class="row toggle">:没有 tabindex / role 键盘就够不着。
// 这里按源码静态钉住:每一行都要有 role=switch、tabindex、aria-checked 和空格处理(ARIA switch 只要求空格;回车绑 .prevent 会违反 IME 规则)。
const src = readFileSync(join(__dirname, 'SettingsDialog.vue'), 'utf8')

describe('设置开关行的键盘可达性', () => {
  const rows = [...src.matchAll(/(<label\s+class="row toggle"[^>]*>|class="row toggle"[\s\S]*?>)/g)].map(
    (m) => m[0]
  )

  it('至少有 20 个开关行(防止正则失效而空过)', () => {
    expect(rows.length).toBeGreaterThanOrEqual(20)
  })

  it('每个开关行都可聚焦、有 switch 语义、能用空格切换', () => {
    for (const r of rows) {
      expect(r).toContain('role="switch"')
      expect(r).toContain('tabindex="0"')
      expect(r).toMatch(/:aria-checked="/)
      expect(r).toContain('@keydown.space="clickSelf"')
    }
  })

  it('toggleHello 在 helloBusy 时直接返回(禁用行不重入)', () => {
    const start = src.indexOf('async function toggleHello')
    expect(start, 'toggleHello() 不见了').toBeGreaterThanOrEqual(0)
    const body = src.slice(start, src.indexOf('async function testHello', start))
    expect(
      body,
      'helloBusy 期间行显示禁用样式,但点击/空格仍会再发一次 setEnabled 并把 helloBusy 提前清掉'
    ).toMatch(/helloAvailable\.value === 'unavailable'\s*\|\|\s*helloBusy\.value\s*\)\s*return/)
  })
})
