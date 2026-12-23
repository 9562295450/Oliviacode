import { afterEach, describe, expect, test } from "bun:test"
import { GraftStore } from "../src/store"
import {
  capacityRatio,
  chatCompletionsUrl,
  isEligible,
  makeCandidate,
  modelsUrl,
  nextAvailableAt,
  organAcceptsModel,
  pickOrgan,
  rankCandidates,
  remainingRequests,
  remainingTokens,
  resolveModel,
  selectOrgans,
} from "../src/scheduler"
import type { Bucket, Organ } from "../src/types"

const stores: GraftStore[] = []

function fresh(): GraftStore {
  const store = new GraftStore(":memory:")
  stores.push(store)
  return store
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {}
  }
})

function organ(overrides: Partial<Organ> = {}): Organ {
  return {
    id: "organ",
    name: "Organ",
    kind: "openai-compatible",
    lane: "relay",
    baseUrl: "https://organ.example/v1",
    apiKey: null,
    models: [],
    modelMap: null,
    defaultModel: null,
    priority: 0,
    weight: 1,
    timeoutMs: 60_000,
    enabled: true,
    status: "unknown",
    cooldownMs: 300_000,
    failureThreshold: 3,
    failureCount: 0,
    cooldownUntil: 0,
    lastError: null,
    lastSuccessAt: null,
    lastLatencyMs: null,
    lastUsedAt: null,
    healthUrl: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function bucket(overrides: Partial<Bucket> = {}): Bucket {
  return {
    organId: "organ",
    limitTokens: 0,
    limitRequests: 0,
    usedTokens: 0,
    usedRequests: 0,
    windowMs: 300_000,
    resetAt: 1_000_000,
    updatedAt: 0,
    ...overrides,
  }
}

describe("model matching", () => {
  test("empty models, wildcard and explicit lists", () => {
    expect(organAcceptsModel(organ(), "whatever")).toBe(true)
    expect(organAcceptsModel(organ({ models: ["*"] }), "anything")).toBe(true)
    const limited = organ({ models: ["gpt-a", "gpt-b"] })
    expect(organAcceptsModel(limited, "gpt-a")).toBe(true)
    expect(organAcceptsModel(limited, "gpt-c")).toBe(false)
    expect(organAcceptsModel(limited, "auto")).toBe(true)
    expect(organAcceptsModel(limited, "graft")).toBe(true)
    expect(organAcceptsModel(limited, "free")).toBe(true)
    expect(organAcceptsModel(limited, "")).toBe(true)
    expect(organAcceptsModel(limited, undefined)).toBe(true)
  })

  test("modelMap keys are accepted even when not in models", () => {
    const mapped = organ({ models: ["upstream-a"], modelMap: { "fast-model": "upstream-a" } })
    expect(organAcceptsModel(mapped, "fast-model")).toBe(true)
    expect(organAcceptsModel(mapped, "upstream-a")).toBe(true)
    expect(organAcceptsModel(mapped, "other")).toBe(false)
  })

  test("resolveModel maps requested names and falls back", () => {
    const mapped = organ({
      models: ["upstream-a", "upstream-b"],
      modelMap: { "fast-model": "upstream-a", auto: "upstream-b" },
      defaultModel: "upstream-b",
    })
    expect(resolveModel(mapped, "fast-model")).toBe("upstream-a")
    expect(resolveModel(mapped, "upstream-b")).toBe("upstream-b")
    expect(resolveModel(mapped, "auto")).toBe("upstream-b")
    expect(resolveModel(mapped, "free")).toBe("upstream-b")
    expect(resolveModel(mapped, "")).toBe("upstream-b")
    expect(resolveModel(mapped, undefined)).toBe("upstream-b")
    expect(resolveModel(organ({ models: ["first", "second"] }), "auto")).toBe("first")
    expect(resolveModel(organ({ models: ["*"] }), "free")).toBe("graft")
    expect(resolveModel(organ({ models: ["*"], defaultModel: "fallback" }), "free")).toBe("fallback")
  })
})

describe("bucket capacity", () => {
  test("remaining and capacity ratio with zero and non-zero limits", () => {
    expect(remainingTokens(bucket())).toBeNull()
    expect(remainingRequests(bucket({ limitRequests: 4, usedRequests: 1 }))).toBe(3)
    expect(capacityRatio(bucket())).toBe(1)
    expect(capacityRatio(bucket({ limitTokens: 100, usedTokens: 25 }))).toBeCloseTo(0.75)
    expect(capacityRatio(bucket({ limitTokens: 100, usedTokens: 25, limitRequests: 4, usedRequests: 3 }))).toBeCloseTo(0.25)
    expect(capacityRatio(bucket({ limitRequests: 10, usedRequests: 20 }))).toBe(0)
  })

  test("eligibility excludes disabled, down, cooling, exhausted and mismatched organs", () => {
    const now = 10_000
    const ok = bucket()
    expect(isEligible(organ(), ok, now)).toBe(true)
    expect(isEligible(organ({ enabled: false }), ok, now)).toBe(false)
    expect(isEligible(organ({ status: "disabled" }), ok, now)).toBe(false)
    expect(isEligible(organ({ status: "down" }), ok, now)).toBe(false)
    expect(isEligible(organ({ status: "cooldown", cooldownUntil: now + 1 }), ok, now)).toBe(false)
    expect(isEligible(organ({ status: "cooldown", cooldownUntil: now }), ok, now)).toBe(true)
    expect(isEligible(organ(), bucket({ limitTokens: 10, usedTokens: 10 }), now)).toBe(false)
    expect(isEligible(organ(), bucket({ limitRequests: 2, usedRequests: 2 }), now)).toBe(false)
    expect(isEligible(organ(), bucket({ limitTokens: 10, usedTokens: 9 }), now, null, 1)).toBe(false)
    expect(isEligible(organ(), bucket({ limitTokens: 10, usedTokens: 8 }), now, null, 1)).toBe(true)
    expect(isEligible(organ({ models: ["a"] }), ok, now, "b")).toBe(false)
    expect(isEligible(organ({ models: ["a"] }), ok, now, "a")).toBe(true)
  })
})

describe("ranking", () => {
  test("priority, status, capacity, weight, failures, latency, LRU, id", () => {
    const base = makeCandidate(organ({ id: "base" }), bucket())
    const higherPriority = makeCandidate(organ({ id: "prio", priority: 5 }), bucket())
    expect(rankCandidates([base, higherPriority]).map((c) => c.organ.id)).toEqual(["prio", "base"])

    const healthy = makeCandidate(organ({ id: "healthy", status: "healthy" }), bucket())
    const unknown = makeCandidate(organ({ id: "unknown", status: "unknown" }), bucket())
    const degraded = makeCandidate(organ({ id: "degraded", status: "degraded" }), bucket())
    expect(rankCandidates([degraded, unknown, healthy]).map((c) => c.organ.id)).toEqual([
      "healthy",
      "unknown",
      "degraded",
    ])

    const fuller = makeCandidate(organ({ id: "fuller" }), bucket({ limitTokens: 100, usedTokens: 80 }))
    const emptier = makeCandidate(organ({ id: "emptier" }), bucket({ limitTokens: 100, usedTokens: 10 }))
    expect(rankCandidates([fuller, emptier]).map((c) => c.organ.id)).toEqual(["emptier", "fuller"])

    const heavy = makeCandidate(organ({ id: "heavy", weight: 3 }), bucket())
    const light = makeCandidate(organ({ id: "light", weight: 1 }), bucket())
    expect(rankCandidates([light, heavy]).map((c) => c.organ.id)).toEqual(["heavy", "light"])

    const fresh = makeCandidate(organ({ id: "fresh", failureCount: 0 }), bucket())
    const failed = makeCandidate(organ({ id: "failed", failureCount: 2 }), bucket())
    expect(rankCandidates([failed, fresh]).map((c) => c.organ.id)).toEqual(["fresh", "failed"])

    const fast = makeCandidate(organ({ id: "fast", lastLatencyMs: 100 }), bucket())
    const slow = makeCandidate(organ({ id: "slow", lastLatencyMs: 900 }), bucket())
    expect(rankCandidates([slow, fast]).map((c) => c.organ.id)).toEqual(["fast", "slow"])

    const cold = makeCandidate(organ({ id: "cold", lastUsedAt: 1000 }), bucket())
    const hot = makeCandidate(organ({ id: "hot", lastUsedAt: 9000 }), bucket())
    expect(rankCandidates([hot, cold]).map((c) => c.organ.id)).toEqual(["cold", "hot"])

    const a = makeCandidate(organ({ id: "aaa" }), bucket())
    const b = makeCandidate(organ({ id: "bbb" }), bucket())
    expect(rankCandidates([b, a]).map((c) => c.organ.id)).toEqual(["aaa", "bbb"])
  })

  test("selectOrgans rolls over buckets and returns ranked eligible organs", () => {
    const store = fresh()
    store.upsertOrgan({ id: "slow", kind: "mock", priority: 1, weight: 1 }, 1000)
    store.upsertOrgan(
      { id: "exhausted", kind: "mock", priority: 9, bucket: { limitRequests: 1, windowMs: 60_000 } },
      1000,
    )
    store.upsertOrgan(
      { id: "fresh", kind: "mock", priority: 2, weight: 1, bucket: { limitRequests: 10, windowMs: 60_000 } },
      1000,
    )
    store.recordSuccessUsage({ organId: "exhausted", model: "x", now: 1001 })
    store.recordSuccessUsage({ organId: "fresh", model: "x", now: 1001 })
    // fresh has 90% capacity left, slow carries the unlimited bucket ratio 1.0.
    const ranked = selectOrgans(store, { now: 1002 })
    expect(ranked.map((c) => c.organ.id)).toEqual(["fresh", "slow"])
    expect(pickOrgan(store, { now: 1002 })!.organ.id).toBe("fresh")
    // After the window closes, the exhausted top-priority organ comes back.
    const later = selectOrgans(store, { now: 1000 + 60_000 + 1 })
    expect(later[0].organ.id).toBe("exhausted")
  })
})

describe("nextAvailableAt", () => {
  test("returns the earliest cooldown or bucket reset", () => {
    const store = fresh()
    store.upsertOrgan({ id: "a", kind: "mock", bucket: { limitRequests: 1, windowMs: 60_000 } }, 1000)
    store.upsertOrgan({ id: "b", kind: "mock", failureThreshold: 1, cooldownMs: 5000 }, 1000)
    store.recordSuccessUsage({ organId: "a", model: "x", now: 1001 })
    // a resets at 61_000; b cools down until 6_000 when it fails at t=1000.
    store.recordFailure("b", "boom", { now: 1000 })
    expect(nextAvailableAt(store, 2000)).toBe(1000 + 5000)
    expect(nextAvailableAt(store, 6000)).toBe(1000 + 60_000)
    expect(nextAvailableAt(store, 61_000)).toBeNull()
  })

  test("ignores disabled and down organs", () => {
    const store = fresh()
    store.upsertOrgan({ id: "a", kind: "mock", enabled: false }, 0)
    const raw = store.db.query("UPDATE organs SET status = 'down' WHERE id = 'a'").run()
    expect(raw.changes).toBe(1)
    expect(nextAvailableAt(store, 0)).toBeNull()
  })
})

describe("URL helpers", () => {
  test("chat completions and models URLs", () => {
    expect(chatCompletionsUrl(organ({ baseUrl: "https://x.example/v1" }))).toBe("https://x.example/v1/chat/completions")
    expect(chatCompletionsUrl(organ({ baseUrl: "https://x.example/v1/" }))).toBe("https://x.example/v1/chat/completions")
    expect(chatCompletionsUrl(organ({ baseUrl: "https://x.example/v1/chat/completions" }))).toBe(
      "https://x.example/v1/chat/completions",
    )
    expect(modelsUrl(organ({ baseUrl: "https://x.example/v1" }))).toBe("https://x.example/v1/models")
    expect(modelsUrl(organ({ baseUrl: "https://x.example/v1/chat/completions" }))).toBe("https://x.example/v1/models")
    expect(modelsUrl(organ({ baseUrl: "https://x.example/v1/models" }))).toBe("https://x.example/v1/models")
  })
})
