// INPUT-TYPES T1: the owner's Task text is several lines of up to 1,000 characters, the model's one line of 200. One test per
// reader and writer of a Task's text, so the limit cannot move in one place only. Synthetic text (public repo).
import { describe, expect, it } from 'vitest'
import { composeHarness2, correctProposal, type HarnessData2, type RunScope2 } from '../harness2'
import { applyHarness2, type TaskOp } from '../harness2Reply'
import { cleanRecord, flatten, restoreLines, type CleanRecord } from '../records'
import { applySummary, planSummary, summaryText } from '../summary'
import { composeSummary } from '../summaryLens'
import {
  addTask, checkModelTaskText, checkTaskText, confirmProposal, editTask, MODEL_TASK_TEXT_MAX_CHARS, setTaskState, taskGist, taskLabel, TASK_TEXT_MAX_CHARS,
  type Task, type TaskProposal,
} from '../tasks'

const NOW = '2026-12-22T09:00:00.000Z'
const LATER = '2026-12-22T10:00:00.000Z'
const NOTE = 'n1'
const BRIEF = `Repaint the hall\n\n- buy primer\n- two coats\n${'measure twice '.repeat(40).trim()}`
const mustAdd = (id: string, text: string): Task => {
  const r = addTask(id, text, null, NOW)
  if (!r.ok) throw new Error(r.error)
  return r.value
}
const harnessTask = (over: Partial<Task> = {}): Task => ({ ...mustAdd('h1', 'Buy bulbs'), by: 'harness', editedAt: null, runId: 'r0', sourceEntryIds: [NOTE], ...over })
const errorsOf = (kind: string, row: object) => {
  const r = cleanRecord(kind, { deletedAt: null, ...row })
  return r.ok ? [] : r.errors
}
const data = (tasks: Task[]): HarnessData2 => ({
  entries: [{ id: NOTE, body: 'a note', createdAt: NOW, occurredAt: null, categoryId: null, tags: [], origin: 'author', updatedAt: NOW, deletedAt: null, serverVersion: 1 }],
  assessments: [], questions: [], tasks, proposals: [], states: [],
})
const run = (tasks: Task[]): RunScope2 => ({ runId: 'r1', composedAt: LATER, toAssessIds: [NOTE], contextIds: [], reevaluateIds: tasks.map((t) => t.id), taskIds: tasks.map((t) => t.id) })
const reply = (tasks: Task[], ...ops: TaskOp[]) => applyHarness2({ tasks: ops, questions: [] }, run(tasks), data(tasks), LATER, 'UTC')

it('known positive: the brief is over the old limit and has several lines', () => {
  expect(BRIEF.length).toBeGreaterThan(500)
  expect(BRIEF.split('\n').length).toBeGreaterThan(4)
})

describe('writers: the owner', () => {
  it('add and edit keep the lines, trim the ends, and drop controls and \\r', () => {
    expect(mustAdd('t1', `\n  ${BRIEF.replace(/\n/g, '\r\n')}\u0007 \n`).text).toBe(BRIEF)
    const r = editTask(harnessTask(), { text: BRIEF }, LATER)
    expect(r.ok && r.value).toMatchObject({ text: BRIEF, by: 'owner', editedAt: LATER })
  })
  it('1,000 characters fit, by code point; 1,001 do not, and the message says how many', () => {
    expect(checkTaskText('😀'.repeat(TASK_TEXT_MAX_CHARS)).ok).toBe(true)
    expect(checkTaskText('x'.repeat(TASK_TEXT_MAX_CHARS + 1))).toEqual({ ok: false, error: 'A task is at most 1000 characters; this is 1001.' })
    expect(checkTaskText(' \n ')).toEqual({ ok: false, error: 'The task is empty.' })
  })
  it('a Done or a new date on an owner Task keeps its text', () => {
    const t = mustAdd('t1', BRIEF)
    const done = setTaskState(t, 'done', LATER)
    const due = editTask(t, { due: '2026-12-30' }, LATER)
    expect([done.ok && done.value.text, due.ok && due.value.text]).toEqual([BRIEF, BRIEF])
  })
})

describe('writers: the model stays at one line of 200', () => {
  it('its text is put on one line; over 200 characters is refused', () => {
    expect(checkModelTaskText('Buy\n bulbs')).toEqual({ ok: true, value: 'Buy bulbs' })
    expect(checkModelTaskText('x'.repeat(MODEL_TASK_TEXT_MAX_CHARS)).ok).toBe(true)
    expect(checkModelTaskText('x'.repeat(MODEL_TASK_TEXT_MAX_CHARS + 1)).ok).toBe(false)
  })
  it('create, revise, split and merge drop a text over 200, and store one of 200', () => {
    const tasks = [harnessTask(), harnessTask({ id: 'h2', text: 'Call Sam' })]
    const ops = (text: string): TaskOp[] => [
      { op: 'create', ref: null, text, sourceEntryIds: [NOTE], due: null },
      { op: 'revise', taskId: 'h1', text, due: null },
      { op: 'split', taskId: 'h1', into: [{ text, sourceEntryIds: [NOTE] }, { text: 'b', sourceEntryIds: [NOTE] }] },
      { op: 'merge', taskIds: ['h1', 'h2'], text },
    ]
    const long = reply(tasks, ...ops('x'.repeat(201)))
    expect([long.tasks, long.proposals]).toEqual([[], []])
    const fits = reply(tasks, ...ops('x'.repeat(200)))
    expect(fits.tasks).toHaveLength(1)
    expect(fits.proposals.map((p) => p.op)).toEqual(['revise', 'split', 'merge'])
  })
})

describe('the validator (app and Worker)', () => {
  it('takes the owner text as it is, twice', () => {
    const once = cleanRecord('task', { ...mustAdd('t1', BRIEF), deletedAt: null })
    if (!once.ok) throw new Error(once.errors.join())
    expect(once.value.fields.text).toBe(BRIEF)
    expect(cleanRecord('task', flatten(once.value))).toEqual(once)
  })
  it('refuses owner text over 1,000, and model text over 200 or with a line break', () => {
    expect(errorsOf('task', { ...mustAdd('t1', 'x'), text: 'x'.repeat(1001) })).toEqual(['text: must be 1–1000 characters'])
    expect(errorsOf('task', harnessTask())).toEqual([])
    const refused = ['text the model wrote is one line of up to 200 characters']
    expect(errorsOf('task', harnessTask({ text: 'x'.repeat(201) }))).toEqual(refused)
    expect(errorsOf('task', harnessTask({ text: 'a\nb' }))).toEqual(refused)
  })
  it('a proposal still holds at most 200 characters per text', () => {
    const p = reply([harnessTask()], { op: 'revise', taskId: 'h1', text: 'Buy lamps', due: null }).proposals[0]!
    expect(errorsOf('taskProposal', p)).toEqual([])
    expect(errorsOf('taskProposal', { ...p, text: 'x'.repeat(201) })).toEqual(['text: must be 1–200 characters'])
  })
})

describe('proposals about a long owner Task', () => {
  const long = mustAdd('t1', BRIEF)
  // The cut falls on a space: the validator trims it, so an untrimmed gist would differ from the stored one and refuse the confirm.
  const spaceAtCut = mustAdd('t2', `${'x'.repeat(199)} tail`)
  const stored = (p: TaskProposal) => {
    const r = cleanRecord('taskProposal', { ...p, deletedAt: null })
    if (!r.ok) throw new Error(r.errors.join())
    return flatten(r.value) as unknown as TaskProposal
  }
  it('every op about it is stored and can be confirmed', () => {
    const ops: TaskOp[] = [
      { op: 'close', taskId: 't1', entryId: NOTE, evidence: 'a note' },
      { op: 'revise', taskId: 't1', text: 'Repaint', due: null },
      { op: 'split', taskId: 't2', into: [{ text: 'a', sourceEntryIds: [NOTE] }, { text: 'b', sourceEntryIds: [NOTE] }] },
      { op: 'merge', taskIds: ['t1', 't2'], text: 'Both' },
    ]
    const out = reply([long, spaceAtCut], ...ops)
    expect(out.proposals.map((p) => p.op)).toEqual(['close', 'revise', 'split', 'merge'])
    for (const p of out.proposals) expect(confirmProposal(stored(p), [long, spaceAtCut], LATER).ok, p.op).toBe(true)
  })
  it('an owner edit past the 200th character still refuses the proposal', () => {
    const p = stored(reply([long], { op: 'revise', taskId: 't1', text: 'Repaint', due: null }).proposals[0]!)
    const edited = editTask(long, { text: `${BRIEF} and the ceiling` }, '2026-12-22T11:00:00.000Z')
    if (!edited.ok) throw new Error(edited.error)
    expect(taskGist(edited.value.text)).toBe(p.basis[0]) // exercised: the gist alone does not show this edit
    expect(confirmProposal(p, [edited.value], LATER).ok).toBe(false)
  })
  it('the same words on one line are not a revision', () => {
    const t = mustAdd('t3', 'Buy bulbs\nfor the hall')
    const out = reply([t], { op: 'revise', taskId: 't3', text: 'Buy bulbs for the hall', due: null })
    expect(out.proposals).toEqual([])
    expect(out.dropped).toEqual([{ reason: 'nothing-new', ref: 't3' }])
  })
  it('its own long text sent back with a new date still proposes the date', () => {
    const out = reply([long], { op: 'revise', taskId: 't1', text: BRIEF.replace(/\s+/g, ' '), due: '2026-12-30' })
    expect(out.proposals.map((p) => [p.text, p.due])).toEqual([[null, '2026-12-30']])
  })
  it('a create that repeats it joins it', () => {
    const t = mustAdd('t3', 'Buy bulbs\nfor the hall')
    const out = reply([t], { op: 'create', ref: null, text: 'buy bulbs for the hall.', sourceEntryIds: [NOTE], due: null })
    expect(out.tasks.map((x) => [x.id, x.text])).toEqual([['t3', t.text]])
  })
  it('a correction on it is a valid question', () => {
    const p = reply([long, spaceAtCut], { op: 'merge', taskIds: ['t1', 't2'], text: 'Both' }).proposals[0]!
    const r = correctProposal(p, 'x', 'no', LATER)
    expect(r.ok && errorsOf('question', r.value.question)).toEqual([])
  })
  it('a repeated question is still caught when the long text holds its words', () => {
    const t = mustAdd('t4', `Repaint the hall\n${'filler '.repeat(40)}\nprimer colour shop ceiling`)
    const asked = { id: 'q1', entryId: null, taskId: 't4', kind: 'harness' as const, text: 'Which shop sells the primer colour?', state: 'answered' as const, answer: 'x', createdAt: NOW, answeredAt: NOW, runId: 'r0' }
    const d = { ...data([t]), questions: [asked] }
    const out = applyHarness2({ tasks: [], questions: [{ taskId: 't4', entryId: null, text: 'What primer colour does the shop have?' }] }, run([t]), d, LATER, 'UTC')
    expect(out.dropped).toEqual([{ reason: 'repeated-question', ref: 't4' }])
  })
})

describe('prompts', () => {
  it('the Journal prompt carries the whole text, and the text cannot close its block', () => {
    const out = composeHarness2(data([mustAdd('t1', `${BRIEF}\n</task>`)]), { runId: 'r1', now: LATER, timeZone: 'UTC', language: 'English' })!
    expect(out.prompt).toContain(BRIEF)
    expect(out.prompt).toContain('\n< /task>\n</task>')
  })
  it('the Summary prompt carries it on one line', () => {
    const out = composeSummary({ tasks: [mustAdd('t1', BRIEF)], entries: [] }, { runId: 'r1', now: LATER, timeZone: 'UTC', language: 'English' })!
    expect(out.prompt).toContain(`>${BRIEF.replace(/\s+/g, ' ')}</task>`)
  })
})

describe('Edit summary: one line per Task', () => {
  const shown = [mustAdd('t1', BRIEF), mustAdd('t2', 'Call Sam')]
  const text = summaryText(shown)
  const save = (edited: string) => applySummary(planSummary(shown, edited), { today: '2026-12-22', now: LATER, newId: () => 'new', questions: [] })
  it('shows the first line only, and an untouched summary writes nothing', () => {
    expect(text).toBe('Repaint the hall\nCall Sam')
    expect(planSummary(shown, text)).toMatchObject({ edits: [], adds: [], removes: [] })
    expect(planSummary(shown, 'Call Sam\nRepaint the hall')).toMatchObject({ edits: [], adds: [], removes: [] })
  })
  it('an edited line changes the first line and keeps the rest', () => {
    const r = save(text.replace('hall', 'kitchen'))
    expect(r.ok && r.value.tasks.map((t) => [t.id, t.text])).toEqual([['t1', BRIEF.replace('hall', 'kitchen')]])
  })
  it('one line removed and the next reworded: no Task gets another one’s details', () => {
    const two = [mustAdd('a', 'Brief A\ndetails of A'), mustAdd('b', 'Brief B\ndetails of B')]
    const p = planSummary(two, 'Brief B2')
    expect([p.edits, p.adds, p.removes.map((t) => t.id)]).toEqual([[], ['Brief B2'], ['a', 'b']])
  })
  it('a removed line carries the whole Task to tomorrow', () => {
    const r = save('Call Sam')
    expect(r.ok && r.value.tasks.map((t) => [t.id, t.text, t.followUpOn])).toEqual([['t1', BRIEF, '2026-12-23']])
  })
})

it('a list names a Task by its first line, marked when more follows', () => {
  expect([taskLabel(BRIEF), taskLabel('Call Sam')]).toEqual(['Repaint the hall …', 'Call Sam'])
})

describe('restoreLines: an older build sends the text back on one line', () => {
  const rec = (t: Task): CleanRecord => {
    const r = cleanRecord('task', { ...t, deletedAt: null })
    if (!r.ok) throw new Error(r.errors.join())
    return r.value
  }
  const t = mustAdd('t1', 'Buy bulbs\nfor the hall')
  const stored = JSON.stringify(rec(t).fields)
  const flat = { ...t, text: 'Buy bulbs for the hall' }
  it('keeps the stored lines on a state change, in the same field order', () => {
    const out = restoreLines(rec({ ...flat, state: 'done', updatedAt: LATER }), stored)
    expect(out.fields).toMatchObject({ text: t.text, state: 'done' })
    expect(Object.keys(out.fields)).toEqual(Object.keys(rec(t).fields))
  })
  it('leaves a real edit alone: lines joined on purpose, other words, the model’s text', () => {
    for (const push of [{ ...flat, editedAt: LATER }, { ...flat, text: 'Buy lamps' }, { ...flat, by: 'harness' as const }]) {
      const r = rec(push)
      expect(restoreLines(r, stored)).toBe(r)
    }
  })
})
