// Registration and launch checklist. GRAFT can only verify local state (tokens, signing
// key, organs, sponsors). External accounts are operator-confirmed through env flags —
// nothing here claims a registration happened on its own.

import type { GraftStore } from "./store"

export type RegistrationStatus = "configured" | "pending" | "optional" | "skipped"

export interface RegistrationItem {
  id: string
  title: string
  status: RegistrationStatus
  priority: "now" | "later" | "skip"
  cardRequired: boolean
  operatorOnly: boolean
  automated: boolean
  cost: string
  neededFor: string
  url: string
  detail: string
}

export interface RegistrationReport {
  generatedAt: string
  zeroCardSpine: string
  items: RegistrationItem[]
  nextActions: string[]
  operatorOnlyCount: number
  note: string
}

function confirmEnv(id: string): string {
  return `GRAFT_REG_CONFIRM_${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`
}

export function buildRegistrationStatus(store: GraftStore, env: NodeJS.ProcessEnv = process.env, now = Date.now()): RegistrationReport {
  const confirmed = (id: string): boolean => env[confirmEnv(id)] === "1"
  const organs = store.listOrgans()
  const enabledOrgans = organs.filter((organ) => organ.enabled)
  const activeSponsors = store.listSponsors(false)
  const hasKey = Boolean(store.getMeta("signing_public_key"))
  const hasGateway = Boolean(env.GRAFT_GATEWAY_TOKEN?.trim())
  const hasAdmin = Boolean(env.GRAFT_ADMIN_TOKEN?.trim())
  const localReady = hasGateway && hasAdmin && hasKey
  const realOrgans = enabledOrgans.filter((organ) => organ.kind !== "mock")
  const items: RegistrationItem[] = []

  items.push({
    id: "local-spine",
    title: "Local GRAFT spine (own PC)",
    status: localReady ? "configured" : "pending",
    priority: "now",
    cardRequired: false,
    operatorOnly: false,
    automated: true,
    cost: "$0",
    neededFor: "Ledger, proxy, sponsor manifest, automated manager",
    url: "services/graft/README.md",
    detail: localReady
      ? `tokens=set, signingKey=set, organs=${enabledOrgans.length}${enabledOrgans.length > 0 && realOrgans.length === 0 ? " (mock only)" : ""}`
      : `run graft init; missing:${hasGateway ? "" : " GRAFT_GATEWAY_TOKEN"}${hasAdmin ? "" : " GRAFT_ADMIN_TOKEN"}${hasKey ? "" : " signing key"}`,
  })

  items.push({
    id: "cloudflare-free",
    title: "Cloudflare free account (Workers/D1/R2 static edge if used)",
    status: confirmed("cloudflare-free") ? "configured" : "pending",
    priority: "now",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0 free tier",
    neededFor: "Optional public edge for manifest/events/backups when not exposing the PC directly",
    url: "https://dash.cloudflare.com/sign-up",
    detail: confirmed("cloudflare-free")
      ? `operator-confirmed via ${confirmEnv("cloudflare-free")}=1 (not verifiable by GRAFT)`
      : `sign up with email; set ${confirmEnv("cloudflare-free")}=1 after creating the account`,
  })

  items.push({
    id: "cloudflare-tunnel",
    title: "Cloudflare Tunnel (free) for the local GRAFT spine",
    status: confirmed("cloudflare-tunnel") ? "configured" : "pending",
    priority: "now",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0",
    neededFor: "Public HTTPS endpoint for /v1/sponsors/manifest and events without port forwarding or a VPS",
    url: "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/",
    detail: confirmed("cloudflare-tunnel")
      ? `operator-confirmed via ${confirmEnv("cloudflare-tunnel")}=1 (not verifiable by GRAFT)`
      : `install cloudflared, run tunnel on localhost:8787, set ${confirmEnv("cloudflare-tunnel")}=1`,
  })

  const sponsorSalesDone = confirmed("direct-sponsors") && activeSponsors.length > 0
  items.push({
    id: "direct-sponsors",
    title: "Direct sponsor slots (first-party, self-sold)",
    status: sponsorSalesDone ? "configured" : "pending",
    priority: "now",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0 to start",
    neededFor: "Primary revenue; static signed cards in sidebar/footer and egress wait",
    url: "docs/graft-registration-runbook.md",
    detail: `activeSponsors=${activeSponsors.length}; ${sponsorSalesDone ? "operator-confirmed" : `add a sponsor (graft sponsor add) and set ${confirmEnv("direct-sponsors")}=1 when a deal is signed`}`,
  })

  items.push({
    id: "github-sponsors",
    title: "GitHub Sponsors",
    status: confirmed("github-sponsors") ? "configured" : "pending",
    priority: "now",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0 (payout requires bank/tax details)",
    neededFor: "Supporter revenue and the ad-free / supporter toggle",
    url: "https://github.com/sponsors",
    detail: confirmed("github-sponsors")
      ? `operator-confirmed via ${confirmEnv("github-sponsors")}=1 (not verifiable by GRAFT)`
      : `enable Sponsors on the repo account; set ${confirmEnv("github-sponsors")}=1 after payout setup`,
  })

  items.push({
    id: "ethicalads",
    title: "EthicalAds publisher application",
    status: confirmed("ethicalads") ? "configured" : "pending",
    priority: "now",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0 to apply",
    neededFor: "Privacy-first fill-in for unsold sponsor slots (ask explicitly about Electron desktop inventory)",
    url: "https://www.ethicalads.io/",
    detail: confirmed("ethicalads")
      ? `operator-confirmed via ${confirmEnv("ethicalads")}=1 (approval status must be checked in their dashboard)`
      : `apply with audience/DAU details and the sidebar/footer placement spec; set ${confirmEnv("ethicalads")}=1 after applying`,
  })

  items.push({
    id: "open-collective",
    title: "Open Collective",
    status: confirmed("open-collective") ? "configured" : "optional",
    priority: "later",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "fiscal host fees",
    neededFor: "Alternative supporter/transparent budget platform",
    url: "https://opencollective.com/create",
    detail: confirmed("open-collective") ? `operator-confirmed via ${confirmEnv("open-collective")}=1` : "optional backup to GitHub Sponsors",
  })

  items.push({
    id: "ko-fi",
    title: "Ko-fi",
    status: confirmed("ko-fi") ? "configured" : "optional",
    priority: "later",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0",
    neededFor: "One-off tips / membership alternative",
    url: "https://ko-fi.com/",
    detail: confirmed("ko-fi") ? `operator-confirmed via ${confirmEnv("ko-fi")}=1` : "optional supporter link",
  })

  items.push({
    id: "polar",
    title: "Polar",
    status: confirmed("polar") ? "configured" : "optional",
    priority: "later",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "platform fee",
    neededFor: "Supporter memberships / digital products alternative",
    url: "https://polar.sh/",
    detail: confirmed("polar") ? `operator-confirmed via ${confirmEnv("polar")}=1` : "optional supporter link",
  })

  items.push({
    id: "github-actions",
    title: "GitHub Actions scheduled health cron (free for public repos)",
    status: confirmed("github-actions") ? "configured" : "optional",
    priority: "later",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "$0 public repos",
    neededFor: "Optional external keepalive/tick when the PC is asleep",
    url: "https://docs.github.com/actions",
    detail: confirmed("github-actions")
      ? `operator-confirmed via ${confirmEnv("github-actions")}=1`
      : "optional; local AutoManager already runs on the GRAFT process",
  })

  items.push({
    id: "domain",
    title: "Domain (optional)",
    status: confirmed("domain") ? "configured" : "optional",
    priority: "later",
    cardRequired: true,
    operatorOnly: true,
    automated: false,
    cost: "~$10-$15/yr",
    neededFor: "Stable sponsor manifest URL; a free *.trycloudflare.com URL works before this",
    url: "https://www.cloudflare.com/products/registrar/",
    detail: confirmed("domain") ? `operator-confirmed via ${confirmEnv("domain")}=1` : "not needed while using a free tunnel hostname",
  })

  items.push({
    id: "azure-credits",
    title: "Azure credits / student or startup program (optional)",
    status: confirmed("azure-credits") ? "configured" : "optional",
    priority: "later",
    cardRequired: false,
    operatorOnly: true,
    automated: false,
    cost: "credits; trial/eligibility may require a card",
    neededFor: "Azure VMs or T4 GPU hours later, only if credits are granted without a card",
    url: "https://azure.microsoft.com/free/",
    detail: confirmed("azure-credits") ? `operator-confirmed via ${confirmEnv("azure-credits")}=1` : "skip while no card; do not budget around Azure GPUs",
  })

  items.push({
    id: "paid-vps",
    title: "Paid VPS (later, only after sponsor revenue)",
    status: confirmed("paid-vps") ? "configured" : "optional",
    priority: "later",
    cardRequired: true,
    operatorOnly: true,
    automated: false,
    cost: "$6-$80/mo",
    neededFor: "Control-plane uptime once recurring sponsor/supporter revenue covers it",
    url: "",
    detail: confirmed("paid-vps") ? `operator-confirmed via ${confirmEnv("paid-vps")}=1` : "not needed at launch; own PC is the spine",
  })

  items.push({
    id: "paid-gpu",
    title: "Rented GPU / inference credits (later)",
    status: confirmed("paid-gpu") ? "configured" : "optional",
    priority: "later",
    cardRequired: true,
    operatorOnly: true,
    automated: false,
    cost: "$250-$1,100+/mo",
    neededFor: "Stable free lane and uncensored capacity once revenue exists",
    url: "",
    detail: confirmed("paid-gpu") ? `operator-confirmed via ${confirmEnv("paid-gpu")}=1` : "fund from sponsor revenue before committing",
  })

  items.push({
    id: "oracle",
    title: "Oracle Always Free ARM",
    status: "skipped",
    priority: "skip",
    cardRequired: true,
    operatorOnly: true,
    automated: false,
    cost: "requires card verification",
    neededFor: "Not used — operator has no card",
    url: "",
    detail: "Skipped per operator: no card available. Zero-card spine is own PC + Cloudflare free tier/tunnel + GitHub Actions.",
  })

  const nextActions = items
    .filter((item) => item.status === "pending")
    .map((item) => `${item.title}: ${item.detail}`)

  return {
    generatedAt: new Date(now).toISOString(),
    zeroCardSpine: "Own PC/local Bun GRAFT process + Cloudflare free tier/tunnel + GitHub Actions; Oracle skipped; paid VPS/Azure/GPU only after revenue or credits.",
    items,
    nextActions,
    operatorOnlyCount: items.filter((item) => item.operatorOnly).length,
    note: "GRAFT verifies local state automatically. External registrations are marked operator-confirmed only when the matching GRAFT_REG_CONFIRM_* env flag is 1; they are not verified against the provider.",
  }
}
