import { describe, expect, test } from "bun:test"
import { speakableChunks } from "./kokoro"

describe("speakableChunks", () => {
  test("short text is one unit", () => {
    expect(speakableChunks("Hello there.")).toEqual(["Hello there."])
    expect(speakableChunks("   ")).toEqual([])
  })

  test("a long sentence is cut at clauses, none over the limit", () => {
    const text = `${"first clause, ".repeat(6)}last bit, and the end of it.`
    const chunks = speakableChunks(text, 60)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(60)
    // Nothing is lost between the cuts.
    expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "))
  })

  test("a run with no clause separator is left whole rather than cut mid-word", () => {
    const text = "word ".repeat(40).trim()
    expect(speakableChunks(text, 60)).toEqual([text])
  })
})
