import { describe, expect, test } from "bun:test"
import { nextSegment, speakableStreaming } from "./streamed-speech"

describe("speakableStreaming", () => {
  test("holds back an open code fence", () => {
    expect(speakableStreaming("Done. Running ```const x =")).toBe("Done. Running")
  })

  test("removes closed code fences", () => {
    expect(speakableStreaming("Done.\n```\ncode\n```\nAll good.")).toBe("Done.\n\nAll good.")
  })

  test("holds back an incomplete link, resolves a complete one", () => {
    expect(speakableStreaming("See [the docs](https://example.com")).toBe("See")
    expect(speakableStreaming("See [the docs](https://example.com) now")).toBe("See the docs now")
  })

  test("strips markdown symbols like the final announce does", () => {
    expect(speakableStreaming("**Bold** and `code`")).toBe("Bold and code")
  })

  test("sent prefixes stay prefixes as text grows", () => {
    const early = speakableStreaming("Yes, I checked your system. You're on")
    const later = speakableStreaming("Yes, I checked your system. You're on Windows 11 now. Details follow")
    expect(later.startsWith(early)).toBe(true)
  })
})

describe("nextSegment", () => {
  test("emits a complete sentence with its raw length", () => {
    expect(nextSegment("Hello there. Rest")).toEqual({ text: "Hello there.", length: 13 })
  })

  test("waits for a terminator on an unfinished sentence", () => {
    expect(nextSegment("Hello there")).toBeUndefined()
  })

  test("breaks a very long run at a clause", () => {
    const tail = `${"word ".repeat(30)}, and then some more words keep going here`
    const segment = nextSegment(tail)
    expect(segment?.text.endsWith(",")).toBe(true)
    expect(segment && tail.startsWith(segment.text)).toBe(true)
  })
})
