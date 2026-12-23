import { beforeEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { canonicalJson } from "./canonical"
import {
  MAX_ROTATION_INTERVAL_MS,
  MIN_ROTATION_INTERVAL_MS,
  SPONSOR_LABEL,
  activeSponsorsForSlot,
  clampRotationInterval,
  decodeBase64,
  isSafeExternalUrl,
  isSponsorActive,
  parseSponsorManifestPayload,
  pickWeightedSponsor,
  publicKeyDer,
  verifySponsorManifest,
  type ManifestSponsor,
  type SponsorManifestPayload,
} from "./manifest"
import { createSponsorClient, isSafeSponsorEndpoint, resolveSponsorConfig } from "./client"
import {
  SPONSOR_HIDDEN_STORAGE_KEY,
  readSponsorsHidden,
  refreshSponsorsHidden,
  setSponsorsHidden,
  sponsorsHidden,
} from "./preferences"

function makeKeyPair() {
  const pair = generateKeyPairSync("ed25519")
  const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64")
  const pem = pair.publicKey.export({ type: "spki", format: "pem" }).toString()
  return { pair, spki, pem }
}

function sponsor(overrides: Record<string, unknown> = {}) {
  return {
    id: "acme",
    label: SPONSOR_LABEL,
    title: "Acme Dev Tools",
    body: "Fast CI for small teams.",
    click: "https://acme.example.com/?utm_source=oliviacode",
    weight: 1,
    ...overrides,
  }
}

function rawPayload(slots: Record<string, unknown[]> = { sidebar: [sponsor()] }, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    generatedAt: "2026-01-01T00:00:00.000Z",
    rotation: { minIntervalMs: 60_000, oneAtATime: true },
    slots,
    ...overrides,
  }
}

function signEnvelope(payload: unknown, privateKey: KeyObject | string, overrides: Record<string, unknown> = {}) {
  const signature = sign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64")
  return { payload, algorithm: "ed25519", keyId: "ed25519-test", signature, ...overrides }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("canonicalJson", () => {
  test("sorts object keys, preserves array order, and maps array holes to null", () => {
    const value = {
      b: 1,
      a: { d: [1, undefined, { z: true, y: null }], c: "x" },
      skip: undefined,
    }
    expect(canonicalJson(value)).toBe('{"a":{"c":"x","d":[1,null,{"y":null,"z":true}]},"b":1}')
  })

  test("matches the GRAFT canonical fixture byte for byte", () => {
    const payload = {
      version: 1,
      generatedAt: "2026-01-01T00:00:00.000Z",
      rotation: { minIntervalMs: 60000, oneAtATime: true },
      slots: {
        "egress-wait": [],
        sidebar: [
          {
            id: "acme",
            label: "Sponsored",
            title: "Acme",
            body: "Body",
            click: "https://acme.example.com",
            weight: 1,
          },
        ],
      },
    }
    expect(canonicalJson(payload)).toBe(
      '{"generatedAt":"2026-01-01T00:00:00.000Z","rotation":{"minIntervalMs":60000,"oneAtATime":true},"slots":{"egress-wait":[],"sidebar":[{"body":"Body","click":"https://acme.example.com","id":"acme","label":"Sponsored","title":"Acme","weight":1}]},"version":1}',
    )
  })

  test("handles top-level primitives", () => {
    expect(canonicalJson(null)).toBe("null")
    expect(canonicalJson("x")).toBe('"x"')
    expect(canonicalJson(42)).toBe("42")
    expect(canonicalJson(true)).toBe("true")
  })
})

describe("url and key helpers", () => {
  test("allows https anywhere and http only on loopback", () => {
    expect(isSafeExternalUrl("https://example.com/path")).toBe(true)
    expect(isSafeExternalUrl("http://localhost:8080")).toBe(true)
    expect(isSafeExternalUrl("http://127.0.0.1:8080/x")).toBe(true)
    expect(isSafeExternalUrl("http://[::1]:3000")).toBe(true)
    expect(isSafeExternalUrl("http://example.com")).toBe(false)
    expect(isSafeExternalUrl("http://10.0.0.1")).toBe(false)
  })

  test("rejects unsafe schemes, userinfo, empty, and overlong urls", () => {
    expect(isSafeExternalUrl("")).toBe(false)
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeExternalUrl("data:text/html,x")).toBe(false)
    expect(isSafeExternalUrl("https://user:pass@example.com")).toBe(false)
    expect(isSafeExternalUrl(`https://example.com/${"a".repeat(2049)}`)).toBe(false)
    expect(isSafeExternalUrl(42)).toBe(false)
  })

  test("decodes padded and unpadded base64 and rejects malformed input", () => {
    expect(decodeBase64("aGVsbG8=")).toEqual(new Uint8Array([104, 101, 108, 108, 111]))
    expect(decodeBase64("aGVsbG8")).toEqual(new Uint8Array([104, 101, 108, 108, 111]))
    expect(decodeBase64("")).toBeNull()
    expect(decodeBase64("a")).toBeNull()
    expect(decodeBase64("!!!!")).toBeNull()
  })

  test("parses base64 and PEM SPKI keys and rejects garbage", () => {
    const { spki, pem } = makeKeyPair()
    expect(publicKeyDer(spki)).toEqual(new Uint8Array(Buffer.from(spki, "base64")))
    expect(publicKeyDer(pem)).toEqual(new Uint8Array(Buffer.from(spki, "base64")))
    expect(publicKeyDer("not a key")).toHaveLength(5)
    expect(publicKeyDer("not a key!")).toBeNull()
    expect(publicKeyDer("-----BEGIN PUBLIC KEY-----\n!!!\n-----END PUBLIC KEY-----")).toBeNull()
    expect(publicKeyDer(`junk ${pem}`)).toBeNull()
  })

  test("validates manifest and event endpoints", () => {
    expect(isSafeSponsorEndpoint("https://graft.example.com/v1/sponsors/manifest")).toBe(true)
    expect(isSafeSponsorEndpoint("/v1/sponsors/manifest")).toBe(true)
    expect(isSafeSponsorEndpoint("//evil.example.com/x")).toBe(false)
    expect(isSafeSponsorEndpoint("/bad path")).toBe(false)
    expect(isSafeSponsorEndpoint("http://example.com/v1")).toBe(false)
    expect(isSafeSponsorEndpoint("")).toBe(false)
  })
})

describe("verifySponsorManifest", () => {
  test("verifies a signed manifest with base64 SPKI and PEM public keys", async () => {
    const { pair, spki, pem } = makeKeyPair()
    const payload = rawPayload()
    const envelope = signEnvelope(payload, pair.privateKey)

    const fromBase64 = await verifySponsorManifest(envelope, spki)
    expect(fromBase64?.version).toBe(1)
    expect(fromBase64?.slots.sidebar[0]?.id).toBe("acme")

    const fromPem = await verifySponsorManifest(envelope, pem)
    expect(fromPem?.slots.sidebar[0]?.id).toBe("acme")
  })

  test("rejects a wrong key, tampered payload, and tampered signature", async () => {
    const a = makeKeyPair()
    const b = makeKeyPair()
    const payload = rawPayload()
    const envelope = signEnvelope(payload, a.pair.privateKey)

    expect(await verifySponsorManifest(envelope, b.spki)).toBeNull()

    const tamperedPayload = structuredClone(payload)
    ;(tamperedPayload.slots.sidebar[0] as Record<string, unknown>).title = "Tampered"
    expect(await verifySponsorManifest({ ...envelope, payload: tamperedPayload }, a.spki)).toBeNull()

    const badSignature = Buffer.from(envelope.signature, "base64")
    badSignature[0] = badSignature[0]! ^ 0xff
    expect(
      await verifySponsorManifest({ ...envelope, signature: badSignature.toString("base64") }, a.spki),
    ).toBeNull()
  })

  test("rejects wrong algorithm, keyId, signature shape, and bad key", async () => {
    const { pair, spki } = makeKeyPair()
    const payload = rawPayload()
    const envelope = signEnvelope(payload, pair.privateKey)

    expect(await verifySponsorManifest({ ...envelope, algorithm: "rsa" }, spki)).toBeNull()
    expect(await verifySponsorManifest({ ...envelope, keyId: "" }, spki)).toBeNull()
    expect(await verifySponsorManifest({ ...envelope, signature: "AAAA" }, spki)).toBeNull()
    expect(await verifySponsorManifest(envelope, "invalid")).toBeNull()
    expect(await verifySponsorManifest(null, spki)).toBeNull()
  })
})

describe("parseSponsorManifestPayload", () => {
  test("drops malformed sponsors and duplicate ids while keeping valid ones", () => {
    const parsed = parseSponsorManifestPayload(
      rawPayload({
        sidebar: [
          sponsor({ id: "good-one" }),
          sponsor({ id: "Bad ID" }),
          sponsor({ label: "Not Sponsored", id: "wrong-label" }),
          sponsor({ title: "" }),
          sponsor({ title: "x".repeat(121) }),
          sponsor({ body: "" }),
          sponsor({ body: "x".repeat(401) }),
          sponsor({ click: "http://example.com" }),
          sponsor({ weight: 0 }),
          sponsor({ weight: 101 }),
          sponsor({ id: "good-one", title: "Duplicate" }),
          sponsor({ id: "good-two", startsAt: "not-a-date" }),
          sponsor({ id: "good-three", startsAt: "2026-02-01T00:00:00.000Z", endsAt: "2026-01-01T00:00:00.000Z" }),
          sponsor({ id: "good-four", image: "javascript:alert(1)" }),
        ],
      }),
    )

    expect(parsed).not.toBeNull()
    expect(parsed!.slots.sidebar.map((entry) => entry.id)).toEqual(["good-one", "good-four"])
    expect(parsed!.slots.sidebar[0]?.title).toBe("Acme Dev Tools")
    expect(parsed!.slots.sidebar[1]?.image).toBeUndefined()
  })

  test("clamps rotation and rejects malformed envelope fields", () => {
    const fast = parseSponsorManifestPayload(
      rawPayload(undefined, { rotation: { minIntervalMs: 10, oneAtATime: true } }),
    )
    expect(fast?.rotation.minIntervalMs).toBe(MIN_ROTATION_INTERVAL_MS)

    const slow = parseSponsorManifestPayload(
      rawPayload(undefined, { rotation: { minIntervalMs: MAX_ROTATION_INTERVAL_MS * 4, oneAtATime: true } }),
    )
    expect(slow?.rotation.minIntervalMs).toBe(MAX_ROTATION_INTERVAL_MS)

    expect(clampRotationInterval(Number.NaN)).toBe(MIN_ROTATION_INTERVAL_MS)
    expect(clampRotationInterval(Number.POSITIVE_INFINITY)).toBe(MIN_ROTATION_INTERVAL_MS)

    expect(parseSponsorManifestPayload(rawPayload(undefined, { version: 2 }))).toBeNull()
    expect(
      parseSponsorManifestPayload(rawPayload(undefined, { rotation: { minIntervalMs: 60_000, oneAtATime: false } })),
    ).toBeNull()
    expect(parseSponsorManifestPayload(rawPayload(undefined, { generatedAt: "nope" }))).toBeNull()
    expect(parseSponsorManifestPayload(rawPayload({ "bad slot": [] }))).toBeNull()
    expect(parseSponsorManifestPayload(rawPayload(undefined, { rotation: { minIntervalMs: "x", oneAtATime: true } }))).toBeNull()
  })

  test("caps entries per slot at the manifest limit", () => {
    const entries = Array.from({ length: 80 }, (_, index) =>
      sponsor({ id: `s${index}`, click: `https://example.com/${index}` }),
    )
    const parsed = parseSponsorManifestPayload(rawPayload({ sidebar: entries }))
    expect(parsed!.slots.sidebar).toHaveLength(64)
  })
})

describe("active window and weighted selection", () => {
  const base: ManifestSponsor = {
    id: "acme",
    label: SPONSOR_LABEL,
    title: "Acme",
    body: "Body",
    click: "https://acme.example.com",
    weight: 1,
  }

  test("filters by startsAt and endsAt boundaries", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z")
    const scheduled: ManifestSponsor = { ...base, startsAt: "2026-01-02T00:00:00.000Z" }
    const ended: ManifestSponsor = { ...base, endsAt: "2026-01-01T00:00:00.000Z" }
    const live: ManifestSponsor = {
      ...base,
      startsAt: "2025-12-31T00:00:00.000Z",
      endsAt: "2026-01-02T00:00:00.000Z",
    }
    expect(isSponsorActive(scheduled, now)).toBe(false)
    expect(isSponsorActive(ended, now)).toBe(false)
    expect(isSponsorActive(live, now)).toBe(true)

    const payload = rawPayload({
      sidebar: [
        sponsor({ id: "scheduled", startsAt: "2026-01-02T00:00:00.000Z" }),
        sponsor({ id: "live", startsAt: "2025-12-31T00:00:00.000Z", endsAt: "2026-01-02T00:00:00.000Z" }),
      ],
    }) as SponsorManifestPayload
    const parsed = parseSponsorManifestPayload(payload)!
    expect(activeSponsorsForSlot(parsed, "sidebar", now).map((entry) => entry.id)).toEqual(["live"])
    expect(activeSponsorsForSlot(parsed, "egress-wait", now)).toEqual([])
  })

  test("picks weighted candidates deterministically across the unit interval", () => {
    const a: ManifestSponsor = { ...base, id: "a", weight: 1 }
    const b: ManifestSponsor = { ...base, id: "b", weight: 3 }
    expect(pickWeightedSponsor([], () => 0)).toBeNull()
    expect(pickWeightedSponsor([a, b], () => 0)?.id).toBe("a")
    expect(pickWeightedSponsor([a, b], () => 0.249)?.id).toBe("a")
    expect(pickWeightedSponsor([a, b], () => 0.25)?.id).toBe("b")
    expect(pickWeightedSponsor([a, b], () => 0.999)?.id).toBe("b")
    expect(pickWeightedSponsor([a, b], () => 1)?.id).toBe("b")
    expect(pickWeightedSponsor([a, b], () => -1)?.id).toBe("a")
    expect(pickWeightedSponsor([a, b], () => Number.NaN)?.id).toBe("a")
  })

  test("falls back to the first candidate when all weights are unusable", () => {
    const a: ManifestSponsor = { ...base, id: "a", weight: 0 }
    const b: ManifestSponsor = { ...base, id: "b", weight: -1 }
    expect(pickWeightedSponsor([a, b], () => 0.5)?.id).toBe("a")
  })
})

describe("sponsor preference", () => {
  beforeEach(() => {
    localStorage.clear()
    refreshSponsorsHidden()
  })

  test("defaults to visible and persists the hidden flag locally", () => {
    expect(readSponsorsHidden()).toBe(false)
    expect(sponsorsHidden()).toBe(false)

    setSponsorsHidden(true)
    expect(sponsorsHidden()).toBe(true)
    expect(localStorage.getItem(SPONSOR_HIDDEN_STORAGE_KEY)).toBe("1")

    refreshSponsorsHidden()
    expect(sponsorsHidden()).toBe(true)

    setSponsorsHidden(false)
    expect(sponsorsHidden()).toBe(false)
    expect(localStorage.getItem(SPONSOR_HIDDEN_STORAGE_KEY)).toBeNull()
  })

  test("reads an existing hidden flag from storage", () => {
    localStorage.setItem(SPONSOR_HIDDEN_STORAGE_KEY, "1")
    refreshSponsorsHidden()
    expect(sponsorsHidden()).toBe(true)
  })
})

describe("resolveSponsorConfig", () => {
  const { spki, pem } = makeKeyPair()

  test("returns null when required values are absent or unsafe", () => {
    expect(resolveSponsorConfig(null)).toBeNull()
    expect(resolveSponsorConfig({})).toBeNull()
    expect(
      resolveSponsorConfig({
        VITE_OLIVIACODE_SPONSOR_MANIFEST_URL: "http://example.com/manifest",
        VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY: spki,
      }),
    ).toBeNull()
    expect(
      resolveSponsorConfig({
        VITE_OLIVIACODE_SPONSOR_MANIFEST_URL: "https://graft.example.com/v1/sponsors/manifest",
        VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY: "not-a-key",
      }),
    ).toBeNull()
  })

  test("accepts base64 or PEM keys and disables only invalid events endpoints", () => {
    expect(
      resolveSponsorConfig({
        VITE_OLIVIACODE_SPONSOR_MANIFEST_URL: "https://graft.example.com/v1/sponsors/manifest",
        VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY: pem,
        VITE_OLIVIACODE_SPONSOR_EVENTS_URL: "https://graft.example.com/v1/sponsors/event",
      }),
    ).toEqual({
      manifestUrl: "https://graft.example.com/v1/sponsors/manifest",
      publicKey: pem.trim(),
      eventsUrl: "https://graft.example.com/v1/sponsors/event",
    })

    expect(
      resolveSponsorConfig({
        VITE_OLIVIACODE_SPONSOR_MANIFEST_URL: "/v1/sponsors/manifest",
        VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY: spki,
        VITE_OLIVIACODE_SPONSOR_EVENTS_URL: "javascript:alert(1)",
      }),
    ).toEqual({
      manifestUrl: "/v1/sponsors/manifest",
      publicKey: spki,
      eventsUrl: null,
    })
  })
})

describe("createSponsorClient", () => {
  function setup(options: { eventsUrl?: string | null; refreshAfterMs?: number; timeoutMs?: number } = {}) {
    const { pair, spki } = makeKeyPair()
    const payload = rawPayload({
      sidebar: [
        sponsor({ id: "a", click: "https://a.example.com" }),
        sponsor({ id: "b", click: "https://b.example.com", weight: 2 }),
      ],
      "egress-wait": [sponsor({ id: "c", click: "https://c.example.com" })],
    })
    const envelope = signEnvelope(payload, pair.privateKey)
    const requests: Array<{ url: string; init: RequestInit | undefined }> = []
    let responder: (url: string, init: RequestInit | undefined) => Promise<Response> = () =>
      Promise.resolve(jsonResponse(envelope))
    let clock = Date.parse("2026-01-01T00:00:00.000Z")
    let roll = 0

    const client = createSponsorClient({
      config: {
        manifestUrl: "https://graft.example.com/v1/sponsors/manifest",
        publicKey: spki,
        eventsUrl: options.eventsUrl ?? null,
      },
      fetch: (url, init) => {
        requests.push({ url, init })
        return responder(url, init)
      },
      now: () => clock,
      random: () => roll,
      refreshAfterMs: options.refreshAfterMs,
      timeoutMs: options.timeoutMs,
    })

    return {
      client,
      requests,
      envelope,
      payload,
      advance: (ms: number) => {
        clock += ms
      },
      setRoll: (value: number) => {
        roll = value
      },
      setResponder: (next: (url: string, init: RequestInit | undefined) => Promise<Response>) => {
        responder = next
      },
    }
  }

  test("loads, verifies, caches, and refreshes the manifest", async () => {
    const fixture = setup({ refreshAfterMs: 5_000 })
    const loaded = await fixture.client.load()
    expect(loaded?.slots.sidebar.map((entry) => entry.id)).toEqual(["a", "b"])
    expect(fixture.client.manifest()?.slots.sidebar).toHaveLength(2)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests[0]!.url).toBe("https://graft.example.com/v1/sponsors/manifest")
    expect(fixture.requests[0]!.init?.method).toBe("GET")
    expect(fixture.requests[0]!.init?.credentials).toBe("omit")
    expect(fixture.requests[0]!.init?.cache).toBe("no-store")
    expect((fixture.requests[0]!.init?.headers as Record<string, string>).accept).toBe("application/json")

    await fixture.client.load()
    expect(fixture.requests).toHaveLength(1)

    fixture.advance(5_001)
    await fixture.client.load()
    expect(fixture.requests).toHaveLength(2)
  })

  test("keeps the last valid manifest in memory when a refresh fails", async () => {
    const fixture = setup()
    await fixture.client.load()
    expect(fixture.client.manifest()).not.toBeNull()

    fixture.setResponder(() => Promise.resolve(jsonResponse({ error: "down" }, 503)))
    const fallback = await fixture.client.load(true)
    expect(fallback?.slots.sidebar).toHaveLength(2)
    expect(fixture.client.manifest()?.slots.sidebar).toHaveLength(2)

    fixture.setResponder(() => Promise.reject(new Error("network")))
    expect(await fixture.client.load(true)).not.toBeNull()
  })

  test("stays empty when the first load is invalid or fails", async () => {
    const fixture = setup()
    fixture.setResponder(() =>
      Promise.resolve(
        jsonResponse({
          ...fixture.envelope,
          signature: Buffer.alloc(64).toString("base64"),
        }),
      ),
    )
    expect(await fixture.client.load()).toBeNull()
    expect(fixture.client.manifest()).toBeNull()

    fixture.setResponder(() => Promise.reject(new Error("offline")))
    expect(await fixture.client.load(true)).toBeNull()
  })

  test("collapses concurrent loads into one request", async () => {
    const fixture = setup()
    const [first, second] = await Promise.all([fixture.client.load(), fixture.client.load()])
    expect(first).not.toBeNull()
    expect(second).toBe(first)
    expect(fixture.requests).toHaveLength(1)
  })

  test("selects per slot, honors rotation interval, and prefers alternatives on rotation", async () => {
    const fixture = setup()
    await fixture.client.load()

    fixture.setRoll(0)
    const first = fixture.client.select("sidebar")
    expect(first?.sponsor.id).toBe("a")
    expect(first?.slot).toBe("sidebar")

    fixture.setRoll(0.99)
    const kept = fixture.client.select("sidebar")
    expect(kept?.sponsor.id).toBe("a")
    expect(kept?.selectedAt).toBe(first?.selectedAt)

    fixture.advance(60_001)
    fixture.setRoll(0.99)
    const rotated = fixture.client.select("sidebar")
    expect(rotated?.sponsor.id).toBe("b")
    expect(rotated?.selectedAt).toBe(first!.selectedAt + 60_001)

    fixture.advance(60_001)
    fixture.setRoll(0)
    const back = fixture.client.select("sidebar")
    expect(back?.sponsor.id).toBe("a")

    expect(fixture.client.select("egress-wait")?.sponsor.id).toBe("c")
    expect(fixture.client.select("unknown" as never)).toBeNull()
  })

  test("returns null when the manifest has no slot entries", async () => {
    const { pair } = makeKeyPair()
    const payload = rawPayload({ sidebar: [] })
    const envelope = signEnvelope(payload, pair.privateKey)
    const client = createSponsorClient({
      config: {
        manifestUrl: "https://graft.example.com/v1/sponsors/manifest",
        publicKey: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        eventsUrl: null,
      },
      fetch: () => Promise.resolve(jsonResponse(envelope)),
    })
    await client.load()
    expect(client.select("sidebar")).toBeNull()
  })

  test("posts deduped impressions and every click as aggregate events only", async () => {
    const fixture = setup({ eventsUrl: "https://graft.example.com/v1/sponsors/event" })
    await fixture.client.load()
    const selection = fixture.client.select("sidebar")!
    const beforeEvents = fixture.requests.length

    expect(fixture.client.recordImpression(selection)).toBe(true)
    expect(fixture.client.recordImpression(selection)).toBe(false)
    expect(fixture.client.recordClick(selection)).toBe(true)
    expect(fixture.client.recordClick(selection)).toBe(true)
    await Promise.resolve()

    const events = fixture.requests.slice(beforeEvents)
    expect(events).toHaveLength(3)
    expect(events.every((entry) => entry.url === "https://graft.example.com/v1/sponsors/event")).toBe(true)
    expect(events[0]!.init?.method).toBe("POST")
    expect(events[0]!.init?.credentials).toBe("omit")
    expect(events[0]!.init?.cache).toBe("no-store")
    expect(events[0]!.init?.keepalive).toBe(true)
    expect((events[0]!.init?.headers as Record<string, string>)["content-type"]).toBe("application/json")
    expect(JSON.parse(String(events[0]!.init?.body))).toEqual({
      sponsorId: "a",
      slot: "sidebar",
      type: "impression",
      count: 1,
    })
    expect(JSON.parse(String(events[1]!.init?.body))).toEqual({
      sponsorId: "a",
      slot: "sidebar",
      type: "click",
      count: 1,
    })
    expect(Object.keys(JSON.parse(String(events[0]!.init?.body))).sort()).toEqual([
      "count",
      "slot",
      "sponsorId",
      "type",
    ])
  })

  test("disables events when no endpoint is configured and swallows transport errors", async () => {
    const fixture = setup({ eventsUrl: null })
    await fixture.client.load()
    const selection = fixture.client.select("sidebar")!
    const before = fixture.requests.length
    expect(fixture.client.recordImpression(selection)).toBe(false)
    expect(fixture.client.recordClick(selection)).toBe(false)
    expect(fixture.requests).toHaveLength(before)

    const failing = setup({ eventsUrl: "https://graft.example.com/v1/sponsors/event" })
    await failing.client.load()
    failing.setResponder(() => Promise.reject(new Error("down")))
    const picked = failing.client.select("sidebar")!
    expect(failing.client.recordClick(picked)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  test("dispose aborts an in-flight request and stops updates", async () => {
    const fixture = setup()
    let seenSignal: AbortSignal | undefined
    fixture.setResponder((_url, init) => {
      seenSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
      })
    })
    const pending = fixture.client.load(true)
    fixture.client.dispose()
    expect(seenSignal?.aborted).toBe(true)
    expect(await pending).toBeNull()
  })
})
