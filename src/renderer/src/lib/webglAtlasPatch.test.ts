import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { patchGlyphRenderer, patchWebglAddon } from './webglAtlasPatch'

type Page = { canvas: unknown; version: number }

/** Mirrors the relevant parts of addon-webgl 0.18's GlyphRenderer. */
function makeFake() {
  class FakeGL {
    readonly TEXTURE0 = 0x84c0
    readonly TEXTURE_2D = 0x0de1
    readonly TEXTURE_WRAP_S = 0x2802
    readonly TEXTURE_WRAP_T = 0x2803
    readonly TEXTURE_MIN_FILTER = 0x2801
    readonly TEXTURE_MAG_FILTER = 0x2800
    readonly CLAMP_TO_EDGE = 0x812f
    readonly LINEAR = 0x2601
    readonly RGBA = 0x1908
    readonly UNSIGNED_BYTE = 0x1401
    calls: string[] = []
    activeTexture(unit: number) {
      this.calls.push(`activeTexture:${unit}`)
    }
    bindTexture() {}
    texParameteri(_target: number, param: number, value: number) {
      this.calls.push(`texParameteri:${param}=${value}`)
    }
    texImage2D(...args: unknown[]) {
      this.calls.push(`texImage2D:${String(args[5])}`)
    }
    generateMipmap() {
      this.calls.push('generateMipmap')
    }
  }
  class FakeGlyphRenderer {
    _gl = new FakeGL()
    _atlas: { pages: Page[] } | null = null
    _atlasTextures = [
      { texture: 't0' as unknown as WebGLTexture, version: -1 },
      { texture: 't1' as unknown as WebGLTexture, version: -1 }
    ]
    _bindAtlasPageTexture(gl: FakeGL, atlas: { pages: Page[] }, i: number) {
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture()
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.pages[i].canvas)
      gl.generateMipmap()
      this._atlasTextures[i].version = atlas.pages[i].version
    }
    render(_model?: unknown) {
      const atlas = this._atlas!
      for (let i = 0; i < atlas.pages.length; i++) {
        if (atlas.pages[i].version !== this._atlasTextures[i].version) {
          this._bindAtlasPageTexture(this._gl, atlas, i)
        }
      }
    }
  }
  return new FakeGlyphRenderer()
}

function uploads(r: ReturnType<typeof makeFake>): string[] {
  return r._gl.calls.filter((c) => c.startsWith('texImage2D:'))
}

describe('webglAtlasPatch', () => {
  it('上传图集页时不再生成 mipmap,改用 LINEAR 过滤', () => {
    const r = makeFake()
    expect(patchGlyphRenderer(r)).toBe(true)
    const page: Page = { canvas: 'canvas-a', version: 1 }
    r._atlas = { pages: [page] }
    r.render()
    const calls = r._gl.calls
    expect(calls).not.toContain('generateMipmap')
    expect(calls).toContain('texParameteri:10242=33071') // TEXTURE_WRAP_S=CLAMP_TO_EDGE
    expect(calls).toContain('texParameteri:10243=33071') // TEXTURE_WRAP_T=CLAMP_TO_EDGE
    expect(calls).toContain('texParameteri:10241=9729') // TEXTURE_MIN_FILTER=LINEAR
    expect(calls).toContain('texParameteri:10240=9729') // TEXTURE_MAG_FILTER=LINEAR
    expect(calls).toContain('texImage2D:canvas-a')
    expect(r._atlasTextures[0].version).toBe(1)
    expect(uploads(r)).toEqual(['texImage2D:canvas-a'])
  })

  it('页对象换了(合并/删除移位)即使版本号相同也强制重传', () => {
    const r = makeFake()
    patchGlyphRenderer(r)
    // 两个纹理单元上次各自从版本号为 1 的旧页上传过
    r._atlasTextures[0].version = 1
    r._atlasTextures[1].version = 1
    r._gl.calls.length = 0
    // 移位后落在单元 0 的是另一个页对象,版本号恰好也是 1
    const shifted: Page = { canvas: 'shifted-page', version: 1 }
    r._atlas = { pages: [shifted] }
    r.render()
    expect(uploads(r)).toEqual(['texImage2D:shifted-page'])
    expect(r._gl.calls).not.toContain('generateMipmap')
  })

  it('同一页没有变化时不重复上传;页版本变化时正常上传', () => {
    const r = makeFake()
    patchGlyphRenderer(r)
    const page: Page = { canvas: 'p0', version: 1 }
    r._atlas = { pages: [page] }
    r.render()
    r.render()
    expect(uploads(r)).toEqual(['texImage2D:p0'])
    page.version = 2
    r.render()
    expect(uploads(r)).toEqual(['texImage2D:p0', 'texImage2D:p0'])
  })

  it('补丁是幂等的,私有方法对不上时什么都不做', () => {
    const r = makeFake()
    expect(patchGlyphRenderer(r)).toBe(true)
    expect(patchGlyphRenderer(r)).toBe(false)
    expect(patchGlyphRenderer({})).toBe(false)
    expect(patchGlyphRenderer(null as unknown as object)).toBe(false)
  })

  it('patchWebglAddon 从 addon 里取 GlyphRenderer,取不到不抛错', () => {
    const r = makeFake()
    expect(patchWebglAddon({ _renderer: { _glyphRenderer: { value: r } } })).toBe(true)
    expect(patchWebglAddon({})).toBe(false)
    expect(patchWebglAddon(null)).toBe(false)
    expect(patchWebglAddon(undefined)).toBe(false)
  })

  it('TerminalView 在 loadAddon 之后调用补丁', () => {
    const src = readFileSync(join(__dirname, '../components/TerminalView.vue'), 'utf8')
    expect(src).toMatch(/term\.loadAddon\(webgl\)\s*\n\s*patchWebglAddon\(webgl\)/)
  })

  it('装的 addon-webgl 仍是 0.18 那套私有成员(升级后请重看这个补丁)', () => {
    const require = createRequire(import.meta.url)
    const lib = readFileSync(require.resolve('@xterm/addon-webgl'), 'utf8')
    expect(lib).toContain('_bindAtlasPageTexture(')
    expect(lib).toContain('_atlasTextures')
    expect(lib).toContain('generateMipmap')
  })
})
