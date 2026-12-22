// Eval bridge: lets an external eval harness compose and grade with the code the app ships, instead of a port of it.
//   node node_modules/vite-node/vite-node.mjs eval/bridge.ts compose < items.json > out.json
//   node node_modules/vite-node/vite-node.mjs eval/bridge.ts grade   < items.json > out.json
// stdin and stdout are one JSON list each, same length and order, so a whole suite costs one process start.
// No network, no database, no clock, no logging: everything comes in on stdin. Synthetic data only (public repo).
import { readFileSync, writeSync } from 'node:fs'
import { cleanEntry } from '@/domain/clean'
import { composeHarness2, type HarnessData2, type RunHeader2 } from '@/domain/harness2'
import { applyHarness2, parseHarnessOutput2, type Applied2 } from '@/domain/harness2Reply'
import { cleanRecord, type RecordKind } from '@/domain/records'

interface ComposeItem {
  data: HarnessData2
  opts: { runId: string; now: string; timeZone: string; language: string }
}
type ComposeOut = { errors: string[]; composed: { prompt: string; header: RunHeader2 } | null }
interface GradeItem {
  data: HarnessData2
  header: RunHeader2
  reply: string
  now: string
  timeZone: string
}
type GradeOut = { parse: { ok: true } | { ok: false; error: string }; proposed: number; applied: Applied2 | null }

/** The app's own row validators: a case the app could not hold is an error in the case, not a test of the model. */
function rowErrors(data: HarnessData2): string[] {
  const errors: string[] = []
  for (const e of data.entries) {
    const { serverVersion: _s, ...input } = e
    const r = cleanEntry(input)
    if (!r.ok) errors.push(`entry ${e.id}: ${r.errors.join('; ')}`)
  }
  const check = (kind: RecordKind, rows: { id: string }[]) => {
    for (const row of rows) {
      const r = cleanRecord(kind, { deletedAt: null, ...row })
      if (!r.ok) errors.push(`${kind} ${row.id}: ${r.errors.join('; ')}`)
    }
  }
  check('task', data.tasks)
  check('assessment', data.assessments)
  check('question', data.questions)
  check('taskProposal', data.proposals)
  check('entryState', data.states)
  return errors
}

function compose({ data, opts }: ComposeItem): ComposeOut {
  const errors = rowErrors(data)
  return { errors, composed: errors.length ? null : composeHarness2(data, opts) }
}

function grade({ data, header, reply, now, timeZone }: GradeItem): GradeOut {
  const parsed = parseHarnessOutput2(reply)
  if (!parsed.ok) return { parse: { ok: false, error: parsed.error }, proposed: 0, applied: null }
  return {
    parse: { ok: true },
    proposed: parsed.value.tasks.length + parsed.value.questions.length,
    applied: applyHarness2(parsed.value, header, data, now, timeZone),
  }
}

/** writeSync may write part of a large buffer when stdout is a pipe. */
function emit(value: unknown) {
  const buf = Buffer.from(JSON.stringify(value), 'utf8')
  for (let at = 0; at < buf.length; ) at += writeSync(1, buf, at)
}

const command = process.argv[2]
if (command !== 'compose' && command !== 'grade') throw new Error('usage: bridge.ts compose|grade < items.json')
const items: unknown = JSON.parse(readFileSync(0, 'utf8'))
if (!Array.isArray(items)) throw new Error('stdin must be a JSON list')
emit(command === 'compose' ? (items as ComposeItem[]).map(compose) : (items as GradeItem[]).map(grade))
