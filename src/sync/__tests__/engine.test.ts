import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { beforeEach, describe, expect, it } from 'vitest'
import { PlannerDb } from '@/db'
import { captureEntry } from '@/capture/capture'
import { createCycleLock } from '../lock'
import { fakeLocks } from './fakeLocks'
import { type EngineDeps, backoffDelay, BACKOFF_MAX_MS, coalesce, PULL_PAGE, PUSH_BATCH_BYTES, PUSH_BATCH_MAX, REPULL, SyncEngine, takeBatch } from '../engine'
import { projectWidgetRow } from '@/widgets/projects'
import { FakeServer } from './fakeServer'

let n = 0
type Device = { db: PlannerDb; engine: SyncEngine; token: { v: string | null }; clock: { t: number }; online: { v: boolean } }

function device(server: FakeServer, token: string | null = 'tok-a'): Device {
  const db = new PlannerDb(`device-${++n}`)
  const state = { v: token }
  const clock = { t: 1_000_000 }
  const online = { v: true }
  const engine = new SyncEngine({
    db, fetch: server.fetch as typeof fetch, apiUrl: 'https://api.test', token: () => state.v, now: () => clock.t, online: () => online.v, yieldNow: async () => {},
  })
  return { db, engine, token: state, clock, online }
}

let server: FakeServer
beforeEach(() => { server = new FakeServer() })

const bodies = async (d: Device) => (await d.db.entries.orderBy('createdAt').toArray()).map((e) => e.body)

describe('push', () => {
  // Known positive: the push really transfers something, so "outbox empty afterwards" cannot pass on an empty run.
  it('sends a captured entry, clears its outbox row, records the server version', async () => {
    const a = device(server)
    const r = await captureEntry('hello', a.db)
    expect(r.ok).toBe(true)
    expect(await a.db.outbox.count()).toBe(1)
    await a.engine.run()
    expect(server.rows.size).toBe(1)
    expect(await a.db.outbox.count()).toBe(0)
    expect((await a.db.entries.toArray())[0]!.serverVersion).toBe(1)
    expect(a.engine.state.phase).toBe('idle')
    expect(a.engine.state.lastSyncedAt).not.toBeNull()
  })

  it('a replayed push creates no second row (the server answers duplicate and the row still clears)', async () => {
    const a = device(server)
    await captureEntry('once', a.db)
    const row = (await a.db.outbox.toArray())[0]!
    await a.engine.run()
    await a.db.outbox.add({ ...row, seq: undefined }) // the same change again, as after a lost response
    await a.engine.run()
    expect(server.rows.size).toBe(1)
    expect(server.seq).toBe(1)
    expect(await a.db.outbox.count()).toBe(0)
  })

  it('coalesces queued edits of one entity: latest payload, earliest base, all rows cleared', async () => {
    const a = device(server)
    await captureEntry('v1', a.db)
    await a.engine.run()
    const e = (await a.db.entries.toArray())[0]!
    for (const [i, body] of ['v2', 'v3', 'v4'].entries()) {
      await a.db.outbox.add({ entityId: e.id, op: 'upsert', baseVersion: e.serverVersion, payload: { ...e, body, serverVersion: undefined } as never, attempts: 0, lastError: null, queuedAt: String(i) })
    }
    server.requests.length = 0
    await a.engine.run()
    const push = server.requests.find((r) => r.path === '/sync/push')!
    const mutations = (push.body as { mutations: { baseVersion: number; payload: { body: string } }[] }).mutations
    expect(mutations).toHaveLength(1)
    expect(mutations[0]).toMatchObject({ baseVersion: 1, payload: { body: 'v4' } })
    expect(await a.db.outbox.count()).toBe(0)
  })

  it('coalesce(): one group per entity in first-seen order, base from the first row', () => {
    const row = (seq: number, entityId: string, base: number | null, body: string) =>
      ({ seq, entityId, op: 'upsert', baseVersion: base, payload: { id: entityId, body }, attempts: 0, lastError: null, queuedAt: '' }) as never
    const groups = coalesce([row(3, 'b', null, 'b1'), row(1, 'a', 2, 'a1'), row(2, 'a', 3, 'a2')])
    expect(groups.map((g) => g.entityId)).toEqual(['a', 'b'])
    expect(groups[0]!.mutation).toMatchObject({ baseVersion: 2, payload: { body: 'a2' } })
    expect(groups[0]!.seqs).toEqual([1, 2])
  })

  it('splits a flush into requests of at most 50 mutations', async () => {
    const a = device(server)
    for (let i = 0; i < 120; i++) await captureEntry(`note ${i}`, a.db)
    await a.engine.run()
    const pushes = server.requests.filter((r) => r.path === '/sync/push')
    expect(pushes.length).toBe(3)
    for (const p of pushes) expect((p.body as { mutations: unknown[] }).mutations.length).toBeLessThanOrEqual(PUSH_BATCH_MAX)
    expect(server.rows.size).toBe(120)
    expect(await a.db.outbox.count()).toBe(0)
  })

  it('splits by size too: no request body over 100 KB, however few mutations', async () => {
    const a = device(server)
    for (let i = 0; i < 12; i++) await captureEntry(`${i} ` + 'x'.repeat(19_000), a.db) // 12 × ~19 KB
    await a.engine.run()
    const pushes = server.requests.filter((r) => r.path === '/sync/push')
    expect(pushes.length).toBeGreaterThan(2)
    for (const p of pushes) expect(new TextEncoder().encode(JSON.stringify(p.body)).length).toBeLessThanOrEqual(PUSH_BATCH_BYTES)
    expect(server.rows.size).toBe(12)
  })

  it('takeBatch always takes at least one group, even when it alone is over the size bound', () => {
    const big = { entityId: 'x', seqs: [1], mutation: { entityId: 'x', op: 'upsert', baseVersion: null, payload: { body: 'y'.repeat(PUSH_BATCH_BYTES + 5) } } } as never
    expect(takeBatch([big])).toHaveLength(1)
  })

  it('an edit queued while the push was in flight is re-based on the version just acknowledged', async () => {
    const a = device(server)
    await captureEntry('first', a.db)
    const e = (await a.db.entries.toArray())[0]!
    const realFetch = server.fetch
    let injected = false
    const engine = new SyncEngine({
      db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {},
      fetch: (async (...args: Parameters<typeof fetch>) => {
        const res = await realFetch(...args)
        if (!injected && String(args[0]).endsWith('/sync/push')) {
          injected = true // the owner edits while the answer is on its way back
          await a.db.outbox.add({ entityId: e.id, op: 'upsert', baseVersion: null, payload: { ...e, body: 'edited', serverVersion: undefined } as never, attempts: 0, lastError: null, queuedAt: 'later' })
        }
        return res
      }) as typeof fetch,
    })
    await engine.run()
    expect(server.rows.get(e.id)!.body).toBe('edited') // the edit went out in the same run
    const sent = server.requests.filter((r) => r.path === '/sync/push').map((r) => (r.body as { mutations: { baseVersion: number | null }[] }).mutations[0]!.baseVersion)
    expect(sent).toEqual([null, 1]) // the second push carries the version the first one earned, not the old null
  })
})

describe('failures never lose the outbox', () => {
  it('401 (D-04): rows kept, phase auth, token untouched, no retry loop; a new token flushes them', async () => {
    const a = device(server, 'stale')
    await captureEntry('written while signed out', a.db)
    await a.engine.run()
    expect(a.engine.state.phase).toBe('auth')
    expect(a.token.v).toBe('stale')
    expect(await a.db.outbox.count()).toBe(1)
    const calls = server.requests.length
    await a.engine.run() // a poll tick: no new request while the owner has not acted
    expect(server.requests.length).toBe(calls)
    a.token.v = 'tok-a' // signed in again
    a.engine.reset()
    await a.engine.run()
    expect(a.engine.state.phase).toBe('idle')
    expect(await a.db.outbox.count()).toBe(0)
    expect(server.rows.size).toBe(1)
  })

  it('401 account-deleted: phase account-deleted, rows kept, nothing more is sent', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    server.script.push(() => FakeServer.json({ error: 'signed out', reason: 'account-deleted' }, 401))
    await a.engine.run()
    expect(a.engine.state.phase).toBe('account-deleted')
    expect(await a.db.outbox.count()).toBe(1)
    const calls = server.requests.length
    await a.engine.run()
    expect(server.requests.length).toBe(calls)
  })

  it('429 waits for Retry-After and keeps the rows; force overrides the wait', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    server.script.push(() => FakeServer.json({ error: 'slow down' }, 429, { 'Retry-After': '17' })) // /me
    await a.engine.run()
    expect(a.engine.state.phase).toBe('waiting')
    expect(a.engine.state.retryAt).toBe(a.clock.t + 17_000)
    expect(await a.db.outbox.count()).toBe(1)
    const calls = server.requests.length
    await a.engine.run() // inside the wait: nothing sent
    expect(server.requests.length).toBe(calls)
    a.clock.t += 17_001
    await a.engine.run()
    expect(a.engine.state.phase).toBe('idle')
    expect(await a.db.outbox.count()).toBe(0)
  })

  it('a server error backs off 2 s, 4 s, 8 s … capped at 5 min, and a good cycle resets it', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    const delays: number[] = []
    for (let i = 0; i < 3; i++) {
      server.script.push(() => FakeServer.json({ error: 'boom' }, 500))
      await a.engine.run({ force: true })
      delays.push(a.engine.state.retryAt! - a.clock.t)
    }
    expect(delays).toEqual([2_000, 4_000, 8_000])
    expect(backoffDelay(1)).toBe(2_000)
    expect(backoffDelay(30)).toBe(BACKOFF_MAX_MS)
    await a.engine.run({ force: true })
    expect(a.engine.state).toMatchObject({ phase: 'idle', failures: 0, retryAt: null })
    expect(await a.db.outbox.count()).toBe(0)
  })

  it('a network failure (fetch rejects) is a failure, not a crash, and keeps the rows', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    const engine = new SyncEngine({ db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, now: () => a.clock.t, fetch: (async () => { throw new TypeError('Failed to fetch') }) as typeof fetch })
    await engine.run()
    expect(engine.state).toMatchObject({ phase: 'waiting', lastError: 'Failed to fetch', failures: 1 })
    expect(await a.db.outbox.count()).toBe(1)
  })

  it('offline: no request at all, phase offline, rows kept', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    a.online.v = false
    await a.engine.run()
    expect(a.engine.state.phase).toBe('offline')
    expect(server.requests).toHaveLength(0)
    expect(await a.db.outbox.count()).toBe(1)
  })

  it('a retry answer keeps the row, counts the attempt and backs off', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    const id = (await a.db.entries.toArray())[0]!.id
    server.retryOnce.add(id)
    await a.engine.run()
    expect(a.engine.state.phase).toBe('waiting')
    const row = (await a.db.outbox.toArray())[0]!
    expect(row.attempts).toBe(1)
    await a.engine.run({ force: true })
    expect(await a.db.outbox.count()).toBe(0)
  })
})

describe('a rejected change (D-27)', () => {
  it('is skipped, kept and marked; everything behind it still goes; it is not retried by itself', async () => {
    const a = device(server)
    await captureEntry('poison', a.db)
    await captureEntry('fine 1', a.db)
    await captureEntry('fine 2', a.db)
    const poison = (await a.db.entries.orderBy('createdAt').first())!
    server.reject.add(poison.id)
    await a.engine.run()
    expect(server.rows.size).toBe(2)
    const left = await a.db.outbox.toArray()
    expect(left).toHaveLength(1)
    expect(left[0]).toMatchObject({ entityId: poison.id, lastError: 'body: refused by the test server' })
    expect(left[0]!.rejectedAt).toBeTruthy()
    expect(a.engine.state.phase).toBe('idle')
    const pushes = server.count('/sync/push')
    await a.engine.run()
    expect(server.count('/sync/push')).toBe(pushes) // a rejected row is not offered again
  })

  it('retryRejected puts the row back in the queue; once the server accepts, it clears', async () => {
    const a = device(server)
    await captureEntry('poison', a.db)
    const id = (await a.db.entries.toArray())[0]!.id
    server.reject.add(id)
    await a.engine.run()
    expect(await a.engine.retryRejected()).toBe(1)
    server.reject.delete(id)
    await a.engine.run()
    expect(await a.db.outbox.count()).toBe(0)
    expect(server.rows.has(id)).toBe(true)
  })

  it('discardRejected drops the row and, for a note the server never had, the note on this device too', async () => {
    const a = device(server)
    await captureEntry('poison', a.db)
    const id = (await a.db.entries.toArray())[0]!.id
    server.reject.add(id)
    await a.engine.run()
    expect(await a.db.entries.count()).toBe(1) // exercised: there is a local note to lose
    expect(await a.engine.discardRejected()).toBe(1)
    expect(await a.db.outbox.count()).toBe(0)
    expect(await a.db.entries.count()).toBe(0)
  })

  // Review finding D: a discarded EDIT must not leave the refused text on the device, and the server version (which a pull
  // skipped while the row existed) must come back.
  it('discarding a refused edit drops the local copy and pulls the server version back', async () => {
    const a = device(server)
    await captureEntry('kept', a.db)
    await a.engine.run()
    const e = (await a.db.entries.toArray())[0]!
    await a.db.entries.update(e.id, { body: 'bad edit' }) // the owner edited it locally...
    await a.db.outbox.add({ entityId: e.id, op: 'upsert', baseVersion: e.serverVersion, payload: { ...e, body: 'bad edit', serverVersion: undefined } as never, attempts: 0, lastError: 'no', queuedAt: 'x', rejectedAt: 'now' })
    server.seed(e.id, 'the other device text') // ...while another device changed it, which the pull skipped
    await a.engine.run() // pull sees an outbox row for e.id: skips, cursor moves
    expect((await a.db.entries.get(e.id))!.body).toBe('bad edit')
    expect(await a.engine.discardRejected()).toBe(1)
    expect(await a.db.entries.get(e.id)).toBeUndefined()
    expect(await a.db.outbox.count()).toBe(0)
    await a.engine.run()
    expect((await a.db.entries.get(e.id))!.body).toBe('the other device text')
  })
})

describe('pull', () => {
  it('a second device receives what the first captured (the slice acceptance)', async () => {
    const a = device(server)
    const b = device(server)
    await captureEntry('from the phone', a.db)
    await a.engine.run()
    expect(await bodies(b)).toEqual([]) // exercised: b really starts empty
    await b.engine.run()
    expect(await bodies(b)).toEqual(['from the phone'])
    expect((await b.db.entries.toArray())[0]!.serverVersion).toBe(1)
    expect((await b.db.syncMeta.toArray())[0]).toMatchObject({ userId: 'user-a', cursor: 1 })
  })

  it('pages of 100, resumable cursor, and a new device can capture while the first pull runs (D-29)', async () => {
    for (let i = 0; i < 250; i++) server.seed(`s-${String(i).padStart(3, '0')}`, `old ${i}`, `2026-10-10T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`)
    const b = device(server)
    let capturedMidPull = false
    const engine = new SyncEngine({
      db: b.db, fetch: server.fetch as typeof fetch, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true,
      yieldNow: async () => { // between two pages the owner captures a note
        if (!capturedMidPull) { capturedMidPull = true; await captureEntry('written during the first pull', b.db) }
      },
    })
    await engine.run()
    const pulls = server.requests.filter((r) => r.path.startsWith('/sync/pull'))
    expect(pulls).toHaveLength(3)
    expect(pulls[0]!.path).toContain(`limit=${PULL_PAGE}`)
    expect(engine.state.pulled).toBe(250)
    expect(await b.db.entries.count()).toBe(251) // the note written mid-pull is there, not lost to the pull
    expect(await b.db.outbox.count()).toBe(1) // and queued; this cycle had already pushed, so it goes in the next one
    await engine.run()
    expect(server.rows.size).toBe(251)
    expect(await b.db.outbox.count()).toBe(0)
  })

  it('does not overwrite an entity that still has a local outbox row; the cursor moves past it', async () => {
    const a = device(server)
    await captureEntry('local text', a.db)
    const id = (await a.db.entries.toArray())[0]!.id
    server.seed(id, 'server text') // another device pushed the same id first
    server.reject.add(id) // our own row stays in the outbox (rejected rows are local edits too)
    await a.engine.run()
    expect((await a.db.entries.get(id))!.body).toBe('local text')
    expect((await a.db.syncMeta.toArray())[0]!.cursor).toBe(1)
    // Negative control: with no outbox row the same server change IS applied.
    await a.engine.discardRejected()
    server.seed(id, 'newer server text')
    await a.engine.run()
    expect((await a.db.entries.get(id))!.body).toBe('newer server text') // discard freed the id; now the pull applies it
  })

  it('a stuck cursor (more=true, no progress) ends the cycle instead of looping', async () => {
    const a = device(server)
    server.script.push(() => FakeServer.json({ id: 'user-a' })) // /me
    server.script.push(() => FakeServer.json({ changes: [], cursor: 0, more: true }))
    await a.engine.run()
    expect(a.engine.state.lastError).toContain('cursor did not advance')
    expect(a.engine.state.phase).toBe('waiting')
  })
})

describe('another account on this device (D-50)', () => {
  it('sends and pulls nothing, keeps the rows, says so', async () => {
    const a = device(server)
    await a.db.syncMeta.put({ userId: 'user-OTHER', cursor: 5, lastPushAt: null, lastPullAt: null })
    await captureEntry("someone else's note", a.db)
    await a.engine.run()
    expect(a.engine.state.phase).toBe('foreign-account')
    expect(server.count('/sync/push')).toBe(0)
    expect(server.count('/sync/pull')).toBe(0)
    expect(server.rows.size).toBe(0)
    expect(await a.db.outbox.count()).toBe(1)
  })

  // Negative control: the same state with the matching account does sync, so the guard is what stopped it above.
  it('the same device state with the matching account syncs normally', async () => {
    const a = device(server)
    await a.db.syncMeta.put({ userId: 'user-a', cursor: 0, lastPushAt: null, lastPullAt: null })
    await captureEntry('mine', a.db)
    await a.engine.run()
    expect(a.engine.state.phase).toBe('idle')
    expect(server.rows.size).toBe(1)
  })
})

describe('review findings', () => {
  // A: a request arriving mid-cycle must not walk past a Retry-After.
  it('a trigger that arrives during a cycle ending in 429 does not start another round', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    let nudged = false
    server.script.push(() => {
      if (!nudged) { nudged = true; void a.engine.run() } // the 2 s timer or the poll fires while this request is in flight
      return FakeServer.json({ error: 'slow' }, 429, { 'Retry-After': '30' })
    })
    await a.engine.run()
    expect(a.engine.state.phase).toBe('waiting')
    expect(server.requests).toHaveLength(1) // exactly one request, not a second hit on the limited endpoint
    // Negative control: after a good cycle the same mid-cycle trigger DOES earn one more round.
    server.requests.length = 0
    a.clock.t += 31_000
    let again = false
    const real = server.fetch
    const spy = new SyncEngine({
      db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, now: () => a.clock.t, yieldNow: async () => {},
      fetch: (async (...args: Parameters<typeof fetch>) => {
        if (!again) { again = true; await captureEntry('written mid-cycle', a.db); void spy.run() }
        return real(...args)
      }) as typeof fetch,
    })
    await spy.run()
    expect(await a.db.outbox.count()).toBe(0) // both notes went, the second in the extra round
  })

  // B: a wipe while a cycle is in flight must win; the late cycle writes nothing back.
  it('a cycle that is mid-pull when the device is reset writes nothing afterwards', async () => {
    server.seed('late-1', 'from the old account')
    const a = device(server)
    const real = server.fetch
    const engine = new SyncEngine({
      db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {},
      fetch: (async (...args: Parameters<typeof fetch>) => {
        const res = await real(...args)
        if (String(args[0]).includes('/sync/pull')) engine.reset() // sign-out lands while the page is on its way
        return res
      }) as typeof fetch,
    })
    await engine.run()
    expect(server.count('/sync/pull')).toBe(1) // exercised: the pull really happened
    expect(await a.db.entries.count()).toBe(0)
    expect((await a.db.syncMeta.toArray()).every((m) => m.cursor === 0)).toBe(true)
  })

  it('a push acknowledged after the device was reset records nothing on the device', async () => {
    const a = device(server)
    await captureEntry('x', a.db)
    const real = server.fetch
    const engine = new SyncEngine({
      db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {},
      fetch: (async (...args: Parameters<typeof fetch>) => {
        const res = await real(...args)
        if (String(args[0]).includes('/sync/push')) engine.reset() // the wipe lands while the answer is on its way back
        return res
      }) as typeof fetch,
    })
    await engine.run()
    expect(server.rows.size).toBe(1) // exercised: the push reached the server
    expect((await a.db.entries.toArray())[0]!.serverVersion).toBeNull() // but the late answer wrote nothing here
    expect(await a.db.outbox.count()).toBe(1)
  })

  // Review finding (D-55 slice): `live(gen)` is checked when an engine transaction starts. A clear whose transaction was
  // created first queues the engine's behind it and bumps the generation only after its own first read — so the engine's
  // callback passed the check and wrote after the clear. The check is repeated after the first awaited read, which resolves
  // only once the clear has committed. The hook below stands in for that clear: it resets the engine at the first read made
  // INSIDE the engine's transaction. Known positive: both tests fail without the second check.
  it('a pull whose transaction queued behind a clear writes nothing', async () => {
    server.seed('late-1', 'from the old account')
    const a = device(server)
    const real = a.db.outbox.toArray.bind(a.db.outbox)
    let hit = false
    a.db.outbox.toArray = (async () => {
      if (Dexie.currentTransaction && !hit) { hit = true; a.engine.reset() }
      return real()
    }) as never
    await a.engine.run()
    expect(hit).toBe(true) // exercised: the reset landed inside the pull's transaction
    expect(await a.db.entries.count()).toBe(0)
    expect((await a.db.syncMeta.toArray()).every((m) => m.cursor === 0)).toBe(true)
  })

  it('a claim whose transaction queued behind a clear writes nothing', async () => {
    const a = device(server)
    const real = a.db.syncMeta.get.bind(a.db.syncMeta)
    let hit = false
    a.db.syncMeta.get = (async (...args: unknown[]) => {
      if (Dexie.currentTransaction && !hit) { hit = true; a.engine.reset() }
      return (real as (...x: unknown[]) => unknown)(...args)
    }) as never
    await a.engine.run()
    expect(hit).toBe(true) // exercised: the reset landed inside the claim's transaction
    expect(await a.db.syncMeta.count()).toBe(0) // the old account must not be recorded on a cleared device
  })

  // D-58: the server's newest version (`head`) is below this device's cursor: the database was restored to an earlier point.
  // Asking for "versions above N" would hear nothing for ever, and everything written from then on would never arrive.
  describe('a server that went back in time', () => {
    const bodiesSet = async (d: Device) => new Set(await bodies(d))

    it('re-pulls from the start, and puts back the notes the server no longer has', async () => {
      const a = device(server)
      for (const text of ['one', 'two', 'three']) await captureEntry(text, a.db)
      await a.engine.run() // versions 1-3 acknowledged
      expect((await a.db.syncMeta.toArray())[0]!.cursor).toBe(3)
      server.restoreTo(1) // the restore: "two" and "three" are gone from the server
      server.seed('from-b', 'from another device') // and another device wrote version 2 again
      await a.engine.run()
      expect(await bodiesSet(a)).toEqual(new Set(['one', 'two', 'three', 'from another device']))
      // (the same cycle went round again and uploaded the notes it put back)
      expect([...server.rows.values()].map((r) => r.body).sort()).toEqual(['from another device', 'one', 'three', 'two'])
      expect(await a.db.outbox.count()).toBe(0)
      expect((await a.db.entries.toArray()).every((e) => e.serverVersion !== null)).toBe(true)
      expect(a.engine.state.phase).toBe('idle')
    })

    // Known positive for the cases below: without the head check the same history leaves the device stuck, so "nothing happened"
    // cannot be the old behaviour passing by accident.
    it('without head (an older Worker) nothing is rewound — the device stays behind, as before', async () => {
      const a = device(server)
      for (const text of ['one', 'two', 'three']) await captureEntry(text, a.db)
      await a.engine.run()
      server.sendHead = false
      server.restoreTo(1)
      server.seed('from-b', 'from another device')
      await a.engine.run()
      expect(await bodiesSet(a)).toEqual(new Set(['one', 'two', 'three'])) // never hears of "from another device"
    })

    it('a head at or above the cursor changes nothing: one pull, no re-queue', async () => {
      const a = device(server)
      await captureEntry('one', a.db)
      await a.engine.run()
      server.requests.length = 0
      await a.engine.run()
      expect(server.count('/sync/pull')).toBe(1)
      expect(await a.db.outbox.count()).toBe(0)
    })

    it('a note whose change is already waiting (here: refused) is not queued a second time', async () => {
      const a = device(server)
      await captureEntry('one', a.db)
      await a.engine.run()
      const e = (await a.db.entries.toArray())[0]!
      await a.db.entries.update(e.id, { body: 'one edited' })
      await a.db.outbox.add({ entityId: e.id, op: 'upsert', baseVersion: 1, payload: { ...e, body: 'one edited', serverVersion: undefined } as never, attempts: 0, lastError: null, queuedAt: '2026-10-11T10:00:00.000Z' })
      server.reject.add(e.id)
      await a.engine.run() // the server refuses the edit: the row is marked and stays
      expect((await a.db.outbox.toArray())[0]!.rejectedAt).toBeTruthy()
      server.restoreTo(0)
      await a.engine.run() // the pull notices the restore
      expect(await a.db.outbox.count()).toBe(1) // still the one refused row, not a second one beside it
    })

    it('a deleted note the server lost is re-queued as a delete', async () => {
      const a = device(server)
      await captureEntry('one', a.db)
      await a.engine.run()
      const e = (await a.db.entries.toArray())[0]!
      await a.db.entries.update(e.id, { deletedAt: '2026-10-11T10:00:00.000Z' })
      server.restoreTo(0)
      server.requests.length = 0
      await a.engine.run() // the same cycle goes round again and uploads what it put back
      const push = server.requests.find((r) => r.path === '/sync/push')!
      expect((push.body as { mutations: unknown[] }).mutations[0]).toMatchObject({ entityId: e.id, op: 'delete', baseVersion: null })
      expect(server.rows.get(e.id)?.deletedAt).toBe('2026-10-11T10:00:00.000Z')
      expect(await a.db.outbox.count()).toBe(0)
    })

    // A7 finding: a note removed after the restore point came back on every device, because the sweep took the server's
    // restored (older, not removed) copy. Known positive: the restore really brings the note back on the server.
    it('a note removed after the restore point stays removed (restore-edit reconcile)', async () => {
      const a = device(server)
      await captureEntry('one', a.db) // v1
      await a.engine.run()
      const e = (await a.db.entries.toArray())[0]!
      const removed = { ...e, deletedAt: '2026-10-11T10:00:00.000Z', serverVersion: undefined }
      await a.db.entries.update(e.id, { deletedAt: removed.deletedAt })
      await a.db.outbox.add({ entityId: e.id, op: 'delete', baseVersion: 1, payload: removed as never, attempts: 0, lastError: null, queuedAt: '2026-10-11T10:00:00.000Z' })
      await captureEntry('two', a.db)
      await a.engine.run() // the removal is v2, "two" v3
      server.restoreTo(1)
      expect(server.rows.get(e.id)?.deletedAt).toBeNull()
      await a.engine.run()
      expect((await a.db.entries.get(e.id))!.deletedAt).toBe('2026-10-11T10:00:00.000Z')
      expect(server.rows.get(e.id)?.deletedAt).toBe('2026-10-11T10:00:00.000Z')
      expect(await a.db.outbox.count()).toBe(0)
    })

    // Review finding (A7): an applied push after a restore is numbered below the version the device held. Recording only a
    // higher version left the old one in place, and the sweep that push started sent the row a second time.
    it('an edit pushed after a restore records its new, lower version and is sent once', async () => {
      const a = device(server)
      for (const t of ['one', 'two', 'three']) await captureEntry(t, a.db)
      await a.engine.run() // "three" is v3
      const e = (await a.db.entries.orderBy('createdAt').toArray())[2]!
      server.restoreTo(1) // "two" and "three" are lost; the counter is at 1
      const edited = { ...e, body: 'three edited', serverVersion: undefined }
      await a.db.entries.update(e.id, { body: 'three edited' })
      await a.db.outbox.add({ entityId: e.id, op: 'upsert', baseVersion: 3, payload: edited as never, attempts: 0, lastError: null, queuedAt: '2026-10-11T10:00:00.000Z' })
      server.requests.length = 0
      await a.engine.run() // the edit is applied as v2, at or below the cursor: the sweep runs in the same cycle
      const pushes = server.requests.filter((r) => r.path === '/sync/push').flatMap((r) => (r.body as { mutations: { entityId: string }[] }).mutations.map((m) => m.entityId))
      expect(pushes.filter((id) => id === e.id)).toHaveLength(1)
      expect((await a.db.entries.get(e.id))!.serverVersion).toBe(2)
      expect(server.rows.get(e.id)?.body).toBe('three edited')
    })

    // Negative control: a server that keeps saying its head is below the cursor cannot make the client loop.
    it('rewinds at most once per cycle, even if the server keeps claiming a low head across several pages', async () => {
      const a = device(server)
      for (let i = 0; i < PULL_PAGE + 20; i++) await captureEntry(`note ${i}`, a.db) // two pages from 0
      await a.engine.run()
      server.headOverride = 0 // a server that keeps saying its head is below the cursor
      server.requests.length = 0
      server.maxRequests = 12
      await a.engine.run()
      // the first answer, the rewound pull of 2 pages, and nothing more; a client that rewound again after the first page
      // would go round until the safety net cuts it off
      expect(server.count('/sync/pull')).toBeLessThanOrEqual(4)
      expect(a.engine.state.phase).toBe('idle')
    })

    // Review finding: the first version of this test left `head` equal to the cursor, so the rewind code never ran. Here the
    // cursor is 2 and the head after the restore is 1; the control run shows the notes WOULD have been put back.
    describe('a reset while the rewind is under way', () => {
      const setup = async () => {
        const a = device(server)
        await captureEntry('one', a.db)
        await captureEntry('two', a.db)
        await a.engine.run() // cursor 2
        server.restoreTo(0)
        server.seed('from-b', 'from another device') // head 1 < cursor 2
        return a
      }
      const engineThatResets = (a: Device, resetAt: string | null) => {
        const real = server.fetch
        const engine: SyncEngine = new SyncEngine({
          db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {},
          fetch: (async (...args: Parameters<typeof fetch>) => {
            const res = await real(...args)
            if (resetAt && String(args[0]).includes(resetAt)) engine.reset()
            return res
          }) as typeof fetch,
        })
        return engine
      }

      it('control: without a reset the lost notes are put back and uploaded', async () => {
        const a = await setup()
        await engineThatResets(a, null).run()
        expect([...server.rows.values()].map((r) => r.body).sort()).toEqual(['from another device', 'one', 'two'])
      })

      it('the pull that noticed the restore is cancelled: nothing is re-queued, the cursor is not touched', async () => {
        const a = await setup()
        await engineThatResets(a, '/sync/pull').run()
        expect(await a.db.outbox.count()).toBe(0)
        expect((await a.db.syncMeta.toArray())[0]!.cursor).toBe(2)
        expect([...server.rows.values()].map((r) => r.body)).toEqual(['from another device']) // and nothing was pushed
      })
    })

    // Review finding (B1): the rewind was held in memory only. A failure after the cursor was zeroed left the next cycle with
    // nothing to say that notes had to be put back.
    it('a rewind that was interrupted is finished by the next cycle', async () => {
      const a = device(server)
      for (const t of ['one', 'two', 'three']) await captureEntry(t, a.db)
      await a.engine.run() // cursor 3
      server.restoreTo(1) // "two" and "three" are lost
      let pulls = 0
      const real = server.fetch
      const engine = new SyncEngine({
        db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {}, now: () => a.clock.t,
        fetch: (async (...args: Parameters<typeof fetch>) => {
          if (String(args[0]).includes('/sync/pull') && ++pulls === 2) return new Response('{"error":"boom"}', { status: 500 }) // the refetch after the rewind
          return real(...args)
        }) as typeof fetch,
      })
      await engine.run()
      expect(engine.state.phase).toBe('waiting') // interrupted after the cursor was zeroed
      expect((await a.db.syncMeta.toArray())[0]).toMatchObject({ cursor: 0, reconcile: true })
      await engine.run({ force: true }) // the next cycle: the server is fine now, and the head is no longer below the cursor
      expect([...server.rows.values()].map((r) => r.body).sort()).toEqual(['one', 'three', 'two'])
      expect((await a.db.syncMeta.toArray())[0]!.reconcile).toBeFalsy() // done: the marker is cleared
    })

    // Review finding (B2): this device's own push in the same cycle brings the counter back up to the cursor, so `head` alone
    // no longer says anything. An applied push that is given a version at or below the cursor does.
    it('a note pushed after a restore is given a version at or below the cursor: that alone proves the rewind', async () => {
      const a = device(server)
      for (const t of ['one', 'two', 'three']) await captureEntry(t, a.db)
      await a.engine.run() // cursor 3
      server.restoreTo(2) // "three" is lost
      await captureEntry('four', a.db) // the push below takes version 3: head is back at 3 = the cursor, and head < cursor is false
      await a.engine.run()
      expect([...server.rows.values()].map((r) => r.body).sort()).toEqual(['four', 'one', 'three', 'two'])
      expect(await a.db.outbox.count()).toBe(0)
    })

    // Negative control: a `duplicate` legitimately carries an old version; only an `applied` one proves anything.
    it('a duplicate answer with an old version is not a rewind', async () => {
      const a = device(server)
      await captureEntry('one', a.db)
      await captureEntry('two', a.db)
      await a.engine.run() // cursor 2
      const e = (await a.db.entries.toArray())[0]!
      // the same change again, as after a lost answer: the server answers `duplicate` with version 1, which is below the cursor
      await a.db.outbox.add({ entityId: e.id, op: 'upsert', baseVersion: null, payload: { ...e, serverVersion: undefined } as never, attempts: 0, lastError: null, queuedAt: '2026-10-11T10:00:00.000Z' })
      server.requests.length = 0
      await a.engine.run()
      expect(server.count('/sync/push')).toBe(1) // exercised: the duplicate really was pushed
      // an ordinary incremental pull from the cursor, not a sweep from 0 (a sweep would ask since=0)
      expect(server.requests.filter((r) => r.path.startsWith('/sync/pull')).map((r) => r.path)).toEqual([`/sync/pull?since=2&limit=${PULL_PAGE}`])
      expect((await a.db.syncMeta.toArray())[0]).toMatchObject({ cursor: 2 })
      expect((await a.db.syncMeta.toArray())[0]!.reconcile).toBeFalsy()
    })
  })

  // D-59: two windows of the app (the installed app and a browser tab) each run their own engine over the SAME IndexedDB.
  describe('two windows on one device', () => {
    const twoEngines = (lock?: EngineDeps['lock']) => {
      const db = new PlannerDb(`shared-${++n}`)
      const make = () => new SyncEngine({ db, fetch: server.fetch as typeof fetch, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {}, lock })
      return { db, one: make(), two: make() }
    }

    // Known positive: without a lock the two windows really do push at the same time, so "one at a time" below means something.
    it('without a lock they overlap', async () => {
      const { db, one, two } = twoEngines()
      for (const t of ['a', 'b', 'c']) await captureEntry(t, db)
      server.delayMs = 5
      await Promise.all([one.run(), two.run()])
      expect(server.maxInFlight).toBeGreaterThanOrEqual(2)
    })

    it('under the lock they take turns: never two requests at once, every note arrives once', async () => {
      const lock = createCycleLock(fakeLocks(), { waitMs: 5_000 })
      const { db, one, two } = twoEngines(lock)
      for (const t of ['a', 'b', 'c']) await captureEntry(t, db)
      server.delayMs = 5
      await Promise.all([one.run(), two.run()])
      expect(server.maxInFlight).toBe(1)
      expect(server.rows.size).toBe(3)
      expect(server.seq).toBe(3) // pushed once, not once per window
      expect(await db.outbox.count()).toBe(0)
    })

    it('a window whose turn never came runs nothing and leaves its state alone', async () => {
      const { db, one } = twoEngines(async () => false)
      await captureEntry('x', db)
      const before = one.state
      await one.run()
      expect(server.requests).toHaveLength(0)
      expect(one.state).toBe(before)
      expect(await db.outbox.count()).toBe(1) // still waiting for the next trigger, not lost
    })

    // Review finding: the account the engine had learned was kept after the token changed in ANOTHER window, so this window
    // went on syncing under the old account's id (a wrong cursor, or the new account's notes under the old one's name).
    it('the account it knows is the account of the token it holds now', async () => {
      server.tokens.set('tok-b', 'user-b')
      const a = device(server)
      await captureEntry('mine', a.db)
      await a.engine.run() // the device now belongs to user-a
      a.token.v = 'tok-b' // another window signed in as someone else; this window was never told
      server.requests.length = 0
      await a.engine.run()
      expect(server.count('/me')).toBe(1) // asked again, not remembered
      expect(a.engine.state.phase).toBe('foreign-account')
      expect(server.count('/sync/push')).toBe(0)
    })

    // The answer to /me belongs to the token that was SENT. If another window changed the token while it was on its way,
    // remembering it would pair the old token's answer with the new token.
    it('an answer that arrives after the token changed is not remembered or acted on', async () => {
      server.tokens.set('tok-b', 'user-b')
      const a = device(server)
      const real = server.fetch
      const engine = new SyncEngine({
        db: a.db, apiUrl: 'https://api.test', token: () => a.token.v, online: () => true, yieldNow: async () => {}, now: () => a.clock.t,
        fetch: (async (...args: Parameters<typeof fetch>) => {
          const res = await real(...args)
          if (String(args[0]).endsWith('/me') && a.token.v === 'tok-a') a.token.v = 'tok-b' // another window signs in as someone else
          return res
        }) as typeof fetch,
      })
      await engine.run()
      expect(engine.state.phase).toBe('waiting') // the cycle stopped; it did not carry on as user-a
      expect(await a.db.syncMeta.count()).toBe(0) // and claimed the device for nobody
      await engine.run({ force: true })
      expect((await a.db.syncMeta.toArray()).map((m) => m.userId)).toEqual(['user-b'])
    })

    // Review finding (A1): the account was learned under one token, but every request re-read the token. Another window can replace
    // it between the outbox read and the send, and this window would send the old account's notes under the new account's token.
    it('a token that changes mid-cycle is never used to send the old account\'s notes', async () => {
      server.tokens.set('tok-b', 'user-b')
      const a = device(server)
      await captureEntry('mine', a.db)
      const realToArray = a.db.outbox.toArray.bind(a.db.outbox)
      let flipped = false
      a.db.outbox.toArray = (async () => {
        if (!flipped) { flipped = true; a.token.v = 'tok-b' } // another window signs in as someone else, just before the send
        return realToArray()
      }) as never
      await a.engine.run()
      expect(flipped).toBe(true) // exercised: the token changed inside the cycle
      expect(server.count('/sync/push')).toBe(0) // nothing sent, under either token
      expect(server.rows.size).toBe(0)
      expect(a.engine.state.phase).toBe('waiting')
      await a.engine.run({ force: true }) // the next cycle runs under the new token and meets the other account's notes
      expect(a.engine.state.phase).toBe('foreign-account')
      expect(server.count('/sync/push')).toBe(0)
    })

    // Review finding (A2): `again` was cleared before the wait for the lock, so a trigger that arrived during the wait caused a
    // second round although the cycle that ran after the wait had already read everything fresh.
    it('a trigger that arrives while the window waits for its turn does not cause a second round', async () => {
      let release!: () => void
      const turn = new Promise<void>((r) => { release = r })
      const lock: EngineDeps['lock'] = async (fn) => { await turn; await fn(); return true }
      const { db, one } = twoEngines(lock)
      await captureEntry('x', db)
      const first = one.run()
      void one.run() // a capture's timer fires while the first run is still waiting
      release()
      await first
      expect(server.count('/sync/pull')).toBe(1)
    })

    // Review finding (A6): giving a wait up must leave the engine able to run again.
    it('a window whose wait was given up runs at the next trigger', async () => {
      let giveUp = true
      const lock: EngineDeps['lock'] = async (fn) => { if (giveUp) return false; await fn(); return true }
      const { db, one } = twoEngines(lock)
      await captureEntry('x', db)
      await one.run()
      expect(server.requests).toHaveLength(0)
      giveUp = false
      await one.run()
      expect(server.rows.size).toBe(1)
    })

    // Review finding (A4): the lock bounds the WAIT, so a request that never answers would hold it for as long as the browser
    // lets it hang, and every other window would give up its turns behind it.
    it('a request that never answers is cut off, so it cannot hold the lock for ever', async () => {
      const hang: typeof fetch = (_url, init) => new Promise((_res, rej) => {
        init!.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
      const db = new PlannerDb(`hang-${++n}`)
      const engine = new SyncEngine({ db, fetch: hang, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {}, requestTimeoutMs: 30 })
      await engine.run()
      expect(engine.state.phase).toBe('waiting')
      expect(engine.state.lastError).toContain('did not answer')
    })

    it('the same token keeps the account it learned: /me is asked once', async () => {
      const a = device(server)
      await a.engine.run()
      await a.engine.run()
      expect(server.count('/me')).toBe(1)
    })
  })

  // C: the device is claimed by the first account that passes the check, even if its first pull fails.
  it('claims the device before the first pull, so a later sign-in as someone else is refused', async () => {
    const a = device(server)
    await captureEntry('written as A', a.db)
    server.script.push(() => FakeServer.json({ id: 'user-a' })) // /me
    // push goes through the real handler (script is empty again), then the pull fails
    const real = server.fetch
    const failingPull = new SyncEngine({
      db: a.db, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {},
      fetch: (async (...args: Parameters<typeof fetch>) => (String(args[0]).includes('/sync/pull') ? FakeServer.json({ error: 'boom' }, 500) : real(...args))) as typeof fetch,
    })
    await failingPull.run()
    expect(failingPull.state.phase).toBe('waiting')
    expect((await a.db.syncMeta.toArray()).map((m) => m.userId)).toEqual(['user-a']) // claimed
    // someone else signs in on this device and one more note is queued
    server.tokens.set('tok-b', 'user-b')
    await captureEntry('written after B signed in', a.db)
    const asB = new SyncEngine({ db: a.db, fetch: server.fetch as typeof fetch, apiUrl: 'https://api.test', token: () => 'tok-b', online: () => true, yieldNow: async () => {} })
    server.requests.length = 0
    await asB.run()
    expect(asB.state.phase).toBe('foreign-account')
    expect(server.count('/sync/push')).toBe(0)
  })
})

describe('no token', () => {
  it('does nothing and sends nothing', async () => {
    const a = device(server, null)
    await captureEntry('x', a.db)
    await a.engine.run()
    expect(server.requests).toHaveLength(0)
    expect(await a.db.outbox.count()).toBe(1)
  })
})

// G2 (GITHUB-BRIDGE §5): an older build drops a record it cannot validate (a `project` widget) and its cursor moves past it, so
// after updating the device must pull from 0 once. The known positive is the device that already finished the re-pull: same
// history, and it never gets the widget, so "the widget arrived" cannot pass by accident.
describe('the one-time re-pull (REPULL)', () => {
  const widget = () => ({ ...projectWidgetRow('komogortev/planner', false, true, '2026-10-16T10:00:00.000Z'), deletedAt: null })
  async function olderBuildState(d: Device, repull?: number) {
    server.seedRecord('widget', widget()) // version 1: the row the older build dropped
    server.seed('n-1', 'a note') // version 2
    await d.db.syncMeta.put({ userId: 'user-a', cursor: 2, lastPushAt: null, lastPullAt: null, ...(repull ? { repull } : {}) })
  }
  const pulls = () => server.requests.filter((r) => r.path.startsWith('/sync/pull')).map((r) => new URL(`https://x${r.path}`).searchParams.get('since'))

  it('pulls from 0 once, stores what it had dropped, then resumes from its cursor', async () => {
    const a = device(server)
    await olderBuildState(a)
    expect(await a.db.widgets.count()).toBe(0) // exercised: the widget is really missing on the device
    await a.engine.run()
    expect(pulls()).toEqual(['0'])
    expect((await a.db.widgets.toArray()).map((w) => w.id)).toEqual([widget().id])
    expect((await a.db.syncMeta.get('user-a'))).toMatchObject({ cursor: 2, repull: REPULL })
    server.requests.length = 0
    await a.engine.run()
    expect(pulls()).toEqual(['2'])
  })

  it('a device that already finished it pulls from its cursor and never sees the dropped row', async () => {
    const a = device(server)
    await olderBuildState(a, REPULL)
    await a.engine.run()
    expect(pulls()).toEqual(['2'])
    expect(await a.db.widgets.count()).toBe(0)
  })

  it('a restore that lands before the re-pull is still seen (D-58): the lost notes are put back', async () => {
    const a = device(server)
    for (const text of ['one', 'two', 'three']) await captureEntry(text, a.db)
    await a.engine.run() // versions 1-3 acknowledged; this run also finished the re-pull
    const meta = (await a.db.syncMeta.get('user-a'))!
    await a.db.syncMeta.put({ ...meta, repull: undefined }) // as a device that updated to this build after the restore
    server.restoreTo(1)
    await a.engine.run()
    expect([...server.rows.values()].map((r) => r.body).sort()).toEqual(['one', 'three', 'two']) // put back, not lost
    expect((await a.db.syncMeta.get('user-a'))?.repull).toBe(REPULL)
  })

  it('an interrupted re-pull is not marked done, and runs again', async () => {
    for (let i = 0; i < PULL_PAGE + 20; i++) server.seed(`s-${i}`, `old ${i}`)
    const a = device(server)
    await a.db.syncMeta.put({ userId: 'user-a', cursor: PULL_PAGE + 20, lastPushAt: null, lastPullAt: null })
    let pages = 0
    const engine = new SyncEngine({
      db: a.db, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/sync/pull') && ++pages === 2) throw new TypeError('Failed to fetch') // the second page fails
        return server.fetch(input, init)
      }) as typeof fetch, apiUrl: 'https://api.test', token: () => 'tok-a', online: () => true, yieldNow: async () => {},
    })
    await engine.run()
    expect((await a.db.syncMeta.get('user-a'))?.repull).toBeUndefined() // the first page alone does not finish it
    server.requests.length = 0
    await a.engine.run()
    expect(pulls()[0]).toBe('0')
    expect((await a.db.syncMeta.get('user-a'))?.repull).toBe(REPULL)
  })
})


// T1 (INPUT-TYPES §3): a build from before multi-line Tasks drops a Task over 200 characters and flattens a shorter one, and its
// cursor (REPULL 2) is past both. The known positive is the same device with this build's re-pull already done: it keeps the
// flattened text and never gets the long Task.
describe('Tasks an older build dropped or flattened (T1)', () => {
  const T = '2026-12-22T09:00:00.000Z'
  const task = (id: string, text: string) => ({ id, text, sourceEntryIds: [], due: null, state: 'open', followUpOn: null, by: 'owner', editedAt: T, runId: null, createdAt: T, updatedAt: T, deletedAt: null })
  const LONG = `A brief\n${'x'.repeat(300)}`
  async function afterOlderBuild(d: Device, repull: number) {
    server.seedRecord('task', task('long', LONG))
    server.seedRecord('task', task('short', 'Buy bulbs\nfor the hall'))
    await d.db.tasks.put({ ...task('short', 'Buy bulbs for the hall'), serverVersion: 2 } as never)
    await d.db.syncMeta.put({ userId: 'user-a', cursor: 2, lastPushAt: null, lastPullAt: null, repull })
  }
  const texts = async (d: Device) => Object.fromEntries((await d.db.tasks.toArray()).map((t) => [t.id, t.text]))

  it('come back whole on the first sync after the update', async () => {
    const a = device(server)
    await afterOlderBuild(a, 2)
    await a.engine.run()
    expect(await texts(a)).toEqual({ long: LONG, short: 'Buy bulbs\nfor the hall' })
  })

  it('known positive: without the re-pull they stay lost', async () => {
    const a = device(server)
    await afterOlderBuild(a, REPULL)
    await a.engine.run()
    expect(await texts(a)).toEqual({ short: 'Buy bulbs for the hall' })
  })
})
