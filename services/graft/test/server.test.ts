import { afterEach, describe, expect, test } from "bun:test"
import { getSigningKeyInfo, verifySponsorManifest } from "../src/manifest"
import { createHandler, startGraftServer, type StartedGraftServer } from "../src/server"
import { GraftStore } from "../src/store"

const stores: GraftStore[] = []
const servers: StartedGraftServer[] = []

function fresh(): GraftStore {
  const store = new GraftStore(":memory:")
  stores.push(store)
  return store
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.stop()
    } catch {}
  }
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {}
  }
})

const ADMIN = "graft_admin_test_token"
const GATEWAY = "graft_gateway_test_token"

function setup(overrides: Partial<Parameters<typeof createHandler>[0]> = {}) {
  const store = fresh()
  let now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const handler = createHandler({
    store,
    adminToken: ADMIN,
    gatewayToken: GATEWAY,
    now: () => now,
    env: {},
    ...overrides,
  })
  const admin = (path: string, init: RequestInit = {}) =>
    handler(
      new Request(`http://graft.local${path}`, {
        ...init,
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", ...(init.headers ?? {}) },
      }),
    )
  const gateway = (path: string, init: RequestInit = {}) =>
    handler(
      new Request(`http://graft.local${path}`, {
        ...init,
        headers: { authorization: `Bearer ${GATEWAY}`, "content-type": "application/json", ...(init.headers ?? {}) },
      }),
    )
  const publicFetch = (path: string, init: RequestInit = {}) =>
    handler(new Request(`http://graft.local${path}`, init))
  return {
    store,
    handler,
    admin,
    gateway,
    publicFetch,
    setNow: (value: number) => {
      now = value
    },
    getNow: () => now,
  }
}

describe("public surface", () => {
  test("health and root", async () => {
    const { publicFetch } = setup()
    const health = await publicFetch("/health")
    expect(health.status).toBe(200)
    const body = (await health.json()) as { ok: boolean; name: string; version: string }
    expect(body.ok).toBe(true)
    expect(body.name).toBe("graft")
    expect(body.version).toBe("0.1.0")
    const healthz = await publicFetch("/healthz")
    expect(healthz.status).toBe(200)
    const root = await publicFetch("/")
    expect(root.status).toBe(200)
    expect(((await root.json()) as { manifest: string }).manifest).toBe("/v1/sponsors/manifest")
    const missing = await publicFetch("/nope")
    expect(missing.status).toBe(404)
  })

  test("sponsor manifest is signed, CORS-enabled and verifies", async () => {
    const { admin, publicFetch, store } = setup()
    await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({
        id: "acme",
        slot: "sidebar",
        title: "Acme",
        body: "Static card",
        clickUrl: "https://acme.example/",
      }),
    })
    const keysRes = await admin("/admin/keys")
    const keys = (await keysRes.json()) as { keyId: string; publicKeySpkiBase64: string; publicKeyPem: string }
    expect(keys.keyId).toBe(getSigningKeyInfo(store).keyId)

    const res = await publicFetch("/v1/sponsors/manifest")
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("cache-control")).toContain("max-age=60")
    const manifest = await res.json()
    expect(verifySponsorManifest(manifest, keys.publicKeySpkiBase64)).toBe(true)
    expect(verifySponsorManifest(manifest, keys.publicKeyPem)).toBe(true)
    const typed = manifest as { payload: { slots: { sidebar: Array<{ id: string }> } } }
    expect(typed.payload.slots.sidebar[0].id).toBe("acme")

    const preflight = await publicFetch("/v1/sponsors/manifest", { method: "OPTIONS" })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*")
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST")
  })

  test("sponsor events aggregate and validate", async () => {
    const { admin, publicFetch } = setup()
    await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({
        id: "acme",
        slot: "sidebar",
        title: "Acme",
        body: "Body",
        clickUrl: "https://acme.example/",
      }),
    })
    const event = (body: unknown) =>
      publicFetch("/v1/sponsors/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const impression = await event({ sponsorId: "acme", slot: "sidebar", type: "impression" })
    expect(impression.status).toBe(200)
    expect(impression.headers.get("access-control-allow-origin")).toBe("*")
    await event({ sponsorId: "acme", slot: "sidebar", type: "impression", count: 4 })
    await event({ sponsorId: "acme", slot: "sidebar", type: "click" })

    expect((await event({ sponsorId: "acme", slot: "sidebar", type: "view" })).status).toBe(400)
    expect((await event({ sponsorId: "acme", slot: "sidebar", type: "impression", count: 0 })).status).toBe(400)
    expect((await event({ sponsorId: "acme", slot: "footer", type: "impression" })).status).toBe(400)
    expect((await event({ sponsorId: "ghost", slot: "sidebar", type: "impression" })).status).toBe(404)
    const malformed = await publicFetch("/v1/sponsors/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{oops",
    })
    expect(malformed.status).toBe(400)

    const summaryRes = await admin("/admin/sponsor-events?days=7")
    expect(summaryRes.status).toBe(200)
    const summary = (await summaryRes.json()) as {
      fromDay: string
      toDay: string
      events: Array<{ type: string; count: number }>
    }
    expect(summary.toDay).toBe("2026-12-23")
    expect(summary.events.find((row) => row.type === "impression")!.count).toBe(5)
    expect(summary.events.find((row) => row.type === "click")!.count).toBe(1)
    expect((await admin("/admin/sponsor-events?days=abc")).status).toBe(400)
    const allEvents = (await (await admin("/admin/events")).json()) as { events: unknown[] }
    expect(allEvents.events.length).toBe(2)
  })

  test("click redirects, counts, and hides inactive or unknown sponsors", async () => {
    const { admin, publicFetch, getNow } = setup()
    await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({
        id: "acme",
        slot: "sidebar",
        title: "Acme",
        body: "Body",
        clickUrl: "https://acme.example/landing",
      }),
    })
    const click = await publicFetch("/v1/sponsors/click/acme")
    expect(click.status).toBe(302)
    expect(click.headers.get("location")).toBe("https://acme.example/landing")
    expect(click.headers.get("referrer-policy")).toBe("no-referrer")
    expect((await publicFetch("/v1/sponsors/click/ghost")).status).toBe(404)

    await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({
        id: "future",
        slot: "footer",
        title: "Future",
        body: "Body",
        clickUrl: "https://future.example/",
        startsAt: getNow() + 60_000,
      }),
    })
    expect((await publicFetch("/v1/sponsors/click/future")).status).toBe(404)

    await admin("/admin/sponsors/acme/disable", { method: "POST" })
    expect((await publicFetch("/v1/sponsors/click/acme")).status).toBe(404)
    const events = (await (await admin("/admin/events")).json()) as { events: Array<{ count: number }> }
    expect(events.events.length).toBe(1)
    expect(events.events[0].count).toBe(1)
  })
})

describe("auth", () => {
  test("gateway endpoints fail closed without token or with the wrong token", async () => {
    const { publicFetch, gateway, handler } = setup()
    expect((await publicFetch("/v1/models")).status).toBe(401)
    const wrong = await handler(
      new Request("http://graft.local/v1/models", { headers: { authorization: "Bearer wrong" } }),
    )
    expect(wrong.status).toBe(401)
    expect(wrong.headers.get("www-authenticate")).toBe("Bearer")
    const ok = await gateway("/v1/models")
    expect(ok.status).toBe(200)
    const list = (await ok.json()) as { object: string; data: Array<{ id: string }> }
    expect(list.object).toBe("list")
    expect(list.data.map((m) => m.id)).toEqual([])
  })

  test("unconfigured tokens deny access unless gateway is explicitly opened", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", kind: "mock", models: ["mock-1"] }, 1000)
    const closed = createHandler({ store, adminToken: "", gatewayToken: "" })
    const adminRes = await closed(new Request("http://graft.local/admin/status"))
    expect(adminRes.status).toBe(503)
    expect(((await adminRes.json()) as { error: { type: string } }).error.type).toBe("graft_admin_disabled")
    const gwRes = await closed(new Request("http://graft.local/v1/models"))
    expect(gwRes.status).toBe(401)
    expect(((await gwRes.json()) as { error: { message: string } }).error.message).toContain("GATEWAY_TOKEN")

    const open = createHandler({ store, adminToken: "", gatewayToken: "", allowUnauthGateway: true })
    const openRes = await open(new Request("http://graft.local/v1/models"))
    expect(openRes.status).toBe(200)
    const list = (await openRes.json()) as { data: Array<{ id: string }> }
    expect(list.data.map((m) => m.id)).toEqual(["auto", "graft", "mock-1"])
    const stillClosed = await open(new Request("http://graft.local/admin/status"))
    expect(stillClosed.status).toBe(503)
  })

  test("admin requires the admin bearer token", async () => {
    const { publicFetch, gateway, admin } = setup()
    expect((await publicFetch("/admin/status")).status).toBe(401)
    expect((await gateway("/admin/status")).status).toBe(401)
    const ok = await admin("/admin/status")
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { ok: boolean; keyId: string }
    expect(body.ok).toBe(true)
    expect(body.keyId).toMatch(/^ed25519-/)
  })

  test("gateway proxies mock completions and models", async () => {
    const { admin, gateway } = setup()
    await admin("/admin/organs", {
      method: "POST",
      body: JSON.stringify({ id: "mock-a", kind: "mock", models: ["mock-1"], defaultModel: "mock-1" }),
    })
    const models = (await (await gateway("/v1/models")).json()) as { data: Array<{ id: string }> }
    expect(models.data.map((m) => m.id)).toEqual(["auto", "graft", "mock-1"])
    const completion = await gateway("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "mock-1", messages: [{ role: "user", content: "ping" }] }),
    })
    expect(completion.status).toBe(200)
    expect(completion.headers.get("x-graft-organ")).toBe("mock-a")
    const payload = (await completion.json()) as {
      choices: Array<{ message: { content: string } }>
      usage: { total_tokens: number }
    }
    expect(payload.choices[0].message.content).toContain("ping")
    expect(payload.usage.total_tokens).toBeGreaterThan(0)
  })
})

describe("admin API", () => {
  test("organ CRUD redacts secrets and exposes bucket actions", async () => {
    const { admin } = setup()
    const created = await admin("/admin/organs", {
      method: "POST",
      body: JSON.stringify({
        id: "relay",
        kind: "openai-compatible",
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-secret",
        models: ["m1"],
        bucket: { limitRequests: 2, limitTokens: 1000 },
      }),
    })
    expect(created.status).toBe(200)
    const createdBody = (await created.json()) as {
      organ: Record<string, unknown>
      bucket: { limitRequests: number }
    }
    expect(createdBody.organ.hasApiKey).toBe(true)
    expect(createdBody.organ.apiKey).toBeUndefined()
    expect(JSON.stringify(createdBody)).not.toContain("sk-secret")
    expect(createdBody.bucket.limitRequests).toBe(2)

    expect(
      (
        await admin("/admin/organs", {
          method: "POST",
          body: JSON.stringify({ id: "bad", kind: "openai-compatible" }),
        })
      ).status,
    ).toBe(400)
    const malformed = await admin("/admin/organs", { method: "POST", body: "{" })
    expect(malformed.status).toBe(400)

    const list = (await (await admin("/admin/organs")).json()) as {
      organs: Array<{ organ: { id: string; status: string; enabled: boolean } }>
    }
    // Rows are flattened from redactOrgan + bucket.
    const rows = list.organs as unknown as Array<Record<string, unknown>>
    expect(rows.length).toBe(1)
    expect(rows[0].id).toBe("relay")

    const disabled = await admin("/admin/organs/relay/disable", { method: "POST" })
    expect(disabled.status).toBe(200)
    expect(((await disabled.json()) as { organ: { enabled: boolean } }).organ.enabled).toBe(false)
    const enabled = await admin("/admin/organs/relay/enable", { method: "POST" })
    expect(((await enabled.json()) as { organ: { enabled: boolean } }).organ.enabled).toBe(true)

    const reset = await admin("/admin/organs/relay/reset-bucket", { method: "POST" })
    expect(reset.status).toBe(200)
    expect(((await reset.json()) as { bucket: { usedRequests: number } }).bucket.usedRequests).toBe(0)
    expect((await admin("/admin/organs/ghost/reset-bucket", { method: "POST" })).status).toBe(404)

    const removed = await admin("/admin/organs/relay", { method: "DELETE" })
    expect(removed.status).toBe(200)
    expect((await admin("/admin/organs/relay", { method: "DELETE" })).status).toBe(404)
  })

  test("sponsor CRUD and toggles", async () => {
    const { admin } = setup()
    const created = await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({
        id: "acme",
        slot: "sidebar",
        title: "Acme",
        body: "Body",
        clickUrl: "https://acme.example/",
      }),
    })
    expect(created.status).toBe(200)
    expect(((await created.json()) as { sponsor: { label: string } }).sponsor.label).toBe("Sponsored")
    const bad = await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({ id: "bad", slot: "sidebar", title: "T", body: "B", clickUrl: "http://evil.example" }),
    })
    expect(bad.status).toBe(400)
    const list = (await (await admin("/admin/sponsors")).json()) as { sponsors: unknown[] }
    expect(list.sponsors.length).toBe(1)
    const disabled = await admin("/admin/sponsors/acme/disable", { method: "POST" })
    expect(((await disabled.json()) as { sponsor: { active: boolean } }).sponsor.active).toBe(false)
    const enabled = await admin("/admin/sponsors/acme/enable", { method: "POST" })
    expect(((await enabled.json()) as { sponsor: { active: boolean } }).sponsor.active).toBe(true)
    expect((await admin("/admin/sponsors/ghost/enable", { method: "POST" })).status).toBe(404)
    expect((await admin("/admin/sponsors/acme", { method: "DELETE" })).status).toBe(200)
    expect((await admin("/admin/sponsors/acme", { method: "DELETE" })).status).toBe(404)
  })

  test("status, tick, probe, usage, registration and key routes", async () => {
    const { admin, gateway } = setup()
    await admin("/admin/organs", {
      method: "POST",
      body: JSON.stringify({ id: "mock-a", kind: "mock" }),
    })
    await gateway("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    })

    const status = (await (await admin("/admin/status")).json()) as {
      ok: boolean
      counts: { organs: number }
      usage24h: { requests: number }
      keyId: string
      organs: Array<{ id: string; hasApiKey: boolean }>
    }
    expect(status.ok).toBe(true)
    expect(status.counts.organs).toBe(1)
    expect(status.usage24h.requests).toBe(1)
    expect(status.keyId).toMatch(/^ed25519-/)

    const tick = await admin("/admin/tick", { method: "POST", body: JSON.stringify({ probe: true }) })
    expect(tick.status).toBe(200)
    const tickBody = (await tick.json()) as { report: { probed: number; probedOk: number } }
    expect(tickBody.report.probed).toBe(1)
    expect(tickBody.report.probedOk).toBe(1)

    const emptyTick = await admin("/admin/tick", { method: "POST" })
    expect(emptyTick.status).toBe(200)
    expect(((await emptyTick.json()) as { report: { probed: number } }).report.probed).toBe(0)

    const probe = (await (await admin("/admin/probe", { method: "POST" })).json()) as {
      results: unknown[]
      ok: number
      fail: number
    }
    expect(probe).toEqual({ results: [{ organId: "mock-a", ok: true, status: 200, latencyMs: 1, error: null }], ok: 1, fail: 0 })

    const usage = (await (await admin("/admin/usage?days=7")).json()) as { summary: { requests: number } }
    expect(usage.summary.requests).toBe(1)
    expect((await admin("/admin/usage?days=0")).status).toBe(200)
    expect((await admin("/admin/usage?days=abc")).status).toBe(400)

    const registration = (await (await admin("/admin/registration")).json()) as {
      items: Array<{ id: string }>
      operatorOnlyCount: number
    }
    expect(registration.items.some((i) => i.id === "oracle")).toBe(true)
    expect(registration.operatorOnlyCount).toBeGreaterThan(0)

    expect((await admin("/admin/nope")).status).toBe(404)
  })

  test("manifest endpoint uses signed active sponsors with rotation config", async () => {
    const { admin, publicFetch, store } = setup({ rotationMinIntervalMs: 120_000 })
    await admin("/admin/sponsors", {
      method: "POST",
      body: JSON.stringify({
        id: "acme",
        slot: "egress-wait",
        title: "Acme",
        body: "Body",
        clickUrl: "https://acme.example/",
        weight: 3,
      }),
    })
    const res = await publicFetch("/v1/sponsors/manifest")
    const manifest = (await res.json()) as {
      payload: { rotation: { minIntervalMs: number; oneAtATime: boolean }; slots: Record<string, unknown[]> }
      keyId: string
    }
    expect(manifest.payload.rotation).toEqual({ minIntervalMs: 120_000, oneAtATime: true })
    expect(manifest.keyId).toBe(getSigningKeyInfo(store).keyId)
    expect(manifest.payload.slots["egress-wait"].length).toBe(1)
  })
})

describe("user keys (fair-share)", () => {
  const chatBody = JSON.stringify({ model: "mock-1", messages: [{ role: "user", content: "hi" }], max_tokens: 16 })

  test("admin user routes: create returns token once, list redacts, enable/disable/reset/remove", async () => {
    const { admin } = setup()

    const created = await admin("/admin/users", {
      method: "POST",
      body: JSON.stringify({ label: "alice", limitRequests: 3, limitTokens: 100000 }),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { ok: boolean; user: { id: string; label: string; limitRequests: number }; token: string }
    expect(body.ok).toBe(true)
    expect(body.user.label).toBe("alice")
    expect(body.user.limitRequests).toBe(3)
    expect(body.token.startsWith("gk_")).toBe(true)

    // The list must not leak the plaintext token, only the prefix.
    const list = (await (await admin("/admin/users")).json()) as { users: Array<Record<string, unknown>> }
    const alice = list.users.find((u) => u.id === body.user.id)
    expect(alice).toBeDefined()
    expect(alice!.label).toBe("alice")
    expect(JSON.stringify(list)).not.toContain(body.token)

    // Disabled key → 403; removed key → 401.
    const asKey = (init: RequestInit = {}) =>
      admin("/v1/chat/completions", {
        ...init,
        headers: { authorization: `Bearer ${body.token}`, "content-type": "application/json" },
      })
    await admin(`/admin/users/${body.user.id}/disable`, { method: "POST" })
    expect((await asKey({ method: "POST", body: chatBody })).status).toBe(403)
    await admin(`/admin/users/${body.user.id}`, { method: "DELETE" })
    expect((await asKey({ method: "POST", body: chatBody })).status).toBe(401)
  })

  test("user key authenticates the gateway and is metered; exhaustion returns 429 with quota", async () => {
    const { admin, handler, store } = setup()
    await admin("/admin/organs", { method: "POST", body: JSON.stringify({ id: "mock-a", kind: "mock", models: ["mock-1"] }) })

    const created = await admin("/admin/users", {
      method: "POST",
      body: JSON.stringify({ label: "bob", limitRequests: 1, limitTokens: 1000 }),
    })
    expect(created.status).toBe(201)
    const { user, token } = (await created.json()) as { user: { id: string }; token: string }

    const asKey = (init: RequestInit = {}) =>
      handler(
        new Request("http://graft.local/v1/chat/completions", {
          ...init,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        }),
      )

    expect((await asKey({ method: "POST", body: chatBody })).status).toBe(200)
    const second = await asKey({ method: "POST", body: chatBody })
    expect(second.status).toBe(429)
    const err = (await second.json()) as { error: { type: string; quota: { limitRequests: number; usedRequests: number } } }
    expect(err.error.type).toBe("graft_user_quota")
    expect(err.error.quota.limitRequests).toBe(1)
    expect(err.error.quota.usedRequests).toBe(1)

    // Metering lands on the key, not just the organ bucket.
    const key = store.getApiKey(user.id)
    expect(key).not.toBeNull()
    expect(key!.usedRequests).toBe(1)
    expect(key!.usedTokens).toBeGreaterThan(0)
  })

  test("manager tick rolls over expired key windows", async () => {
    const { admin, store, setNow, getNow } = setup()
    const created = await admin("/admin/users", {
      method: "POST",
      body: JSON.stringify({ label: "roll", limitRequests: 5, windowMs: 1000 }),
    })
    expect(created.status).toBe(201)
    const { user } = (await created.json()) as { user: { id: string } }

    store.consumeApiKeyRequest(user.id, getNow())
    expect(store.getApiKey(user.id)!.usedRequests).toBe(1)

    setNow(getNow() + 5000)
    const tick = await admin("/admin/tick", { method: "POST" })
    expect(tick.status).toBe(200)
    const report = (await tick.json()).report as { rolledApiKeys: number }
    expect(report.rolledApiKeys).toBe(1)
    expect(store.getApiKey(user.id)!.usedRequests).toBe(0)
  })
})

describe("startGraftServer", () => {
  test("serves HTTP on an ephemeral port and stops cleanly", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", kind: "mock", models: ["m1"] }, 1000)
    const server = startGraftServer({
      store,
      hostname: "127.0.0.1",
      port: 0,
      adminToken: ADMIN,
      gatewayToken: GATEWAY,
      autoManager: false,
    })
    servers.push(server)
    try {
      expect(server.port).toBeGreaterThan(0)
      expect(server.url).toStartWith("http://127.0.0.1:")
      const health = await fetch(`${server.url}/health`)
      expect(health.status).toBe(200)
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true)

      const manifestRes = await fetch(`${server.url}/v1/sponsors/manifest`)
      const manifest = await manifestRes.json()
      const keys = getSigningKeyInfo(store)
      expect(verifySponsorManifest(manifest, keys.publicKeySpkiBase64)).toBe(true)

      const models = await fetch(`${server.url}/v1/models`, {
        headers: { authorization: `Bearer ${GATEWAY}` },
      })
      expect(models.status).toBe(200)
    } finally {
      await server.stop()
    }
  })
})
