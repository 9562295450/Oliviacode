# GRAFT — zero-card control plane for Oliviacode's shared free lane

GRAFT is a single Bun process + one SQLite file. It owns the **queue and the ledger**:
organ registry, bucketed quotas that roll over on reset, a deterministic scheduler,
an OpenAI-compatible `/v1/chat/completions` proxy with streaming and failover, a
signed first-party sponsor manifest, aggregate sponsor events, and an automated
manager tick (bucket rollover, cooldown recovery, probing, pruning, backups).

Zero external dependencies. Bun 1.4.4+ (uses `bun:sqlite`), Node crypto, WebCrypto.

Zero-card spine: own PC + optional Cloudflare free tier / free quick tunnel +
GitHub Actions. No Oracle account, no card, no paid VPS required at launch.
Paid VPS / Azure credits / rented GPU hours are later milestones, funded by
sponsor/supporter revenue.

## Quick start

```bash
# from repo root (Windows: set TEMP/TMP to a drive with free space)
cd services/graft
bun run init                 # creates ./data/graft/graft.sqlite + graft.env (mode 600)
bun run start                # serves http://127.0.0.1:8787 + AutoManager
```

`init` prints the generated `GRAFT_ADMIN_TOKEN`, `GRAFT_GATEWAY_TOKEN`, key id and
Ed25519 public key once. They are also stored in `data/graft/graft.env` (never commit).

```bash
bun run cli -- status --json
bun run cli -- key public --json
bun run cli -- registration        # zero-card launch checklist
```

Set `GRAFT_ENV_FILE` or pass `--env-file`, and `--data-dir` to override paths.

## Environment (`graft.env`)

| Variable | Default | Notes |
|---|---|---|
| `GRAFT_DATA_DIR` | `./data/graft` | SQLite DB, `graft.env`, backups |
| `GRAFT_DB_PATH` | `<data>/graft.sqlite` | Ledger database |
| `GRAFT_ENV_FILE` | `<data>/graft.env` | Written by `init` |
| `GRAFT_HOST` | `127.0.0.1` | Keep loopback; expose through a tunnel/reverse proxy |
| `GRAFT_PORT` | `8787` | |
| `GRAFT_ADMIN_TOKEN` | random (init) | Bearer for `/admin/*`; admin API returns 503 if empty |
| `GRAFT_GATEWAY_TOKEN` | random (init) | Bearer for `/v1/models`, `/v1/chat/completions` |
| `GRAFT_ALLOW_UNAUTH_GATEWAY` | off | `1` only for local mock testing; gateway fails closed if empty |
| `GRAFT_BACKUP_DIR` | `<data>/backups` | Daily `VACUUM INTO` backups |
| `GRAFT_BACKUP_KEEP` | `7` | Backups retained |
| `GRAFT_TICK_MS` | `60000` | AutoManager tick interval |
| `GRAFT_PROBE_INTERVAL_MS` | `300000` | Organ probe cadence |
| `GRAFT_EVENT_RETENTION_DAYS` | `180` | Sponsor event rows pruned after |
| `GRAFT_USAGE_RETENTION_DAYS` | `30` | Usage rows pruned after |
| `GRAFT_ROTATION_MIN_INTERVAL_MS` | `600000` | Clamped 60s–24h; emitted in the signed manifest |
| `GRAFT_PUBLIC_URL` | unset | Informational public base URL |
| `GRAFT_REG_CONFIRM_<ID>` | unset | Operator confirmation flags for the registration checklist (see `graft registration`) |

## HTTP surface

Public (CORS enabled for manifest/events):

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness `{ ok, name, version, time }` |
| `GET` | `/v1/sponsors/manifest` | Signed Ed25519 sponsor manifest (`payload`, `algorithm`, `keyId`, `signature`) |
| `POST` | `/v1/sponsors/event` | Aggregate sponsor event `{ sponsorId, slot, type: "impression"|"click", count?: 1..100 }` |
| `GET` | `/v1/sponsors/click/:id` | 302 to the sponsor's click URL and records a click; no cookies/referrer |

Gateway (`Authorization: Bearer <GRAFT_GATEWAY_TOKEN>`):

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/models` | Model ids discovered from enabled organs plus `auto` and `graft` |
| `POST` | `/v1/chat/completions` | OpenAI-compatible proxy, streaming SSE and JSON, bucket metering, failover |

Admin (`Authorization: Bearer <GRAFT_ADMIN_TOKEN>`):

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/admin/status` | Counts, organs + buckets, sponsors, usage, last tick, key id |
| `GET`/`POST` | `/admin/organs` | List or upsert an organ |
| `POST` | `/admin/organs/:id/enable|disable|reset-bucket` | Organ controls |
| `DELETE` | `/admin/organs/:id` | Remove organ |
| `GET`/`POST` | `/admin/sponsors` | List or upsert a sponsor (partial update keeps existing fields) |
| `POST` | `/admin/sponsors/:id/enable|disable` | Sponsor controls |
| `DELETE` | `/admin/sponsors/:id` | Remove sponsor |
| `GET` | `/admin/sponsor-events?days=7` | Aggregate impressions/clicks per sponsor/slot/day |
| `GET` | `/admin/usage?days=7` | Token/request usage summary |
| `POST` | `/admin/tick` | Run a manager tick now (`{ "probe": true }` to probe) |
| `POST` | `/admin/probe` | Probe every enabled organ |
| `GET` | `/admin/keys` | Key id + Ed25519 public key (SPKI base64 and PEM) |
| Method | Path | Purpose |
|---|---|---|
| `GET` | `/admin/users` | List API keys (prefix + usage, never the plaintext token) |
| `POST` | `/admin/users` | Create a per-user key; returns the plaintext token **once** (only its hash is stored) |
| `POST` | `/admin/users/:id/enable\|disable\|reset-bucket` | Key controls |
| `DELETE` | `/admin/users/:id` | Remove a key |

### Users and fair-share

Each `POST /v1/chat/completions` authenticated with an API key is metered against that
key's window (`limitRequests` / `limitTokens`) and recorded in the ledger. When the key
hits its window the gateway returns `429 graft_user_quota` with remaining quota and
`retry-after`; the organ bucket is still consumed separately. The gateway token is the
operator and is not per-key metered. Keys roll over on the same schedule as organ
buckets (the manager tick calls `rolloverApiKeys`).

## CLI

```
graft init [--force]
graft serve
graft status [--json]
graft tick [--probe] [--json]
graft probe [--json]
graft key public [--json]
graft manifest [--json]
graft registration [--json]
graft backup [--out <path>] [--json]

graft organ add <id> [flags] | list | remove <id> | enable <id> | disable <id> | reset-bucket <id>
graft sponsor add <id> [flags] | list | remove <id> | enable <id> | disable <id>
graft user add <id> --label <text> [--limit-tokens <n>] [--limit-requests <n>] [--window-ms <n>]
graft user list [--json]
graft user remove <id>
graft user enable <id>
graft user disable <id>
graft user reset-bucket <id>

Global: --data-dir <path> --env-file <path> --json
```

### Add an organ

```bash
bun run cli -- organ add demo-mock --kind mock --base-url mock://local \
  --models mock-small,mock-large --limit-requests 1000 --window-ms 86400000 --priority 10

bun run cli -- organ add qwen-oauth --kind oauth-cli --base-url http://127.0.0.1:8317/v1 \
  --api-key "$QWEN_KEY" --models qwen3-coder --default-model qwen3-coder \
  --limit-requests 1000 --window-ms 86400000 --priority 5 --enabled

bun run cli -- organ list --json
```

Organ kinds: `mock`, `openai-compatible`, `oauth-cli`, `relay`, `community`, `gpu`, `custom`.
Body fields can also be passed as JSON with `--file organ.json`.
Duplicate for `--base-url`, `--model-map from=to,...`, `--limit-tokens`, `--weight`,
`--timeout-ms`, `--cooldown-ms`, `--failure-threshold`, `--health-url`.

### Add a sponsor

```bash
bun run cli -- sponsor add launch-sponsor --slot sidebar \
  --title "Your GPU cloud" --body "Rented H100s by the hour." \
  --click-url "https://sponsor.example/?utm_source=oliviacode" \
  --image-url "https://sponsor.example/creative.webp" \
  --weight 1 --active

bun run cli -- sponsor add launch-sponsor --weight 2    # partial update, keeps title/body/click
bun run cli -- manifest --json                          # signed manifest the app verifies
```

Slots used by the app: `sidebar` (persistent sidebar card) and `egress-wait`
(shown only while the egress lane is waiting/exhausted). `graft manifest` embeds
`rotation.minIntervalMs`, `rotation.oneAtATime: true` and `label: "Sponsored"`.

### App build config

```env
VITE_OLIVIACODE_SPONSOR_MANIFEST_URL=https://<public-host>/v1/sponsors/manifest
VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY=<base64 SPKI or PEM from `graft key public`>
VITE_OLIVIACODE_SPONSOR_EVENTS_URL=https://<public-host>/v1/sponsors/event   # optional, omit to disable aggregate counting
```

If the URL or key is empty, the app renders no sponsor slot and makes no request.
If fetch/signature validation fails, the slot stays hidden (last-valid cached manifest
may be used for the same session only). All sponsor content is static text/image/link;
no scripts, no cookies, no user ids, no prompt data.

## Automated manager

The `serve` process runs `AutoManager` on a timer (`GRAFT_TICK_MS`, default 60s):

- rolls over spent buckets whose `resetAt` passed;
- recovers organs from expired cooldowns;
- probes enabled organs every `GRAFT_PROBE_INTERVAL_MS` (5 min) and updates health/latency;
- expires sponsors whose `endsAt` passed;
- prunes sponsor/usage events past retention;
- takes one daily SQLite backup (`VACUUM INTO`) and keeps the last `GRAFT_BACKUP_KEEP`.

One-shot tick for cron/Task Scheduler: `bun run cli -- tick --probe`.

## Deploy files in this folder

- `.env.example` — copy to `graft.env` or use with systemd/Docker.
- `Dockerfile`, `docker-compose.yml` — single container, `/data` volume, loopback port.
- `deploy/Caddyfile` — HTTPS reverse proxy exposing only public paths.
- `deploy/graft.service` — systemd unit for a Linux box or VM.
- `deploy/cloudflared.yml.example` — Cloudflare Tunnel ingress allowing only `/health` and `/v1/sponsors/*`.
- `docs/graft-registration-runbook.md` — zero-card launch steps, operator-only registrations, sponsor sales checklist.

## Backup / restore

`graft backup --out C:\Backups\graft.sqlite` (or automatic daily copies in `<data>/backups`).
Restore: stop GRAFT, copy the backup over `<data>/graft.sqlite`, start GRAFT. The
signing key lives in the `meta` table, so a restored ledger keeps signing manifests
with the same pinned public key.

## Verification

```bash
cd services/graft
bun test --timeout 30000
bunx tsc --noEmit
```

Covers store/bucket rollover, scheduler ordering, manifest signing/verification,
proxy streaming/failover/mock, manager tick, registration checklist, HTTP auth/routes, CLI.
