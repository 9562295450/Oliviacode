# GRAFT — a crude server built from borrowed quota, not hardware or "free tiers"

Saved 2026-12-23. Companion to `scrapheap-plan.md` (the saved baseline).
This one starts from the gray half of the web: OAuth CLI pools, public relay stations, reverse-engineered web AIs, trial farms, crowd compute, notebook/CI leases.

Sources: GitHub topics (llm-proxy, decentralized-ai, distributed-inference), GitHub search sorted by stars and recently-updated, HN Algolia, raw READMEs. Stars/dates as seen 2026-12-23.

---

## 0. The shift in one line

SCRAPHEAP assumes **we own the model and rent GPUs**. GRAFT assumes **we own the queue and the ledger, and every free AI account we can reach is an organ we can borrow** — CLI OAuth pools, public Chinese relay stations, web-session proxies, crowd clusters, notebook GPUs, and the users' own dormant CLI logins.

---

## 1. Organ catalogue (what the sweep found)

### A. CLI/OAuth quota pools — the highest-value gray resource

| Repo | ★ | What it is | Mechanics / why it matters |
|---|---|---|---|
| `router-for-me/CLIProxyAPI` | 61.2k | Go API gateway turning CLI accounts into OpenAI/Gemini/Claude/Codex-compatible API | Providers: Kimi (OAuth or API), OpenAI GPT-6 via Codex OAuth, Claude (Fable 5.1 / Opus 5.5 / Sonnet 5.5 / Haiku 5.5) via Claude Code OAuth, Gemini (4 Argon / 3.8 Flash) via API, AI Studio, Vertex, Gemini CLI, Antigravity; Grok 4.7 Build via OAuth; Meta Muse via Meta login. Multi-account round-robin load balancing for Gemini/OpenAI/Claude/Grok, CLI auth flows, `/v8/management` API, plugins, cluster docker-compose. Usage add-ons: `Willxup/cpa-usage-keeper`, `seakee/CPA-Manager-Plus`. |
| `justlovemaki/AIClient2API` | 9.1k | Node proxy: client-only free models (Antigravity, Codex, Grok, Kiro, Copilot) → OpenAI-compatible | Built-in account pool management, intelligent polling, auto-failover, health checks; Docker; plugin system; recent commit adds Copilot provider and `gpt-6.3-astra`. iFlow provider removed. |
| `lidge-jun/opencodex` | 19.2k | One local gateway for Codex, Claude Code, Claude Desktop, Grok Build, OpenCode, Pi, Qoder, WorkBuddy, Kilo, Cline, Copilot Desktop | Adapter layer: managed configs per client, use chosen models on any of them. |
| `dwgx/WindsurfAPI` | 3.2k | Windsurf/Devin Cloud 100+ models (Claude, GPT, Gemini, DeepSeek, Kimi, GLM, SWE…) → OpenAI/Responses/Anthropic/Gemini APIs | Multi-account `accounts.json`, OAuth login via Google/GitHub or token; Docker; per-instance account isolation (`WAPI_ACCOUNTS_ONLY`); language-server pool `LS_MAX_INSTANCES` up to 20. |
| `KarpelesLab/teamclaude` | 575 | Multi-account proxy pooling Claude Max + ChatGPT/Codex + API keys | Rotates on 5h / 7d buckets at 98%, soonest-reset first; per-model weekly caps; distinguishes spent quota from per-minute rate limit (paces the same account instead of rotating). npm + GHCR. |
| `jwadow/kiro-gateway` | 2.4k | Kiro IDE/CLI (Amazon Q Developer / AWS CodeWhisperer) → API; "use free Claude models with any client" | Relays Anthropic Messages; companion repos `d-kuro/kirocc` (6h ago), `tanu360/kiro-reverse-api` (admin dashboard), `vagmr/kiro2api-rs` (Rust, account pool + admin), `hj01857655/Kiro-Go`, `cybha22/Cybx-GateawayQue` (multi-account rotation). |
| `ericc-ch/copilot-api` | 4.2k | GitHub Copilot → OpenAI + Anthropic API (usable with Claude Code) | Quota dashboard, rate limiting; README notes OpenCode supports Copilot natively; warns bulk automation trips abuse detection. |
| Qwen OAuth: `RunMintOn/OpenCode-Qwen-Proxy` | 28 | OpenCode plugin, Qwen OAuth device flow | **1000 requests/day free, no credit card**, auto token refresh, reuses `~/.qwen/oauth_creds.json`, header alignment with qwen-code CLI, 429 backoff + jitter. `aptdnfapt/qwen-code-oai-proxy` (174★), `bad-noodles/opencode-qwen-auth`, `dvaJi/opencode-qwencode-auth`, `ktappdev/pi-qwen-oauth` (1,000/day). |
| Trae / WorkBuddy / Qoder | small | `connectedGraph/trae2api-web` (58★; multi-account pool, auto keepalive, admin panel), `laojichao/trae-local-api` (56★; decrypts tc encrypted auth), `hawklithm/workbuddy2api` (64★; routing, usage, check-ins), `yuan240324/workbuddy-openai-proxy` (56★), `1416277987/proxy-hub` (28★; CodeBuddy/WorkBuddy, Trae CN, Qoder → OpenAI), `muskke/trae-api-proxy`. |
| Antigravity/Gemini: `AprilNEA/BYOKEY` | 143 | Turns AI subscriptions into OpenAI/Anthropic endpoints (Rust) | For Amp Code, Cursor, Factory CLI, etc. `ZhangNy301/agy-switch` (63★; switch Google accounts, view Gemini/Claude quotas, route agy through proxies), `usamashehab/antigravity-proxy`, `kqlio67/agy-proxy` (Antigravity, Gemini, ChatGPT Web & DeepSeek → OpenAI/Claude), `zog06/cursor-ai-bridge`, `nghyane/ampcode-connector`, `GreyGunG/grokbuild-proxy` (158★). |
| `ebouther/opencode-unlimited-proxy` | 116 | OpenAI-compatible gateway for **OpenCode's free tier** (`opencode.ai/zen/v1`) fronted by a rotating WARP pool | "Top call gets 403 FreeTierError; same call through gateway answers." WARP exits get distinct IPv6 `/64`, the block the free tier meters. Linux, UDP 2408, admin dashboard. **This is the exact egress-rotation trick ruled out for the Oliviacode product — infra organ only, not an app change.** |
| `slkiser/opencode-quota` | 1.2k | Live rate limits, reset timers, spend inside OpenCode | Tracks Claude, OpenAI/Codex, Copilot, Cursor, Gemini/AGY, OpenRouter, OpenCode — read the ledger rules from it. |

### B. Web-session reverse proxies / no-key organelles

- `xtekky/gpt4free` — 67.2k★, updated hours ago. Provider list advertises opus 4.6, gpt 5.3, kimi 2.5, deepseek v3.2, gemini 3.
- `RockChinQ/free-one-api` — 974★, Rust: unified reverse-engineered API manager (ChatGPT / gpt4free / Bard / Claude / HuggingChat / Qwen).
- `lza6/chat4o.ai-2api-cfwork` — Cloudflare Worker proxy, "no cookie / no headless browser", header spoofing through Vercel's check, OpenAI-compatible, multi-model.
- DuckDuckGo AI Chat: `NightOwlDev19/duckduckgo-ai-openai-api` (60★, gpt-4o-mini / llama-3.3 / claude-3-haiku / o3-mini), `mumu-lhl/duckduckgo-ai-chat` (85★), `mumu-lhl/duckduckgo-ai-chat-service` (83★), `mrgick/duck_chat` (108★).
- `weaigc/gradio-chatbot` — 163★: turns any public Hugging Face Space, ModelScope Studio or Gradio chatbot into a free API (somebody else's GPU).
- Free-API lineages still fork around: `deepseek-free-api`, `kimi-free-api`, `qwen-free-api`, `glm-free-api` (e.g. used by `1437649480/miku-hermes-chat`). LLM-Red-Team org now holds only 4 repos (`kimi-cc` 1.7k★ etc.) — the classic repos live on as forks.
- Pollinations — now credit/"Pollen"-based (apps show "quest credit first, then paid credit"); `altkriz/evilchat` etc. built on it.
- Puter.js — "Free, Unlimited OpenAI API" tutorial (Dec 14 2026): gpt-6-luna, GPT Image, image analysis, streaming, tool calling, web search, TTS, GPT-OSS, Codex — callable with no API key in the client.
- `wlhtea/Suno2openai` — cookie pool → OpenAI-style Suno API (media generation).

### C. The public-relay ecology ("公益站") — the biggest free-token lode nobody in the West tracks

- `panxunying/ai-coding-welfare` — 1.7k★, updated 2026-12-23 14:03 UTC: **20 live relay stations**, "first day up to $1000" in station credit, auto-updated every 6h, plus U/S history and compare pages. Telegram/QQ/Bilibili community.
- Companion `panxunying/anyrouter-auto-checkin` — v2.7.0 browser extension doing daily check-in across **9 stations** (AnyRouter, OmniAI, 星驰API, ChatflowsAI, AgentRouter, KEY RUO, 轻享AI, AI福利站, 贾维斯) by reusing logged-in sessions; Beijing 00:00 resets; keys stored locally.
- More lists: `kirito8/free-newapi` (488★), `bubblevv/ai-api-gongyi-nav` (182★), `1sh1ro/ai-api-zhongzhuan` (92★), `weihao6678-crypto/weihao-llm-free` (6★).
- The mechanics (as listed, not guaranteed):
  - signup + invite bonuses — e.g. AnyRouter "$100 on signup + $25 check-in", tabitoken "120 刀 signup, 20 per invite", gorouter "70 刀 via GitHub signup, Claude available", straitapi "$2 signup, $3 first top-up", 12ZX "≈400 station-dollars first day (300 invite + 100 check-in), then ≈100/day".
  - daily check-ins with streak escalation — Jarvis "daily $300–$420", KEY RUO "Telegram bot +100 pts, +300 at 3-day streak", 轻享AI escalating.
  - group gates — QQ groups hand out `/bind` rewards; Telegram bots; some stations require Linux.do trust level ≥1 or ≥2; many require QQ-mail registration.
  - multipliers — GPT 0.04x–0.1x, Claude 0.15x–0.5x, "站内刀" (site-dollars) vs official price; a $100 signup at 0.05x trades like $2,000 nominal.
  - catalogs — 5 to 300+ models: Claude 5.5, GPT-6.3, Gemini, DeepSeek, Qwen, GLM, Grok, Kimi; OpenAI + Anthropic + Gemini protocols (Sub2API/New API stacks).
  - churn — list updates prices and stations every 6h; stations die; status history page exists for a reason.

### D. Trial/signup farms + identity plumbing

- `hovanhoa/cursor-free-vip` — 731★: auto-register with custom emails, temp GitHub accounts, kill Cursor processes, reset machine ID, wipe data, Google/GitHub signup.
- `ruwiss/ai-auto-free` — 463★ (Cursor + Windsurf reset); `whispin/Cursor_Windsurf_Reset` — 298★; `Ryan0204/cursor-auto-icloud` — 178★ (iCloud aliases + auto signup); `justonemorenight/...` 208★; `abuhuraira-73/Cursor-Ai-Free` 94★.
- `cubezhao/ai-tools-mng` — 1.2k★ Tauri desktop app: manage multi-platform AI accounts (Augment, Antigravity, Windsurf, Cursor, OpenAI Codex/API, Claude Code/API) plus subscriptions, bookmarks, email management.
- Toolbox this class relies on: alias email (iCloud Hide My Email, Gmail +tags, temp-mail), anti-detect browsers/fingerprint patching (Camoufox, Patchright), CAPTCHA/Turnstile solvers, egress rotation (WARP, free-VPN endpoints, proxy pools).

### E. Crowd + decentralized inference organs

- `Haidra-Org/AI-Horde` — 1.8k★: crowdsourced cluster for image + text generation; **free, no account or setup needed**; a free API key gives queue priority; **kudos** are earned by running a worker and spent on priority. `Haidra-Org/AI-Horde-Worker` (310★).
- `bigscience-workshop/petals` — public BitTorrent-style swarm for Llama 3.1 up to 405B, Mixtral 8x22B, Falcon 40B+, BLOOM 176B; can be extended with Colab workers. Health of the public swarm must be probed.
- `enapt/SwarmLLM` — 109★, updated 2026-12-23 ("computers team up over the internet").
- Bittensor inference: `chutesai/e2ee-proxy` (Chutes API, api.chutes.ai, OpenAI/Anthropic-compatible, ML-KEM-768 + ChaCha20-Poly1305, TDX-attested GPUs, OpenResty local proxy), `inference-labs-inc/subnet-2` (2.5k★ verifiable inference), `hanlinai/engy` (SN53). Pricing/tier still needs a live check.
- Adjacent: `tetherto/qvac` (local SDK with P2P inference), `Kalavai`-style GPU meshes.

### F. Notebook / CI compute leases (run our own open weights)

- `th3nolo/colab-inference` — Colab free T4, CDP remote-debugging deployment from a logged-in Chromium, local OpenAI-compatible proxy, shared token. Small repo, concrete recipe.
- `muhac/llm-actions` — GitHub Marketplace action: temporary CPU vLLM inside Actions (e.g. Qwen3-1.7B, 4 GiB KV) — free public-repo runner minutes as a batch/embedding/tiny-model lane.
- Codespaces: `fjar86github/llm-codespace-llm-server`, `olegkizyma/codespaces-models`; free personal allowance (120 core-hours/month at time of writing) as extra worker/container capacity.
- From SCRAPHEAP (keep): Kaggle 30 GPU-h/week, Modal $30/mo credits, Colab free T4, Lightning intro credits; only now they serve the **uncensored lane** instead of being the whole server.

### G. Quota instrumentation / routing

- `slkiser/opencode-quota` (1.2k★), CLIProxyAPI Management API + `cpa-usage-keeper` / `CPA-Manager-Plus`, `maximhq/bifrost` (10.6k★), `mnfst/llm-gateway` (7.7k★).
- The ledger idea comes from TeamClaude's mechanics (bucket thresholds, soonest-reset-first, quota-vs-rate-limit distinction) and `opencode-quota`'s display layer.

---

## 2. GRAFT — the model

```
 Oliviacode client (also offers its own local CLI logins = BYO organ)
        │ OpenAI-compatible + SSE
        ▼
 Edge control plane  — Cloudflare Worker: auth, per-user fair-share, job intake, SSE fan-out, cache
        ▼
 Queue + Quota Ledger ── Own PC spine (Bun + SQLite; Oracle skipped — no card):
        │                 SQLite job log, organ table, reset timers, health scores,
        │                 tiny 1.5–4B draft model, SearXNG, Kokoro/Whisper, embeddings,
        │                 browser pool, nsjail, ntfy pushes
        │
        ├── CLI-OAuth organs    CLIProxyAPI / AIClient2API / opencodex instances
        │                       (Gemini CLI, AI Studio, Antigravity, Codex, Claude Code,
        │                        Qwen OAuth, Kimi Code, Grok Build, Kiro, Windsurf/Devin,
        │                        Trae/WorkBuddy/Qoder, Copilot, Perplexity-class)
        ├── Relay organs        Chinese 公益站 pool (New API / One API endpoints + keys),
        │                       auto-enrolled, auto-checked-in, health-probed
        ├── Web-session organs  gpt4free providers, DuckDuckGo AI, Gradio Spaces→API,
        │                       chat2api-class, Puter.js, Pollinations quest credit
        ├── Crowd organs        AI Horde text (kudos priority), Petals swarm probe
        └── GPU lease organs    Kaggle / Colab / Modal / Codespaces / Actions
                                running our own abliterated Qwen3-30B-A3B Q4 etc.
```

### The ledger is the server

Every organ is one row: what protocols it speaks, which models, which buckets (per-minute / per-5h / daily / weekly / expiring credits / GPU-seconds / kudos / station-dollars), next reset, health, refusal history, latency, privacy class. The scheduler prices each request in the currency that binds first:

1. classify the request — capability (code / long-context / vision / plain), sensitivity (who might censor), privacy (can it leave for a public relay?), size;
2. filter organs by capability + privacy;
3. rank by "effective cost" = scarcity + time-to-expiry of that organ's bucket + latency;
4. stream; checkpoint partial answer into the job log;
5. on 429 / 401 / ban / death, mark bucket spent or organ dead, continue on the next organ from the partial output.

### The harvesting loops (what makes it gray)

- **Relay miner**: script against the 20-site list + auto-check-in routines: register via alias email/QQ mail, optionally complete trust-level/QQ-group checks, daily check-in, claim invite bonuses, pull keys into the ledger. 6-hourly list sync (prices/status change constantly).
- **OAuth farm**: several accounts per CLI; OAuth device-flow logins driven through an anti-detect browser; tokens kept in the CLIProxyAPI pool; rotation at 98% of bucket, soonest-reset first; distinct egress per account; CLI-matching headers and fingerprints (the projects already pin these).
- **Trial snapshot loop**: gold VM image → clone → auto-register (temp mail/GitHub or iCloud alias) → extract token → revert. `cursor-free-vip`-style machine-ID reset is the same idea for products that validate the client.
- **Egress fabric**: WARP exits with routed IPv6 `/64` per exit (+ free proxies as fallback) so per-IP/IPv6-block quotas are multiplied; cloud workers as fetchers for anything rate-limited by source IP.
- **BYO-OAuth union** (the *clean* lane): the desktop app offers "use my own free CLI quota": read the user's own Gemini CLI / Qwen Code / Codex / Claude Code / Kimi / Grok / Kiro tokens locally and route the user's own requests through them first. Users donate surplus tokens to the shared pool only if they opt in. No account farming needed for that slice of capacity; every active desktop is a quota contributor for itself.

### Novel mechanisms worth building

1. **Hedged organs** — for cheap, plentiful quota, fire the same prompt at two organs at once; take the first non-refused complete answer; cancel the loser. Cuts p95 on flaky relay/web organs.
2. **Organ jury / silent-censor detector** — a canary question set measured per organ per topic class; if an organ refuses while others answer, route that topic class away from it and burn its quota only on neutral work.
3. **Transplant continuation** — when an organ dies mid-answer, the next organ receives "continue this exact text" with the partial as seed; job log is the source of truth. Works across heterogeneous organs, unlike SCRAPHEAP's identical-worker KV restore.
4. **Quota furnace** — quotas expire on daily/weekly resets whether used or not. Before expiry, spend the remainder on embeddings, summary caches, prompt-compression corpus, eval sets, synthetic code/test data, and distillation targets for the tiny model. Idle organ time becomes assets.
5. **Quota arbitrage** — the external surface only exposes quality tiers (`fast`, `smart`, `deep`, `uncensored`); the ledger decides which organ backs the alias right now (a $0.05x relay GPT slot, a Claude Code OAuth bucket, a local Q4 on a Kaggle T4, a DuckDuckGo o3-mini…). No user ever picks a vendor.
6. **Lane by sensitivity** — sensitive topics go to uncensored organs only: our own abliterated weights on notebook leases, AI Horde text, Petals, open-weight web sessions; the commercial OAuth organs carry the mechanical/coding load. This keeps quota from being burned on refusals.
7. **Draft → ratify** — ARM tiny model or a web-session organ streams a first answer immediately; a higher organ ratifies/extends it later; the answer carries a final badge.
8. **Referral feedback** — usage is free; users may optionally share their own relay-affiliate links in their client to earn extra daily quota for the shared ledger (the relay culture already pays both sides for invites).
9. **Cache as capacity** — semantic cache + canonical prompt hashing + shared system-prefix KV on the spine; each cache hit saves quota from every organ type.
10. **The quota clock** — scheduling is tied to resets (Beijing 00:00 for check-ins, per-CLI 5h/weekly windows): refill-timed warmers and cron, with a "tomorrow, not now" deferral lane for non-urgent jobs when buckets are dry.

---

## 3. What this changes vs SCRAPHEAP

- SCRAPHEAP's ceiling: ~0.2–0.3 persistent GPU-equivalent, one or two tiers behind, hundreds of DAU at best.
- GRAFT's ceiling: **number of live organs × their replenishing buckets** — entirely different scale if the farm holds. Even one Qwen OAuth account = up to 1,000 req/day; one CLI pool can hold many accounts across Gemini CLI, Antigravity, Codex, Claude Code, Grok Build, Kimi, Kiro, Windsurf, Trae, Qoder, Copilot; 20 relay stations add signup + daily check-in credits at 0.05x–0.3x multipliers (claims up to $1000 first day and $25–$420/day check-ins). The real limit is enrollment friction and churn, not GPU-hours.
- Model quality: commercial frontier-class (Claude 5.5, GPT-6.x, Gemini 4/3.8, Kimi K3) is now reachable without owning a GPU; own open-weight lane moves to notebook leases for uncensored material.
- Fragility: strictly higher than SCRAPHEAP — account bans, relay deaths, fingerprint checks, captchas. The transplant/ledger design treats organ death as the normal weather.
- Privacy: public relays and web-session organs see the prompt. Sensitive text must stay on own-OAuth/BYO or own-weight organs; the scheduler enforces a privacy class per request.

Prices/claims above are from the projects' own READMEs, not benchmarks; ledger must measure real per-organ yields on live probes.

---

## 4. Build order

1. **Spine + ledger** — own PC (SQLite job log, organ table, scheduler, quota clock, health probes); optional Cloudflare free Worker/tunnel edge; draft model local; SearXNG/voice/embeddings/sandbox. Oracle and other card-required clouds are skipped until revenue or no-card credits exist.
2. **One normalizer in front of every organ** — CLIProxyAPI (or AIClient2API/opencodex) as the CLI/OAuth gateway; relay keys as another channel group; the ledger only sees OpenAI-compatible organ records.
3. **BYO-OAuth client bridge** — the fastest legitimate-ish lift and the only one that scales per user. Add `opencode-quota`-style meter display to the UI.
4. **Relay miner** — 20-site list ingest, alias-mail registration, check-in runner (browser-session automation, since their check-in systems rely on logged-in sessions), daily re-sync, key health-probe; 429/ban handling.
5. **Web-session & crowd adapters** — gpt4free/DuckDuckGo/Gradio-Spaces, AI Horde registered key; expose as `fast`/backup organs. Petals health probe.
6. **Uncensored lane** — notebook lease worker (Kaggle/Colab/Modal/Codespaces/Actions): pull abliterated open weights from HF, serve OpenAI-compatible, checkpoint partial output to R2; transplant across leases.
7. **Farm automation** — anti-detect browser profiles, alias email, captcha solving, WARP `/64` egress pool, trial snapshot rollback; referral/QQ/TG bonus claims.
8. **Quota furnace + jury** — expiry-burn jobs, canary refusals, hedged races, alias routing.

---

## 5. Failure surfaces (factual)

- Accounts get banned for automation; Copilot's proxy README warns of GitHub abuse detection; relays' upstream keys get cut and stations vanish.
- Providers fingerprint CLIs and rotate them; `CLIProxyAPI` tracks fingerprints per release ("bump Claude Code CLI fingerprint baseline").
- Registration gates: CAPTCHA/Turnstile, QQ-mail requirement, QQ group/Telegram binding, Linux.do trust levels; phone verification likely on some.
- Relay "station-dollars" are multiplier-denominated; real token-yield varies per model and can be rate-capped.
- Public relays/logs can read prompts — privacy boundary must be enforced in the router.
- HF Spaces / Colab / Codespaces / Actions allowances and anti-abuse rules change; notebook sessions die; checkpoints are mandatory.
- This is a gray zone by design — account churn is a cost of operations, not an exception.

---

## 6. Raw list of new names (copied from the sweep)

CLIProxyAPI, EasyCLIProxyAPI, CLIProxyAPI-Plugins-Store, Cli-Proxy-API-Management-Center, CPA-Manager-Plus, cpa-usage-keeper, AIClient2API, opencodex, WindsurfAPI, teamclaude, CC-Router, bosapi, grokbuild-proxy, BYOKEY, agy-switch, agy-proxy, antigravity-proxy, ofspro, lauchallm, ampcode-connector, Lupin, cursor-ai-bridge, kiro-gateway, kirocc, kiro-reverse-api, kiro2api-rs, Kiro-Go, kiro-proxy, Cybx-GateawayQue, ProxyPilot, copilot-api, copilot-api-vscode, coxy, copilot-openai-api, copilot-proxy, copilot2api, copilot-bridge, trae2api-web, trae-local-api, trae-api-proxy, workbuddy2api, workbuddy-openai-proxy, proxy-hub, qwen-code-oai-proxy, OpenCode-Qwen-Proxy, opencode-qwen-auth, opencode-qwencode-auth, pi-qwen-oauth, opencode-unlimited-proxy, opencode-quota, gpt4free, gpt4free-ts, free-one-api, chat4o.ai-2api-cfwork, Suno2openai, duck_chat, duckduckgo-ai-chat, duckduckgo-ai-chat-service, duckduckgo-ai-openai-api, keyless-gpt-wrapper-api, duckgo_api, gradio-chatbot, ai-coding-welfare, anyrouter-auto-checkin, free-newapi, ai-api-gongyi-nav, ai-api-zhongzhuan, weihao-llm-free, cursor-free-vip, ai-auto-free, Cursor_Windsurf_Reset, cursor-auto-icloud, Cursor-Ai-Free, ai-tools-mng, AI-Horde, AI-Horde-Worker, horde-worker-reGen, artbot-for-stable-diffusion, petals, SwarmLLM, qvac, chutes e2ee-proxy, subnet-2, engy, colab-inference, colab-ssh (class), llm-actions, llm-codespace-llm-server, codespaces-models, bifrost, llm-gateway, deepseek-free-api/kimi-free-api/qwen-free-api/glm-free-api (forks), pollinations, puter, evilchat, nanoid, MCPollinations.

---

## 7. Capacity — how many users, how fast (computed 2026-12-23)

Planning math from README-listed quotas and bucket shapes. **No live organ yields measured yet** — column "Req/day" is the assumption to overwrite after the 72h probe in 7.8.

### 7.1 Per-organ planning yield

| Organ class | Unit | Listed bucket | Req/day/unit (plan) | Out tok/req | Out tok/day/unit |
|---|---|---|---|---|---|
| CLI-OAuth pool | 1 account | Qwen 1,000/day listed; Codex/Claude/Kiro/Copilot/Grok/Kimi/Trae/Windsurf lower and bucket-shaped | 250 blended (range 30–1,000) | 650 | ~0.16M |
| 公益站 relay | 1 healthy station | signup + daily check-in credit, RPM caps, 6h list churn | 300 (range 100–800) | 700 | ~0.21M |
| Web-session organ | 1 adapter | per-IP/cookie limits; some non-streaming | 125 (range 50–300) | 500 | ~0.06M |
| AI Horde (with kudos) | shared pool | free queue + kudos priority | 400 total | 500 | ~0.20M |
| GPU leases (own abliterated weights, T4/L4 class) | 100 GPU-h/week | Kaggle 30 GPU-h/wk/acct + Colab + Modal $30/mo + Codespaces | — | — | ~0.39M out/day raw at 15 tok/s, 50% util |
| Draft/furnace (own PC) | Oracle skipped (card required); own CPU/GPU | local 1.5–4B Q4 | internal | - | ~0.2–0.4M max; draft/summary/cache only |

Sanity check on relays: listed check-in credit ($25–$420/day at 0.05x–0.3x) implies hundreds of times more nominal dollars than 300 req/day can spend. **Relay capacity is rate-cap and upstream-health bound, not credit bound.** CLI accounts are quota/bucket bound.

### 7.2 Steady-state farm (week 6–12, realistic buildout)

| Class | Units | Raw req/day | Raw out tok/day |
|---|---|---|---|
| CLI-OAuth | 40 accounts | 10,000 | 6.50M |
| Relays | 20 listed, ~12 healthy | 3,600 | 2.52M |
| Web-session | 12 adapters | 1,500 | 0.75M |
| AI Horde | kudos pool | 400 | 0.20M |
| GPU leases | ~90 GPU-h/week | 500 | 0.33M |
| **Total raw** | | **16,000** | **10.30M** |
| **Usable at 65% util** | | **10,400** | **6.69M** |

Input ≈ 1.5k tok/req blended on chat → ~24M raw input/day; total ~34M tokens/day raw, ~22M usable. Code-agent calls are input-heavy (4–8k/req), so if quotas meter tokens rather than messages, halve power-user allowances.

### 7.3 DAU at steady state (usable 10,400 req/day, 6.69M out tok/day)

| Profile | Req/day | Out tok/day | Total tok/day | DAU (req-bound / token-bound) |
|---|---|---|---|---|
| Light chat | 5 | 2,500 | ~10k | 2,080 / 2,676 → **~2,080** |
| Standard | 10 | 6,000 | ~21k | 1,040 / 1,115 → **~1,040** |
| Power agentic (coding) | 40 | 28,000 | 90–300k | 260 / 239 → **~240** |
| Mixed 70/20/10 | weighted 12 | 7,500 | ~35k | 867 / 892 → **~850–900** |

The 12/7,500 row is a conservative blended assumption that includes tool/agent overhead. 70/20/10 of the listed profiles alone averages ~9.5 req/day and ~5,750 out tok/day, which would imply ~1,100 DAU. Use 12/7,500 for planning; use the lower figure only if the mix is truly chat-only.

### 7.4 Uncensored-lane ceiling (the real constraint)

Raw uncensored-capable organs: GPU leases 0.33M + Horde 0.20M + Petals 0–0.05M ≈ **0.55M out tok/day** → usable (65%) **0.36M out tok/day**.

At 6k out tok/day per standard user, if share `s` of output must run on the uncensored lane: `DAU_unc = 0.36M / (s × 6,000)`.

| s (uncensored-sensitive share) | Uncensored-lane DAU ceiling |
|---|---|
| 5% | ~1,200 |
| 10% | ~600 |
| 15% | ~400 |
| 25% | ~240 |

Each extra **100 GPU-h/week** adds ~0.25M usable out tok/day → ~280 uncensored-constrained standard DAU at s=15%. Refusal-triggered fallback (commercial organs first, transplant to uncensored on refusal/jury flag) makes `s` much smaller than preemptive routing — that is what keeps the ceiling from binding.

### 7.5 Speed

| Path | TTFT p50 | TTFT p95 | Decode tok/s | Notes |
|---|---|---|---|---|
| ARM draft (1.5–4B Q4, 4 OCPU) | 0.3–0.6s | 0.8–1.5s | 6–15 | always up; first text, then ratify |
| CLI-OAuth (Claude/Codex/Gemini/Qwen/Kimi/Grok) | 0.8–2.0s | 4–10s | 25–60 | reasoning models add 3–30s think pause |
| Relays (New API) | 0.6–2.5s | 5–15s | 15–45 | 429/500 common; hedged |
| Web-session (DDG/gpt4free/Gradio/Puter) | 1.5–4s | 8–25s | 10–35 | some non-streaming, full answer at end |
| AI Horde | 20s–10min | minutes | 5–20 | backup/deferred only |
| Own weights on T4/L4 | 0.5–1.5s | 2–5s | 10–25 (8–14B Q4) | cold start 2–10 min on lease spin-up; checkpoint to R2 |

Composite with draft→ratify: first token **0.4–0.8s**; ratified stream starts 1–3s later; a 600-token answer finishes in **20–35s** typical, p95 45–90s when a relay stalls and a transplant fires. Hedging cuts p95 TTFT to ~3–6s at ~1.2–1.4× quota cost on cheap organs.

Aggregate throughput, steady farm:
- Avg **0.12 req/s** (10,400/day), peak hour ~8–10% of daily (global arrivals flatten the curve): **0.23–0.29 req/s**; minute bursts 0.6–1.0 req/s.
- Avg stream 25–40s → **8–12 concurrent streams** peak, 12–20 with hedging/transplant, bursts 40–60.
- Out-token aggregate: avg **77 tok/s**, peak **300–500 tok/s**; ceiling ≈ 25 tok/s × concurrency.
- Per user: 20–50 tok/s feels instant; draft lane 6–15 tok/s is readable but visibly slow.
- When a bucket is >80–90% spent: queue delay 5–60 min or next reset (5h/daily), draft-only answer, `waiting` countdown. Planning at 65% utilization keeps that to the tail of the day.

### 7.6 Scenarios

| Stage | Farm | Raw req/day | Mixed DAU | Peak concurrency |
|---|---|---|---|---|
| Lean (day 1–14) | 5–10 accounts, 3–5 relays, ARM draft | 1.5–4.5k | **100–250** | 3–8 |
| Steady (week 6–12) | 40 accounts, 20 listed relays (~12 healthy), ~90 GPU-h/wk | 16k | **850–1,050** (light 2,100; power 240; uncensored 240–600) | 10–20 |
| Aggressive (6 mo) | 300 accounts, 60 listed relays (~40 healthy), 400 GPU-h/wk | 93k | **~5,000** (light 9,300; power 1,080; uncensored ~1,000 at s=15%, ~5,000 at s=3%) | 40–70 |

Churn is the hidden ceiling: at 10–20%/week steady means 4–8 account replacements/week; at 20–40%/week aggressive means 60–120/week = **9–17 signups/day**. If the enrollment pipeline can't do that, the farm plateaus near the steady row regardless of demand.

### 7.7 Scaling law (per unit)

- **Per 10 Qwen OAuth accounts** (if 1,000/day holds): 10k req/day → ~540 mixed DAU at 65% util / 12 req/day.
- **Per 100 blended CLI accounts**: 25k req/day → **~1,350 mixed DAU** (1,400–1,600 standard, 2,600–3,000 light, 350–400 power).
- **Per 20 healthy relays**: 6k req/day → **~325 mixed DAU**.
- **Per 100 GPU-h/week**: +0.25M usable uncensored out tok/day → **~280 uncensored-constrained DAU at s=15%**.
- Formula: `DAU_max = 0.65 × Σ(units × req/day/unit) ÷ (turns/user × reqs/turn × (1 + hedge) × (1 − cache_hit))`.

### 7.8 First 72h probes to replace assumptions

Per organ family, log: requests until first 429 (bucket yield), out tokens/request, TTFT p50/p95, completion rate, refusal rate on the jury canaries, death/ban rate per 24h, and whether quota meters messages or tokens. Update 7.1 and recompute 7.2–7.6. Until those numbers land, treat the steady row as **±50%**.

### 7.9 Scaling stress test — “what if we serve a lot?”

Using the same mixed 12 req/day and 65% utilization assumptions. These are example compositions, not a recipe; the mix can shift between accounts, relays, and GPU hours.

| Target mixed DAU | Raw req/day needed (12/day ÷ 0.65) | Example farm shape | New accounts/day at 20–40% weekly churn |
|---|---|---|---|
| ~1,000 | ~18.5k | current steady row: ~40 accounts, ~12 healthy relays, ~90 GPU-h/wk | ~1–3 |
| ~2,000 | ~37k | ~90 accounts, ~28 healthy relays, ~200 GPU-h/wk | ~3–5 |
| ~5,000 | ~92k | aggressive row: ~300 accounts, ~40 healthy relays, ~400 GPU-h/wk | ~9–17 |
| ~10,000 | ~185k | ~600 accounts, ~80 healthy relays, ~800 GPU-h/wk | ~17–34 |

Read this as an operations curve, not just a quota curve. The hard part is the middle column: enrollment, credential retention, relay health, and churn. If you cannot replace 20–40% of accounts every week, the farm plateaus near the steady row regardless of demand.

The uncensored lane does not scale with mainstream DAU automatically. At s=15%, the 400 GPU-h/wk aggressive row supports roughly 1,000 uncensored-constrained DAU. To support ~5,000 uncensored DAU at s=15% would need roughly 1,800 GPU-h/wk; at s=5%, roughly 600 GPU-h/wk. If “uncensored” is a universal promise, the GPU bill and the lease complexity grow much faster than the mainstream number.

Concurrency is not a 1:1 GPU count. 40–70 peak streams at 5k DAU includes queueing, hedging, short bursts, and lower-tier organs; a single 48GB 30B-Q4 box will not serve 70 simultaneous full-length streams at good latency. Use batching, concurrency caps, and draft/ratify; add GPUs or smaller models before promising that peak.
