// Deterministic organ scheduler. Priority first, then health, then remaining bucket
// capacity, weight, failure count, latency and least-recently-used rotation. No randomness
// in server routing: the same ledger state always picks the same organ.

import type { GraftStore } from "./store"
import type { Bucket, Organ, OrganStatus } from "./types"

export interface SchedulerOptions {
  model?: string | null
  now?: number
  minTokenReserve?: number
  minRequestReserve?: number
}

export interface Candidate {
  organ: Organ
  bucket: Bucket
  remainingTokens: number | null
  remainingRequests: number | null
  capacityRatio: number
  statusRank: number
  latencyKey: number
  lastUsedKey: number
}

const STATUS_RANK: Record<OrganStatus, number> = {
  healthy: 0,
  unknown: 1,
  degraded: 2,
  cooldown: 3,
  down: 4,
  disabled: 5,
}

export function remainingTokens(bucket: Bucket): number | null {
  if (bucket.limitTokens <= 0) return null
  return Math.max(0, bucket.limitTokens - bucket.usedTokens)
}

export function remainingRequests(bucket: Bucket): number | null {
  if (bucket.limitRequests <= 0) return null
  return Math.max(0, bucket.limitRequests - bucket.usedRequests)
}

export function capacityRatio(bucket: Bucket): number {
  const tokenRatio = bucket.limitTokens > 0 ? Math.max(0, bucket.limitTokens - bucket.usedTokens) / bucket.limitTokens : null
  const requestRatio =
    bucket.limitRequests > 0 ? Math.max(0, bucket.limitRequests - bucket.usedRequests) / bucket.limitRequests : null
  if (tokenRatio === null && requestRatio === null) return 1
  if (tokenRatio === null) return requestRatio!
  if (requestRatio === null) return tokenRatio
  return Math.min(tokenRatio, requestRatio)
}

export function organAcceptsModel(organ: Organ, requestedModel?: string | null): boolean {
  const model = (requestedModel ?? "").trim()
  if (model === "" || model === "auto" || model === "graft" || model === "free") return true
  if (organ.models.length === 0 || organ.models.includes("*") || organ.models.includes(model)) return true
  if (organ.modelMap && Object.prototype.hasOwnProperty.call(organ.modelMap, model)) return true
  return false
}

export function isEligible(
  organ: Organ,
  bucket: Bucket,
  now: number,
  requestedModel?: string | null,
  minTokenReserve = 0,
  minRequestReserve = 0,
): boolean {
  if (!organ.enabled) return false
  if (organ.status === "disabled" || organ.status === "down") return false
  if (organ.cooldownUntil > now) return false
  if (!organAcceptsModel(organ, requestedModel)) return false
  const tokens = remainingTokens(bucket)
  if (tokens !== null && tokens <= minTokenReserve) return false
  const requests = remainingRequests(bucket)
  if (requests !== null && requests <= minRequestReserve) return false
  return true
}

export function makeCandidate(organ: Organ, bucket: Bucket): Candidate {
  const latency = organ.lastLatencyMs
  return {
    organ,
    bucket,
    remainingTokens: remainingTokens(bucket),
    remainingRequests: remainingRequests(bucket),
    capacityRatio: capacityRatio(bucket),
    statusRank: STATUS_RANK[organ.status] ?? 4,
    latencyKey: latency !== null && Number.isFinite(latency) ? latency : Number.POSITIVE_INFINITY,
    lastUsedKey: organ.lastUsedAt ?? Number.NEGATIVE_INFINITY,
  }
}

export function rankCandidates(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort((a, b) => {
    if (b.organ.priority !== a.organ.priority) return b.organ.priority - a.organ.priority
    if (a.statusRank !== b.statusRank) return a.statusRank - b.statusRank
    if (b.capacityRatio !== a.capacityRatio) return b.capacityRatio - a.capacityRatio
    if (b.organ.weight !== a.organ.weight) return b.organ.weight - a.organ.weight
    if (a.organ.failureCount !== b.organ.failureCount) return a.organ.failureCount - b.organ.failureCount
    if (a.latencyKey !== b.latencyKey) return a.latencyKey < b.latencyKey ? -1 : 1
    if (a.lastUsedKey !== b.lastUsedKey) return a.lastUsedKey < b.lastUsedKey ? -1 : 1
    return a.organ.id < b.organ.id ? -1 : a.organ.id > b.organ.id ? 1 : 0
  })
}

export function selectOrgans(store: GraftStore, opts: SchedulerOptions = {}): Candidate[] {
  const now = opts.now ?? Date.now()
  store.rolloverBuckets(now)
  const rows = store.listOrgansWithBuckets()
  const eligible = rows
    .filter(({ organ, bucket }) =>
      isEligible(organ, bucket, now, opts.model, opts.minTokenReserve ?? 0, opts.minRequestReserve ?? 0),
    )
    .map(({ organ, bucket }) => makeCandidate(organ, bucket))
  return rankCandidates(eligible)
}

export function pickOrgan(store: GraftStore, opts: SchedulerOptions = {}): Candidate | null {
  return selectOrgans(store, opts)[0] ?? null
}

/**
 * Earliest moment any enabled organ could become usable again. Used for Retry-After on a
 * 503. Returns null when nothing enabled can ever recover by a timer (disabled/down).
 */
export function nextAvailableAt(store: GraftStore, now = Date.now()): number | null {
  const rows = store.listOrgansWithBuckets()
  let earliest = Number.POSITIVE_INFINITY
  for (const { organ, bucket } of rows) {
    if (!organ.enabled || organ.status === "disabled" || organ.status === "down") continue
    if (organ.cooldownUntil > now) earliest = Math.min(earliest, organ.cooldownUntil)
    const tokensGone = bucket.limitTokens > 0 && bucket.usedTokens >= bucket.limitTokens
    const requestsGone = bucket.limitRequests > 0 && bucket.usedRequests >= bucket.limitRequests
    if ((tokensGone || requestsGone) && bucket.resetAt > now) earliest = Math.min(earliest, bucket.resetAt)
  }
  return Number.isFinite(earliest) ? earliest : null
}

export function resolveModel(organ: Organ, requestedModel?: string | null): string {
  const raw = (requestedModel ?? "").trim()
  const generic = raw === "" || raw === "auto" || raw === "graft" || raw === "free"
  if (!generic) {
    if (organ.modelMap && organ.modelMap[raw]) return organ.modelMap[raw]
    return raw
  }
  if (organ.defaultModel) return organ.defaultModel
  if (organ.modelMap) {
    if (raw && organ.modelMap[raw]) return organ.modelMap[raw]
    if (organ.modelMap.auto) return organ.modelMap.auto
    if (organ.modelMap.free) return organ.modelMap.free
  }
  if (organ.models.length > 0) {
    const first = organ.models.find((model) => model !== "*")
    if (first) return first
  }
  return "graft"
}

export function chatCompletionsUrl(organ: Organ): string {
  const base = organ.baseUrl.replace(/\/+$/, "")
  if (base.endsWith("/chat/completions")) return base
  return `${base}/chat/completions`
}

export function modelsUrl(organ: Organ): string {
  const base = organ.baseUrl.replace(/\/+$/, "")
  if (base.endsWith("/chat/completions")) return `${base.slice(0, -"/chat/completions".length)}/models`
  if (base.endsWith("/models")) return base
  return `${base}/models`
}
