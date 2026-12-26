<script setup lang="ts">
import { nextTick, reactive, computed, ref, watch } from 'vue'
import { useFocusTrap } from '../composables/focusTrap'

const dialogEl = ref<HTMLElement>()
useFocusTrap(dialogEl, () => store.forwardOpen)
import { useSessions, forwardKey, type ForwardRow } from '../stores/sessions'
import { useI18n } from '../lib/i18n'
import { mainErrorOr } from '../lib/mainError'
import { ipcReason } from '../lib/ipcError'
import { useConfirm } from '../composables/confirm'
import { isImeKey } from '../lib/ime'

import { useToast } from '../composables/toast'
import type { ForwardMode } from '../../../shared/types'
import Icon from './Icon.vue'

const store = useSessions()
const { t } = useI18n()
const { confirm } = useConfirm()
const { toast } = useToast()
// The statusbar badge counts running rows from `forwardGroups` (saved host
// rules + temporary pane rules). This dialog used to read only
// `activePane.params.portForwards`, so a saved rule opened on connect was
// running in the badge/page while the dialog said "no port forwards". Read the
// same group for the active pane so both surfaces agree.
const group = computed(() => {
  const pane = store.activePane
  if (!pane) return undefined
  const hid = pane.params.hostId
  return store.forwardGroups.find((g) => (hid && g.host?.id === hid) || g.id === pane.id)
})
const list = computed(() => group.value?.rows ?? [])
const modeLabel = (m?: ForwardMode): string =>
  (m ?? 'local') === 'local'
    ? t('status.fwLocal')
    : (m ?? 'local') === 'remote'
      ? t('status.fwRemote')
      : t('status.fwDynamic')

const form = reactive({ mode: 'local' as ForwardMode, localPort: '', host: '', remotePort: '' })
const busy = ref(false)
const removing = ref(false)
const err = ref('')

// Mounted for the app's lifetime and shown by its own v-if, so an onMounted
// focus ran once at startup with no element and never again.
watch(
  () => store.forwardOpen,
  (open) => {
    if (!open) return
    // A stale error or half-typed rule from last time looked like the freshly
    // opened dialog was already failing.
    err.value = ''
    form.mode = 'local'
    form.localPort = ''
    form.host = ''
    form.remotePort = ''
    nextTick(() => dialogEl.value?.focus())
  }
)

// Switching local/remote/dynamic changes which fields are validated, so a
// "bad port" from the previous mode is stale — drop it.
watch(
  () => form.mode,
  () => {
    err.value = ''
  }
)

function ruleText(m: ForwardMode, lp: number, host: string, rp: number): string {
  if (m === 'dynamic') return `SOCKS 127.0.0.1:${lp}`
  return `${lp} → ${host || '127.0.0.1'}:${rp}`
}

async function add(): Promise<void> {
  const lp = Number(form.localPort)
  const rp = Number(form.remotePort)
  if (!Number.isInteger(lp) || lp < 1 || lp > 65535) {
    err.value = t('fw.badPort')
    return
  }
  if (form.mode !== 'dynamic' && (!Number.isInteger(rp) || rp < 1 || rp > 65535)) {
    err.value = t('fw.badPort')
    return
  }
  err.value = ''
  if (busy.value) return
  busy.value = true
  try {
    const r = await store.addForward({
      mode: form.mode,
      localPort: lp,
      remoteHost: form.host.trim() || '127.0.0.1',
      remotePort: form.mode === 'dynamic' ? 0 : rp
    })
    if (!r.ok) {
      // Dialog dismissible; keep inline err and toast so a bind failure is not
      // lost when the user closes it straight away.
      const msg = mainErrorOr(r.error, 'fw.fail', t)
      err.value = msg
      toast(msg, 'error')
    } else {
      form.localPort = ''
      form.remotePort = ''
    }
  } finally {
    busy.value = false
  }
}

// Enter in any of the form's text fields adds the rule, like the forwards page.
// Bound plainly (no `.prevent`) so an IME candidate key is never cancelled.
function submitOnEnter(e: KeyboardEvent): void {
  if (isImeKey(e)) return
  e.preventDefault()
  if (busy.value) return
  void add()
}

async function remove(row: ForwardRow): Promise<void> {
  if (removing.value) return
  const g = group.value
  if (!g) return
  const f = row.rule
  const mode = f.mode ?? 'local'
  // Same destructive action as the forwards page, which confirms first.
  const label = ruleText(mode, f.localPort, f.remoteHost, f.remotePort)
  if (!(await confirm(t('fwp.removeConfirm', { rule: label }), { danger: true, confirmText: t('fw.remove') }))) return
  removing.value = true
  try {
    // Saved rules run on every connected pane of the host; a temporary rule
    // may have been cloned into several panes, so remove it from every pane
    // that still carries it.
    const targets = row.saved
      ? (g.panes ?? (g.pane ? [g.pane] : []))
      : (row.panes ?? (row.pane ? [row.pane] : []))
    // Remove even when `running` is false: a failed bind still leaves a
    // temporary rule in pane.params.portForwards (or a stale failed marker).
    for (const pane of targets) {
      if (!pane?.sshSessionId) continue
      const r = await store.removeForwardFrom(pane, f.mode, f.localPort)
      if (!r.ok) {
        toast(mainErrorOr(r.error, 'fw.removeFail', t), 'error')
        return
      }
    }
    // Saved rules also need to leave the host profile, otherwise the next
    // connect opens the rule again.
    if (row.saved && g.host) {
      const host = store.hosts.find((h) => h.id === g.host!.id)
      if (host) {
        const left = (host.portForwards ?? []).filter((x) => forwardKey(x) !== forwardKey(f))
        await store.saveHost({ ...host, portForwards: left.length ? left : undefined })
      }
    }
  } catch (e) {
    toast(ipcReason(e) || String(e), 'error')
  } finally {
    removing.value = false
  }
}
</script>

<template>
  <div v-if="store.forwardOpen" class="fw-overlay" @mousedown.self="store.toggleForwards(false)">
    <div ref="dialogEl" role="dialog" aria-modal="true" :aria-label="t('fw.title')" tabindex="-1" class="fw-dialog" @keydown.esc="store.toggleForwards(false)">
      <div class="fw-head">
        <Icon name="split" :size="15" />
        <span class="fw-title">{{ t('fw.title') }}</span>
        <button class="fw-x" :title="t('fileDiff.close')" :aria-label="t('fileDiff.close')" @click="store.toggleForwards(false)"><Icon name="close" :size="14" /></button>
      </div>
      <div class="fw-body">
        <p v-if="!list.length" class="fw-empty">{{ t('fw.empty') }}</p>
        <div v-for="(row, i) in list" :key="i" class="fw-row">
          <span class="fw-mode">{{ modeLabel(row.rule.mode) }}</span>
          <span class="fw-rule" :title="ruleText(row.rule.mode ?? 'local', row.rule.localPort!, row.rule.remoteHost || '127.0.0.1', row.rule.remotePort!)">{{ ruleText(row.rule.mode ?? 'local', row.rule.localPort!, row.rule.remoteHost || '127.0.0.1', row.rule.remotePort!) }}</span>
          <button class="fw-del" :title="t('fw.remove')" :aria-label="t('fw.remove')" :disabled="removing" @click="void remove(row)"><Icon name="close" :size="13" /></button>
        </div>
        <div class="fw-form">
          <select v-model="form.mode" class="fw-in">
            <option value="local">{{ t('status.fwLocal') }}</option>
            <option value="remote">{{ t('status.fwRemote') }}</option>
            <option value="dynamic">{{ t('status.fwDynamic') }}</option>
          </select>
          <input v-model="form.localPort" class="fw-in port" :placeholder="t('fw.localPort')" spellcheck="false" @keydown.enter="submitOnEnter" />
          <input v-if="form.mode !== 'dynamic'" v-model="form.host" class="fw-in grow" :placeholder="t('fw.remoteHost')" spellcheck="false" @keydown.enter="submitOnEnter" />
          <input v-if="form.mode !== 'dynamic'" v-model="form.remotePort" class="fw-in port" :placeholder="t('fw.remotePort')" spellcheck="false" @keydown.enter="submitOnEnter" />
          <button class="fw-add" :disabled="busy" @click="add">{{ t('fw.add') }}</button>
        </div>
        <p v-if="err" class="fw-err">{{ err }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.fw-overlay {
  position: fixed;
  inset: 0;
  z-index: 118;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
}
.fw-dialog {
  width: min(460px, 92vw);
  max-height: 72vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow);
  overflow: hidden;
}
.fw-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}
.fw-title {
  font-weight: 600;
  font-size: 13px;
}
.fw-x {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 5px;
  background: none;
  border: none;
  color: var(--text-faint);
  cursor: pointer;
}
.fw-x:hover {
  color: var(--text);
  background: var(--bg-elev-2);
}
.fw-body {
  padding: 12px 14px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fw-empty {
  color: var(--text-faint);
  font-size: 12px;
  margin: 4px 0;
}
.fw-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.fw-mode {
  flex: none;
  padding: 1px 7px;
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border-radius: 4px;
}
.fw-rule {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.fw-del {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 5px;
  background: none;
  border: none;
  color: var(--text-faint);
  cursor: pointer;
}
.fw-del:hover:not(:disabled) {
  color: var(--danger);
  background: var(--bg-elev-2);
}
.fw-form {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
.fw-in {
  flex: 0 1 auto;
  min-width: 0;
  padding: 6px 8px;
  background: var(--bg-elev-2);
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  color: var(--text);
  font-size: 12px;
}
/* The mode drop-down must not shrink below its label (the flex row squeezed it). */
select.fw-in {
  flex: none;
  min-width: 104px;
}
/* Ports are short; give the hostname the room instead of three equal boxes. */
.fw-in.port {
  flex: 0 0 64px;
  width: 64px;
}
.fw-in:focus {
  outline: none;
  border-color: var(--accent);
}
.fw-in.grow {
  flex: 1 1 80px;
  min-width: 80px;
}
.fw-add {
  flex: none;
  padding: 6px 12px;
  border: none;
  border-radius: 6px;
  background: var(--accent);
  color: var(--accent-contrast);
  font-size: 12px;
  cursor: pointer;
}
.fw-add:disabled {
  opacity: 0.5;
}
.fw-del:disabled {
  opacity: 0.5;
  cursor: default;
}
.fw-err {
  color: var(--danger);
  font-size: 11.5px;
  margin: 0;
}

/* C3: mono chrome, flat shapes (tokens already carry the radii). */
.fw-dialog {
  font-family: var(--font-chrome);
}
.fw-title {
  font-family: var(--font-chrome);
  font-weight: 700;
}
</style>
