/**
 * Auto-continue after egress rotation: the pure decisions.
 *
 * A limit that rotation can clear is per-exit-address: the free lane counts per source
 * address (`provider.free-limit`), and a provider rate limit is commonly per address too
 * (`provider.rate-limit`). Account limits — Go caps, workspace budgets, ChatGPT sharing —
 * follow the account to every exit, so resubmitting after a rotation would only spend
 * turns re-learning that. The engine's recovery proof stops rotating in that case; this
 * module stops resuming for the same reason.
 */

/** Session error types an egress rotation can actually clear. */
export const CLEARABLE_LIMITS = new Set(["provider.free-limit", "provider.rate-limit"])

/** Resubmissions per incident. Past this the answer is not another exit. */
export const AUTO_CONTINUE_MAX = 8

export type ResumeVerdict = "resume" | "wait" | "exhausted" | "ignore"

export function isClearableLimit(errorType: string | undefined): boolean {
  return errorType !== undefined && CLEARABLE_LIMITS.has(errorType)
}

export function resumeVerdict(input: {
  readonly armed: boolean
  readonly phase: string | undefined
  readonly prevPhase: string | undefined
  readonly errorType: string | undefined
  readonly attempts: number
}): ResumeVerdict {
  if (!isClearableLimit(input.errorType)) return "ignore"
  if (input.attempts >= AUTO_CONTINUE_MAX) return "exhausted"
  if (!input.armed) return "ignore"

  const landed =
    (input.prevPhase === "rotating" || input.prevPhase === "probing") &&
    (input.phase === "ready" || input.phase === "armed")
  if (landed) return "resume"

  // Armed and limited, but no rotation has landed yet: the watcher/engine owns the
  // rotation, and the phase-transition effect fires again when it does.
  if (input.phase === "rotating" || input.phase === "probing") return "wait"

  return "ignore"
}

/** Backoff before a resubmission: the sidecar restart lands first, then patience grows. */
export function resumeDelayMs(attempts: number): number {
  return 1_200 + Math.max(0, attempts) * 1_500
}

/** The resubmitted text: the interrupted ask verbatim, framed so the agent knows why. */
export function resumeText(original: string, attempt: number): string {
  return [
    `Continue the previous request. It was interrupted by a provider limit; egress rotated to a fresh exit and auto-continue resumed it (attempt ${attempt}/${AUTO_CONTINUE_MAX}).`,
    "",
    original,
  ].join("\n")
}
