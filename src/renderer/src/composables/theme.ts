import { ref, computed, watchEffect } from 'vue'
import type { ThemePref } from '../../../shared/types'
import { useI18n } from '../lib/i18n'
import { mainErrorOr } from '../lib/mainError'
import { useToast } from './toast'

const { t } = useI18n()
const { toast } = useToast()

export type ThemeMode = 'light' | 'dark'
export type { ThemePref }

function initialPref(): ThemePref {
  const saved = window.api.prefs.theme
  // Never chosen (or an old build's value) = follow the OS.
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

// The user's choice: follow the OS, or pinned light / dark.
const pref = ref<ThemePref>(initialPref())
/** Last preference main confirmed; failures roll back to this, not to a stale
 *  per-call snapshot when quick clicks overlap. */
let confirmedPref: ThemePref = pref.value
let setSeq = 0

// The OS appearance. Main pins nativeTheme.themeSource to the choice (so the
// title bar matches), which pins this media query too — it only tracks the OS
// while the choice is 'system', which is exactly when it's read.
const media = window.matchMedia('(prefers-color-scheme: dark)')
const systemDark = ref(media.matches)
media.addEventListener('change', (e) => {
  systemDark.value = e.matches
})

/** What's actually on screen. */
const mode = computed<ThemeMode>(() =>
  pref.value === 'system' ? (systemDark.value ? 'dark' : 'light') : pref.value
)

watchEffect(() => {
  document.documentElement.dataset.theme = mode.value
})

async function setPref(next: ThemePref): Promise<void> {
  if (next === pref.value) return
  const seq = ++setSeq
  // Optimistic: flip the choice before the round-trip. The cycle button reads
  // `pref` to pick its next step, so waiting for main would make two quick
  // clicks both ask for the same theme and swallow a step.
  pref.value = next
  try {
    // Main answers with the resolved appearance. Taking it together with the
    // new choice means switching back to 'system' lands on the OS's real
    // setting in one step — the media query only catches up a moment later,
    // and reading it first would flash the pinned theme's colors.
    const r = await window.api.theme.set(next)
    // Main serializes writes in click order, so an older success still tells
    // us what is persisted; record it even if a newer click is in flight.
    if (r.ok) confirmedPref = next
    // A newer click superseded this request: its response owns the UI.
    if (seq !== setSeq) return
    // A refused / failed write must not move the UI: the choice would look
    // applied now and revert on the next launch.
    if (!r.ok) {
      pref.value = confirmedPref
      toast(mainErrorOr(r.error, 'app.themeFail', t), 'error')
      return
    }
    systemDark.value = r.dark
  } catch {
    if (seq !== setSeq) return
    // IPC failed before main answered: keep the UI on the last confirmed value
    // rather than showing a theme that will not survive a restart.
    pref.value = confirmedPref
    if (pref.value === 'system') systemDark.value = media.matches
    toast(t('app.themeFail'), 'error')
    return
  }
}

export function useTheme(): {
  mode: typeof mode
  pref: typeof pref
  setPref: (next: ThemePref) => Promise<void>
} {
  return { mode, pref, setPref }
}
