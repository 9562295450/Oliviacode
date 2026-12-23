// OpenAI-compatible /v1/chat/completions proxy with ledger-backed failover.
// Streaming responses are passed through byte-for-byte while an SSE inspector collects
// usage (or estimates tokens when the upstream omits it). No prompt text is logged.

import {
  chatCompletionsUrl,
  nextAvailableAt,
  resolveModel,
  selectOrgans,
  type Candidate,
} from "./scheduler"
import type { GraftStore } from "./store"
import type { Organ } from "./types"

export interface ProxyOptions {
  now?: number
  fetchImpl?: typeof fetch
  onUsage?: (usage: { promptTokens: number; completionTokens: number; totalTokens: number }) => void
}

type JsonObject = Record<string, unknown>

interface Usage {
  prompt: number | null
  completion: number | null
  total: number | null
}

const ZERO_USAGE: Usage = { prompt: null, completion: null, total: null }

function jsonError(status: number, message: string, type: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

function asRecord(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  return Math.trunc(value)
}

export function estimateTokensFromText(text: string): number {
  if (text.length === 0) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

export function estimatePromptTokens(body: JsonObject): number {
  let total = 4
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    total += estimateTokensFromText(contentText(asRecord(message)?.content))
    total += 4
  }
  if (typeof body.system === "string") total += estimateTokensFromText(body.system)
  return Math.max(1, total)
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part)
      continue
    }
    const record = asRecord(part)
    if (record && typeof record.text === "string") parts.push(record.text)
  }
  return parts.join(" ")
}

function lastUserText(body: JsonObject): string {
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = asRecord(messages[index])
    if (!message || message.role !== "user") continue
    const text = contentText(message.content).trim()
    if (text.length > 0) return text
  }
  return ""
}

function extractUsage(payload: JsonObject): Usage {
  const usage = asRecord(payload.usage)
  if (!usage) return ZERO_USAGE
  return {
    prompt: finiteNonNegative(usage.prompt_tokens) ?? finiteNonNegative(usage.input_tokens),
    completion: finiteNonNegative(usage.completion_tokens) ?? finiteNonNegative(usage.output_tokens),
    total: finiteNonNegative(usage.total_tokens),
  }
}

function completionText(payload: JsonObject): string {
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const first = asRecord(choices[0])
  if (!first) return ""
  const message = asRecord(first.message)
  if (message) {
    const text = contentText(message.content)
    if (text.length > 0) return text
  }
  return typeof first.text === "string" ? first.text : ""
}

function responseHeaders(organ: Organ, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-graft-organ": organ.id,
    ...extra,
  }
}

function emitUsage(
  onUsage: ProxyOptions["onUsage"],
  promptTokens: number,
  completionTokens: number,
  totalTokens: number,
): void {
  if (!onUsage) return
  try {
    onUsage({ promptTokens, completionTokens, totalTokens })
  } catch {
    // Ledger accounting for a caller key must never break an otherwise valid response.
  }
}

function handleMock(
  store: GraftStore,
  organ: Organ,
  body: JsonObject,
  model: string,
  stream: boolean,
  started: number,
  now: number,
  onUsage?: ProxyOptions["onUsage"],
): Response {
  const promptTokens = estimatePromptTokens(body)
  const requested = lastUserText(body).replace(/\s+/g, " ").slice(0, 160)
  const reply = `Mock response from ${organ.name}: ${requested || "ready"}`
  const completionTokens = Math.max(1, estimateTokensFromText(reply))
  const totalTokens = promptTokens + completionTokens
  const id = `chatcmpl-graft-${crypto.randomUUID().slice(0, 12)}`
  const created = Math.floor(now / 1000)
  const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens }
  const latency = Math.max(0, now - started)

  store.recordSuccess(organ.id, latency, now)
  store.recordSuccessUsage({
    organId: organ.id,
    model,
    promptTokens,
    completionTokens,
    totalTokens,
    latencyMs: latency,
    status: 200,
    now,
  })
  emitUsage(onUsage, promptTokens, completionTokens, totalTokens)

  if (!stream) {
    const payload = {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
      usage,
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: responseHeaders(organ, { "x-graft-mock": "1" }),
    })
  }

  const first = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
  }
  const last = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage,
  }
  const sse = `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`
  return new Response(sse, {
    status: 200,
    headers: responseHeaders(organ, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-graft-mock": "1",
    }),
  })
}

export async function handleChatCompletions(
  store: GraftStore,
  request: Request,
  opts: ProxyOptions = {},
): Promise<Response> {
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return jsonError(400, "Request body must be valid JSON.", "invalid_request_error")
  }
  const body = asRecord(raw)
  if (!body) return jsonError(400, "Request body must be a JSON object.", "invalid_request_error")
  if (!Array.isArray(body.messages)) {
    return jsonError(400, "messages must be an array.", "invalid_request_error")
  }

  const requestedModel = typeof body.model === "string" ? body.model : "auto"
  const stream = body.stream === true
  const now = opts.now ?? Date.now()
  const started = opts.now ?? Date.now()
  const fetchImpl = opts.fetchImpl ?? fetch

  const candidates = selectOrgans(store, { model: requestedModel, now })
  if (candidates.length === 0) {
    const retryAt = nextAvailableAt(store, now)
    const headers: Record<string, string> = {}
    if (retryAt !== null && retryAt > now) headers["retry-after"] = String(Math.max(1, Math.ceil((retryAt - now) / 1000)))
    return jsonError(
      503,
      "No capacity available. All organs are exhausted, cooling down, disabled or unhealthy.",
      "graft_no_capacity",
      headers,
    )
  }

  const tried: string[] = []

  for (const candidate of candidates) {
    const organ = candidate.organ
    const model = resolveModel(organ, requestedModel)
    const forwardBody: JsonObject = { ...body, model }
    if (stream) forwardBody.stream = true
    tried.push(organ.id)
    store.setLastUsed(organ.id, opts.now ?? Date.now())

    if (organ.kind === "mock") {
      return handleMock(store, organ, forwardBody, model, stream, started, opts.now ?? Date.now(), opts.onUsage)
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
    }
    if (organ.apiKey) headers.authorization = `Bearer ${organ.apiKey}`

    let response: Response
    try {
      response = await fetchImpl(chatCompletionsUrl(organ), {
        method: "POST",
        headers,
        body: JSON.stringify(forwardBody),
        signal: AbortSignal.timeout(Math.max(10, organ.timeoutMs)),
      })
    } catch (error) {
      const at = opts.now ?? Date.now()
      const message = error instanceof Error ? error.message : String(error)
      store.recordFailure(organ.id, `network error: ${message}`, { now: at })
      store.recordFailureUsage({
        organId: organ.id,
        model,
        error: `network error: ${message}`,
        latencyMs: Math.max(0, at - started),
        now: at,
      })
      continue
    }

    const latency = Math.max(0, (opts.now ?? Date.now()) - started)

    if (response.status === 400 || response.status === 422) {
      const text = await response.text().catch(() => "")
      return new Response(text || JSON.stringify({ error: { message: `Upstream rejected request (${response.status}).` } }), {
        status: response.status,
        headers: responseHeaders(organ, {
          "content-type": response.headers.get("content-type") ?? "application/json; charset=utf-8",
        }),
      })
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "")
      const at = opts.now ?? Date.now()
      const message = `HTTP ${response.status}: ${text.slice(0, 300)}`
      store.recordFailure(organ.id, message, { now: at })
      store.recordFailureUsage({
        organId: organ.id,
        model,
        status: response.status,
        error: message,
        latencyMs: latency,
        now: at,
      })
      continue
    }

    if (!stream) {
      let text: string
      try {
        text = await response.text()
      } catch (error) {
        const at = opts.now ?? Date.now()
        const message = error instanceof Error ? error.message : String(error)
        store.recordFailure(organ.id, `response read error: ${message}`, { now: at })
        store.recordFailureUsage({ organId: organ.id, model, error: message, latencyMs: latency, now: at })
        continue
      }
      let payload: JsonObject | null = null
      try {
        payload = asRecord(JSON.parse(text))
      } catch {
        payload = null
      }
      if (!payload) {
        const at = opts.now ?? Date.now()
        store.recordFailure(organ.id, "upstream returned invalid JSON", { now: at })
        store.recordFailureUsage({ organId: organ.id, model, error: "invalid JSON", latencyMs: latency, now: at })
        continue
      }
      const usage = extractUsage(payload)
      const promptTokens = usage.prompt ?? estimatePromptTokens(body)
      const completionTokens = usage.completion ?? Math.max(1, estimateTokensFromText(completionText(payload)))
      const totalTokens = usage.total ?? promptTokens + completionTokens
      const at = opts.now ?? Date.now()
      store.recordSuccess(organ.id, latency, at)
      store.recordSuccessUsage({
        organId: organ.id,
        model,
        promptTokens,
        completionTokens,
        totalTokens,
        latencyMs: latency,
        status: response.status,
        now: at,
      })
      emitUsage(opts.onUsage, promptTokens, completionTokens, totalTokens)
      return new Response(text, {
        status: response.status,
        headers: responseHeaders(organ, {
          "content-type": response.headers.get("content-type") ?? "application/json; charset=utf-8",
        }),
      })
    }

    const upstreamBody = response.body
    if (!upstreamBody) {
      const at = opts.now ?? Date.now()
      store.recordFailure(organ.id, "upstream returned an empty stream body", { now: at })
      store.recordFailureUsage({ organId: organ.id, model, error: "empty stream body", latencyMs: latency, now: at })
      continue
    }

    const at = opts.now ?? Date.now()
    store.recordSuccess(organ.id, latency, at)

    const reader = upstreamBody.getReader()
    const decoder = new TextDecoder()
    const promptEstimate = estimatePromptTokens(body)
    let buffer = ""
    let completionChars = 0
    let usagePrompt = 0
    let usageCompletion = 0
    let usageTotal = 0
    let finalized = false

    const consumeLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith("data:")) return
      const data = trimmed.slice(5).trim()
      if (data.length === 0 || data === "[DONE]") return
      try {
        const chunk = asRecord(JSON.parse(data))
        if (!chunk) return
        const usage = asRecord(chunk.usage)
        if (usage) {
          usagePrompt = finiteNonNegative(usage.prompt_tokens) ?? finiteNonNegative(usage.input_tokens) ?? usagePrompt
          usageCompletion =
            finiteNonNegative(usage.completion_tokens) ?? finiteNonNegative(usage.output_tokens) ?? usageCompletion
          usageTotal = finiteNonNegative(usage.total_tokens) ?? usageTotal
        }
        const choices = Array.isArray(chunk.choices) ? chunk.choices : []
        const first = asRecord(choices[0])
        if (!first) return
        const delta = asRecord(first.delta)
        if (delta) {
          const piece = contentText(delta.content)
          if (piece.length > 0) completionChars += piece.length
        }
        if (typeof first.text === "string") completionChars += first.text.length
      } catch {
        // Ignore malformed SSE lines; upstream data is not trusted.
      }
    }

    const inspect = (chunk: Uint8Array) => {
      buffer += decoder.decode(chunk, { stream: true })
      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        consumeLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf("\n")
      }
    }

    const finalize = () => {
      if (finalized) return
      finalized = true
      try {
        if (buffer.length > 0) consumeLine(buffer)
        const tail = decoder.decode()
        if (tail.length > 0) consumeLine(tail)
        const promptTokens = usagePrompt > 0 ? usagePrompt : promptEstimate
        const completionTokens = usageCompletion > 0 ? usageCompletion : Math.max(1, Math.ceil(completionChars / 4))
        const totalTokens = usageTotal > 0 ? usageTotal : promptTokens + completionTokens
        const finishedAt = opts.now ?? Date.now()
        store.recordSuccessUsage({
          organId: organ.id,
          model,
          promptTokens,
          completionTokens,
          totalTokens,
          latencyMs: Math.max(0, finishedAt - started),
          status: response.status,
          now: finishedAt,
        })
        emitUsage(opts.onUsage, promptTokens, completionTokens, totalTokens)
      } catch {
        // The organ may have been removed while the stream was open; never break the client.
      }
    }

    const streamBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            finalize()
            controller.close()
            return
          }
          if (value) {
            inspect(value)
            controller.enqueue(value)
          }
        } catch (error) {
          finalize()
          controller.error(error)
        }
      },
      async cancel(reason) {
        finalize()
        try {
          await reader.cancel(reason)
        } catch {}
      },
    })

    return new Response(streamBody, {
      status: 200,
      headers: responseHeaders(organ, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      }),
    })
  }

  return jsonError(502, "All candidate organs failed. Check /admin/status for organ health.", "graft_upstream_error", {
    "x-graft-attempts": String(tried.length),
  })
}

export function candidatesForLog(candidates: Candidate[]): string[] {
  return candidates.map((candidate) => candidate.organ.id)
}
