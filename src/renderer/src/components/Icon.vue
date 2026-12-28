<script lang="ts">
import { ref } from 'vue'

// Crisp at any screen: the box and the stroke are whole DEVICE pixels, not whole CSS pixels. At 120 %
// zoom on a 150 % display one CSS pixel is 1.8 device pixels, so a "round" CSS size still lands between
// pixels and every line is smeared over two. `devicePixelRatio` already holds the page zoom; it is read
// again when the window or the zoom changes (both resize the page).
//
// Module scope, not <script setup>: this used to run once per mounted Icon and never removed its
// listeners, leaking a resize handler and a re-arming matchMedia closure for every icon ever shown.
const dprTick = ref(0)
if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => {
    dprTick.value++
  })
  // Dragged to a screen with another scale: the ratio changes without a resize.
  const watchRatio = (): void => {
    window
      .matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
      ?.addEventListener(
        'change',
        () => {
          dprTick.value++
          watchRatio()
        },
        { once: true }
      )
  }
  watchRatio()
}
</script>
<script setup lang="ts">
import { computed } from 'vue'
import { snapIcon } from '../lib/iconSnap'
/**
 * Unified thin-line icon set (feather-style: 24×24, currentColor stroke,
 * round caps/joins) for a consistent, refined look.
 */
const props = withDefaults(defineProps<{ name: string; size?: number; ink?: number; weight?: number }>(), { size: 16, ink: 0, weight: 0 })

// Ink extent (width, height) of each glyph in its 24-unit grid, measured from the paths. Two icons
// at the same box size are not the same size to the eye (a settings glyph spans 22 units, a plus 14):
// `ink` asks for the glyph itself to be that many px wide, whichever icon it is.
const EXT: Record<string, [number, number]> = {'host-add':[20, 17], plus:[14, 14], minus:[14, 0], list:[17, 12], forward:[16, 16], monitor:[18, 16], focus:[19, 16], image:[16, 16], 'file-text':[16, 20], database:[16, 18], 'arrow-left':[14, 12], sort:[18, 16], sidebar:[18, 18], layers:[20, 18], tag:[18.2, 18.2], close:[12, 12], keyboard:[20, 14], moon:[18, 18], folder:[20, 18], 'folder-open':[20, 17], 'folder-up':[20, 18], 'folder-plus':[20, 18], zip:[16, 19], archive:[16, 16], file:[16, 20], home:[18, 18], refresh:[18, 18], upload:[18, 18], download:[18, 18], 'arrow-up':[14, 14], 'arrow-down':[14, 14], sync:[22, 20], search:[18, 18], edit:[18, 17.1], terminal:[16, 14], 'arrow-right':[14, 12], 'chevron-up':[12, 6], 'chevron-down':[12, 6], 'chevron-right':[6, 12], server:[18, 16], code:[20, 12], sun:[20, 20], settings:[22, 18], eye:[20, 14], 'corner-down-right':[16, 16], 'alert-triangle':[20.9, 18.1], 'more-horizontal':[14, 0], clock:[20, 20], split:[18, 16], rows:[18, 16], shield:[16, 20], book:[16, 20], zap:[18, 20], check:[16, 11], auto:[16.4, 16.4], 'check-all':[15.8, 14], info:[2, 8], copy:[16, 18], trash:[18, 20], lock:[16, 19], unlock:[16, 19.1], play:[12, 14], pause:[8, 14], send:[20, 20], layout:[18, 18], columns:[18, 18], grid:[16, 16], 'wifi-off':[22, 22], diff:[16, 16]}

const P: Record<string, string> = {
  plus: 'M12 5v14 M5 12h14',
  minus: 'M5 12h14',
  list: 'M9 6h12 M9 12h12 M9 18h12 M4 6h.01 M4 12h.01 M4 18h.01',
  // Port forwarding: traffic going out one way, back the other.
  forward: 'M4 8h14 M14 4l4 4-4 4 M20 16H6 M10 12l-4 4 4 4',
  monitor: 'M4.5 4h15A1.5 1.5 0 0 1 21 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 14.5v-9A1.5 1.5 0 0 1 4.5 4z M8.5 20h7 M12 16v4',
  // 专注模式: the window, its sidebar fading out (dashed), only the prompt left.
  focus: 'M6 4h12a3.5 3.5 0 0 1 3.5 3.5v9a3.5 3.5 0 0 1-3.5 3.5H6a3.5 3.5 0 0 1-3.5-3.5v-9A3.5 3.5 0 0 1 6 4z M8 5.8v1 M8 9.5v1 M8 13.2v1 M8 16.9v1 M11 9l3 3-3 3 M15.5 15h3',
  image: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z M8.5 10.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M20 15l-5-5L5 20',
  'file-text': 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h5',
  database: 'M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3z M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  'arrow-left': 'M19 12H5 M11 18l-6-6 6-6',
  sort: 'M7 4v16 M3 16l4 4 4-4 M17 20V4 M13 8l4-4 4 4',
  sidebar: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M9 3v18',
  layers: 'M12 3 2 8l10 5 10-5z M2 16l10 5 10-5 M2 12l10 5 10-5',
  tag: 'M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z|M7.5 7.5h.01',
  close: 'M18 6 6 18 M6 6l12 12',
  keyboard:
    'M20 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2z M6 9h.01 M10 9h.01 M14 9h.01 M18 9h.01 M6 13h.01 M18 13h.01 M9.5 13h5',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  'folder-open': 'M6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2',
  'folder-up': 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z|M12 17.5V12 M9.6 14 12 11.5 14.4 14',
  // A server with a plus: "add a host" (the tab bar's plain plus is "new tab"; the two must not look alike).
  'host-add': 'M4 3h12a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z|M4 14h8a2 2 0 0 1 2 2v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1a2 2 0 0 1 2-2z|M19 14v6 M16 17h6',
  'folder-plus': 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z|M12 10v6 M9 13h6',
  zip: 'M10 2h4l1 2h3a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4z|M12 2v2 M12 4v2 M12 6v2 M12 8v2 M9 13h6 M10 17h4',
  archive: 'M4 5h16v3H4z M6 8v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8 M10 12h4',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6',
  home: 'M3 10.2 12 3l9 7.2 M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5 M10 21v-6h4v6',
  refresh: 'M21 4v6h-6 M20.49 15A9 9 0 1 1 18.36 5.64L21 8',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M17 8l-5-5-5 5 M12 3v12',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  'arrow-up': 'M12 19V5 M5 12l7-7 7 7',
  'arrow-down': 'M12 5v14 M5 12l7 7 7-7',
  sync: 'M17 2l4 4-4 4 M21 6H8 M3 22l-4-4 4-4 M0 18h13 M16 8v8 M8 8v8',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.3-4.3',
  edit: 'M12 20h9 M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
  terminal: 'M4 17l6-6-6-6 M12 19h8',
  'arrow-right': 'M5 12h14 M13 6l6 6-6 6',
  'chevron-up': 'M18 15l-6-6-6 6',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevron-right': 'M9 6l6 6-6 6',
  server:
    'M4 4h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z M4 13h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z M7 7.5h.01 M7 16.5h.01',
  code: 'M8 6l-6 6 6 6 M16 6l6 6-6 6',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4',
  settings: 'M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3 M1 14h6 M9 8h6 M17 16h6',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z|M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  'corner-down-right': 'M15 10l5 5-5 5 M4 4v7a4 4 0 0 0 4 4h12',
  'alert-triangle':
    'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z|M12 9v4|M12 17h.01',
  'more-horizontal': 'M5 12h.01|M12 12h.01|M19 12h.01',
  clock: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0|M12 6.5V12l4 2',
  split:
    'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z|M12 4v16',
  rows: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z|M4 12h16',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  book: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20 M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
  zap: 'M13 2 3 14h9l-1 8 10-12h-9l1-8z',
  check: 'M20 6 9 17l-5-5',
  // 跟随系统:和安卓 XIcons.Auto 同一个图形 —— 圆圈,左半边实心(一半亮一半暗)。
  auto: 'M20.2 12A8.2 8.2 0 1 1 3.8 12 8.2 8.2 0 1 1 20.2 12|F M12 3.8A8.2 8.2 0 0 0 12 20.2Z',
  'check-all': 'M18 7a7 7 0 1 0 1.5 8 M14.5 12 11 15.5 8 12.5 M22 6l-8.2 8.2',
  info: 'M12 8h.01 M11 12h1v4h1',
  copy: 'M9 9h10v12H9z M6 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v2',
  trash: 'M3 6h18 M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6 M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2 M10 11v6 M14 11v6',
  lock: 'M5 11h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z M8 11V7a4 4 0 0 1 8 0v4 M12 15v3',
  unlock: 'M5 11h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z M8 11V7a4 4 0 0 1 7.9-1 M12 15v3',
  play: 'M7 5l12 7-12 7z',
  pause: 'M8 5v14 M16 5v14',
   send: 'M22 2 11 13 M22 2 15 22 11 13 2 9z',
   layout: 'M3 4a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z M3 9h18 M9 21V9',
  columns: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M12 3v18',
   grid: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
    'wifi-off':
      'M1 1l22 22 M16.72 11.06 19 12.55 M5 12.55a10.94 10.94 0 0 1 5.17-2.39 M10.71 5.05 22.58 9 M1.42 9a15.91 15.91 0 0 1 4.7-2.88 M8.53 16.11a6 6 0 0 1 6.95 0 M12 20h.01',
    diff: 'M4 4h7v16H4z M13 4h7v16h-7z|M7 9h1 M7 13h1 M16 9h1 M16 13h1 M16 17h1'
}

const dpr = (): number => {
  void dprTick.value
  return (typeof window !== 'undefined' && window.devicePixelRatio) || 1
}

/** The box asked for, in CSS px: as given, or the one that makes the glyph `ink` px across. */
const wanted = computed(() => {
  if (!props.ink) return props.size
  const e = EXT[props.name]
  return e ? (props.ink * 24) / Math.max(e[0], e[1], 1) : props.size
})
const snapped = computed(() => snapIcon(wanted.value, props.weight || (1.7 * wanted.value) / 24, dpr()))
/** Box in CSS px: a whole number of device pixels. */
const box = computed(() => snapped.value.boxCss)
/** Stroke in grid units: a whole number of device pixels. */
const strokeW = computed(() => snapped.value.strokeUnits)
</script>

<template>
  <svg
    :width="box"
    :height="box"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="strokeW"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <!-- A segment starting with "F " is a solid fill instead of a stroke. -->
    <template v-for="(d, i) in (P[name] || '').split('|')" :key="i">
      <path v-if="d.startsWith('F ')" :d="d.slice(2)" fill="currentColor" stroke="none" />
      <path v-else :d="d" />
    </template>
  </svg>
</template>
