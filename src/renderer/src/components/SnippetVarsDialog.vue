<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useFocusTrap } from '../composables/focusTrap'
import { useSnippetVars } from '../composables/snippetVars'
import { useI18n } from '../lib/i18n'
import { isImeKey } from '../lib/ime'
import Icon from './Icon.vue'

const { state, submit, cancel } = useSnippetVars()
const { t } = useI18n()

// Tab must stay in the dialog: the command it sends runs in the terminal behind it.
const svEl = ref<HTMLElement>()
useFocusTrap(svEl, () => state.open)

/** The value fields, in render order. */
function inputs(): HTMLInputElement[] {
  return [...(svEl.value?.querySelectorAll<HTMLInputElement>('.sv-input') ?? [])]
}

/** Focuses the first field still empty — defaults may have filled the early
 *  ones, and landing on a filled field makes the user tab past it. Falls back
 *  to the first field when every one has a value. */
function focusFirstEmpty(): void {
  const list = inputs()
  const target = list.find((el) => !el.value.trim()) ?? list[0]
  target?.focus()
}

watch(
  () => state.open,
  (open, old) => {
    if (open && !old) nextTick(focusFirstEmpty)
  }
)
// A second prompt while the dialog is already open swaps the fields out from
// under the focus; put it back on the first empty one.
watch(
  () => state.vars,
  () => {
    if (state.open) nextTick(focusFirstEmpty)
  }
)
// A rejected submit names the field to fix: move the caret there.
watch(
  () => state.error,
  (name) => {
    if (!name) return
    nextTick(() => svEl.value?.querySelector<HTMLInputElement>('.sv-input.bad')?.focus())
  }
)

function onKey(e: KeyboardEvent): void {
  // While an IME is composing, Enter picks a candidate, not "run" — this box
  // exists precisely to type variable values (often Chinese).
  if (isImeKey(e)) return
  if (e.key === 'Enter') {
    // Let a focused button (Cancel/Close) handle its own Enter.
    if ((e.target as HTMLElement | null)?.closest('button')) return
    // The dialog owns Enter: don't let it also trigger the default action.
    e.preventDefault()
    submit()
  } else if (e.key === 'Escape') cancel()
}
</script>

<template>
  <div v-if="state.open" class="sv-backdrop" @mousedown.self="cancel">
    <section ref="svEl" class="sv" role="dialog" aria-modal="true" :aria-label="t('snip.vars')" tabindex="-1" @keydown="onKey">
      <header class="sv-head">
        <Icon name="zap" :size="16" class="sv-ico" />
        <span class="sv-title">{{ t('snip.vars') }}</span>
        <button class="sv-x" :title="t('snip.cancel')" :aria-label="t('snip.cancel')" @click="cancel"><Icon name="close" :size="15" /></button>
      </header>
      <div class="sv-body">
        <p class="sv-name">{{ state.snippet?.title }}</p>
        <label v-for="v in state.vars" :key="v.name" class="sv-field">
          <span class="sv-label">{{ v.name }}</span>
          <input
            v-model="v.value"
            class="sv-input"
            :class="{ bad: state.error === v.name }"
            :placeholder="v.name"
            @input="state.error = null"
          />
        </label>
        <p v-if="state.error" class="sv-error">{{ t('snip.varsRequired', { name: state.error }) }}</p>
      </div>
      <footer class="sv-foot">
        <button class="sv-btn ghost" @click="cancel">{{ t('snip.cancel') }}</button>
        <button class="sv-btn primary" @click="submit">{{ t('snip.run') }}</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.sv-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
}
.sv {
  width: 380px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}
.sv-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px;
  border-bottom: 1px solid var(--border);
}
.sv-ico { color: var(--accent); }
.sv-title { flex: 1; font-size: 14px; font-weight: 600; }
.sv-x {
  width: 24px; height: 24px;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; background: transparent; color: var(--text-dim); border-radius: 4px; cursor: pointer;
}
.sv-error {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}
.sv-x:hover { background: var(--bg-elev-2); color: var(--text); }
.sv-body { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.sv-name {
  margin: 0; font-size: 12px; color: var(--text-dim);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sv-field { display: flex; flex-direction: column; gap: 4px; }
.sv-label {
  font-family: var(--font-mono); font-size: 11px; color: var(--text-dim);
}
.sv-input.bad {
  border-color: var(--danger);
}
.sv-input {
  font-family: var(--font-mono); font-size: 12px;
  padding: 6px 8px; border-radius: 5px;
  border: 1px solid var(--border); background: var(--bg); color: var(--text);
}
.sv-input:focus { outline: none; border-color: var(--accent); }
.sv-foot {
  display: flex; justify-content: flex-end; gap: 8px; padding: 12px;
  border-top: 1px solid var(--border);
}
.sv-btn {
  padding: 6px 14px; border-radius: 6px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border); background: var(--bg-elev); color: var(--text);
}
.sv-btn.primary { background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }

/* C3: mono chrome, flat shapes (tokens already carry the radii). */
.sv {
  font-family: var(--font-chrome);
}
.sv-title {
  font-family: var(--font-chrome);
  font-weight: 700;
}
</style>
