import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"
import { render } from "solid-js/web"
import { canonicalJson } from "@/shell/sponsors/canonical"

const opened: string[] = []

mock.module("@/runtime/platform/platform", () => ({
  usePlatform: () => ({ openExternal: (url: string) => opened.push(url) }),
}))
mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t: (key: string) => key }),
}))

const { SponsorSlot } = await import("@/shell/sponsors/SponsorSlot")
const { createSponsorClient } = await import("@/shell/sponsors/client")
const { refreshSponsorsHidden, setSponsorsHidden } = await import("@/shell/sponsors/preferences")

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

let dispose: (() => void) | undefined
let container: HTMLDivElement | undefined
let activeClient: ReturnType<typeof createSponsorClient> | undefined

beforeEach(() => {
  opened.length = 0
  localStorage.clear()
  refreshSponsorsHidden()
})

afterEach(() => {
  dispose?.()
  container?.remove()
  activeClient?.dispose()
  dispose = undefined
  container = undefined
  activeClient = undefined
  setSponsorsHidden(false)
  localStorage.clear()
})

async function mount(slot: "sidebar" | "egress-wait" = "sidebar") {
  const pair = generateKeyPairSync("ed25519")
  const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64")
  const payload = {
    version: 1,
    generatedAt: "2026-01-01T00:00:00.000Z",
    rotation: { minIntervalMs: 60_000, oneAtATime: true },
    slots: {
      sidebar: [
        {
          id: "acme",
          label: "Sponsored",
          title: "Acme Dev Tools",
          body: "Fast CI for small teams.",
          image: "https://cdn.example.com/acme.png",
          click: "https://acme.example.com/?utm_source=oliviacode",
          weight: 1,
        },
      ],
      "egress-wait": [
        {
          id: "waitco",
          label: "Sponsored",
          title: "Wait Co",
          body: "Something to read while the lane resets.",
          click: "https://wait.example.com/",
          weight: 1,
        },
      ],
    },
  }
  const signature = sign(null, Buffer.from(canonicalJson(payload), "utf8"), pair.privateKey).toString("base64")
  const envelope = { payload, algorithm: "ed25519", keyId: "ed25519-test", signature }
  const requests: Array<{ url: string; init: RequestInit | undefined }> = []
  const client = createSponsorClient({
    config: {
      manifestUrl: "https://graft.example.com/v1/sponsors/manifest",
      publicKey: spki,
      eventsUrl: "https://graft.example.com/v1/sponsors/event",
    },
    fetch: (url, init) => {
      requests.push({ url, init })
      if (url.endsWith("/event")) return Promise.resolve(new Response("{}", { status: 200 }))
      return Promise.resolve(
        new Response(JSON.stringify(envelope), { status: 200, headers: { "content-type": "application/json" } }),
      )
    },
    random: () => 0,
  })
  await client.load()
  activeClient = client

  container = document.createElement("div")
  document.body.appendChild(container)
  dispose = render(() => <SponsorSlot slot={slot} client={client} />, container)
  await settle()
  return { client, requests, container }
}

describe("SponsorSlot", () => {
  test("renders a labeled static sponsor card and records one deduped impression", async () => {
    const { requests, container: host } = await mount("sidebar")
    const slot = host.querySelector('[data-slot="sponsor-slot"]')
    expect(slot).not.toBeNull()
    expect(slot?.getAttribute("data-sponsor-slot")).toBe("sidebar")
    expect(slot?.getAttribute("aria-label")).toBe("sponsor.card.label")
    expect(host.querySelector('[data-slot="sponsor-card-label"]')?.textContent).toBe("sponsor.label")
    expect(host.querySelector('[data-slot="sponsor-card-title"]')?.textContent).toBe("Acme Dev Tools")
    expect(host.querySelector('[data-slot="sponsor-card-body"]')?.textContent).toBe("Fast CI for small teams.")

    const image = host.querySelector('[data-slot="sponsor-card-image"]')
    expect(image?.getAttribute("src")).toBe("https://cdn.example.com/acme.png")
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer")

    const link = host.querySelector('[data-slot="sponsor-card-link"]')
    expect(link?.getAttribute("href")).toBe("https://acme.example.com/?utm_source=oliviacode")
    expect(link?.getAttribute("target")).toBe("_blank")
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer sponsored")

    const impressions = requests.filter((request) => request.url.endsWith("/event"))
    expect(impressions).toHaveLength(1)
    expect(JSON.parse(String(impressions[0]!.init?.body))).toEqual({
      sponsorId: "acme",
      slot: "sidebar",
      type: "impression",
      count: 1,
    })
  })

  test("opens the sponsor link externally and reports the click", async () => {
    const { requests, container: host } = await mount("sidebar")
    const link = host.querySelector('[data-slot="sponsor-card-link"]') as HTMLAnchorElement
    const event = new MouseEvent("click", { bubbles: true, cancelable: true })
    const dispatched = link.dispatchEvent(event)
    expect(dispatched).toBe(false)
    expect(event.defaultPrevented).toBe(true)
    expect(opened).toEqual(["https://acme.example.com/?utm_source=oliviacode"])
    await settle()

    const clicks = requests.filter(
      (request) => request.url.endsWith("/event") && JSON.parse(String(request.init?.body)).type === "click",
    )
    expect(clicks).toHaveLength(1)
    expect(JSON.parse(String(clicks[0]!.init?.body))).toEqual({
      sponsorId: "acme",
      slot: "sidebar",
      type: "click",
      count: 1,
    })
  })

  test("renders nothing and records no impression when sponsor cards are hidden", async () => {
    setSponsorsHidden(true)
    const { requests, container: host } = await mount("sidebar")
    expect(host.querySelector('[data-slot="sponsor-slot"]')).toBeNull()
    expect(requests.filter((request) => request.url.endsWith("/event"))).toHaveLength(0)
  })

  test("renders the egress-wait slot from the same manifest", async () => {
    const { container: host } = await mount("egress-wait")
    expect(host.querySelector('[data-sponsor-slot="egress-wait"]')).not.toBeNull()
    expect(host.querySelector('[data-slot="sponsor-card-title"]')?.textContent).toBe("Wait Co")
  })
})
