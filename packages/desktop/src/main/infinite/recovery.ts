/**
 * Whether another rotation is worth spending.
 *
 * The engine reacts to a limit line by buying a new exit. That works only while the limit is
 * about the address. When a rotation lands on a different, probed address and the provider
 * refuses that one too, the address is not the thing being counted — and the next rotation
 * will buy the same answer again, one WARP re-registration at a time, while the notice on
 * screen never changes.
 *
 * This module keeps that score. One refusal on a fresh exit is a reason to try once more; two
 * is proof enough to stop and say so, because at that point the engine has already spent two
 * exits on the same refusal. The number is small on purpose: every strike is a tunnel the
 * user paid for in seconds of no connection.
 */

/** A fresh address refused again inside this window was spent for nothing. */
export const PROOF_WINDOW_MS = 120_000

/** Rotations that each bought a new address and still ended in the same refusal. */
export const STUCK_AFTER = 2

export type RecoveryProof = {
  /** When the last rotation landed on a different address, or 0 before the first one. */
  readonly rotatedAt: number
  /** Consecutive rotations that were followed by the same limit. */
  readonly strikes: number
  /** The rotation whose strike is already counted, so retries of one request cannot stack. */
  readonly countedFor: number
}

export const recoveryProof: RecoveryProof = { rotatedAt: 0, strikes: 0, countedFor: 0 }

export type ProofReading = {
  readonly proof: RecoveryProof
  /** `rotate` spends another exit; `stuck` says the limit is not about the address. */
  readonly verdict: "rotate" | "stuck"
  /** How many fresh exits have been refused, for the notice the panel shows. */
  readonly strike: number
}

/** Record a rotation that produced a different address and passed its trace probe. */
export function proofRotated(proof: RecoveryProof, now: number): RecoveryProof {
  return { rotatedAt: now, strikes: proof.strikes, countedFor: 0 }
}

/**
 * Read one limit line against the last rotation.
 *
 * A limit with no recent rotation is the ordinary case and rotates. A limit inside the window
 * is the provider refusing the address the rotation just bought, and counts once per rotation
 * no matter how many retry lines carry it — a queued request that fails ten times must not
 * look like ten attempts.
 */
export function proofLimit(proof: RecoveryProof, now: number): ProofReading {
  const inside = proof.rotatedAt !== 0 && now - proof.rotatedAt <= PROOF_WINDOW_MS
  if (!inside || proof.countedFor === proof.rotatedAt) return { proof, verdict: "rotate", strike: proof.strikes }

  const strikes = proof.strikes + 1
  const next = { ...proof, strikes, countedFor: proof.rotatedAt }
  return { proof: next, verdict: strikes >= STUCK_AFTER ? "stuck" : "rotate", strike: strikes }
}

/** A person asked again, or moved to another lane: forget the strikes, keep the clock. */
export function proofReset(proof: RecoveryProof): RecoveryProof {
  return proof.strikes === 0 ? proof : { ...proof, strikes: 0, countedFor: 0 }
}

/**
 * The quota bucket an exit address belongs to.
 *
 * The free allowance is counted per IPv6 /64, not per address: two exits that
 * differ only below the prefix share one allowance. Refusing a whole bucket
 * instead of an exact string is what stops a rotation from buying an address
 * that is spent by definition. IPv4 has no prefix to aggregate here, so the
 * address is its own bucket.
 */
export function exitBucket(ip: string): string {
  const value = ip.trim().toLowerCase().replace(/%.*$/, "")
  if (!value.includes(":")) return value

  const [head, tail] = value.includes("::") ? value.split("::") : [value, ""]
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]

  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")
}

/**
 * The sentence the panel shows when rotation has been proven not to help.
 *
 * It names the count because the count is the evidence: the user can see that the engine did
 * not simply give up on the first refusal. It never claims to know how the provider counts —
 * only what was tried, and what to do instead.
 */
export function stuckNotice(strikes: number) {
  if (strikes < STUCK_AFTER) return ""
  return `Rotating is not clearing this limit: ${strikes} new exits were refused too. Switch models or connect a provider.`
}

/**
 * Wording that identifies the free lane's allowance refusal.
 *
 * `FreeUsageLimitError` is the gateway's own type name and survives body flattening as prose.
 *
 * The allowance is counted **per exit address**, not per account. Upstream's inference proxy
 * forwards the client address as `x-zen-ip` and strips the caller's own credentials
 * (`proxyInference` in upstream `packages/console/app/src/lib/inference-proxy.ts`), so the
 * bucket that answers is keyed on the address the request arrives from. Measured on the live
 * gateway: the same model answered three seconds after a WARP rotation landed on a fresh
 * exit, then refused again once that exit had served its day's messages — with the same
 * 00:00 UTC `Retry-After` each time. A new exit therefore does carry a new allowance, which
 * is exactly why the engine rotates on this refusal instead of sitting on it.
 *
 * The gateway has worded this refusal several ways, and the list matters: a shape that
 * does not match here falls through to the quota patterns (`They reset at …` matches
 * `resets? at`), and a quota line is not rotated by default. The wall the user actually
 * saw was `You've used today's free messages. They reset at …` with the session error
 * type `provider.free-limit`; both name the free lane, neither contains the words
 * "free usage limit". Matching the typed names and the message wording keeps the
 * per-address allowance classified as what it is.
 */
export const FREE_ALLOWANCE =
  /free\s*usage\s*limit|freeusagelimiterror|provider[._\s-]?free[._\s-]?limit|\bfree[._\s-]?limit\b|free\s*messages?\b/i

/**
 * The sentence the panel shows while a free-limit rotation is still the right move.
 *
 * It names the mechanism because the mechanism is the answer: people rotate, see it work,
 * and then get told "rotating will not clear it" — which is the one sentence that makes them
 * stop using the lever that was working.
 */
export function allowanceNotice() {
  return "The free allowance is counted per exit address, so a fresh exit carries a fresh allowance. Rotating is what clears it; if fresh exits are refused too, connect a provider or wait for the provider's reset."
}

/**
 * The sentence the panel shows once fresh exits stop clearing the free allowance.
 *
 * Only reachable after the proof module has seen two different exits refused inside the
 * window — the same evidence standard as every other stuck notice, spent on the one limit
 * that used to clear on the first rotation.
 */
export function freeLimitStuck(strikes: number, reset = "") {
  const when = reset ? ` The provider says it resets at ${reset}.` : ""
  return `The free allowance is counted per exit address, and ${strikes} fresh exits were refused too.${when} Connect a provider or wait for the provider's reset.`
}

/**
 * The provider's own reset time from a refusal line, or empty when it named none.
 *
 * `They reset at Dec 13, 2026, 8:08 AM. · Connect a provider` is the shape the
 * gateway uses; the period ends the time, so a following sentence is not eaten.
 */
export function resetAt(line: string): string {
  const match = /reset(?:s)?\s+(?:at|in)\s+([^.\n·]{1,40})/i.exec(line)
  return match?.[1]?.trim() ?? ""
}

/**
 * The provider's own reset time from a refusal line, as epoch ms, or 0 when it named none
 * or the time can't be parsed.
 *
 * The gateway writes both "They reset at Dec 13, 2026, 8:08 AM." and "They reset at 8:46 AM."
 * A time-only stamp is parsed explicitly: `Date.parse("8:46 AM")` is NaN in V8, and passing
 * that NaN into the spent-bucket map silently disabled the whole spent-bucket memory.
 * "8:46 AM" means the next occurrence of that clock time (today, or tomorrow if past).
 * Relative "in 2 hours" / "in 45 minutes" is also understood.
 */
export function resetAtMs(line: string, now = Date.now()): number {
  const text = resetAt(line)
  if (!text) return 0

  // Full date: "Dec 13, 2026, 8:08 AM"
  const stamped = Date.parse(text)
  if (!Number.isNaN(stamped)) return stamped

  // Clock time only: "8:46 AM" / "8:49 PM" — next occurrence, never NaN.
  const clock = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text)
  if (clock) {
    const hour12 = Number(clock[1])
    const minute = Number(clock[2])
    const pm = clock[3]!.toUpperCase() === "PM"
    if (hour12 < 1 || hour12 > 12 || minute > 59) return 0

    const date = new Date(now)
    date.setHours((hour12 % 12) + (pm ? 12 : 0), minute, 0, 0)
    let ms = date.getTime()
    if (ms <= now) ms += 24 * 60 * 60 * 1000
    return ms
  }

  // Relative: "in 2 hours", "in 45 minutes", "in 2h 15m", "in 1d"
  const relative = /^(\d+(?:\.\d+)?)\s*(d|days?|h|hours?|m|mins?|minutes?|s|secs?|seconds?)/i.exec(text)
  if (relative) {
    const amount = Number(relative[1])
    const unit = relative[2]!.toLowerCase()
    const scale = unit.startsWith("d")
      ? 86_400_000
      : unit.startsWith("h")
        ? 3_600_000
        : unit.startsWith("m")
          ? 60_000
          : 1_000
    const ms = amount * scale
    return Number.isFinite(ms) && ms > 0 ? now + ms : 0
  }

  return 0
}


