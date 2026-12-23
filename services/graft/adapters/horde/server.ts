// OpenAI-compatible adapter over AI Horde's anonymous async text generation API.
// GRAFT treats this process as a community organ: GET /v1/models, POST /v1/chat/completions.
// AI Horde has no streaming endpoint, so this adapter polls the status route and emits
// a compliant SSE stream once the worker returns. No prompt text is logged.

const GENERIC_MODELS = new Set(["", "auto", "graft", "free", "horde-auto"])

export interface HordeAdapterOptions {
  apiBase?: string
  apiKey?: string
  clientAgent?: string
  modelId?: string
  defaultMaxTokens?: number
  maxMaxTokens?: number
  maxPromptChars?: number
  pollIntervalMs?: number
  pollTimeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

type JsonObject = Record<string, unknown>

function asRecord(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null
}

function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        const record = asRecord(part)
        return record && typeof record.text === "string" ? record.text : ""
      })
      .filter((text) => text.length > 0)
      .join(" ")
  }
  if (content === null || content === undefined) return ""
  return String(content)
}

export function buildHordePrompt(messages: unknown, maxChars = 6000): string {
  const lines: string[] = []
  if (Array.isArray(messages)) {
    for (const raw of messages) {
      const message = asRecord(raw)
      if (!message) continue
      const role = typeof message.role === "string" ? message.role.trim().toLowerCase() : "user"
      const text = contentText(message.content).trim()
      if (text.length === 0) continue
      if (role === "system") lines.push(`System: ${text}`)
      else if (role === "assistant") lines.push(`Assistant: ${text}`)
      else lines.push(`User: ${text}`)
    }
  }
  const assembled = `${lines.join("\n")}\nAssistant:`.trimStart()
  if (assembled.length <= maxChars) return assembled
  // Keep the newest context and always leave the assistant cue at the tail.
  const tail = assembled.slice(assembled.length - maxChars)
  return tail.endsWith("Assistant:") ? tail : `${tail}\nAssistant:`
}

export function splitForStream(text: string, target = 24): string[] {
  if (text.length === 0) return [""]
  const pieces: string[] = []
  let current = ""
  for (const part of text.match(/\S+\s*/g) ?? [text]) {
    if (current.length > 0 && current.length + part.length > target) {
      pieces.push(current)
      current = ""
    }
    current += part
  }
  if (current.length > 0) pieces.push(current)
  return pieces.length > 0 ? pieces : [text]
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  })
}

function errorJson(status: number, message: string, type: string, headers: Record<string, string> = {}): Response {
  return json(status, { error: { message, type } }, headers)
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export function createHordeHandler(options: HordeAdapterOptions = {}): (request: Request) => Promise<Response> {
  const apiBase = (options.apiBase ?? process.env.HORDE_API_BASE ?? "https://aihorde.net/api/v2").replace(/\/+$/, "")
  const apiKey = options.apiKey ?? process.env.HORDE_API_KEY ?? "0000000000"
  const clientAgent = options.clientAgent ?? process.env.HORDE_CLIENT_AGENT ?? "oliviacode-graft:0.2.0:local"
  const modelId = options.modelId ?? process.env.HORDE_MODEL_ID ?? "horde-auto"
  const envMax = Number(process.env.HORDE_MAX_MAX_TOKENS)
  const maxMaxTokens = boundedInt(options.maxMaxTokens, boundedInt(envMax, 512, 64, 2048), 64, 2048)
  const defaultMaxTokens = boundedInt(options.defaultMaxTokens, 256, 16, maxMaxTokens)
  const maxPromptChars = boundedInt(options.maxPromptChars, 6000, 500, 60_000)
  const pollIntervalMs = boundedInt(
    options.pollIntervalMs,
    process.env.HORDE_POLL_INTERVAL_MS ? Number(process.env.HORDE_POLL_INTERVAL_MS) : 1000,
    250,
    30_000,
  )
  const pollTimeoutMs = boundedInt(
    options.pollTimeoutMs,
    process.env.HORDE_POLL_TIMEOUT_MS ? Number(process.env.HORDE_POLL_TIMEOUT_MS) : 300_000,
    5_000,
    300_000,
  )
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))
  const startedAt = Date.now()

  const hordeHeaders = {
    accept: "application/json",
    "content-type": "application/json",
    apikey: apiKey,
    "Client-Agent": clientAgent,
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const path = url.pathname

    try {
      if (method === "OPTIONS") return new Response(null, { status: 204 })

      if (method === "GET" && (path === "/health" || path === "/healthz")) {
        return json(200, { ok: true, service: "graft-horde-adapter", model: modelId, apiBase })
      }

      if (method === "GET" && (path === "/v1/models" || path === "/models")) {
        const listed = [modelId]
        for (const raw of (process.env.HORDE_MODELS ?? "").split(",")) {
          const extra = raw.trim()
          if (extra.length > 0 && !listed.includes(extra)) listed.push(extra)
        }
        return json(200, {
          object: "list",
          data: listed.map((id) => ({
            id,
            object: "model",
            created: Math.floor(startedAt / 1000),
            owned_by: "aihorde",
          })),
        })
      }

      if (method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
        let raw: unknown
        try {
          raw = (await request.json()) as unknown
        } catch {
          return errorJson(400, "Request body must be valid JSON.", "invalid_request_error")
        }
        const body = asRecord(raw)
        if (!body) return errorJson(400, "Request body must be a JSON object.", "invalid_request_error")
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return errorJson(400, "messages must be a non-empty array.", "invalid_request_error")
        }

        const prompt = buildHordePrompt(body.messages, maxPromptChars)
        if (prompt.trim().length === 0) {
          return errorJson(400, "messages contain no text content.", "invalid_request_error")
        }
        const stream = body.stream === true
        const requestedMax =
          typeof body.max_tokens === "number"
            ? body.max_tokens
            : typeof body.max_completion_tokens === "number"
              ? body.max_completion_tokens
              : defaultMaxTokens
        const maxTokens = Math.min(maxMaxTokens, Math.max(16, Math.trunc(Number.isFinite(requestedMax) ? requestedMax : defaultMaxTokens)))

        const params: JsonObject = { max_length: maxTokens }
        if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
          params.temperature = Math.min(1, Math.max(0, body.temperature))
        }
        if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
          params.top_p = Math.min(1, Math.max(0.01, body.top_p))
        }

        const requestedModel = typeof body.model === "string" ? body.model.trim() : ""
        const modelFilter = GENERIC_MODELS.has(requestedModel) ? null : requestedModel
        const submitBody: JsonObject = { prompt, params }
        if (modelFilter) submitBody.models = [modelFilter]

        let submitResponse: Response
        let submitText: string
        try {
          submitResponse = await fetchImpl(`${apiBase}/generate/text/async`, {
            method: "POST",
            headers: hordeHeaders,
            body: JSON.stringify(submitBody),
            signal: AbortSignal.timeout(20_000),
          })
          submitText = await submitResponse.text()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return errorJson(502, `AI Horde submit failed: ${message}`, "horde_submit_error")
        }
        if (!submitResponse.ok) {
          const status = submitResponse.status === 429 ? 429 : 502
          const retryAfter = submitResponse.headers.get("retry-after")
          const headers: Record<string, string> = retryAfter ? { "retry-after": retryAfter } : {}
          return errorJson(
            status,
            `AI Horde rejected the job (${submitResponse.status}): ${submitText.slice(0, 300)}`,
            "horde_submit_error",
            headers,
          )
        }
        let submitted: JsonObject | null = null
        try {
          submitted = asRecord(JSON.parse(submitText) as unknown)
        } catch {
          submitted = null
        }
        const jobId = typeof submitted?.id === "string" ? submitted.id : ""
        if (jobId.length === 0) {
          return errorJson(502, `AI Horde returned no job id: ${submitText.slice(0, 200)}`, "horde_submit_error")
        }

        const deadline = now() + pollTimeoutMs
        let finalStatus: JsonObject | null = null
        while (now() < deadline) {
          await sleep(pollIntervalMs)
          let statusResponse: Response
          try {
            statusResponse = await fetchImpl(`${apiBase}/generate/text/status/${encodeURIComponent(jobId)}`, {
              method: "GET",
              headers: hordeHeaders,
              signal: AbortSignal.timeout(20_000),
            })
          } catch {
            continue
          }
          if (!statusResponse.ok) {
            if (statusResponse.status === 404) {
              return errorJson(502, "AI Horde job disappeared while polling.", "horde_status_error")
            }
            continue
          }
          let parsed: JsonObject | null = null
          try {
            parsed = asRecord((await statusResponse.json()) as unknown)
          } catch {
            parsed = null
          }
          if (!parsed) continue
          if (parsed.faulted === true) {
            const detail = typeof parsed.message === "string" ? parsed.message : "generation faulted"
            return errorJson(502, `AI Horde generation faulted: ${detail}`, "horde_faulted")
          }
          if (parsed.is_possible === false) {
            return errorJson(503, "AI Horde has no eligible worker for this request.", "horde_no_worker")
          }
          if (parsed.done === true) {
            finalStatus = parsed
            break
          }
        }
        if (!finalStatus) {
          return errorJson(504, `AI Horde generation timed out after ${Math.round(pollTimeoutMs / 1000)}s.`, "horde_timeout")
        }

        let output = ""
        let workerModel = modelId
        let workerName: string | null = null
        const generations = Array.isArray(finalStatus.generations) ? finalStatus.generations : []
        for (const item of generations) {
          const generation = asRecord(item)
          if (!generation) continue
          if (generation.state !== "ok") continue
          const text = typeof generation.text === "string" ? generation.text.trim() : ""
          if (text.length === 0) continue
          output = text
          if (typeof generation.model === "string" && generation.model.length > 0) workerModel = generation.model
          if (typeof generation.worker_name === "string" && generation.worker_name.length > 0) workerName = generation.worker_name
          break
        }
        if (output.length === 0) return errorJson(502, "AI Horde returned no text.", "horde_empty")

        const promptTokens = estimateTokens(prompt)
        const completionTokens = Math.max(1, estimateTokens(output))
        const usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        }
        const id = `chatcmpl-horde-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`
        const created = Math.floor(now() / 1000)
        const responseModel = workerModel || modelId

        if (!stream) {
          return json(200, {
            id,
            object: "chat.completion",
            created,
            model: responseModel,
            choices: [{ index: 0, message: { role: "assistant", content: output }, finish_reason: "stop" }],
            usage,
            graft_horde: { job_id: jobId, worker: workerName },
          })
        }

        const baseChunk = { id, object: "chat.completion.chunk", created, model: responseModel }
        const events: string[] = []
        events.push(
          `data: ${JSON.stringify({
            ...baseChunk,
            choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
          })}\n\n`,
        )
        for (const piece of splitForStream(output)) {
          events.push(
            `data: ${JSON.stringify({
              ...baseChunk,
              choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
            })}\n\n`,
          )
        }
        events.push(
          `data: ${JSON.stringify({
            ...baseChunk,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage,
          })}\n\n`,
        )
        events.push("data: [DONE]\n\n")

        const encoder = new TextEncoder()
        let cursor = 0
        const bodyStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (cursor >= events.length) {
              controller.close()
              return
            }
            controller.enqueue(encoder.encode(events[cursor]))
            cursor++
          },
        })
        return new Response(bodyStream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            "x-graft-horde-job": jobId,
          },
        })
      }

      return errorJson(404, "Not found.", "not_found")
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return errorJson(502, `horde adapter error: ${message}`, "horde_adapter_error")
    }
  }
}

if (import.meta.main) {
  const hostname = process.env.HORDE_HOST?.trim() || "127.0.0.1"
  const port = boundedInt(Number(process.env.HORDE_PORT ?? 8790), 8790, 0, 65535)
  const handler = createHordeHandler()
  const server = Bun.serve({ hostname, port, maxRequestBodySize: 1024 * 1024, fetch: handler })
  console.log(`graft horde adapter listening on http://${hostname}:${server.port}`)
  const shutdown = () => {
    void server.stop(true).finally(() => process.exit(0))
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}
