import { Effect, Schema } from "effect"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { app } from "electron"
import { PresetRpcs } from "../../shared/ipc-rpc"
import { Preset } from "../../shared/ipc-rpc/presets"
import { SidecarCredentials } from "../service/sidecar-credentials"
import { SidecarRefresh } from "../service/sidecar-refresh"
import {
  migrateAnonymousPlaceholderAuth,
  migrateStarterModels,
  readJsonFile,
  resolveAnonymous,
  stripBom,
  writeCustomProvider,
  writePreset,
} from "./presets-config"
import {
  purgeIntegrationCredentials,
  purgePlaceholderCredentials,
  type CredentialPurgeEndpoint,
} from "./presets-credentials"

/**
 * Provider addons.
 *
 * The app ships no provider endpoints of its own. `presets.json` next to the binary is a
 * local, user-editable template with one Graft starter. `community-presets.json` is a
 * starter template that the add-ons dialog offers but never installs on its own. Community
 * entries arrive only when a user asks for a registry by URL; the response is validated,
 * size-capped, and cached in userData so the picker survives a restart.
 *
 * Nothing here stores credentials. Applying an addon writes the provider's base URL into the
 * engine config owned by this app — or, for an entry carrying a models list, a full custom
 * provider under an id the engine catalogue does not know — and an anonymous entry also clears
 * credentials an earlier attempt left in the engine's credential store. The engine's XDG config
 * home is redirected under userData before it starts, so this never reads or writes another
 * installation's config.
 */

/** The global config the engine reads. Mirrors `Global.Path.config` in @opencode/core. */
function configDir() {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? path.join(xdg, "opencode") : path.join(homedir(), ".config", "opencode")
}

/** Both names the engine discovers; an existing file is preferred over creating a new one. */
function configCandidates() {
  return ["opencode.json", "opencode.jsonc"].map((name) => path.join(configDir(), name))
}

/** A registry is a small JSON file. Anything larger is not one. */
const MAX_REGISTRY_BYTES = 512 * 1024

/** Registry fetches are user-initiated, but must still not hang the IPC layer. */
const REGISTRY_TIMEOUT_MS = 20_000

/** Accepts the bare array form and the `{ presets: [...] }` form a gist usually has. */
const Registry = Schema.Union([Schema.Struct({ presets: Schema.Array(Preset) }), Schema.Array(Preset)])

type PresetEntry = typeof Preset.Type

type Stored = PresetEntry & { origin: "local" | "starter" | "community" }

function presetsFile() {
  if (app.isPackaged) return path.join(process.resourcesPath, "presets.json")

  // Running from source: packages/desktop -> repository root.
  return path.join(app.getAppPath(), "..", "..", "presets.json")
}

function starterFile() {
  if (app.isPackaged) return path.join(process.resourcesPath, "community-presets.json")

  return path.join(app.getAppPath(), "..", "..", "community-presets.json")
}

function cacheFile() {
  return path.join(app.getPath("userData"), "community-addons.json")
}

/** Both accepted registry shapes collapse to the entry array. */
function entries(parsed: typeof Registry.Type): readonly PresetEntry[] {
  return "presets" in parsed ? parsed.presets : parsed
}

function readLocal(): Stored[] {
  try {
    const parsed = Schema.decodeUnknownSync(Registry)(readJsonFile(presetsFile()))

    return entries(parsed).map((item) => ({ ...item, origin: "local" as const }))
  } catch {
    // Missing, empty or malformed: the app simply offers no local entries.
    return []
  }
}

function readStarter(): Stored[] {
  try {
    const parsed = Schema.decodeUnknownSync(Registry)(readJsonFile(starterFile()))

    return entries(parsed).map((item) => ({ ...item, origin: "starter" as const }))
  } catch {
    return []
  }
}

function readCache(): Stored[] {
  try {
    const parsed = Schema.decodeUnknownSync(Registry)(readJsonFile(cacheFile()))

    return entries(parsed).map((item) => ({ ...item, origin: "community" as const }))
  } catch {
    return []
  }
}

function list(): Stored[] {
  // Local file wins on id collision so a user's own edit is never shadowed by a registry.
  const local = readLocal()
  const seen = new Set(local.map((item) => item.id))

  return [...local, ...readCache().filter((item) => !seen.has(item.id))]
}

/** Provider ids whose add-on is anonymous, including cached entries missing the flag. */
export function anonymousProviderIDs(): string[] {
  const starter = readStarter()
  const ids = new Set<string>()

  for (const item of list()) {
    if (resolveAnonymous(item, starter) === true) ids.add(item.provider)
  }
  for (const item of starter) {
    if (item.anonymous === true) ids.add(item.provider)
  }

  return [...ids]
}

/** Startup config cleanup for upgraded users: strip literal `public` auth placeholders. */
export function migrateAnonymousProviderAuth() {
  return migrateAnonymousPlaceholderAuth(anonymousProviderIDs())
}

/** Startup config repair for upgraded users: restore shipped starter models and their limits. */
export function migrateAnonymousProviderModels() {
  const updates = readStarter().flatMap((item) => {
    if (item.anonymous !== true || !item.models?.length) return []
    return [
      {
        provider: item.provider,
        models: item.models,
        ...(item.modelLimits ? { modelLimits: item.modelLimits } : {}),
      },
    ]
  })
  return migrateStarterModels(updates)
}

/** Startup engine cleanup: delete literal `public` stored credentials for anonymous providers. */
export function purgeStaleAnonymousCredentials(endpoint: CredentialPurgeEndpoint) {
  return purgePlaceholderCredentials({ endpoint, integrationIDs: anonymousProviderIDs() })
}

async function fetchRegistry(url: string) {
  const parsed = new URL(url)

  // A registry is data over HTTP(S). No file://, no data:, no redirects into them.
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return { ok: false as const, url, addons: [], error: "Only http(s) registry URLs are supported." }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS)

  try {
    const response = await fetch(parsed, {
      signal: controller.signal,
      redirect: "follow",
      headers: { accept: "application/json" },
    })

    if (!response.ok)
      return { ok: false as const, url, addons: [], error: `Registry returned HTTP ${response.status}.` }

    const body = await response.text()

    if (body.length > MAX_REGISTRY_BYTES)
      return { ok: false as const, url, addons: [], error: "Registry is larger than 512 KB; refusing it." }

    const decoded = Schema.decodeUnknownSync(Registry)(JSON.parse(stripBom(body)))
    const list = entries(decoded)
    const addons = list.map((item) => ({ ...item, origin: "community" as const }))

    mkdirSync(path.dirname(cacheFile()), { recursive: true })
    writeFileSync(cacheFile(), JSON.stringify({ presets: list }, null, 2) + "\n")

    return { ok: true as const, url, addons }
  } catch (error) {
    return { ok: false as const, url, addons: [], error: describe(error) }
  } finally {
    clearTimeout(timer)
  }
}

function describe(error: unknown) {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "Registry request timed out."
    return error.message
  }

  return String(error)
}

/** The local engine's origin and Basic credential, refreshed from its registration file first. */
function sidecarEndpoint() {
  SidecarRefresh.refresh()
  const sidecar = SidecarCredentials.get()
  if (!sidecar) return undefined
  const authorization = SidecarCredentials.authorization(sidecar, sidecar.url)
  if (!authorization) return undefined
  return { url: sidecar.url, authorization }
}

async function apply(id: string) {
  const installed = list()
  const starter = readStarter()
  const starterEntry = starter.find((item) => item.id === id)
  const addon = installed.find((item) => item.id === id) ?? starterEntry
  const candidates = configCandidates()
  const target = candidates.find((file) => existsSync(file)) ?? candidates[0]!

  if (!addon) return { ok: false as const, path: target, error: `Unknown addon: ${id}` }

  // Cached copies of a starter written by an older build do not carry fields added since,
  // such as `anonymous` or per-model limits. The shipped starter with the same id is the
  // fallback for those.
  const anonymous = resolveAnonymous(addon, starter)
  // A cached copy of a shipped starter can lag the shipped model list and limits. Union its
  // models with the current starter and layer cached limits over starter limits.
  const starterDefaults = addon.origin === "community" ? starterEntry : undefined
  const models = starterDefaults?.models
    ? [...new Set([...(starterDefaults.models ?? []), ...(addon.models ?? [])])]
    : (addon.models ?? starterEntry?.models)
  const fallbackLimits = addon.origin === "community" ? starterEntry?.modelLimits : undefined
  const modelLimits =
    fallbackLimits || addon.modelLimits
      ? { ...(fallbackLimits ?? {}), ...(addon.modelLimits ?? {}) }
      : undefined
  const written = writePreset(target, {
    ...addon,
    anonymous,
    ...(models ? { models } : {}),
    ...(modelLimits ? { modelLimits } : {}),
  })

  if (!written.ok) return { ok: false as const, path: written.path, error: written.error }

  // A starter entry becomes an installed one the moment the user applies it, so the provider list
  // keeps showing it after a restart without re-reading the shipped template.
  if (addon.origin === "starter" && !installed.some((item) => item.id === addon.id)) {
    try {
      remember(addon)
    } catch {
      // The provider is already in the config; the cache only keeps the entry listed.
    }
  }

  // The config file is not the only place a previous attempt could leave auth: the engine's
  // credential store overlays a saved key onto the provider settings, so a stale `public` key
  // would still be sent as a bearer token. Anonymous means the credential store is cleared too.
  if (anonymous) {
    const endpoint = sidecarEndpoint()
    if (!endpoint)
      return {
        ok: false as const,
        path: written.path,
        error:
          "The provider was saved, but the local engine is not connected so its stored credentials could not be cleared.",
      }

    const purged = await purgeIntegrationCredentials({ endpoint, integrationID: addon.provider })
    if (!purged.ok)
      return {
        ok: false as const,
        path: written.path,
        error: `The provider was saved, but stored credentials could not be cleared: ${purged.error}.`,
      }
  }

  return { ok: true as const, path: written.path }
}

/** Adds an applied starter entry to the community cache so `list()` returns it from now on. */
function remember(addon: Stored) {
  const entries = [...readCache().map(strip), strip(addon)]
  mkdirSync(path.dirname(cacheFile()), { recursive: true })
  writeFileSync(cacheFile(), JSON.stringify({ presets: entries }, null, 2) + "\n")
}

function strip(entry: Stored): PresetEntry {
  return {
    id: entry.id,
    label: entry.label,
    description: entry.description,
    provider: entry.provider,
    baseURL: entry.baseURL,
    ...(entry.docsURL ? { docsURL: entry.docsURL } : {}),
    ...(entry.keyHint ? { keyHint: entry.keyHint } : {}),
    ...(entry.anonymous !== undefined ? { anonymous: entry.anonymous } : {}),
    ...(entry.models ? { models: entry.models } : {}),
    ...(entry.modelLimits ? { modelLimits: entry.modelLimits } : {}),
  }
}

/** Writes a user-typed provider into the same config file the engine reads. */
function save(id: string, name: string, baseURL: string, models: readonly string[]) {
  const candidates = configCandidates()
  const target = candidates.find((file) => existsSync(file)) ?? candidates[0]!

  return writeCustomProvider(target, { id, name, baseURL, models })
}

export const presetHandlers = PresetRpcs.toLayer(
  Effect.succeed(
    PresetRpcs.of({
      PresetFetch: ({ url }) => Effect.promise(() => fetchRegistry(url)),
      PresetList: () => Effect.sync(() => list()),
      PresetStarter: () => Effect.sync(() => readStarter()),
      PresetApply: ({ id }) => Effect.promise(() => apply(id)),
      PresetSave: ({ id, name, baseURL, models }) => Effect.sync(() => save(id, name, baseURL, models)),
    }),
  ),
)
