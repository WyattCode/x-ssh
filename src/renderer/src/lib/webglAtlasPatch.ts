/**
 * Workarounds for glyph-atlas bugs in @xterm/addon-webgl 0.18 (xterm 5.5).
 * The first two show up as random solid blocks / fragments of other glyphs
 * over terminal text:
 *
 * 1. Every atlas page upload calls gl.generateMipmap(). On some GPU stacks that
 *    fails with GL_INVALID_OPERATION (Chromium/ANGLE
 *    allocateMipmapLevelsForGeneration), the mip levels hold garbage, and at
 *    fractional scaling glyphs sample them. Upstream dropped the mipmaps and
 *    samples LINEAR instead (xtermjs/xterm.js#5986, fixed in addon-webgl 0.20).
 * 2. Page versions are per-page counters. When pages are merged or deleted, the
 *    page that shifts into texture unit i can end up with the same version
 *    number as the page that unit's texture was last uploaded from, so
 *    render() skips the upload and glyphs sample the previous page's pixels.
 *    Upstream switched to a global monotonic counter (addon-webgl 0.20); here
 *    we force an upload whenever a different page object lands on a unit.
 *
 * Three more atlas defects from the same code are fixed here as well:
 *
 * 3. beginFrame() returns the atlas's _requestClearModel flag but never resets
 *    it, so after the first page merge every frame rebuilds the whole render
 *    model. Upstream 0.20 compares a monotonic pageLayoutVersion per renderer
 *    instead; the same here (a shared atlas must still trigger a rebuild in
 *    every terminal that renders from it).
 * 4. _createNewPage() merges the first up-to-4 same-width pages it finds; with
 *    only one eligible page that pushes the atlas past the texture units, and
 *    with none (or a zero-glyph page) it throws. Upstream evicts the whole
 *    atlas when four mergeable pages cannot be found — same here.
 * 5. clearTexture() only looks at page 0's currentRow, so an atlas whose page 0
 *    is empty (e.g. a merged page) is left uncleared while the cache is
 *    rebuilt. Upstream checks every page; same here, and the layout version
 *    bump makes other terminals sharing the atlas rebuild too.
 *
 * The prototypes are patched once, so instances created later (after a WebGL
 * context restore) share the fixes. If the private members are missing (addon
 * upgraded), the patch does nothing and the stock renderer keeps working.
 */
type AtlasPage = { canvas: HTMLCanvasElement; version: number }
type AtlasGlyphPage = AtlasPage & {
  glyphs: { texturePage: number }[]
  percentageUsed?: number
  clear?: () => void
  addGlyph?: (glyph: unknown) => void
  /** Set by the patched clear()/addGlyph(): the page was cleared and no glyph was added since. */
  __xsshCleared?: boolean
}
type Atlas = { pages: AtlasGlyphPage[]; __xsshPageLayoutVersion?: number }

interface AtlasInternals {
  pages: AtlasGlyphPage[]
  _document?: Document
  _textureSize?: number
  _activePages?: AtlasGlyphPage[]
  _cacheMap?: { clear(): void }
  _cacheMapCombined?: { clear(): void }
  _didWarmUp?: boolean
  _requestClearModel?: boolean
  __xsshPageLayoutVersion?: number
  beginFrame?: () => boolean
  clearTexture?: () => void
  _createNewPage?: () => AtlasGlyphPage
  _mergePages?: (pages: AtlasGlyphPage[], targetIndex: number) => AtlasGlyphPage
  _deletePage?: (index: number) => void
  _onAddTextureAtlasCanvas?: { fire(canvas: HTMLCanvasElement): void }
  _onRemoveTextureAtlasCanvas?: { fire(canvas: HTMLCanvasElement): void }
  constructor?: { maxAtlasPages?: number; maxTextureSize?: number }
}

interface GlyphRendererProto {
  _atlas?: Atlas | null
  _atlasTextures?: { texture: WebGLTexture; version: number }[]
  _seenAtlasPages?: (AtlasGlyphPage | undefined)[]
  _seenLayoutVersion?: number
  _atlasClassChecked?: boolean
  beginFrame?: () => boolean
  _bindAtlasPageTexture?: (gl: WebGL2RenderingContext, atlas: Atlas, i: number) => void
  render?: (model: unknown) => void
}

const GLYPH_PATCHED = '__xsshAtlasPatched'
const ATLAS_PATCHED = '__xsshAtlasClassPatched'
const PAGE_PATCHED = '__xsshPageClassPatched'

function bumpLayoutVersion(atlas: AtlasInternals): void {
  atlas.__xsshPageLayoutVersion = (atlas.__xsshPageLayoutVersion ?? 0) + 1
  atlas._requestClearModel = true
}

function evictAtlasPages(atlas: AtlasInternals): void {
  for (const page of atlas.pages) {
    atlas._onRemoveTextureAtlasCanvas?.fire(page.canvas)
    page.canvas.remove?.()
  }
  atlas.pages.length = 0
  if (atlas._activePages) atlas._activePages.length = 0
  atlas._cacheMap?.clear()
  atlas._cacheMapCombined?.clear()
  atlas._didWarmUp = false
  bumpLayoutVersion(atlas)
}

/** Patches the TextureAtlas class behind an atlas instance. Never throws. */
export function patchTextureAtlas(atlas: object): boolean {
  try {
    const a = atlas as AtlasInternals
    const proto = Object.getPrototypeOf(a) as (AtlasInternals & { [ATLAS_PATCHED]?: boolean }) | null
    if (!proto) return false
    if (proto[ATLAS_PATCHED]) return true
    if (typeof a._mergePages !== 'function' || typeof a._deletePage !== 'function') return false
    if (typeof a._onAddTextureAtlasCanvas?.fire !== 'function') return false
    const first = a.pages?.[0]
    if (!first || typeof first.clear !== 'function') return false
    const pageProto = Object.getPrototypeOf(first) as (AtlasGlyphPage & {
      constructor?: new (doc: unknown, size: number) => AtlasGlyphPage
      [PAGE_PATCHED]?: boolean
    }) | null
    const PageCtor = pageProto?.constructor
    if (!PageCtor) return false
    // Page.clear() only resets the canvas / currentRow / fixedRows — it does not
    // empty _glyphs, so `glyphs.length === 0` is false forever after the first
    // glyph. Track "cleared and nothing added since" on the page instead (a
    // merged page is built from glyphs directly and carries no flag, so it still
    // counts as content).
    if (pageProto && !pageProto[PAGE_PATCHED] && typeof pageProto.clear === 'function') {
      const stockClear = pageProto.clear
      const stockAddGlyph = typeof pageProto.addGlyph === 'function' ? pageProto.addGlyph : undefined
      pageProto[PAGE_PATCHED] = true
      pageProto.clear = function (this: AtlasGlyphPage) {
        stockClear.call(this)
        this.__xsshCleared = true
      }
      if (stockAddGlyph) {
        pageProto.addGlyph = function (this: AtlasGlyphPage, glyph: unknown) {
          this.__xsshCleared = false
          return stockAddGlyph.call(this, glyph)
        }
      }
    }

    proto[ATLAS_PATCHED] = true
    proto.clearTexture = function (this: AtlasInternals) {
      const empty = (p: AtlasGlyphPage): boolean => p.__xsshCleared === true || p.glyphs.length === 0
      if (!this.pages.every(empty)) {
        for (const p of this.pages) p.clear?.()
        this._cacheMap?.clear()
        this._cacheMapCombined?.clear()
        this._didWarmUp = false
        bumpLayoutVersion(this)
      }
    }
    proto._createNewPage = function (this: AtlasInternals) {
      const maxPages = this.constructor?.maxAtlasPages ?? 0
      const maxTexture = this.constructor?.maxTextureSize || 4096
      if (maxPages && this.pages.length >= Math.max(4, maxPages)) {
        const eligible = this.pages
          .filter((p) => p.glyphs.length > 0 && 2 * p.canvas.width <= maxTexture)
          .sort((x, y) =>
            y.canvas.width !== x.canvas.width
              ? y.canvas.width - x.canvas.width
              : (y.percentageUsed ?? 0) - (x.percentageUsed ?? 0)
          )
        let start = -1
        let width = 0
        for (let i = 0; i < eligible.length; i++) {
          if (eligible[i].canvas.width !== width) {
            start = i
            width = eligible[i].canvas.width
          } else if (i - start === 3) break
        }
        const group = start >= 0 ? eligible.slice(start, start + 4) : []
        const mergeable = group.length === 4 && group.every((p) => p.canvas.width === group[0].canvas.width)
        if (!mergeable) {
          evictAtlasPages(this)
        } else {
          const indices = group.map((p) => p.glyphs[0].texturePage).sort((x, y) => x - y)
          const target = this.pages.length - group.length
          const merged = this._mergePages!(group, target)
          merged.version++
          for (let i = indices.length - 1; i >= 0; i--) this._deletePage!(indices[i])
          this.pages.push(merged)
          bumpLayoutVersion(this)
          this._onAddTextureAtlasCanvas?.fire(merged.canvas)
        }
      }
      const page = new PageCtor(this._document, this._textureSize ?? 512)
      this.pages.push(page)
      this._activePages?.push(page)
      this._onAddTextureAtlasCanvas?.fire(page.canvas)
      return page
    }
    return true
  } catch {
    return false
  }
}

export function patchGlyphRenderer(glyphRenderer: object): boolean {
  let proto: (GlyphRendererProto & { [GLYPH_PATCHED]?: boolean }) | null = null
  try {
    proto = Object.getPrototypeOf(glyphRenderer)
  } catch {
    proto = null
  }
  if (!proto || proto[GLYPH_PATCHED]) return false
  if (typeof proto._bindAtlasPageTexture !== 'function' || typeof proto.render !== 'function') return false

  const stockRender = proto.render
  const stockBeginFrame = proto.beginFrame
  proto[GLYPH_PATCHED] = true
  proto._bindAtlasPageTexture = function (this: GlyphRendererProto, gl, atlas, i) {
    const texture = this._atlasTextures?.[i]
    const page = atlas.pages[i]
    if (!texture || !page) return
    gl.activeTexture(gl.TEXTURE0 + i)
    gl.bindTexture(gl.TEXTURE_2D, texture.texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas)
    texture.version = page.version
  }
  proto.beginFrame = function (this: GlyphRendererProto) {
    const atlas = this._atlas
    if (!atlas) return true
    const atlasProto = Object.getPrototypeOf(atlas) as { [ATLAS_PATCHED]?: boolean } | null
    if (!atlasProto?.[ATLAS_PATCHED]) return stockBeginFrame ? stockBeginFrame.call(this) : false
    const version = atlas.__xsshPageLayoutVersion ?? 0
    if (this._seenLayoutVersion === version) return false
    this._seenLayoutVersion = version
    return true
  }
  proto.render = function (this: GlyphRendererProto, model) {
    const atlas = this._atlas
    if (atlas) {
      if (!this._atlasClassChecked) this._atlasClassChecked = patchTextureAtlas(atlas)
      const textures = this._atlasTextures
      if (textures) {
        const seen = this._seenAtlasPages ?? (this._seenAtlasPages = [])
        const n = Math.min(atlas.pages.length, textures.length)
        for (let i = 0; i < n; i++) {
          if (seen[i] !== atlas.pages[i]) {
            seen[i] = atlas.pages[i]
            textures[i].version = -1
          }
        }
        seen.length = n
      }
    }
    return stockRender!.call(this, model)
  }
  return true
}

/** Patches the GlyphRenderer and atlas behind a loaded WebglAddon. Never throws. */
export function patchWebglAddon(addon: unknown): boolean {
  try {
    const renderer = (addon as {
      _renderer?: { _glyphRenderer?: { value?: object }; _charAtlas?: object }
    } | null | undefined)?._renderer
    if (renderer?._charAtlas) patchTextureAtlas(renderer._charAtlas)
    const glyphRenderer = renderer?._glyphRenderer?.value
    return glyphRenderer ? patchGlyphRenderer(glyphRenderer) : false
  } catch {
    return false
  }
}
