import { describe, expect, test } from "bun:test"
import { engineUrl, engines, extractScript, normalizeHits, searchTarget } from "./search"

describe("engine url", () => {
  test("every engine has a results page", () => {
    for (const engine of engines()) {
      const url = new URL(engineUrl(engine, "test"))
      expect(url.protocol).toBe("https:")
      expect(url.searchParams.get("q")).toBe("test")
    }
  })

  test("the query is encoded, not interpolated", () => {
    const url = engineUrl("duckduckgo", 'a & b ? "c" #d')
    expect(url).toContain("q=a%20%26%20b%20%3F%20%22c%22%20%23d")
    expect(url.split("?")[0]).toBe("https://duckduckgo.com/search")
  })
})

describe("search target", () => {
  const address = "https://duckduckgo.com/search?q=x"

  test("an open tab on the engine is reused", () => {
    expect(searchTarget([{ id: "tab_a", url: "https://duckduckgo.com/?q=old" }], address)).toEqual({
      type: "navigate",
      tabID: "tab_a",
      url: address,
    })
  })

  test("no tab on the engine opens one", () => {
    expect(searchTarget([{ id: "tab_b", url: "https://example.com/" }], address)).toEqual({
      type: "tabs.open",
      url: address,
    })
    expect(searchTarget([], address)).toEqual({ type: "tabs.open", url: address })
  })

  test("a blank or unparsable tab is never treated as the engine", () => {
    expect(
      searchTarget(
        [
          { id: "tab_c", url: "about:blank" },
          { id: "tab_d", url: "not a url" },
        ],
        address,
      ),
    ).toEqual({ type: "tabs.open", url: address })
  })
})

describe("extract script", () => {
  test("is one expression the host can evaluate", () => {
    const script = extractScript("duckduckgo")
    expect(script.startsWith("(() => {")).toBeTrue()
    expect(script.trimEnd().endsWith("})()")).toBeTrue()
    expect(script).toContain("document.querySelectorAll")
  })

  test("carries the engine's selectors and the cap", () => {
    expect(extractScript("bing", 3)).toContain("b_algo")
    expect(extractScript("bing", 3)).toContain("rows.length >= 3")
    // The cap is bounded no matter what the caller asked.
    expect(extractScript("bing", 1000)).toContain("rows.length >= 20")
  })
})

describe("normalize hits", () => {
  test("keeps usable rows in order, deduped, capped", () => {
    const rows = normalizeHits(
      [
        { title: " One ", url: "https://a.test", snippet: " s1 " },
        { title: "dup", url: "https://a.test", snippet: "s2" },
        { title: "", url: "https://empty.test", snippet: "" },
        { title: "bad", url: "javascript:alert(1)", snippet: "" },
        { title: "Two", url: "http://b.test", snippet: "" },
      ],
      5,
    )
    expect(rows).toEqual([
      { title: "One", url: "https://a.test", snippet: "s1" },
      { title: "Two", url: "http://b.test", snippet: "" },
    ])
  })

  test("the engine's own links are dropped when asked", () => {
    const rows = normalizeHits(
      [
        { title: "ad", url: "https://www.bing.com/aclick?x=1", snippet: "" },
        { title: "real", url: "https://example.com/page", snippet: "" },
      ],
      8,
      { excludeHost: "www.bing.com" },
    )
    expect(rows.map((row) => row.url)).toEqual(["https://example.com/page"])
  })

  test("garbage in, empty out", () => {
    expect(normalizeHits(undefined)).toEqual([])
    expect(normalizeHits("nope")).toEqual([])
    expect(normalizeHits([null, 1, "x"])).toEqual([])
  })
})
