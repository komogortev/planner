// The Commitments widget's list: every open Task once, soonest first. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { commitmentGroups, type Task } from '../tasks'

const TODAY = '2026-12-23'
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, text: id, sourceEntryIds: [], due: null, state: 'open', followUpOn: null, by: 'owner', editedAt: '2026-12-01T00:00:00.000Z', runId: null,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...over,
})
const ids = (rows: Task[]) => commitmentGroups(rows, TODAY).map((g) => [g.id, g.tasks.map((t) => t.id)])

describe('commitmentGroups', () => {
  it('groups by distance and sorts by date, across the year end', () => {
    expect(ids([
      task('jan', { due: '2027-01-15' }), task('none'), task('edge', { due: '2026-12-30' }), task('past-edge', { due: '2026-12-31' }),
      task('tomorrow', { due: '2026-12-24' }), task('today', { due: TODAY }), task('late', { due: '2026-11-25' }),
    ])).toEqual([['overdue', ['late']], ['today', ['today']], ['week', ['tomorrow', 'edge']], ['later', ['past-edge', 'jan']], ['undated', ['none']]])
  })

  it('leaves out done and dropped Tasks, and groups with nothing in them', () => {
    expect(ids([task('a', { state: 'done', due: TODAY }), task('b', { state: 'dropped' }), task('c')])).toEqual([['undated', ['c']]])
    expect(ids([])).toEqual([])
  })

  it('a carry dates a Task with no deadline, and never hides a deadline that has passed', () => {
    expect(ids([task('carried', { followUpOn: '2026-12-26' }), task('slipped', { due: '2026-12-20', followUpOn: '2026-12-24' })]))
      .toEqual([['overdue', ['slipped']], ['week', ['carried']]])
  })

  it('a carry day that has passed is for today, not overdue: only a deadline can be overdue', () => {
    expect(ids([task('old-carry', { followUpOn: '2026-12-20' }), task('old-due', { due: '2026-12-20' })])).toEqual([['overdue', ['old-due']], ['today', ['old-carry']]])
  })

  it('same date: creation, then id; the input is not reordered', () => {
    const rows = [task('b', { due: TODAY }), task('a', { due: TODAY }), task('first', { due: TODAY, createdAt: '2026-11-01T00:00:00.000Z' })]
    expect(ids(rows)).toEqual([['today', ['first', 'a', 'b']]])
    expect(rows.map((t) => t.id)).toEqual(['b', 'a', 'first'])
  })
})
