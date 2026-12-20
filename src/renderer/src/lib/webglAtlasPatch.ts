/**
 * Workarounds for two glyph-atlas bugs in @xterm/addon-webgl 0.18 (xterm 5.5).
 * Both show up as random solid blocks / fragments of other glyphs over
 * terminal text:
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
 * The GlyphRenderer prototype is patched once, so instances created later
 * (after a WebGL context restore) share it. If the private members are missing
 * (addon upgraded), the patch does nothing and the stock renderer keeps
 * working.
 */
type AtlasPage = { canvas: HTMLCanvasElement; version: number }
type Atlas = { pages: AtlasPage[] }
type AtlasTexture = { texture: WebGLTexture; version: number }

interface GlyphRendererProto {
  _atlas?: Atlas | null
  _atlasTextures?: AtlasTexture[]
  _seenAtlasPages?: (AtlasPage | undefined)[]
  _bindAtlasPageTexture?: (gl: WebGL2RenderingContext, atlas: Atlas, i: number) => void
  render?: (model: unknown) => void
}

const PATCHED = '__xsshAtlasPatched'

export function patchGlyphRenderer(glyphRenderer: object): boolean {
  let proto: (GlyphRendererProto & { [PATCHED]?: boolean }) | null = null
  try {
    proto = Object.getPrototypeOf(glyphRenderer)
  } catch {
    proto = null
  }
  if (!proto || proto[PATCHED]) return false
  if (typeof proto._bindAtlasPageTexture !== 'function' || typeof proto.render !== 'function') return false

  const stockRender = proto.render
  proto[PATCHED] = true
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
  proto.render = function (this: GlyphRendererProto, model) {
    const atlas = this._atlas
    const textures = this._atlasTextures
    if (atlas && textures) {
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
    return stockRender!.call(this, model)
  }
  return true
}

/** Patches the GlyphRenderer behind a loaded WebglAddon. Never throws. */
export function patchWebglAddon(addon: unknown): boolean {
  try {
    const renderer = (addon as { _renderer?: { _glyphRenderer?: { value?: object } } } | null | undefined)?._renderer
    const glyphRenderer = renderer?._glyphRenderer?.value
    return glyphRenderer ? patchGlyphRenderer(glyphRenderer) : false
  } catch {
    return false
  }
}
