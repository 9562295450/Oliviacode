import { existsSync } from "node:fs"
import path from "node:path"
import { app } from "electron"
// electron-updater is CommonJS and defines `autoUpdater` through a getter on `exports`, which Node's
// named-export detection cannot see. A named ESM import of it throws at module load and takes the
// whole main bundle with it, so read the property off the module object instead.
import updater from "electron-updater"
import type { ProgressInfo, UpdateInfo } from "electron-updater"
import type { UpdateStatus } from "../shared/ipc-rpc/updates"
import { UpdateChanged } from "../shared/ipc-rpc/events"
import { emitIpcEvent } from "./ipc-events"
import { getMainWindows } from "./windows"

const { autoUpdater } = updater

// The shell updates from this repository's own GitHub releases. The bundled CLI keeps updating through
// OpenCode on its own schedule: this feed carries packages/desktop only, never the engine.
//
// electron-updater reads its feed from resources/app-update.yml, which pack.ts writes only when
// OLIVIACODE_UPDATE_REPO names a repository. No file, no updater: a dev checkout or a fork that never set
// the variable stays silent instead of polling someone else's release page.
const POLL_MS = 4 * 60 * 60 * 1000
const FIRST_CHECK_MS = 5_000

let status: UpdateStatus = { state: "idle" }
let started = false

export function updaterState() {
  return status
}

function publish(next: UpdateStatus) {
  status = next

  for (const win of getMainWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    emitIpcEvent(win.webContents, new UpdateChanged({ status: next }))
  }
}

function feedPresent() {
  return app.isPackaged && existsSync(path.join(process.resourcesPath, "app-update.yml"))
}

/** Short plain-text release notes: electron-updater hands over markdown, sometimes as per-version entries. */
function releaseNotes(info: UpdateInfo) {
  const value = info.releaseNotes

  if (!value) return undefined

  const text =
    typeof value === "string"
      ? value
      : value
          .map((entry) => entry.note ?? "")
          .filter(Boolean)
          .join("\n\n")

  const trimmed = text.replace(/<[^>]+>/g, "").trim()

  return trimmed ? trimmed.slice(0, 4_000) : undefined
}

/**
 * Whether the feed's version is actually newer than this build.
 *
 * electron-updater was observed running with `allowDowngrade: true` despite the
 * assignment in `startUpdater` — a 2.2.21 build cheerfully "updated" itself back
 * to the feed's 2.2.20. Never trust the flag alone: compare here and refuse
 * anything that is not strictly newer, prerelease suffixes included.
 */
function isNewerVersion(candidate: string): boolean {
  const parts = (value: string) =>
    value
      .split(/[-+]/)[0]
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0)
  const next = parts(candidate)
  const current = parts(app.getVersion())

  for (let index = 0; index < Math.max(next.length, current.length); index++) {
    const a = next[index] ?? 0
    const b = current[index] ?? 0
    if (a !== b) return a > b
  }

  return false
}

function available(info: UpdateInfo): UpdateStatus {
  const notes = releaseNotes(info)
  // `optionalKey` rejects an explicit undefined, so the key is omitted instead of set to undefined.
  return notes ? { state: "available", version: info.version, notes } : { state: "available", version: info.version }
}

function downloading(version: string | undefined, percent: number): UpdateStatus {
  return version === undefined ? { state: "downloading", percent } : { state: "downloading", version, percent }
}

function failed(error: string): UpdateStatus {
  return status.version === undefined ? { state: "error", error } : { state: "error", version: status.version, error }
}

export function startUpdater() {
  if (started) return

  started = true

  if (!feedPresent()) {
    publish({ state: "unsupported" })
    return
  }

  // A check never downloads on its own: the user sees the version and asks for it. An install that was
  // downloaded and deferred lands on the next quit.
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowDowngrade = false

  autoUpdater.on("checking-for-update", () => publish({ state: "checking" }))
  autoUpdater.on("update-available", (info) => {
    if (!isNewerVersion(info.version)) {
      publish({ state: "up-to-date", checkedAt: Date.now() })
      return
    }
    publish(available(info))
  })
  autoUpdater.on("update-not-available", () => publish({ state: "up-to-date", checkedAt: Date.now() }))
  autoUpdater.on("download-progress", (progress: ProgressInfo) => {
    const version = status.version

    publish(downloading(version, Math.max(0, Math.min(100, progress.percent))))
  })
  autoUpdater.on("update-downloaded", (info) => publish({ ...available(info), state: "ready" }))
  autoUpdater.on("error", (cause) =>
    publish(failed(cause instanceof Error ? cause.message : String(cause))),
  )

  publish({ state: "idle" })

  setTimeout(() => void checkForUpdates(), FIRST_CHECK_MS)
  setInterval(() => void checkForUpdates(), POLL_MS).unref()
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  if (!feedPresent()) {
    publish({ state: "unsupported" })

    return status
  }

  if (status.state === "downloading") return status

  publish({ state: "checking" })

  // Re-asserted at call time, both flags: a renderer check can race startup, and
  // electron-updater's channel setter flips allowDowngrade back on while loading
  // the feed config inside the check — the version guard in the available handler
  // is what ultimately refuses a downgrade, and autoDownload=false is what stops
  // the internal download from starting before that guard can publish.
  autoUpdater.autoDownload = false
  autoUpdater.allowDowngrade = false

  try {
    await autoUpdater.checkForUpdates()
  } catch (cause) {
    publish(failed(cause instanceof Error ? cause.message : String(cause)))
  }

  return status
}

export async function downloadUpdate(): Promise<UpdateStatus> {
  if (!feedPresent()) {
    publish({ state: "unsupported" })

    return status
  }

  if (status.state === "downloading" || status.state === "ready") return status

  if (status.state !== "available") await checkForUpdates()

  if (status.state !== "available") return status

  publish(downloading(status.version, 0))

  autoUpdater.autoDownload = false
  autoUpdater.allowDowngrade = false

  try {
    await autoUpdater.downloadUpdate()
  } catch (cause) {
    publish(failed(cause instanceof Error ? cause.message : String(cause)))
  }

  return status
}

/**
 * Starts the downloaded installer. NSIS runs it silently and relaunches the app; electron-updater never
 * resolves the call, so nothing here waits for one.
 */
export function installUpdate() {
  if (status.state !== "ready") return

  autoUpdater.quitAndInstall(false, true)
}
