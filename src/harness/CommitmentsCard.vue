<script setup lang="ts">
import CardMenu from '@/widgets/CardMenu.vue'
import { cardTint } from '@/widgets/tints'
import { useWidgets } from '@/widgets/useWidgets'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { commitmentDate, commitmentGroups, taskLabel, type CommitmentGroupId, type Task } from '@/domain/tasks'
import { syncSoon } from '@/sync'
import { setTaskState2 } from './loop2'
import type { Loop2 } from './useLoop2'

// Commitments (owner, 2026-12-23: "see and consult with them on the go"): every open Task, soonest first, read from the
// device, so it works offline and needs no model call. Today answers "what now"; this answers "what have I promised, and by
// when". It is a list to consult: a tap on a row shows its whole text and one action, Done (with Undo). Text, carries and
// drops stay on Today.
const props = defineProps<{ loop: Loop2 }>()
const { tintOf } = useWidgets()
const NAMES: Record<CommitmentGroupId, string> = { overdue: 'Overdue', today: 'Today', week: 'Next 7 days', later: 'Later', undated: 'No date' }
const COLLAPSED_LINES = 5
const expanded = ref(false)
const day = computed(() => props.loop.day.value.day)
const groups = computed(() => commitmentGroups(props.loop.data.value.tasks, day.value))
const total = computed(() => groups.value.reduce((n, g) => n + g.tasks.length, 0))
/** Folded: the soonest few lines, still under their group names. */
const shown = computed(() => {
  if (expanded.value) return groups.value
  let left = COLLAPSED_LINES
  return groups.value
    .map((g) => {
      const tasks = g.tasks.slice(0, left)
      left -= tasks.length
      return { ...g, tasks }
    })
    .filter((g) => g.tasks.length > 0)
})
const hiddenCount = computed(() => total.value - shown.value.reduce((n, g) => n + g.tasks.length, 0))

/** "Tue 29 Dec", with the year when it is not this one. The date is a calendar day, so it is formatted in UTC. */
function dateLabel(t: Task): string {
  const d = commitmentDate(t, day.value)
  if (d === null) return ''
  const year = d.slice(0, 4) === day.value.slice(0, 4) ? undefined : 'numeric'
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year, timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`))
}

const cardRoot = ref<HTMLElement | null>(null)
const activeId = ref<string | null>(null)
const onDocClick = (e: MouseEvent) => {
  if (activeId.value && cardRoot.value && !cardRoot.value.contains(e.target as Node)) activeId.value = null
}
onMounted(() => document.addEventListener('click', onDocClick))
onBeforeUnmount(() => document.removeEventListener('click', onDocClick))

const error = ref<string | null>(null)
const busy = ref(false)
const undo = ref<Task | null>(null)
async function write(t: Task, state: 'done' | 'open'): Promise<boolean> {
  if (busy.value) return false
  busy.value = true
  error.value = null
  try {
    const r = await setTaskState2(t, state, state === 'open' ? t.followUpOn : null)
    if (!r.ok) error.value = r.error
    else syncSoon()
    return r.ok
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
    return false
  } finally {
    busy.value = false
  }
}
async function done(t: Task) {
  const before = { ...t }
  if (await write(t, 'done')) {
    undo.value = before
    activeId.value = null
  }
}
async function undoLast() {
  if (undo.value && (await write(undo.value, 'open'))) undo.value = null
}
</script>

<template>
  <section ref="cardRoot" class="card commitments" v-bind="cardTint(tintOf('system-commitments'))" data-test="commitments-card" aria-label="Commitments">
    <header class="flex items-center justify-between gap-2">
      <h3 class="font-semibold">Commitments <span class="sub" data-test="commitments-count">{{ total }}</span></h3>
      <CardMenu widget-id="system-commitments" label="Commitments options" />
    </header>
    <div v-for="g in shown" :key="g.id" :data-test="`commitments-${g.id}`">
      <h4 class="group" :class="{ late: g.id === 'overdue' }">{{ NAMES[g.id] }}</h4>
      <ul>
        <li v-for="t in g.tasks" :key="t.id" class="row" data-test="commitment">
          <button type="button" class="text" :aria-expanded="activeId === t.id" data-test="commitment-text" @click="activeId = activeId === t.id ? null : t.id">
            <span class="body" :class="{ short: activeId !== t.id }">{{ t.text }}</span>
            <span v-if="commitmentDate(t, day)" class="date" :class="{ late: g.id === 'overdue' }">{{ dateLabel(t) }}</span>
          </button>
          <button v-if="activeId === t.id" type="button" class="btn-ghost btn-xs" aria-label="Done" title="Done" :disabled="busy" data-test="commitment-done" @click="done(t)">✓</button>
        </li>
      </ul>
    </div>
    <p v-if="!total" class="sub mt-1" data-test="commitments-empty">Nothing open. Tasks from your notes and from Today show here with their dates.</p>
    <p v-if="undo" class="sub mt-1" data-test="commitments-undo-line">
      Done: “{{ taskLabel(undo.text) }}” · <button type="button" class="link" :disabled="busy" data-test="commitments-undo" @click="undoLast">Undo</button>
    </p>
    <button v-if="hiddenCount || (expanded && total > COLLAPSED_LINES)" type="button" class="link more" :aria-expanded="expanded" data-test="commitments-more" @click="expanded = !expanded">
      {{ expanded ? 'Show less' : `+${hiddenCount} more` }}
    </button>
    <p v-if="error" class="err" role="alert" data-test="commitments-error">{{ error }}</p>
  </section>
</template>

<style scoped>
.commitments { color: var(--glass-text); }
.sub { font-size: 0.75rem; color: var(--glass-sub); font-weight: 400; }
.group { font-size: 0.75rem; font-weight: 600; color: var(--glass-sub); margin-top: 0.6rem; }
.row { display: flex; align-items: center; gap: 0.5rem; padding: 0.3rem 0; border-top: 1px solid var(--glass-edge); }
.text { flex: 1; min-width: 0; display: flex; align-items: baseline; justify-content: space-between; gap: 0.75rem; text-align: left; font-size: 0.92rem; background: none; color: inherit; padding: 0.1rem 0; }
.body { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.body.short { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.date { flex: none; font-size: 0.75rem; color: var(--glass-sub); }
.late { color: var(--glass-warn); }
.btn-xs { padding: 0.3rem 0.65rem; font-size: 0.78rem; border-radius: 0.6rem; }
.link { text-decoration: underline; color: var(--glass-text); background: none; padding: 0; }
.more { display: block; margin-top: 0.5rem; font-size: 0.8rem; }
.err { font-size: 0.75rem; color: var(--glass-err); margin-top: 0.35rem; }
</style>
