// HTTP surface for GRAFT:
//   Public:  /health, /v1/sponsors/manifest, /v1/sponsors/event, /v1/sponsors/click/:id
//   Gateway: /v1/models, /v1/chat/completions          (Bearer GRAFT_GATEWAY_TOKEN)
//   Admin:   /admin/*                                  (Bearer GRAFT_ADMIN_TOKEN)
// Zero external dependencies: Bun.serve + SQLite + node:crypto.

import { timingSafeEqual } from "node:crypto"
import { getSigningKeyInfo, isSponsorInWindow, signSponsorManifest } from "./manifest"
import { AutoManager, probeOrgans, runManagerTick, type ManagerOptions } from "./manager"
import { handleChatCompletions } from "./proxy"
import { buildRegistrationStatus } from "./registration"
import { resolveModel } from "./scheduler"
import { dayUtc, isSafeExternalUrl, type GraftStore } from "./store"
import {
  MAX_SPONSOR_EVENT_COUNT,
  NotFoundError,
  ValidationError,
  type ApiKey,
  type ApiKeyInput,
  type Organ,
  type OrganInput,
  type SponsorEventType,
  type SponsorInput,
} from "./types"

type JsonObject = Record<string, unknown>
type Next = () => number

const DAY_MS = 24 * 60 * 60 * 1000
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "600",
}

export interface GraftHandlerOptions {
  store: GraftStore
  gatewayToken?: string | null
  adminToken?: string | null
  allowUnauthGateway?: boolean
  rotationMinIntervalMs?: number
  manager?: ManagerOptions
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  now?: Next
}

export interface StartGraftServerOptions extends GraftHandlerOptions {
  hostname?: string
  port?: number
  autoManager?: boolean
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  })
}

function errorJson(status: number, message: string, type = "graft_error", headers: Record<string, string> = {}): Response {
  return json(status, { error: { message, type } }, headers)
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8")
  const right = Buffer.from(b, "utf8")
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return null
  const token = match[1].trim()
  return token.length > 0 ? token : null
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null
}

async function readJsonBody(request: Request, maxBytes = 64 * 1024): Promise<unknown> {
  const lengthHeader = request.headers.get("content-length")
  if (lengthHeader) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) throw new ValidationError("request body too large")
  }
  const buffer = await request.arrayBuffer()
  if (buffer.byteLength > maxBytes) throw new ValidationError("request body too large")
  const text = new TextDecoder().decode(buffer)
  if (text.trim().length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new ValidationError("request body must be valid JSON")
  }
}

function redactOrgan(organ: Organ): Record<string, unknown> {
  return {
    id: organ.id,
    name: organ.name,
    kind: organ.kind,
    lane: organ.lane,
    baseUrl: organ.baseUrl,
    hasApiKey: Boolean(organ.apiKey),
    models: organ.models,
    modelMap: organ.modelMap,
    defaultModel: organ.defaultModel,
    priority: organ.priority,
    weight: organ.weight,
    timeoutMs: organ.timeoutMs,
    enabled: organ.enabled,
    status: organ.status,
    cooldownMs: organ.cooldownMs,
    failureThreshold: organ.failureThreshold,
    failureCount: organ.failureCount,
    cooldownUntil: organ.cooldownUntil,
    lastError: organ.lastError,
    lastSuccessAt: organ.lastSuccessAt,
    lastLatencyMs: organ.lastLatencyMs,
    lastUsedAt: organ.lastUsedAt,
    healthUrl: organ.healthUrl,
    createdAt: organ.createdAt,
    updatedAt: organ.updatedAt,
  }
}

function pathMatch(pathname: string, pattern: RegExp): RegExpExecArray | null {
  return pattern.exec(pathname)
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new ValidationError("invalid path id")
  }
}

function parseDays(request: Request, fallback = 7): number {
  const raw = new URL(request.url).searchParams.get("days")
  if (raw === null || raw.trim() === "") return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new ValidationError("days must be a number")
  return Math.min(Math.max(Math.trunc(value), 1), 3650)
}

export function createHandler(options: GraftHandlerOptions): (request: Request) => Promise<Response> {
  const store = options.store
  const gatewayToken = (options.gatewayToken ?? "").trim()
  const adminToken = (options.adminToken ?? "").trim()
  const allowUnauthGateway = options.allowUnauthGateway === true
  const rotationMinIntervalMs = options.rotationMinIntervalMs
  const fetchImpl = options.fetchImpl ?? fetch
  const env = options.env ?? process.env
  const now: Next = options.now ?? (() => Date.now())

  type Principal = { kind: "gateway" } | { kind: "key"; apiKey: ApiKey }

  function authenticateGateway(request: Request): { principal: Principal } | { denied: Response } {
    if (gatewayToken.length === 0) {
      if (allowUnauthGateway) return { principal: { kind: "gateway" } }
      return {
        denied: errorJson(401, "Gateway token is not configured. Run graft init and set GRAFT_GATEWAY_TOKEN.", "graft_auth"),
      }
    }
    const token = bearerToken(request)
    if (!token) {
      return {
        denied: errorJson(401, "Unauthorized.", "authentication_error", { "www-authenticate": "Bearer" }),
      }
    }
    if (safeEqual(token, gatewayToken)) return { principal: { kind: "gateway" } }
    const apiKey = store.findApiKeyByToken(token, now())
    if (!apiKey) {
      return {
        denied: errorJson(401, "Unauthorized.", "authentication_error", { "www-authenticate": "Bearer" }),
      }
    }
    if (!apiKey.enabled) {
      return { denied: errorJson(403, "API key is disabled.", "graft_key_disabled") }
    }
    return { principal: { kind: "key", apiKey } }
  }

  function consumeKeyQuota(principal: Principal, at: number): Response | null {
    if (principal.kind !== "key") return null
    const consumed = store.consumeApiKeyRequest(principal.apiKey.id, at)
    if (consumed.ok) return null
    if (consumed.reason === "disabled") return errorJson(403, "API key is disabled.", "graft_key_disabled")
    const retryAfter = Math.max(1, Math.ceil((consumed.retryAt - at) / 1000))
    return json(
      429,
      {
        error: {
          message: `User fair-share quota exhausted for this window. Retry in ${retryAfter}s.`,
          type: "graft_user_quota",
          quota: {
            limitTokens: consumed.apiKey.limitTokens,
            usedTokens: consumed.apiKey.usedTokens,
            limitRequests: consumed.apiKey.limitRequests,
            usedRequests: consumed.apiKey.usedRequests,
            resetAt: new Date(consumed.apiKey.resetAt).toISOString(),
          },
        },
      },
      { "retry-after": String(retryAfter), "x-graft-key-id": consumed.apiKey.id },
    )
  }

  function requireAdmin(request: Request): Response | null {
    if (adminToken.length === 0) {
      return errorJson(503, "Admin API disabled: GRAFT_ADMIN_TOKEN is not configured.", "graft_admin_disabled")
    }
    const token = bearerToken(request)
    if (!token || !safeEqual(token, adminToken)) {
      return errorJson(401, "Unauthorized.", "authentication_error", { "www-authenticate": "Bearer" })
    }
    return null
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    try {
      if (method === "OPTIONS") {
        if (pathname === "/v1/sponsors/manifest" || pathname === "/v1/sponsors/event") {
          return new Response(null, { status: 204, headers: CORS_HEADERS })
        }
        return new Response(null, { status: 204 })
      }

      if (method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
        return json(200, { ok: true, name: "graft", version: "0.1.0", time: new Date(now()).toISOString() })
      }

      if (method === "GET" && pathname === "/") {
        return json(200, {
          name: "graft",
          health: "/health",
          manifest: "/v1/sponsors/manifest",
          gateway: "/v1/chat/completions",
        })
      }

      // -- Public sponsor surface ------------------------------------------------

      if (method === "GET" && pathname === "/v1/sponsors/manifest") {
        const manifest = signSponsorManifest(store, { now: now(), minIntervalMs: rotationMinIntervalMs })
        return json(200, manifest, {
          ...CORS_HEADERS,
          "cache-control": "public, max-age=60",
        })
      }

      if (method === "POST" && pathname === "/v1/sponsors/event") {
        const raw = await readJsonBody(request, 4 * 1024)
        const body = asObject(raw)
        if (!body) throw new ValidationError("event body must be a JSON object")
        const sponsorId = typeof body.sponsorId === "string" ? body.sponsorId.trim() : ""
        const slot = typeof body.slot === "string" ? body.slot.trim() : ""
        const type = body.type
        const count = body.count === undefined ? 1 : body.count
        if (sponsorId.length === 0 || sponsorId.length > 64) throw new ValidationError("sponsorId is required")
        if (slot.length === 0 || slot.length > 32) throw new ValidationError("slot is required")
        if (type !== "impression" && type !== "click") throw new ValidationError("type must be impression or click")
        if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_SPONSOR_EVENT_COUNT) {
          throw new ValidationError(`count must be an integer between 1 and ${MAX_SPONSOR_EVENT_COUNT}`)
        }
        const event = store.recordSponsorEvent(sponsorId, slot, type as SponsorEventType, count, now())
        return json(200, { ok: true, event }, CORS_HEADERS)
      }

      const clickMatch = method === "GET" ? pathMatch(pathname, /^\/v1\/sponsors\/click\/([^/]+)$/) : null
      if (clickMatch) {
        const id = decodeSegment(clickMatch[1])
        const sponsor = store.getSponsor(id)
        if (!sponsor || !isSponsorInWindow(sponsor, now())) {
          return errorJson(404, "Sponsor not found.", "not_found")
        }
        if (!isSafeExternalUrl(sponsor.clickUrl)) {
          return errorJson(500, "Sponsor click URL is invalid.", "invalid_sponsor_url")
        }
        try {
          store.recordSponsorEvent(sponsor.id, sponsor.slot, "click", 1, now())
        } catch {
          // Counting must never block the redirect to a valid sponsor.
        }
        return new Response(null, {
          status: 302,
          headers: {
            location: sponsor.clickUrl,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        })
      }

      // -- Gateway (OpenAI-compatible) -------------------------------------------

      if (method === "GET" && pathname === "/v1/models") {
        const auth = authenticateGateway(request)
        if ("denied" in auth) return auth.denied
        const modelIds = new Set<string>()
        const enabled = store.listOrgans().filter((organ) => organ.enabled && organ.status !== "disabled")
        for (const organ of enabled) {
          if (organ.models.length === 0) modelIds.add(resolveModel(organ, "auto"))
          for (const model of organ.models) {
            if (model !== "*") modelIds.add(model)
          }
          if (organ.defaultModel) modelIds.add(organ.defaultModel)
        }
        if (enabled.length > 0) {
          modelIds.add("auto")
          modelIds.add("graft")
        }
        const created = Math.floor(now() / 1000)
        return json(200, {
          object: "list",
          data: [...modelIds]
            .sort()
            .map((id) => ({ id, object: "model", created, owned_by: "graft" })),
        })
      }

      if (method === "POST" && pathname === "/v1/chat/completions") {
        const auth = authenticateGateway(request)
        if ("denied" in auth) return auth.denied
        const principal = auth.principal
        const quota = consumeKeyQuota(principal, now())
        if (quota) return quota
        return await handleChatCompletions(store, request, {
          now: now(),
          fetchImpl,
          // Fair-share metering: a per-user key pays for the request in its own window
          // ledger. Gateway-token calls are the operator and are only metered per organ.
          onUsage: (usage) => {
            if (principal.kind !== "key") return
            store.recordApiKeyUsage(principal.apiKey.id, usage, now())
          },
        })
      }

      // -- Admin -----------------------------------------------------------------

      if (pathname === "/admin" || pathname.startsWith("/admin/")) {
        const denied = requireAdmin(request)
        if (denied) return denied

        if (method === "GET" && pathname === "/admin/status") {
          const at = now()
          const rows = store.listOrgansWithBuckets().map(({ organ, bucket }) => ({ ...redactOrgan(organ), bucket }))
          let lastTick: unknown = null
          const rawTick = store.getMeta("last_tick_report")
          if (rawTick) {
            try {
              lastTick = JSON.parse(rawTick) as unknown
            } catch {
              lastTick = null
            }
          }
          const keys = getSigningKeyInfo(store)
          return json(200, {
            ok: true,
            name: "graft",
            version: "0.1.0",
            at: new Date(at).toISOString(),
            counts: store.counts(),
            organs: rows,
            sponsors: store.listSponsors(true),
            sponsorEventsRecent: store.sponsorEventSummary({ limit: 50 }),
            usage24h: store.usageSummary(at - DAY_MS),
            usage7d: store.usageSummary(at - 7 * DAY_MS),
            lastTick,
            lastBackupDay: store.getMeta("last_backup_day"),
            keyId: keys.keyId,
          })
        }

        if (method === "GET" && pathname === "/admin/organs") {
          const organs = store.listOrgansWithBuckets().map(({ organ, bucket }) => ({ ...redactOrgan(organ), bucket }))
          return json(200, { organs })
        }

        if (method === "POST" && pathname === "/admin/organs") {
          const raw = await readJsonBody(request)
          const body = asObject(raw)
          if (!body) throw new ValidationError("organ body must be a JSON object")
          const organ = store.upsertOrgan(body as unknown as OrganInput, now())
          return json(200, { organ: redactOrgan(organ), bucket: store.getBucket(organ.id) })
        }

        const organAction = method === "POST" ? pathMatch(pathname, /^\/admin\/organs\/([^/]+)\/(enable|disable|reset-bucket)$/) : null
        if (organAction) {
          const id = decodeSegment(organAction[1])
          const action = organAction[2]
          if (action === "reset-bucket") {
            return json(200, { ok: true, bucket: store.resetBucket(id, now()) })
          }
          const organ = store.setOrganEnabled(id, action === "enable", now())
          return json(200, { organ: redactOrgan(organ) })
        }

        const organDelete = method === "DELETE" ? pathMatch(pathname, /^\/admin\/organs\/([^/]+)$/) : null
        if (organDelete) {
          const id = decodeSegment(organDelete[1])
          if (!store.removeOrgan(id)) return errorJson(404, "Organ not found.", "not_found")
          return json(200, { ok: true })
        }

        if (method === "GET" && pathname === "/admin/sponsors") {
          return json(200, { sponsors: store.listSponsors(true) })
        }

        if (method === "POST" && pathname === "/admin/sponsors") {
          const raw = await readJsonBody(request)
          const body = asObject(raw)
          if (!body) throw new ValidationError("sponsor body must be a JSON object")
          const sponsor = store.upsertSponsor(body as unknown as SponsorInput, now())
          return json(200, { sponsor })
        }

        const sponsorAction = method === "POST" ? pathMatch(pathname, /^\/admin\/sponsors\/([^/]+)\/(enable|disable)$/) : null
        if (sponsorAction) {
          const id = decodeSegment(sponsorAction[1])
          const sponsor = store.setSponsorActive(id, sponsorAction[2] === "enable", now())
          return json(200, { sponsor })
        }

        const sponsorDelete = method === "DELETE" ? pathMatch(pathname, /^\/admin\/sponsors\/([^/]+)$/) : null
        if (sponsorDelete) {
          const id = decodeSegment(sponsorDelete[1])
          if (!store.removeSponsor(id)) return errorJson(404, "Sponsor not found.", "not_found")
          return json(200, { ok: true })
        }

        if (method === "GET" && pathname === "/admin/sponsor-events") {
          const days = parseDays(request, 7)
          const at = now()
          const fromDay = dayUtc(at - days * DAY_MS)
          const toDay = dayUtc(at)
          return json(200, {
            fromDay,
            toDay,
            events: store.sponsorEventSummary({ fromDay, toDay, limit: 1000 }),
          })
        }

        if (method === "GET" && pathname === "/admin/usage") {
          const days = parseDays(request, 7)
          const since = now() - days * DAY_MS
          return json(200, { since: new Date(since).toISOString(), summary: store.usageSummary(since) })
        }

        // -- Users (per-key fair-share) -----------------------------------------

        if (method === "GET" && pathname === "/admin/users") {
          return json(200, { users: store.listApiKeys() })
        }

        if (method === "POST" && pathname === "/admin/users") {
          const raw = await readJsonBody(request)
          const body = asObject(raw)
          if (!body) throw new ValidationError("user body must be a JSON object")
          const label = typeof body.label === "string" ? body.label.trim() : ""
          if (label.length === 0) throw new ValidationError("label is required")
          const input: ApiKeyInput = { label }
          if (typeof body.id === "string" && body.id.trim().length > 0) input.id = body.id.trim()
          if (typeof body.limitTokens === "number") input.limitTokens = body.limitTokens
          if (typeof body.limitRequests === "number") input.limitRequests = body.limitRequests
          if (typeof body.windowMs === "number") input.windowMs = body.windowMs
          // The plaintext token is returned exactly once; only its hash is stored.
          const created = store.createApiKey(input, now())
          return json(201, { ok: true, user: created.apiKey, token: created.key })
        }

        const userAction = method === "POST" ? pathMatch(pathname, /^\/admin\/users\/([^/]+)\/(enable|disable|reset-bucket)$/) : null
        if (userAction) {
          const id = decodeSegment(userAction[1])
          const action = userAction[2]
          if (action === "reset-bucket") {
            return json(200, { ok: true, user: store.resetApiKeyBucket(id, now()) })
          }
          return json(200, { ok: true, user: store.setApiKeyEnabled(id, action === "enable", now()) })
        }

        const userDelete = method === "DELETE" ? pathMatch(pathname, /^\/admin\/users\/([^/]+)$/) : null
        if (userDelete) {
          const id = decodeSegment(userDelete[1])
          if (!store.removeApiKey(id)) return errorJson(404, "User not found.", "not_found")
          return json(200, { ok: true })
        }

        if (method === "POST" && pathname === "/admin/tick") {
          const raw = await readJsonBody(request)
          const body = asObject(raw) ?? {}
          const probe = body.probe === true
          const report = await runManagerTick(store, {
            ...options.manager,
            now: now(),
            probe,
            fetchImpl,
          })
          return json(200, { report })
        }

        if (method === "POST" && pathname === "/admin/probe") {
          const result = await probeOrgans(store, { now: now(), fetchImpl })
          return json(200, result)
        }

        if (method === "GET" && pathname === "/admin/keys") {
          const keys = getSigningKeyInfo(store)
          return json(200, {
            keyId: keys.keyId,
            algorithm: "ed25519",
            publicKeyPem: keys.publicKeyPem,
            publicKeySpkiBase64: keys.publicKeySpkiBase64,
          })
        }

        if (method === "GET" && pathname === "/admin/registration") {
          return json(200, buildRegistrationStatus(store, env, now()))
        }

        if (method === "GET" && pathname === "/admin/events") {
          return json(200, { events: store.sponsorEventSummary({ limit: 1000 }) })
        }

        return errorJson(404, "Admin route not found.", "not_found")
      }

      return errorJson(404, "Not found.", "not_found")
    } catch (error) {
      if (error instanceof ValidationError) return errorJson(400, error.message, "validation_error")
      if (error instanceof NotFoundError) return errorJson(404, error.message, "not_found")
      console.error("graft request failed:", error instanceof Error ? error.message : String(error))
      return errorJson(500, "Internal server error.", "graft_internal_error")
    }
  }
}

export interface StartedGraftServer {
  server: ReturnType<typeof Bun.serve>
  port: number
  url: string
  manager: AutoManager | null
  stop(): Promise<void>
}

export function startGraftServer(options: StartGraftServerOptions): StartedGraftServer {
  const handler = createHandler(options)
  const hostname = options.hostname ?? "127.0.0.1"
  const requestedPort = options.port ?? 8787
  const server = Bun.serve({
    hostname,
    port: requestedPort,
    maxRequestBodySize: 2 * 1024 * 1024,
    fetch: (request) => handler(request),
  })
  const port = server.port ?? requestedPort
  let manager: AutoManager | null = null
  if (options.autoManager !== false) {
    manager = new AutoManager(options.store, {
      ...options.manager,
      log: options.manager?.log ?? ((line: string) => console.log(`[graft manager] ${line}`)),
    })
    manager.start()
  }
  const displayHost = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname
  const url = `http://${displayHost}:${port}`
  return {
    server,
    port,
    url,
    manager,
    async stop() {
      manager?.stop()
      await server.stop(true)
    },
  }
}
