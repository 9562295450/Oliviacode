// language: TypeScript, file: packages/core/src/plugin/provider/kilo.ts, runtime: Bun + Effect
// Kilo Gateway (Malbe Free): legacy referer headers for the Kilo endpoint plus
// a Kilo account OAuth method. Kilo's OAuth server (UTS) issues short-lived
// inference tokens through a loopback authorization-code + PKCE flow; local
// clients self-register at POST /register (DCR, loopback redirects only).
import { Clock, Deferred, Duration, Effect, Exit, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { Server, ServerResponse } from "node:http"
import { define } from "@opencode/plugin/effect/plugin"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { OauthCallbackPage } from "../../oauth/page.js"
import type { PluginInternal } from "../internal.js"

const integrationID = Integration.ID.make("malbe-free")
const methodID = Integration.MethodID.make("browser")
const issuer = "https://uts.kiloapps.io"
const registerEndpoint = `${issuer}/register`
const authorizeEndpoint = `${issuer}/authorize`
const tokenEndpoint = `${issuer}/token`
const gatewayResource = "https://ai-gateway.kilo.ai"
const inferenceScope = "kilo-gateway:inference"
const callbackHost = "127.0.0.1"
const callbackPath = "/callback"
// Registered without a port: Kilo matches HTTP loopback redirect URIs by
// scheme/host/path and accepts any ephemeral port (RFC 8252 section 7.3).
const registeredRedirectURI = `http://${callbackHost}${callbackPath}`
const clientName = "Malbe"

const IssuedToken = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.optional(Schema.Number),
  scope: Schema.optional(Schema.String),
})
const Token = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.optional(Schema.Number),
  scope: Schema.optional(Schema.String),
  issued_tokens: Schema.optional(Schema.Array(IssuedToken)),
  refresh_token: Schema.optional(Schema.String),
})
const Registration = Schema.Struct({ client_id: Schema.NonEmptyString })
const ErrorBody = Schema.Struct({
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
})
const decodeError = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody))

// Kilo rotates the refresh token on every refresh and revokes the whole grant
// family when a retired token is replayed, so concurrent refreshes of the same
// credential must share one exchange. Successful refreshes stay cached briefly:
// a caller holding the pre-rotation token would otherwise spend it again.
const refreshing = new Map<string, { attempt: Deferred.Deferred<Credential.OAuth, Error>; until: number }>()
const refreshRetention = 60_000
// Kilo's 429 rotation cooldown leaves the current refresh token valid and gives
// a Retry-After. Stay inside the integration's 30s refresh timeout before waiting.
const maxCooldownWait = 15_000

export const KiloPlugin = define({
  id: "opencode.provider.kilo",
  effect: Effect.fn(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    const credentials = yield* Credential.Service

    yield* ctx.provider.transform((evt) => {
      for (const item of evt.list()) {
        if (item.provider.package !== "@opencode/ai/providers/openai-compatible") continue
        if (item.provider.settings?.baseURL !== "https://api.kilo.ai/api/gateway") continue
        evt.update(item.provider.id, (provider) => {
          provider.headers = { ...provider.headers, "HTTP-Referer": "https://opencode.ai/", "X-Title": "opencode" }
        })
      }
    })

    yield* ctx.integration.transform((editor) => {
      // The Malbe Free preset configures a provider named `malbe-free`, which the
      // model resolver and connect dialog look up as integration `malbe-free`.
      editor.update(integrationID, (integration) => {
        integration.name = "Kilo Gateway"
      })
      editor.method.update({
        integrationID,
        method: { id: methodID, type: "oauth", label: "Login with Kilo (browser)" },
        label: () => "Kilo account",
        refresh: (value) => refreshCredential(http, value),
        authorize: () => authorize(http, credentials),
      })
      // ConfigProviderPlugin only adds its default key method when the integration
      // does not exist yet, so supply the API-key fallback alongside OAuth.
      editor.method.update({
        integrationID,
        method: { type: "key", label: "Kilo API key (kilo_pat_...)" },
      })
    })
  }),
}) satisfies PluginInternal.InternalPlugin

const authorize = (http: HttpClient.HttpClient, credentials: Credential.Interface) =>
  Effect.gen(function* () {
    const clientID = yield* resolveClientID(http, credentials)
    const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
    const challenge = Buffer.from(
      yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
    ).toString("base64url")
    const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")

    const callback = yield* Deferred.make<{ code: string; response: ServerResponse }, Error>()
    const { createServer } = yield* Effect.promise(() => import("node:http"))
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://${callbackHost}`)
      if (request.method !== "GET" || url.pathname !== callbackPath) {
        response.writeHead(404).end()
        return
      }
      const error = callbackError(url.searchParams, state)
      if (error) {
        response
          .writeHead(400, { "Content-Type": "text/html" })
          .end(OauthCallbackPage.error(error, { provider: "Kilo" }))
        Effect.runSync(Deferred.fail(callback, new Error(error)))
        return
      }
      if (!Effect.runSync(Deferred.succeed(callback, { code: url.searchParams.get("code") ?? "", response }))) {
        response.writeHead(409).end("OAuth callback already received")
      }
    })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close()
        server.closeAllConnections()
      }),
    )
    yield* listen(server)
    const address = server.address()
    if (!address || typeof address === "string")
      return yield* Effect.fail(new Error("Missing Kilo OAuth callback port"))
    const redirectURI = `http://${callbackHost}:${address.port}${callbackPath}`

    return {
      mode: "auto" as const,
      url: `${authorizeEndpoint}?${new URLSearchParams({
        response_type: "code",
        client_id: clientID,
        redirect_uri: redirectURI,
        scope: inferenceScope,
        resource: gatewayResource,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      }).toString()}`,
      instructions: "Complete authorization in your browser. This window will close automatically.",
      callback: Effect.gen(function* () {
        const request = yield* Deferred.await(callback)
        const respond = (error?: string) =>
          Effect.sync(() =>
            request.response
              .writeHead(error ? 400 : 200, { "Content-Type": "text/html" })
              .end(
                error
                  ? OauthCallbackPage.error(error, { provider: "Kilo" })
                  : OauthCallbackPage.success({ provider: "Kilo" }),
              ),
          )
        return yield* exchangeCode(http, { clientID, code: request.code, redirectURI, verifier }).pipe(
          Effect.tap(() => respond()),
          Effect.tapError((error) => respond(error.message)),
          // Bun's server.closeAllConnections() leaves an unanswered callback response pending.
          Effect.onInterrupt(() => Effect.sync(() => request.response.destroy())),
        )
      }),
    }
  })

function resolveClientID(http: HttpClient.HttpClient, credentials: Credential.Interface) {
  return Effect.gen(function* () {
    // KILO_OAUTH_CLIENT_ID accepts a hosted Client ID Metadata Document URL or a
    // Kilo-assigned partner client ID. DCR is the fallback for local clients.
    const override = process.env.KILO_OAUTH_CLIENT_ID?.trim()
    if (override) return override
    const saved = yield* credentials.list(integrationID)
    for (const credential of saved.toReversed()) {
      if (credential.value.type !== "oauth") continue
      const clientID = credential.value.metadata?.clientID
      if (typeof clientID === "string" && clientID) return clientID
    }
    return yield* registerClient(http)
  })
}

function registerClient(http: HttpClient.HttpClient) {
  return Effect.gen(function* () {
    const request = yield* HttpClientRequest.post(registerEndpoint).pipe(
      HttpClientRequest.bodyJson({
        client_name: clientName,
        redirect_uris: [registeredRedirectURI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      Effect.mapError(() => new Error("Kilo OAuth client registration request failed")),
    )
    const response = yield* http
      .execute(request)
      .pipe(Effect.mapError(() => new Error("Kilo OAuth client registration failed")))
    if (response.status < 200 || response.status >= 300) {
      const body = Option.getOrUndefined(decodeError(yield* response.text.pipe(Effect.orElseSucceed(() => ""))))
      const detail = body?.error_description || body?.error || `HTTP ${response.status}`
      return yield* Effect.fail(new Error(`Kilo OAuth client registration failed: ${detail}`))
    }
    const body = yield* HttpClientResponse.schemaBodyJson(Registration)(response).pipe(
      Effect.mapError(() => new Error("Invalid Kilo OAuth client registration response")),
    )
    return body.client_id
  })
}

function exchangeCode(
  http: HttpClient.HttpClient,
  input: { clientID: string; code: string; redirectURI: string; verifier: string },
) {
  return Effect.gen(function* () {
    // Authorization codes are single use: never retry this request.
    const response = yield* requestToken(http, {
      grant_type: "authorization_code",
      client_id: input.clientID,
      code: input.code,
      redirect_uri: input.redirectURI,
      code_verifier: input.verifier,
    })
    if (response.status < 200 || response.status >= 300) {
      const error = Option.getOrUndefined(decodeError(yield* response.text.pipe(Effect.orElseSucceed(() => ""))))
      const detail = error?.error_description || error?.error
      const safe = detail && !detail.includes(input.code) && !detail.includes(input.verifier) ? detail : undefined
      return yield* Effect.fail(
        new Error(
          safe
            ? `Kilo sign-in failed: ${safe}`
            : `Kilo sign-in failed (HTTP ${response.status}). Start a new sign-in.`,
        ),
      )
    }
    const tokens = yield* HttpClientResponse.schemaBodyJson(Token)(response).pipe(
      Effect.mapError(() => new Error("Invalid Kilo token response")),
    )
    return yield* credentialFrom(input.clientID, tokens)
  })
}

function refreshCredential(http: HttpClient.HttpClient, value: Credential.OAuth) {
  return Effect.gen(function* () {
    const metadataClientID = value.metadata?.clientID
    const clientID =
      (typeof metadataClientID === "string" && metadataClientID) || process.env.KILO_OAUTH_CLIENT_ID?.trim()
    if (!clientID)
      return yield* Effect.fail(
        new Error("Kilo sign-in is missing its OAuth client registration. Sign in with Kilo again."),
      )
    if (!value.refresh) return yield* Effect.fail(new Error("Kilo sign-in cannot be refreshed. Sign in with Kilo again."))
    const form = { grant_type: "refresh_token", client_id: clientID, refresh_token: value.refresh }
    return yield* singleFlight(`${clientID}\0${value.refresh}`, refreshTokens(http, clientID, form))
  })
}

function refreshTokens(http: HttpClient.HttpClient, clientID: string, form: Record<string, string>) {
  return Effect.gen(function* () {
    let response = yield* requestToken(http, form)
    // Only the 429 rotation cooldown is safe to retry with the same token: Kilo
    // leaves it valid and unrotated until Retry-After passes. Never retry 503 or
    // a lost response; the rotation may already have committed.
    if (response.status === 429) {
      const error = Option.getOrUndefined(decodeError(yield* response.text.pipe(Effect.orElseSucceed(() => ""))))
      if (error?.error === "temporarily_unavailable") {
        const wait = retryAfterMillis(response.headers["retry-after"])
        if (wait !== undefined && wait <= maxCooldownWait) {
          yield* Effect.sleep(Duration.millis(wait + 250))
          response = yield* requestToken(http, form)
        }
      }
    }
    if (response.status < 200 || response.status >= 300) {
      const error = Option.getOrUndefined(decodeError(yield* response.text.pipe(Effect.orElseSucceed(() => ""))))
      if (response.status === 400 && error?.error === "invalid_grant")
        return yield* Effect.fail(new Error("Kilo login expired or was revoked. Sign in with Kilo again."))
      if (response.status === 429 && error?.error === "temporarily_unavailable") {
        const wait = retryAfterMillis(response.headers["retry-after"])
        return yield* Effect.fail(
          new Error(
            wait !== undefined
              ? `Kilo is limiting token rotation. Try again in ${Math.ceil(wait / 1000)}s.`
              : "Kilo is limiting token rotation. Try again shortly.",
          ),
        )
      }
      const detail = error?.error_description || error?.error
      return yield* Effect.fail(
        new Error(
          `Kilo token refresh failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}. Sign in with Kilo again.`,
        ),
      )
    }
    const tokens = yield* HttpClientResponse.schemaBodyJson(Token)(response).pipe(
      Effect.mapError(() => new Error("Invalid Kilo token refresh response")),
    )
    if (!tokens.refresh_token)
      return yield* Effect.fail(
        new Error("Kilo token refresh returned no rotating refresh token. Sign in with Kilo again."),
      )
    return yield* credentialFrom(clientID, tokens)
  })
}

function requestToken(http: HttpClient.HttpClient, form: Record<string, string>) {
  return http
    .execute(HttpClientRequest.post(tokenEndpoint).pipe(HttpClientRequest.bodyUrlParams(form)))
    .pipe(Effect.mapError(() => new Error("Kilo token request failed")))
}

// Kilo returns one JWT per scope in issued_tokens[]; pick the inference token by
// scope instead of assuming the top-level access_token carries the gateway scope.
function credentialFrom(clientID: string, tokens: typeof Token.Type) {
  return Effect.gen(function* () {
    let access = tokens.access_token
    let expiresIn = tokens.expires_in
    if (tokens.issued_tokens?.length) {
      const inference = tokens.issued_tokens.find((token) => scopeIncludes(token.scope, inferenceScope))
      if (!inference)
        return yield* Effect.fail(new Error("Kilo token response did not include a kilo-gateway:inference token"))
      access = inference.access_token
      expiresIn = inference.expires_in ?? expiresIn
    }
    const now = yield* Clock.currentTimeMillis
    return Credential.OAuth.make({
      type: "oauth",
      methodID,
      access,
      refresh: tokens.refresh_token ?? "",
      expires: now + Math.max(0, Math.floor((expiresIn ?? 600) * 1000)),
      metadata: { clientID },
    })
  })
}

function scopeIncludes(scope: string | undefined, wanted: string) {
  return scope?.split(/\s+/).includes(wanted) ?? false
}

function retryAfterMillis(value: string | undefined) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return undefined
}

// Joins refreshes of the same refresh token onto one exchange. Successes are retained so callers
// still holding the rotated token reuse the result; failures are dropped so the next caller retries.
function singleFlight(key: string, effect: Effect.Effect<Credential.OAuth, Error>) {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    refreshing.forEach((entry, entryKey) => {
      if (entry.until < now) refreshing.delete(entryKey)
    })
    const existing = refreshing.get(key)
    if (existing) return yield* Deferred.await(existing.attempt)
    const attempt = Deferred.makeUnsafe<Credential.OAuth, Error>()
    refreshing.set(key, { attempt, until: Number.POSITIVE_INFINITY })
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.map(Clock.currentTimeMillis, (settledAt) => {
          if (Exit.isSuccess(exit)) refreshing.set(key, { attempt, until: settledAt + refreshRetention })
          if (Exit.isFailure(exit)) refreshing.delete(key)
          Deferred.doneUnsafe(attempt, exit)
        }),
      ),
    )
  })
}

function callbackError(params: URLSearchParams, state: string) {
  if (params.get("state") !== state) return "Invalid OAuth state"
  if (params.get("iss") !== issuer) return "Invalid OAuth issuer"
  if (params.has("error")) return params.get("error_description") || params.get("error") || "Authorization denied"
  return params.get("code")?.trim() ? undefined : "Missing authorization code"
}

// Kilo matches loopback redirect URIs per RFC 8252 section 7.3, so any ephemeral port works.
function listen(server: Server) {
  return Effect.callback<void, Error>((resume) => {
    const onError = (error: Error) => resume(Effect.fail(error))
    server.once("error", onError)
    server.listen(0, callbackHost, () => {
      server.off("error", onError)
      resume(Effect.void)
    })
  })
}
