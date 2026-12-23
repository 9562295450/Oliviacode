// GRAFT sponsor manifest contract. Mirrors services/graft/src/types.ts, manifest.ts
// and store.ts: Ed25519 signature over canonical JSON, safe-URL rules, sponsor window
// filtering and weighted one-card selection.

import { canonicalJson } from "./canonical"

export const MANIFEST_VERSION = 1 as const
export const SPONSOR_LABEL = "Sponsored" as const
export const SPONSOR_SLOT_NAMES = ["sidebar", "egress-wait"] as const
export const SPONSOR_SLOT_NAME = SPONSOR_SLOT_NAMES[0]
export const SPONSOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const SPONSOR_SLOT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i
export const MAX_EXTERNAL_URL_LENGTH = 2048
export const MAX_SPONSOR_TITLE_LENGTH = 120
export const MAX_SPONSOR_BODY_LENGTH = 400
export const MAX_SPONSORS_PER_SLOT = 64
export const MIN_ROTATION_INTERVAL_MS = 60_000
export const MAX_ROTATION_INTERVAL_MS = 24 * 60 * 60 * 1000

export type SponsorSlotName = (typeof SPONSOR_SLOT_NAMES)[number]

export interface ManifestSponsor {
  id: string
  label: typeof SPONSOR_LABEL
  title: string
  body: string
  image?: string
  click: string
  weight: number
  startsAt?: string
  endsAt?: string
}

export interface SponsorManifestPayload {
  version: typeof MANIFEST_VERSION
  generatedAt: string
  rotation: {
    minIntervalMs: number
    oneAtATime: true
  }
  slots: Record<string, ManifestSponsor[]>
}

export type SponsorEventType = "impression" | "click"

export interface SponsorEventPayload {
  sponsorId: string
  slot: string
  type: SponsorEventType
  count: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function isSafeExternalUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_EXTERNAL_URL_LENGTH) return false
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

export function clampRotationInterval(value: number): number {
  const raw = Number.isFinite(value) ? Math.trunc(value) : MIN_ROTATION_INTERVAL_MS
  return Math.min(Math.max(raw, MIN_ROTATION_INTERVAL_MS), MAX_ROTATION_INTERVAL_MS)
}

export function decodeBase64(input: string): Uint8Array | null {
  const compact = input.replace(/\s+/g, "")
  if (compact.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null
  const unpadded = compact.replace(/=+$/, "")
  if (unpadded.length % 4 === 1) return null
  const padded = unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer as ArrayBuffer
}

export function publicKeyDer(publicKey: string): Uint8Array | null {
  const trimmed = publicKey.trim()
  if (trimmed.length === 0 || trimmed.length > 4096) return null
  const pem = /-----BEGIN PUBLIC KEY-----([\s\S]*?)-----END PUBLIC KEY-----/.exec(trimmed)
  if (pem) {
    const before = trimmed.slice(0, pem.index).trim()
    const after = trimmed.slice(pem.index + pem[0].length).trim()
    if (before.length > 0 || after.length > 0) return null
    return decodeBase64(pem[1])
  }
  if (trimmed.includes("-----")) return null
  return decodeBase64(trimmed)
}

const keyCache = new Map<string, Promise<CryptoKey | null>>()

async function loadVerifyKey(publicKey: string): Promise<CryptoKey | null> {
  const der = publicKeyDer(publicKey)
  if (!der || der.length !== 44) return null
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  try {
    return await subtle.importKey("spki", toArrayBuffer(der), { name: "Ed25519" }, false, ["verify"])
  } catch {
    return null
  }
}

function verifyKey(publicKey: string): Promise<CryptoKey | null> {
  const existing = keyCache.get(publicKey)
  if (existing) return existing
  const pending = loadVerifyKey(publicKey).then((key) => {
    if (!key) keyCache.delete(publicKey)
    return key
  })
  keyCache.set(publicKey, pending)
  return pending
}

function parseManifestSponsor(raw: unknown): ManifestSponsor | null {
  if (!isRecord(raw)) return null
  const { id, label, title, body, click, image, weight, startsAt, endsAt } = raw
  if (typeof id !== "string" || !SPONSOR_ID_RE.test(id)) return null
  if (label !== SPONSOR_LABEL) return null
  if (typeof title !== "string") return null
  const cleanTitle = title.trim()
  if (cleanTitle.length === 0 || cleanTitle.length > MAX_SPONSOR_TITLE_LENGTH) return null
  if (typeof body !== "string") return null
  const cleanBody = body.trim()
  if (cleanBody.length === 0 || cleanBody.length > MAX_SPONSOR_BODY_LENGTH) return null
  if (typeof click !== "string") return null
  const cleanClick = click.trim()
  if (!isSafeExternalUrl(cleanClick)) return null
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0.01 || weight > 100) return null

  const sponsor: ManifestSponsor = {
    id,
    label: SPONSOR_LABEL,
    title: cleanTitle,
    body: cleanBody,
    click: cleanClick,
    weight,
  }

  if (typeof image === "string") {
    const cleanImage = image.trim()
    if (cleanImage.length > 0 && isSafeExternalUrl(cleanImage)) sponsor.image = cleanImage
  }
  if (startsAt !== undefined) {
    if (typeof startsAt !== "string" || !Number.isFinite(Date.parse(startsAt))) return null
    sponsor.startsAt = startsAt
  }
  if (endsAt !== undefined) {
    if (typeof endsAt !== "string" || !Number.isFinite(Date.parse(endsAt))) return null
    sponsor.endsAt = endsAt
  }
  if (
    sponsor.startsAt !== undefined &&
    sponsor.endsAt !== undefined &&
    Date.parse(sponsor.endsAt) <= Date.parse(sponsor.startsAt)
  ) {
    return null
  }
  return sponsor
}

export function parseSponsorManifestPayload(payload: unknown): SponsorManifestPayload | null {
  if (!isRecord(payload)) return null
  if (payload.version !== MANIFEST_VERSION) return null
  if (typeof payload.generatedAt !== "string" || !Number.isFinite(Date.parse(payload.generatedAt))) return null
  if (!isRecord(payload.rotation)) return null
  if (payload.rotation.oneAtATime !== true) return null
  const rawInterval = payload.rotation.minIntervalMs
  if (typeof rawInterval !== "number" || !Number.isFinite(rawInterval)) return null
  const minIntervalMs = clampRotationInterval(rawInterval)
  if (!isRecord(payload.slots)) return null
  const rawSlots = payload.slots

  const slots: Record<string, ManifestSponsor[]> = {}
  for (const slot of Object.keys(rawSlots).sort()) {
    if (!SPONSOR_SLOT_RE.test(slot)) return null
    const entries = rawSlots[slot]
    if (!Array.isArray(entries)) return null
    const sponsors: ManifestSponsor[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      if (sponsors.length >= MAX_SPONSORS_PER_SLOT) break
      const sponsor = parseManifestSponsor(entry)
      if (!sponsor || seen.has(sponsor.id)) continue
      seen.add(sponsor.id)
      sponsors.push(sponsor)
    }
    slots[slot] = sponsors
  }

  return {
    version: MANIFEST_VERSION,
    generatedAt: payload.generatedAt,
    rotation: { minIntervalMs, oneAtATime: true },
    slots,
  }
}

export async function verifySponsorManifest(
  manifest: unknown,
  publicKey: string,
): Promise<SponsorManifestPayload | null> {
  if (!isRecord(manifest)) return null
  if (manifest.algorithm !== "ed25519") return null
  if (typeof manifest.keyId !== "string" || manifest.keyId.length === 0 || manifest.keyId.length > 128) return null
  if (typeof manifest.signature !== "string") return null
  const payload = manifest.payload
  if (!isRecord(payload)) return null
  const signature = decodeBase64(manifest.signature)
  if (!signature || signature.length !== 64) return null
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  const key = await verifyKey(publicKey)
  if (!key) return null

  const encoded = new TextEncoder().encode(canonicalJson(payload))
  let valid = false
  try {
    valid = await subtle.verify({ name: "Ed25519" }, key, toArrayBuffer(signature), toArrayBuffer(encoded))
  } catch {
    return null
  }
  if (!valid) return null
  return parseSponsorManifestPayload(payload)
}

export function isSponsorActive(sponsor: ManifestSponsor, now: number): boolean {
  if (sponsor.startsAt !== undefined) {
    const start = Date.parse(sponsor.startsAt)
    if (!Number.isFinite(start) || start > now) return false
  }
  if (sponsor.endsAt !== undefined) {
    const end = Date.parse(sponsor.endsAt)
    if (!Number.isFinite(end) || end <= now) return false
  }
  return true
}

export function activeSponsorsForSlot(
  payload: SponsorManifestPayload,
  slot: string,
  now: number,
): ManifestSponsor[] {
  const entries = payload.slots[slot] ?? []
  return entries.filter((sponsor) => isSponsorActive(sponsor, now))
}

export function pickWeightedSponsor(
  candidates: readonly ManifestSponsor[],
  random: () => number = Math.random,
): ManifestSponsor | null {
  if (candidates.length === 0) return null
  let total = 0
  for (const sponsor of candidates) {
    if (Number.isFinite(sponsor.weight) && sponsor.weight > 0) total += sponsor.weight
  }
  if (total <= 0) return candidates[0] ?? null

  const sample = random()
  const unit = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON) : 0
  const roll = unit * total
  let running = 0
  for (const sponsor of candidates) {
    if (!Number.isFinite(sponsor.weight) || sponsor.weight <= 0) continue
    running += sponsor.weight
    if (roll < running) return sponsor
  }
  return candidates[candidates.length - 1] ?? null
}
