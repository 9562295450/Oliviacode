import { afterEach, describe, expect, test } from "bun:test"
import { canonicalJson } from "../src/canonical"
import {
  buildManifestPayload,
  ensureSigningKey,
  getSigningKeyInfo,
  isSponsorInWindow,
  signSponsorManifest,
  verifySignedPayload,
  verifySponsorManifest,
} from "../src/manifest"
import { GraftStore } from "../src/store"
import type { SignedSponsorManifest } from "../src/types"

const stores: GraftStore[] = []

function fresh(): GraftStore {
  const store = new GraftStore(":memory:")
  stores.push(store)
  return store
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {}
  }
})

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0)

describe("canonical JSON", () => {
  test("sorts object keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    )
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]")
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
    expect(canonicalJson([1, undefined])).toBe("[1,null]")
    expect(canonicalJson(null)).toBe("null")
    expect(canonicalJson("x")).toBe('"x"')
    expect(canonicalJson(5)).toBe("5")
  })
})

describe("signing keys", () => {
  test("ensureSigningKey is stable and emits an SPKI public key", () => {
    const store = fresh()
    const first = ensureSigningKey(store)
    const second = getSigningKeyInfo(store)
    expect(second).toEqual(first)
    expect(first.keyId).toMatch(/^ed25519-[0-9a-f]{16}$/)
    expect(first.publicKeyPem).toContain("-----BEGIN PUBLIC KEY-----")
    const der = Buffer.from(first.publicKeySpkiBase64, "base64")
    expect(der.length).toBe(44)
    expect(first.keyId).toBe(`ed25519-${require("node:crypto").createHash("sha256").update(der).digest("hex").slice(0, 16)}`)
  })

  test("keys are persisted per ledger", () => {
    const a = fresh()
    const b = fresh()
    expect(ensureSigningKey(a).keyId).not.toBe(ensureSigningKey(b).keyId)
  })
})

describe("sponsor manifest", () => {
  test("signs active sponsors in-window and verifies with the pinned public key", () => {
    const store = fresh()
    store.upsertSponsor(
      {
        id: "acme",
        slot: "sidebar",
        title: "Acme Dev Tools",
        body: "Fast builds for teams",
        imageUrl: "https://acme.example/logo.png",
        clickUrl: "https://acme.example/oliviacode",
        weight: 2,
        startsAt: NOW - 1000,
        endsAt: NOW + 1000,
      },
      NOW - 1000,
    )
    store.upsertSponsor(
      {
        id: "zeta",
        slot: "footer",
        title: "Zeta",
        body: "Ship it",
        clickUrl: "https://zeta.example/",
        weight: 1,
      },
      NOW - 1000,
    )
    const keys = ensureSigningKey(store)
    const manifest = signSponsorManifest(store, { now: NOW })
    expect(manifest.algorithm).toBe("ed25519")
    expect(manifest.keyId).toBe(keys.keyId)
    expect(manifest.payload.version).toBe(1)
    expect(manifest.payload.generatedAt).toBe(new Date(NOW).toISOString())
    expect(manifest.payload.rotation).toEqual({ minIntervalMs: 600_000, oneAtATime: true })
    expect(Object.keys(manifest.payload.slots)).toEqual(["footer", "sidebar"])
    expect(manifest.payload.slots.sidebar[0]).toEqual({
      id: "acme",
      label: "Sponsored",
      title: "Acme Dev Tools",
      body: "Fast builds for teams",
      image: "https://acme.example/logo.png",
      click: "https://acme.example/oliviacode",
      weight: 2,
      startsAt: new Date(NOW - 1000).toISOString(),
      endsAt: new Date(NOW + 1000).toISOString(),
    })
    expect(manifest.payload.slots.footer[0].image).toBeUndefined()
    expect(manifest.payload.slots.footer[0].startsAt).toBeUndefined()

    expect(verifySponsorManifest(manifest, keys.publicKeySpkiBase64)).toBe(true)
    expect(verifySponsorManifest(manifest, keys.publicKeyPem)).toBe(true)
    expect(verifySignedPayload(manifest.payload, manifest.signature, keys.publicKeySpkiBase64)).toBe(true)

    const tampered = JSON.parse(JSON.stringify(manifest)) as SignedSponsorManifest
    tampered.payload.slots.sidebar[0].title = "Tampered"
    expect(verifySponsorManifest(tampered, keys.publicKeySpkiBase64)).toBe(false)

    const other = fresh()
    const otherKey = ensureSigningKey(other)
    expect(verifySponsorManifest(manifest, otherKey.publicKeySpkiBase64)).toBe(false)

    const badAlg = { ...manifest, algorithm: "rsa" }
    expect(verifySponsorManifest(badAlg, keys.publicKeySpkiBase64)).toBe(false)
    expect(verifySponsorManifest(null, keys.publicKeySpkiBase64)).toBe(false)
    expect(verifySponsorManifest({ ...manifest, signature: "AAAA" }, keys.publicKeySpkiBase64)).toBe(false)
    expect(verifySignedPayload(manifest.payload, manifest.signature, "not-a-key")).toBe(false)
  })

  test("excludes inactive, future and expired sponsors and sorts by weight then id", () => {
    const store = fresh()
    store.upsertSponsor(
      { id: "inactive", slot: "sidebar", title: "A", body: "B", clickUrl: "https://a.example", active: false },
      0,
    )
    store.upsertSponsor(
      { id: "future", slot: "sidebar", title: "A", body: "B", clickUrl: "https://a.example", startsAt: NOW + 1 },
      0,
    )
    store.upsertSponsor(
      { id: "expired", slot: "sidebar", title: "A", body: "B", clickUrl: "https://a.example", endsAt: NOW },
      0,
    )
    store.upsertSponsor(
      { id: "light", slot: "sidebar", title: "Light", body: "B", clickUrl: "https://a.example", weight: 1 },
      0,
    )
    store.upsertSponsor(
      { id: "heavy-b", slot: "sidebar", title: "Heavy B", body: "B", clickUrl: "https://a.example", weight: 5 },
      0,
    )
    store.upsertSponsor(
      { id: "heavy-a", slot: "sidebar", title: "Heavy A", body: "B", clickUrl: "https://a.example", weight: 5 },
      0,
    )
    const payload = buildManifestPayload(store.listSponsors(true), NOW, NaN)
    expect(payload.slots.sidebar.map((s) => s.id)).toEqual(["heavy-a", "heavy-b", "light"])
    expect(payload.rotation.minIntervalMs).toBe(600_000)

    const sponsor = store.getSponsor("future")!
    expect(isSponsorInWindow(sponsor, NOW)).toBe(false)
    expect(isSponsorInWindow(sponsor, NOW + 1)).toBe(true)
    expect(isSponsorInWindow(store.getSponsor("expired")!, NOW)).toBe(false)
    expect(isSponsorInWindow(store.getSponsor("inactive")!, NOW)).toBe(false)
  })

  test("clamps rotation interval and yields empty slots when there are no sponsors", () => {
    const store = fresh()
    expect(buildManifestPayload([], NOW, 1).rotation.minIntervalMs).toBe(60_000)
    expect(buildManifestPayload([], NOW, 10 * 24 * 60 * 60 * 1000).rotation.minIntervalMs).toBe(86_400_000)
    const manifest = signSponsorManifest(store, { now: NOW, minIntervalMs: 120_000 })
    expect(manifest.payload.slots).toEqual({})
    expect(manifest.payload.rotation.minIntervalMs).toBe(120_000)
    expect(verifySponsorManifest(manifest, ensureSigningKey(store).publicKeySpkiBase64)).toBe(true)
  })
})
