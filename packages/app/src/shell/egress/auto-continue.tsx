import { createEffect, onCleanup } from "solid-js"
import { uuid } from "@opencode/util/uuid"
import { usePlatform } from "@/runtime/platform/platform"
import { useServer } from "@/runtime/server/current"
import { clearableErrorType, resumeDelayMs, resumeText, resumeVerdict } from "./auto-continue-logic"

/**
 * Armed egress, finished end to end.
 *
 * The engine already does its half unattended: the watcher sees the limit line in the
 * sidecar log, the rotation quality-tests fresh exits (trace + a one-token provider
 * probe through the lane), skips the ones still limited, and restarts the sidecar on
 * the winner. What used to stop there is the session: the turn that hit the limit sits
 * errored until a person resubmits it.
 *
 * This component closes that loop for the session it is mounted in. On session idle it
 * reads the last messages: a clearable limit (`provider.free-limit` /
 * `provider.rate-limit`) arms a pending resume with the interrupted ask; a clean
 * assistant answer clears it. When the egress phase lands rotating → ready/armed while
 * armed, the ask is resubmitted through the same session prompt path the composer and
 * voice tools use — capped and backed off by `auto-continue-logic`, so an account limit
 * (which no exit clears) stops instead of looping.
 */
export function EgressAutoContinue(props: { sessionID: string | undefined }) {
  const platform = usePlatform()
  const server = useServer()
  const egress = platform.egress

  if (!egress || !props.sessionID) return null
  const sessionID = props.sessionID

  let pending: string | undefined
  let errorType: string | undefined
  let attempts = 0
  let inspecting = false
  /** A rotation landed and its resume has not been decided yet. */
  let landed = false
  let prevPhase: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  onCleanup(clearTimer)

  const inspect = async () => {
    if (inspecting) return
    inspecting = true
    try {
      const result = await server.ctx.sdk.api.message.list({ sessionID, order: "desc", limit: 30 }, {})
      const messages = result.data
      let userText: string | undefined
      let foundError: string | undefined
      let answered = false

      for (const message of messages) {
        if ((message.type === "user" || message.type === "synthetic") && !userText && message.text.trim()) {
          userText = message.text
          break
        }
        if (message.type === "assistant") foundError ??= clearableErrorType(message.error)
        if (message.type === "idle" && message.outcome === "failed") foundError ??= clearableErrorType(message.error)
        if (message.type === "assistant" && !message.error) answered = true
      }

      if (foundError && userText) {
        pending = userText
        errorType = foundError
      } else if (answered) {
        pending = undefined
        errorType = undefined
        attempts = 0
        landed = false
      }
    } catch {
      // A failed read keeps the last known pending state; the next idle re-reads.
    } finally {
      inspecting = false
      // A rotation can land while this read is in flight: the phase effect saw the
      // landing before `pending` existed. Decide again now that it does.
      if (landed) maybeResume("rotating")
    }
  }

  const unlisten = server.ctx.sdk.event.on("session.idle", (event) => {
    if (event.data.sessionID !== sessionID) return
    void inspect()
  })
  onCleanup(unlisten)

  // `session.idle` does not reliably arrive in current engines; the status
  // event does, and idle is a status value. Listening to both is why a turn
  // that hit the wall is inspected at all, instead of waiting for the next
  // utterance (the same reason the voice reply path reads both).
  const unlistenStatus = server.ctx.sdk.event.on("session.status", (event) => {
    if (event.data.sessionID !== sessionID || event.data.status.type !== "idle") return
    void inspect()
  })
  onCleanup(unlistenStatus)

  const maybeResume = (fromPhase: string | undefined) => {
    const state = egress.state()
    const verdict = resumeVerdict({
      armed: state?.armed ?? false,
      phase: state?.phase,
      prevPhase: fromPhase,
      errorType,
      attempts,
    })
    if (verdict !== "resume" || !pending) return

    landed = false
    clearTimer()
    const ask = pending
    timer = setTimeout(() => {
      timer = undefined
      attempts += 1
      void server.ctx.data.session
        .prompt({
          sessionID,
          id: uuid(),
          delivery: "steer",
          text: resumeText(ask, attempts),
        })
        .catch(() => {
          // Admission failed locally; the pending ask stays for the next rotation landing.
        })
    }, resumeDelayMs(attempts))
  }

  createEffect(() => {
    const phase = egress.state()?.phase
    if (phase === prevPhase) return
    const from = prevPhase
    prevPhase = phase
    if (from !== "rotating" && from !== "probing") return
    landed = true
    maybeResume(from)
  })

  return null
}
