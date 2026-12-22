#!/usr/bin/env node
/**
 * Oliviacode web tools — a local MCP server the bundled engine launches at startup.
 *
 * ChatGPT gives its model a search/fetch pair and lets any MCP host add more; this is the same
 * shape, local, so the engine gains web research without a hosted service in the path. The
 * server names no endpoint of its own: the search backend arrives in `web-tools.json`, which is
 * a user file next to this script.
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdio. stdout carries protocol frames only;
 * diagnostics go to stderr, because one stray stdout write corrupts the stream.
 */

import { promises as dns } from "node:dns"
import { readFileSync } from "node:fs"
import { isIP } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]

/** Hard ceilings. A hostile or broken upstream must fail, not hang the engine's tool call. */
const LIMITS = {
  searchTimeoutMs: 15_000,
  /** One provider's slice of the chain; a blocked engine fails here, not in the whole search. */
  providerTimeoutMs: 8_000,
  /** The whole chain. Past this the search answers with whatever it has and what failed. */
  chainTimeoutMs: 25_000,
  fetchTimeoutMs: 20_000,
  maxResults: 10,
  maxBytes: 1_048_576,
  maxChars: 20_000,
  maxRedirects: 5,
  maxQueryChars: 400,
}

const DEFAULT_CONFIG = {
  search: { provider: "none", baseUrl: "", apiKey: "", maxResults: 8, providers: [] },
  fetch: { maxBytes: LIMITS.maxBytes, maxChars: LIMITS.maxChars },
}

/**
 * Engines that need no key, in the order they are tried after the configured
 * ones. They are public HTML pages, so any of them can rate-limit or bot-check
 * a given network; the chain is what makes that survivable.
 */
const KEYLESS_CHAIN = ["duckduckgo", "bing", "mojeek"]

function log(message, detail) {
  process.stderr.write(`[web-tools] ${message}${detail ? ` ${JSON.stringify(detail)}` : ""}\n`)
}

function configPath() {
  if (process.env.OLIVIACODE_WEB_TOOLS_CONFIG) return process.env.OLIVIACODE_WEB_TOOLS_CONFIG
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "web-tools.json")
}

function loadConfig() {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), "utf8"))
    const search = { ...DEFAULT_CONFIG.search, ...(parsed.search ?? {}) }
    const fetch = { ...DEFAULT_CONFIG.fetch, ...(parsed.fetch ?? {}) }

    return {
      search: {
        provider: typeof search.provider === "string" ? search.provider : "none",
        baseUrl: typeof search.baseUrl === "string" ? search.baseUrl.replace(/\/+$/, "") : "",
        apiKey: typeof search.apiKey === "string" ? search.apiKey : "",
        maxResults: clampInt(search.maxResults, 1, LIMITS.maxResults, 8),
        providers: Array.isArray(search.providers)
          ? search.providers
              .filter((entry) => entry && typeof entry.provider === "string")
              .map((entry) => ({
                provider: entry.provider,
                baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl.replace(/\/+$/, "") : "",
                apiKey: typeof entry.apiKey === "string" ? entry.apiKey : "",
              }))
          : [],
      },
      fetch: {
        maxBytes: clampInt(fetch.maxBytes, 1_024, LIMITS.maxBytes, LIMITS.maxBytes),
        maxChars: clampInt(fetch.maxChars, 1_000, LIMITS.maxChars, LIMITS.maxChars),
      },
    }
  } catch (error) {
    log("config unreadable, web tools stay off", { path: configPath(), error: String(error) })
    return structuredClone(DEFAULT_CONFIG)
  }
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/* --------------------------------------------------------------------------------------------
 * Address guard
 *
 * `web_fetch` is reachable from a model, so it must not become a localhost/metadata proxy. Every
 * hostname is resolved and every answer checked; a name that resolves to more than one address is
 * refused if any of them is private, because the fetch would land on whichever one wins the race.
 * ------------------------------------------------------------------------------------------ */

const BLOCKED_V4 = [
  [/^0\./, "this network"],
  [/^10\./, "private"],
  [/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, "carrier-grade NAT"],
  [/^127\./, "loopback"],
  [/^169\.254\./, "link-local"],
  [/^172\.(1[6-9]|2\d|3[01])\./, "private"],
  [/^192\.168\./, "private"],
  [/^198\.1[89]\./, "benchmarking"],
  [/^22[4-9]\./, "multicast"],
  [/^2[3-5]\d\./, "multicast/reserved"],
]

function isBlockedV4(address) {
  return BLOCKED_V4.some(([pattern]) => pattern.test(address))
}

function isBlockedV6(address) {
  const lower = address.toLowerCase()

  if (lower === "::" || lower === "::1") return true
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true
  if (lower.startsWith("ff")) return true
  // IPv4-mapped (::ffff:127.0.0.1) and NAT64 (64:ff9b::/96) reach v4 space through a v6 literal.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isBlockedV4(mapped[1])
  if (lower.startsWith("64:ff9b::")) return true

  return false
}

async function assertPublicHost(hostname) {
  const literal = isIP(hostname)
  if (literal === 4) {
    if (isBlockedV4(hostname)) throw new Error(`Refusing ${hostname}: non-public address.`)
    return
  }
  if (literal === 6) {
    if (isBlockedV6(hostname)) throw new Error(`Refusing ${hostname}: non-public address.`)
    return
  }

  let answers
  try {
    answers = await dns.lookup(hostname, { all: true, verbatim: true })
  } catch {
    throw new Error(`Cannot resolve ${hostname}.`)
  }
  if (answers.length === 0) throw new Error(`Cannot resolve ${hostname}.`)

  for (const { address, family } of answers) {
    const blocked = family === 6 ? isBlockedV6(address) : isBlockedV4(address)
    if (blocked) throw new Error(`Refusing ${hostname}: resolves to a non-public address (${address}).`)
  }
}

/* --------------------------------------------------------------------------------------------
 * HTML → text
 * ------------------------------------------------------------------------------------------ */

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–",
  hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", middot: "·",
}

function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code < 9 || code > 0x10ffff) return match
      try {
        return String.fromCodePoint(code)
      } catch {
        return match
      }
    }
    const named = ENTITIES[body.toLowerCase()]
    return named ?? match
  })
}

function htmlToText(html) {
  const withoutHead = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")

  const block = withoutHead
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dl)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")

  return decodeEntities(block.replace(/<[^>]+>/g, " "))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function titleOf(html) {
  const match = html.match(/<title\b[^>]*>([\s\S]{1,300}?)<\/title>/i)
  return match ? decodeEntities(match[1]).replace(/\s+/g, " ").trim() : ""
}

/* --------------------------------------------------------------------------------------------
 * Fetch with redirects handled by hand, so every hop goes through the address guard
 * ------------------------------------------------------------------------------------------ */

async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`Response is ${declared} bytes; limit is ${maxBytes}.`)

  if (!response.body) return ""

  const reader = response.body.getReader()
  const chunks = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new Error(`Response exceeded ${maxBytes} bytes.`)
      chunks.push(value)
    }
  } finally {
    reader.releaseLock?.()
  }

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")
}

async function fetchDocument(rawUrl, limits) {
  let target = new URL(rawUrl)

  for (let hop = 0; hop <= LIMITS.maxRedirects; hop += 1) {
    if (target.protocol !== "https:" && target.protocol !== "http:")
      throw new Error(`Refusing ${target.protocol} URLs; only http and https are fetched.`)

    await assertPublicHost(target.hostname)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), LIMITS.fetchTimeoutMs)

    try {
      const response = await fetch(target, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          // Identify honestly; a site that blocks this is entitled to.
          "user-agent": "Oliviacode-WebTools/1.0 (+https://github.com/9562295450/Oliviacode)",
          accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        },
      })

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location")
        if (!location) throw new Error(`HTTP ${response.status} without a Location header.`)
        target = new URL(location, target)
        continue
      }

      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
      const body = await readCapped(response, limits.maxBytes)
      const isHtml = contentType.includes("html") || (!contentType && /<\/?(html|body|div|p)\b/i.test(body))

      return {
        url: target.toString(),
        status: response.status,
        contentType: contentType || "unknown",
        title: isHtml ? titleOf(body) : "",
        text: isHtml ? htmlToText(body) : body.trim(),
        // Search adapters parse result markup, so the raw document travels too.
        html: isHtml ? body : "",
        truncated: false,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  throw new Error(`More than ${LIMITS.maxRedirects} redirects.`)
}

/* --------------------------------------------------------------------------------------------
 * Search adapters. Each one names a response shape, not a vendor URL: baseUrl is config.
 * ------------------------------------------------------------------------------------------ */

function requireBaseUrl(search) {
  if (!search.baseUrl) throw new Error(`web-tools.json sets search.provider to "${search.provider}" but has no search.baseUrl.`)
  let parsed
  try {
    parsed = new URL(search.baseUrl)
  } catch {
    throw new Error(`search.baseUrl is not a URL: ${search.baseUrl}`)
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new Error("search.baseUrl must be http(s).")
  return parsed
}

async function requestJson(url, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LIMITS.searchTimeoutMs)

  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    if (!response.ok) throw new Error(`Search backend returned HTTP ${response.status}.`)
    const text = await readCapped(response, LIMITS.maxBytes)
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

function normaliseResults(rows, limit) {
  return rows
    .map((row) => ({
      title: String(row.title ?? row.name ?? "").trim().slice(0, 300),
      url: String(row.url ?? row.link ?? "").trim(),
      snippet: String(row.content ?? row.description ?? row.snippet ?? row.text ?? "").replace(/\s+/g, " ").trim().slice(0, 600),
    }))
    .filter((row) => row.url)
    .slice(0, limit)
}

const ADAPTERS = {
  async searxng(search, query, limit) {
    const base = requireBaseUrl(search)
    const url = new URL(`${base.origin}${base.pathname.replace(/\/$/, "")}/search`)
    url.searchParams.set("q", query)
    url.searchParams.set("format", "json")
    const body = await requestJson(url, { headers: { accept: "application/json" } })
    return normaliseResults(body.results ?? [], limit)
  },

  async brave(search, query, limit) {
    const base = requireBaseUrl(search)
    const url = new URL(`${base.origin}/res/v1/web/search`)
    url.searchParams.set("q", query)
    url.searchParams.set("count", String(limit))
    const body = await requestJson(url, {
      headers: { accept: "application/json", "x-subscription-token": search.apiKey },
    })
    return normaliseResults(body.web?.results ?? [], limit)
  },

  async tavily(search, query, limit) {
    const base = requireBaseUrl(search)
    const url = new URL(`${base.origin}${base.pathname.replace(/\/$/, "") || ""}/search`)
    const body = await requestJson(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query, max_results: limit, api_key: search.apiKey }),
    })
    return normaliseResults(body.results ?? [], limit)
  },

  async exa(search, query, limit) {
    const base = requireBaseUrl(search)
    const url = new URL(`${base.origin}${base.pathname.replace(/\/$/, "") || ""}/search`)
    const body = await requestJson(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-api-key": search.apiKey },
      body: JSON.stringify({ query, numResults: limit, contents: { text: { maxCharacters: 600 } } }),
    })
    return normaliseResults(body.results ?? [], limit)
  },

  async duckduckgo(_search, query, limit) {
    const page = await fetchDocument(`${KEYLESS_BASE.duckduckgo}?q=${encodeURIComponent(query)}`, DEFAULT_CONFIG.fetch)
    // A challenge page is not an empty result set: say so, and let the chain
    // move on (or the agent use the real browser, which is not challenged).
    if (/anomaly-modal|challenge-form|bots use DuckDuckGo/i.test(page.html))
      throw new Error("DuckDuckGo returned a bot challenge; use the browser tools for this query")
    return parseRows(
      page.html,
      limit,
      /<div[^>]+class="[^"]*result__body[^"]*"[\s\S]*?(?=<div[^>]+class="[^"]*result__body|$)/gi,
      /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
      /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i,
      decodeDuckUrl,
    )
  },

  async bing(_search, query, limit) {
    const page = await fetchDocument(`${KEYLESS_BASE.bing}?q=${encodeURIComponent(query)}`, DEFAULT_CONFIG.fetch)
    return parseRows(
      page.html,
      limit,
      /<li class="b_algo"[\s\S]*?(?=<li class="b_algo"|<\/ol>|$)/gi,
      /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
      /<p[^>]*>([\s\S]*?)<\/p>/i,
      decodeBingUrl,
    )
  },

  async mojeek(_search, query, limit) {
    const page = await fetchDocument(`${KEYLESS_BASE.mojeek}?q=${encodeURIComponent(query)}`, DEFAULT_CONFIG.fetch)
    return parseRows(
      page.html,
      limit,
      /<li>\s*<h2[\s\S]*?(?=<li>|<\/ul>|$)/gi,
      /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
      /<p class="s"[^>]*>([\s\S]*?)<\/p>/i,
    )
  },
}

const KEYLESS_BASE = {
  duckduckgo: "https://html.duckduckgo.com/html/",
  bing: "https://www.bing.com/search",
  mojeek: "https://www.mojeek.com/search",
}

function stripTags(html) {
  return decodeEntities(String(html ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
}

/** DuckDuckGo links are wrapped in a redirect; `uddg` is the real target. */
function decodeDuckUrl(href) {
  try {
    const url = new URL(decodeEntities(href), "https://duckduckgo.com")
    return url.searchParams.get("uddg") ?? url.toString()
  } catch {
    return href
  }
}

/**
 * Bing wraps every result in `/ck/a?...&u=a1<base64url target>`.
 * The `a1` prefix is a version marker; the rest decodes to the URL.
 */
function decodeBingUrl(href) {
  try {
    const url = new URL(decodeEntities(href))
    if (!url.hostname.endsWith("bing.com")) return url.toString()
    const target = url.searchParams.get("u")
    if (!target) return url.toString()
    const raw = (target.startsWith("a1") ? target.slice(2) : target).replace(/-/g, "+").replace(/_/g, "/")
    const decoded = Buffer.from(raw + "=".repeat((4 - (raw.length % 4)) % 4), "base64").toString("utf8")
    return /^https?:\/\//i.test(decoded) ? decoded : url.toString()
  } catch {
    return href
  }
}

/** One engine's result page, read tolerantly: a changed template yields fewer rows, not a crash. */
function parseRows(html, limit, blocks, link, snippet, cleanUrl) {
  const rows = []
  if (!html) return rows

  for (const match of html.matchAll(blocks)) {
    const block = match[0]
    const found = link.exec(block)
    if (!found) continue
    const url = cleanUrl ? cleanUrl(found[1]) : decodeEntities(found[1])
    const title = stripTags(found[2])
    const text = snippet ? stripTags(snippet.exec(block)?.[1] ?? "") : ""
    if (!url || !title) continue
    rows.push({ title: title.slice(0, 300), url, snippet: text.slice(0, 600) })
    if (rows.length >= limit) break
  }
  return rows
}

/* --------------------------------------------------------------------------------------------
 * The chain
 *
 * One engine is a single point of failure: keyless backends rate-limit, a
 * network gets bot-checked, a local service stops running. The chain tries
 * the configured providers first and the keyless engines after them, in
 * parallel waves, and remembers which ones just failed so a dead provider is
 * rested instead of costing every search its timeout.
 * ------------------------------------------------------------------------------------------ */

const REST_MS = 60_000
const FAILURES_TO_REST = 2
const health = new Map()

function resting(provider, now = Date.now()) {
  const entry = health.get(provider)
  return !!entry && entry.restUntil > now
}

function recordProvider(provider, ok, now = Date.now()) {
  const entry = health.get(provider) ?? { failures: 0, restUntil: 0 }
  if (ok) {
    health.set(provider, { failures: 0, restUntil: 0 })
    return
  }
  const failures = entry.failures + 1
  health.set(provider, { failures, restUntil: failures >= FAILURES_TO_REST ? now + REST_MS : 0 })
}

/** The configured entries first, then every keyless engine that is not already in the list. */
function searchChain(search) {
  const entries = search.providers.map((entry) => ({ ...entry }))
  if (search.provider !== "none" && !entries.some((entry) => entry.provider === search.provider))
    entries.unshift({ provider: search.provider, baseUrl: search.baseUrl, apiKey: search.apiKey })
  for (const provider of KEYLESS_CHAIN)
    if (!entries.some((entry) => entry.provider === provider))
      entries.push({ provider, baseUrl: "", apiKey: "" })
  return entries.filter((entry) => ADAPTERS[entry.provider])
}

function withTimeout(promise, ms, name) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} timed out after ${Math.round(ms / 1000)}s`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * One wave, settled early: as soon as a provider has filled the limit the rest
 * of the wave is no longer worth waiting for. The slower requests keep running
 * in the background only to record their health; their rows are not used.
 */
function runWave(wave, query, limit) {
  return new Promise((resolve) => {
    const answers = []
    const errors = []
    let rowCount = 0
    let settled = 0
    let done = false

    const finish = () => {
      if (done) return
      done = true
      resolve({ answers: [...answers], errors: [...errors] })
    }

    for (const entry of wave) {
      withTimeout(ADAPTERS[entry.provider](entry, query, limit), LIMITS.providerTimeoutMs, entry.provider)
        .then((value) => {
          recordProvider(entry.provider, true)
          rowCount += value.length
          if (value.length) answers.push({ provider: entry.provider, rows: value })
        })
        .catch((error) => {
          recordProvider(entry.provider, false)
          errors.push(`${entry.provider}: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          settled += 1
          if (settled === wave.length || rowCount >= limit) finish()
        })
    }
  })
}

/**
 * Run the chain until enough rows exist or the budget is spent. A wave is
 * three providers in parallel: fast enough that a working engine answers in
 * about a second, small enough that a blocked network is not hammered.
 */
async function runSearch(chain, query, limit) {
  const now = Date.now()
  const deadline = now + LIMITS.chainTimeoutMs
  const results = new Map()
  const answered = []
  const errors = []
  const usable = []

  for (const entry of chain) {
    if (resting(entry.provider, now)) errors.push(`${entry.provider}: resting after repeated failures`)
    else usable.push(entry)
  }

  for (let start = 0; start < usable.length && results.size < limit; start += 3) {
    if (Date.now() > deadline) {
      errors.push("chain: out of time")
      break
    }
    const wave = usable.slice(start, start + 3)
    const settled = await runWave(wave, query, limit)
    errors.push(...settled.errors)
    for (const answer of settled.answers) {
      if (!answered.includes(answer.provider)) answered.push(answer.provider)
      for (const row of answer.rows) {
        if (results.has(row.url) || results.size >= limit) continue
        results.set(row.url, row)
      }
    }
  }

  return { results: [...results.values()], answered, errors }
}

/* --------------------------------------------------------------------------------------------
 * Tools
 * ------------------------------------------------------------------------------------------ */

const TOOLS = [
  {
    name: "web_search",
    title: "Search the web",
    description:
      "Search the open web and return ranked results with title, URL and snippet. Tries every configured provider and then keyless engines, so one blocked backend does not fail the search. Use it first for anything current; follow up with web_fetch on the URLs worth reading. If it fails or the engines bot-check it, browser.search runs the same search in the real in-app browser. For pages that need clicking, scrolling or a sign-in, open them with the browser tools instead.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: LIMITS.maxQueryChars, description: "Search terms." },
        count: { type: "integer", minimum: 1, maximum: LIMITS.maxResults, description: "Results to return. Default 8." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "web_fetch",
    title: "Fetch a page",
    description:
      "Fetch one http(s) page and return its readable text with the title and final URL. Private, loopback and link-local addresses are refused. Long pages are capped.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1, maxLength: 2048, description: "Absolute http(s) URL." },
        maxChars: { type: "integer", minimum: 500, maximum: LIMITS.maxChars, description: "Characters of text to return." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
]

function textResult(text) {
  return { content: [{ type: "text", text }] }
}

function errorResult(text) {
  return { content: [{ type: "text", text }], isError: true }
}

async function callTool(name, args) {
  const config = loadConfig()

  if (name === "web_search") {
    const query = typeof args.query === "string" ? args.query.trim() : ""
    if (!query) return errorResult("web_search needs a query.")
    if (query.length > LIMITS.maxQueryChars) return errorResult(`Query longer than ${LIMITS.maxQueryChars} characters.`)

    const limit = clampInt(args.count, 1, LIMITS.maxResults, config.search.maxResults)
    const chain = searchChain(config.search)
    if (chain.length === 0)
      return errorResult(`No usable search provider. Supported: ${Object.keys(ADAPTERS).join(", ")}.`)

    const run = await runSearch(chain, query, limit)
    if (run.results.length === 0)
      return errorResult(
        `Search failed on every provider for "${query}":\n${run.errors.join("\n")}\nIf a browser is attached, browser.search runs the engine in the real in-app browser instead.`,
      )

    const body = run.results
      .map((row, index) => `${index + 1}. ${row.title || row.url}\n   ${row.url}\n   ${row.snippet}`)
      .join("\n\n")
    return textResult(
      `${run.results.length} result${run.results.length === 1 ? "" : "s"} for "${query}" via ${run.answered.join(", ")}:\n\n${body}`,
    )
  }

  if (name === "web_fetch") {
    const url = typeof args.url === "string" ? args.url.trim() : ""
    if (!url) return errorResult("web_fetch needs a url.")
    if (url.length > 2048) return errorResult("URL longer than 2048 characters.")

    let parsed
    try {
      parsed = new URL(url)
    } catch {
      return errorResult(`Not an absolute URL: ${url}`)
    }

    try {
      const page = await fetchDocument(parsed.toString(), config.fetch)
      const limit = clampInt(args.maxChars, 500, config.fetch.maxChars, config.fetch.maxChars)
      const text = page.text.length > limit ? `${page.text.slice(0, limit)}\n\n[truncated at ${limit} characters]` : page.text

      const header = [`# ${page.title || "(untitled)"}`, page.url, `${page.contentType} · ${page.status}`].join("\n")
      return textResult(`${header}\n\n${text || "(no readable text)"}`)
    } catch (error) {
      return errorResult(`Fetch failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return errorResult(`Unknown tool: ${name}`)
}

/* --------------------------------------------------------------------------------------------
 * Terminal self-test
 *
 * `--search "<query>"` runs the same chain the tool runs and prints its answer,
 * so the search can be checked from a shell without starting the app.
 * ------------------------------------------------------------------------------------------ */

const searchFlag = process.argv.indexOf("--search")
if (searchFlag !== -1) {
  const query = process.argv[searchFlag + 1] ?? ""
  const config = loadConfig()
  const chain = searchChain(config.search)
  const run = await runSearch(chain, query, config.search.maxResults)
  process.stdout.write(
    `${JSON.stringify({ query, providers: chain.map((entry) => entry.provider), ...run }, null, 2)}\n`,
  )
  process.exit(0)
}

/* --------------------------------------------------------------------------------------------
 * JSON-RPC over stdio
 * ------------------------------------------------------------------------------------------ */

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } })
}

async function handle(message) {
  const { id, method, params } = message
  const isRequest = id !== undefined && id !== null

  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion
      return reply(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "oliviacode-web-tools", version: "1.0.0" },
        instructions:
          "Search and read the open web. Call web_search first, then web_fetch on the two or three best URLs. Quote the URL you relied on.",
      })
    }

    case "notifications/initialized":
    case "notifications/cancelled":
      return

    case "ping":
      return reply(id, {})

    case "tools/list":
      return reply(id, { tools: TOOLS })

    case "tools/call": {
      const name = params?.name
      const args = params?.arguments ?? {}
      if (typeof name !== "string") return fail(id, -32602, "tools/call needs a name.")
      const result = await callTool(name, args)
      return reply(id, result)
    }

    default:
      if (isRequest) return fail(id, -32601, `Method not found: ${method}`)
  }
}

let buffer = ""

process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk

  let newline
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue

    let message
    try {
      message = JSON.parse(line)
    } catch {
      fail(null, -32700, "Parse error.")
      continue
    }

    Promise.resolve()
      .then(() => handle(message))
      .catch((error) => {
        log("handler threw", { error: String(error) })
        if (message?.id !== undefined) fail(message.id, -32603, "Internal error.")
      })
  }
})

process.stdin.on("end", () => process.exit(0))
process.on("SIGTERM", () => process.exit(0))
log("ready", { config: configPath() })
