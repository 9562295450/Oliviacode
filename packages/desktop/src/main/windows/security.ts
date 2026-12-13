import type { BrowserWindow, Session } from "electron"
import { appendFileSync } from "node:fs"
import { SidecarCredentials } from "../service/sidecar-credentials"
import { SidecarRefresh } from "../service/sidecar-refresh"
import { addRendererHeaders, hasHeader, upsertHeader } from "./headers"
import { isRendererUrl } from "./scheme"

const SPEECH_ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
const SPEECH_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"

function isSpeechUrl(value: string) {
  const host = URL.parse(value)?.hostname

  return host === "speech.platform.bing.com"
}

// Diagnostics stay dark unless OLIVIACODE_HEADER_DEBUG names a file. A sidecar that answers 401 to
// the app's own requests is invisible from inside the renderer, and this is the only place that sees
// both the credential and the request it was (or was not) attached to.
function headersDebug(line: string) {
  const target = process.env.OLIVIACODE_HEADER_DEBUG

  if (!target) return

  try {
    appendFileSync(target, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // A rejected debug path must never cost a request.
  }
}

const rendererPermissions = new Set(["clipboard-sanitized-write", "notifications"])

const allowedBySession = new WeakMap<Session, Set<number>>()

const wiredHeaderSessions = new WeakSet<Session>()

// App windows share Electron's default session, where setPermission*Handler replaces the previous
// handler. One pair of handlers per session evaluates against the live renderer WebContents set.
export function allowRendererPermissions(win: BrowserWindow) {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return
  const webContents = win.webContents
  const session = webContents.session
  const allowed = allowedBySession.get(session) ?? registerPermissionHandlers(session)
  const id = webContents.id

  if (allowed.has(id)) return
  allowed.add(id)

  const remove = () => {
    allowed.delete(id)
  }

  webContents.once("destroyed", remove)
  win.once("closed", remove)
}

function registerPermissionHandlers(session: Session) {
  const allowed = new Set<number>()
  allowedBySession.set(session, allowed)

  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === "media") {
      callback(
        allowed.has(webContents.id) &&
          isRendererUrl(details.requestingUrl) &&
          details.isMainFrame &&
          "mediaTypes" in details &&
          !!details.mediaTypes?.length &&
          details.mediaTypes.every((type) => type === "audio"),
      )

      return
    }

    callback(rendererPermissions.has(permission) && isRendererUrl(details.requestingUrl) && allowed.has(webContents.id))
  })

  session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission === "media") {
      return (
        webContents !== null &&
        allowed.has(webContents.id) &&
        isRendererUrl(details.requestingUrl) &&
        details.isMainFrame &&
        details.mediaType === "audio"
      )
    }

    if (!rendererPermissions.has(permission)) return false

    if (webContents ? !allowed.has(webContents.id) : allowed.size === 0) return false

    return isRendererUrl(details.requestingUrl) || isRendererUrl(requestingOrigin)
  })

  return allowed
}

export function wireNavigationPolicy(win: BrowserWindow, openExternalURL: (url: string) => void) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isRendererUrl(url)) openExternalURL(url)

    return { action: "deny" }
  })
  win.webContents.on("will-navigate", (event, url) => {
    if (isRendererUrl(url)) return
    event.preventDefault()
    openExternalURL(url)
  })
}

export function wireRendererHeaders(win: BrowserWindow) {
  const session = win.webContents.session

  if (wiredHeaderSessions.has(session)) return
  wiredHeaderSessions.add(session)
  headersDebug("wired session")

  // The renderer sends sidecar requests without credentials, so its GETs are CORS-simple and need no
  // preflight. Electron applies these listeners in Chromium's extraHeaders mode, after the CORS
  // decision, so adding Authorization here does not reintroduce one.
  //
  // Every request this session makes to the sidecar origin is credentialed, whatever frame it came
  // from: the credential is the app's own loopback lease, and no window in this session loads
  // third-party content, so the origin is the boundary.
  //
  // Both rewrites live in ONE listener because Electron keeps a single listener per webRequest event:
  // a second `onBeforeSendHeaders` registration silently replaces the first, and the voice build's Edge
  // TTS stamp replaced the sidecar credential with it — every API call then went out anonymous, the
  // engine answered 401, and the shell drew "Signed out of this server".
  session.webRequest.onBeforeSendHeaders(
    {
      urls: [
        "http://127.0.0.1/*",
        "http://localhost/*",
        "wss://speech.platform.bing.com/*",
        "https://speech.platform.bing.com/*",
      ],
    },
    (details, callback) => {
      // Edge cloud TTS (voice replies): the speech endpoint only accepts the Edge client's own origin
      // and user agent. A renderer WebSocket cannot set either, so they are stamped here for that host
      // alone — the same stamp the public Edge TTS clients send.
      if (isSpeechUrl(details.url)) {
        upsertHeader(details.requestHeaders, "Origin", SPEECH_ORIGIN)
        upsertHeader(details.requestHeaders, "User-Agent", SPEECH_USER_AGENT)
        callback({ requestHeaders: details.requestHeaders })

        return
      }

      const sidecar = SidecarCredentials.get()
      const authorization = SidecarCredentials.authorization(sidecar, details.url)

      if (authorization && !hasHeader(details.requestHeaders, "Authorization")) {
        upsertHeader(details.requestHeaders, "Authorization", authorization)
      }

      headersDebug(`send ${details.url} auth=${authorization ? "yes" : "no"}`)

      callback({ requestHeaders: details.requestHeaders })
    },
  )
  session.webRequest.onHeadersReceived((details, callback) => {
    // The engine rotated its password (a restart, a takeover) and the cached lease is the old one:
    // read its registration back and the next poll is credentialed again, instead of leaving the
    // window on a sign-out screen until the app is relaunched.
    if (details.statusCode === 401) {
      const moved = SidecarRefresh.refresh()
      headersDebug(`401 ${details.url} refresh=${moved ? "republished" : "unchanged"} from=${SidecarRefresh.file()}`)
    }

    const responseHeaders = details.responseHeaders ?? {}
    addRendererHeaders(responseHeaders, { document: isRendererUrl(details.url, true) })
    callback({ responseHeaders })
  })
}
