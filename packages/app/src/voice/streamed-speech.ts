/**
 * Speakable form of a still-streaming reply. Mirrors the final-announce
 * cleanup, plus holds back anything that could still change shape: an open
 * code fence, an incomplete markdown link. Held-back tails keep everything
 * already sent a true prefix of the final text, so the announce path can
 * speak only the remainder instead of repeating the reply.
 */
export function speakableStreaming(text: string): string {
  let value = text
  const fences = value.match(/```/g)?.length ?? 0
  if (fences % 2 === 1) value = value.slice(0, value.lastIndexOf("```"))
  value = value.replace(/```[\s\S]*?```/g, "")
  const open = value.lastIndexOf("[")
  if (open > value.lastIndexOf("]")) value = value.slice(0, open)
  const linkOpen = value.lastIndexOf("](")
  if (linkOpen >= 0 && !value.slice(linkOpen).includes(")")) {
    const bracket = value.lastIndexOf("[", linkOpen)
    value = value.slice(0, bracket >= 0 ? bracket : linkOpen)
  }
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>|]/g, "")
    .trim()
}

/** The next complete-sentence (or clause, for very long runs) segment in `tail`, with its raw length. */
export function nextSegment(tail: string): { text: string; length: number } | undefined {
  const sentence = tail.match(/^[\s\S]*?[.!?]+["')\]]*(?:\s+|$)/)
  if (sentence && sentence[0].trim().length >= 2) return { text: sentence[0].trim(), length: sentence[0].length }
  if (tail.length > 170) {
    const cut = Math.max(tail.lastIndexOf(", ", 170), tail.lastIndexOf("; ", 170))
    if (cut > 70) return { text: tail.slice(0, cut + 1).trim(), length: cut + 2 }
  }
  return undefined
}
