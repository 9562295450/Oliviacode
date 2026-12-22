export * as BrowserSearch from "./search.js"

/**
 * Search extraction for the in-app browser.
 *
 * The accessibility snapshot is the right surface for *acting* ("click Sign
 * in"), but it is pruned and capped, and on a search results page the nav
 * chrome fills the budget before the first result. Extraction therefore runs
 * as script in the page and returns plain rows; the snapshot stays for
 * interaction refs.
 */

/** The engines we know how to read, as a literal tuple so schemas can name them. */
export const engineNames = ["duckduckgo", "bing", "google"] as const

export type SearchEngine = (typeof engineNames)[number]

export type SearchHit = {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

const ENGINES: Record<SearchEngine, { readonly home: string; readonly anchors: string[]; readonly snippets: string[] }> =
  {
    duckduckgo: {
      home: "https://duckduckgo.com/",
      anchors: ['a[data-testid="result-title-a"]', "a.result__a"],
      snippets: [".result__snippet", '[data-result="snippet"]'],
    },
    bing: {
      home: "https://www.bing.com/",
      anchors: ["li.b_algo h2 a"],
      snippets: ["li.b_algo p"],
    },
    google: {
      home: "https://www.google.com/",
      anchors: ["#search a h3", "#search a[jsname]"],
      snippets: ["#search .VwiC3b", "#search div[data-sncf]"],
    },
  }

export function engines(): SearchEngine[] {
  return engineNames.filter((engine) => engine in ENGINES)
}

/** The results page for a query. The engine's own host is the one the browser already trusts. */
export function engineUrl(engine: SearchEngine, query: string): string {
  const trimmed = query.trim()
  const home = ENGINES[engine].home
  return `${home}search?q=${encodeURIComponent(trimmed)}`
}

const host = (value: string) => {
  try {
    return new URL(value).host
  } catch {
    return ""
  }
}

export type SearchTarget<ID extends string = string> =
  | { readonly type: "navigate"; readonly tabID: ID; readonly url: string }
  | { readonly type: "tabs.open"; readonly url: string }

/**
 * Where the engine page goes: an already-open tab on that host is reused,
 * otherwise one is opened. One tab per engine, not one per search.
 *
 * Generic over the id so a caller holding the browser's branded TabID gets
 * it back unchanged; a plain string stays a plain string.
 */
export function searchTarget<ID extends string>(
  tabs: readonly { readonly id: ID; readonly url: string }[],
  address: string,
): SearchTarget<ID> {
  const existing = tabs.find((entry) => host(entry.url) === host(address))
  return existing ? { type: "navigate", tabID: existing.id, url: address } : { type: "tabs.open", url: address }
}

/**
 * One expression that the browser's evaluate runs in the page.
 *
 * It must be a single expression (the host evaluates it as one), so it is an
 * immediately-invoked function returning plain rows. Titles and snippets are
 * clamped here: the model pays for every character, and a result list does
 * not need a whole paragraph.
 */
export function extractScript(engine: SearchEngine, limit = 8): string {
  const config = ENGINES[engine]
  const anchors = JSON.stringify(config.anchors)
  const snippets = JSON.stringify(config.snippets)
  const cap = Math.max(1, Math.min(20, Math.trunc(limit)))

  return `(() => {
    const anchors = ${anchors};
    const snippets = ${snippets};
    const clamp = (text, max) => (text || "").replace(/\\s+/g, " ").trim().slice(0, max);
    const seen = new Set();
    const rows = [];
    for (const selector of anchors) {
      for (const element of document.querySelectorAll(selector)) {
        const link = element.closest("a") || element;
        const url = link.href || "";
        if (!/^https?:/i.test(url) || seen.has(url)) continue;
        seen.add(url);
        let block = link;
        for (let depth = 0; depth < 6 && block.parentElement; depth++) {
          block = block.parentElement;
          if (snippets.some((selector) => block.querySelector(selector))) break;
        }
        const snippet = snippets.map((selector) => block.querySelector(selector)).find(Boolean);
        rows.push({ title: clamp(link.textContent, 200), url, snippet: clamp(snippet && snippet.textContent, 400) });
        if (rows.length >= ${cap}) return rows;
      }
    }
    return rows;
  })()`
}

/**
 * Keep only usable rows: http(s), a title, no duplicates, in page order.
 *
 * `excludeHost` drops the engine's own links - ad slots and redirects that did
 * not unwrap - which are never the answer the user wanted.
 */
export function normalizeHits(
  raw: unknown,
  limit = 8,
  options: { readonly excludeHost?: string } = {},
): SearchHit[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const hits: SearchHit[] = []

  for (const row of raw) {
    if (!row || typeof row !== "object") continue
    const value = row as Record<string, unknown>
    const url = typeof value.url === "string" ? value.url.trim() : ""
    const title = typeof value.title === "string" ? value.title.replace(/\s+/g, " ").trim() : ""
    const snippet = typeof value.snippet === "string" ? value.snippet.replace(/\s+/g, " ").trim() : ""
    if (!/^https?:/i.test(url) || !title || seen.has(url)) continue
    if (options.excludeHost && host(url) === options.excludeHost) continue
    seen.add(url)
    hits.push({ title: title.slice(0, 200), url, snippet: snippet.slice(0, 400) })
    if (hits.length >= limit) break
  }

  return hits
}
