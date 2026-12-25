/**
 * Engine-side credential cleanup for anonymous add-ons.
 *
 * `writePreset` can strip auth fields from `opencode.json`, but the engine also has a credential
 * store. A provider created by an older build may still have a saved `public` key there, and the
 * engine overlays that key onto the provider settings as `apiKey` — sending `Authorization: Bearer
 * public` even when the config carries no auth. The anonymous apply must delete those rows too.
 */

export type CredentialPurgeEndpoint = {
  /** Local engine origin, e.g. http://127.0.0.1:31747. */
  readonly url: string
  /** Basic credential resolved from the engine's service.json. */
  readonly authorization: string
}

export type CredentialPurgeResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

export type PlaceholderPurgeResult =
  | { readonly ok: true; readonly removed: number }
  | { readonly ok: false; readonly error: string }

/** Local loopback requests should answer immediately; a hung engine must not hang the IPC layer. */
const REQUEST_TIMEOUT_MS = 5_000

type CredentialRequest = (pathname: string, method?: string) => Promise<Response>
type CredentialRow = { readonly id?: unknown; readonly integrationID?: unknown; readonly value?: unknown }

function credentialRequest(endpoint: CredentialPurgeEndpoint, fetchImpl?: typeof globalThis.fetch): CredentialRequest {
  const run = fetchImpl ?? globalThis.fetch
  const base = endpoint.url.replace(/\/+$/, "")
  const headers = { accept: "application/json", authorization: endpoint.authorization }

  return (pathname, method = "GET") =>
    run(`${base}${pathname}`, {
      method,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
}

async function listCredentialRows(
  request: CredentialRequest,
): Promise<{ ok: true; rows: readonly unknown[] } | { ok: false; error: string }> {
  const list = await request("/api/credential")
  if (!list.ok) return { ok: false, error: `credential list returned HTTP ${list.status}` }

  const payload: unknown = await list.json()
  const data =
    typeof payload === "object" && payload !== null && "data" in payload
      ? (payload as { data: unknown }).data
      : undefined

  if (!Array.isArray(data)) return { ok: false, error: "credential list returned an unexpected body" }
  return { ok: true, rows: data }
}

function isCredentialRow(item: unknown): item is CredentialRow {
  return typeof item === "object" && item !== null
}

/**
 * Lists stored credentials and deletes every row whose `integrationID` matches.
 *
 * `credential.list` returns credential values, so read only `id` and `integrationID` and never
 * include a value in an error message.
 */
export async function purgeIntegrationCredentials(input: {
  readonly endpoint: CredentialPurgeEndpoint
  readonly integrationID: string
  readonly fetch?: typeof globalThis.fetch
}): Promise<CredentialPurgeResult> {
  const request = credentialRequest(input.endpoint, input.fetch)

  try {
    const listed = await listCredentialRows(request)
    if (!listed.ok) return listed

    const ids = listed.rows.flatMap((item): string[] => {
      if (!isCredentialRow(item)) return []
      return item.integrationID === input.integrationID && typeof item.id === "string" ? [item.id] : []
    })

    for (const id of ids) {
      const response = await request(`/api/credential/${encodeURIComponent(id)}`, "DELETE")

      // A credential another window removed between list and delete is already gone.
      if (!response.ok && response.status !== 404)
        return { ok: false, error: `clearing stored credential ${id} returned HTTP ${response.status}` }
    }

    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** True only for the literal anonymous placeholder legacy add-ons stored as an API key. */
function isLegacyPlaceholder(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  const record = value as { type?: unknown; key?: unknown }
  return record.type === "key" && record.key === "public"
}

/**
 * Removes only the legacy literal `public` placeholder credentials for anonymous add-ons.
 *
 * Startup remediation must not delete a real Kilo OAuth grant or `kilo_pat_...` key a user
 * intentionally connected, so this filters on the stored value shape and never on integration
 * ID alone.
 */
export async function purgePlaceholderCredentials(input: {
  readonly endpoint: CredentialPurgeEndpoint
  readonly integrationIDs: readonly string[]
  readonly fetch?: typeof globalThis.fetch
}): Promise<PlaceholderPurgeResult> {
  const integrations = new Set(input.integrationIDs)
  if (integrations.size === 0) return { ok: true, removed: 0 }

  const request = credentialRequest(input.endpoint, input.fetch)

  try {
    const listed = await listCredentialRows(request)
    if (!listed.ok) return listed

    const ids = listed.rows.flatMap((item): string[] => {
      if (!isCredentialRow(item)) return []
      if (typeof item.id !== "string" || typeof item.integrationID !== "string") return []
      if (!integrations.has(item.integrationID) || !isLegacyPlaceholder(item.value)) return []
      return [item.id]
    })

    for (const id of ids) {
      const response = await request(`/api/credential/${encodeURIComponent(id)}`, "DELETE")
      if (!response.ok && response.status !== 404)
        return { ok: false, error: `clearing stored credential ${id} returned HTTP ${response.status}` }
    }

    return { ok: true, removed: ids.length }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
