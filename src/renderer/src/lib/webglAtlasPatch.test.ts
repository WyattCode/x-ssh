import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { patchGlyphRenderer, patchTextureAtlas, patchWebglAddon } from './webglAtlasPatch'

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
    _atlas: ({ pages: Page[]; beginFrame?: () => boolean } | null) = null
    _atlasTextures = [
      { texture: 't0' as unknown as WebGLTexture, version: -1 },
      { texture: 't1' as unknown as WebGLTexture, version: -1 }
    ]
    beginFrame(): boolean {
      return !this._atlas || (this._atlas.beginFrame ? this._atlas.beginFrame() : false)
    }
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

/** Mirrors the relevant parts of addon-webgl 0.18's TextureAtlas / its page. */
class FakePage {
  canvas: { width: number; height: number; removed: boolean; remove(): void }
  glyphs: { texturePage: number }[] = []
  version = 0
  clears = 0
  constructor(_doc: unknown, size: number) {
    const canvas = {
      width: size,
      height: size,
      removed: false,
      remove: () => {
        canvas.removed = true
      }
    }
    this.canvas = canvas
  }
  get percentageUsed() {
    return 0.5
  }
  clear(): void {
    this.clears++
    this.version++
  }
  addGlyph(g: { texturePage: number }): void {
    this.glyphs.push(g)
    this.version++
  }
}

class FakeAtlas {
  static maxAtlasPages = 4
  static maxTextureSize = 4096
  _document = {}
  _textureSize = 512
  _pages: FakePage[] = []
  _activePages: FakePage[] = []
  _cacheMap = {
    clears: 0,
    clear() {
      this.clears++
    }
  }
  _cacheMapCombined = {
    clears: 0,
    clear() {
      this.clears++
    }
  }
  _didWarmUp = true
  _requestClearModel = false
  __xsshPageLayoutVersion?: number
  adds: unknown[] = []
  removes: unknown[] = []
  _onAddTextureAtlasCanvas = { fire: (c: unknown) => this.adds.push(c) }
  _onRemoveTextureAtlasCanvas = { fire: (c: unknown) => this.removes.push(c) }
  get pages(): FakePage[] {
    return this._pages
  }
  beginFrame(): boolean {
    return this._requestClearModel
  }
  clearTexture(): void {
    throw new Error('stock clearTexture must not be called')
  }
  _createNewPage(): FakePage {
    throw new Error('stock _createNewPage must not be called')
  }
  _mergePages(group: FakePage[], target: number): FakePage {
    const merged = new FakePage(this._document, group[0].canvas.width * 2)
    for (const p of group) {
      for (const g of p.glyphs) {
        g.texturePage = target
        merged.glyphs.push(g)
      }
      this.removes.push(p.canvas)
      const a = this._activePages.indexOf(p)
      if (a >= 0) this._activePages.splice(a, 1)
    }
    return merged
  }
  _deletePage(index: number): void {
    this._pages.splice(index, 1)
    for (let i = index; i < this._pages.length; i++) {
      for (const g of this._pages[i].glyphs) g.texturePage--
      this._pages[i].version++
    }
  }
}

function makeAtlas(widths: number[]): FakeAtlas {
  const atlas = new FakeAtlas()
  widths.forEach((w, i) => {
    const p = new FakePage(atlas._document, w)
    p.glyphs.push({ texturePage: i })
    atlas._pages.push(p)
    atlas._activePages.push(p)
  })
  return atlas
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

  it('beginFrame 按图集布局版本重建:共享图集的每个渲染器各自重建一次', () => {
    const atlas = makeAtlas([512, 512, 512, 512])
    patchTextureAtlas(atlas)
    const a = makeFake()
    const b = makeFake()
    patchGlyphRenderer(a)
    patchGlyphRenderer(b)
    a._atlas = atlas
    b._atlas = atlas
    // 首帧各重建一次
    expect(a.beginFrame()).toBe(true)
    expect(a.beginFrame()).toBe(false)
    expect(b.beginFrame()).toBe(true)
    expect(b.beginFrame()).toBe(false)
    // 合并后布局版本变化:两个渲染器都要重建
    atlas._createNewPage()
    expect(a.beginFrame()).toBe(true)
    expect(a.beginFrame()).toBe(false)
    expect(b.beginFrame()).toBe(true)
    expect(b.beginFrame()).toBe(false)
  })

  it('图集类没打上补丁时 beginFrame 退回原逻辑', () => {
    const r = makeFake()
    patchGlyphRenderer(r)
    r._atlas = { pages: [], beginFrame: () => true }
    expect(r.beginFrame()).toBe(true)
  })

  it('_createNewPage 合并 4 个同宽页并新建一页,布局版本变化', () => {
    const atlas = makeAtlas([512, 512, 512, 512])
    patchTextureAtlas(atlas)
    const fresh = atlas._createNewPage()
    expect(atlas.pages.length).toBe(2)
    expect(atlas.pages[0].canvas.width).toBe(1024)
    expect(atlas.pages[0].glyphs.length).toBe(4)
    expect(atlas.pages[0].glyphs.every((g) => g.texturePage === 0)).toBe(true)
    expect(fresh.canvas.width).toBe(512)
    expect(atlas.pages[1]).toBe(fresh)
    expect(atlas._activePages).toContain(fresh)
    expect(atlas.__xsshPageLayoutVersion).toBe(1)
    expect(atlas._requestClearModel).toBe(true)
    expect(atlas.removes.length).toBe(4)
  })

  it('_createNewPage 找不到 4 个可合并同宽页时清空全部页重来', () => {
    const atlas = makeAtlas([4096, 4096, 4096, 4096])
    patchTextureAtlas(atlas)
    const old = [...atlas._pages]
    const fresh = atlas._createNewPage()
    expect(atlas.pages.length).toBe(1)
    expect(atlas.pages[0]).toBe(fresh)
    expect(fresh.canvas.width).toBe(512)
    expect(old.every((p) => p.canvas.removed)).toBe(true)
    expect(atlas.removes.length).toBe(4)
    expect(atlas._cacheMap.clears).toBe(1)
    expect(atlas._cacheMapCombined.clears).toBe(1)
    expect(atlas._didWarmUp).toBe(false)
    expect(atlas.__xsshPageLayoutVersion).toBe(1)
    expect(atlas._requestClearModel).toBe(true)
    expect(atlas._activePages).toEqual([fresh])
  })

  it('有空字形页时也不崩(清空重来)', () => {
    const atlas = makeAtlas([512, 512, 512, 512])
    atlas.pages[1].glyphs.length = 0
    patchTextureAtlas(atlas)
    const fresh = atlas._createNewPage()
    expect(atlas.pages.length).toBe(1)
    expect(atlas.pages[0]).toBe(fresh)
  })

  it('clearTexture 只要还有字形就全清并让布局版本变化;全空时不动', () => {
    const atlas = makeAtlas([512, 512])
    patchTextureAtlas(atlas)
    atlas.clearTexture()
    expect(atlas.pages.every((p) => p.clears === 1)).toBe(true)
    expect(atlas._cacheMap.clears).toBe(1)
    expect(atlas._cacheMapCombined.clears).toBe(1)
    expect(atlas._didWarmUp).toBe(false)
    expect(atlas.__xsshPageLayoutVersion).toBe(1)
    // 刚清完、还没加新字形:图集已经空了,再清不动。addon 的 Page.clear() 不清 _glyphs,
    // 不能拿 glyphs.length 判空(那样「已空」永远不成立,早退永远走不到)。
    atlas.clearTexture()
    expect(atlas.pages.every((p) => p.clears === 1)).toBe(true)
    expect(atlas.__xsshPageLayoutVersion).toBe(1)
    // 加了新字形之后再清:照常清并让布局版本变化
    atlas.pages[0].addGlyph({ texturePage: 0 })
    atlas.clearTexture()
    expect(atlas.pages.every((p) => p.clears === 2)).toBe(true)
    expect(atlas.__xsshPageLayoutVersion).toBe(2)
  })

  it('clearTexture 页里都没有字形时不动', () => {
    const atlas = makeAtlas([512, 512])
    atlas.pages.forEach((p) => {
      p.glyphs.length = 0
    })
    patchTextureAtlas(atlas)
    atlas.clearTexture()
    expect(atlas.pages.every((p) => p.clears === 0)).toBe(true)
    expect(atlas.__xsshPageLayoutVersion).toBeUndefined()
  })

  it('patchTextureAtlas 幂等,结构不对时不打补丁', () => {
    const atlas = makeAtlas([512])
    expect(patchTextureAtlas(atlas)).toBe(true)
    expect(patchTextureAtlas(atlas)).toBe(true)
    expect(patchTextureAtlas({})).toBe(false)
  })

  it('patchWebglAddon 从 addon 里取 GlyphRenderer / atlas,取不到不抛错', () => {
    const r = makeFake()
    const atlas = makeAtlas([512])
    expect(patchWebglAddon({ _renderer: { _glyphRenderer: { value: r }, _charAtlas: atlas } })).toBe(true)
    atlas.clearTexture()
    expect(atlas.pages[0].clears).toBe(1)
    expect(patchWebglAddon({ _renderer: { _glyphRenderer: { value: makeFake() } } })).toBe(true)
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
    expect(lib).toContain('_createNewPage(')
    expect(lib).toContain('_requestClearModel')
    expect(lib).toContain('clearTexture(')
  })
})
