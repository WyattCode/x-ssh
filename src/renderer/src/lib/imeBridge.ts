import type { Terminal } from '@xterm/xterm'
import { createImeMirror, isImeText, isPlainText } from './imeSync'

/**
 * Connects xterm's hidden textarea to the IME mirror (see imeSync.ts).
 * Everything that must reach the remote goes through `send`.
 *
 * Lives outside TerminalView so the exact same wiring can be driven by real
 * Chromium IME events in a test page — the previous harness replayed an
 * assumed event order, which is how six fixes passed their tests and still
 * failed on a real machine.
 */

const DEL = '\x7f'
const BRACKETED_PASTE_START = '\x1b[200~'
const BRACKETED_PASTE_END = '\x1b[201~'

/** Stable short hash, used to tell "same text as last time" apart from "new text"
 *  without keeping the text itself. */
function shortHash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i)
  return (h >>> 0).toString(36).padStart(6, '0').slice(0, 6)
}

/**
 * The SHAPE of a piece of text, never its content.
 *
 * Tracing exists to answer "how many commits did the IME make, how long was
 * each, did we erase and how much" — none of which needs the characters. Keeping
 * the characters meant that with tracing on, a password typed into a Chinese IME
 * at a `sudo` prompt (the pinyin string lands in the textarea first) was written
 * to `ime-trace.log` in plain text. `redactForTrace` only covered single keys,
 * pastes and escape sequences, so any multi-character IME commit went through
 * verbatim.
 *
 * The hash keeps the one property the log genuinely needs: two entries with the
 * same id are the same text.
 */
export function traceShape(text: string | null | undefined): unknown {
  if (typeof text !== 'string') return text
  let dels = 0
  let breaks = 0
  let esc = false
  for (const ch of text) {
    if (ch === DEL) dels++
    else if (ch === '\n' || ch === '\r') breaks++
    else if (ch === '\x1b') esc = true
  }
  return { chars: Array.from(text).length, dels, breaks, esc, id: shortHash(text) }
}

/**
 * What a trace line may show of an xterm payload. Typed keys, terminal reports
 * and pasted text never go into the log: with tracing on, a password typed at a
 * prompt or a token pasted from the clipboard must not end up in a file.
 */
export function redactForTrace(data: string, eventType: string | undefined): unknown {
  if (data.startsWith('\x1b')) return '(esc)'
  if (eventType === 'paste' || eventType === 'drop') return `(paste, ${data.length} chars)`
  if ((eventType === 'keydown' || eventType === 'keypress') && data.length <= 2 && data !== DEL) return '(key)'
  return traceShape(data)
}

/**
 * A multi-line IME commit (a tidied-up dictation) must not reach a shell as raw
 * LF: that is Enter, so every line would execute.
 *
 * With bracketed paste on, deliver it as a paste — erase part first, outside the
 * markers — so it is inserted, not run.
 *
 * With it off (bash 3.2, network-device CLIs, some TUIs), the lines cannot be
 * inserted as a block, so they are joined into ONE line by replacing each break
 * with a space. The substitution is 1:1 in UTF-16 units on purpose: the mirror
 * erases by counting characters, and a shorter string would make every later
 * correction erase one character too few.
 */
export function bracketMultiline(out: string, bracketed: boolean): string {
  if (!out.includes('\n')) return out
  if (!bracketed) return out.replace(/\r?\n/g, (m) => ' '.repeat(m.length))
  const m = /^(\x7f*)([\s\S]*)$/.exec(out)
  if (!m || !/[^\x00-\x1f\x7f]/.test(m[2])) return out
  // CRLF inside the paste becomes LF: a literal CR is inserted as a carriage
  // return by line-oriented readers instead of a clean newline. (The 1:1
  // length rule only matters for the non-bracketed path above, which is what
  // the mirror erases by counting.)
  return m[1] + BRACKETED_PASTE_START + m[2].replace(/\r\n/g, '\n') + BRACKETED_PASTE_END
}

export interface ImeBridge {
  /**
   * Pastes into the terminal as a PASTE. Everything xterm emits during the call
   * is treated as pasted text whatever DOM event — or none, after an awaited
   * confirm dialog — happens to be current; otherwise a multi-line paste is
   * taken for a dictation commit, may match the recorded draft and erase it.
   */
  paste(text: string): void
}

export function attachImeBridge(
  term: Terminal,
  rawSend: (data: string, eventType?: string) => void,
  signal: AbortSignal
): ImeBridge {
  const ta = term.textarea
  const ime = createImeMirror()

  // An older build advertised `localStorage['xssh.imeMirror'] = '0'` as an
  // A/B switch. It silently turns every de-duplication rule off, so a stale
  // value makes every voice correction duplicate and no fix can take effect.
  // Nobody should still be relying on it: drop it.
  try {
    if (window.localStorage.getItem('xssh.imeMirror') !== null) {
      window.localStorage.removeItem('xssh.imeMirror')
      console.info('[ime] removed stale localStorage xssh.imeMirror (it disabled voice de-duplication)')
    }
  } catch {
    /* storage unavailable */
  }

  // ---- Diagnostic trace (off unless main says so) -------------------------
  // Every IME-relevant DOM event, what xterm reported, what the mirror decided
  // and what went on the wire, in order. Main decides whether tracing is on
  // (see main/imeTrace.ts). It is asked when the terminal mounts and again at
  // every composition start and focus — rare events — so a flag file created
  // while the app is running takes effect, and an expired one stops it. While
  // off, nothing is built or sent.
  let tracing = false
  const diag = window.api?.ime
  const refreshTracing = (): void => {
    void diag
      ?.traceEnabled()
      .then((on) => {
        tracing = on
      })
      .catch(() => undefined)
  }
  refreshTracing()
  const t0 = performance.now()
  const trace = (kind: string, info: () => Record<string, unknown> = () => ({})): void => {
    if (!tracing || !diag) return
    try {
      const snap = ta ? { ta: traceShape(ta.value), sel: [ta.selectionStart, ta.selectionEnd] } : {}
      diag.trace(JSON.stringify({ t: Math.round(performance.now() - t0), kind, ...info(), ...snap }))
    } catch {
      /* diagnostics only */
    }
  }

  const send = (data: string, eventType?: string): void => {
    trace('SEND', () => ({ data: redactForTrace(data, eventType), dels: (data.match(/\x7f/g) ?? []).length }))
    rawSend(data, eventType)
  }
  /** IME output: multi-line text goes out as a bracketed paste when the app wants that. */
  const sendIme = (out: string): void =>
    send(bracketMultiline(out, term.modes.bracketedPasteMode), 'ime')

  let pasting = false
  const bridge: ImeBridge = {
    paste(text) {
      pasting = true
      try {
        term.paste(text)
      } finally {
        pasting = false
      }
    }
  }

  let composing = false
  let compStart = 0
  /** A commit whose deferred flush was skipped because the next composition
   *  started within the same tick — sent before that new draft is mirrored. */
  let pendingCommit: string | null = null
  /** A keystroke's own character was just sent; its input event (if the
   *  browser still inserts it) must not be sent a second time. */
  let keyTextSent = false

  if (ta) {
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend'] as const) {
      ta.addEventListener(type, (e) => trace(type, () => ({ data: traceShape((e as CompositionEvent).data ?? '') })), {
        capture: true,
        signal
      })
    }
    for (const type of ['beforeinput', 'input'] as const) {
      ta.addEventListener(
        type,
        (e) => {
          const ie = e as InputEvent
          trace(type, () => ({ inputType: ie.inputType, data: traceShape(ie.data), composing: ie.isComposing }))
        },
        { capture: true, signal }
      )
    }
    ta.addEventListener(
      'keydown',
      (e) => {
        // Only IME-driven presses matter (keyCode 229 is "composing", 252 is the
        // fake key Doubao sends mid-dictation) — and only their NUMBERS.
        //
        // `e.key`/`e.code` must not be logged: `code` is the physical key
        // ("KeyM", "KeyI", …), so a password typed in pinyin at a sudo prompt
        // was still recoverable from the log even after payloads were reduced
        // to shapes. keyCode + isComposing answers every diagnostic question
        // this entry exists for.
        // `key === 'Process'` is redundant in Chromium (it maps to 229), but it
        // costs one comparison and covers a platform that reports 0 instead.
        if (e.keyCode === 229 || e.keyCode === 252 || e.isComposing || e.key === 'Process') {
          trace('keydown', () => ({ keyCode: e.keyCode, composing: e.isComposing }))
        }
      },
      { capture: true, signal }
    )
    ta.addEventListener('focus', refreshTracing, { signal })

    const flushCommit = (snapshot: string): void => {
      // Consume the deferred slot, whichever path got here. Leaving it set
      // meant a snapshot that was parked for the *next* compositionstart
      // survived a normal flush as well, and the composition after that
      // replayed it — erasing the sentence that had just been committed.
      pendingCommit = null
      const out = ime.sync(snapshot)
      trace('flush', () => ({ snapshot: traceShape(snapshot), out: traceShape(out) }))
      if (out) sendIme(out)
    }
    ta.addEventListener('compositionstart', () => {
      refreshTracing()
      composing = true
      // A reconversion starts at the replaced range, not at the end.
      compStart = ta.selectionStart ?? ta.value.length
      // The textarea already holds the new draft, so the previous commit's
      // deferred flush would see `composing === true` and be dropped. Send it
      // against the snapshot taken at its own compositionend instead.
      if (pendingCommit !== null) {
        const snapshot = pendingCommit
        pendingCommit = null
        flushCommit(snapshot)
      }
    }, { signal })
    // Catch up after each commit in case xterm emitted nothing for it (see
    // ImeMirror.sync). Deferred so xterm's own timer-based send runs first;
    // whatever it mirrors makes this a no-op.
    ta.addEventListener('compositionend', () => {
      composing = false
      const snapshot = ta.value
      setTimeout(() => {
        if (signal.aborted) return
        if (composing) {
          // A new composition began before this timer ran. Keep the committed
          // text for compositionstart to flush: dropping it lost every commit
          // that happened to be followed by another one in the same tick.
          pendingCommit = snapshot
          return
        }
        flushCommit(snapshot)
      }, 0)
    }, { signal })
    // Same for text committed without a composition (voice input). xterm's
    // capture listener has already handled — or silently dropped — it.
    ta.addEventListener('input', (e) => {
      const kind = (e as InputEvent).inputType ?? ''
      if (composing || kind === 'insertCompositionText') return
      if (
        (kind === 'insertText' || kind === 'insertReplacementText' || kind === 'insertFromComposition') &&
        !keyTextSent
      ) {
        const out = ime.sync(ta.value)
        trace('input-sync', () => ({ out: traceShape(out) }))
        if (out) sendIme(out)
        return
      }
      // An IME deletion shrinks the textarea. Record the new value but keep
      // the dictation draft: an IME that rewrites by deleting and then
      // re-inserting must still be recognised as correcting that draft
      // (clearing it here turned every such correction into an append).
      if (kind.startsWith('delete')) {
        ime.track(ta.value)
        trace('track')
        return
      }
      // Anything else lands text xterm already sent or that isn't typing at
      // all: a native paste (xterm sends it, empties the textarea, then the
      // browser inserts it anyway), a drop, an undo, a keystroke's own
      // character. Account for it without sending it again.
      ime.adopt(ta.value)
      trace('adopt')
    }, { signal })
    // Every time xterm itself rewrites the textarea — emptying it on Enter,
    // Ctrl+C, blur and after a paste, or filling it with the selection on
    // right-click — that text is not something the IME typed. Catch all of
    // them at the one place they share (the value setter; IME edits never go
    // through it) instead of listing xterm's code paths one by one.
    const native = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
    if (native?.get && native.set) {
      const { get, set } = native
      Object.defineProperty(ta, 'value', {
        configurable: true,
        get(this: HTMLTextAreaElement) {
          return get.call(this)
        },
        set(this: HTMLTextAreaElement, v: string) {
          set.call(this, v)
          if (v === '') {
            // xterm emptied the box: the textarea no longer holds the draft.
            ime.clear()
            trace('clear')
          } else if (!composing) {
            // During a composition the textarea holds the IME's *draft*, which
            // is not the remote line. Only a real write of text (right-click
            // copy, paste) should be recorded.
            ime.adopt(get.call(this))
            trace('adopt')
          }
        }
      })
    }
  }

  term.onData((data) => {
    const domEventType = (window.event as Event | undefined)?.type
    if (!ta) {
      send(data, domEventType)
      return
    }
    const eventType = pasting ? 'paste' : domEventType
    // Terminal reports (mouse, focus, cursor position) and arrow keys arrive in
    // the hundreds and say nothing about text: skip the textarea read and the
    // trace work for them. A bracketed paste also starts with ESC but does need
    // the textarea state.
    if (data.startsWith('\x1b') && !data.startsWith(BRACKETED_PASTE_START)) {
      const out = ime.input(data, { settled: '', eventType })
      if (out) send(out, eventType)
      return
    }
    // A non-IME key during composition makes xterm finish it on the spot,
    // so the whole textarea counts as settled then.
    const settled = composing && eventType !== 'keydown' ? ta.value.slice(0, compStart) : ta.value
    const out = ime.input(data, { settled, eventType })
    trace('onData', () => ({
      data: redactForTrace(data, eventType),
      eventType: eventType ?? '(timer)',
      settled: eventType === 'paste' || eventType === 'drop' ? '(paste)' : traceShape(settled),
      out: redactForTrace(out, eventType)
    }))
    const fromKey = eventType === 'keydown' || eventType === 'keypress'
    if (fromKey && isPlainText(data)) {
      // The browser inserts a key's character (if at all) within the same
      // task, so this only covers that key.
      keyTextSent = true
      setTimeout(() => { keyTextSent = false }, 0)
    }
    if (!out) return
    // xterm's timer-driven correction for an IME deletion arrives with no DOM
    // event (`window.event` is undefined) and emits DEL. It is still the user
    // deleting text, so mark it as user input — otherwise live input broadcast
    // would send the deletion to the origin pane only and desync the others.
    const sendEvent = eventType ?? (data === DEL ? 'ime' : undefined)
    // Only a genuine IME commit may be rewritten into a bracketed paste.
    if (!fromKey && eventType !== 'paste' && eventType !== 'drop' && isImeText(data)) sendIme(out)
    else send(out, sendEvent)
  })

  return bridge
}
