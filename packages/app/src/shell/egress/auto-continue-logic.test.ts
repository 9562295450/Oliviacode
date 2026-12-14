import { describe, expect, test } from "bun:test"
import { clearableErrorType, isClearableLimit, resumeDelayMs, resumeText, resumeVerdict } from "./auto-continue-logic"

describe("auto-continue verdict", () => {
  test("resumes when an armed rotation lands on a clearable limit", () => {
    expect(
      resumeVerdict({
        armed: true,
        phase: "ready",
        prevPhase: "rotating",
        errorType: "provider.free-limit",
        attempts: 0,
      }),
    ).toBe("resume")
  })

  test("waits while the rotation is still in flight", () => {
    expect(
      resumeVerdict({
        armed: true,
        phase: "rotating",
        prevPhase: "probing",
        errorType: "provider.rate-limit",
        attempts: 2,
      }),
    ).toBe("wait")
  })

  test("account limits never resume: a fresh exit carries the same account", () => {
    for (const errorType of ["provider.go-limit", "provider.budget-limit", "provider.chatgpt-limit"]) {
      expect(
        resumeVerdict({ armed: true, phase: "ready", prevPhase: "rotating", errorType, attempts: 0 }),
      ).toBe("ignore")
    }
  })

  test("unarmed egress never resumes on the user's behalf", () => {
    expect(
      resumeVerdict({
        armed: false,
        phase: "ready",
        prevPhase: "rotating",
        errorType: "provider.free-limit",
        attempts: 0,
      }),
    ).toBe("ignore")
  })

  test("exhaustion stops the loop instead of resubmitting forever", () => {
    expect(
      resumeVerdict({
        armed: true,
        phase: "armed",
        prevPhase: "rotating",
        errorType: "provider.free-limit",
        attempts: 8,
      }),
    ).toBe("exhausted")
  })

  test("no error, no resume", () => {
    expect(isClearableLimit(undefined)).toBeFalse()
    expect(
      resumeVerdict({ armed: true, phase: "ready", prevPhase: "rotating", errorType: undefined, attempts: 0 }),
    ).toBe("ignore")
  })
})

describe("clearable error detection", () => {
  test("the typed free-limit name is taken as is", () => {
    expect(clearableErrorType({ type: "provider.free-limit" })).toBe("provider.free-limit")
    expect(clearableErrorType({ type: "provider.rate-limit" })).toBe("provider.rate-limit")
  })

  test("the wall's prose under a generic name still arms a resume", () => {
    expect(
      clearableErrorType({
        type: "APIError",
        message: "You've used today's free messages. They reset at Dec 13, 2026, 8:08 AM. · Connect a provider",
      }),
    ).toBe("provider.free-limit")
    expect(
      clearableErrorType({ type: "APIError", response: { body: '{"error":"Free usage limit reached"}' } }),
    ).toBe("provider.free-limit")
  })

  test("an account refusal is not clearable", () => {
    expect(clearableErrorType({ type: "provider.go-limit", message: "Go usage limit exceeded" })).toBeUndefined()
    expect(clearableErrorType({ type: "APIError", message: "workspace budget exhausted" })).toBeUndefined()
    expect(clearableErrorType(undefined)).toBeUndefined()
  })
})

describe("auto-continue text and timing", () => {
  test("delay grows with attempts so a fresh sidecar has time to settle", () => {
    expect(resumeDelayMs(0)).toBe(1_200)
    expect(resumeDelayMs(3)).toBeGreaterThan(resumeDelayMs(0))
  })

  test("resume text carries the original ask verbatim", () => {
    expect(resumeText("build the thing", 2)).toContain("build the thing")
    expect(resumeText("build the thing", 2)).toContain("attempt 2/8")
  })
})
