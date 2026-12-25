// language: TypeScript, file: packages/core/test/plugin/provider-kilo-oauth.test.ts, runtime: Bun + Effect
import { describe, expect } from "bun:test"
import { Effect, Schedule } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { KiloPlugin } from "@opencode/core/plugin/provider/kilo"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const integrationID = Integration.ID.make("malbe-free")
const methodID = Integration.MethodID.make("browser")
const issuer = "https://uts.kiloapps.io"
const clientID = "https://uts.kiloapps.io/oauth/dcr/registered-client"

type RecordedRequest = {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly text: string
}

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
const registration = () => json({ client_id: clientID }, 201)
const tokenPair = (access: string, refresh: string) =>
  json({
    access_token: "top-level-unused",
    token_type: "Bearer",
    expires_in: 600,
    issued_tokens: [
      { access_token: `${access}-profile`, scope: "kilo-gateway:profile.read", expires_in: 600 },
      { access_token: access, scope: "kilo-gateway:inference", expires_in: 600 },
    ],
    refresh_token: refresh,
  })
const expired = (metadata: Record<string, unknown>, refresh = `refresh-${crypto.randomUUID()}`) =>
  Credential.OAuth.make({
    type: "oauth",
    methodID,
    access: "stale-access",
    refresh,
    expires: 1,
    metadata,
  })
const connectionOf = (saved: Credential.Info) => ({
  type: "credential" as const,
  id: saved.id,
  label: saved.label,
  method: "oauth" as const,
})
const tokenRequests = (requests: RecordedRequest[]) =>
  requests
    .filter((request) => request.url === `${issuer}/token`)
    .map((request) => ({
      url: request.url,
      form: Object.fromEntries(new URLSearchParams(request.text)),
    }))

const fixture = Effect.fn(function* () {
  const requests: RecordedRequest[] = []
  const replies: (Response | Effect.Effect<Response>)[] = []
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      const text = yield* Effect.promise(() => web.clone().text()).pipe(Effect.orElseSucceed(() => ""))
      requests.push({ url: web.url, method: web.method, headers: web.headers, text })
      const response = replies.shift()
      if (!response) throw new Error(`Unexpected request: ${web.method} ${web.url}`)
      return HttpClientResponse.fromWeb(request, yield* Effect.isEffect(response) ? response : Effect.succeed(response))
    }),
  )
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* KiloPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))
  const integrations = yield* Integration.Service
  const credentials = yield* Credential.Service
  const status = (attemptID: Integration.AttemptID) =>
    integrations.oauth
      .status({ integrationID, attemptID })
      .pipe(
        Effect.repeat({ until: (value) => value.status !== "pending", schedule: Schedule.spaced("1 millis") }),
        Effect.timeout("3 seconds"),
      )
  const connect = Effect.gen(function* () {
    const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
    const url = new URL(attempt.url)
    const callback = new URL(url.searchParams.get("redirect_uri") ?? "")
    callback.searchParams.set("state", url.searchParams.get("state") ?? "")
    callback.searchParams.set("iss", issuer)
    callback.searchParams.set("code", "auth-code")
    return { attempt, url, callback }
  })
  return { requests, replies, integrations, credentials, status, connect }
})

describe("KiloPlugin OAuth", () => {
  it.effect("is registered so the browser OAuth method loads with the provider plugins", () =>
    Effect.gen(function* () {
      expect(ProviderPlugins).toContain(KiloPlugin)
    }),
  )

  it.effect("registers malbe-free with the browser OAuth method and a Kilo API-key fallback", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const integration = yield* test.integrations.get(integrationID)
      expect(integration?.name).toBe("Kilo Gateway")
      expect(integration?.methods).toEqual([
        { id: methodID, type: "oauth", label: "Login with Kilo (browser)" },
        { type: "key", label: "Kilo API key (kilo_pat_...)" },
      ])
      expect(test.requests).toHaveLength(0)
    }),
  )

  it.live("registers a loopback client, runs PKCE, and exchanges the code for the inference token", () =>
    withEnv({ KILO_OAUTH_CLIENT_ID: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.replies.push(registration(), tokenPair("inference-access", "refresh-1"))
        const now = Date.now()
        const login = yield* test.connect
        expect(login.url.origin + login.url.pathname).toBe("https://uts.kiloapps.io/authorize")
        const params = Object.fromEntries(login.url.searchParams)
        expect(params).toMatchObject({
          response_type: "code",
          client_id: clientID,
          scope: "kilo-gateway:inference",
          resource: "https://ai-gateway.kilo.ai",
          code_challenge_method: "S256",
        })
        expect(params.state).toBeTruthy()
        const callback = new URL(params.redirect_uri ?? "")
        expect(callback.hostname).toBe("127.0.0.1")
        expect(callback.pathname).toBe("/callback")
        expect(callback.port).toBeTruthy()

        expect(test.requests).toHaveLength(1)
        const dcr = test.requests[0]!
        expect(dcr.method).toBe("POST")
        expect(dcr.url).toBe("https://uts.kiloapps.io/register")
        expect(dcr.headers.get("content-type")).toContain("application/json")
        expect(JSON.parse(dcr.text)).toEqual({
          client_name: "Malbe",
          redirect_uris: ["http://127.0.0.1/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        })

        const page = yield* Effect.promise(() => fetch(login.callback, { headers: { Connection: "close" } }))
        expect(page.status).toBe(200)
        expect(yield* Effect.promise(() => page.text())).toContain("Authorization successful")
        expect((yield* test.status(login.attempt.attemptID)).status).toBe("complete")

        expect(test.requests).toHaveLength(2)
        const exchange = test.requests[1]!
        expect(exchange.method).toBe("POST")
        expect(exchange.url).toBe("https://uts.kiloapps.io/token")
        expect(exchange.headers.get("content-type")).toContain("application/x-www-form-urlencoded")
        const form = new URLSearchParams(exchange.text)
        expect(Object.fromEntries(form)).toMatchObject({
          grant_type: "authorization_code",
          client_id: clientID,
          code: "auth-code",
          redirect_uri: params.redirect_uri,
        })
        const verifier = form.get("code_verifier") ?? ""
        expect(verifier.length).toBeGreaterThanOrEqual(43)
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
        )
        expect(params.code_challenge).toBe(Buffer.from(digest).toString("base64url"))

        const saved = (yield* test.credentials.list(integrationID))[0]
        expect(saved?.label).toBe("Kilo account")
        expect(saved?.value.type).toBe("oauth")
        if (saved?.value.type !== "oauth") throw new Error("Expected OAuth credential")
        expect(saved.value.methodID).toBe(methodID)
        expect(saved.value.access).toBe("inference-access")
        expect(saved.value.refresh).toBe("refresh-1")
        expect(saved.value.metadata).toEqual({ clientID })
        expect(saved.value.expires).toBeGreaterThanOrEqual(now + 600_000)
        expect(saved.value.expires).toBeLessThanOrEqual(Date.now() + 600_000)
      }),
    ),
  )

  it.live("reuses the stored OAuth client registration instead of registering again", () =>
    withEnv({ KILO_OAUTH_CLIENT_ID: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const storedClientID = "https://uts.kiloapps.io/oauth/dcr/stored-client"
        yield* test.credentials.create({
          integrationID,
          value: Credential.OAuth.make({
            type: "oauth",
            methodID,
            access: "old-access",
            refresh: "old-refresh",
            expires: Date.now() + 86_400_000,
            metadata: { clientID: storedClientID },
          }),
        })
        test.replies.push(tokenPair("inference-access", "refresh-2"))
        const login = yield* test.connect
        expect(login.url.searchParams.get("client_id")).toBe(storedClientID)
        yield* Effect.promise(() => fetch(login.callback, { headers: { Connection: "close" } }))
        expect((yield* test.status(login.attempt.attemptID)).status).toBe("complete")
        expect(test.requests.map((request) => request.url)).toEqual([`${issuer}/token`])
        expect(new URLSearchParams(test.requests[0]!.text).get("client_id")).toBe(storedClientID)
      }),
    ),
  )

  it.live("lets KILO_OAUTH_CLIENT_ID override client registration", () =>
    withEnv({ KILO_OAUTH_CLIENT_ID: "partner-client" }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.replies.push(tokenPair("inference-access", "refresh-3"))
        const login = yield* test.connect
        expect(login.url.searchParams.get("client_id")).toBe("partner-client")
        yield* Effect.promise(() => fetch(login.callback, { headers: { Connection: "close" } }))
        expect((yield* test.status(login.attempt.attemptID)).status).toBe("complete")
        expect(test.requests.map((request) => request.url)).toEqual([`${issuer}/token`])
        expect(new URLSearchParams(test.requests[0]!.text).get("client_id")).toBe("partner-client")
      }),
    ),
  )

  const invalidCallbacks: Array<{ name: string; change: (params: URLSearchParams) => void; message: string }> = [
    { name: "state mismatch", change: (params) => params.set("state", "wrong-state"), message: "Invalid OAuth state" },
    {
      name: "wrong issuer",
      change: (params) => params.set("iss", "https://evil.example"),
      message: "Invalid OAuth issuer",
    },
    { name: "missing issuer", change: (params) => params.delete("iss"), message: "Invalid OAuth issuer" },
    {
      name: "denied with description",
      change: (params) => {
        params.delete("code")
        params.set("error", "access_denied")
        params.set("error_description", "User declined access")
      },
      message: "User declined access",
    },
    {
      name: "denied without description",
      change: (params) => {
        params.delete("code")
        params.set("error", "access_denied")
      },
      message: "access_denied",
    },
    {
      name: "missing code",
      change: (params) => params.delete("code"),
      message: "Missing authorization code",
    },
    {
      name: "blank code",
      change: (params) => params.set("code", "   "),
      message: "Missing authorization code",
    },
  ]
  for (const invalid of invalidCallbacks) {
    it.live(`rejects invalid callbacks (${invalid.name})`, () =>
      withEnv({ KILO_OAUTH_CLIENT_ID: "partner-client" }, () =>
        Effect.gen(function* () {
          const test = yield* fixture()
          const login = yield* test.connect
          invalid.change(login.callback.searchParams)
          const response = yield* Effect.promise(() => fetch(login.callback, { headers: { Connection: "close" } }))
          expect(response.status).toBe(400)
          expect(yield* Effect.promise(() => response.text())).toContain("Authorization failed")
          expect(yield* test.status(login.attempt.attemptID)).toMatchObject({
            status: "failed",
            message: invalid.message,
          })
          expect(test.requests).toHaveLength(0)
          expect(yield* test.credentials.list(integrationID)).toEqual([])
        }),
      ),
    )
  }

  it.live("does not echo the authorization code or verifier back in an exchange error page", () =>
    withEnv({ KILO_OAUTH_CLIENT_ID: "partner-client" }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.replies.push(
          json({ error: "invalid_grant", error_description: "Code auth-code was already used" }, 400),
        )
        const login = yield* test.connect
        const page = yield* Effect.promise(() => fetch(login.callback, { headers: { Connection: "close" } }))
        expect(page.status).toBe(400)
        const text = yield* Effect.promise(() => page.text())
        expect(text).toContain("Kilo sign-in failed (HTTP 400). Start a new sign-in.")
        expect(text).not.toContain("auth-code")
        const verifier = new URLSearchParams(test.requests[0]!.text).get("code_verifier") ?? ""
        expect(verifier).toBeTruthy()
        expect(text).not.toContain(verifier)
        expect(yield* test.status(login.attempt.attemptID)).toMatchObject({
          status: "failed",
          message: "Kilo sign-in failed (HTTP 400). Start a new sign-in.",
        })
        expect(yield* test.credentials.list(integrationID)).toEqual([])
      }),
    ),
  )

  it.live("keeps a safe exchange error description on the callback page", () =>
    withEnv({ KILO_OAUTH_CLIENT_ID: "partner-client" }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.replies.push(json({ error: "invalid_grant", error_description: "Code expired" }, 400))
        const login = yield* test.connect
        const page = yield* Effect.promise(() => fetch(login.callback, { headers: { Connection: "close" } }))
        expect(page.status).toBe(400)
        expect(yield* Effect.promise(() => page.text())).toContain("Kilo sign-in failed: Code expired")
        expect((yield* test.status(login.attempt.attemptID)).status).toBe("failed")
      }),
    ),
  )

  it.live("shares one refresh exchange and persists the rotated token", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const refresh = `refresh-${crypto.randomUUID()}`
      test.replies.push(
        Effect.sleep("50 millis").pipe(Effect.as(tokenPair("refreshed-access", `${refresh}-rotated`))),
      )
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, refresh),
      })
      const resolved = yield* Effect.all(
        Array.from({ length: 3 }, () => test.integrations.connection.resolve(connectionOf(saved))),
        { concurrency: "unbounded" },
      )
      expect(resolved.map((value) => (value?.type === "oauth" ? value.access : undefined))).toEqual([
        "refreshed-access",
        "refreshed-access",
        "refreshed-access",
      ])
      const requests = tokenRequests(test.requests)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.form).toEqual({
        grant_type: "refresh_token",
        client_id: clientID,
        refresh_token: refresh,
      })
      const updated = yield* test.credentials.get(saved.id)
      if (updated?.value.type !== "oauth") throw new Error("Expected OAuth credential")
      expect(updated.value.access).toBe("refreshed-access")
      expect(updated.value.refresh).toBe(`${refresh}-rotated`)
      expect(updated.value.metadata).toEqual({ clientID })
    }),
  )

  it.live("retries a temporary 429 rotation cooldown after Retry-After with the same refresh token", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const refresh = `refresh-${crypto.randomUUID()}`
      test.replies.push(
        json({ error: "temporarily_unavailable" }, 429, { "retry-after": "0" }),
        tokenPair("after-cooldown-access", `${refresh}-rotated`),
      )
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, refresh),
      })
      const resolved = yield* test.integrations.connection.resolve(connectionOf(saved))
      if (resolved?.type !== "oauth") throw new Error("Expected OAuth credential")
      expect(resolved.access).toBe("after-cooldown-access")
      expect(resolved.refresh).toBe(`${refresh}-rotated`)
      const requests = tokenRequests(test.requests)
      expect(requests).toHaveLength(2)
      expect(requests.map((request) => request.form)).toEqual([
        { grant_type: "refresh_token", client_id: clientID, refresh_token: refresh },
        { grant_type: "refresh_token", client_id: clientID, refresh_token: refresh },
      ])
    }),
  )

  it.live("does not wait out a 429 Retry-After longer than the refresh budget", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const refresh = `refresh-${crypto.randomUUID()}`
      test.replies.push(json({ error: "temporarily_unavailable" }, 429, { "retry-after": "30" }))
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, refresh),
      })
      const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
      expect(error.message).toBe("Kilo is limiting token rotation. Try again in 30s.")
      expect(tokenRequests(test.requests)).toHaveLength(1)
    }),
  )

  it.live("surfaces invalid_grant as a sign-in-again error", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const refresh = `refresh-${crypto.randomUUID()}`
      test.replies.push(json({ error: "invalid_grant", error_description: "Refresh token expired" }, 400))
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, refresh),
      })
      const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
      expect(error.message).toBe("Kilo login expired or was revoked. Sign in with Kilo again.")
      expect(tokenRequests(test.requests)).toHaveLength(1)
    }),
  )

  it.live("does not retry a 503 refresh response", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const refresh = `refresh-${crypto.randomUUID()}`
      test.replies.push(json({ error: "temporarily_unavailable" }, 503))
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, refresh),
      })
      const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
      expect(error.message).toContain("Kilo token refresh failed (HTTP 503)")
      expect(tokenRequests(test.requests)).toHaveLength(1)
    }),
  )

  it.live("fails when a refresh response omits the rotating refresh token", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const refresh = `refresh-${crypto.randomUUID()}`
      test.replies.push(
        json({
          access_token: "top-level",
          expires_in: 600,
          issued_tokens: [{ access_token: "inference-access", scope: "kilo-gateway:inference", expires_in: 600 }],
        }),
      )
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, refresh),
      })
      const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
      expect(error.message).toContain("returned no rotating refresh token")
    }),
  )

  it.live("fails without a network call when the stored credential has no client ID and no override", () =>
    withEnv({ KILO_OAUTH_CLIENT_ID: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const saved = yield* test.credentials.create({
          integrationID,
          value: expired({}),
        })
        const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
        expect(error.message).toContain("missing its OAuth client registration")
        expect(test.requests).toHaveLength(0)
      }),
    ),
  )

  it.live("fails without a network call when the stored credential has no refresh token", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const saved = yield* test.credentials.create({
        integrationID,
        value: expired({ clientID }, ""),
      })
      const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
      expect(error.message).toContain("cannot be refreshed")
      expect(test.requests).toHaveLength(0)
    }),
  )
})
