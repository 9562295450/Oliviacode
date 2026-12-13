export * as SidecarRefresh from "./sidecar-refresh"

import { readFileSync } from "node:fs"
import path from "node:path"
import { app } from "electron"
import * as SidecarCredentials from "./sidecar-credentials"

/**
 * Re-reads the engine's registration file and republishes its credential.
 *
 * The engine writes this file itself and may rewrite the password when it restarts or takes over a
 * port. The main process is the only holder of that password (the renderer never sees it), so a
 * credential captured once at connect time goes stale the moment the engine rotates — every request
 * then answers 401 and the window draws "signed out". Reading the file back is the authority: if the
 * engine accepted the request from its own registration, this file is what it accepted.
 */
export function file() {
  const root = process.env.XDG_STATE_HOME ?? path.join(app.getPath("userData"), "engine", "state")

  return path.join(root, "opencode", "service.json")
}

/** Republished when the file disagrees with what the windows are using. True when it moved. */
export function refresh() {
  let parsed: { url?: string; password?: string }

  try {
    parsed = JSON.parse(readFileSync(file(), "utf8")) as { url?: string; password?: string }
  } catch {
    // The engine writes late and rewrites on restart; a missing file is not an answer.
    return false
  }

  if (!parsed.url || !parsed.password) return false

  let origin: string

  try {
    origin = new URL(parsed.url).origin
  } catch {
    return false
  }

  const current = SidecarCredentials.get()

  if (current?.url === origin && current.password === parsed.password) return false

  SidecarCredentials.set({ url: origin, password: parsed.password })

  return true
}
