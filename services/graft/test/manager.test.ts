import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AutoManager, probeOrgans, runManagerTick } from "../src/manager"
import { GraftStore } from "../src/store"

const stores: GraftStore[] = []
const tempDirs: string[] = []

function fresh(): GraftStore {
  const store = new GraftStore(":memory:")
  stores.push(store)
  return store
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "graft-manager-"))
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

const DAY_MS = 24 * 60 * 60 * 1000

describe("probeOrgans", () => {
  test("mock organs succeed and upstream probes use /models with auth", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", kind: "mock" }, 1000)
    store.upsertOrgan(
      {
        id: "up",
        kind: "openai-compatible",
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-probe",
        healthUrl: "https://relay.example/healthz",
      },
      1000,
    )
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        auth: (init?.headers as Record<string, string>).authorization ?? null,
      })
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    const result = await probeOrgans(store, { now: 2000, fetchImpl })
    expect(result.ok).toBe(2)
    expect(result.fail).toBe(0)
    expect(result.results.map((r) => r.organId)).toEqual(["mock-a", "up"])
    expect(calls).toEqual([{ url: "https://relay.example/healthz", auth: "Bearer sk-probe" }])
    expect(store.getOrgan("mock-a")!.status).toBe("healthy")
    expect(store.getOrgan("up")!.status).toBe("healthy")
  })

  test("non-2xx and network errors records failures and skip disabled organs", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "a-500", kind: "openai-compatible", baseUrl: "https://a.example/v1" }, 1000)
    store.upsertOrgan({ id: "b-throw", kind: "openai-compatible", baseUrl: "https://b.example/v1" }, 1000)
    store.upsertOrgan({ id: "off", kind: "mock", enabled: false }, 1000)
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).includes("a.example")) return new Response("nope", { status: 503 })
      throw new Error("connection refused")
    }) as unknown as typeof fetch
    const result = await probeOrgans(store, { now: 2000, fetchImpl })
    expect(result.ok).toBe(0)
    expect(result.fail).toBe(2)
    expect(result.results.find((r) => r.organId === "a-500")!.status).toBe(503)
    expect(result.results.find((r) => r.organId === "b-throw")!.error).toContain("connection refused")
    expect(store.getOrgan("a-500")!.failureCount).toBe(1)
    expect(store.getOrgan("b-throw")!.failureCount).toBe(1)
    expect(store.getOrgan("off")!.status).toBe("disabled")
    expect(result.results.find((r) => r.organId === "off")).toBeUndefined()
  })
})

describe("runManagerTick", () => {
  test("rolls buckets, recovers cooldowns and expires sponsors", async () => {
    const now = Date.UTC(2026, 5, 10, 12, 0, 0)
    const store = fresh()
    store.upsertOrgan(
      { id: "expired-bucket", kind: "mock", bucket: { limitRequests: 2, windowMs: 1000 } },
      now - 5000,
    )
    store.recordSuccessUsage({ organId: "expired-bucket", model: "x", now: now - 100 })
    store.upsertOrgan(
      { id: "cooling", kind: "mock", failureThreshold: 1, cooldownMs: 1000 },
      now - 5000,
    )
    store.recordFailure("cooling", "boom", { now: now - 5000 })
    store.upsertSponsor(
      { id: "ended", slot: "sidebar", title: "T", body: "B", clickUrl: "https://e.example", endsAt: now - 1 },
      now - 5000,
    )
    store.upsertSponsor(
      { id: "active", slot: "sidebar", title: "T", body: "B", clickUrl: "https://a.example", endsAt: now + 60_000 },
      now - 5000,
    )

    const report = await runManagerTick(store, { now })
    expect(report.rolledBuckets).toBe(1)
    expect(report.recoveredCooldowns).toBe(1)
    expect(report.expiredSponsors).toBe(1)
    expect(report.probed).toBe(0)
    expect(report.errors).toEqual([])
    expect(store.getBucket("expired-bucket")!.usedRequests).toBe(0)
    expect(store.getOrgan("cooling")!.status).toBe("degraded")
    expect(store.getSponsor("ended")!.active).toBe(false)
    expect(store.getSponsor("active")!.active).toBe(true)
    expect(store.getMeta("last_tick_at")).toBe(String(now))
    const saved = JSON.parse(store.getMeta("last_tick_report")!) as { at: number }
    expect(saved.at).toBe(now)
  })

  test("prunes old sponsor and usage events based on retention", async () => {
    const now = Date.UTC(2026, 7, 1, 12, 0, 0)
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock" }, now - 100 * DAY_MS)
    store.upsertSponsor(
      { id: "sp", slot: "sidebar", title: "T", body: "B", clickUrl: "https://s.example" },
      now - 100 * DAY_MS,
    )
    store.recordSponsorEvent("sp", "sidebar", "impression", 1, now - 60 * DAY_MS)
    store.recordSponsorEvent("sp", "sidebar", "impression", 1, now - DAY_MS)
    store.recordSuccessUsage({ organId: "m", model: "x", now: now - 40 * DAY_MS })
    store.recordSuccessUsage({ organId: "m", model: "x", now: now - 2 * DAY_MS })

    const report = await runManagerTick(store, {
      now,
      eventRetentionDays: 30,
      usageRetentionDays: 14,
    })
    expect(report.prunedSponsorEvents).toBe(1)
    expect(report.prunedUsageEvents).toBe(1)
    expect(report.errors).toEqual([])
    expect(store.sponsorEventSummary().length).toBe(1)
    expect(store.usageSummary(0).requests).toBe(1)
  })

  test("writes a daily backup once and rotates older files", async () => {
    const base = tempDir()
    const backupDir = join(base, "backups")
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock" }, 0)
    const day1 = Date.UTC(2026, 4, 1, 12, 0, 0)
    const first = await runManagerTick(store, { now: day1, backupDir, backupKeep: 2 })
    expect(first.backupPath).not.toBeNull()
    expect(existsSync(first.backupPath!)).toBe(true)
    expect(first.errors).toEqual([])
    expect(readdirSync(backupDir).length).toBe(1)

    const second = await runManagerTick(store, { now: day1 + 3600_000, backupDir, backupKeep: 2 })
    expect(second.backupPath).toBeNull()
    expect(readdirSync(backupDir).length).toBe(1)

    const day2 = day1 + DAY_MS
    const third = await runManagerTick(store, { now: day2, backupDir, backupKeep: 2 })
    expect(third.backupPath).not.toBeNull()
    expect(readdirSync(backupDir).length).toBe(2)

    const day3 = day2 + DAY_MS
    const fourth = await runManagerTick(store, { now: day3, backupDir, backupKeep: 2 })
    expect(fourth.backupPath).not.toBeNull()
    expect(fourth.backupRemoved).toBe(1)
    const files = readdirSync(backupDir).sort()
    expect(files.length).toBe(2)
    expect(files.at(-1)).toBe(fourth.backupPath!.split(/[\\/]/).at(-1)!)

    const restored = new GraftStore(fourth.backupPath!)
    stores.push(restored)
    expect(restored.getOrgan("m")!.kind).toBe("mock")
  })

  test("probe option runs health checks inside the tick", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", kind: "mock" }, 1000)
    const report = await runManagerTick(store, { now: 2000, probe: true })
    expect(report.probed).toBe(1)
    expect(report.probedOk).toBe(1)
    expect(report.probedFail).toBe(0)
  })
})

describe("AutoManager", () => {
  test("runOnce probes first and then respects the probe interval", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", kind: "mock" }, 1000)
    const dir = tempDir()
    const manager = new AutoManager(store, {
      backupDir: dir,
      backupKeep: 2,
      tickMs: 60_000,
      probeIntervalMs: 300_000,
      log: () => {},
    })
    try {
      const first = await manager.runOnce()
      expect(first).not.toBeNull()
      if (!first) throw new Error("expected report")
      expect(first.probed).toBe(1)
      expect(first.backupPath).not.toBeNull()
      const second = await manager.runOnce()
      expect(second).not.toBeNull()
      if (!second) throw new Error("expected report")
      expect(second.probed).toBe(0)
      expect(second.backupPath).toBeNull()
      const forced = await manager.runOnce(true)
      expect(forced!.probed).toBe(1)
      const meta = JSON.parse(store.getMeta("last_tick_report")!) as { probed: number }
      expect(meta.probed).toBe(1)
    } finally {
      manager.stop()
    }
  })

  test("skips overlapping ticks", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "up", kind: "openai-compatible", baseUrl: "https://slow.example/v1" }, 1000)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const fetchImpl = (async () => {
      await gate
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    const manager = new AutoManager(store, { fetchImpl, log: () => {} })
    try {
      const inFlight = manager.runOnce(true)
      const skipped = await manager.runOnce(true)
      expect(skipped).toBeNull()
      release()
      const report = await inFlight
      expect(report).not.toBeNull()
      expect(report!.probedOk).toBe(1)
    } finally {
      manager.stop()
    }
  })
})
