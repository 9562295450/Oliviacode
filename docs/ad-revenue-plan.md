# Sponsor/ad plan — will it work, which network, what the math says

Saved 2026-12-23. Context: Oliviacode v2.3.1, Electron 44 + SolidJS, MIT, privacy-focused, global users; GRAFT steady projection ~850–1,050 mixed DAU.

## 0. Verdict

**Conditional yes as a bootstrap; no as a server-funding engine by itself.**

- The plan works only if "ads" means **labeled, static sponsor slots** sold direct or through a privacy-first developer network — not behavioral ad-tech inventory.
- At 1,000 DAU, display-network revenue is roughly **$60–$400/mo**. Direct sponsor slots can do **$500–$2,000/mo** if 1–2 sponsors are actually sold. Supporter tips add **$25–$75/mo**.
- A rented 48 GB GPU is roughly **$450–$1,100/mo**; an A100/H100-class rental **$1,100–$2,200/mo**; owned server hardware is **$3k–$15k+ capex** plus colo/power. Ads do not reach capex at current scale.
- Order of operations matters: **supporter/direct-sponsor cash → paid inference credits and rented GPU hours → owned "real servers" only after 3 months of recurring revenue covers 6 months of costs.**
- The announcement is directionally right, but "real servers from ad revenue" should be stated as a later milestone. The near-term revenue target is replacing fragile free lanes and the free GPU lane with **paid credits/rented GPU time** — not buying hardware.
- Bigger risk than network approval is **audience trust**: privacy/OSS/uncensored users are unusually ad-hostile. One tracking pixel or auto-refreshing banner costs more users than it earns dollars. First-party, static, no scripts, no cookies, obvious "Sponsored" label, and a real ad-free toggle are non-negotiable.

## 1. Ad-network shortlist

| Network | Fit | Verdict |
|---|---|---|
| **Direct sponsor slots** (you sell flat monthly placements to AI infra / GPU / inference API / privacy / dev-tool vendors) | Perfect content fit, no approval gate, no tracking, static creative, can start at any audience size, highest effective CPM | **Primary.** Build this first. 2–3 creatives, flat fee, direct contract. |
| **EthicalAds** (ethicalads.io) | Developer/OSS audience, contextual text/image ads, privacy-first, no cookies; has a publisher program; may also run direct sponsorships | **Best network candidate.** Apply; explicitly ask whether Electron desktop apps count as approved inventory and whether the app's content category is acceptable. |
| **Carbon Ads / BuySellAds** | Curated developer audience, strong CPMs, but web-publisher focused, traffic thresholds and brand-safety review; likely strict on uncensored-AI adjacency | **Secondary / apply only if eligible.** Use their iframe format only; don't count on approval. |
| **Affiliate sponsorships** (GPU clouds, inference APIs, dev tools, privacy tools with real affiliate programs) | Converts better than display for a technical audience; no network minimum; must be disclosed as sponsored/affiliate | **Fallback when no flat sponsor yet.** Static link + `utm`/ref id only. |
| **GitHub Sponsors / Open Collective / Ko-fi / Polar / Liberapay** | Not ads; supporter revenue and the "ad-free toggle" backbone; global users can tip or sponsor | **Ship on day 1** alongside the slot. |
| Google AdSense / AdMob | Web/mobile-app program policies; desktop Electron apps are not a supported inventory type and are a ban/policy risk | **Do not use.** |
| Taboola/Outbrain, popunder/CPM networks (PopAds, Adsterra, PropellerAds, Coinzilla, etc.) | High clickbait/popup/malvertising risk; directly contradicts "no sketchy networks / no fake download buttons" | **Do not use.** |
| CodeFund | Dead | Not an option. |

## 2. Revenue math

Definitions:
- One **viewable slot exposure** = sponsor card rendered ≥1 s with the app window focused. Target 1–3 exposures/DAU/day (30–90/DAU/month); rotate at most on app start / window focus with a 10-minute floor. Never refresh in a hidden window, never loop through creatives, never attach to prompt content.
- Plan 60–90% of exposures as counted (first-party slot is not blocked by host-file ad blockers, but privacy users may toggle it off).

| DAU | Network display, net eCPM $2–$6 | Direct sponsor slots, effective $12–$25 CPM (or flat deals) | Supporters (0.5–1.5% × $5/mo) |
|---|---|---|---|
| 1,000 | $60–$400/mo | $360–$2,250/mo (typically $500–$1,500 if sold) | $25–$75/mo |
| 5,000 | $300–$2,000/mo | $1,800–$11,000/mo (requires sales; sponsor budgets cap) | $125–$375/mo |
| 20,000 | $1,200–$8,000/mo | $7,200–$45,000/mo (requires sales) | $500–$1,500/mo |

Implied revenue per DAU/month:
- Network: **$0.06–$0.40**.
- Direct sponsor: **$0.36–$2.25** (sales-dependent).
- Supporter: **$0.025–$0.075**.

Costs to compare against:
- GRAFT spine: $0 recurring on own PC + optional Cloudflare free tier/tunnel; Oracle skipped (card verification required). Domain optional ~$10–$15/yr. Paid VPS/inference/GPU only after sponsor/supporter revenue or no-card credits.
- Paid control-plane VPS: $5–$50/mo.
- Rented 48 GB GPU (L40S/RTX 6000 Ada-class, hourly): ~$0.60–$1.50/h → **$430–$1,100/mo**; A100 80GB/H100-class ~$1.50–$3/h → **$1,100–$2,200/mo**. Verify live per provider.
- Paid inference credits: $250–$1,500/mo with no fixed utilization; good bridge.
- Owned GPU box: $2k–$5k used 24 GB consumer/prosumer, $8k–$20k for 48–96 GB server GPU; colo/power/network $50–$300/mo; downtime is on you.

Break-even:
- One 48 GB rental via **network-only** at $0.15/DAU/month requires ~3,000–7,000 DAU.
- The same GPU via **direct sponsors** at ~$1/DAU/month requires ~450–1,100 DAU, *if* sponsors are sold.
- At current GRAFT steady (~900 mixed DAU), network-only revenue is pocket change; direct sponsors are the only path that moves the needle.

What one rented 48 GB GPU buys for the **uncensored lane** (the binding constraint):
- 30B-A3B-class abliterated model, 4-bit, 40–80 tok/s single stream, 8–16 concurrent streams, roughly 1–2M output tokens/day at 20–30% utilization.
- GRAFT's free GPU lane is roughly 0.25–0.36M usable output tokens/day. So one paid GPU can add **~3–6×** usable uncensored capacity plus far better reliability. That is why rented GPU time/credits come before buying hardware.

## 3. Slot rules (keep the announcement's promises testable)

- Only **sidebar/footer** persistent slot + optionally a small labeled card on the egress **waiting** screen. Never in chat/agent turns, never between model and answer, never blocking, never on top of the composer/model picker.
- One sponsor card at a time; static text + image + link; no auto-play video, no audio, no popup, no new-tab on launch, no scroll hijack, no fake "Download" buttons.
- Every card labeled **Sponsored**. Affiliate links disclosed. No cloaked redirect pages beyond a first-party click-counting redirect (or skip click tracking entirely).
- No behavioral targeting: no cookies, fingerprint, IP-geo profile, prompt text, or model conversation context. Rotation is random/round-robin and can be purely local from a signed manifest.
- Ad-free toggle is honest: supporting unlocks it, but a user can also disable the slot locally without validating anything. Do not brick features.
- Open-source repo keeps the slot code readable; do not obfuscate or proxy around blockers. Official binaries are the audience sponsors buy.
- Update privacy policy and terms with a short "Sponsors" section; EU/GDPR is simpler if no personal data is collected at all.

## 4. Electron integration spec (first-party, preferred)

1. Control-plane endpoint (Cloudflare Worker/R2) serves a **signed JSON sponsor manifest**:
   ```json
   {
     "version": 1,
     "slots": {
       "sidebar": [
         {
           "id": "sponsor-2026-01",
           "label": "Sponsored",
           "title": "…",
           "body": "…",
           "image": "https://…/creative.webp",
           "click": "https://sponsor.example/?utm_source=oliviacode",
           "weight": 1,
           "startsAt": "2026-12-24T00:00:00Z",
           "endsAt": "2027-01-24T00:00:00Z"
         }
       ]
     },
     "signature": "ed25519:…"
   }
   ```
   App verifies signature with a pinned public key, caches last-valid manifest, hides slot if fetch fails. No user identifier sent in the request.
2. Render with SolidJS: text/image/link only. `click` URL must be https and host-allowlisted per manifest; opening uses main-process `shell.openExternal` after validation. Image is fetched through a restricted session or cached locally; no remote JS in app renderer.
3. Impression accounting: main process batches aggregate counts to the control plane (campaign id + count + date, no user id, no device id) or skips network counting and uses a local-only counter for flat sponsors. Cap at one impression per card per app focus session; enforce ≥10-minute minimum between rotations.
4. If a network like EthicalAds is later approved: isolate it in a dedicated sandboxed iframe or `WebContentsView` with `nodeIntegration:false`, `contextIsolation:true`, `sandbox:true`, a dedicated in-memory session partition, all permission requests denied, popups routed to `shell.openExternal`, CSP locking scripts to the network's origin. Never load ad JS in the main renderer or with preload/IPC access.
5. No prompt/conversation text ever crosses the ad boundary. The ad subsystem must not import chat/model modules.

## 5. Milestones (order matters)

1. **Now — $0:** add Settings → Support page with GitHub Sponsors/Open Collective/Ko-fi/Polar; add an "ad-free / supporter" local toggle; put a self-hosted static "Sponsor this slot" card in the sidebar/footer (house ad for your own supporter page). Apply to EthicalAds; write 1-page sponsor kit (DAU, impressions, audience, placements, price).
2. **First $250–$1,000/mo:** 1–3 direct sponsors at $200–$750/mo each (AI infra/GPU/inference provider, privacy tool, dev tool; affiliate fallback). Money goes to: domain/monitoring, paid inference credits, then small GPU rental experiments.
3. **$1,000–$2,000/mo recurring for 3 months:** rent one 48 GB GPU (or equivalent credits) for the abliterated lane; load-balance with GRAFT; keep the own-PC spine until paid control plane is justified (Oracle skipped — no card).
4. **$2,000–$4,000/mo recurring for 3 months + 6-month cash reserve:** consider owned hardware or a longer-term dedicated lease; only then talk about "real servers." Keep BYOK/egress/GRAFT as resilience lanes so an ad downturn does not kill the product.

## 6. Announcement adjustments (small, high-leverage)

- Replace "ads/sponsors" with **"sponsor slots / supporters"** wherever possible; reserve "ads" for the tracking-heavy model you are explicitly not using. Your audience will read the difference.
- Say: "Static, first-party sponsor cards — no third-party ad scripts, no cookies, no behavioral targeting, no prompt data, no auto-refresh. We count at most aggregate impressions/clicks."
- Fix potential contradiction: "no ads in the workflow" vs "egress-wait only" → "no interruptive ads inside chat/agent turns; at most a labeled sponsor card in the sidebar/footer and on the waiting screen."
- Set the funding order explicitly: "Sponsor/supporter revenue first covers paid inference credits and rented GPU time for the free lane; buying dedicated servers is a later milestone, not a promise."
- Keep "fragile and gray" caveat for GRAFT; do not tie ads to GRAFT uptime or imply ad viewing unlocks capacity. The free lane is best-effort either way.
- Ask users where they tolerate the slot (sidebar vs footer vs waiting screen); poll results give you the sponsor kit's placement rationale.

## 7. Bottom line

- **Will it work?** Yes, as a small, trust-preserving bootstrap that can fund credits/rented GPU hours and eventually a paid lane — if you sell direct sponsorships and protect the product's privacy reputation.
- **Ad network answer:** build **first-party direct sponsor slots**; apply to **EthicalAds** as the only likely-fit network; treat Carbon/BuySellAds as a long-shot second; skip AdSense and every popup/clickbait network; open **GitHub Sponsors / Open Collective / Ko-fi/Polar** immediately.
- **What won't work:** display-network ads alone at ~1k DAU funding "real servers," or any behavioral/tracking integration that torches user trust.

---

## 8. Theoretical payout vs VPS / Azure (computed 2026-12-23)

Per-DAU/month planning bands (net to project, before payment/tax fees):
- Network display: $0.06–$0.40
- Direct sponsors: $0.36–$2.25
- Supporters: $0.025–$0.075

Table assumes 30–90 viewable exposures per DAU/month, first-party slot; realistic = 1–2 direct sponsors sold and 50–80% of exposures counted.

| DAU | Network + supporters (no direct sponsor) | Realistic (1–2 direct sponsors) | Optimistic (strong sponsor sales) |
|---|---|---|---|
| 500 | $40–$240 | $120–$500 | $300–$1,000 |
| 1,000 | $85–$475 | $250–$900 | $600–$2,000 |
| 2,500 | $210–$1,190 | $600–$2,200 | $1,500–$5,000 |
| 5,000 | $425–$2,375 | $1,300–$4,500 | $3,000–$10,000 |
| 10,000 | $850–$4,750 | $2,500–$8,000 | $6,000–$20,000 |
| 25,000 | $2,125–$11,875 | $6,000–$20,000 | $15,000–$50,000 |

### What the money buys (list price ballpark; verify region/current rates)

| Target | Monthly cost ballpark | Revenue needed | DAU (realistic) |
|---|---|---|---|
| Small VPS (2 vCPU / 4 GB, Hetzner/DO/other) | $6–$30 | ~$50–$100/mo | 500–1,000 even network-only |
| Good control-plane VPS (4–8 vCPU / 16–32 GB + backups) | $25–$80 | ~$100–$150/mo | ~1,000 realistic |
| Azure B2s Linux PAYG | ~$0.0416/h ≈ $30/mo + ~$9 disk/IP ≈ $39 | ~$50/mo | ~500–1,000 |
| Azure D4s_v5-class (4 vCPU / 16 GB) | ~$120–$190/mo | ~$200/mo | ~1,000 with a sponsor |
| Azure NC4as_T4_v3 (1× T4, 4 vCPU, 28 GB) Linux PAYG | ~$0.526/h ≈ $384/mo; spot ~$0.354/h ≈ $258/mo + disk | ~$300–$400/mo | ~2,500–5,000 or 1–2 sponsors at 1k |
| Rented 48 GB GPU (L40S / RTX 6000 Ada class, non-Azure) | $430–$1,100/mo | ~$450–$1,100/mo | ~2,000–5,000 with sponsors |
| Azure A10-class full GPU 24/7 (approx) | ~$900–$1,500/mo | ~$1,000–$1,500/mo | ~5,000–10,000 with sponsors |
| Azure H100-class 24/7 (approx) | ~$3,000–$5,000+/mo | large | ~15,000–25,000+ or startup credits |

### Reads

- **1,000 DAU, network + supporters only ($85–$475/mo):** covers 2–5 small VPSes or Azure B2s for ~2–10 months. No sustained GPU.
- **1,000 DAU with 1–2 sponsors ($250–$900/mo):** one good VPS + ~1–2 T4-months (spot) or a few weeks of a 48 GB GPU. Azure small VM yes; Azure T4 24/7 only at the top of the band.
- **5,000 DAU realistic ($1,300–$4,500/mo):** VPS + one 48 GB GPU or Azure T4/A10 24/7 + buffer. First point where "real paid capacity" makes sense.
- **10,000 DAU realistic ($2,500–$8,000/mo):** 2–5 rented 48 GB GPUs or several Azure A10s; still not Azure H100 24/7 without credits.
- **"Azure if lucky":** ad revenue alone at current scale buys Azure B-series and maybe one T4 at 2.5k–5k DAU. Azure credits are the better lever for Azure: $200 trial ≈ 5 months of B2s or ~380–560 T4-hours; startup/student credit programs (verify current eligibility/amounts) are what could fund Azure GPUs for a year. Apply to those in parallel with sponsors.

---

## 9. Pivot ladder — temporary plan to paid/rented capacity

The sponsor plan is a funding bridge, not the destination. The destination is one of:

1. **Rented GPU/inference capacity** for the abliterated lane, or
2. **Better utilization of the same capacity**, or
3. **A small owned control-plane/always-on box** once recurring revenue justifies it.

Do not skip to owned hardware. Buy the specific bottleneck first.

### Trigger table

| Trigger | Action | Why |
|---|---|---|
| Direct sponsor/supporter MRR ≥ $250–$500/mo, 2 consecutive months, no more than one payment failed | Pay for inference credits or small GPU hours; keep laptop spine | Proves repeatable demand without capex |
| MRR ≥ $1,000/mo for 3 consecutive months, plus a 6-month reserve of GPU cost | Rent one 48 GB GPU (L40S/RTX 6000 Ada class) or equivalent credits | First real paid lane for the 30B-A3B abliterated model |
| p95 TTFT > 10s or queue wait > 2 min for 15+ min/day at current DAU | Improve routing/caching/concurrency before adding capacity | Sometimes the bottleneck is scheduling, not hardware |
| Free-lane failure rate pushes failed jobs above the beta tolerance (set a number before launch, e.g. >5%) | Move the affected tier to rented capacity or BYO-first | Borrowed quota is weather; paid capacity is the floor |
| Direct sponsor contracts recurring for 3 months and cash reserve ≥ 6 months of GPU cost | Consider dedicated lease or owned 48–96 GB box | Only then is “real servers” a fair sentence |
| 5,000+ DAU with stable direct-sponsor revenue and 20–30% GPU utilization | Scale to 2–4 rented GPUs or one owned box; use spot/rental for burst | Growth should follow revenue and utilization, not the other way around |

### What to buy first

- **Inference credits / rented GPU hours**, not a server. They convert cash to capacity without colo, power, patching, or hardware risk.
- **48 GB class for a 30B-A3B Q4 model.** 24 GB may work with offload but is tight; 48 GB is the comfortable lane. Do not rent H100 for a 30B model — it is money burned on memory you do not need.
- **A small control-plane VPS** only if the laptop/phone spine cannot stay awake. Cloudflare Tunnel + laptop is the zero-cost proof; a VPS is the paid fallback.
- **Owned hardware only after the reserve.** Used 24 GB consumer/prosumer can be cheap, but 48–96 GB server class plus colo/power/network is $8k–$20k+ capex and operational work. It is not the first move.

### What “improve servers” means before buying more

- Quantize aggressively: Q4_K_M for weights, Q8 or FP8 for KV if the model/stack supports it; measure quality loss.
- Batch requests and cap concurrency; a 48 GB card at 20–30% utilization can often be pushed to 40–60% with batching and better scheduling.
- Prefix cache / shared system prompt / semantic cache; avoid re-paying for the same prompt prefix.
- Draft → ratify: tiny local/API draft first, 30B ratifies only when needed.
- Route by privacy and capability: BYO first for the user’s own quota; public relays only for non-private prompts; own-weight GPU for uncensored/quality tiers.
- Use Horde/relays as overflow, never as the only floor. Horde is slow and queue-based; relays see prompts and die.
- Measure cost per 1M output tokens and cost per active user, not just dollars per month. A rented GPU at 20% utilization is more expensive per answer than a busy one.

### Funding order

1. Support pages + local ad-free toggle + house sponsor card. $0.
2. 1–3 direct sponsors at $200–$750/mo launch rate; affiliate fallback. Apply to EthicalAds only after the placement/spec is concrete.
3. First revenue → domain/monitoring → inference credits → small GPU rental experiments.
4. 3 months of recurring revenue + 6-month reserve → one 48 GB rented GPU or equivalent.
5. 3 more months of recurring revenue and stable utilization → second GPU/lease or controlled owned hardware.
6. Only then discuss “real servers” publicly. Keep BYOK/egress/GRAFT as resilience lanes so an ad downturn does not kill the product.

### Rule

Never fund a fixed 24/7 GPU from revenue that can stop next month. Direct sponsor contracts with monthly terms are the baseline; network display and tips are the buffer. If the money is not recurring and reserved, the GPU stays rented/borrowed or the lane stays beta.
- First 90 days realistically: **$0–$300/mo** until a sponsor is actually signed. Anything above that requires outbound sponsor sales or a traffic jump.

---

## 10. Malbe Free Gateway beta + ad integration

### Temporary default provider

- **Malbe Free Gateway** = Kilo Gateway anonymous free models for the Oliviacode beta.
- Default model: `upstage/solar-mini-4-5-free` for streaming/tool use. Fallback: `kilo-auto/free` for non-streaming; its streaming returned empty in testing.
- Mode: direct client→Kilo per user if the app allows it. Central GRAFT→Kilo is one IP and roughly 100–200 requests/hour total, so it is only a tiny allowlist.
- Label it **“Malbe Free (powered by Kilo Gateway)”** and mark it beta. Do not imply Malbe hosts the model.
- Caps: token/context limits, 429 reset-time messaging, BYO fallback. Free models may train/log prompts; do not make the default for private/sensitive coding prompts without explicit warning.
- Other apps using Kilo may not compete per user IP, but they will compete if everyone routes through one central IP. Uniqueness comes from the app/workspace/UX and later your own gateway, not from renaming the provider.

### Ad model

- Direct sponsors first; EthicalAds only if Electron inventory is accepted; Carbon/BuySellAds as long-shot second; affiliate fallback. GitHub Sponsors / Open Collective / Ko-fi / Polar for supporters. No AdSense/AdMob/popunders.
- Placements: sidebar/footer persistent slot + optional egress waiting card. Never chat/agent turns, composer, model picker, or streaming overlay. One card at a time, labeled Sponsored, static, no autoplay/audio/popups/new-tab-on-launch, 10-minute rotation floor, one impression per card per focus session, 1–3/day/DAU.
- At 130 members, if 30–130 are active DAU, 30–90 exposures/DAU/month is roughly 900–11,700 impressions/month. At $2–$6 CPM that is about $18–$70/month. Direct sponsors at $100–$500/mo are more realistic. Network ads are a buffer, not the funding plan.
- Signed manifest, cached, hide on fetch failure. No third-party scripts in the main renderer; sandboxed iframe/WebContentsView if a network ad is approved. No cookies, device IDs, or prompt data; aggregate counts only.
- Ad-free toggle: supporter/local opt-in, not a core paywall.

### Money/wallet

- Direct sponsors: dedicated project bank/current account (or sole-trader account) plus Wise/PayPal for international payments; invoice them. Stripe only if you later need card processing for a paid tier.
- Ad networks: use their stated payout method; route to the project account.
- Supporters: GitHub Sponsors if eligible; otherwise Polar or Open Collective. Pick one primary, not five wallets.
- Avoid crypto-only for now; volatility, tax, and accounting complexity. If crypto is required, use a separate wallet and keep clean records.
- Keep a project ledger: gross, fees, refunds, tax, reserve. Rule: first dollars to the GPU/inference reserve; don’t spend ad revenue on features before the reserve exists.

