// Environment and small config helpers shared by the CLI and server.

import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

export interface GraftConfig {
  dataDir: string
  dbPath: string
  envPath: string
  host: string
  port: number
  adminToken: string
  gatewayToken: string
  allowUnauthGateway: boolean
  backupDir: string
  backupKeep: number
  tickMs: number
  probeIntervalMs: number
  eventRetentionDays: number
  usageRetentionDays: number
  rotationMinIntervalMs: number
  publicUrl: string | null
}

export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (line.length === 0 || line.startsWith("#")) continue
    if (line.startsWith("export ")) line = line.slice(7).trim()
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      try {
        value = JSON.parse(value) as string
      } catch {
        value = value.slice(1, -1)
      }
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

export function loadEnvFile(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!existsSync(path)) return false
  const parsed = parseEnvText(readFileSync(path, "utf8"))
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined || env[key] === "") env[key] = value
  }
  return true
}

export function serializeEnv(values: Record<string, string | number | boolean | null | undefined>): string {
  const lines: string[] = []
  for (const [key, raw] of Object.entries(values)) {
    if (raw === undefined || raw === null) continue
    const value = String(raw)
    lines.push(`${key}=${/[\\s"'#]/.test(value) ? JSON.stringify(value) : value}`)
  }
  return `${lines.join("\n")}\n`
}

function intEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): GraftConfig {
  const dataDir = env.GRAFT_DATA_DIR ? resolve(cwd, env.GRAFT_DATA_DIR) : resolve(cwd, "data", "graft")
  const dbPath = env.GRAFT_DB_PATH ? resolve(cwd, env.GRAFT_DB_PATH) : join(dataDir, "graft.sqlite")
  const envPath = env.GRAFT_ENV_FILE ? resolve(cwd, env.GRAFT_ENV_FILE) : join(dataDir, "graft.env")
  const backupDir = env.GRAFT_BACKUP_DIR ? resolve(cwd, env.GRAFT_BACKUP_DIR) : join(dataDir, "backups")
  return {
    dataDir,
    dbPath,
    envPath,
    host: env.GRAFT_HOST?.trim() || "127.0.0.1",
    port: intEnv(env.GRAFT_PORT, 8787, 0, 65535),
    adminToken: env.GRAFT_ADMIN_TOKEN?.trim() ?? "",
    gatewayToken: env.GRAFT_GATEWAY_TOKEN?.trim() ?? "",
    allowUnauthGateway: env.GRAFT_ALLOW_UNAUTH_GATEWAY === "1",
    backupDir,
    backupKeep: intEnv(env.GRAFT_BACKUP_KEEP, 7, 1, 60),
    tickMs: intEnv(env.GRAFT_TICK_MS, 60_000, 1_000, 24 * 60 * 60 * 1000),
    probeIntervalMs: intEnv(env.GRAFT_PROBE_INTERVAL_MS, 300_000, 1_000, 24 * 60 * 60 * 1000),
    eventRetentionDays: intEnv(env.GRAFT_EVENT_RETENTION_DAYS, 180, 1, 3650),
    usageRetentionDays: intEnv(env.GRAFT_USAGE_RETENTION_DAYS, 30, 1, 3650),
    rotationMinIntervalMs: intEnv(env.GRAFT_ROTATION_MIN_INTERVAL_MS, 600_000, 60_000, 24 * 60 * 60 * 1000),
    publicUrl: env.GRAFT_PUBLIC_URL?.trim() || null,
  }
}

export function randomToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return `graft_${hex}`
}
