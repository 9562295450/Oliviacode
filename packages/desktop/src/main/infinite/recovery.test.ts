import { describe, expect, test } from "bun:test"
import {
  FREE_ALLOWANCE,
  PROOF_WINDOW_MS,
  exitBucket,
  resetAt,
  resetAtMs,
  STUCK_AFTER,
  allowanceNotice,
  freeLimitStuck,
  proofLimit,
  proofReset,
  proofRotated,
  recoveryProof,
  stuckNotice,
} from "./recovery"

const t0 = 1_700_000_000_000

describe("recovery proof", () => {
  test("rotates on a limit that no rotation preceded", () => {
    const reading = proofLimit(recoveryProof, t0)
    expect(reading.verdict).toBe("rotate")
    expect(reading.strike).toBe(0)
    expect(reading.proof).toEqual(recoveryProof)
  })

  test("stops after the configured number of refused fresh exits", () => {
    let proof = recoveryProof
    let now = t0

    // Every rotation lands on a new address, and the provider refuses it again.
    for (let attempt = 1; attempt <= STUCK_AFTER; attempt += 1) {
      proof = proofRotated(proof, now)
      const reading = proofLimit(proof, now + 5_000)
      expect(reading.strike).toBe(attempt)
      expect(reading.verdict).toBe(attempt < STUCK_AFTER ? "rotate" : "stuck")
      proof = reading.proof
      now += 30_000
    }
  })

  test("counts one strike per rotation, however many retry lines carry it", () => {
    const proof = proofRotated(recoveryProof, t0)
    let reading = proofLimit(proof, t0 + 1_000)
    expect(reading.strike).toBe(1)

    // A queued request that fails ten times inside the same rotation is one attempt.
    for (let retry = 0; retry < 10; retry += 1) {
      reading = proofLimit(reading.proof, t0 + 2_000 + retry)
      expect(reading.strike).toBe(1)
      expect(reading.verdict).toBe("rotate")
    }
  })

  test("a rotation outside the window is not evidence about the address", () => {
    const proof = proofRotated(recoveryProof, t0)
    const reading = proofLimit(proof, t0 + PROOF_WINDOW_MS + 1)
    expect(reading.strike).toBe(0)
    expect(reading.verdict).toBe("rotate")
  })

  test("a manual rotation clears the strikes but keeps counting the new one", () => {
    let proof = proofRotated(recoveryProof, t0)
    proof = proofLimit(proof, t0 + 1_000).proof
    expect(proof.strikes).toBe(1)

    proof = proofReset(proof)
    expect(proof.strikes).toBe(0)

    proof = proofRotated(proof, t0 + 20_000)
    expect(proofLimit(proof, t0 + 21_000).strike).toBe(1)
  })

  test("returns the same object when there is nothing to reset", () => {
    expect(proofReset(recoveryProof)).toBe(recoveryProof)
  })

  test("the notice names the count and the way out", () => {
    expect(stuckNotice(0)).toBe("")
    expect(stuckNotice(1)).toBe("")
    const notice = stuckNotice(STUCK_AFTER)
    expect(notice).toContain(`${STUCK_AFTER} new exits`)
    expect(notice).toContain("Switch models or connect a provider.")
  })
})

describe("exit bucket", () => {
  test("two exits under one /64 are one bucket", () => {
    expect(exitBucket("2a09:bac5:d5dc:16dc::247:a6")).toBe("2a09:bac5:d5dc:16dc")
    expect(exitBucket("2a09:bac5:d5dc:16dc::999:1")).toBe(exitBucket("2a09:bac5:d5dc:16dc::247:a6"))
  })

  test("a different /64 is a different bucket", () => {
    expect(exitBucket("2a09:bac5:d5dc:16dc::247:a6")).not.toBe(exitBucket("2a09:bac5:d5d8:16c8::245:a7"))
  })

  test("leading zeros and case do not split a bucket", () => {
    expect(exitBucket("2A09:0BAC:0000:1::1")).toBe("2a09:bac:0:1")
    expect(exitBucket("2a09:bac:0:1::2")).toBe("2a09:bac:0:1")
  })

  test("an IPv4 address is its own bucket", () => {
    expect(exitBucket("45.66.35.13")).toBe("45.66.35.13")
  })

  test("the loopback shorthand expands", () => {
    expect(exitBucket("::1")).toBe("0:0:0:0")
  })
})

describe("free allowance", () => {
  // The sidecar logs the gateway's typed error and, when a gateway flattens the body, the prose.
  test("matches the typed error and its prose form", () => {
    expect(FREE_ALLOWANCE.test('FreeUsageLimitError: Free usage limit reached')).toBeTrue()
    expect(FREE_ALLOWANCE.test("Free usage limit reached. Free models work in OpenCode")).toBeTrue()
    expect(FREE_ALLOWANCE.test('message="free   usage limit reached"')).toBeTrue()
  })

  test("matches the line the sidecar actually logged when the wall appeared", () => {
    const line =
      'level=ERROR message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go"'
    expect(FREE_ALLOWANCE.test(line)).toBeTrue()
  })

  // This is the wall the user reported. It never says "free usage limit", and its
  // "They reset at …" wording matches the quota list, which does not rotate by default.
  test("matches the reset-time wording the panel shows", () => {
    const line =
      'level=ERROR message="stream error" providerID=opencode error.error="AI_APICallError: You\'ve used today\'s free messages. They reset at Dec 13, 2026, 8:08 AM. · Connect a provider"'
    expect(FREE_ALLOWANCE.test(line)).toBeTrue()
    expect(FREE_ALLOWANCE.test("You've used today's free messages. They reset at Dec 13, 2026, 8:08 AM.")).toBeTrue()
  })

  test("matches the session error type name", () => {
    expect(FREE_ALLOWANCE.test("provider.free-limit")).toBeTrue()
    expect(FREE_ALLOWANCE.test('error.type="provider.free_limit"')).toBeTrue()
  })

  test("the reset time is read from the provider's own words", () => {
    expect(resetAt("You've used today's free messages. They reset at Dec 13, 2026, 8:08 AM. · Connect a provider")).toBe(
      "Dec 13, 2026, 8:08 AM",
    )
    expect(resetAt("They reset at 8:27 PM")).toBe("8:27 PM")
    expect(resetAt("Free usage limit reached. Free models work in OpenCode")).toBe("")
  })

  test("the stuck notice carries the reset time when one was named", () => {
    expect(freeLimitStuck(2, "8:27 PM")).toContain("resets at 8:27 PM")
    expect(freeLimitStuck(2)).not.toContain("resets at")
  })

  test("the gateway's clock-only reset stamps parse to real future epochs", () => {
    // The gateway writes "They reset at 8:46 AM." — Date.parse of that string is NaN,
    // so a naive parse silently disabled spent-bucket memory for every real user.
    const now = new Date(2026, 11, 23, 8, 40, 0).getTime()
    const line = "You've used today's free messages. They reset at 8:46 AM. · Connect a provider"
    const at = resetAtMs(line, now)
    expect(Number.isFinite(at)).toBe(true)
    expect(at - now).toBe(6 * 60_000)

    // Already passed today means the next day's occurrence.
    const past = new Date(2026, 11, 23, 9, 0, 0).getTime()
    expect(resetAtMs("They reset at 8:46 AM", past) - past).toBe(23 * 60 * 60_000 + 46 * 60_000)

    // PM and full dates still work.
    expect(resetAtMs("They reset at 8:49 PM", now) - now).toBe(12 * 60 * 60_000 + 9 * 60_000)
    expect(resetAtMs("They reset at Dec 13, 2026, 8:08 AM.", now)).toBe(Date.parse("Dec 13, 2026, 8:08 AM"))

    // Relative resets and unparseable text never produce NaN.
    expect(resetAtMs("They reset in 2 hours", now) - now).toBe(2 * 60 * 60_000)
    expect(resetAtMs("They reset in 45 minutes", now) - now).toBe(45 * 60_000)
    expect(resetAtMs("Free models work in OpenCode", now)).toBe(0)
  })

  test("does not match an ordinary refusal that is about the address", () => {
    expect(FREE_ALLOWANCE.test("429 Too Many Requests")).toBeFalse()
    expect(FREE_ALLOWANCE.test("ECONNREFUSED: Unable to connect")).toBeFalse()
    expect(FREE_ALLOWANCE.test("quota exceeded for this workspace")).toBeFalse()
  })

  test("the notice names the exit address as the counter and rotation as the lever", () => {
    const notice = allowanceNotice()
    expect(notice).toContain("counted per exit address")
    expect(notice).toContain("Rotating is what clears it")
    expect(notice).toContain("connect a provider")
    expect(notice).not.toContain("Rotating will not clear it")
  })

  test("the stuck notice only fires on refusal of fresh exits and names the count", () => {
    expect(freeLimitStuck(1)).toContain("1 fresh exits")
    expect(freeLimitStuck(2)).toContain("2 fresh exits")
    expect(freeLimitStuck(2)).toContain("Connect a provider")
    expect(freeLimitStuck(2)).toContain("wait for the provider's reset")
  })
})
