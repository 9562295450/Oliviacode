// Ed25519 signing for the sponsor manifest. Keys live in the ledger's meta table so a
// restored backup keeps serving manifests the desktop app still trusts. The public key
// (SPKI base64 or PEM) is pinned in the app build as VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto"
import { canonicalJson } from "./canonical"
import type { GraftStore } from "./store"
import {
  DEFAULT_ROTATION_INTERVAL_MS,
  MANIFEST_VERSION,
  SPONSOR_LABEL,
  type ManifestSponsor,
  type SignedSponsorManifest,
  type Sponsor,
  type SponsorManifestPayload,
} from "./types"

const META_PRIVATE = "signing_private_key"
const META_PUBLIC = "signing_public_key"
const META_PUBLIC_SPKI = "signing_public_key_spki"
const META_KEY_ID = "signing_key_id"

export interface SigningKeyInfo {
  keyId: string
  publicKeyPem: string
  publicKeySpkiBase64: string
}

function computeKeyId(spkiBase64: string): string {
  return `ed25519-${createHash("sha256").update(Buffer.from(spkiBase64, "base64")).digest("hex").slice(0, 16)}`
}

export function ensureSigningKey(store: GraftStore): SigningKeyInfo {
  const existingPem = store.getMeta(META_PUBLIC)
  const existingSpki = store.getMeta(META_PUBLIC_SPKI)
  const existingId = store.getMeta(META_KEY_ID)
  const existingPrivate = store.getMeta(META_PRIVATE)
  if (existingPem && existingSpki && existingId && existingPrivate) {
    return { keyId: existingId, publicKeyPem: existingPem, publicKeySpkiBase64: existingSpki }
  }

  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  })
  const spkiDer = createPublicKey(pair.publicKey).export({ type: "spki", format: "der" })
  const spkiBase64 = Buffer.from(spkiDer).toString("base64")
  const keyId = computeKeyId(spkiBase64)
  store.setMeta(META_PRIVATE, String(pair.privateKey))
  store.setMeta(META_PUBLIC, String(pair.publicKey))
  store.setMeta(META_PUBLIC_SPKI, spkiBase64)
  store.setMeta(META_KEY_ID, keyId)
  return { keyId, publicKeyPem: String(pair.publicKey), publicKeySpkiBase64: spkiBase64 }
}

export function getSigningKeyInfo(store: GraftStore): SigningKeyInfo {
  return ensureSigningKey(store)
}

export function isSponsorInWindow(sponsor: Sponsor, now: number): boolean {
  if (!sponsor.active) return false
  if (sponsor.startsAt !== null && sponsor.startsAt > now) return false
  if (sponsor.endsAt !== null && sponsor.endsAt <= now) return false
  return true
}

function toManifestSponsor(sponsor: Sponsor): ManifestSponsor {
  const out: ManifestSponsor = {
    id: sponsor.id,
    label: SPONSOR_LABEL,
    title: sponsor.title,
    body: sponsor.body,
    click: sponsor.clickUrl,
    weight: sponsor.weight,
  }
  if (sponsor.imageUrl) out.image = sponsor.imageUrl
  if (sponsor.startsAt !== null) out.startsAt = new Date(sponsor.startsAt).toISOString()
  if (sponsor.endsAt !== null) out.endsAt = new Date(sponsor.endsAt).toISOString()
  return out
}

function clampRotationInterval(value: number | undefined): number {
  const raw = value === undefined || !Number.isFinite(value) ? DEFAULT_ROTATION_INTERVAL_MS : Math.trunc(value)
  return Math.min(Math.max(raw, 60_000), 24 * 60 * 60 * 1000)
}

export function buildManifestPayload(
  sponsors: Sponsor[],
  now = Date.now(),
  minIntervalMs = DEFAULT_ROTATION_INTERVAL_MS,
): SponsorManifestPayload {
  const slots: Record<string, ManifestSponsor[]> = {}
  const active = sponsors
    .filter((sponsor) => isSponsorInWindow(sponsor, now))
    .sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const sponsor of active) {
    const list = slots[sponsor.slot] ?? []
    list.push(toManifestSponsor(sponsor))
    slots[sponsor.slot] = list
  }
  const sortedSlots: Record<string, ManifestSponsor[]> = {}
  for (const key of Object.keys(slots).sort()) sortedSlots[key] = slots[key]

  return {
    version: MANIFEST_VERSION,
    generatedAt: new Date(now).toISOString(),
    rotation: { minIntervalMs: clampRotationInterval(minIntervalMs), oneAtATime: true },
    slots: sortedSlots,
  }
}

export function signSponsorManifest(
  store: GraftStore,
  opts: { now?: number; minIntervalMs?: number } = {},
): SignedSponsorManifest {
  const keys = ensureSigningKey(store)
  const payload = buildManifestPayload(store.listSponsors(true), opts.now ?? Date.now(), opts.minIntervalMs)
  const privateKey = createPrivateKey(store.getMeta(META_PRIVATE)!)
  const signature = sign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64")
  return {
    payload,
    algorithm: "ed25519",
    keyId: keys.keyId,
    signature,
  }
}

function loadPublicKey(publicKey: string): KeyObject | null {
  const trimmed = publicKey.trim()
  if (trimmed.length === 0) return null
  try {
    if (trimmed.includes("BEGIN PUBLIC KEY")) {
      return createPublicKey(trimmed)
    }
    return createPublicKey({ key: Buffer.from(trimmed, "base64"), format: "der", type: "spki" })
  } catch {
    return null
  }
}

export function verifySignedPayload(payload: unknown, signatureBase64: string, publicKey: string): boolean {
  const key = loadPublicKey(publicKey)
  if (!key) return false
  try {
    const signature = Buffer.from(signatureBase64, "base64")
    if (signature.length !== 64) return false
    return verify(null, Buffer.from(canonicalJson(payload), "utf8"), key, signature)
  } catch {
    return false
  }
}

export function verifySponsorManifest(manifest: unknown, publicKey: string): manifest is SignedSponsorManifest {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return false
  const record = manifest as Record<string, unknown>
  if (record.algorithm !== "ed25519") return false
  if (typeof record.signature !== "string" || typeof record.keyId !== "string") return false
  if (record.payload === null || typeof record.payload !== "object") return false
  return verifySignedPayload(record.payload, record.signature, publicKey)
}
