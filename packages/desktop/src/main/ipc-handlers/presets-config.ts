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

export function writeProviderBaseURL(file: string, provider: string, baseURL: string): WriteResult {
  return update(file, (config) => {
    const providers = asRecord(config.provider) ?? {}
    const entry = asRecord(providers[provider]) ?? {}
    const options = { ...(asRecord(entry.options) ?? {}), baseURL }
    config.provider = { ...providers, [provider]: { ...entry, options } }
  })
}

/** A custom OpenAI-compatible provider typed into the add-provider dialog. */
export function writeCustomProvider(
  file: string,
  entry: { id: string; name: string; baseURL: string; models: readonly string[] },
): WriteResult {
  return update(file, (config) => {
    const providers = asRecord(config.provider) ?? {}
    const previous = asRecord(providers[entry.id]) ?? {}
    const models = Object.fromEntries(
      entry.models.map((model) => [model, { name: model, package: OPENAI_COMPATIBLE_PACKAGE }]),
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
 * not know, so it is written as a full custom provider instead.
 */
export function writePreset(
  file: string,
  entry: { provider: string; label: string; baseURL: string; models?: readonly string[] },
): WriteResult {
  if (entry.models?.length)
    return writeCustomProvider(file, { id: entry.provider, name: entry.label, baseURL: entry.baseURL, models: entry.models })

  return writeProviderBaseURL(file, entry.provider, entry.baseURL)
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
