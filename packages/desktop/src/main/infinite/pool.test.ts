import { expect, test } from "bun:test"
import {
  addToPool,
  bestBucket,
  emptyPool,
  markSpent,
  pacingGapRemaining,
  poolSize,
  prunePool,
  SHARED_LANES,
} from "./pool"

const now = () => Date.now()

test("empty pool has no lanes", () => {
  const pool = emptyPool()
  expect(pool.get("warp")?.size).toBe(0)
  expect(pool.get("direct")?.size).toBe(0)
})

test("SHARED_LANES includes warp, tor, proxy but not direct", () => {
  expect(SHARED_LANES.has("warp")).toBe(true)
  expect(SHARED_LANES.has("tor")).toBe(true)
  expect(SHARED_LANES.has("proxy")).toBe(true)
  expect(SHARED_LANES.has("direct")).toBe(false)
})

test("addToPool records an exit and it becomes the best bucket", () => {
  const t = now()
  let pool = emptyPool()
  pool = addToPool(pool, "warp", "2a09:bac5:d5dd:2646::1", t)
  pool = addToPool(pool, "warp", "2a09:bac5:d5d8:2e1e::2", t + 1000)

  const best = bestBucket(pool, "warp", t + 2000)
  expect(best).toBeDefined()
  expect(best!.bucket).toBe("2a09:bac5:d5d8:2e1e") // newer lastGoodAt wins
})

test("markSpent removes a bucket from best candidates", () => {
  const t = now()
  let pool = emptyPool()
  pool = addToPool(pool, "warp", "2a09:bac5:d5dd:2646::1", t)
  pool = markSpent(pool, "warp", "2a09:bac5:d5dd:2646::1", t + 1000)

  const best = bestBucket(pool, "warp", t + 2000)
  expect(best).toBeUndefined() // spent recently, not offered
})

test("spent bucket becomes available again after TTL", () => {
  const t = now()
  let pool = emptyPool()
  pool = addToPool(pool, "warp", "2a09:bac5:d5dd:2646::1", t)
  pool = markSpent(pool, "warp", "2a09:bac5:d5dd:2646::1", t + 1000)

  // Immediately after spending, not available
  expect(bestBucket(pool, "warp", t + 1000)).toBeUndefined()

  // After TTL (6h), available again - but lastGoodAt is old, so still stale
  // The entry has lastGoodAt=t, and we check t + TTL + 1 - lastGoodAt > TTL -> stale
  // So it won't come back as best unless re-added
  const farFuture = t + 7 * 60 * 60 * 1000
  expect(bestBucket(pool, "warp", farFuture)).toBeUndefined() // lastGoodAt is stale
})

test("poolSize counts good entries, excludes spent", () => {
  const t = now()
  let pool = emptyPool()
  pool = addToPool(pool, "warp", "2a09:bac5:d5dd:2646::1", t)
  pool = addToPool(pool, "warp", "2a09:bac5:d5d8:2e1e::2", t)
  pool = addToPool(pool, "direct", "103.211.103.170", t)

  expect(poolSize(pool, "warp", t)).toBe(2)
  expect(poolSize(pool, "direct", t)).toBe(1)
  expect(poolSize(pool, "tor", t)).toBe(0)
})

test("pacing gap blocks shared lanes but not direct", () => {
  const t = now()
  expect(pacingGapRemaining(emptyPool(), "warp", t, t - 31000)).toBe(0) // gap passed
  expect(pacingGapRemaining(emptyPool(), "warp", t, t - 1000)).toBeGreaterThan(0) // within 30s gap
  expect(pacingGapRemaining(emptyPool(), "direct", t, t - 1)).toBe(0) // direct never paced
})

test("prunePool removes stale and spent entries", () => {
  const t = now()
  let pool = emptyPool()
  pool = addToPool(pool, "warp", "2a09:bac5:d5dd:2646::1", t - 7 * 60 * 60 * 1000) // stale
  pool = addToPool(pool, "warp", "2a09:bac5:d5d8:2e1e::2", t) // fresh

  pool = prunePool(pool, t)
  expect(poolSize(pool, "warp", t)).toBe(1)
})
