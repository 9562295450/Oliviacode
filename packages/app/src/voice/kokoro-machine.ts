export type KokoroState =
  | { status: "idle" }
  | { status: "loading"; attempt: number; progress: number }
  | { status: "ready"; attempt: number }
  | { status: "speaking"; attempt: number }
  | { status: "failed"; attempt: number }
  | { status: "disposed" }

export type KokoroEvent =
  | { type: "load"; attempt: number }
  | { type: "progress"; attempt: number; progress: number }
  | { type: "loaded"; attempt: number }
  | { type: "speak"; attempt: number }
  | { type: "silent"; attempt: number }
  | { type: "failed"; attempt: number }
  | { type: "cancel"; attempt: number }
  | { type: "disposed" }

export const INITIAL_KOKORO_STATE: KokoroState = { status: "idle" }

export function transitionKokoro(state: KokoroState, event: KokoroEvent): KokoroState {
  if (event.type === "disposed") return { status: "disposed" }
  if (state.status === "disposed") return state
  if (event.type === "load") return { status: "loading", attempt: event.attempt, progress: 0 }

  if (state.status === "idle" || state.attempt !== event.attempt) return state

  if (event.type === "progress") {
    if (state.status !== "loading") return state

    // Not monotonic: asset downloads run in phases (voice files, then G2P), each
    // reporting its own fraction. Ratcheting to max pinned the bar at a phase
    // boundary (100% of phase one) while phase two was still downloading.
    return { ...state, progress: Math.max(0, Math.min(1, event.progress)) }
  }

  if (event.type === "loaded") {
    if (state.status !== "loading") return state

    return { status: "ready", attempt: state.attempt }
  }

  if (event.type === "speak") {
    if (state.status !== "ready" && state.status !== "speaking") return state

    return { status: "speaking", attempt: state.attempt }
  }

  if (event.type === "silent") {
    if (state.status !== "speaking") return state

    return { status: "ready", attempt: state.attempt }
  }

  if (event.type === "failed") return { status: "failed", attempt: state.attempt }

  if (event.type === "cancel" && state.status === "loading") return INITIAL_KOKORO_STATE

  return state
}

export function kokoroAttempt(state: KokoroState) {
  return state.status === "idle" || state.status === "disposed" ? 0 : state.attempt
}
