// Automated operations for the crude server: bucket rollover, cooldown recovery, health
// probes, sponsor expiry, event/usage pruning, daily SQLite backups with rotation.

import { existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { modelsUrl } from "./scheduler"
import { dayUtc, type GraftStore } from "./store"
import type { ProbeResult, TickReport } from "./types"

export interface ManagerOptions {
  backupDir?: string | null
  backupKeep?: number
  tickMs?: number
  probeIntervalMs?: number
  eventRetentionDays?: number
  usageRetentionDays?: number
  fetchImpl?: typeof fetch
  log?: (message: string) => void
}

export interface ManagerTickOptions extends ManagerOptions {
  now?: number
  probe?: boolean
}

const DAY_MS = 24 * 60 * 60 * 1000

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function probeOrgans(
  store: GraftStore,
  opts: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ results: ProbeResult[]; ok: number; fail: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const organs = store.listOrgans().filter((organ) => organ.enabled && organ.status !== "disabled")
  const results: ProbeResult[] = []
  let ok = 0
  let fail = 0

  for (const organ of organs) {
    const at = opts.now ?? Date.now()
    if (organ.kind === "mock") {
      store.recordSuccess(organ.id, 1, at)
      results.push({ organId: organ.id, ok: true, status: 200, latencyMs: 1, error: null })
      ok++
      continue
    }

    const started = Date.now()
    const url = organ.healthUrl ?? modelsUrl(organ)
    const headers: Record<string, string> = { accept: "application/json" }
    if (organ.apiKey) headers.authorization = `Bearer ${organ.apiKey}`
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(Math.min(Math.max(organ.timeoutMs, 1_000), 5_000)),
      })
      const latency = Math.max(0, Date.now() - started)
      if (response.ok) {
        await response.body?.cancel().catch(() => {})
        store.recordSuccess(organ.id, latency, at)
        results.push({ organId: organ.id, ok: true, status: response.status, latencyMs: latency, error: null })
        ok++
      } else {
        await response.body?.cancel().catch(() => {})
        const message = `probe HTTP ${response.status}`
        store.recordFailure(organ.id, message, { now: at, latencyMs: latency })
        results.push({ organId: organ.id, ok: false, status: response.status, latencyMs: latency, error: message })
        fail++
      }
    } catch (error) {
      const latency = Math.max(0, Date.now() - started)
      const message = `probe error: ${errorText(error)}`.slice(0, 500)
      store.recordFailure(organ.id, message, { now: at, latencyMs: latency })
      results.push({ organId: organ.id, ok: false, status: null, latencyMs: latency, error: message })
      fail++
    }
  }

  return { results, ok, fail }
}

function backupStamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
}

function pruneBackups(backupDir: string, keep: number): number {
  if (!existsSync(backupDir)) return 0
  const files = readdirSync(backupDir)
    .filter((name) => /^graft-.*\.sqlite$/.test(name))
    .sort()
    .reverse()
  let removed = 0
  for (const name of files.slice(Math.max(1, keep))) {
    try {
      unlinkSync(join(backupDir, name))
      removed++
    } catch {}
  }
  return removed
}

export async function runManagerTick(store: GraftStore, opts: ManagerTickOptions = {}): Promise<TickReport> {
  const now = opts.now ?? Date.now()
  const report: TickReport = {
    at: now,
    rolledBuckets: 0,
    rolledApiKeys: 0,
    recoveredCooldowns: 0,
    expiredSponsors: 0,
    probedOk: 0,
    probedFail: 0,
    probed: 0,
    prunedSponsorEvents: 0,
    prunedUsageEvents: 0,
    backupPath: null,
    backupRemoved: 0,
    errors: [],
  }

  report.rolledBuckets = store.rolloverBuckets(now)
  report.rolledApiKeys = store.rolloverApiKeys(now)
  report.recoveredCooldowns = store.recoverCooldowns(now)
  report.expiredSponsors = store.expireSponsors(now)

  if (opts.probe) {
    try {
      const probed = await probeOrgans(store, { now: opts.now, fetchImpl: opts.fetchImpl })
      report.probed = probed.results.length
      report.probedOk = probed.ok
      report.probedFail = probed.fail
    } catch (error) {
      report.errors.push(`probe: ${errorText(error)}`)
    }
  }

  try {
    const eventRetentionDays = Math.max(1, Math.trunc(opts.eventRetentionDays ?? 180))
    report.prunedSponsorEvents = store.pruneSponsorEvents(dayUtc(now - eventRetentionDays * DAY_MS))
  } catch (error) {
    report.errors.push(`prune sponsor events: ${errorText(error)}`)
  }

  try {
    const usageRetentionDays = Math.max(1, Math.trunc(opts.usageRetentionDays ?? 30))
    report.prunedUsageEvents = store.pruneUsageEvents(now - usageRetentionDays * DAY_MS)
  } catch (error) {
    report.errors.push(`prune usage: ${errorText(error)}`)
  }

  const backupDir = opts.backupDir
  if (backupDir) {
    try {
      const today = dayUtc(now)
      if (store.getMeta("last_backup_day") !== today) {
        mkdirSync(backupDir, { recursive: true })
        const path = join(backupDir, `graft-${backupStamp(now)}.sqlite`)
        store.backupTo(path)
        store.setMeta("last_backup_day", today)
        report.backupPath = path
        report.backupRemoved = pruneBackups(backupDir, Math.max(1, Math.trunc(opts.backupKeep ?? 7)))
      }
    } catch (error) {
      report.errors.push(`backup: ${errorText(error)}`)
    }
  }

  try {
    store.setMeta("last_tick_at", String(now))
    store.setMeta("last_tick_report", JSON.stringify(report))
  } catch (error) {
    report.errors.push(`meta: ${errorText(error)}`)
  }

  return report
}

export class AutoManager {
  private readonly store: GraftStore
  private readonly opts: ManagerOptions
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private lastProbeAt = 0

  constructor(store: GraftStore, opts: ManagerOptions = {}) {
    this.store = store
    this.opts = opts
  }

  start(): void {
    if (this.timer) return
    const tickMs = Math.max(1_000, Math.trunc(this.opts.tickMs ?? 60_000))
    this.timer = setInterval(() => {
      void this.runOnce()
    }, tickMs)
    ;(this.timer as { unref?: () => void }).unref?.()
    void this.runOnce()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async runOnce(forceProbe = false): Promise<TickReport | null> {
    if (this.running) return null
    this.running = true
    try {
      const now = Date.now()
      const probeIntervalMs = Math.max(1_000, Math.trunc(this.opts.probeIntervalMs ?? 300_000))
      const probe = forceProbe || now - this.lastProbeAt >= probeIntervalMs
      if (probe) this.lastProbeAt = now
      const report = await runManagerTick(this.store, { ...this.opts, now, probe })
      this.opts.log?.(
        `tick rolled=${report.rolledBuckets} recovered=${report.recoveredCooldowns} ` +
          `probed=${report.probed}(ok=${report.probedOk},fail=${report.probedFail}) ` +
          `backup=${report.backupPath ?? "-"} errors=${report.errors.length}`,
      )
      return report
    } catch (error) {
      this.opts.log?.(`tick error: ${errorText(error)}`)
      return null
    } finally {
      this.running = false
    }
  }
}
