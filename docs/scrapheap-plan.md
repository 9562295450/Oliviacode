# SCRAPHEAP — crude makeshift free-quota inference server (saved 2026-12-23)

> Option to revisit anytime. Not the final architecture; this is the "stack free tiers + leased workers" baseline.

## Shape

- Durable spine: own PC (Bun process + SQLite ledger, zero card; Oracle skipped because Always Free requires card verification) running queue, tiny draft model, SearXNG, Kokoro/Whisper, embeddings, browser pool, nsjail sandbox.
- Control plane: Cloudflare Workers / Durable Objects / D1 / R2 (10 GB, zero egress), Turnstile.
- Ephemeral GPU "brain leases": Modal Starter ($30/mo credits), Kaggle Notebooks (~30 GPU-h/week, 2×T4 16 GB or P100), Colab free T4 (opportunistic), Lightning intro credits (~80 GPU-h), cloud trial credits (GCP $300 / Azure $200 / AWS credits), startup credit programs.
- Every GPU slot runs one lease worker: start → pull GGUF from Hugging Face → long-poll job queue → stream tokens into job log → checkpoint KV to R2/local disk every 32 tokens → die. New worker resumes from checkpoint.
- Client draft lane: local WebGPU/llama.cpp or own-PC tiny 1.5–4B Q4; GPU slot produces final answer asynchronously ("draft now, final later").

## Scrap ledger

| Resource | Role | Real quota (late 2026) | Reality check |
|---|---|---|---|
| Own PC (Bun + SQLite; Oracle skipped) | Persistent spine | Operator's hardware, $0 extra | Zero card required; Oracle Always Free needs card verification so it is skipped. Good queue/cache/voice/search host |
| Modal Starter | Burst GPU | ~$30 compute/month, scale-to-zero | ~20–30 GPU-hours/mo depending on card |
| Kaggle Notebooks | Burst GPU | ~30 GPU-h/week; 2×T4 16 GB or P100 | Highest recurring GPU pool; API-startable; sessions die, checkpointing required |
| Google Colab free | Opportunistic GPU | Free T4 sessions | Unstable quotas; extra only |
| Lightning AI | Onboarding burst | Intro credits ~80 interruptible GPU-hours | One-time-ish; use for warm-up/evals/quantization |
| GCP $300 / Azure $200 / AWS credits | One-time burst | $300/$200/$100+ | GPU quota often refused; try, don't count on it |
| Startup credit programs (AWS Activate, Google for Startups, Microsoft Founders Hub, NVIDIA Inception) | Credit lode | $1k–$100k+ if eligible | Application-based |
| Cloud Run / AWS Lambda free tiers | Tiny CPU bursts | 180k vCPU-s + 360k GiB-s/mo; 400k GB-s/mo | Embeddings/tokenizers/short tiny calls only |
| Cloudflare Workers + Durable Objects + R2 | Edge control plane | 100k req/day; R2 10 GB, zero egress | Queue, auth, caches, SSE fan-out |
| Cloudflare Workers AI | Aux model calls | 10,000 Neurons/day | Embeddings/classification/fallback |
| Free LLM APIs (Gemini free, Groq, Cerebras ~1M tok/day, Mistral, GitHub Models, NVIDIA NIM, OpenRouter free) | Auxiliary lane | Varies, rate-limited | Censored; routing/tool formatting/embeddings — not the uncensored core |
| Hugging Face Hub | Weights origin | Free public hosting | Workers pull GGUF from HF |
| GitHub Releases / Pages | Client updates/docs/landing | Free public | Already used by Oliviacode |
| Free 512 MB PaaS + GCP e2-micro | Watchdogs, proxy replicas, status | 512 MB–1 GB | Glue only |
| Oliviacode desktop clients | Own-device draft + embeddings | WebGPU/local llama.cpp | Serves its own user, not volunteer pool |
| Optional opt-in reciprocal idle GPU | Overflow only | Users lend idle GPU for priority | Never required |

## Request flow

1. Client sends prompt → queue job with tier `instant` / `standard` / `deep`.
2. Instant lane: client-local draft or own-PC 1.5–4B Q4 streams immediately.
3. Smart mode: job enters GPU lease queue. Budget ledger tracks Modal dollars, Kaggle hours/week, Colab session.
4. Worker runs 30B-A3B Q4 / 14B Q4 / abliterated variants (vLLM or llama.cpp) with prefix cache + session KV cassette. Tokens append to job log; SSE to client. Worker death → next worker resumes from token checkpoint.
5. Draft stays visible; GPU final swaps in or appends with "final" badge.

## Why not other ideas

- Not a local server: zero capex.
- Not a free-tier API stack: own uncensored weights in own workers; free APIs glue only.
- Not volunteer crowd compute: client compute serves its own request only.
- Lease semantics: state in queue (KV checkpoint + token log), so Kaggle/Colab/Modal/laptop are interchangeable organs.

## Capacity notes (assumptions, to benchmark)

- Own PC 4-core-class CPU: ~1.5B Q4 draft 5–15 tok/s; 8B Q4 1–4 tok/s (scales with the operator's box; Oracle skipped — card required).
- Kaggle 30 GPU-h/week = ~108,000 GPU-seconds/week; at hypothetical 200–400 tok/s aggregate T4 pair = 20–40M output tokens/week.
- Modal $30/mo ≈ 20–30 GPU-hours.
- 100 DAU × 20 turns × 600 tokens = 1.2M tok/day ≈ 8.4M/week; fits in early quota + cache.
- Realistic early capacity: tens-to-low-hundreds DAU, not millions. Levers: cascade to tiny models, local client inference, semantic cache, then more credits/accounts, then optional donated idle GPU.

## Build order

1. Own-PC spine: SQLite queue, llama.cpp tiny uncensored model, SearXNG, Kokoro/Whisper, embeddings + sqlite-vec, nsjail, Cloudflare Tunnel/TLS (Oracle skipped — no card; paid VPS only after revenue/credits).
2. Lease worker protocol with token streaming + KV checkpoint/resume.
3. Slots: Modal → Kaggle API launcher + budget tracker → Colab best-effort → CI offline batch.
4. Client: local WebGPU/llama.cpp draft; SSE attach; draft→final UX; semantic cache canonical prompt hash.
5. Ops: CF Worker auth/limits/Turnstile; R2 KV snapshots/backups; GitHub Releases updates; ntfy pushes; Prometheus/VictoriaMetrics; free API fallback routing.

## Honest failure points

- Automated notebook workers trip provider limits; sessions die, accounts can be flagged.
- Modal/Kaggle/API quotas change; budget ledger must re-read them.
- CPU draft quality is weak; final models only on GPU leases.
- Ephemeral weight downloads cost start-up minutes.
- Multi-tenant lease security: fresh containers/restricted users; encrypt KV; never share session prefixes across users except public system/tool prompt template.

## Comparison snapshot vs Jac Code (at time of writing)

- Jac Code: Cloudflare Worker control plane + hidden inference upstream; plans $0/$20/$80; Discord ~21.7k members, ~5.9k online.
- SCRAPHEAP vs Jac: ~0.2–0.3 GPU-equivalent persistent vs likely 10–100× that; model 1–2 tiers behind on hard reasoning; p95 latency 10–100× worse; $0 vs estimated $5k–$20k+/month infra burn; wins on uncensored control, API access, breadth of self-hosted tools.
