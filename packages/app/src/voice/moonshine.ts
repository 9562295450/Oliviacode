import { createSignal, onCleanup } from "solid-js"
import type { TranscriptEventListener } from "@moonshine-ai/moonshine-wasm"

export type MoonshineState =
  | { status: "idle" }
  | { status: "loading"; attempt: number; progress: number }
  | { status: "ready"; attempt: number }
  | { status: "failed"; attempt: number }

export type MoonshineStream = {
  addAudio(audio: Float32Array, sampleRate: number): void
  close(): Promise<void>
}

type WorkerMessage =
  | { type: "progress"; attempt: number; progress: number }
  | { type: "loaded"; attempt: number }
  | { type: "failed"; attempt: number; message: string }
  | { type: "created"; streamId: string }
  | { type: "event"; streamId: string; name: string; line: unknown }
  | { type: "errorEvent"; streamId: string; message: string }

/**
 * No progress and no readiness inside this window means the load is wedged
 * (a dead worker, a stalled socket) — fail it so the setup panel can retry
 * from a clean worker instead of sitting at 0% forever. Any progress
 * restarts the window: a slow download is not a stuck one.
 */
const LOAD_TIMEOUT_MS = 120_000

/**
 * Host for our own Moonshine worker (see moonshine.worker.ts for why the
 * package's SttWorkerHost cannot be used in the packaged renderer).
 */
export function createMoonshineVoice() {
  const [state, setState] = createSignal<MoonshineState>({ status: "idle" })
  let worker: Worker | undefined
  let attempt = 0
  let loadTimer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Map<string, TranscriptEventListener>()
  const pendingStreams = new Map<string, { resolve: () => void; reject: (error: Error) => void }>()

  const clearLoadTimer = () => {
    if (loadTimer) clearTimeout(loadTimer)
    loadTimer = undefined
  }

  const failLoad = (current: number) => {
    if (attempt !== current) return
    clearLoadTimer()
    worker?.terminate()
    worker = undefined
    setState({ status: "failed", attempt: current })
  }

  const armLoadTimer = (current: number) => {
    clearLoadTimer()
    loadTimer = setTimeout(() => failLoad(current), LOAD_TIMEOUT_MS)
  }

  const receive = (event: MessageEvent<WorkerMessage>) => {
    const message = event.data

    switch (message.type) {
      case "progress": {
        const currentState = state()
        if (currentState.status !== "loading" || currentState.attempt !== message.attempt) return
        armLoadTimer(message.attempt)
        setState({ ...currentState, progress: Math.max(currentState.progress, Math.min(1, message.progress)) })
        return
      }
      case "loaded": {
        if (attempt !== message.attempt) return
        clearLoadTimer()
        setState({ status: "ready", attempt: message.attempt })
        return
      }
      case "failed": {
        failLoad(message.attempt)
        return
      }
      case "created": {
        const pending = pendingStreams.get(message.streamId)
        if (!pending) return
        pendingStreams.delete(message.streamId)
        pending.resolve()
        return
      }
      case "event": {
        const listener = listeners.get(message.streamId)
        if (!listener) return
        // Call listeners destructure an event object ({ line }); pass that shape,
        // not the bare line — a bare line destructures to undefined and throws.
        const event = { line: message.line } as never
        switch (message.name) {
          case "onLineStarted":
            listener.onLineStarted?.(event)
            return
          case "onLineUpdated":
            listener.onLineUpdated?.(event)
            return
          case "onLineTextChanged":
            listener.onLineTextChanged?.(event)
            return
          case "onLineSpeakersChanged":
            listener.onLineSpeakersChanged?.(event)
            return
          case "onLineCompleted":
            listener.onLineCompleted?.(event)
            return
          default:
            return
        }
      }
      case "errorEvent": {
        listeners.get(message.streamId)?.onError?.({ error: new Error(message.message) })
        const pending = pendingStreams.get(message.streamId)
        if (pending) {
          pendingStreams.delete(message.streamId)
          pending.reject(new Error(message.message))
        }
        return
      }
    }
  }

  const startWorker = () => {
    worker ??= new Worker(new URL("./moonshine.worker.ts", import.meta.url), { type: "module" })
    worker.onmessage = receive
    worker.onerror = () => {
      const current = state()
      if (current.status === "loading") failLoad(current.attempt)
    }
    return worker
  }

  const load = () => {
    if (state().status === "loading" || state().status === "ready") return

    const current = ++attempt
    setState({ status: "loading", attempt: current, progress: 0 })
    armLoadTimer(current)
    startWorker().postMessage({ type: "load", attempt: current })
  }

  const cancel = () => {
    if (state().status !== "loading") return
    attempt += 1
    clearLoadTimer()
    worker?.terminate()
    worker = undefined
    for (const pending of pendingStreams.values()) pending.reject(new Error("Moonshine load cancelled."))
    pendingStreams.clear()
    setState({ status: "idle" })
  }

  onCleanup(() => {
    attempt += 1
    clearLoadTimer()
    worker?.terminate()
    worker = undefined
    listeners.clear()
    pendingStreams.clear()
  })

  const createStream = async (streamId: string, listener: TranscriptEventListener): Promise<MoonshineStream> => {
    if (!worker || state().status !== "ready") throw new Error("Moonshine is not ready.")

    listeners.set(streamId, listener)
    const active = worker
    await new Promise<void>((resolve, reject) => {
      pendingStreams.set(streamId, { resolve, reject })
      active.postMessage({ type: "createStream", streamId })
    }).catch((error: unknown) => {
      listeners.delete(streamId)
      throw error
    })

    let closed = false
    return {
      addAudio(audio, sampleRate) {
        if (!closed && worker === active) {
          active.postMessage({
            type: "audio",
            streamId,
            samples: audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength),
            sampleRate,
          })
        }
      },
      async close() {
        if (closed) return
        closed = true
        listeners.delete(streamId)
        if (worker !== active) return
        active.postMessage({ type: "stop", streamId })
        active.postMessage({ type: "closeStream", streamId })
      },
    }
  }

  return { view: state, ready: () => state().status === "ready", load, cancel, createStream }
}
