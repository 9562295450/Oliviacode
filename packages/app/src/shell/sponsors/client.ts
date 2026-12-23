// Sponsor manifest client: fetch the GRAFT signed manifest, verify it with the pinned
// Ed25519 key, cache the last valid copy in memory for this session only, select one
// active card per slot, and post aggregate impression/click events (no cookies, no
// user identifiers, no prompt data).

import { createSignal } from "solid-js"
import {
  activeSponsorsForSlot,
  clampRotationInterval,
  pickWeightedSponsor,
  publicKeyDer,
  verifySponsorManifest,
  type ManifestSponsor,
  type SponsorEventPayload,
  type SponsorManifestPayload,
  type SponsorSlotName,
} from "./manifest"

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface SponsorConfig {
  readonly manifestUrl: string
  readonly publicKey: string
  readonly eventsUrl: string | null
}

export interface SponsorEnv {
  readonly [key: string]: unknown
  readonly VITE_OLIVIACODE_SPONSOR_MANIFEST_URL?: string
  readonly VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY?: string
  readonly VITE_OLIVIACODE_SPONSOR_EVENTS_URL?: string
}

export interface SponsorSelection {
  readonly slot: SponsorSlotName
  readonly sponsor: ManifestSponsor
  readonly selectedAt: number
}

export interface SponsorClientOptions {
  readonly config: SponsorConfig
  readonly fetch?: FetchLike
  readonly now?: () => number
  readonly random?: () => number
  readonly timeoutMs?: number
  readonly refreshAfterMs?: number
}

export interface SponsorClient {
  readonly config: SponsorConfig
  manifest(): SponsorManifestPayload | null
  load(force?: boolean): Promise<SponsorManifestPayload | null>
  select(slot: SponsorSlotName): SponsorSelection | null
  recordImpression(selection: SponsorSelection): boolean
  recordClick(selection: SponsorSelection): boolean
  dispose(): void
}

export const DEFAULT_SPONSOR_TIMEOUT_MS = 8_000
export const DEFAULT_SPONSOR_REFRESH_MS = 5 * 60_000
export const SPONSOR_EVENT_COUNT = 1

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/** https anywhere, http only on loopback, or a same-origin path (never `//host`). */
export function isSafeSponsorEndpoint(raw: string): boolean {
  if (raw.length === 0 || raw.length > 2048) return false
  if (raw.startsWith("/")) return raw.length > 1 && !raw.startsWith("//") && !/\s/.test(raw)
  return isSafeExternalUrlString(raw)
}

function isSafeExternalUrlString(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === "https:") return true
  if (url.protocol !== "http:") return false
  const host = url.hostname.toLowerCase()
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
}

export function resolveSponsorConfig(env: SponsorEnv | null | undefined): SponsorConfig | null {
  if (!env) return null
  const manifestUrl = trimmed(env.VITE_OLIVIACODE_SPONSOR_MANIFEST_URL)
  const publicKey = trimmed(env.VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY)
  if (!manifestUrl || !publicKey) return null
  if (!isSafeSponsorEndpoint(manifestUrl)) return null
  const der = publicKeyDer(publicKey)
  if (!der || der.length !== 44) return null
  const eventsCandidate = trimmed(env.VITE_OLIVIACODE_SPONSOR_EVENTS_URL)
  const eventsUrl = eventsCandidate && isSafeSponsorEndpoint(eventsCandidate) ? eventsCandidate : null
  return { manifestUrl, publicKey, eventsUrl }
}

export function createSponsorClient(options: SponsorClientOptions): SponsorClient {
  const config = options.config
  const fetcher: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const now = options.now ?? (() => Date.now())
  const random = options.random ?? Math.random
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPONSOR_TIMEOUT_MS
  const refreshAfterMs = options.refreshAfterMs ?? DEFAULT_SPONSOR_REFRESH_MS

  const [manifest, setManifest] = createSignal<SponsorManifestPayload | null>(null)
  let lastValid: { payload: SponsorManifestPayload; fetchedAt: number } | null = null
  let inflight: Promise<SponsorManifestPayload | null> | null = null
  let activeRequest: AbortController | null = null
  let disposed = false
  const selections = new Map<string, { sponsorId: string; selectedAt: number }>()
  const countedImpressions = new Set<string>()

  async function fetchManifest(): Promise<SponsorManifestPayload | null> {
    const controller = typeof AbortController === "function" ? new AbortController() : null
    activeRequest = controller
    const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined
    try {
      const response = await fetcher(config.manifestUrl, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal: controller ? controller.signal : undefined,
      })
      if (!response.ok) return null
      const raw: unknown = await response.json()
      return await verifySponsorManifest(raw, config.publicKey)
    } catch {
      return null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (activeRequest === controller) activeRequest = null
    }
  }

  function load(force = false): Promise<SponsorManifestPayload | null> {
    if (disposed) return Promise.resolve(manifest())
    const cached = manifest()
    if (!force && cached && lastValid && now() - lastValid.fetchedAt < refreshAfterMs) {
      return Promise.resolve(cached)
    }
    if (inflight) return inflight

    const pending = fetchManifest().then((payload) => {
      if (payload) {
        lastValid = { payload, fetchedAt: now() }
        if (!disposed) setManifest(payload)
        return payload
      }
      // Failure keeps the previous same-session manifest, or stays hidden when none exists.
      return manifest()
    })
    inflight = pending
    pending.then(
      () => {
        if (inflight === pending) inflight = null
      },
      () => {
        if (inflight === pending) inflight = null
      },
    )
    return pending
  }

  function select(slot: SponsorSlotName): SponsorSelection | null {
    const payload = manifest()
    if (!payload) return null
    const at = now()
    const active = activeSponsorsForSlot(payload, slot, at)
    if (active.length === 0) {
      selections.delete(slot)
      return null
    }

    const previous = selections.get(slot)
    const kept = previous ? active.find((sponsor) => sponsor.id === previous.sponsorId) : undefined
    if (previous && kept && at - previous.selectedAt < payload.rotation.minIntervalMs) {
      return { slot, sponsor: kept, selectedAt: previous.selectedAt }
    }

    const others = previous ? active.filter((sponsor) => sponsor.id !== previous.sponsorId) : active
    const candidates = others.length > 0 ? others : active
    const picked = pickWeightedSponsor(candidates, random)
    if (!picked) {
      selections.delete(slot)
      return null
    }
    if (previous && kept && picked.id === kept.id) {
      return { slot, sponsor: kept, selectedAt: previous.selectedAt }
    }
    selections.set(slot, { sponsorId: picked.id, selectedAt: at })
    return { slot, sponsor: picked, selectedAt: at }
  }

  function postEvent(payload: SponsorEventPayload): boolean {
    const eventsUrl = config.eventsUrl
    if (!eventsUrl) return false
    try {
      const pending = fetcher(eventsUrl, {
        method: "POST",
        credentials: "omit",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      })
      void Promise.resolve(pending).then(
        () => undefined,
        () => undefined,
      )
      return true
    } catch {
      return false
    }
  }

  function recordImpression(selection: SponsorSelection): boolean {
    const key = `${selection.slot}:${selection.sponsor.id}`
    if (countedImpressions.has(key)) return false
    countedImpressions.add(key)
    return postEvent({
      sponsorId: selection.sponsor.id,
      slot: selection.slot,
      type: "impression",
      count: SPONSOR_EVENT_COUNT,
    })
  }

  function recordClick(selection: SponsorSelection): boolean {
    return postEvent({
      sponsorId: selection.sponsor.id,
      slot: selection.slot,
      type: "click",
      count: SPONSOR_EVENT_COUNT,
    })
  }

  function dispose(): void {
    disposed = true
    activeRequest?.abort()
    activeRequest = null
    inflight = null
  }

  return { config, manifest, load, select, recordImpression, recordClick, dispose }
}

let shared: SponsorClient | null | undefined

export function getSharedSponsorClient(): SponsorClient | null {
  if (shared !== undefined) return shared
  const config = resolveSponsorConfig(import.meta.env)
  shared = config ? createSponsorClient({ config }) : null
  return shared
}

export function resetSharedSponsorClient(): void {
  shared?.dispose()
  shared = undefined
}

export { clampRotationInterval }
