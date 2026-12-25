import { afterEach, describe, expect, test } from "bun:test"
import { purgeIntegrationCredentials, purgePlaceholderCredentials } from "./presets-credentials"

type Seen = { method: string; path: string; authorization: string | null }

const servers: Array<ReturnType<typeof Bun.serve>> = []

function serve(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  servers.push(server)
  return `http://127.0.0.1:${server.port}`
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

const endpoint = (url: string) => ({ url, authorization: "Basic dGVzdDpzZWNyZXQ=" })

describe("purgeIntegrationCredentials", () => {
  test("deletes only credentials for the named integration", async () => {
    const seen: Seen[] = []
    const url = serve((request) => {
      const path = new URL(request.url).pathname
      seen.push({
        method: request.method,
        path,
        authorization: request.headers.get("authorization"),
      })

      if (request.method === "GET" && path === "/api/credential")
        return Response.json({
          data: [
            { id: "cred_target_1", integrationID: "malbe-free", label: "old", active: true, value: { key: "public" } },
            { id: "cred_other", integrationID: "opencode", label: "keep", active: true, value: { key: "zen" } },
            { id: "cred_target_2", integrationID: "malbe-free", label: "older", active: false, value: {} },
            { id: "cred_prefix", integrationID: "malbe-free-extra", label: "keep", active: true, value: {} },
            { integrationID: "malbe-free", label: "malformed without id" },
          ],
        })

      if (request.method === "DELETE") return new Response(null, { status: 204 })
      return new Response("unexpected", { status: 500 })
    })

    const result = await purgeIntegrationCredentials({ endpoint: endpoint(url), integrationID: "malbe-free" })

    expect(result).toEqual({ ok: true })
    expect(seen).toEqual([
      { method: "GET", path: "/api/credential", authorization: endpoint(url).authorization },
      { method: "DELETE", path: "/api/credential/cred_target_1", authorization: endpoint(url).authorization },
      { method: "DELETE", path: "/api/credential/cred_target_2", authorization: endpoint(url).authorization },
    ])
  })

  test("does nothing when the integration has no stored credential", async () => {
    const seen: string[] = []
    const url = serve((request) => {
      const path = new URL(request.url).pathname
      seen.push(`${request.method} ${path}`)
      if (request.method === "GET") return Response.json({ data: [] })
      return new Response(null, { status: 500 })
    })

    expect(await purgeIntegrationCredentials({ endpoint: endpoint(url), integrationID: "malbe-free" })).toEqual({
      ok: true,
    })
    expect(seen).toEqual(["GET /api/credential"])
  })

  test("treats an already removed credential as cleared", async () => {
    const url = serve((request) => {
      if (request.method === "GET")
        return Response.json({ data: [{ id: "cred_gone", integrationID: "malbe-free" }] })
      return new Response(null, { status: 404 })
    })

    expect(await purgeIntegrationCredentials({ endpoint: endpoint(url), integrationID: "malbe-free" })).toEqual({
      ok: true,
    })
  })

  test("fails closed when the list or delete does not succeed", async () => {
    const badList = serve(() => new Response("boom", { status: 503 }))
    expect(await purgeIntegrationCredentials({ endpoint: endpoint(badList), integrationID: "malbe-free" })).toEqual({
      ok: false,
      error: "credential list returned HTTP 503",
    })

    const badDelete = serve((request) =>
      request.method === "GET"
        ? Response.json({ data: [{ id: "cred_stuck", integrationID: "malbe-free" }] })
        : new Response("boom", { status: 500 }),
    )
    expect(await purgeIntegrationCredentials({ endpoint: endpoint(badDelete), integrationID: "malbe-free" })).toEqual({
      ok: false,
      error: "clearing stored credential cred_stuck returned HTTP 500",
    })
  })

  test("rejects a malformed list instead of assuming there is nothing to clear", async () => {
    const url = serve(() => Response.json({ unexpected: [] }))

    expect(await purgeIntegrationCredentials({ endpoint: endpoint(url), integrationID: "malbe-free" })).toEqual({
      ok: false,
      error: "credential list returned an unexpected body",
    })
  })
})

describe("purgePlaceholderCredentials", () => {
  test("removes only literal public placeholder keys for the named anonymous integrations", async () => {
    const seen: Seen[] = []
    const url = serve((request) => {
      const path = new URL(request.url).pathname
      seen.push({
        method: request.method,
        path,
        authorization: request.headers.get("authorization"),
      })

      if (request.method === "GET" && path === "/api/credential")
        return Response.json({
          data: [
            {
              id: "cred_public",
              integrationID: "malbe-free",
              value: { type: "key", key: "public" },
            },
            {
              id: "cred_oauth",
              integrationID: "malbe-free",
              value: { type: "oauth", access: "secret", refresh: "secret" },
            },
            {
              id: "cred_pat",
              integrationID: "malbe-free",
              value: { type: "key", key: "kilo_pat_real" },
            },
            {
              id: "cred_other_public",
              integrationID: "opencode",
              value: { type: "key", key: "public" },
            },
            {
              id: "cred_other_anon",
              integrationID: "another-free",
              value: { type: "key", key: "public" },
            },
            {
              id: "cred_extra",
              integrationID: "malbe-free-extra",
              value: { type: "key", key: "public" },
            },
            {
              id: "cred_legacy_shape",
              integrationID: "another-free",
              value: { key: "public" },
            },
            {
              integrationID: "malbe-free",
              value: { type: "key", key: "public" },
            },
          ],
        })

      if (request.method === "DELETE") return new Response(null, { status: 204 })
      return new Response("unexpected", { status: 500 })
    })

    const result = await purgePlaceholderCredentials({
      endpoint: endpoint(url),
      integrationIDs: ["malbe-free", "another-free"],
    })

    expect(result).toEqual({ ok: true, removed: 2 })
    expect(seen).toEqual([
      { method: "GET", path: "/api/credential", authorization: endpoint(url).authorization },
      { method: "DELETE", path: "/api/credential/cred_public", authorization: endpoint(url).authorization },
      { method: "DELETE", path: "/api/credential/cred_other_anon", authorization: endpoint(url).authorization },
    ])
  })

  test("does nothing when there are no anonymous integrations", async () => {
    let calls = 0
    const url = serve(() => {
      calls++
      return Response.json({ data: [] })
    })

    expect(await purgePlaceholderCredentials({ endpoint: endpoint(url), integrationIDs: [] })).toEqual({
      ok: true,
      removed: 0,
    })
    expect(calls).toBe(0)
  })

  test("fails closed when listing or clearing the placeholder fails", async () => {
    const badList = serve(() => new Response("boom", { status: 503 }))
    expect(
      await purgePlaceholderCredentials({ endpoint: endpoint(badList), integrationIDs: ["malbe-free"] }),
    ).toEqual({
      ok: false,
      error: "credential list returned HTTP 503",
    })

    const badDelete = serve((request) =>
      request.method === "GET"
        ? Response.json({ data: [{ id: "cred_stuck", integrationID: "malbe-free", value: { type: "key", key: "public" } }] })
        : new Response("boom", { status: 500 }),
    )
    expect(
      await purgePlaceholderCredentials({ endpoint: endpoint(badDelete), integrationIDs: ["malbe-free"] }),
    ).toEqual({
      ok: false,
      error: "clearing stored credential cred_stuck returned HTTP 500",
    })
  })
})
