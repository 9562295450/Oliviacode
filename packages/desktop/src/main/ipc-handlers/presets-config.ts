import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { homedir } from "node:os"

/**
 * File plumbing for provider add-ons.
 *
 * Kept free of Electron imports so the parsing and write rules can be tested directly. `presets.ts`
 * owns discovery and the RPC layer; this module owns the single file mutation.
 */

/**
 * Windows editors — and PowerShell 5.1's `Out-File -Encoding utf8` — prepend a BOM. `JSON.parse`
 * rejects it, so every read strips it. A write from here emits no BOM and heals the file.
 */
export function stripBom(text: string) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function readJsonFile(file: string): unknown {
  return JSON.parse(stripBom(readFileSync(file, "utf8")))
}

export function parsesAsJson(text: string) {
  try {
    JSON.parse(stripBom(text))
    return true
  } catch {
    return false
  }
}

export type WriteResult = { ok: true; path: string } | { ok: false; path: string; error: string }

/** A JSON document's top level must be an object; anything else cannot hold a `provider` map. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

type WriteOptions = { readonly anonymous?: boolean }

/** Per-model token limits. Partial when merging into an existing config; both values when written fresh. */
export type ModelLimit = { readonly context?: number; readonly output?: number }
export type ModelLimitMap = Readonly<Record<string, ModelLimit>>

export type ProviderModelSync = {
  readonly provider: string
  readonly models: readonly string[]
  readonly modelLimits?: ModelLimitMap
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function normalizeLimit(value: unknown): ModelLimit | undefined {
  const record = asRecord(value)
  if (!record) return undefined

  const context = positiveInteger(record.context)
  const output = positiveInteger(record.output)
  if (context === undefined && output === undefined) return undefined

  return {
    ...(context !== undefined ? { context } : {}),
    ...(output !== undefined ? { output } : {}),
  }
}

/**
 * Resolves an add-on's anonymous flag. Cached copies of a shipped starter written by an older
 * build do not carry fields added since (such as `anonymous`), so a community entry falls back
 * to the shipped starter with the same id. An explicit flag, true or false, always wins.
 */
export function resolveAnonymous(
  addon: { readonly id: string; readonly origin?: string; readonly anonymous?: boolean },
  starter: readonly { readonly id: string; readonly anonymous?: boolean }[],
): boolean | undefined {
  if (addon.anonymous !== undefined) return addon.anonymous
  if (addon.origin !== "community") return undefined
  return starter.find((item) => item.id === addon.id)?.anonymous
}

/** Fields that make an OpenAI-compatible package attach an Authorization header. */
const AUTH_SETTINGS = ["apiKey", "authToken", "accessToken"] as const
const AUTH_HEADER_NAMES = new Set(["authorization", "x-api-key", "api-key"])

function withoutAuthHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !AUTH_HEADER_NAMES.has(name.toLowerCase())),
  )
}

/**
 * Drops credentials from one config record and the overlays it can carry.
 * Used only for `anonymous` add-ons: a stale key left by an earlier attempt would otherwise
 * make the provider send `Authorization` and the anonymous endpoint reject it.
 */
function withoutAuth(record: Record<string, unknown>): Record<string, unknown> {
  const next = { ...record }
  for (const key of AUTH_SETTINGS) delete next[key]

  const headers = asRecord(next.headers)
  if (headers) {
    const kept = withoutAuthHeaders(headers)
    if (Object.keys(kept).length > 0) next.headers = kept
    else delete next.headers
  }

  for (const key of ["options", "settings"] as const) {
    const value = asRecord(next[key])
    if (!value) continue
    const cleaned = withoutAuth(value)
    if (Object.keys(cleaned).length > 0) next[key] = cleaned
    else delete next[key]
  }

  return next
}

function withoutProviderAuth(entry: Record<string, unknown>): Record<string, unknown> {
  const next = withoutAuth(entry)
  const models = asRecord(next.models)
  if (!models) return next

  next.models = Object.fromEntries(
    Object.entries(models).map(([id, value]) => {
      const model = asRecord(value)
      return [id, model ? withoutAuth(model) : value]
    }),
  )
  return next
}

/** Reads, mutates and writes the config document. Never throws: the caller is an IPC handler. */
function update(file: string, mutate: (config: Record<string, unknown>) => void): WriteResult {
  try {
    if (file.endsWith(".jsonc") && existsSync(file) && !parsesAsJson(readFileSync(file, "utf8")))
      return { ok: false, path: file, error: `${file} contains comments; add the block by hand.` }

    const config = asRecord(existsSync(file) ? readJsonFile(file) : {})

    if (!config) return { ok: false, path: file, error: `${file} does not contain a JSON object.` }

    mutate(config)

    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8")

    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: describeFailure(error, file) }
  }
}

/** Same mutation path, but only writes when the normalized document actually changes. */
function updateIfChanged(
  file: string,
  mutate: (config: Record<string, unknown>) => void,
): WriteResult {
  try {
    if (!existsSync(file)) return { ok: true, path: file }
    if (file.endsWith(".jsonc") && !parsesAsJson(readFileSync(file, "utf8")))
      return { ok: false, path: file, error: `${file} contains comments; fix the package by hand.` }

    const original = readFileSync(file, "utf8")
    const config = asRecord(readJsonFile(file))

    if (!config) return { ok: false, path: file, error: `${file} does not contain a JSON object.` }

    mutate(config)

    const next = JSON.stringify(config, null, 2) + "\n"
    if (next === original || next === stripBom(original)) return { ok: true, path: file }

    writeFileSync(file, next, "utf8")
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: describeFailure(error, file) }
  }
}

const OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible"
const OPENAI_COMPATIBLE_PACKAGE = "aisdk:@ai-sdk/openai-compatible"
const BUILTIN_OPENAI_COMPATIBLE = "@opencode/ai/providers/openai-compatible"
const AI_SDK_COMPATIBLE_PACKAGES = new Set([
  "@ai-sdk/openai-compatible",
  "@ai-sdk/openai-compatible/responses",
  BUILTIN_OPENAI_COMPATIBLE,
])

function stripAISDKPrefix(pkg: string) {
  return pkg.startsWith("aisdk:") ? pkg.slice("aisdk:".length) : pkg
}

function isCompatiblePackage(pkg: unknown) {
  if (pkg === undefined || pkg === "") return true
  if (typeof pkg !== "string") return false
  return AI_SDK_COMPATIBLE_PACKAGES.has(stripAISDKPrefix(pkg))
}

function compatibleNpmPackage(pkg: unknown) {
  if (pkg === undefined || pkg === "") return OPENAI_COMPATIBLE_NPM
  if (typeof pkg !== "string") return undefined
  return AI_SDK_COMPATIBLE_PACKAGES.has(stripAISDKPrefix(pkg)) ? OPENAI_COMPATIBLE_NPM : undefined
}

/** Rewrites old custom configs that still carry a bare or missing AI SDK package. */
export function migrateProviderPackages(file: string): WriteResult {
  return updateIfChanged(file, (config) => {
    const providers = asRecord(config.provider)
    if (!providers) return

    for (const entry of Object.values(providers)) {
      const provider = asRecord(entry)
      if (!provider) continue

      // The engine resolves OpenAI-compatible providers through `npm` and reads the
      // endpoint from `options.baseURL`. Older builds wrote `package` + `settings`.
      // Keep those fields for the app's own readers and add the ones the engine needs.
      const hasNpm = typeof provider.npm === "string" && provider.npm.length > 0
      const npmPackage = hasNpm ? compatibleNpmPackage(provider.npm) : OPENAI_COMPATIBLE_NPM

      if (npmPackage) {
        provider.npm = npmPackage
        if (!hasNpm || !isCompatiblePackage(provider.package))
          provider.package = OPENAI_COMPATIBLE_PACKAGE
      }

      const options = { ...(asRecord(provider.options) ?? {}) }
      const settings = { ...(asRecord(provider.settings) ?? {}) }
      if (typeof options.baseURL !== "string" && typeof settings.baseURL === "string") options.baseURL = settings.baseURL
      if (typeof options.apiKey !== "string" && typeof settings.apiKey === "string") options.apiKey = settings.apiKey
      if (options.timeout === undefined && settings.timeout !== undefined) options.timeout = settings.timeout
      if (options.headers === undefined && settings.headers !== undefined) options.headers = settings.headers
      provider.options = options
      provider.settings = settings

      const models = asRecord(provider.models)
      if (models && npmPackage) {
        for (const model of Object.values(models)) {
          const item = asRecord(model)
          if (item) item.package = OPENAI_COMPATIBLE_PACKAGE
        }
      }
    }
  })
}

export function migrateEngineConfig(): WriteResult {
  const configDir = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config")
  const directory = path.join(configDir, "opencode")
  const candidates = ["opencode.json", "opencode.jsonc"]
    .map((name) => path.join(directory, name))
    .filter((file) => existsSync(file))

  if (candidates.length === 0) return { ok: true, path: path.join(directory, "opencode.json") }

  let last: WriteResult = { ok: false, path: candidates[0]!, error: "no config candidates" }
  for (const file of candidates) {
    const result = migrateProviderPackages(file)
    if (result.ok) return result
    last = result
  }
  return last
}

/** The literal placeholder legacy anonymous add-ons wrote as an API key. */
function isPublicPlaceholder(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "public"
}

function isPublicAuthorization(value: unknown): boolean {
  if (typeof value !== "string") return false
  const trimmed = value.trim().toLowerCase()
  return trimmed === "public" || trimmed === "bearer public"
}

/**
 * Removes only legacy literal `public` auth values from one provider record tree.
 * A real OAuth grant, `kilo_pat_...` key, or manually supplied credential stays untouched.
 */
function stripLegacyPlaceholderAuth(record: Record<string, unknown>): boolean {
  let changed = false

  for (const key of AUTH_SETTINGS) {
    if (isPublicPlaceholder(record[key])) {
      delete record[key]
      changed = true
    }
  }

  const headers = asRecord(record.headers)
  if (headers) {
    let headersChanged = false
    for (const [name, value] of Object.entries(headers)) {
      if (AUTH_HEADER_NAMES.has(name.toLowerCase()) && isPublicAuthorization(value)) {
        delete headers[name]
        headersChanged = true
      }
    }
    if (headersChanged) {
      changed = true
      if (Object.keys(headers).length === 0) delete record.headers
    }
  }

  for (const key of ["options", "settings"] as const) {
    const nested = asRecord(record[key])
    if (nested && stripLegacyPlaceholderAuth(nested)) changed = true
  }

  const models = asRecord(record.models)
  if (models) {
    for (const value of Object.values(models)) {
      const model = asRecord(value)
      if (model && stripLegacyPlaceholderAuth(model)) changed = true
    }
  }

  return changed
}

/** Strips legacy placeholder auth from named providers in a single config file. */
export function stripAnonymousPlaceholderAuth(file: string, providerIDs: readonly string[]): WriteResult {
  if (providerIDs.length === 0) return { ok: true, path: file }

  try {
    if (!existsSync(file)) return { ok: true, path: file }
    if (file.endsWith(".jsonc") && !parsesAsJson(readFileSync(file, "utf8")))
      return { ok: false, path: file, error: `${file} contains comments; fix the package by hand.` }

    const config = asRecord(readJsonFile(file))
    if (!config) return { ok: false, path: file, error: `${file} does not contain a JSON object.` }

    const providers = asRecord(config.provider)
    let changed = false
    if (providers) {
      for (const providerID of providerIDs) {
        const entry = asRecord(providers[providerID])
        if (entry && stripLegacyPlaceholderAuth(entry)) changed = true
      }
    }

    if (!changed) return { ok: true, path: file }

    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8")
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: describeFailure(error, file) }
  }
}

/**
 * Startup migration for existing installs: removes the literal `public` key older anonymous
 * add-on builds left in provider config. Called before the engine starts.
 */
export function migrateAnonymousPlaceholderAuth(providerIDs: readonly string[]): WriteResult {
  const configDir = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config")
  const directory = path.join(configDir, "opencode")
  const candidates = ["opencode.json", "opencode.jsonc"]
    .map((name) => path.join(directory, name))
    .filter((file) => existsSync(file))

  if (candidates.length === 0) return { ok: true, path: path.join(directory, "opencode.json") }

  let last: WriteResult = { ok: false, path: candidates[0]!, error: "no config candidates" }
  for (const file of candidates) {
    const result = stripAnonymousPlaceholderAuth(file, providerIDs)
    if (result.ok) return result
    last = result
  }
  return last
}

export function writeProviderBaseURL(
  file: string,
  provider: string,
  baseURL: string,
  options: WriteOptions = {},
): WriteResult {
  return update(file, (config) => {
    const providers = asRecord(config.provider) ?? {}
    const entry = asRecord(providers[provider]) ?? {}
    const previous = options.anonymous ? withoutProviderAuth(entry) : entry
    const merged = { ...(asRecord(previous.options) ?? {}), baseURL }
    config.provider = { ...providers, [provider]: { ...previous, options: merged } }
  })
}

/** A custom OpenAI-compatible provider typed into the add-provider dialog or applied from a preset. */
export function writeCustomProvider(
  file: string,
  entry: {
    id: string
    name: string
    baseURL: string
    models: readonly string[]
    modelLimits?: ModelLimitMap
  },
  options: WriteOptions = {},
): WriteResult {
  return update(file, (config) => {
    const providers = asRecord(config.provider) ?? {}
    const raw = asRecord(providers[entry.id]) ?? {}
    const previous = options.anonymous ? withoutProviderAuth(raw) : raw
    const models = Object.fromEntries(
      entry.models.map((model) => {
        const limit = normalizeLimit(entry.modelLimits?.[model])
        return [
          model,
          {
            name: model,
            package: OPENAI_COMPATIBLE_PACKAGE,
            ...(limit ? { limit } : {}),
          },
        ]
      }),
    )

    config.provider = {
      ...providers,
      [entry.id]: {
        ...previous,
        name: entry.name,
        npm: OPENAI_COMPATIBLE_NPM,
        package: OPENAI_COMPATIBLE_PACKAGE,
        options: { ...(asRecord(previous.options) ?? {}), baseURL: entry.baseURL },
        settings: { ...(asRecord(previous.settings) ?? {}), baseURL: entry.baseURL },
        models,
      },
    }
  })
}

/**
 * Applies one preset entry. An entry without a models list only points a provider id the engine
 * catalogue already knows at a base URL. An entry with one names a provider the catalogue does
 * not know, so it is written as a full custom provider instead. An `anonymous` entry clears
 * credentials an earlier attempt left on the provider, so no `Authorization` is sent.
 */
export function writePreset(
  file: string,
  entry: {
    provider: string
    label: string
    baseURL: string
    models?: readonly string[]
    modelLimits?: ModelLimitMap
    anonymous?: boolean
  },
): WriteResult {
  if (entry.models?.length)
    return writeCustomProvider(
      file,
      {
        id: entry.provider,
        name: entry.label,
        baseURL: entry.baseURL,
        models: entry.models,
        modelLimits: entry.modelLimits,
      },
      { anonymous: entry.anonymous },
    )

  return writeProviderBaseURL(file, entry.provider, entry.baseURL, { anonymous: entry.anonymous })
}

/**
 * Adds missing starter models and fills missing context/output limits on an existing provider.
 * Existing models, per-model settings, and explicit user limits are preserved; providers the
 * user never configured are not created.
 */
export function mergeProviderModels(file: string, updates: readonly ProviderModelSync[]): WriteResult {
  return updateIfChanged(file, (config) => {
    const providers = asRecord(config.provider)
    if (!providers) return

    for (const update of updates) {
      const entry = asRecord(providers[update.provider])
      if (!entry || update.models.length === 0) continue

      const existing = asRecord(entry.models)
      const models = existing ?? {}

      for (const id of update.models) {
        const wanted = normalizeLimit(update.modelLimits?.[id])
        const current = asRecord(models[id])

        if (!current) {
          models[id] = {
            name: id,
            package: OPENAI_COMPATIBLE_PACKAGE,
            ...(wanted ? { limit: wanted } : {}),
          }
          continue
        }

        if (current.package === undefined) current.package = OPENAI_COMPATIBLE_PACKAGE

        if (!wanted) continue

        const currentLimit = asRecord(current.limit) ?? {}
        const nextLimit: Record<string, unknown> = { ...currentLimit }
        let limitChanged = false

        for (const key of ["context", "output"] as const) {
          const value = wanted[key]
          if (value !== undefined && positiveInteger(currentLimit[key]) === undefined) {
            nextLimit[key] = value
            limitChanged = true
          }
        }

        if (limitChanged) current.limit = nextLimit
      }

      if (!existing) entry.models = models
    }
  })
}

/** Startup migration for existing installs whose saved starter provider lacks models or limits. */
export function migrateStarterModels(updates: readonly ProviderModelSync[]): WriteResult {
  const configDir = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config")
  const directory = path.join(configDir, "opencode")
  const candidates = ["opencode.json", "opencode.jsonc"]
    .map((name) => path.join(directory, name))
    .filter((file) => existsSync(file))

  if (candidates.length === 0) return { ok: true, path: path.join(directory, "opencode.json") }

  let last: WriteResult = { ok: false, path: candidates[0]!, error: "no config candidates" }
  for (const file of candidates) {
    const result = mergeProviderModels(file, updates)
    if (result.ok) return result
    last = result
  }
  return last
}

/** A failure the user can act on: which file, which errno, which JSON position. */
export function describeFailure(error: unknown, file: string) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const detail = error instanceof Error ? error.message : String(error)

  if (code === "EACCES" || code === "EPERM") return `No permission to write ${file} (${code}): ${detail}`
  if (code === "ENOSPC") return `The volume holding ${file} is full.`
  if (code === "EROFS") return `${file} is on a read-only volume.`
  if (error instanceof SyntaxError) return `${file} is not valid JSON: ${detail}`
  if (code) return `Writing ${file} failed (${code}): ${detail}`

  return `Writing ${file} failed: ${detail}`
}
