import { afterEach, describe, expect, test } from "bun:test"
import { ensureSigningKey } from "../src/manifest"
import { buildRegistrationStatus, type RegistrationItem } from "../src/registration"
import { GraftStore } from "../src/store"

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

function item(report: { items: RegistrationItem[] }, id: string): RegistrationItem {
  const found = report.items.find((entry) => entry.id === id)
  if (!found) throw new Error(`missing registration item ${id}`)
  return found
}

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0)

describe("registration checklist", () => {
  test("empty store has the local spine pending and Oracle skipped", () => {
    const store = fresh()
    const report = buildRegistrationStatus(store, {}, NOW)
    expect(report.generatedAt).toBe(new Date(NOW).toISOString())
    expect(report.zeroCardSpine).toContain("Own PC")
    expect(report.zeroCardSpine).toContain("Oracle skipped")
    expect(report.zeroCardSpine).toContain("after revenue")
    expect(report.note).toContain("operator-confirmed")

    const local = item(report, "local-spine")
    expect(local.status).toBe("pending")
    expect(local.cardRequired).toBe(false)
    expect(local.detail).toContain("GRAFT_GATEWAY_TOKEN")
    expect(local.detail).toContain("GRAFT_ADMIN_TOKEN")

    const oracle = item(report, "oracle")
    expect(oracle.status).toBe("skipped")
    expect(oracle.priority).toBe("skip")
    expect(oracle.cardRequired).toBe(true)
    expect(oracle.detail).toContain("no card")
    expect(oracle.operatorOnly).toBe(true)

    expect(item(report, "cloudflare-free").status).toBe("pending")
    expect(item(report, "cloudflare-tunnel").status).toBe("pending")
    expect(item(report, "direct-sponsors").status).toBe("pending")
    expect(item(report, "github-sponsors").status).toBe("pending")
    expect(item(report, "ethicalads").status).toBe("pending")
    expect(item(report, "open-collective").status).toBe("optional")
    expect(item(report, "paid-vps").cardRequired).toBe(true)
    expect(item(report, "paid-gpu").cardRequired).toBe(true)
    expect(report.operatorOnlyCount).toBeGreaterThan(10)
    expect(report.nextActions.some((action) => action.startsWith("Local GRAFT spine"))).toBe(true)
  })

  test("local spine is configured when tokens and signing key exist", () => {
    const store = fresh()
    ensureSigningKey(store)
    const report = buildRegistrationStatus(
      store,
      { GRAFT_ADMIN_TOKEN: "adm", GRAFT_GATEWAY_TOKEN: "gw" },
      NOW,
    )
    const local = item(report, "local-spine")
    expect(local.status).toBe("configured")
    expect(local.detail).toContain("tokens=set")
    expect(local.detail).toContain("signingKey=set")
    expect(local.detail).toContain("organs=0")
    expect(local.detail).not.toContain("mock only")
    expect(report.nextActions.some((action) => action.startsWith("Local GRAFT spine"))).toBe(false)
  })

  test("mock-only organs are labelled and real organs are not", () => {
    const store = fresh()
    ensureSigningKey(store)
    store.upsertOrgan({ id: "mock-a", kind: "mock" }, 1000)
    const env = { GRAFT_ADMIN_TOKEN: "adm", GRAFT_GATEWAY_TOKEN: "gw" }
    expect(item(buildRegistrationStatus(store, env, NOW), "local-spine").detail).toContain("(mock only)")
    store.upsertOrgan(
      { id: "real", kind: "openai-compatible", baseUrl: "https://real.example/v1" },
      1000,
    )
    const detail = item(buildRegistrationStatus(store, env, NOW), "local-spine").detail
    expect(detail).toContain("organs=2")
    expect(detail).not.toContain("mock only")
  })

  test("operator confirmation flags flip items to configured", () => {
    const store = fresh()
    ensureSigningKey(store)
    const env: NodeJS.ProcessEnv = {
      GRAFT_ADMIN_TOKEN: "adm",
      GRAFT_GATEWAY_TOKEN: "gw",
      GRAFT_REG_CONFIRM_CLOUDFLARE_FREE: "1",
      GRAFT_REG_CONFIRM_CLOUDFLARE_TUNNEL: "1",
      GRAFT_REG_CONFIRM_GITHUB_SPONSORS: "1",
      GRAFT_REG_CONFIRM_ETHICALADS: "1",
      GRAFT_REG_CONFIRM_OPEN_COLLECTIVE: "1",
      GRAFT_REG_CONFIRM_KO_FI: "1",
      GRAFT_REG_CONFIRM_POLAR: "1",
      GRAFT_REG_CONFIRM_GITHUB_ACTIONS: "1",
      GRAFT_REG_CONFIRM_AZURE_CREDITS: "1",
      GRAFT_REG_CONFIRM_PAID_VPS: "1",
      GRAFT_REG_CONFIRM_PAID_GPU: "1",
      GRAFT_REG_CONFIRM_DOMAIN: "1",
    }
    const report = buildRegistrationStatus(store, env, NOW)
    for (const id of [
      "cloudflare-free",
      "cloudflare-tunnel",
      "github-sponsors",
      "ethicalads",
      "open-collective",
      "ko-fi",
      "polar",
      "github-actions",
      "azure-credits",
      "paid-vps",
      "paid-gpu",
      "domain",
    ]) {
      const entry = item(report, id)
      expect(entry.status).toBe("configured")
      expect(entry.detail).toContain("GRAFT_REG_CONFIRM_")
    }
    expect(item(report, "oracle").status).toBe("skipped")
    expect(report.nextActions.length).toBe(1)
    expect(report.nextActions[0]).toContain("Direct sponsor slots")
  })

  test("direct sponsor revenue needs both confirmation and an active sponsor", () => {
    const store = fresh()
    ensureSigningKey(store)
    const env = {
      GRAFT_ADMIN_TOKEN: "adm",
      GRAFT_GATEWAY_TOKEN: "gw",
      GRAFT_REG_CONFIRM_DIRECT_SPONSORS: "1",
    }
    expect(item(buildRegistrationStatus(store, env, NOW), "direct-sponsors").status).toBe("pending")
    store.upsertSponsor(
      {
        id: "paused",
        slot: "sidebar",
        title: "Paused",
        body: "Body",
        clickUrl: "https://paused.example",
        active: false,
      },
      1000,
    )
    expect(item(buildRegistrationStatus(store, env, NOW), "direct-sponsors").status).toBe("pending")
    store.upsertSponsor(
      {
        id: "acme",
        slot: "sidebar",
        title: "Acme",
        body: "Body",
        clickUrl: "https://acme.example",
      },
      1000,
    )
    const entry = item(buildRegistrationStatus(store, env, NOW), "direct-sponsors")
    expect(entry.status).toBe("configured")
    expect(entry.detail).toContain("activeSponsors=1")
    expect(entry.detail).toContain("operator-confirmed")
  })
})
