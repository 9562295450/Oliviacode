import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dayUtc, GraftStore, isSafeExternalUrl } from "../src/store"
import { NotFoundError, ValidationError } from "../src/types"

const stores: GraftStore[] = []
const tempDirs: string[] = []

function fresh(): GraftStore {
  const store = new GraftStore(":memory:")
  stores.push(store)
  return store
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "graft-store-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("organs", () => {
  test("mock organ defaults are filled in", () => {
    const store = fresh()
    const organ = store.upsertOrgan({ id: "mock-a", kind: "mock" }, 1000)
    expect(organ.id).toBe("mock-a")
    expect(organ.baseUrl).toBe("mock://local")
    expect(organ.enabled).toBe(true)
    expect(organ.status).toBe("unknown")
    expect(organ.models).toEqual([])
    expect(organ.priority).toBe(0)
    expect(organ.weight).toBe(1)
    expect(organ.createdAt).toBe(1000)
    expect(organ.updatedAt).toBe(1000)
    const bucket = store.getBucket("mock-a")
    expect(bucket).not.toBeNull()
    expect(bucket!.limitTokens).toBe(0)
    expect(bucket!.resetAt).toBe(1000 + 5 * 60 * 60 * 1000)
  })

  test("rejects bad ids, kinds, urls and out-of-range numbers", () => {
    const store = fresh()
    expect(() => store.upsertOrgan({ id: "bad id!" })).toThrow(ValidationError)
    expect(() => store.upsertOrgan({ id: "a", kind: "wat" as never })).toThrow(ValidationError)
    expect(() => store.upsertOrgan({ id: "a", kind: "openai-compatible" })).toThrow(ValidationError)
    expect(() => store.upsertOrgan({ id: "a", kind: "openai-compatible", baseUrl: "ftp://x" })).toThrow(ValidationError)
    expect(() =>
      store.upsertOrgan({ id: "a", kind: "openai-compatible", baseUrl: "https://user:pass@x.test/v1" }),
    ).toThrow(ValidationError)
    expect(() =>
      store.upsertOrgan({ id: "a", kind: "openai-compatible", baseUrl: "https://x.test", priority: 1.5 }),
    ).toThrow(ValidationError)
    expect(() =>
      store.upsertOrgan({ id: "a", kind: "openai-compatible", baseUrl: "https://x.test", weight: 0 }),
    ).toThrow(ValidationError)
    expect(() =>
      store.upsertOrgan({
        id: "a",
        kind: "openai-compatible",
        baseUrl: "https://x.test",
        bucket: { windowMs: 100 },
      }),
    ).toThrow(ValidationError)
  })

  test("update preserves createdAt, usage and optional secrets", () => {
    const store = fresh()
    store.upsertOrgan(
      {
        id: "relay",
        kind: "openai-compatible",
        baseUrl: "https://relay.example/v1/",
        apiKey: "sk-secret",
        models: ["m1"],
        bucket: { limitTokens: 1000, windowMs: 60_000 },
      },
      1000,
    )
    store.recordSuccessUsage({ organId: "relay", model: "m1", promptTokens: 10, completionTokens: 5, now: 1001 })
    const updated = store.upsertOrgan({ id: "relay", priority: 5 }, 2000)
    expect(updated.createdAt).toBe(1000)
    expect(updated.updatedAt).toBe(2000)
    expect(updated.baseUrl).toBe("https://relay.example/v1")
    expect(updated.apiKey).toBe("sk-secret")
    expect(updated.priority).toBe(5)
    expect(updated.models).toEqual(["m1"])
    expect(store.getBucket("relay")!.usedTokens).toBe(15)
    expect(store.getBucket("relay")!.usedRequests).toBe(1)
  })

  test("changing the bucket window resets usage and reset time", () => {
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock", bucket: { limitRequests: 10, windowMs: 60_000 } }, 1000)
    store.recordSuccessUsage({ organId: "m", model: "x", totalTokens: 50, now: 1001 })
    expect(store.getBucket("m")!.usedTokens).toBe(50)
    store.upsertOrgan({ id: "m", bucket: { windowMs: 120_000 } }, 2000)
    const bucket = store.getBucket("m")!
    expect(bucket.windowMs).toBe(120_000)
    expect(bucket.usedTokens).toBe(0)
    expect(bucket.usedRequests).toBe(0)
    expect(bucket.resetAt).toBe(2000 + 120_000)
    expect(bucket.limitRequests).toBe(10)
  })

  test("enable/disable and remove", () => {
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock" }, 1000)
    const disabled = store.setOrganEnabled("m", false, 1001)
    expect(disabled.enabled).toBe(false)
    expect(disabled.status).toBe("disabled")
    const enabled = store.setOrganEnabled("m", true, 1002)
    expect(enabled.enabled).toBe(true)
    expect(enabled.status).toBe("unknown")
    expect(() => store.setOrganEnabled("nope", false)).toThrow(NotFoundError)
    expect(store.removeOrgan("m")).toBe(true)
    expect(store.removeOrgan("m")).toBe(false)
    expect(store.getBucket("m")).toBeNull()
  })
})

describe("health and buckets", () => {
  test("failures trip a cooldown at the threshold with exponential backoff", () => {
    const store = fresh()
    store.upsertOrgan({ id: "o", kind: "mock", failureThreshold: 2, cooldownMs: 1000 }, 1000)
    let organ = store.recordFailure("o", "boom", { now: 1100 })!
    expect(organ.failureCount).toBe(1)
    expect(organ.status).toBe("degraded")
    expect(organ.cooldownUntil).toBe(0)
    organ = store.recordFailure("o", "boom again", { now: 1200 })!
    expect(organ.failureCount).toBe(2)
    expect(organ.status).toBe("cooldown")
    expect(organ.cooldownUntil).toBe(1200 + 1000)
    expect(organ.lastError).toBe("boom again")
    organ = store.recordFailure("o", "third", { now: 1300 })!
    expect(organ.cooldownUntil).toBe(1300 + 2000)
    expect(store.recoverCooldowns(1399)).toBe(0)
    expect(store.recoverCooldowns(1300 + 2000)).toBe(1)
    organ = store.getOrgan("o")!
    expect(organ.status).toBe("degraded")
    expect(organ.cooldownUntil).toBe(0)
    organ = store.recordSuccess("o", 42.4, 4000)!
    expect(organ.status).toBe("healthy")
    expect(organ.failureCount).toBe(0)
    expect(organ.lastLatencyMs).toBe(42)
    expect(organ.lastError).toBeNull()
  })

  test("rollover advances by whole windows and zeroes counters", () => {
    const store = fresh()
    const windowMs = 10_000
    store.upsertOrgan({ id: "m", kind: "mock", bucket: { limitTokens: 100, windowMs } }, 1000)
    const resetAt = store.getBucket("m")!.resetAt
    expect(resetAt).toBe(11_000)
    store.recordSuccessUsage({ organId: "m", model: "x", totalTokens: 60, now: 2000 })
    expect(store.rolloverBuckets(10_999)).toBe(0)
    // Two full windows past the first reset: 10_999 + 10_000 = 20_999 is the next reset.
    expect(store.rolloverBuckets(10_999 + windowMs * 2)).toBe(1)
    const bucket = store.getBucket("m")!
    expect(bucket.usedTokens).toBe(0)
    expect(bucket.usedRequests).toBe(0)
    expect(bucket.resetAt).toBe(resetAt + windowMs * 2)
  })

  test("resetBucket zeroes usage and schedules the next window", () => {
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock", bucket: { limitRequests: 3, windowMs: 5000 } }, 1000)
    store.recordSuccessUsage({ organId: "m", model: "x", totalTokens: 10, now: 1001 })
    const bucket = store.resetBucket("m", 2000)
    expect(bucket.usedTokens).toBe(0)
    expect(bucket.usedRequests).toBe(0)
    expect(bucket.resetAt).toBe(7000)
    expect(() => store.resetBucket("missing")).toThrow(NotFoundError)
  })

  test("usage events accumulate into the bucket and the summary", () => {
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock" }, 1000)
    store.recordSuccessUsage({
      organId: "m",
      model: "auto",
      promptTokens: 12,
      completionTokens: 8,
      latencyMs: 33.6,
      status: 200,
      now: 1000,
    })
    store.recordSuccessUsage({ organId: "m", model: null, totalTokens: 30, now: 2000 })
    store.recordFailureUsage({ organId: "m", model: "auto", error: "x".repeat(600), status: 502, now: 3000 })
    const summary = store.usageSummary(0)
    expect(summary).toEqual({
      since: 0,
      requests: 3,
      succeeded: 2,
      failed: 1,
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 50,
    })
    expect(store.usageSummary(2500).requests).toBe(1)
    const bucket = store.getBucket("m")!
    expect(bucket.usedTokens).toBe(50)
    expect(bucket.usedRequests).toBe(2)
    expect(store.pruneUsageEvents(2000)).toBe(1)
    expect(store.usageSummary(0).requests).toBe(2)
    expect(() => store.recordSuccessUsage({ organId: "missing", model: null })).toThrow(NotFoundError)
  })
})

describe("sponsors and aggregate events", () => {
  const base = {
    id: "acme",
    slot: "sidebar",
    title: "Acme",
    body: "A static sponsor card",
    clickUrl: "https://acme.example/landing",
    weight: 2,
  }

  test("validates external URLs and time windows", () => {
    const store = fresh()
    expect(isSafeExternalUrl("https://acme.example")).toBe(true)
    expect(isSafeExternalUrl("http://localhost:3000/x")).toBe(true)
    expect(isSafeExternalUrl("http://127.0.0.1:8080")).toBe(true)
    expect(isSafeExternalUrl("http://acme.example")).toBe(false)
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeExternalUrl("https://u:p@acme.example")).toBe(false)
    expect(isSafeExternalUrl("")).toBe(false)

    expect(() => store.upsertSponsor({ ...base, clickUrl: "http://acme.example" })).toThrow(ValidationError)
    expect(() => store.upsertSponsor({ ...base, title: "" })).toThrow(ValidationError)
    expect(() => store.upsertSponsor({ ...base, slot: "bad slot!" })).toThrow(ValidationError)
    expect(() => store.upsertSponsor({ ...base, startsAt: 5000, endsAt: 5000 })).toThrow(ValidationError)
    expect(() => store.upsertSponsor({ ...base, weight: 0 })).toThrow(ValidationError)
  })

  test("upsert, list, toggle, expire and remove", () => {
    const store = fresh()
    const sponsor = store.upsertSponsor({ ...base, imageUrl: "https://acme.example/logo.png", startsAt: 1000, endsAt: 9000 }, 1000)
    expect(sponsor.label).toBe("Sponsored")
    expect(sponsor.active).toBe(true)
    expect(sponsor.createdAt).toBe(1000)
    const updated = store.upsertSponsor({ id: "acme", title: "Acme 2" }, 1500)
    expect(updated.title).toBe("Acme 2")
    expect(updated.clickUrl).toBe(base.clickUrl)
    expect(updated.startsAt).toBe(1000)

    const second = store.upsertSponsor({ ...base, id: "beta", slot: "footer", weight: 5, endsAt: 9100 }, 1500)
    expect(second.slot).toBe("footer")
    expect(store.listSponsors(false).map((s) => s.id)).toEqual(["beta", "acme"])

    store.setSponsorActive("acme", false, 2000)
    expect(store.listSponsors(false).map((s) => s.id)).toEqual(["beta"])
    expect(store.listSponsors(true).length).toBe(2)
    expect(() => store.setSponsorActive("nope", true)).toThrow(NotFoundError)

    // beta expires at t=9100; acme is already inactive.
    expect(store.expireSponsors(9000)).toBe(0)
    expect(store.expireSponsors(9100)).toBe(1)
    expect(store.getSponsor("beta")!.active).toBe(false)
    expect(store.removeSponsor("beta")).toBe(true)
    expect(store.removeSponsor("beta")).toBe(false)
  })

  test("sponsor events aggregate per day and type and validate input", () => {
    const store = fresh()
    store.upsertSponsor(base, 1000)
    const t = Date.UTC(2026, 5, 1, 12, 0, 0)
    store.recordSponsorEvent("acme", "sidebar", "impression", 2, t)
    const row = store.recordSponsorEvent("acme", "sidebar", "impression", 3, t + 1000)
    expect(row.count).toBe(5)
    expect(row.day).toBe("2026-06-01")
    store.recordSponsorEvent("acme", "sidebar", "click", 1, t + 2000)
    store.recordSponsorEvent("acme", "sidebar", "impression", 1, t + 86_400_000)
    const all = store.sponsorEventSummary()
    expect(all.length).toBe(3)
    const day1 = store.sponsorEventSummary({ fromDay: "2026-06-01", toDay: "2026-06-01" })
    expect(day1.length).toBe(2)
    expect(day1.find((e) => e.type === "impression")!.count).toBe(5)
    expect(store.sponsorEventSummary({ sponsorId: "acme", limit: 1 }).length).toBe(1)

    expect(() => store.recordSponsorEvent("acme", "sidebar", "impression", 0)).toThrow(ValidationError)
    expect(() => store.recordSponsorEvent("acme", "sidebar", "impression", 101)).toThrow(ValidationError)
    expect(() => store.recordSponsorEvent("acme", "sidebar", "click", 1.5)).toThrow(ValidationError)
    expect(() => store.recordSponsorEvent("acme", "sidebar", "view" as never, 1)).toThrow(ValidationError)
    expect(() => store.recordSponsorEvent("acme", "footer", "click", 1)).toThrow(ValidationError)
    expect(() => store.recordSponsorEvent("ghost", "sidebar", "click", 1)).toThrow(NotFoundError)
    expect(store.pruneSponsorEvents("2026-06-02")).toBe(2)
    expect(store.sponsorEventSummary().length).toBe(1)
  })

  test("dayUtc returns the UTC calendar day", () => {
    expect(dayUtc(Date.UTC(2026, 0, 2, 23, 59, 59))).toBe("2026-01-02")
    expect(dayUtc(Date.UTC(2026, 0, 3, 0, 0, 0))).toBe("2026-01-03")
  })
})

describe("backup", () => {
  test("backupTo writes a consistent SQLite copy", () => {
    const store = fresh()
    const dir = tempDir()
    store.upsertOrgan({ id: "m", kind: "mock" }, 1000)
    store.upsertSponsor(
      { id: "acme", slot: "sidebar", title: "Acme", body: "Body", clickUrl: "https://acme.example" },
      1000,
    )
    const path = join(dir, "nested", "backup.sqlite")
    expect(store.backupTo(path)).toBe(path)
    expect(existsSync(path)).toBe(true)
    const pristine = new GraftStore(path)
    expect(pristine.counts()).toEqual({ organs: 1, sponsors: 1, activeSponsors: 1 })
    expect(pristine.getOrgan("m")!.kind).toBe("mock")
    pristine.close()
    // Overwrite the same path: VACUUM INTO refuses an existing file, so the store replaces it.
    store.recordSuccessUsage({ organId: "m", model: "x", totalTokens: 5, now: 1001 })
    expect(store.backupTo(path)).toBe(path)
    const second = new GraftStore(path)
    stores.push(second)
    expect(second.getBucket("m")!.usedTokens).toBe(5)
  })
})
