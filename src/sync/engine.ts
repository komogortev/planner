// The client half of H1-ENTRIES §6 (push the outbox, pull after the cursor). Environment-light on purpose (ARCHITECTURE §3:
// `sync/` must not import Vue): the browser wiring — timers, events, reactive state — is in `./index.ts`; everything
// here takes its dependencies as arguments, so a test can run two devices against a fake server.
//
// Decisions it carries (DECISION-TREE.md): D-04 a 401 keeps every outbox row and only changes the phase · D-10/D-12
// foreground triggers, 60 s poll (the scheduling is in index.ts) · D-27 a rejected change is skipped, kept and marked ·
// D-29 pull pages of 100 and capture never waits for them · D-50 a foreign account's data is never pushed.
import type { PlannerDb } from '@/db'
import type { OutboxRow } from '@/db/schema'
import type { Entry } from '@/domain/entry'
import { cleanRecord, flatten, RECORD_KINDS, RECORD_TABLE, type RecordKind } from '@/domain/records'
import { outboxKey, recordIdOf, recordTables } from '@/db/records'
import type { CycleLock } from './lock'
import { requeueRestored } from './sweep'

/** Measured limits (H1-S2-BACKEND.md, step 7): push ≤ 50 mutations and ≤ 100 KB, pull pages of 100. */
export const PUSH_BATCH_MAX = 50
export const PUSH_BATCH_BYTES = 100_000
/** Bump to make every device pull from 0 once. 1: G2 (`project` widgets an older build dropped). 2: C4 (`appearance` an older build stored without). 3: T1 (Task text over 200 characters an older build dropped, line breaks it flattened). */
export const REPULL = 3
export const PULL_PAGE = 100
export const BACKOFF_FIRST_MS = 2_000
export const BACKOFF_MAX_MS = 300_000
export const REQUEST_TIMEOUT_MS = 60_000
const CHANGED = 'the sign-in changed during the sync'
const DEFAULT_RETRY_AFTER_MS = 60_000

export type SyncPhase =
  | 'idle' // everything the server knows is here and the other way round (as of lastSyncedAt)
  | 'syncing'
  | 'waiting' // a failure or a 429: the next attempt is at retryAt
  | 'offline'
  | 'auth' // the server rejected the token: notes are kept, sign in again (D-04)
  | 'account-deleted' // the account was deleted from another device (D-50)
  | 'foreign-account' // this device holds another account's notes (D-50)

export interface SyncState {
  phase: SyncPhase
  lastSyncedAt: string | null
  lastError: string | null
  /** Consecutive failed cycles; 0 after a good one. */
  failures: number
  retryAt: number | null
  /** Rows pulled since the engine started — the progress line of a first pull on a new device (D-29). */
  pulled: number
  /** True while the first pull on this device (cursor 0) is running. */
  initialPull: boolean
}

export interface EngineDeps {
  db: PlannerDb
  fetch: typeof fetch
  apiUrl: string
  token: () => string | null
  now?: () => number
  online?: () => boolean
  /** Lets a page yield between pull pages. Default: a macrotask. */
  yieldNow?: () => Promise<void>
  /** Runs a cycle when it is this window's turn (D-59). Absent: no other window to take turns with. */
  lock?: CycleLock
  /** A request that has not answered by then is cut off, so it cannot hold the lock (or the cycle) for ever. Default 60 s. */
  requestTimeoutMs?: number
}

/** The device was reset (sign-out, wipe) while a cycle was running: stop without touching the database or the state. */
class Cancelled extends Error {}

/** Thrown inside a cycle to end it with a phase; never escapes `run`. */
class Stop extends Error {
  constructor(readonly phase: SyncPhase, message: string, readonly delayMs?: number, readonly counts = true) {
    super(message)
  }
}

type PushResult = { entityId: string; status: 'applied' | 'duplicate' | 'rejected' | 'retry'; serverVersion?: number; conflict?: boolean; error?: string }
/** `head`: the account's newest version on the server (D-58). Absent from an older Worker. */
type PullResponse = { changes: Entry[]; records?: RecordWire[]; cursor: number; more: boolean; head?: number }
/** A record as the Worker sends it: `{ recordKind, id, ...fields, deletedAt, serverVersion }`. Absent from an older Worker. */
export type RecordWire = { recordKind: string; id: string; serverVersion: number } & Record<string, unknown>

/**
 * `entityId` is the OUTBOX key (a record's is `kind/id`, so it cannot meet an entry's); `id` is the bare id; the mutation sent
 * carries the bare id and, for a record, its `recordKind` — an entry's mutation has no such key, exactly as before.
 */
export type Group = {
  entityId: string
  id: string
  recordKind?: RecordKind
  seqs: number[]
  mutation: { entityId: string; op: 'upsert' | 'delete'; baseVersion: number | null; payload: OutboxRow['payload']; recordKind?: RecordKind }
}

/**
 * Pending outbox rows → one mutation per entity (H1-S2-BACKEND, "Client contract"): payloads are full entries, so the
 * latest one wins, and the base is the earliest row's base — the version the first of these edits was made against.
 * Groups keep the order in which their entity first appeared.
 */
export function coalesce(rows: OutboxRow[]): Group[] {
  const groups = new Map<string, OutboxRow[]>()
  for (const r of [...rows].sort((a, b) => a.seq! - b.seq!)) {
    const g = groups.get(r.entityId)
    if (g) g.push(r)
    else groups.set(r.entityId, [r])
  }
  return [...groups.values()].map((g) => {
    const first = g[0]!
    const last = g[g.length - 1]!
    const kind = first.recordKind
    const id = kind ? recordIdOf(kind, first.entityId) : first.entityId
    return {
      entityId: first.entityId,
      id,
      ...(kind ? { recordKind: kind } : {}),
      seqs: g.map((r) => r.seq!),
      mutation: { entityId: id, op: last.op, baseVersion: first.baseVersion, payload: last.payload, ...(kind ? { recordKind: kind } : {}) },
    }
  })
}

const encoder = new TextEncoder()
const bytes = (v: unknown) => encoder.encode(JSON.stringify(v)).length

/** The next request's worth of groups: ≤ 50 mutations and ≤ 100 KB, and always at least one. */
export function takeBatch(groups: Group[]): Group[] {
  const out: Group[] = []
  let size = 16 // {"mutations":[]}
  for (const g of groups) {
    const n = bytes(g.mutation) + 1
    if (out.length > 0 && (out.length >= PUSH_BATCH_MAX || size + n > PUSH_BATCH_BYTES)) break
    out.push(g)
    size += n
  }
  return out
}

export function backoffDelay(failures: number): number {
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS)
}

const initialState = (): SyncState => ({ phase: 'idle', lastSyncedAt: null, lastError: null, failures: 0, retryAt: null, pulled: 0, initialPull: false })

export class SyncEngine {
  state: SyncState = initialState()
  private listeners = new Set<(s: SyncState) => void>()
  private running: Promise<void> | null = null
  private busy = false
  private again = false
  /** The account the current token belongs to, remembered WITH that token: another window can change the token under this one. */
  private identity: { token: string; id: string } | null = null
  /**
   * The token the running cycle began with (D-59). The token is shared by every window, so another one can replace it at any
   * moment — before this window's own `storage` event arrives. A cycle acts under the token it learned the account with, or
   * stops: the old account's notes are never sent under another account's token, and a page of the old account is never
   * written onto a device the other window just cleared.
   */
  private pinned: string | null = null
  /** Bumped by `reset()`. A cycle that started under an older value writes nothing more (review finding B). */
  private generation = 0
  private readonly now: () => number

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? Date.now
  }

  subscribe(fn: (s: SyncState) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private set(patch: Partial<SyncState>): void {
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn(this.state)
  }

  /**
   * One sync, or a request for one if a sync is already running (it then goes round once more, so a capture that landed
   * mid-push is not left waiting for the 60 s poll). `force` ignores a pending backoff — an online event, "Sync now".
   */
  run(opts: { force?: boolean } = {}): Promise<void> {
    if (this.busy) {
      this.again = true
      return this.running ?? Promise.resolve() // `running` is assigned only after the first await; `busy` is set at once
    }
    // These phases end only by the owner acting (sign in again, clear the device), which calls `reset()` or `run({force})`.
    if (!opts.force && (this.state.phase === 'auth' || this.state.phase === 'account-deleted' || this.state.phase === 'foreign-account')) return Promise.resolve()
    if (!opts.force && this.state.retryAt !== null && this.now() < this.state.retryAt) return Promise.resolve()
    this.busy = true
    this.running = (async () => {
      do {
        // `again` is cleared when the cycle STARTS, not before the wait for the lock: a trigger that arrives during the wait is
        // answered by the cycle that runs after it (it reads everything fresh), and must not earn a second round.
        const cycle = async () => { this.again = false; await this.cycle() }
        // Another window may be syncing the same database: wait for its turn (D-59), then read the outbox as it is by then.
        // A wait given up means that window has been busy for a long while: leave it, the next trigger comes back.
        const ran = this.d.lock ? await this.d.lock(cycle) : (await cycle(), true)
        if (!ran) break
        // A request that arrived mid-cycle earns one more round only after a good one: after a 429, a failure or a 401 it
        // would walk straight past the backoff or the Retry-After (review finding A).
      } while (this.again && this.state.phase === 'idle')
      this.again = false
    })().finally(() => {
      this.running = null
      this.busy = false
    })
    return this.running
  }

  /** The session token changed (sign-in return, sign-out): forget what was learned about the account. */
  reset(): void {
    this.generation++
    this.identity = null
    this.set({ ...initialState(), lastSyncedAt: this.state.lastSyncedAt })
  }

  private async cycle(): Promise<void> {
    if (!this.d.token()) return this.set({ phase: 'idle' })
    if (this.d.online && !this.d.online()) return this.set({ phase: 'offline' })
    const gen = this.generation
    this.pinned = this.d.token()
    this.set({ phase: 'syncing', retryAt: null })
    try {
      const userId = await this.who()
      this.live(gen)
      if (!(await this.sameAccount(userId))) throw new Stop('foreign-account', 'this device holds notes of another account', undefined, false)
      await this.claimDevice(userId, gen)
      await this.push(userId, gen)
      await this.pull(userId, gen)
      this.live(gen)
      this.set({ phase: 'idle', lastSyncedAt: new Date(this.now()).toISOString(), lastError: null, failures: 0, retryAt: null, initialPull: false })
    } catch (err) {
      if (err instanceof Cancelled || gen !== this.generation) return // reset() already set the state; this cycle is stale
      if (err instanceof Stop) {
        const failures = err.counts ? this.state.failures + 1 : this.state.failures
        const delay = err.delayMs ?? (err.phase === 'waiting' ? backoffDelay(failures) : null)
        this.set({ phase: err.phase, lastError: err.message, failures, retryAt: delay === null ? null : this.now() + delay, initialPull: false })
      } else {
        // A network failure (fetch rejects) or a local database error: back off, never lose the outbox.
        const failures = this.state.failures + 1
        const offline = this.d.online ? !this.d.online() : false
        this.set({
          phase: offline ? 'offline' : 'waiting', lastError: err instanceof Error ? err.message : String(err), failures,
          retryAt: offline ? null : this.now() + backoffDelay(failures), initialPull: false,
        })
      }
    } finally {
      this.pinned = null
    }
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const token = this.d.token()
    if (!token) throw new Stop('auth', 'signed out', undefined, false)
    if (this.pinned !== null && token !== this.pinned) throw new Error(CHANGED)
    // Bounded in time, body included: a request that hangs holds this window's cycle, and with it the lock every other window
    // of the app is waiting for (D-59).
    const limit = new AbortController()
    const timer = setTimeout(() => limit.abort(), this.d.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    try {
      const res = await this.d.fetch(`${this.d.apiUrl}${path}`, { ...init, signal: limit.signal, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } })
      if (res.ok) return await res.json()
      const body = (await res.json().catch(() => ({}))) as { error?: string; reason?: string }
      if (res.status === 401) {
        if (body.reason === 'account-deleted') throw new Stop('account-deleted', 'this account was deleted', undefined, false)
        throw new Stop('auth', 'the server did not accept the session — sign in again', undefined, false)
      }
      if (res.status === 429) {
        const secs = Number(res.headers.get('Retry-After'))
        throw new Stop('waiting', 'too many requests — waiting', Number.isFinite(secs) && secs > 0 ? secs * 1000 : DEFAULT_RETRY_AFTER_MS)
      }
      throw new Error(body.error ?? `HTTP ${res.status}`)
    } catch (err) {
      if (limit.signal.aborted && !(err instanceof Stop)) throw new Error('the server did not answer in time')
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  private async who(): Promise<string> {
    const token = this.d.token()
    // Remembered only for the token it was learned with: the token can change in another window without this one being told.
    if (token && this.identity?.token === token) return this.identity.id
    const me = (await this.call('/me')) as { id?: unknown }
    if (typeof me.id !== 'string') throw new Error('/me returned no account id')
    // The answer belongs to the token that was sent, which may no longer be the one held: remember nothing then, and let the
    // cycle start again under the token there is now.
    if (this.d.token() !== token) throw new Error(CHANGED)
    if (token) this.identity = { token, id: me.id }
    return me.id
  }

  private live(gen: number): void {
    if (gen !== this.generation) throw new Cancelled()
    // Not a reset (this window has not been told yet), but the token is no longer the one this cycle learned the account with.
    // A plain error, not `Cancelled`: nothing resets the state afterwards, so the cycle must end with a phase of its own.
    if (this.pinned !== null && this.d.token() !== this.pinned) throw new Error(CHANGED)
  }

  /**
   * The first cycle that passes the account check claims the device, so the check has something to compare with even if
   * the first pull fails before it commits (review finding C: otherwise a later sign-in as another person would push the
   * first account notes into the new account).
   */
  private async claimDevice(userId: string, gen: number): Promise<void> {
    const { db } = this.d
    await db.transaction('rw', db.syncMeta, async () => {
      this.live(gen)
      const claimed = await db.syncMeta.get(userId)
      this.live(gen) // the read waited for any clear queued ahead of this transaction; a reset it made must win
      if (!claimed) await db.syncMeta.put({ userId, cursor: 0, lastPushAt: null, lastPullAt: null })
    })
  }

  /** D-50: a device whose sync state belongs to a different account never pushes into this one. */
  private async sameAccount(userId: string): Promise<boolean> {
    const metas = await this.d.db.syncMeta.toArray()
    return metas.length === 0 || metas.some((m) => m.userId === userId)
  }

  // ── push ──────────────────────────────────────────────────────────────────

  private async push(userId: string, gen: number): Promise<void> {
    const { db } = this.d
    const cursorAtStart = (await db.syncMeta.get(userId))?.cursor ?? 0
    for (;;) {
      this.live(gen)
      const pending = (await db.outbox.toArray()).filter((r) => !r.rejectedAt)
      if (pending.length === 0) return
      const batch = takeBatch(coalesce(pending))
      const body = (await this.call('/sync/push', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mutations: batch.map((g) => g.mutation) }),
      })) as { results?: PushResult[] }
      const results = body.results
      if (!Array.isArray(results) || results.length !== batch.length) throw new Error('push: the answer does not match the request')

      let moved = 0
      let retried = 0
      for (let i = 0; i < batch.length; i++) {
        const g = batch[i]!
        const r = results[i]!
        if (r.status === 'applied' || r.status === 'duplicate') {
          moved++
          // D-58: a NEW version is always above the account's head, which is at or above this device's cursor. An applied
          // change that was given a version at or below the cursor proves the counter went backwards — even when the device's own
          // pushes have since brought `head` back up to the cursor, where `head < cursor` no longer says so. (A `duplicate`
          // legitimately carries an old version: it proves nothing.) The marker is written NOW: the sweep it starts is finished by
          // whichever cycle comes next, even if this one fails before the pull.
          if (r.status === 'applied' && typeof r.serverVersion === 'number' && r.serverVersion <= cursorAtStart) await this.markRewind(userId, gen)
          await this.acknowledge(g, r.serverVersion, r.status === 'applied', gen)
        } else if (r.status === 'rejected') {
          moved++ // the row leaves the pending set, so the loop moves on (D-27)
          await db.outbox.bulkUpdate(g.seqs.map((seq) => ({ key: seq, changes: { rejectedAt: new Date(this.now()).toISOString(), lastError: r.error ?? 'rejected by the server' } })))
        } else {
          retried++
          await db.outbox.where('seq').anyOf(g.seqs).modify((row) => { row.attempts += 1; row.lastError = 'the server asked to retry' })
        }
      }
      if (retried > 0 && moved === 0) throw new Error('push: the server asked to retry')
      if (retried > 0) throw new Error('push: part of the batch asked to retry')
    }
  }

  /**
   * The server has this change: drop its outbox rows, record the version, and re-base what was queued meanwhile. An `applied`
   * version is stamped even when it is lower than the one held: after a restore the counter restarts below it (D-58), and a
   * stale high version would make the sweep send the row again (A7). A `duplicate` only ever raises it.
   */
  private async acknowledge(g: Group, serverVersion: number | undefined, applied: boolean, gen: number): Promise<void> {
    const { db } = this.d
    await db.transaction('rw', [db.entries, db.outbox, ...recordTables(db)], async () => {
      this.live(gen) // a wiped device must not get this account version stamped back onto it
      await db.outbox.bulkDelete(g.seqs)
      if (typeof serverVersion !== 'number') return
      if (g.recordKind) {
        const table = db.table(RECORD_TABLE[g.recordKind])
        const row = await table.get(g.id)
        if (row && (applied || row.serverVersion === null || row.serverVersion < serverVersion)) await table.update(g.id, { serverVersion })
      } else {
        const entry = await db.entries.get(g.entityId)
        if (entry && (applied || entry.serverVersion === null || entry.serverVersion < serverVersion)) await db.entries.update(g.entityId, { serverVersion })
      }
      // An edit queued while this push was in flight was made on top of THIS version, not the older one it recorded.
      await db.outbox.where('entityId').equals(g.entityId).modify((row) => { row.baseVersion = serverVersion })
    })
  }

  // ── pull ──────────────────────────────────────────────────────────────────

  private async pull(userId: string, gen: number): Promise<void> {
    const { db } = this.d
    const known = await db.syncMeta.get(userId)
    let cursor = known?.cursor ?? 0
    // A one-time pull from 0 (REPULL): rows an older build of this device dropped are fetched again. Upserts are idempotent
    // and a queued local edit still wins, as on any pull. Marked done only after the last page, so an interruption repeats it.
    const repulling = (known?.repull ?? 0) < REPULL
    // The cursor this device had stored: D-58 compares the server's head with it, not with the re-pull's 0, or a restore that
    // lands during the re-pull would go unseen and the notes the server lost would never be put back.
    const stored = cursor
    if (repulling) cursor = 0
    // D-58: a sweep from 0 that finds the notes the server lost. Started when the server's `head` is below the cursor, or by an
    // earlier cycle that did not finish it (the marker on disk). `seen` collects every id the server returns on the way, so the
    // notes it no longer has can be found at the end; it is not kept, so an interrupted sweep starts over from 0.
    let rewound = known?.reconcile === true
    if (rewound) cursor = 0
    const seen = new Set<string>()
    const seenRecords = new Set<string>() // `kind/id`: the sweep must account for records as well as notes
    this.set({ initialPull: cursor === 0 })
    for (;;) {
      const page = (await this.call(`/sync/pull?since=${cursor}&limit=${PULL_PAGE}`)) as PullResponse
      if (!Array.isArray(page.changes) || typeof page.cursor !== 'number') throw new Error('pull: malformed answer')
      // The server's newest version is BELOW where this device thinks it is: the database was restored to an earlier point (or
      // its counter edited). "Versions above N" would hear nothing for ever, and what is written from now on would never
      // arrive. Start again from 0 — upserts are idempotent — once per cycle, so a server that keeps claiming a low head
      // cannot loop the client. An older Worker sends no `head`: nothing changes.
      if (!rewound && typeof page.head === 'number' && page.head < Math.max(cursor, stored)) {
        rewound = true
        cursor = 0
        await this.markRewind(userId, gen)
        this.set({ initialPull: true })
        continue
      }
      const incoming = Array.isArray(page.records) ? page.records : []
      if (rewound) {
        for (const c of page.changes) if (typeof c?.id === 'string') seen.add(c.id)
        for (const r of incoming) if (typeof r?.id === 'string' && typeof r.recordKind === 'string') seenRecords.add(`${r.recordKind}/${r.id}`)
      }
      const next = Math.max(cursor, page.cursor)
      await db.transaction('rw', [db.entries, db.outbox, db.syncMeta, ...recordTables(db)], async () => {
        this.live(gen) // a device cleared while the page was in flight must not receive it
        // A change to an entity with a queued local edit is not applied: the local edit wins locally until it is
        // pushed, and the server decides then (§6.2). The cursor still moves past it.
        const queued = new Set((await db.outbox.toArray()).map((r) => r.entityId))
        this.live(gen) // the read waited for any clear queued ahead of this transaction; a reset it made must win
        if (rewound && (await requeueRestored(db, page.changes, incoming, queued, new Date(this.now()).toISOString()))) this.again = true
        const apply = page.changes.filter((c) => typeof c?.id === 'string' && typeof c.body === 'string' && !queued.has(c.id))
        await db.entries.bulkPut(apply.map((c): Entry => ({
          id: c.id, body: c.body, createdAt: c.createdAt, occurredAt: c.occurredAt ?? null, categoryId: c.categoryId ?? null,
          tags: Array.isArray(c.tags) ? c.tags : [], origin: 'author', updatedAt: c.updatedAt, deletedAt: c.deletedAt ?? null, serverVersion: c.serverVersion,
        })))
        // Records: the same rule as notes (a queued local edit wins until it is pushed), through the shared validator so a
        // malformed row from the server is skipped, never stored.
        for (const kind of RECORD_KINDS) {
          const rows = []
          for (const r of incoming) {
            if (r?.recordKind !== kind || typeof r.id !== 'string' || queued.has(outboxKey(kind, r.id))) continue
            const c = cleanRecord(kind, r)
            if (c.ok) rows.push({ ...flatten(c.value), serverVersion: typeof r.serverVersion === 'number' ? r.serverVersion : null })
            else console.warn(`sync: a ${kind} record from the server was not stored (${c.errors.join('; ')})`) // dropped, cursor moves on: leave a trace
          }
          if (rows.length > 0) await db.table(RECORD_TABLE[kind]).bulkPut(rows)
        }
        const repull = repulling && !page.more ? REPULL : known?.repull
        // While re-pulling, the stored cursor never goes down: an interrupted re-pull starts from 0 again anyway, and a lower
        // cursor on disk would hide a later restore from the check above.
        const keep = repulling && !rewound ? Math.max(next, stored) : next
        await db.syncMeta.put({ userId, cursor: keep, lastPushAt: known?.lastPushAt ?? null, lastPullAt: new Date(this.now()).toISOString(), ...(rewound ? { reconcile: true } : {}), ...(repull ? { repull } : {}) })
      })
      this.set({ pulled: this.state.pulled + page.changes.length + incoming.length })
      if (!page.more) {
        if (rewound) await this.requeueLost(userId, seen, seenRecords, gen)
        return
      }
      if (next <= cursor) throw new Error('pull: the cursor did not advance')
      cursor = next
      await (this.d.yieldNow ?? (() => new Promise<void>((r) => setTimeout(r, 0))))()
    }
  }

  /**
   * The server went back in time (D-58): start the sweep from 0, and write that down BEFORE the first request of it. The sweep
   * takes more than one request; if it is interrupted, the next cycle finds the marker and starts it over — the notes the
   * server lost are still to be put back, and nothing else would say so.
   */
  private async markRewind(userId: string, gen: number): Promise<void> {
    const { db } = this.d
    await db.transaction('rw', db.syncMeta, async () => {
      this.live(gen)
      const known = await db.syncMeta.get(userId)
      this.live(gen) // the read waited for any clear queued ahead of this transaction; a reset it made must win
      await db.syncMeta.put({ ...known, userId, cursor: 0, lastPushAt: known?.lastPushAt ?? null, lastPullAt: known?.lastPullAt ?? null, reconcile: true })
    })
  }

  /**
   * End of a sweep from 0 (D-58): a note on this device that the server did not return — and that has no change waiting — is
   * one the server LOST. Its acknowledged version belongs to a history that no longer exists, so it goes back into the outbox
   * as a new note (base null; a deleted one as a delete) and is uploaded again. Clears the marker in the same transaction.
   */
  private async requeueLost(userId: string, seen: Set<string>, seenRecords: Set<string>, gen: number): Promise<void> {
    const { db } = this.d
    let requeued = 0
    await db.transaction('rw', [db.entries, db.outbox, db.syncMeta, ...recordTables(db)], async () => {
      this.live(gen)
      const waiting = new Set((await db.outbox.toArray()).map((r) => r.entityId))
      this.live(gen) // the read waited for any clear queued ahead of this transaction; a reset it made must win
      // Only the ids are read for all notes; the bodies only for the lost ones.
      const ids = (await db.entries.toCollection().primaryKeys()) as string[]
      const lost = (await db.entries.bulkGet(ids.filter((id) => !seen.has(id) && !waiting.has(id)))).filter((e): e is Entry => !!e)
      for (const e of lost) {
        const { serverVersion: _version, ...payload } = e
        await db.outbox.add({
          entityId: e.id, op: e.deletedAt ? 'delete' : 'upsert', baseVersion: null, payload, attempts: 0, lastError: null,
          queuedAt: new Date(this.now()).toISOString(),
        })
        await db.entries.update(e.id, { serverVersion: null })
        requeued++
      }
      // The same for every record the server did not return: its acknowledged version belongs to a history that is gone.
      for (const kind of RECORD_KINDS) {
        const table = db.table(RECORD_TABLE[kind])
        const ids = (await table.toCollection().primaryKeys()) as string[]
        const rows = (await table.bulkGet(ids.filter((id) => !seenRecords.has(outboxKey(kind, id)) && !waiting.has(outboxKey(kind, id))))).filter(Boolean)
        for (const row of rows) {
          const { serverVersion: _version, ...payload } = row
          await db.outbox.add({
            entityId: outboxKey(kind, row.id), recordKind: kind, op: row.deletedAt ? 'delete' : 'upsert', baseVersion: null, payload, attempts: 0, lastError: null,
            queuedAt: new Date(this.now()).toISOString(),
          })
          await table.update(row.id, { serverVersion: null })
          requeued++
        }
      }
      await db.syncMeta.update(userId, { reconcile: false })
    })
    if (requeued > 0) this.again = true // go round once more now: push what was put back, instead of waiting for the poll
  }

  // ── what the owner can do about a stuck row (D-27) ────────────────────────

  /** Make every rejected row pending again (after the cause was fixed). */
  async retryRejected(): Promise<number> {
    const rejected = (await this.d.db.outbox.toArray()).filter((r) => r.rejectedAt)
    await this.d.db.outbox.bulkUpdate(rejected.map((r) => ({ key: r.seq!, changes: { rejectedAt: null, lastError: null } })))
    return rejected.length
  }

  /** Drop rejected rows. A note that never reached the server is dropped from this device too — there is nowhere else it lives. */
  async discardRejected(seqs?: number[]): Promise<number> {
    const { db } = this.d
    const rows = (await db.outbox.toArray()).filter((r) => r.rejectedAt && (!seqs || seqs.includes(r.seq!)))
    await db.transaction('rw', [db.entries, db.outbox, db.syncMeta, ...recordTables(db)], async () => {
      await db.outbox.bulkDelete(rows.map((r) => r.seq!))
      let refetch = false
      for (const r of rows) {
        const stillQueued = await db.outbox.where('entityId').equals(r.entityId).count()
        if (stillQueued > 0) continue
        // A record is looked up in its own table under its bare id; a note as before.
        const table = r.recordKind ? db.table(RECORD_TABLE[r.recordKind]) : db.entries
        const id = r.recordKind ? recordIdOf(r.recordKind, r.entityId) : r.entityId
        const entry = await table.get(id)
        if (!entry) continue
        if (r.baseVersion === null && entry.serverVersion === null) {
          await table.delete(id) // a note the server never had: nowhere else it lives
        } else if (r.baseVersion !== null) {
          // A discarded EDIT: the local copy holds the refused text, and a pull skipped the server version while the row
          // existed. Drop the local copy and pull again from the start so the server version comes back (finding D).
          await table.delete(id)
          refetch = true
        }
      }
      if (refetch) await db.syncMeta.toCollection().modify((m) => { m.cursor = 0 })
    })
    return rows.length
  }
}
