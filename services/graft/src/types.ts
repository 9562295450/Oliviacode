// GRAFT shared types. Everything stored in SQLite is derived from these shapes.

export const ORGAN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const SPONSOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const SLOT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i
export const API_KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const API_KEY_PREFIX = "gk_"
export const DEFAULT_API_KEY_LIMIT_TOKENS = 100_000
export const DEFAULT_API_KEY_LIMIT_REQUESTS = 60
export const SPONSOR_LABEL = "Sponsored" as const
export const MANIFEST_VERSION = 1 as const
export const DEFAULT_WINDOW_MS = 5 * 60 * 60 * 1000
export const DEFAULT_ROTATION_INTERVAL_MS = 10 * 60 * 1000
export const MAX_SPONSOR_EVENT_COUNT = 100

export const ORGAN_KINDS = ["mock", "openai-compatible", "oauth-cli", "relay", "community", "gpu", "custom"] as const
export type OrganKind = (typeof ORGAN_KINDS)[number]

export function isOrganKind(value: string): value is OrganKind {
  return (ORGAN_KINDS as readonly string[]).includes(value)
}

export type OrganStatus = "healthy" | "degraded" | "cooldown" | "down" | "unknown" | "disabled"

export interface Organ {
  id: string
  name: string
  kind: OrganKind
  lane: string
  baseUrl: string
  apiKey: string | null
  models: string[]
  modelMap: Record<string, string> | null
  defaultModel: string | null
  priority: number
  weight: number
  timeoutMs: number
  enabled: boolean
  status: OrganStatus
  cooldownMs: number
  failureThreshold: number
  failureCount: number
  cooldownUntil: number
  lastError: string | null
  lastSuccessAt: number | null
  lastLatencyMs: number | null
  lastUsedAt: number | null
  healthUrl: string | null
  createdAt: number
  updatedAt: number
}

export interface BucketConfig {
  limitTokens: number
  limitRequests: number
  windowMs: number
}

export interface BucketInput {
  limitTokens?: number
  limitRequests?: number
  windowMs?: number
}

export interface Bucket extends BucketConfig {
  organId: string
  usedTokens: number
  usedRequests: number
  resetAt: number
  updatedAt: number
}

export interface ApiKey {
  id: string
  label: string
  keyPrefix: string
  enabled: boolean
  limitTokens: number
  limitRequests: number
  usedTokens: number
  usedRequests: number
  windowMs: number
  resetAt: number
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ApiKeyInput {
  id?: string
  label: string
  limitTokens?: number
  limitRequests?: number
  windowMs?: number
}

export interface CreatedApiKey {
  apiKey: ApiKey
  key: string
}

export interface ApiKeyUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface OrganInput {
  id: string
  name?: string
  kind?: OrganKind
  lane?: string
  baseUrl?: string
  apiKey?: string | null
  models?: string[]
  modelMap?: Record<string, string> | null
  defaultModel?: string | null
  priority?: number
  weight?: number
  timeoutMs?: number
  enabled?: boolean
  cooldownMs?: number
  failureThreshold?: number
  healthUrl?: string | null
  bucket?: BucketInput
}

export interface SponsorInput {
  id: string
  slot?: string
  title?: string
  body?: string
  imageUrl?: string | null
  clickUrl?: string
  weight?: number
  active?: boolean
  startsAt?: number | null
  endsAt?: number | null
}

export interface Sponsor {
  id: string
  slot: string
  label: typeof SPONSOR_LABEL
  title: string
  body: string
  imageUrl: string | null
  clickUrl: string
  weight: number
  active: boolean
  startsAt: number | null
  endsAt: number | null
  createdAt: number
  updatedAt: number
}

export type SponsorEventType = "impression" | "click"

export interface SponsorEventRow {
  sponsorId: string
  slot: string
  day: string
  type: SponsorEventType
  count: number
  updatedAt: number
}

export interface ManifestSponsor {
  id: string
  label: typeof SPONSOR_LABEL
  title: string
  body: string
  image?: string
  click: string
  weight: number
  startsAt?: string
  endsAt?: string
}

export interface SponsorManifestPayload {
  version: typeof MANIFEST_VERSION
  generatedAt: string
  rotation: {
    minIntervalMs: number
    oneAtATime: true
  }
  slots: Record<string, ManifestSponsor[]>
}

export interface SignedSponsorManifest {
  payload: SponsorManifestPayload
  algorithm: "ed25519"
  keyId: string
  signature: string
}

export interface UsageEventInput {
  organId: string
  model: string | null
  ok: boolean
  status?: number | null
  latencyMs?: number | null
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  error?: string | null
  now?: number
}

export interface UsageEventRow {
  id: number
  ts: number
  organId: string
  model: string | null
  ok: boolean
  status: number | null
  latencyMs: number | null
  promptTokens: number
  completionTokens: number
  totalTokens: number
  error: string | null
}

export interface UsageSummary {
  since: number
  requests: number
  succeeded: number
  failed: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface TickReport {
  at: number
  rolledBuckets: number
  rolledApiKeys: number
  recoveredCooldowns: number
  expiredSponsors: number
  probedOk: number
  probedFail: number
  probed: number
  prunedSponsorEvents: number
  prunedUsageEvents: number
  backupPath: string | null
  backupRemoved: number
  errors: string[]
}

export interface ProbeResult {
  organId: string
  ok: boolean
  status: number | null
  latencyMs: number
  error: string | null
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ValidationError"
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NotFoundError"
  }
}
