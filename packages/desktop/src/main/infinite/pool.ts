/**
 * Egress pool — oliviacode's own, learned from its own history.
 *
 * This is not openhop's AAAA-record fetch. Oliviacode does not ask upstream for a
 * list of addresses and then burn through them. Instead the pool is built from the
 * rotations the engine has already made: every exit that passed its probe enters the
 * pool for its lane; every exit that the provider refused leaves. The pool is memory,
 * not a subscription.
 *
 * Three ideas, each one a lever:
 *
 * 1. Learned membership — an exit is in the pool because the engine used it and it
 *    answered. It leaves because the provider refused it or its bucket went spent.
 *    Nothing external is trusted.
 *
 * 2. Pacing — WARP and Tor are shared pools. Buying a new exit on them back-to-back
 *    tends to land on addresses other people already spent. A short gap between
 *    shared-lane acquisitions lets the provider recycle addresses, and it keeps the
 *    engine from spinning its wheels at busy hours.
 *
 * 3. Pre-test before commit — before the engine switches onto a new exit, it probes
 *    it once. A spent exit never becomes the session's exit; the engine tries the
 *    next candidate instead of rotating into a wall.
 */

import { exitBucket } from "./recovery"

/** How long a learned exit stays in the pool before it must be re-proven. */
export const POOL_TTL_MS = 6 * 60 * 60 * 1000

/** Minimum gap between two acquisitions on a shared lane (WARP, Tor, proxy). */
export const SHARED_LANE_GAP_MS = 30 * 1000

/** Lanes whose addresses are shared with other users, so pacing applies. */
export const SHARED_LANES: ReadonlySet<string> = new Set(["warp", "tor", "proxy"])

/** One exit the engine has seen and its standing in the pool. */
export type PoolEntry = {
  readonly bucket: string
  /** Last time this exit answered successfully. */
  readonly lastGoodAt: number
  /** Last time the provider refused it. */
  readonly lastSpentAt: number | null
  /** How many times the engine has used this exit. */
  readonly uses: number
}

/** The pool: per lane, bucket → entry. */
export type Pool = ReadonlyMap<string, Map<string, PoolEntry>>

export function emptyPool(): Pool {
  return new Map([["warp", new Map()], ["tor", new Map()], ["proxy", new Map()], ["direct", new Map()]])
}

export function poolEntry(pool: Pool, lane: string, bucket: string): PoolEntry | undefined {
  return pool.get(lane)?.get(bucket)
}

export function addToPool(pool: Pool, lane: string, ip: string, now: number): Pool {
  const bucket = exitBucket(ip)
  if (!bucket) return pool

  const lanePool = pool.get(lane) ?? new Map()
  const existing = lanePool.get(bucket)

  const entry: PoolEntry = existing
    ? { ...existing, lastGoodAt: now, uses: existing.uses + 1, lastSpentAt: null }
    : { bucket, lastGoodAt: now, lastSpentAt: null, uses: 1 }

  const next = new Map(lanePool)
  next.set(bucket, entry)
  const nextPool = new Map(pool)
  nextPool.set(lane, next)
  return nextPool
}

/** Record that a bucket refused, so the pool stops offering it. */
export function markSpent(pool: Pool, lane: string, ip: string, now: number): Pool {
  const bucket = exitBucket(ip)
  if (!bucket) return pool

  const lanePool = pool.get(lane)
  if (!lanePool) return pool

  const existing = lanePool.get(bucket)
  if (!existing) return pool

  const entry: PoolEntry = { ...existing, lastSpentAt: now }

  const next = new Map(lanePool)
  next.set(bucket, entry)
  const nextPool = new Map(pool)
  nextPool.set(lane, next)
  return nextPool
}

/** The best bucket on a lane right now: good recently, not spent, not pacing-blocked. */
export function bestBucket(
  pool: Pool,
  lane: string,
  now: number,
  excludes: ReadonlySet<string> = new Set(),
): { bucket: string; entry: PoolEntry } | undefined {
  const lanePool = pool.get(lane)
  if (!lanePool) return undefined

  let best: { bucket: string; entry: PoolEntry } | undefined

  for (const [bucket, entry] of lanePool) {
    if (excludes.has(bucket)) continue

    // Spent recently: don't offer it until its bucket has had time to reset.
    if (entry.lastSpentAt !== null && now - entry.lastSpentAt < POOL_TTL_MS) continue

    // Stale: never proven good, or proven good too long ago.
    if (entry.lastGoodAt === 0 || now - entry.lastGoodAt > POOL_TTL_MS) continue

    if (!best || entry.lastGoodAt > best.entry.lastGoodAt || entry.uses < best.entry.uses) {
      best = { bucket, entry }
    }
  }

  return best
}

/** Whether a shared lane is pacing-blocked right now: too soon since its last acquisition. */
export function isPacingBlocked(pool: Pool, lane: string, now: number, lastAcquiredAt: number): boolean {
  if (!SHARED_LANES.has(lane)) return false
  return now - lastAcquiredAt < SHARED_LANE_GAP_MS
}

/** How long until the shared-lane pacing gap opens. */
export function pacingGapRemaining(pool: Pool, lane: string, now: number, lastAcquiredAt: number): number {
  if (!SHARED_LANES.has(lane)) return 0
  const remaining = lastAcquiredAt + SHARED_LANE_GAP_MS - now
  return remaining > 0 ? remaining : 0
}

/** Prune entries whose TTL has expired, so the pool does not grow without bound. */
export function prunePool(pool: Pool, now: number): Pool {
  const next = new Map(pool)

  for (const [lane, lanePool] of pool) {
    const pruned = new Map<string, PoolEntry>()

    for (const [bucket, entry] of lanePool) {
      const stale = now - entry.lastGoodAt > POOL_TTL_MS
      const spent = entry.lastSpentAt !== null && now - entry.lastSpentAt > POOL_TTL_MS

      if (!stale || !spent) pruned.set(bucket, entry)
    }

    next.set(lane, pruned)
  }

  return next
}

/** How many entries the pool holds on a lane, excluding ones known spent. */
export function poolSize(pool: Pool, lane: string, now: number): number {
  const lanePool = pool.get(lane)
  if (!lanePool) return 0

  let n = 0
  for (const entry of lanePool.values()) {
    if (entry.lastSpentAt !== null && now - entry.lastSpentAt < POOL_TTL_MS) continue
    if (now - entry.lastGoodAt > POOL_TTL_MS) continue
    n += 1
  }
  return n
}
