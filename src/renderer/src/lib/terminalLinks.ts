/**
 * URL pattern handed to `@xterm/addon-web-links`.
 *
 * The addon builds its scanner as `new RegExp(urlRegex.source, (urlRegex.flags || '') + 'g')`
 * (addon-web-links 0.11, `WebLinkProvider.computeLink`). Passing a regex that
 * already carries the `g` flag therefore produces `flags + 'g'` → `"gig"` and
 * throws `SyntaxError: Invalid flags` on every link-provider pass, so URLs were
 * never underlined and every terminal repaint logged an exception. Keep this
 * regex global-free; only the case-insensitive flag is ours.
 *
 * The pattern itself: ASCII URL characters only. The addon's default runs on
 * until whitespace, so Chinese text glued to a URL ("http://host/v1。使用...")
 * was underlined and opened as part of the link; full-width punctuation and CJK
 * end the link instead.
 */
export const TERMINAL_URL_REGEX =
  /https?:\/\/[^\s\u0080-\uffff\"'!*(){}|\\^<>`]*[^\s\u0080-\uffff\"':,.!?{}|\\^~\[\]`()<>]/i
