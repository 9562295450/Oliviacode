// GRAFT command line. Every subcommand opens the same SQLite ledger the server uses,
// so a cron job, a terminal and the HTTP admin API all see identical state.
//
//   graft init                 create data dir + DB + signing key + graft.env tokens
//   graft serve                start the HTTP surface + AutoManager
//   graft status               counts, organs, sponsors, last tick
//   graft tick [--probe]       run one manager tick
//   graft probe                probe every enabled organ once
//   graft key public           print the pinned Ed25519 public key
//   graft organ add|list|remove|enable|disable|reset-bucket
//   graft sponsor add|list|remove|enable|disable
//   graft user add|list|remove|enable|disable|reset-bucket
//   graft manifest             print the signed sponsor manifest
//   graft registration         print the zero-card launch checklist
//   graft backup [--out PATH]  VACUUM INTO a backup file

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { serializeEnv, loadEnvFile, randomToken, resolveConfig, type GraftConfig } from "./env"
import { runManagerTick, probeOrgans } from "./manager"
import { getSigningKeyInfo, signSponsorManifest } from "./manifest"
import { buildRegistrationStatus } from "./registration"
import { startGraftServer } from "./server"
import { GraftStore } from "./store"
import {
  ValidationError,
  type ApiKeyInput,
  type OrganInput,
  type OrganKind,
  type SponsorInput,
} from "./types"

const VERSION = "0.1.0"

const BOOLEAN_FLAGS = new Set([
  "json",
  "probe",
  "force",
  "help",
  "version",
  "enabled",
  "disabled",
  "active",
  "inactive",
  "quiet",
])

const HELP = `graft ${VERSION} — zero-card control plane for Oliviacode's shared lane

Usage:
  graft <command> [arguments] [flags]

Commands:
  init [--force]                       create data dir, DB, signing key and graft.env
  serve                                run HTTP gateway, admin API and AutoManager
  status [--json]                      ledger summary
  tick [--probe] [--json]              run one manager tick (rollover, prune, backup)
  probe [--json]                       probe every enabled organ
  key public [--json]                  print keyId + Ed25519 public key (SPKI base64 / PEM)
  manifest [--json]                    print the signed sponsor manifest
  registration [--json]                print the zero-card registration checklist
  backup [--out <path>] [--json]       VACUUM INTO a backup file

  organ add <id> [flags]               add/update an organ (or pass --file organ.json)
  organ list [--json]
  organ remove <id>
  organ enable <id>
  organ disable <id>
  organ reset-bucket <id>
  sponsor add <id> [flags]             add/update a sponsor slot (or pass --file sponsor.json)
  sponsor list [--json]
  sponsor remove <id>
  sponsor enable <id>
  sponsor disable <id>
  user add <id> --label <text> [flags] create a per-user gateway key (prints token once)
  user list [--json]
  user remove <id>
  user enable <id>
  user disable <id>
  user reset-bucket <id>

Global flags:
  --data-dir <path>     override GRAFT_DATA_DIR
  --env-file <path>     override graft.env location
  --json                machine-readable output

Organ flags:
  --name <name> --kind <mock|openai-compatible|oauth-cli|relay|community|gpu|custom>
  --base-url <url> --api-key <key> --models <a,b> --model-map <from=to,...>
  --default-model <model> --lane <lane> --priority <n> --weight <n>
  --timeout-ms <n> --cooldown-ms <n> --failure-threshold <n> --health-url <url>
  --limit-tokens <n> --limit-requests <n> --window-ms <n> --enabled | --disabled

Sponsor flags:
  --slot <slot> --title <text> --body <text> --click-url <url> --image-url <url>
  --weight <n> --starts-at <iso|ms> --ends-at <iso|ms> --active | --inactive

User flags:
  --label <text> --limit-tokens <n> --limit-requests <n> --window-ms <n>

Environment (graft.env):
  GRAFT_HOST (default 127.0.0.1)  GRAFT_PORT (default 8787)
  GRAFT_ADMIN_TOKEN               GRAFT_GATEWAY_TOKEN
  GRAFT_ALLOW_UNAUTH_GATEWAY=1    GRAFT_PUBLIC_URL
  GRAFT_TICK_MS GRAFT_PROBE_INTERVAL_MS GRAFT_BACKUP_KEEP
  GRAFT_EVENT_RETENTION_DAYS GRAFT_USAGE_RETENTION_DAYS GRAFT_ROTATION_MIN_INTERVAL_MS
`

type FlagValue = string | boolean

interface ParsedArgs {
  positional: string[]
  flags: Map<string, FlagValue>
}

interface CliIO {
  out: (line: string) => void
  err: (line: string) => void
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  const flags = new Map<string, FlagValue>()
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (!token.startsWith("--") || token === "--") {
      positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    if (eq >= 0) {
      flags.set(body.slice(0, eq), body.slice(eq + 1))
      continue
    }
    const name = body
    if (BOOLEAN_FLAGS.has(name)) {
      const next = argv[index + 1]
      if (next === "true" || next === "false") {
        flags.set(name, next === "true")
        index++
      } else {
        flags.set(name, true)
      }
      continue
    }
    const next = argv[index + 1]
    if (next === undefined || (next.startsWith("--") && next.length > 2)) {
      flags.set(name, true)
      continue
    }
    flags.set(name, next)
    index++
  }
  return { positional, flags }
}

function flagString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name)
  if (value === undefined) return undefined
  if (typeof value === "boolean") {
    if (name === "enabled" || name === "active") return "true"
    if (name === "disabled" || name === "inactive") return "false"
    if (value) return "true"
    return "false"
  }
  return value
}

function flagBool(parsed: ParsedArgs, name: string, fallback: boolean): boolean {
  const raw = parsed.flags.get(name)
  if (raw === undefined) return fallback
  if (typeof raw === "boolean") return raw
  return raw !== "false" && raw !== "0"
}

function optionalNumber(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new ValidationError(`${field} must be a number`)
  return value
}

export function parseTimestamp(raw: string, field: string): number {
  const trimmed = raw.trim()
  if (/^-?\d+$/.test(trimmed)) {
    const value = Number(trimmed)
    if (!Number.isFinite(value) || value < 0) throw new ValidationError(`${field} must be a non-negative timestamp`)
    return Math.trunc(value)
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) throw new ValidationError(`${field} must be an ISO date or unix milliseconds`)
  return parsed
}

function parseJsonFile(path: string): Record<string, unknown> {
  const text = readFileSync(resolve(process.cwd(), path), "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new ValidationError(`--file ${path} is not valid JSON`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError(`--file ${path} must contain a JSON object`)
  }
  return parsed as Record<string, unknown>
}

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/** Applies global --data-dir / --env-file overrides, loads graft.env, then resolves config. */
function bootstrapConfig(parsed: ParsedArgs, env: NodeJS.ProcessEnv = process.env): GraftConfig {
  const dataDirFlag = flagString(parsed, "data-dir")
  if (dataDirFlag) env.GRAFT_DATA_DIR = dataDirFlag
  const envFileFlag = flagString(parsed, "env-file")
  if (envFileFlag) env.GRAFT_ENV_FILE = envFileFlag
  const provisional = resolveConfig(env)
  loadEnvFile(provisional.envPath, env)
  return resolveConfig(env)
}

function openStore(config: GraftConfig): GraftStore {
  mkdirSync(config.dataDir, { recursive: true })
  return new GraftStore(config.dbPath)
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, col) => Math.max(header.length, ...rows.map((row) => (row[col] ?? "").length)))
  const line = (cells: string[]) => cells.map((cell, col) => cell.padEnd(widths[col])).join("  ").trimEnd()
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n")
}

function emit(io: CliIO, jsonMode: boolean, data: unknown, human: () => string): void {
  if (jsonMode) io.out(JSON.stringify(data, null, 2))
  else io.out(human())
}

// -- init ---------------------------------------------------------------------

function commandInit(parsed: ParsedArgs, io: CliIO): number {
  const force = flagBool(parsed, "force", false)
  const config = bootstrapConfig(parsed)
  mkdirSync(config.dataDir, { recursive: true })
  mkdirSync(config.backupDir, { recursive: true })

  const existing: Record<string, string> = {}
  if (existsSync(config.envPath)) {
    const text = readFileSync(config.envPath, "utf8")
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue
      const eq = trimmed.indexOf("=")
      if (eq <= 0) continue
      const key = trimmed.slice(0, eq).trim()
      let value = trimmed.slice(eq + 1).trim()
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        try {
          value = JSON.parse(value) as string
        } catch {
          value = value.slice(1, -1)
        }
      }
      existing[key] = value
    }
  }

  const adminToken = force || !existing.GRAFT_ADMIN_TOKEN ? randomToken() : existing.GRAFT_ADMIN_TOKEN
  const gatewayToken = force || !existing.GRAFT_GATEWAY_TOKEN ? randomToken() : existing.GRAFT_GATEWAY_TOKEN
  const host = existing.GRAFT_HOST || config.host || "127.0.0.1"
  const port = existing.GRAFT_PORT || String(config.port || 8787)

  const envValues: Record<string, string> = {
    ...existing,
    GRAFT_DATA_DIR: config.dataDir,
    GRAFT_HOST: host,
    GRAFT_PORT: port,
    GRAFT_ADMIN_TOKEN: adminToken,
    GRAFT_GATEWAY_TOKEN: gatewayToken,
  }
  writeFileSync(config.envPath, serializeEnv(envValues), { encoding: "utf8", mode: 0o600 })

  const store = openStore(config)
  const keys = getSigningKeyInfo(store)
  const counts = store.counts()
  store.close()

  const result = {
    ok: true,
    dataDir: config.dataDir,
    dbPath: config.dbPath,
    envPath: config.envPath,
    backupDir: config.backupDir,
    host,
    port: Number(port),
    adminToken,
    gatewayToken,
    keyId: keys.keyId,
    publicKeySpkiBase64: keys.publicKeySpkiBase64,
    publicKeyPem: keys.publicKeyPem,
    counts,
    note: "Tokens are shown once here and stored in graft.env (mode 600). Do not commit graft.env.",
  }
  emit(io, flagBool(parsed, "json", false), result, () =>
    [
      "graft initialized",
      `  data dir     ${result.dataDir}`,
      `  database     ${result.dbPath}`,
      `  env file     ${result.envPath}`,
      `  listen       http://${result.host}:${result.port}`,
      `  key id       ${result.keyId}`,
      `  public key   ${result.publicKeySpkiBase64}`,
      `  admin token  ${result.adminToken}`,
      `  gateway tok  ${result.gatewayToken}`,
      "",
      "Next: set VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY to the public key, start with `bun run start`.",
    ].join("\n"),
  )
  return 0
}

// -- serve --------------------------------------------------------------------

async function commandServe(parsed: ParsedArgs, io: CliIO): Promise<number> {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  const started = startGraftServer({
    store,
    hostname: config.host,
    port: config.port,
    gatewayToken: config.gatewayToken,
    adminToken: config.adminToken,
    allowUnauthGateway: config.allowUnauthGateway,
    rotationMinIntervalMs: config.rotationMinIntervalMs,
    manager: {
      backupDir: config.backupDir,
      backupKeep: config.backupKeep,
      tickMs: config.tickMs,
      probeIntervalMs: config.probeIntervalMs,
      eventRetentionDays: config.eventRetentionDays,
      usageRetentionDays: config.usageRetentionDays,
    },
    env: process.env,
  })

  const keys = getSigningKeyInfo(store)
  io.out(`graft ${VERSION} listening on ${started.url}`)
  io.out(`  admin API    ${started.url}/admin/status (Bearer GRAFT_ADMIN_TOKEN)`)
  io.out(`  gateway      ${started.url}/v1/chat/completions (Bearer GRAFT_GATEWAY_TOKEN)`)
  io.out(`  manifest     ${started.url}/v1/sponsors/manifest`)
  io.out(`  key id       ${keys.keyId}`)
  io.out(`  database     ${config.dbPath}`)
  if (!config.adminToken) io.err("warning: GRAFT_ADMIN_TOKEN is empty — admin API is disabled until set")
  if (!config.gatewayToken && !config.allowUnauthGateway) {
    io.err("warning: GRAFT_GATEWAY_TOKEN is empty — gateway fails closed until set")
  }

  await new Promise<void>((resolvePromise) => {
    let closing = false
    const shutdown = () => {
      if (closing) return
      closing = true
      void started
        .stop()
        .catch((error: unknown) => {
          io.err(`shutdown error: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          try {
            store.close()
          } catch {}
          resolvePromise()
        })
    }
    process.once("SIGINT", shutdown)
    process.once("SIGTERM", shutdown)
  })
  return 0
}

// -- status / tick / probe / key / manifest / registration / backup ------------

function commandStatus(parsed: ParsedArgs, io: CliIO): number {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const at = Date.now()
    const rows = store.listOrgansWithBuckets()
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
    const status = {
      ok: true,
      version: VERSION,
      at: new Date(at).toISOString(),
      dbPath: config.dbPath,
      counts: store.counts(),
      organs: rows.map(({ organ, bucket }) => ({
        id: organ.id,
        kind: organ.kind,
        lane: organ.lane,
        enabled: organ.enabled,
        status: organ.status,
        priority: organ.priority,
        weight: organ.weight,
        failureCount: organ.failureCount,
        cooldownUntil: organ.cooldownUntil || null,
        lastSuccessAt: organ.lastSuccessAt,
        lastLatencyMs: organ.lastLatencyMs,
        lastError: organ.lastError,
        models: organ.models,
        bucket,
      })),
      tokens: {
        admin: config.adminToken ? "set" : "missing",
        gateway: config.gatewayToken ? "set" : "missing",
      },
      keyId: keys.keyId,
      publicKeySpkiBase64: keys.publicKeySpkiBase64,
      lastTick,
    }
    emit(io, flagBool(parsed, "json", false), status, () => {
      const lines: string[] = [
        `graft ${VERSION} status @ ${status.at}`,
        `  db          ${config.dbPath}`,
        `  organs      ${status.counts.organs}  sponsors ${status.counts.sponsors} (active ${status.counts.activeSponsors})`,
        `  tokens      admin=${status.tokens.admin} gateway=${status.tokens.gateway}`,
        `  key id      ${keys.keyId}`,
      ]
      if (status.organs.length > 0) {
        lines.push("")
        lines.push(
          table(
            ["id", "kind", "status", "prio", "weight", "fail", "tokens", "requests", "reset"],
            status.organs.map((organ) => [
              organ.id,
              organ.kind,
              organ.enabled ? organ.status : "disabled",
              String(organ.priority),
              String(organ.weight),
              String(organ.failureCount),
              organ.bucket.limitTokens > 0
                ? `${organ.bucket.usedTokens}/${organ.bucket.limitTokens}`
                : `${organ.bucket.usedTokens}/∞`,
              organ.bucket.limitRequests > 0
                ? `${organ.bucket.usedRequests}/${organ.bucket.limitRequests}`
                : `${organ.bucket.usedRequests}/∞`,
              new Date(organ.bucket.resetAt).toISOString(),
            ]),
          ),
        )
      } else {
        lines.push("  organs      (none — add one with `graft organ add`)")
      }
      return lines.join("\n")
    })
    return 0
  } finally {
    store.close()
  }
}

async function commandTick(parsed: ParsedArgs, io: CliIO): Promise<number> {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const probe = flagBool(parsed, "probe", false)
    const report = await runManagerTick(store, {
      now: Date.now(),
      probe,
      backupDir: config.backupDir,
      backupKeep: config.backupKeep,
      eventRetentionDays: config.eventRetentionDays,
      usageRetentionDays: config.usageRetentionDays,
    })
    emit(io, flagBool(parsed, "json", false), report, () =>
      [
        "graft tick",
        `  rolled buckets    ${report.rolledBuckets}`,
        `  recovered cooldown ${report.recoveredCooldowns}`,
        `  expired sponsors  ${report.expiredSponsors}`,
        `  probed            ${report.probed} (ok ${report.probedOk}, fail ${report.probedFail})`,
        `  pruned events     ${report.prunedSponsorEvents} sponsor, ${report.prunedUsageEvents} usage`,
        `  backup            ${report.backupPath ?? "(already done today)"}${report.backupRemoved > 0 ? ` (removed ${report.backupRemoved})` : ""}`,
        ...report.errors.map((error) => `  error             ${error}`),
      ].join("\n"),
    )
    return report.errors.length > 0 ? 1 : 0
  } finally {
    store.close()
  }
}

async function commandProbe(parsed: ParsedArgs, io: CliIO): Promise<number> {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const result = await probeOrgans(store, { now: Date.now() })
    emit(io, flagBool(parsed, "json", false), result, () => {
      if (result.results.length === 0) return "no enabled organs to probe"
      return table(
        ["organ", "ok", "status", "latency", "error"],
        result.results.map((row) => [
          row.organId,
          row.ok ? "yes" : "no",
          row.status === null ? "-" : String(row.status),
          `${row.latencyMs}ms`,
          row.error ?? "",
        ]),
      )
    })
    return result.fail > 0 ? 1 : 0
  } finally {
    store.close()
  }
}

function commandKey(parsed: ParsedArgs, io: CliIO): number {
  const sub = parsed.positional[1] ?? "public"
  if (sub !== "public" && sub !== "show") throw new ValidationError(`unknown key subcommand: ${sub}`)
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const keys = getSigningKeyInfo(store)
    const payload = { keyId: keys.keyId, algorithm: "ed25519", publicKeySpkiBase64: keys.publicKeySpkiBase64, publicKeyPem: keys.publicKeyPem }
    emit(io, flagBool(parsed, "json", false), payload, () =>
      [
        `keyId:               ${keys.keyId}`,
        `publicKey (base64):  ${keys.publicKeySpkiBase64}`,
        `publicKey (PEM):`,
        keys.publicKeyPem.trimEnd(),
      ].join("\n"),
    )
    return 0
  } finally {
    store.close()
  }
}

function commandManifest(parsed: ParsedArgs, io: CliIO): number {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const manifest = signSponsorManifest(store, { now: Date.now(), minIntervalMs: config.rotationMinIntervalMs })
    const keys = getSigningKeyInfo(store)
    const payload = { manifest, keyId: keys.keyId, publicKeySpkiBase64: keys.publicKeySpkiBase64 }
    emit(io, flagBool(parsed, "json", false), payload, () => JSON.stringify(manifest, null, 2))
    return 0
  } finally {
    store.close()
  }
}

function commandRegistration(parsed: ParsedArgs, io: CliIO): number {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const report = buildRegistrationStatus(store, process.env, Date.now())
    emit(io, flagBool(parsed, "json", false), report, () => {
      const lines: string[] = [
        `registration status @ ${report.generatedAt}`,
        `  spine: ${report.zeroCardSpine}`,
        "",
        table(
          ["id", "status", "card", "cost", "title"],
          report.items.map((item) => [
            item.id,
            item.status,
            item.cardRequired ? "card" : "zero-card",
            item.cost,
            item.title,
          ]),
        ),
        "",
        report.note,
      ]
      if (report.nextActions.length > 0) {
        lines.push("", "Pending:")
        for (const action of report.nextActions) lines.push(`  - ${action}`)
      }
      return lines.join("\n")
    })
    return 0
  } finally {
    store.close()
  }
}

function commandBackup(parsed: ParsedArgs, io: CliIO): number {
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    const outFlag = flagString(parsed, "out")
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
    const target = outFlag
      ? resolve(process.cwd(), outFlag)
      : join(config.backupDir, `graft-manual-${stamp}.sqlite`)
    mkdirSync(dirname(target), { recursive: true })
    const path = store.backupTo(target)
    emit(io, flagBool(parsed, "json", false), { ok: true, path }, () => `backup written: ${path}`)
    return 0
  } finally {
    store.close()
  }
}

// -- organ --------------------------------------------------------------------

function organInputFromArgs(parsed: ParsedArgs, id: string): OrganInput {
  const file = flagString(parsed, "file")
  const base: Record<string, unknown> = file ? parseJsonFile(file) : {}
  const input: OrganInput = { id: (base.id as string | undefined) ?? id }

  const target = input as unknown as Record<string, unknown>
  const assignString = (prop: keyof OrganInput, flag: string) => {
    const value = flagString(parsed, flag)
    if (value !== undefined) target[prop] = value
    else if (base[prop] !== undefined) target[prop] = base[prop]
  }
  assignString("name", "name")
  assignString("lane", "lane")
  assignString("baseUrl", "base-url")
  assignString("apiKey", "api-key")
  assignString("defaultModel", "default-model")
  assignString("healthUrl", "health-url")

  const kind = flagString(parsed, "kind") ?? (base.kind as string | undefined)
  if (kind !== undefined) input.kind = kind as OrganKind

  const modelsFlag = flagString(parsed, "models")
  if (modelsFlag !== undefined) input.models = splitList(modelsFlag)
  else if (base.models !== undefined) input.models = base.models as string[]

  const mapFlag = flagString(parsed, "model-map")
  if (mapFlag !== undefined) {
    const map: Record<string, string> = {}
    for (const pair of splitList(mapFlag)) {
      const eq = pair.indexOf("=")
      if (eq <= 0) throw new ValidationError(`--model-map entry "${pair}" must be from=to`)
      map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim()
    }
    input.modelMap = map
  } else if (base.modelMap !== undefined) {
    input.modelMap = base.modelMap as Record<string, string> | null
  }

  const priority = optionalNumber(flagString(parsed, "priority"), "priority")
  if (priority !== undefined) input.priority = priority
  else if (typeof base.priority === "number") input.priority = base.priority

  const weight = optionalNumber(flagString(parsed, "weight"), "weight")
  if (weight !== undefined) input.weight = weight
  else if (typeof base.weight === "number") input.weight = base.weight

  const timeoutMs = optionalNumber(flagString(parsed, "timeout-ms"), "timeout-ms")
  if (timeoutMs !== undefined) input.timeoutMs = timeoutMs
  else if (typeof base.timeoutMs === "number") input.timeoutMs = base.timeoutMs

  const cooldownMs = optionalNumber(flagString(parsed, "cooldown-ms"), "cooldown-ms")
  if (cooldownMs !== undefined) input.cooldownMs = cooldownMs
  else if (typeof base.cooldownMs === "number") input.cooldownMs = base.cooldownMs

  const failureThreshold = optionalNumber(flagString(parsed, "failure-threshold"), "failure-threshold")
  if (failureThreshold !== undefined) input.failureThreshold = failureThreshold
  else if (typeof base.failureThreshold === "number") input.failureThreshold = base.failureThreshold

  if (parsed.flags.has("enabled")) input.enabled = true
  else if (parsed.flags.has("disabled")) input.enabled = false
  else if (typeof base.enabled === "boolean") input.enabled = base.enabled

  const bucket: NonNullable<OrganInput["bucket"]> = {
    ...(typeof base.bucket === "object" && base.bucket !== null && !Array.isArray(base.bucket)
      ? (base.bucket as NonNullable<OrganInput["bucket"]>)
      : {}),
  }
  const limitTokens = optionalNumber(flagString(parsed, "limit-tokens"), "limit-tokens")
  if (limitTokens !== undefined) bucket.limitTokens = limitTokens
  const limitRequests = optionalNumber(flagString(parsed, "limit-requests"), "limit-requests")
  if (limitRequests !== undefined) bucket.limitRequests = limitRequests
  const windowMs = optionalNumber(flagString(parsed, "window-ms"), "window-ms")
  if (windowMs !== undefined) bucket.windowMs = windowMs
  if (Object.keys(bucket).length > 0) input.bucket = bucket

  return input
}

function commandOrgan(parsed: ParsedArgs, io: CliIO): number {
  const sub = parsed.positional[1]
  const id = parsed.positional[2]
  const jsonMode = flagBool(parsed, "json", false)
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    switch (sub) {
      case "add":
      case "upsert":
      case "set": {
        const targetId = id ?? flagString(parsed, "id")
        if (!targetId) throw new ValidationError("organ id is required: graft organ add <id>")
        const input = organInputFromArgs(parsed, targetId)
        const organ = store.upsertOrgan(input, Date.now())
        const bucket = store.getBucket(organ.id)
        emit(io, jsonMode, { ok: true, organ, bucket }, () =>
          `organ saved: ${organ.id} (${organ.kind}, ${organ.enabled ? organ.status : "disabled"}) base=${organ.baseUrl}`,
        )
        return 0
      }
      case "list":
      case "ls": {
        const rows = store.listOrgansWithBuckets()
        emit(io, jsonMode, { organs: rows }, () => {
          if (rows.length === 0) return "no organs configured"
          return table(
            ["id", "name", "kind", "lane", "enabled", "status", "priority", "weight", "baseUrl"],
            rows.map(({ organ }) => [
              organ.id,
              organ.name,
              organ.kind,
              organ.lane,
              organ.enabled ? "yes" : "no",
              organ.status,
              String(organ.priority),
              String(organ.weight),
              organ.baseUrl,
            ]),
          )
        })
        return 0
      }
      case "remove":
      case "rm": {
        if (!id) throw new ValidationError("organ id is required: graft organ remove <id>")
        if (!store.removeOrgan(id)) throw new ValidationError(`organ not found: ${id}`)
        emit(io, jsonMode, { ok: true, removed: id }, () => `organ removed: ${id}`)
        return 0
      }
      case "enable":
      case "disable": {
        if (!id) throw new ValidationError(`organ id is required: graft organ ${sub} <id>`)
        const organ = store.setOrganEnabled(id, sub === "enable", Date.now())
        emit(io, jsonMode, { ok: true, organ }, () => `organ ${organ.id}: ${organ.enabled ? "enabled" : "disabled"}`)
        return 0
      }
      case "reset-bucket":
      case "reset": {
        if (!id) throw new ValidationError("organ id is required: graft organ reset-bucket <id>")
        const bucket = store.resetBucket(id, Date.now())
        emit(io, jsonMode, { ok: true, bucket }, () => `bucket reset: ${id}`)
        return 0
      }
      default:
        throw new ValidationError(`unknown organ subcommand: ${sub ?? "(none)"}`)
    }
  } finally {
    store.close()
  }
}

// -- sponsor ------------------------------------------------------------------

function sponsorInputFromArgs(parsed: ParsedArgs, id: string): SponsorInput {
  const file = flagString(parsed, "file")
  const base: Record<string, unknown> = file ? parseJsonFile(file) : {}
  const input: Partial<SponsorInput> & { id: string } = { id: (base.id as string | undefined) ?? id }

  const assign = (prop: keyof SponsorInput, flag: string) => {
    const value = flagString(parsed, flag)
    if (value !== undefined) (input as Record<string, unknown>)[prop] = value
    else if (base[prop] !== undefined) (input as Record<string, unknown>)[prop] = base[prop]
  }
  assign("slot", "slot")
  assign("title", "title")
  assign("body", "body")
  assign("clickUrl", "click-url")
  assign("imageUrl", "image-url")

  const weight = optionalNumber(flagString(parsed, "weight"), "weight")
  if (weight !== undefined) input.weight = weight
  else if (typeof base.weight === "number") input.weight = base.weight

  if (parsed.flags.has("active")) input.active = true
  else if (parsed.flags.has("inactive")) input.active = false
  else if (typeof base.active === "boolean") input.active = base.active

  const startsRaw = flagString(parsed, "starts-at")
  if (startsRaw !== undefined) input.startsAt = parseTimestamp(startsRaw, "starts-at")
  else if (base.startsAt !== undefined) input.startsAt = base.startsAt as number | null

  const endsRaw = flagString(parsed, "ends-at")
  if (endsRaw !== undefined) input.endsAt = parseTimestamp(endsRaw, "ends-at")
  else if (base.endsAt !== undefined) input.endsAt = base.endsAt as number | null

  return input as SponsorInput
}

function commandSponsor(parsed: ParsedArgs, io: CliIO): number {
  const sub = parsed.positional[1]
  const id = parsed.positional[2]
  const jsonMode = flagBool(parsed, "json", false)
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    switch (sub) {
      case "add":
      case "upsert":
      case "set": {
        const targetId = id ?? flagString(parsed, "id")
        if (!targetId) throw new ValidationError("sponsor id is required: graft sponsor add <id>")
        const input = sponsorInputFromArgs(parsed, targetId)
        if (!store.getSponsor(targetId) && (!input.title || !input.body || !input.clickUrl)) {
          throw new ValidationError("--title, --body and --click-url are required when creating a sponsor")
        }
        const sponsor = store.upsertSponsor(input, Date.now())
        emit(io, jsonMode, { ok: true, sponsor }, () =>
          `sponsor saved: ${sponsor.id} slot=${sponsor.slot} active=${sponsor.active} click=${sponsor.clickUrl}`,
        )
        return 0
      }
      case "list":
      case "ls": {
        const sponsors = store.listSponsors(true)
        emit(io, jsonMode, { sponsors }, () => {
          if (sponsors.length === 0) return "no sponsors configured"
          return table(
            ["id", "slot", "active", "weight", "title", "clickUrl"],
            sponsors.map((sponsor) => [
              sponsor.id,
              sponsor.slot,
              sponsor.active ? "yes" : "no",
              String(sponsor.weight),
              sponsor.title,
              sponsor.clickUrl,
            ]),
          )
        })
        return 0
      }
      case "remove":
      case "rm": {
        if (!id) throw new ValidationError("sponsor id is required: graft sponsor remove <id>")
        if (!store.removeSponsor(id)) throw new ValidationError(`sponsor not found: ${id}`)
        emit(io, jsonMode, { ok: true, removed: id }, () => `sponsor removed: ${id}`)
        return 0
      }
      case "enable":
      case "disable": {
        if (!id) throw new ValidationError(`sponsor id is required: graft sponsor ${sub} <id>`)
        const sponsor = store.setSponsorActive(id, sub === "enable", Date.now())
        emit(io, jsonMode, { ok: true, sponsor }, () => `sponsor ${sponsor.id}: ${sponsor.active ? "active" : "inactive"}`)
        return 0
      }
      default:
        throw new ValidationError(`unknown sponsor subcommand: ${sub ?? "(none)"}`)
    }
  } finally {
    store.close()
  }
}

// -- user (per-key fair-share) ------------------------------------------------

function commandUser(parsed: ParsedArgs, io: CliIO): number {
  const sub = parsed.positional[1]
  const id = parsed.positional[2]
  const jsonMode = flagBool(parsed, "json", false)
  const config = bootstrapConfig(parsed)
  const store = openStore(config)
  try {
    switch (sub) {
      case "add":
      case "create":
      case "set": {
        const targetId = id ?? flagString(parsed, "id")
        const label = flagString(parsed, "label") ?? targetId
        if (!label) throw new ValidationError("user label is required: graft user add <id> --label <text>")
        const input: ApiKeyInput = { label }
        if (targetId) input.id = targetId
        const limitTokens = optionalNumber(flagString(parsed, "limit-tokens"), "limit-tokens")
        if (limitTokens !== undefined) input.limitTokens = limitTokens
        const limitRequests = optionalNumber(flagString(parsed, "limit-requests"), "limit-requests")
        if (limitRequests !== undefined) input.limitRequests = limitRequests
        const windowMs = optionalNumber(flagString(parsed, "window-ms"), "window-ms")
        if (windowMs !== undefined) input.windowMs = windowMs
        const created = store.createApiKey(input, Date.now())
        emit(io, jsonMode, { ok: true, user: created.apiKey, token: created.key }, () => {
          const key = created.apiKey
          return [
            `user created: ${key.id}`,
            `  label        ${key.label}`,
            `  limit        ${key.limitRequests} req / ${key.limitTokens} tok per ${Math.round(key.windowMs / 1000)}s`,
            `  token        ${created.key}`,
            "  (store this token now — it is shown once and only its hash is kept)",
          ].join("\n")
        })
        return 0
      }
      case "list":
      case "ls": {
        const users = store.listApiKeys()
        emit(io, jsonMode, { users }, () => {
          if (users.length === 0) return "no users configured"
          return table(
            ["id", "label", "enabled", "req", "tok", "resetAt"],
            users.map((user) => [
              user.id,
              user.label,
              user.enabled ? "yes" : "no",
              `${user.usedRequests}/${user.limitRequests}`,
              `${user.usedTokens}/${user.limitTokens}`,
              new Date(user.resetAt).toISOString(),
            ]),
          )
        })
        return 0
      }
      case "remove":
      case "rm": {
        if (!id) throw new ValidationError("user id is required: graft user remove <id>")
        if (!store.removeApiKey(id)) throw new ValidationError(`user not found: ${id}`)
        emit(io, jsonMode, { ok: true, removed: id }, () => `user removed: ${id}`)
        return 0
      }
      case "enable":
      case "disable": {
        if (!id) throw new ValidationError(`user id is required: graft user ${sub} <id>`)
        const user = store.setApiKeyEnabled(id, sub === "enable", Date.now())
        emit(io, jsonMode, { ok: true, user }, () => `user ${user.id}: ${user.enabled ? "enabled" : "disabled"}`)
        return 0
      }
      case "reset-bucket":
      case "reset": {
        if (!id) throw new ValidationError("user id is required: graft user reset-bucket <id>")
        const user = store.resetApiKeyBucket(id, Date.now())
        emit(io, jsonMode, { ok: true, user }, () => `user quota reset: ${id}`)
        return 0
      }
      default:
        throw new ValidationError(`unknown user subcommand: ${sub ?? "(none)"}`)
    }
  } finally {
    store.close()
  }
}

// -- dispatcher ---------------------------------------------------------------

export async function runCli(argv: string[], io: CliIO = { out: (line) => console.log(line), err: (line) => console.error(line) }): Promise<number> {
  const parsed = parseArgs(argv)
  if (parsed.flags.has("version") || parsed.positional[0] === "version") {
    io.out(`graft ${VERSION}`)
    return 0
  }
  const command = parsed.positional[0]
  if (!command || command === "help" || parsed.flags.has("help")) {
    io.out(HELP)
    return 0
  }
  try {
    switch (command) {
      case "init":
        return commandInit(parsed, io)
      case "serve":
        return await commandServe(parsed, io)
      case "status":
        return commandStatus(parsed, io)
      case "tick":
        return await commandTick(parsed, io)
      case "probe":
        return await commandProbe(parsed, io)
      case "key":
        return commandKey(parsed, io)
      case "manifest":
        return commandManifest(parsed, io)
      case "registration":
      case "register":
        return commandRegistration(parsed, io)
      case "backup":
        return commandBackup(parsed, io)
      case "organ":
      case "organs":
        return commandOrgan(parsed, io)
      case "sponsor":
      case "sponsors":
        return commandSponsor(parsed, io)
      case "user":
      case "users":
        return commandUser(parsed, io)
      default:
        throw new ValidationError(`unknown command: ${command} (try graft --help)`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.err(`graft: ${message}`)
    return 1
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2))
  process.exit(code)
}
