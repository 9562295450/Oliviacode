// The GRAFT ledger: organs, quota buckets, sponsors, aggregate sponsor events and usage.
// All state lives in SQLite via bun:sqlite. Methods are synchronous and fail closed.

import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import { openDatabase } from "./db"
import {
  API_KEY_ID_RE,
  API_KEY_PREFIX,
  DEFAULT_API_KEY_LIMIT_REQUESTS,
  DEFAULT_API_KEY_LIMIT_TOKENS,
  DEFAULT_WINDOW_MS,
  MAX_SPONSOR_EVENT_COUNT,
  ORGAN_ID_RE,
  SLOT_RE,
  SPONSOR_ID_RE,
  SPONSOR_LABEL,
  NotFoundError,
  ValidationError,
  isOrganKind,
  type ApiKey,
  type ApiKeyInput,
  type ApiKeyUsage,
  type Bucket,
  type BucketConfig,
  type BucketInput,
  type CreatedApiKey,
  type Organ,
  type OrganInput,
  type OrganKind,
  type OrganStatus,
  type Sponsor,
  type SponsorEventRow,
  type SponsorEventType,
  type SponsorInput,
  type UsageEventInput,
  type UsageEventRow,
  type UsageSummary,
} from "./types"

type Row = Record<string, unknown>

export function dayUtc(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10)
}

function numeric(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function nullableNumeric(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = numeric(value, Number.NaN)
  return Number.isFinite(n) ? n : null
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length === 0) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === "string")
  } catch {
    return []
  }
}

function parseModelMap(raw: unknown): Record<string, string> | null {
  if (typeof raw !== "string" || raw.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value
    }
    return Object.keys(out).length > 0 ? out : null
  } catch {
    return null
  }
}

function normalizeBaseUrl(raw: string): string {
  const value = raw.trim()
  if (value.length === 0 || value.length > 2048) throw new ValidationError("baseUrl must be 1..2048 characters")
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ValidationError("baseUrl must be a valid http(s) URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("baseUrl must use http or https")
  }
  if (url.username || url.password) throw new ValidationError("baseUrl must not contain credentials")
  return value.replace(/\/+$/, "")
}

export function isSafeExternalUrl(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === "https:") return true
  if (url.protocol !== "http:") return false
  const host = url.hostname.toLowerCase()
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
}

function validateExternalUrl(raw: string, field: string): string {
  const value = raw.trim()
  if (!isSafeExternalUrl(value)) {
    throw new ValidationError(`${field} must be an https URL (http is allowed only for localhost development)`)
  }
  return value
}

function validateText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string`)
  const value = raw.trim()
  if (value.length === 0) throw new ValidationError(`${field} must not be empty`)
  if (value.length > max) throw new ValidationError(`${field} must be at most ${max} characters`)
  return value
}

function validateModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ValidationError("models must be an array of strings")
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") throw new ValidationError("models must be an array of strings")
    const model = item.trim()
    if (model.length === 0 || model.length > 128) throw new ValidationError("model names must be 1..128 characters")
    if (!out.includes(model)) out.push(model)
  }
  if (out.length > 50) throw new ValidationError("models must contain at most 50 entries")
  return out
}

function validateModelMap(raw: unknown): Record<string, string> | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("modelMap must be an object of strings")
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const from = key.trim()
    if (from.length === 0 || from.length > 128) throw new ValidationError("modelMap keys must be 1..128 characters")
    if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
      throw new ValidationError("modelMap values must be 1..128 characters")
    }
    out[from] = value.trim()
  }
  return Object.keys(out).length > 0 ? out : null
}

function boundedInt(raw: unknown, field: string, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new ValidationError(`${field} must be an integer`)
  }
  if (raw < min || raw > max) throw new ValidationError(`${field} must be between ${min} and ${max}`)
  return raw
}

function boundedNumber(raw: unknown, field: string, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) throw new ValidationError(`${field} must be a finite number`)
  if (raw < min || raw > max) throw new ValidationError(`${field} must be between ${min} and ${max}`)
  return raw
}

function optionalTimestamp(raw: unknown, field: string): number | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new ValidationError(`${field} must be a unix millisecond timestamp or null`)
  }
  return Math.trunc(raw)
}

function validateBucketInput(input: BucketInput | undefined, current: BucketConfig): BucketConfig {
  if (input !== undefined && (input === null || typeof input !== "object" || Array.isArray(input))) {
    throw new ValidationError("bucket must be an object")
  }
  const limitTokens =
    input?.limitTokens === undefined
      ? current.limitTokens
      : boundedInt(input.limitTokens, "bucket.limitTokens", 0, 10_000_000_000)
  const limitRequests =
    input?.limitRequests === undefined
      ? current.limitRequests
      : boundedInt(input.limitRequests, "bucket.limitRequests", 0, 10_000_000)
  const windowMs =
    input?.windowMs === undefined ? current.windowMs : boundedInt(input.windowMs, "bucket.windowMs", 1_000, 90 * 24 * 60 * 60 * 1000)
  return { limitTokens, limitRequests, windowMs }
}

function rowToOrgan(row: Row): Organ {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: String(row.kind) as OrganKind,
    lane: String(row.lane),
    baseUrl: String(row.base_url),
    apiKey: nullableString(row.api_key),
    models: parseStringArray(row.models),
    modelMap: parseModelMap(row.model_map),
    defaultModel: nullableString(row.default_model),
    priority: numeric(row.priority),
    weight: numeric(row.weight, 1),
    timeoutMs: numeric(row.timeout_ms, 60_000),
    enabled: numeric(row.enabled) === 1,
    status: String(row.status) as OrganStatus,
    cooldownMs: numeric(row.cooldown_ms),
    failureThreshold: numeric(row.failure_threshold, 3),
    failureCount: numeric(row.failure_count),
    cooldownUntil: numeric(row.cooldown_until),
    lastError: nullableString(row.last_error),
    lastSuccessAt: nullableNumeric(row.last_success_at),
    lastLatencyMs: nullableNumeric(row.last_latency_ms),
    lastUsedAt: nullableNumeric(row.last_used_at),
    healthUrl: nullableString(row.health_url),
    createdAt: numeric(row.created_at),
    updatedAt: numeric(row.updated_at),
  }
}

function rowToBucket(row: Row): Bucket {
  return {
    organId: String(row.organ_id),
    limitTokens: numeric(row.limit_tokens),
    limitRequests: numeric(row.limit_requests),
    usedTokens: numeric(row.used_tokens),
    usedRequests: numeric(row.used_requests),
    windowMs: numeric(row.window_ms, DEFAULT_WINDOW_MS),
    resetAt: numeric(row.reset_at),
    updatedAt: numeric(row.updated_at),
  }
}

function rowToApiKey(row: Row): ApiKey {
  return {
    id: String(row.id),
    label: String(row.label),
    keyPrefix: String(row.key_prefix),
    enabled: numeric(row.enabled) === 1,
    limitTokens: numeric(row.limit_tokens),
    limitRequests: numeric(row.limit_requests),
    usedTokens: numeric(row.used_tokens),
    usedRequests: numeric(row.used_requests),
    windowMs: numeric(row.window_ms, DEFAULT_WINDOW_MS),
    resetAt: numeric(row.reset_at),
    lastUsedAt: nullableNumeric(row.last_used_at),
    createdAt: numeric(row.created_at),
    updatedAt: numeric(row.updated_at),
  }
}

function hashApiKeyToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

function rowToSponsor(row: Row): Sponsor {
  return {
    id: String(row.id),
    slot: String(row.slot),
    label: SPONSOR_LABEL,
    title: String(row.title),
    body: String(row.body),
    imageUrl: nullableString(row.image_url),
    clickUrl: String(row.click_url),
    weight: numeric(row.weight, 1),
    active: numeric(row.active) === 1,
    startsAt: nullableNumeric(row.starts_at),
    endsAt: nullableNumeric(row.ends_at),
    createdAt: numeric(row.created_at),
    updatedAt: numeric(row.updated_at),
  }
}

function rowToSponsorEvent(row: Row): SponsorEventRow {
  return {
    sponsorId: String(row.sponsor_id),
    slot: String(row.slot),
    day: String(row.day),
    type: String(row.type) as SponsorEventType,
    count: numeric(row.count),
    updatedAt: numeric(row.updated_at),
  }
}

export interface RecordUsageArgs {
  organId: string
  model: string | null
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  latencyMs?: number
  status?: number
  requests?: number
  now?: number
}

export interface RecordFailureArgs {
  organId: string
  model: string | null
  error: string
  status?: number | null
  latencyMs?: number | null
  now?: number
}

export type ApiKeyConsumeResult =
  | { ok: true; apiKey: ApiKey }
  | { ok: false; apiKey: ApiKey; reason: "disabled" | "quota"; retryAt: number }

export interface SponsorEventFilter {
  fromDay?: string
  toDay?: string
  sponsorId?: string
  limit?: number
}

export class GraftStore {
  readonly db: Database

  constructor(path: string) {
    this.db = openDatabase(path)
  }

  close(): void {
    this.db.close()
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {}
      throw error
    }
  }

  // -- meta -----------------------------------------------------------------

  getMeta(key: string): string | null {
    const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as Row | null
    return row ? String(row.value) : null
  }

  setMeta(key: string, value: string): void {
    this.db
      .query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value)
  }

  deleteMeta(key: string): void {
    this.db.query("DELETE FROM meta WHERE key = ?").run(key)
  }

  // -- organs & buckets -----------------------------------------------------

  getOrgan(id: string): Organ | null {
    const row = this.db.query("SELECT * FROM organs WHERE id = ?").get(id) as Row | null
    return row ? rowToOrgan(row) : null
  }

  listOrgans(): Organ[] {
    const rows = this.db.query("SELECT * FROM organs ORDER BY priority DESC, id ASC").all() as Row[]
    return rows.map(rowToOrgan)
  }

  getBucket(organId: string): Bucket | null {
    const row = this.db.query("SELECT * FROM buckets WHERE organ_id = ?").get(organId) as Row | null
    return row ? rowToBucket(row) : null
  }

  listOrgansWithBuckets(): Array<{ organ: Organ; bucket: Bucket }> {
    const organs = this.listOrgans()
    const bucketRows = this.db.query("SELECT * FROM buckets").all() as Row[]
    const byOrgan = new Map(bucketRows.map(rowToBucket).map((bucket) => [bucket.organId, bucket]))
    const now = Date.now()
    const out: Array<{ organ: Organ; bucket: Bucket }> = []
    for (const organ of organs) {
      let bucket = byOrgan.get(organ.id)
      if (!bucket) {
        bucket = {
          organId: organ.id,
          limitTokens: 0,
          limitRequests: 0,
          usedTokens: 0,
          usedRequests: 0,
          windowMs: DEFAULT_WINDOW_MS,
          resetAt: now + DEFAULT_WINDOW_MS,
          updatedAt: now,
        }
        this.writeBucket(bucket, now)
      }
      out.push({ organ, bucket })
    }
    return out
  }

  upsertOrgan(input: OrganInput, now = Date.now()): Organ {
    if (typeof input?.id !== "string" || !ORGAN_ID_RE.test(input.id)) {
      throw new ValidationError("organ id must match [a-z0-9][a-z0-9._-]{0,63}")
    }
    const existing = this.getOrgan(input.id)
    const kind = input.kind ?? existing?.kind ?? "openai-compatible"
    if (!isOrganKind(kind)) throw new ValidationError(`unsupported organ kind: ${String(kind)}`)

    const name =
      input.name === undefined
        ? existing?.name ?? input.id
        : validateText(input.name, "name", 80)

    let baseUrl: string
    if (input.baseUrl !== undefined) {
      const raw = String(input.baseUrl ?? "").trim()
      if (kind === "mock") {
        if (raw.length > 0 && raw !== "mock://local" && !/^https?:\/\//i.test(raw)) {
          throw new ValidationError("mock organs use mock://local or an http(s) URL")
        }
        baseUrl = raw || "mock://local"
        if (baseUrl !== "mock://local") baseUrl = normalizeBaseUrl(baseUrl)
      } else {
        baseUrl = normalizeBaseUrl(raw)
      }
    } else if (kind === "mock") {
      baseUrl = existing?.baseUrl ?? "mock://local"
    } else if (existing) {
      if (existing.baseUrl === "mock://local") {
        throw new ValidationError("baseUrl is required when changing a mock organ to another kind")
      }
      baseUrl = existing.baseUrl
    } else {
      throw new ValidationError("baseUrl is required for non-mock organs")
    }

    let apiKey: string | null
    if (input.apiKey === undefined) apiKey = existing?.apiKey ?? null
    else if (input.apiKey === null || input.apiKey === "") apiKey = null
    else if (typeof input.apiKey !== "string") throw new ValidationError("apiKey must be a string or null")
    else {
      if (input.apiKey.length > 4096) throw new ValidationError("apiKey must be at most 4096 characters")
      apiKey = input.apiKey
    }

    const models = input.models === undefined ? existing?.models ?? [] : validateModels(input.models)
    const modelMap = input.modelMap === undefined ? existing?.modelMap ?? null : validateModelMap(input.modelMap)
    let defaultModel: string | null
    if (input.defaultModel === undefined) defaultModel = existing?.defaultModel ?? null
    else if (input.defaultModel === null || input.defaultModel === "") defaultModel = null
    else defaultModel = validateText(input.defaultModel, "defaultModel", 128)

    const lane =
      input.lane === undefined
        ? existing?.lane ?? (kind === "mock" ? "mock" : kind === "oauth-cli" ? "oauth" : kind)
        : validateText(input.lane, "lane", 40)
    const priority = input.priority === undefined ? existing?.priority ?? 0 : boundedInt(input.priority, "priority", -10000, 10000)
    const weight = input.weight === undefined ? existing?.weight ?? 1 : boundedNumber(input.weight, "weight", 0.0001, 10000)
    const timeoutMs = input.timeoutMs === undefined ? existing?.timeoutMs ?? 60_000 : boundedInt(input.timeoutMs, "timeoutMs", 10, 600_000)
    const enabled = input.enabled === undefined ? existing?.enabled ?? true : Boolean(input.enabled)
    const cooldownMs = input.cooldownMs === undefined ? existing?.cooldownMs ?? 300_000 : boundedInt(input.cooldownMs, "cooldownMs", 0, 86_400_000)
    const failureThreshold =
      input.failureThreshold === undefined
        ? existing?.failureThreshold ?? 3
        : boundedInt(input.failureThreshold, "failureThreshold", 1, 100)

    let healthUrl: string | null
    if (input.healthUrl === undefined) healthUrl = existing?.healthUrl ?? null
    else if (input.healthUrl === null || input.healthUrl === "") healthUrl = null
    else healthUrl = normalizeBaseUrl(input.healthUrl)

    let status: OrganStatus
    if (!enabled) status = "disabled"
    else if (existing && existing.enabled && existing.status !== "disabled") status = existing.status
    else status = "unknown"

    const organ: Organ = {
      id: input.id,
      name,
      kind,
      lane,
      baseUrl,
      apiKey,
      models,
      modelMap,
      defaultModel,
      priority,
      weight,
      timeoutMs,
      enabled,
      status,
      cooldownMs,
      failureThreshold,
      failureCount: existing?.failureCount ?? 0,
      cooldownUntil: existing?.cooldownUntil ?? 0,
      lastError: existing?.lastError ?? null,
      lastSuccessAt: existing?.lastSuccessAt ?? null,
      lastLatencyMs: existing?.lastLatencyMs ?? null,
      lastUsedAt: existing?.lastUsedAt ?? null,
      healthUrl,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    const bucketConfig = validateBucketInput(input.bucket, {
      limitTokens: existing ? this.getBucket(existing.id)?.limitTokens ?? 0 : 0,
      limitRequests: existing ? this.getBucket(existing.id)?.limitRequests ?? 0 : 0,
      windowMs: existing ? this.getBucket(existing.id)?.windowMs ?? DEFAULT_WINDOW_MS : DEFAULT_WINDOW_MS,
    })
    const previousBucket = existing ? this.getBucket(existing.id) : null
    const windowChanged = previousBucket !== null && previousBucket.windowMs !== bucketConfig.windowMs
    const bucket: Bucket = {
      organId: input.id,
      ...bucketConfig,
      usedTokens: previousBucket && !windowChanged ? previousBucket.usedTokens : 0,
      usedRequests: previousBucket && !windowChanged ? previousBucket.usedRequests : 0,
      resetAt: previousBucket && !windowChanged ? previousBucket.resetAt : now + bucketConfig.windowMs,
      updatedAt: now,
    }

    this.tx(() => {
      this.db
        .query(
          `INSERT INTO organs (
             id, name, kind, lane, base_url, api_key, models, model_map, default_model,
             priority, weight, timeout_ms, enabled, status, cooldown_ms, failure_threshold,
             failure_count, cooldown_until, last_error, last_success_at, last_latency_ms,
             last_used_at, health_url, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name, kind = excluded.kind, lane = excluded.lane,
             base_url = excluded.base_url, api_key = excluded.api_key, models = excluded.models,
             model_map = excluded.model_map, default_model = excluded.default_model,
             priority = excluded.priority, weight = excluded.weight, timeout_ms = excluded.timeout_ms,
             enabled = excluded.enabled, status = excluded.status, cooldown_ms = excluded.cooldown_ms,
             failure_threshold = excluded.failure_threshold, failure_count = excluded.failure_count,
             cooldown_until = excluded.cooldown_until, last_error = excluded.last_error,
             last_success_at = excluded.last_success_at, last_latency_ms = excluded.last_latency_ms,
             last_used_at = excluded.last_used_at, health_url = excluded.health_url,
             updated_at = excluded.updated_at`,
        )
        .run(
          organ.id,
          organ.name,
          organ.kind,
          organ.lane,
          organ.baseUrl,
          organ.apiKey,
          JSON.stringify(organ.models),
          organ.modelMap ? JSON.stringify(organ.modelMap) : null,
          organ.defaultModel,
          organ.priority,
          organ.weight,
          organ.timeoutMs,
          organ.enabled ? 1 : 0,
          organ.status,
          organ.cooldownMs,
          organ.failureThreshold,
          organ.failureCount,
          organ.cooldownUntil,
          organ.lastError,
          organ.lastSuccessAt,
          organ.lastLatencyMs,
          organ.lastUsedAt,
          organ.healthUrl,
          organ.createdAt,
          organ.updatedAt,
        )
      this.writeBucket(bucket, now)
    })

    return this.getOrgan(input.id)!
  }

  private writeBucket(bucket: Bucket, now: number): void {
    this.db
      .query(
        `INSERT INTO buckets (
           organ_id, limit_tokens, limit_requests, used_tokens, used_requests, window_ms, reset_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organ_id) DO UPDATE SET
           limit_tokens = excluded.limit_tokens, limit_requests = excluded.limit_requests,
           used_tokens = excluded.used_tokens, used_requests = excluded.used_requests,
           window_ms = excluded.window_ms, reset_at = excluded.reset_at, updated_at = excluded.updated_at`,
      )
      .run(
        bucket.organId,
        bucket.limitTokens,
        bucket.limitRequests,
        bucket.usedTokens,
        bucket.usedRequests,
        bucket.windowMs,
        bucket.resetAt,
        now,
      )
  }

  setOrganEnabled(id: string, enabled: boolean, now = Date.now()): Organ {
    const organ = this.getOrgan(id)
    if (!organ) throw new NotFoundError(`organ not found: ${id}`)
    const status: OrganStatus = enabled ? (organ.status === "disabled" ? "unknown" : organ.status) : "disabled"
    this.db.query("UPDATE organs SET enabled = ?, status = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, status, now, id)
    return this.getOrgan(id)!
  }

  removeOrgan(id: string): boolean {
    return this.db.query("DELETE FROM organs WHERE id = ?").run(id).changes > 0
  }

  setLastUsed(organId: string, now = Date.now()): void {
    this.db.query("UPDATE organs SET last_used_at = ?, updated_at = ? WHERE id = ?").run(now, now, organId)
  }

  recordSuccess(organId: string, latencyMs: number, now = Date.now()): Organ | null {
    const latency = Math.max(0, Math.round(Number.isFinite(latencyMs) ? latencyMs : 0))
    const result = this.db
      .query(
        `UPDATE organs SET status = 'healthy', failure_count = 0, cooldown_until = 0,
           last_error = NULL, last_success_at = ?, last_latency_ms = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, latency, now, organId)
    return result.changes > 0 ? this.getOrgan(organId) : null
  }

  recordFailure(
    organId: string,
    error: string,
    opts: { now?: number; latencyMs?: number | null } = {},
  ): Organ | null {
    const organ = this.getOrgan(organId)
    if (!organ) return null
    const now = opts.now ?? Date.now()
    const failures = organ.failureCount + 1
    let status: OrganStatus = "degraded"
    let cooldownUntil = 0
    if (failures >= organ.failureThreshold && organ.cooldownMs > 0) {
      const exponent = Math.min(failures - organ.failureThreshold, 4)
      cooldownUntil = now + organ.cooldownMs * 2 ** exponent
      status = "cooldown"
    }
    const message = (error || "unknown error").slice(0, 500)
    const latency = opts.latencyMs === undefined ? organ.lastLatencyMs : opts.latencyMs
    this.db
      .query(
        `UPDATE organs SET status = ?, failure_count = ?, cooldown_until = ?, last_error = ?,
           last_latency_ms = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, failures, cooldownUntil, message, latency, now, organId)
    return this.getOrgan(organId)
  }

  recoverCooldowns(now = Date.now()): number {
    const result = this.db
      .query(
        `UPDATE organs
           SET status = CASE WHEN failure_count >= failure_threshold THEN 'degraded' ELSE 'unknown' END,
               cooldown_until = 0, updated_at = ?
         WHERE status = 'cooldown' AND cooldown_until > 0 AND cooldown_until <= ?`,
      )
      .run(now, now)
    return result.changes
  }

  rolloverBuckets(now = Date.now()): number {
    const rows = this.db
      .query("SELECT organ_id, window_ms, reset_at FROM buckets WHERE reset_at <= ?")
      .all(now) as Row[]
    if (rows.length === 0) return 0
    return this.tx(() => {
      let changed = 0
      for (const row of rows) {
        const windowMs = numeric(row.window_ms)
        const resetAt = numeric(row.reset_at)
        if (windowMs <= 0) continue
        const cycles = Math.floor((now - resetAt) / windowMs) + 1
        const nextReset = resetAt + cycles * windowMs
        const result = this.db
          .query(
            `UPDATE buckets SET used_tokens = 0, used_requests = 0, reset_at = ?, updated_at = ?
             WHERE organ_id = ?`,
          )
          .run(nextReset, now, String(row.organ_id))
        changed += result.changes
      }
      return changed
    })
  }

  resetBucket(organId: string, now = Date.now()): Bucket {
    const bucket = this.getBucket(organId)
    if (!bucket) throw new NotFoundError(`bucket not found for organ: ${organId}`)
    this.db
      .query("UPDATE buckets SET used_tokens = 0, used_requests = 0, reset_at = ?, updated_at = ? WHERE organ_id = ?")
      .run(now + bucket.windowMs, now, organId)
    return this.getBucket(organId)!
  }

  recordSuccessUsage(args: RecordUsageArgs): UsageEventRow {
    const now = args.now ?? Date.now()
    const organ = this.getOrgan(args.organId)
    if (!organ) throw new NotFoundError(`organ not found: ${args.organId}`)
    const promptTokens = Math.max(0, Math.trunc(args.promptTokens ?? 0)) || 0
    const completionTokens = Math.max(0, Math.trunc(args.completionTokens ?? 0)) || 0
    const explicitTotal = Math.max(0, Math.trunc(args.totalTokens ?? 0)) || 0
    const totalTokens = explicitTotal > 0 ? explicitTotal : promptTokens + completionTokens
    const requests = Math.max(1, Math.trunc(args.requests ?? 1))
    const latency = args.latencyMs === undefined ? null : Math.max(0, Math.round(args.latencyMs))

    const id = this.tx(() => {
      this.db
        .query(
          `UPDATE buckets
             SET used_tokens = used_tokens + ?, used_requests = used_requests + ?, updated_at = ?
           WHERE organ_id = ?`,
        )
        .run(totalTokens, requests, now, args.organId)
      const result = this.db
        .query(
          `INSERT INTO usage_events (
             ts, organ_id, model, ok, status, latency_ms, prompt_tokens, completion_tokens, total_tokens, error
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(now, args.organId, args.model, args.status ?? 200, latency, promptTokens, completionTokens, totalTokens)
      return Number(result.lastInsertRowid)
    })

    return {
      id,
      ts: now,
      organId: args.organId,
      model: args.model,
      ok: true,
      status: args.status ?? 200,
      latencyMs: latency,
      promptTokens,
      completionTokens,
      totalTokens,
      error: null,
    }
  }

  recordFailureUsage(args: RecordFailureArgs): UsageEventRow {
    const now = args.now ?? Date.now()
    const latency = args.latencyMs === undefined || args.latencyMs === null ? null : Math.max(0, Math.round(args.latencyMs))
    const message = (args.error || "unknown error").slice(0, 500)
    const result = this.db
      .query(
        `INSERT INTO usage_events (
           ts, organ_id, model, ok, status, latency_ms, prompt_tokens, completion_tokens, total_tokens, error
         ) VALUES (?, ?, ?, 0, ?, ?, 0, 0, 0, ?)`,
      )
      .run(now, args.organId, args.model, args.status ?? null, latency, message)
    return {
      id: Number(result.lastInsertRowid),
      ts: now,
      organId: args.organId,
      model: args.model,
      ok: false,
      status: args.status ?? null,
      latencyMs: latency,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: message,
    }
  }

  pruneUsageEvents(beforeTs: number): number {
    return this.db.query("DELETE FROM usage_events WHERE ts < ?").run(beforeTs).changes
  }

  usageSummary(sinceTs: number): UsageSummary {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(ok), 0) AS succeeded,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM usage_events WHERE ts >= ?`,
      )
      .get(sinceTs) as Row
    const requests = numeric(row.requests)
    const succeeded = numeric(row.succeeded)
    return {
      since: sinceTs,
      requests,
      succeeded,
      failed: Math.max(0, requests - succeeded),
      promptTokens: numeric(row.prompt_tokens),
      completionTokens: numeric(row.completion_tokens),
      totalTokens: numeric(row.total_tokens),
    }
  }

  // -- sponsors -------------------------------------------------------------

  getSponsor(id: string): Sponsor | null {
    const row = this.db.query("SELECT * FROM sponsors WHERE id = ?").get(id) as Row | null
    return row ? rowToSponsor(row) : null
  }

  listSponsors(includeInactive = true): Sponsor[] {
    const sql = includeInactive
      ? "SELECT * FROM sponsors ORDER BY slot ASC, weight DESC, id ASC"
      : "SELECT * FROM sponsors WHERE active = 1 ORDER BY slot ASC, weight DESC, id ASC"
    return (this.db.query(sql).all() as Row[]).map(rowToSponsor)
  }

  upsertSponsor(input: SponsorInput, now = Date.now()): Sponsor {
    if (typeof input?.id !== "string" || !SPONSOR_ID_RE.test(input.id)) {
      throw new ValidationError("sponsor id must match [a-z0-9][a-z0-9._-]{0,63}")
    }
    const existing = this.getSponsor(input.id)
    const slot = input.slot === undefined ? existing?.slot ?? "sidebar" : validateText(input.slot, "slot", 32)
    if (!SLOT_RE.test(slot)) throw new ValidationError("slot must match [a-z0-9][a-z0-9._-]{0,31}")
    const title = input.title === undefined && existing ? existing.title : validateText(input.title, "title", 120)
    const body = input.body === undefined && existing ? existing.body : validateText(input.body, "body", 400)
    const clickUrl =
      input.clickUrl === undefined && existing
        ? existing.clickUrl
        : validateExternalUrl(input.clickUrl ?? "", "clickUrl")
    let imageUrl: string | null
    if (input.imageUrl === undefined) imageUrl = existing?.imageUrl ?? null
    else if (input.imageUrl === null || input.imageUrl === "") imageUrl = null
    else imageUrl = validateExternalUrl(input.imageUrl, "imageUrl")
    const weight = input.weight === undefined ? existing?.weight ?? 1 : boundedNumber(input.weight, "weight", 0.01, 100)
    const active = input.active === undefined ? existing?.active ?? true : Boolean(input.active)
    const startsAtRaw = optionalTimestamp(input.startsAt, "startsAt")
    const endsAtRaw = optionalTimestamp(input.endsAt, "endsAt")
    const startsAt = startsAtRaw === undefined ? existing?.startsAt ?? null : startsAtRaw
    const endsAt = endsAtRaw === undefined ? existing?.endsAt ?? null : endsAtRaw
    if (startsAt !== null && endsAt !== null && endsAt <= startsAt) {
      throw new ValidationError("endsAt must be after startsAt")
    }

    const sponsor: Sponsor = {
      id: input.id,
      slot,
      label: SPONSOR_LABEL,
      title,
      body,
      imageUrl,
      clickUrl,
      weight,
      active,
      startsAt,
      endsAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    this.db
      .query(
        `INSERT INTO sponsors (
           id, slot, label, title, body, image_url, click_url, weight, active, starts_at, ends_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           slot = excluded.slot, label = excluded.label, title = excluded.title, body = excluded.body,
           image_url = excluded.image_url, click_url = excluded.click_url, weight = excluded.weight,
           active = excluded.active, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        sponsor.id,
        sponsor.slot,
        sponsor.label,
        sponsor.title,
        sponsor.body,
        sponsor.imageUrl,
        sponsor.clickUrl,
        sponsor.weight,
        sponsor.active ? 1 : 0,
        sponsor.startsAt,
        sponsor.endsAt,
        sponsor.createdAt,
        sponsor.updatedAt,
      )
    return this.getSponsor(input.id)!
  }

  setSponsorActive(id: string, active: boolean, now = Date.now()): Sponsor {
    const sponsor = this.getSponsor(id)
    if (!sponsor) throw new NotFoundError(`sponsor not found: ${id}`)
    this.db.query("UPDATE sponsors SET active = ?, updated_at = ? WHERE id = ?").run(active ? 1 : 0, now, id)
    return this.getSponsor(id)!
  }

  removeSponsor(id: string): boolean {
    return this.db.query("DELETE FROM sponsors WHERE id = ?").run(id).changes > 0
  }

  expireSponsors(now = Date.now()): number {
    return this.db
      .query("UPDATE sponsors SET active = 0, updated_at = ? WHERE active = 1 AND ends_at IS NOT NULL AND ends_at <= ?")
      .run(now, now).changes
  }

  recordSponsorEvent(
    sponsorId: string,
    slot: string,
    type: SponsorEventType,
    count = 1,
    now = Date.now(),
  ): SponsorEventRow {
    if (type !== "impression" && type !== "click") throw new ValidationError("event type must be impression or click")
    if (!Number.isInteger(count) || count < 1 || count > MAX_SPONSOR_EVENT_COUNT) {
      throw new ValidationError(`count must be an integer between 1 and ${MAX_SPONSOR_EVENT_COUNT}`)
    }
    if (typeof slot !== "string" || !SLOT_RE.test(slot)) throw new ValidationError("invalid slot")
    const sponsor = this.getSponsor(sponsorId)
    if (!sponsor) throw new NotFoundError(`sponsor not found: ${sponsorId}`)
    if (sponsor.slot !== slot) throw new ValidationError("slot does not match sponsor")
    const day = dayUtc(now)
    this.db
      .query(
        `INSERT INTO sponsor_events (sponsor_id, slot, day, type, count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sponsor_id, slot, day, type)
         DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
      )
      .run(sponsorId, slot, day, type, count, now)
    const row = this.db
      .query("SELECT * FROM sponsor_events WHERE sponsor_id = ? AND slot = ? AND day = ? AND type = ?")
      .get(sponsorId, slot, day, type) as Row
    return rowToSponsorEvent(row)
  }

  pruneSponsorEvents(beforeDay: string): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(beforeDay)) throw new ValidationError("beforeDay must be YYYY-MM-DD")
    return this.db.query("DELETE FROM sponsor_events WHERE day < ?").run(beforeDay).changes
  }

  sponsorEventSummary(filter: SponsorEventFilter = {}): SponsorEventRow[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter.fromDay) {
      clauses.push("day >= ?")
      params.push(filter.fromDay)
    }
    if (filter.toDay) {
      clauses.push("day <= ?")
      params.push(filter.toDay)
    }
    if (filter.sponsorId) {
      clauses.push("sponsor_id = ?")
      params.push(filter.sponsorId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 500), 1), 5000)
    const rows = this.db
      .query(
        `SELECT * FROM sponsor_events ${where}
         ORDER BY day DESC, sponsor_id ASC, slot ASC, type ASC LIMIT ?`,
      )
      .all(...params, limit) as Row[]
    return rows.map(rowToSponsorEvent)
  }

  // -- per-user API keys & fair-share buckets -------------------------------

  private generateApiKeyToken(): string {
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    let hex = ""
    for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
    return `${API_KEY_PREFIX}${hex}`
  }

  createApiKey(input: ApiKeyInput, now = Date.now()): CreatedApiKey {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new ValidationError("api key body must be an object")
    }
    let id: string
    if (input.id === undefined || input.id === null || String(input.id).trim() === "") {
      let candidate = ""
      do {
        candidate = `key_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`
      } while (this.getApiKey(candidate))
      id = candidate
    } else {
      id = String(input.id).trim()
      if (!API_KEY_ID_RE.test(id)) throw new ValidationError("api key id must match [a-z0-9][a-z0-9._-]{0,63}")
      if (this.getApiKey(id)) throw new ValidationError(`api key already exists: ${id}`)
    }
    const label = validateText(input.label, "label", 80)
    const limitTokens =
      input.limitTokens === undefined
        ? DEFAULT_API_KEY_LIMIT_TOKENS
        : boundedInt(input.limitTokens, "limitTokens", 0, 10_000_000_000)
    const limitRequests =
      input.limitRequests === undefined
        ? DEFAULT_API_KEY_LIMIT_REQUESTS
        : boundedInt(input.limitRequests, "limitRequests", 0, 10_000_000)
    const windowMs =
      input.windowMs === undefined
        ? DEFAULT_WINDOW_MS
        : boundedInt(input.windowMs, "windowMs", 1_000, 90 * 24 * 60 * 60 * 1000)

    const key = this.generateApiKeyToken()
    const keyPrefix = key.slice(0, API_KEY_PREFIX.length + 8)
    this.db
      .query(
        `INSERT INTO api_keys (
           id, label, key_hash, key_prefix, enabled, limit_tokens, limit_requests,
           used_tokens, used_requests, window_ms, reset_at, last_used_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, NULL, ?, ?)`,
      )
      .run(id, label, hashApiKeyToken(key), keyPrefix, limitTokens, limitRequests, windowMs, now + windowMs, now, now)
    return { apiKey: this.getApiKey(id)!, key }
  }

  getApiKey(id: string): ApiKey | null {
    const row = this.db.query("SELECT * FROM api_keys WHERE id = ?").get(id) as Row | null
    return row ? rowToApiKey(row) : null
  }

  listApiKeys(): ApiKey[] {
    const rows = this.db.query("SELECT * FROM api_keys ORDER BY created_at DESC, id ASC").all() as Row[]
    return rows.map(rowToApiKey)
  }

  apiKeyCount(): number {
    return numeric((this.db.query("SELECT COUNT(*) AS n FROM api_keys").get() as Row).n)
  }

  rolloverApiKeys(now = Date.now()): number {
    const rows = this.db.query("SELECT id, window_ms, reset_at FROM api_keys WHERE reset_at <= ?").all(now) as Row[]
    if (rows.length === 0) return 0
    return this.tx(() => {
      let changed = 0
      for (const row of rows) {
        const windowMs = numeric(row.window_ms)
        const resetAt = numeric(row.reset_at)
        if (windowMs <= 0) continue
        const cycles = Math.floor((now - resetAt) / windowMs) + 1
        const nextReset = resetAt + cycles * windowMs
        this.db
          .query("UPDATE api_keys SET used_tokens = 0, used_requests = 0, reset_at = ?, updated_at = ? WHERE id = ?")
          .run(nextReset, now, String(row.id))
        changed++
      }
      return changed
    })
  }

  findApiKeyByToken(token: string, now = Date.now()): ApiKey | null {
    if (typeof token !== "string" || !token.startsWith(API_KEY_PREFIX) || token.length > 256) return null
    this.rolloverApiKeys(now)
    const row = this.db.query("SELECT * FROM api_keys WHERE key_hash = ?").get(hashApiKeyToken(token)) as Row | null
    return row ? rowToApiKey(row) : null
  }

  setApiKeyEnabled(id: string, enabled: boolean, now = Date.now()): ApiKey {
    const key = this.getApiKey(id)
    if (!key) throw new NotFoundError(`api key not found: ${id}`)
    this.db.query("UPDATE api_keys SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, now, id)
    return this.getApiKey(id)!
  }

  removeApiKey(id: string): boolean {
    return this.db.query("DELETE FROM api_keys WHERE id = ?").run(id).changes > 0
  }

  resetApiKeyBucket(id: string, now = Date.now()): ApiKey {
    const key = this.getApiKey(id)
    if (!key) throw new NotFoundError(`api key not found: ${id}`)
    this.db
      .query("UPDATE api_keys SET used_tokens = 0, used_requests = 0, reset_at = ?, updated_at = ? WHERE id = ?")
      .run(now + key.windowMs, now, id)
    return this.getApiKey(id)!
  }

  consumeApiKeyRequest(id: string, now = Date.now()): ApiKeyConsumeResult {
    this.rolloverApiKeys(now)
    const key = this.getApiKey(id)
    if (!key) throw new NotFoundError(`api key not found: ${id}`)
    if (!key.enabled) return { ok: false, apiKey: key, reason: "disabled", retryAt: key.resetAt }
    const tokensGone = key.limitTokens > 0 && key.usedTokens >= key.limitTokens
    const requestsGone = key.limitRequests > 0 && key.usedRequests >= key.limitRequests
    if (tokensGone || requestsGone) return { ok: false, apiKey: key, reason: "quota", retryAt: key.resetAt }
    this.db
      .query("UPDATE api_keys SET used_requests = used_requests + 1, last_used_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id)
    return { ok: true, apiKey: this.getApiKey(id)! }
  }

  recordApiKeyUsage(id: string, usage: ApiKeyUsage, now = Date.now()): ApiKey | null {
    const total = Math.max(0, Math.trunc(usage.totalTokens)) || 0
    const result = this.db
      .query("UPDATE api_keys SET used_tokens = used_tokens + ?, last_used_at = ?, updated_at = ? WHERE id = ?")
      .run(total, now, now, id)
    return result.changes > 0 ? this.getApiKey(id) : null
  }

  // -- maintenance ----------------------------------------------------------

  backupTo(filePath: string): string {
    mkdirSync(dirname(filePath), { recursive: true })
    const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`
    try {
      if (existsSync(temp)) rmSync(temp, { force: true })
      this.db.run("VACUUM INTO ?", [temp])
      if (existsSync(filePath)) rmSync(filePath, { force: true })
      renameSync(temp, filePath)
      return filePath
    } catch (error) {
      try {
        if (existsSync(temp)) rmSync(temp, { force: true })
      } catch {}
      throw error
    }
  }

  counts(): { organs: number; sponsors: number; activeSponsors: number } {
    const organs = numeric((this.db.query("SELECT COUNT(*) AS n FROM organs").get() as Row).n)
    const sponsors = numeric((this.db.query("SELECT COUNT(*) AS n FROM sponsors").get() as Row).n)
    const activeSponsors = numeric((this.db.query("SELECT COUNT(*) AS n FROM sponsors WHERE active = 1").get() as Row).n)
    return { organs, sponsors, activeSponsors }
  }
}

export type { UsageEventInput }
