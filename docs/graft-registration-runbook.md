# GRAFT registration & zero-card launch runbook

Saved 2026-12-23. Companion to `docs/graft-gray-plan.md`, `docs/ad-revenue-plan.md`
and `services/graft/README.md`.

## 0. Zero-card spine (no card, no Oracle)

| Layer | What runs it | Cost | Card? |
|---|---|---|---|
| Control plane / ledger / proxy | This PC (`bun run src/cli.ts serve`) | $0 | no |
| Public sponsor endpoint | Cloudflare Tunnel (`cloudflared`) or a Cloudflare Worker/R2 static copy | $0 | no |
| Backups / scheduled tick | GRAFT AutoManager + daily `VACUUM INTO` on this PC | $0 | no |
| Optional external keepalive | GitHub Actions cron (public repo) calling `POST /admin/tick` | $0 | no |
| Later paid capacity | VPS / Azure credits / rented GPU / inference credits | funded by sponsor/supporter revenue | paid only after revenue or credits |

Oracle Cloud Always Free is **skipped** — it requires card verification and the
operator has no card. Do not budget around Oracle resources, Azure B-series
trial VMs, or GPU quotas until a payment method or no-card credits exist.

## 1. Local bring-up (automated by GRAFT)

```powershell
cd D:\Oliviacode-computer-use\services\graft
bun run src/cli.ts init
bun run src/cli.ts status
bun run src/cli.ts registration
bun run src/cli.ts serve
```

- `init` writes `data/graft/graft.sqlite`, `data/graft/graft.env` (mode 600),
  generates `GRAFT_ADMIN_TOKEN` / `GRAFT_GATEWAY_TOKEN`, and creates the Ed25519
  signing key in the ledger.
- `serve` listens on `127.0.0.1:8787` and starts `AutoManager` (bucket rollover,
  cooldown recovery, organ probes every 5 min, event pruning, daily backup keep 7).
- `registration` reports what GRAFT can verify locally (`local-spine`), and lists
  external registrations as `pending` until you set `GRAFT_REG_CONFIRM_<ID>=1`.

Add at least one organ (mock for smoke test, then real CLI-OAuth/relay/community
endpoints):

```powershell
bun run src/cli.ts organ add mock-local --kind mock --base-url mock://local `
  --models mock-small --limit-requests 500 --window-ms 86400000 --priority 10
bun run src/cli.ts probe --json
```

## 2. Sponsor slot (automated manifest + app display)

```powershell
bun run src/cli.ts sponsor add launch-sponsor --slot sidebar `
  --title "Sponsor title" --body "One-line static copy, no scripts." `
  --click-url "https://sponsor.example/?utm_source=oliviacode" `
  --image-url "https://sponsor.example/card.webp" --weight 1 --active
bun run src/cli.ts manifest --json
bun run src/cli.ts key public --json
```

Wire the app build with:

```env
VITE_OLIVIACODE_SPONSOR_MANIFEST_URL=https://<public-host>/v1/sponsors/manifest
VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY=<publicKeySpkiBase64 or PEM>
VITE_OLIVIACODE_SPONSOR_EVENTS_URL=https://<public-host>/v1/sponsors/event
```

Slots shipped in the app: `sidebar` (persistent card in the bottom block) and
`egress-wait` (only visible while the egress lane is waiting/exhausted). Users can
turn sponsor cards off locally in Settings → General. No cookies, no user IDs, no
prompt data; events are aggregate `{ sponsorId, slot, type, count }` only.

## 3. Public endpoint (zero-card, operator action)

Option A — Cloudflare quick tunnel (temporary, no account):

```powershell
cloudflared tunnel --url http://127.0.0.1:8787
# use https://<random>.trycloudflare.com/v1/sponsors/manifest for a smoke test
```

Option B — named Cloudflare Tunnel (free account, stable hostname):

1. Create a free Cloudflare account (no card): https://dash.cloudflare.com/sign-up
2. `cloudflared tunnel login`, `cloudflared tunnel create graft`, route DNS or use
   the assigned `*.cfargotunnel.com` / `trycloudflare` host.
3. Run with `services/graft/deploy/cloudflared.yml.example` — the ingress allows
   only `/health` and `/v1/sponsors/*`; `/admin/*` and `/v1/*` gateway paths stay
   loopback-only.

Option C — own PC + Caddy on a domain: `services/graft/deploy/Caddyfile`.

After completing a step set the matching flag in `graft.env` (never set it before):

```env
GRAFT_REG_CONFIRM_CLOUDFLARE_FREE=1
GRAFT_REG_CONFIRM_CLOUDFLARE_TUNNEL=1
GRAFT_REG_CONFIRM_DIRECT_SPONSORS=1   # also requires >=1 active sponsor row
```

## 4. Always-on automation on this PC

- **GRAFT process**: Windows Task Scheduler at logon (`bun run src/cli.ts serve`,
  working dir `services/graft`, restart on failure), or systemd via
  `deploy/graft.service` on Linux, or Docker via `docker-compose.yml`.
- **One-shot cron** (if you prefer external scheduling):
  `bun run src/cli.ts tick --probe` every 5–15 min.
- **GitHub Actions** (optional, free for public repos): schedule
  `curl -fsS -X POST -H "Authorization: Bearer $GRAFT_ADMIN_TOKEN" https://<public-host>/admin/tick`
  is NOT reachable through the restricted tunnel ingress; run the tick on the PC
  instead, or add a local scheduled task. GitHub Actions is only useful if you
  host an edge Worker separately.
- **Backup**: daily automatic in `data/graft/backups/` (keep 7). Copy `graft.env`
  separately — it holds tokens, not the signing key (signing key lives in SQLite).

## 5. External registrations — operator-only (credentials / identity)

GRAFT never creates accounts and never claims a registration it cannot verify.
Run `graft registration` to see the live checklist; `pending` means the operator
has not confirmed the step yet.

| Item | Card? | Action | Confirm flag |
|---|---|---|---|
| Cloudflare free account | no | Sign up with email; needed for named tunnel / Workers / R2 edge | `GRAFT_REG_CONFIRM_CLOUDFLARE_FREE=1` |
| Cloudflare Tunnel | no | Install `cloudflared`, run against `127.0.0.1:8787` | `GRAFT_REG_CONFIRM_CLOUDFLARE_TUNNEL=1` |
| Direct sponsors | no | Outbound sales; add sponsor row first | `GRAFT_REG_CONFIRM_DIRECT_SPONSORS=1` |
| GitHub Sponsors | no (payout needs bank/tax) | Enable on repo/account; add link to README/site settings | `GRAFT_REG_CONFIRM_GITHUB_SPONSORS=1` |
| EthicalAds publisher | no | Apply with DAU/placement description; ask about Electron desktop inventory | `GRAFT_REG_CONFIRM_ETHICALADS=1` |
| Open Collective | no (fiscal host fees) | Optional backup supporter platform | `GRAFT_REG_CONFIRM_OPEN_COLLECTIVE=1` |
| Ko-fi | no | Optional tip link | `GRAFT_REG_CONFIRM_KO_FI=1` |
| Polar | no | Optional membership link | `GRAFT_REG_CONFIRM_POLAR=1` |
| GitHub Actions | no | Optional public-repo cron/edge jobs | `GRAFT_REG_CONFIRM_GITHUB_ACTIONS=1` |
| Domain | **yes** (~$10–15/yr) | Optional; free tunnel hostname works first | `GRAFT_REG_CONFIRM_DOMAIN=1` |
| Azure credits | trial may need card | Apply only to no-card programs; otherwise skip | `GRAFT_REG_CONFIRM_AZURE_CREDITS=1` |
| Paid VPS | **yes** | Only after recurring sponsor/supporter revenue covers it | `GRAFT_REG_CONFIRM_PAID_VPS=1` |
| Rented GPU / credits | **yes** | Only after revenue covers it; bridge before owned hardware | `GRAFT_REG_CONFIRM_PAID_GPU=1` |
| Oracle Always Free | **yes (verification)** | **Skipped** | — |

## 6. Sponsor sales checklist (first-party)

1. **Inventory spec**: slot `sidebar` (one card, persistent at bottom of the queue
   sidebar) + `egress-wait` (only during a lane wait/reset countdown). Static
   title ≤ 48 chars, body ≤ 140 chars, optional 1 image, 1 https link, `Sponsored` label.
2. **Packaging**: flat monthly fee for 1 sponsor slot, 1–2 creatives, one-at-a-time
   rotation floor 10 min, aggregate monthly impressions/clicks report from
   `graft status` / `GET /admin/sponsor-events?days=30`.
3. **Claim-safe rules**: no behavioral targeting, no cookies, no prompt/conversation
   data, no popups/auto-refresh, no fake download buttons, no unlock-for-ad gating.
4. **Targets**: inference APIs, GPU clouds, privacy/dev tools, observability, OSS
   projects with real affiliate or flat budgets.
5. **Fulfilment**: add sponsor row via CLI, verify `/v1/sponsors/manifest` verifies
   with the pinned key, check sidebar + egress-wait render, record baseline.
6. **House ad fallback**: point the sidebar card at your supporter page
   (GitHub Sponsors/Ko-fi/Polar) until the first paid sponsor is signed.
7. **EthicalAds**: apply only after the slot placement is live; treat approval as
   unconfirmed until their dashboard says approved. If approved, integrate only in a
   sandboxed iframe with `sandbox="allow-scripts allow-popups"`, no preload/IPC,
   dedicated session, CSP pinned to their origin; never load their JS in the main
   renderer.

## 7. What GRAFT cannot do for you

- Create external accounts, accept payouts, sign tax/bank forms, or file sponsor
  contracts — all operator-only.
- Sell sponsorships.
- Verify that Cloudflare/EthicalAds/GitHub actually approved anything — the
  `GRAFT_REG_CONFIRM_*` flags are operator attestations, clearly labelled in
  `graft registration`.
- Provide paid GPU capacity without a payment method or no-card credits.
