import { afterEach, describe, expect, test } from "bun:test"
import { GraftStore } from "../src/store"
import { estimatePromptTokens, estimateTokensFromText, handleChatCompletions } from "../src/proxy"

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

function completionsRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://graft.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

function successJson(content: string, usage?: Record<string, number>): Response {
  const payload: Record<string, unknown> = {
    id: "chatcmpl-up",
    object: "chat.completion",
    created: 1,
    model: "upstream-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  }
  if (usage) payload.usage = usage
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", "x-upstream": "yes" },
  })
}

function sseResponse(text: string, chunkSize = 7): Response {
  const bytes = new TextEncoder().encode(text)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function sseWithUsage(chunks: string[], usage: Record<string, number>): string {
  const lines = chunks.map(
    (content) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-up",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
  )
  lines.push(
    `data: ${JSON.stringify({
      id: "chatcmpl-up",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    })}\n\n`,
  )
  lines.push("data: [DONE]\n\n")
  return lines.join("")
}

function sseWithoutUsage(chunks: string[]): string {
  const lines = chunks.map(
    (content) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-up",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
  )
  lines.push("data: [DONE]\n\n")
  return lines.join("")
}

describe("mock organs", () => {
  test("non-streaming mock returns a completion and records usage", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", name: "Mock A", kind: "mock" }, 1000)
    const response = await handleChatCompletions(
      store,
      completionsRequest({
        model: "auto",
        messages: [{ role: "user", content: "hello graft" }],
      }),
      { now: 2000 },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("x-graft-organ")).toBe("mock-a")
    expect(response.headers.get("x-graft-mock")).toBe("1")
    const payload = (await response.json()) as {
      object: string
      choices: Array<{ message: { content: string }; finish_reason: string }>
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
    }
    expect(payload.object).toBe("chat.completion")
    expect(payload.choices[0].message.content).toBe("Mock response from Mock A: hello graft")
    expect(payload.choices[0].finish_reason).toBe("stop")
    expect(payload.usage.prompt_tokens).toBeGreaterThan(0)
    expect(payload.usage.completion_tokens).toBeGreaterThan(0)
    expect(payload.usage.total_tokens).toBe(payload.usage.prompt_tokens + payload.usage.completion_tokens)

    const organ = store.getOrgan("mock-a")!
    expect(organ.status).toBe("healthy")
    const summary = store.usageSummary(0)
    expect(summary.requests).toBe(1)
    expect(summary.succeeded).toBe(1)
    expect(summary.totalTokens).toBe(payload.usage.total_tokens)
    expect(store.getBucket("mock-a")!.usedTokens).toBe(payload.usage.total_tokens)
  })

  test("streaming mock emits SSE chunks and a final usage chunk", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "mock-a", kind: "mock" }, 1000)
    const response = await handleChatCompletions(
      store,
      completionsRequest({
        model: "free",
        stream: true,
        messages: [{ role: "user", content: "stream it" }],
      }),
      { now: 2000 },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const text = await response.text()
    const events = text
      .split("\n\n")
      .map((block) => block.trim())
      .filter((block) => block.length > 0)
    expect(events.at(-1)).toBe("data: [DONE]")
    const first = JSON.parse(events[0].slice(5)) as {
      choices: Array<{ delta: { content: string } }>
    }
    expect(first.choices[0].delta.content).toBe("Mock response from mock-a: stream it")
    const last = JSON.parse(events[1].slice(5)) as {
      choices: Array<{ finish_reason: string }>
      usage: { total_tokens: number }
    }
    expect(last.choices[0].finish_reason).toBe("stop")
    expect(store.usageSummary(0).totalTokens).toBe(last.usage.total_tokens)
  })
})

describe("upstream proxy", () => {
  test("forwards model-mapped non-streaming requests and records reported usage", async () => {
    const store = fresh()
    store.upsertOrgan(
      {
        id: "up",
        kind: "openai-compatible",
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-up",
        models: ["upstream-model"],
        modelMap: { "gpt-fast": "upstream-model" },
      },
      1000,
    )
    let seenUrl = ""
    let seenInit: RequestInit | undefined
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input)
      seenInit = init
      return successJson("hello from upstream", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
    }) as unknown as typeof fetch

    const response = await handleChatCompletions(
      store,
      completionsRequest({
        model: "gpt-fast",
        messages: [{ role: "user", content: "hi" }],
      }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("x-graft-organ")).toBe("up")
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(seenUrl).toBe("https://relay.example/v1/chat/completions")
    expect(seenInit?.method).toBe("POST")
    const headers = seenInit?.headers as Record<string, string>
    expect(headers.authorization).toBe("Bearer sk-up")
    const forwarded = JSON.parse(String(seenInit?.body)) as { model: string; messages: unknown[] }
    expect(forwarded.model).toBe("upstream-model")
    expect(forwarded.messages.length).toBe(1)

    const summary = store.usageSummary(0)
    expect(summary.requests).toBe(1)
    expect(summary.promptTokens).toBe(10)
    expect(summary.completionTokens).toBe(5)
    expect(summary.totalTokens).toBe(15)
    expect(store.getOrgan("up")!.status).toBe("healthy")
    expect(store.getBucket("up")!.usedTokens).toBe(15)
  })

  test("estimates usage when the upstream omits it", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "up", kind: "openai-compatible", baseUrl: "https://relay.example/v1" },
      1000,
    )
    const fetchImpl = (async () => successJson("12345678")) as unknown as typeof fetch
    const body = { model: "auto", messages: [{ role: "user", content: "1234567890" }] }
    const response = await handleChatCompletions(store, completionsRequest(body), { now: 5000, fetchImpl })
    expect(response.status).toBe(200)
    const summary = store.usageSummary(0)
    expect(summary.promptTokens).toBe(estimatePromptTokens(body))
    expect(summary.completionTokens).toBe(estimateTokensFromText("12345678"))
    expect(summary.totalTokens).toBe(summary.promptTokens + summary.completionTokens)
  })

  test("fails over from a 500 organ to the next candidate and cools the failed organ", async () => {
    const store = fresh()
    store.upsertOrgan(
      {
        id: "alpha",
        kind: "openai-compatible",
        baseUrl: "https://alpha.example/v1",
        priority: 10,
        failureThreshold: 1,
        cooldownMs: 5000,
      },
      1000,
    )
    store.upsertOrgan(
      { id: "beta", kind: "openai-compatible", baseUrl: "https://beta.example/v1", priority: 1 },
      1000,
    )
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).includes("alpha.example")) {
        return new Response("upstream exploded", { status: 500 })
      }
      return successJson("from beta", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
    }) as unknown as typeof fetch

    const response = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("x-graft-organ")).toBe("beta")
    expect(((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content).toBe(
      "from beta",
    )

    const alpha = store.getOrgan("alpha")!
    expect(alpha.status).toBe("cooldown")
    expect(alpha.failureCount).toBe(1)
    expect(alpha.cooldownUntil).toBe(5000 + 5000)
    expect(alpha.lastError).toContain("HTTP 500")
    expect(store.getOrgan("beta")!.status).toBe("healthy")

    const summary = store.usageSummary(0)
    expect(summary.requests).toBe(2)
    expect(summary.succeeded).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.totalTokens).toBe(5)

    // Second call inside the cooldown skips alpha entirely.
    let calledAlpha = false
    const fetchImpl2 = (async (input: RequestInfo | URL) => {
      if (String(input).includes("alpha.example")) calledAlpha = true
      return successJson("again", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })
    }) as unknown as typeof fetch
    const second = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", messages: [{ role: "user", content: "again" }] }),
      { now: 6000, fetchImpl: fetchImpl2 },
    )
    expect(second.status).toBe(200)
    expect(second.headers.get("x-graft-organ")).toBe("beta")
    expect(calledAlpha).toBe(false)
  })

  test("passes 400 and 422 responses through without penalizing the organ", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "up", kind: "openai-compatible", baseUrl: "https://relay.example/v1" },
      1000,
    )
    for (const status of [400, 422]) {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ error: { message: "bad request field" } }), {
          status,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch
      const response = await handleChatCompletions(
        store,
        completionsRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
        { now: 5000, fetchImpl },
      )
      expect(response.status).toBe(status)
      const payload = (await response.json()) as { error: { message: string } }
      expect(payload.error.message).toBe("bad request field")
      expect(response.headers.get("x-graft-organ")).toBe("up")
    }
    const organ = store.getOrgan("up")!
    expect(organ.failureCount).toBe(0)
    expect(organ.status).not.toBe("cooldown")
    expect(store.usageSummary(0).requests).toBe(0)
  })

  test("returns 503 with Retry-After when every bucket is exhausted", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "m", kind: "mock", bucket: { limitRequests: 1, windowMs: 60_000 } },
      1000,
    )
    const body = { model: "auto", messages: [{ role: "user", content: "hi" }] }
    const first = await handleChatCompletions(store, completionsRequest(body), { now: 2000 })
    expect(first.status).toBe(200)
    await first.text()

    const second = await handleChatCompletions(store, completionsRequest(body), { now: 10_000 })
    expect(second.status).toBe(503)
    expect(second.headers.get("retry-after")).toBe("51")
    const payload = (await second.json()) as { error: { type: string; message: string } }
    expect(payload.error.type).toBe("graft_no_capacity")
    expect(payload.error.message).toContain("No capacity")
  })

  test("returns 502 after every candidate fails and reports attempts", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "up", kind: "openai-compatible", baseUrl: "https://relay.example/v1", failureThreshold: 5 },
      1000,
    )
    const fetchImpl = (async () => {
      throw new Error("connect ECONNREFUSED")
    }) as unknown as typeof fetch
    const response = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(502)
    expect(response.headers.get("x-graft-attempts")).toBe("1")
    const payload = (await response.json()) as { error: { type: string } }
    expect(payload.error.type).toBe("graft_upstream_error")
    const organ = store.getOrgan("up")!
    expect(organ.failureCount).toBe(1)
    expect(organ.lastError).toContain("ECONNREFUSED")
    const summary = store.usageSummary(0)
    expect(summary.requests).toBe(1)
    expect(summary.failed).toBe(1)
  })

  test("treats invalid upstream JSON as a failure", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "up", kind: "openai-compatible", baseUrl: "https://relay.example/v1" },
      1000,
    )
    const fetchImpl = (async () => new Response("<html>nope</html>", { status: 200 })) as unknown as typeof fetch
    const response = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(502)
    expect(store.getOrgan("up")!.lastError).toBe("upstream returned invalid JSON")
  })
})

describe("streaming upstream", () => {
  test("passes SSE through byte-for-byte and records reported usage", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "up", kind: "openai-compatible", baseUrl: "https://relay.example/v1", apiKey: "sk" },
      1000,
    )
    const sse = sseWithUsage(["Hel", "lo", " world"], { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 })
    let acceptHeader = ""
    let streamFlag = false
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      acceptHeader = (init?.headers as Record<string, string>).accept
      streamFlag = (JSON.parse(String(init?.body)) as { stream: boolean }).stream
      return sseResponse(sse, 11)
    }) as unknown as typeof fetch

    const response = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("x-graft-organ")).toBe("up")
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(response.headers.get("cache-control")).toContain("no-cache")
    expect(acceptHeader).toBe("text/event-stream")
    expect(streamFlag).toBe(true)
    expect(await response.text()).toBe(sse)

    const summary = store.usageSummary(0)
    expect(summary.requests).toBe(1)
    expect(summary.succeeded).toBe(1)
    expect(summary.promptTokens).toBe(7)
    expect(summary.completionTokens).toBe(2)
    expect(summary.totalTokens).toBe(9)
    expect(store.getOrgan("up")!.status).toBe("healthy")
  })

  test("estimates streamed usage when upstream sends none", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "up", kind: "openai-compatible", baseUrl: "https://relay.example/v1" },
      1000,
    )
    const sse = sseWithoutUsage(["abcd", "efgh"])
    const fetchImpl = (async () => sseResponse(sse, 5)) as unknown as typeof fetch
    const body = { model: "auto", stream: true, messages: [{ role: "user", content: "1234567890" }] }
    const response = await handleChatCompletions(store, completionsRequest(body), { now: 5000, fetchImpl })
    expect(await response.text()).toBe(sse)
    const summary = store.usageSummary(0)
    expect(summary.promptTokens).toBe(estimatePromptTokens(body))
    expect(summary.completionTokens).toBe(2)
    expect(summary.totalTokens).toBe(summary.promptTokens + 2)
    expect(summary.requests).toBe(1)
  })

  test("fails over on a non-200 stream response", async () => {
    const store = fresh()
    store.upsertOrgan(
      {
        id: "alpha",
        kind: "openai-compatible",
        baseUrl: "https://alpha.example/v1",
        priority: 5,
        failureThreshold: 2,
      },
      1000,
    )
    store.upsertOrgan(
      { id: "beta", kind: "openai-compatible", baseUrl: "https://beta.example/v1", priority: 1 },
      1000,
    )
    const sse = sseWithUsage(["ok"], { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).includes("alpha.example")) return new Response("rate limited", { status: 429 })
      return sseResponse(sse)
    }) as unknown as typeof fetch
    const response = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("x-graft-organ")).toBe("beta")
    expect(await response.text()).toBe(sse)
    expect(store.getOrgan("alpha")!.failureCount).toBe(1)
    expect(store.getOrgan("beta")!.status).toBe("healthy")
    expect(store.usageSummary(0).failed).toBe(1)
    expect(store.usageSummary(0).succeeded).toBe(1)
  })

  test("fails over when an upstream 200 stream has no body", async () => {
    const store = fresh()
    store.upsertOrgan(
      { id: "empty", kind: "openai-compatible", baseUrl: "https://empty.example/v1", failureThreshold: 5 },
      1000,
    )
    const fetchImpl = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch
    const response = await handleChatCompletions(
      store,
      completionsRequest({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      { now: 5000, fetchImpl },
    )
    expect(response.status).toBe(502)
    expect(store.getOrgan("empty")!.lastError).toBe("upstream returned an empty stream body")
  })
})

describe("request validation", () => {
  test("rejects malformed JSON, non-object bodies and missing messages", async () => {
    const store = fresh()
    store.upsertOrgan({ id: "m", kind: "mock" }, 1000)
    const invalidJson = await handleChatCompletions(store, completionsRequest("{not json"), { now: 1000 })
    expect(invalidJson.status).toBe(400)
    expect(((await invalidJson.json()) as { error: { type: string } }).error.type).toBe("invalid_request_error")

    const arrayBody = await handleChatCompletions(store, completionsRequest([1, 2, 3]), { now: 1000 })
    expect(arrayBody.status).toBe(400)

    const noMessages = await handleChatCompletions(store, completionsRequest({ model: "auto" }), { now: 1000 })
    expect(noMessages.status).toBe(400)
    expect(((await noMessages.json()) as { error: { message: string } }).error.message).toContain("messages")
    expect(store.usageSummary(0).requests).toBe(0)
  })

  test("token estimation helpers handle empty and structured content", () => {
    expect(estimateTokensFromText("")).toBe(0)
    expect(estimateTokensFromText("abcd")).toBe(1)
    expect(estimateTokensFromText("abcde")).toBe(2)
    expect(
      estimatePromptTokens({
        messages: [
          { role: "system", content: "rules" },
          { role: "user", content: [{ type: "text", text: "12345678" }] },
        ],
      }),
    ).toBeGreaterThan(4)
  })
})
