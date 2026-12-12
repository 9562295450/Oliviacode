import { createSignal, onCleanup } from "solid-js"
import { ModelArch, SttWorkerHost, type TranscriptEventListener } from "@moonshine-ai/moonshine-wasm"

const TRANSCRIBER_ID = "oliviacode-moonshine-small-en"

export type MoonshineState =
  | { status: "idle" }
  | { status: "loading"; attempt: number; progress: number }
  | { status: "ready"; attempt: number }
  | { status: "failed"; attempt: number }

export type MoonshineStream = {
  addAudio(audio: Float32Array, sampleRate: number): void
  close(): Promise<void>
}

/** Keeps Moonshine's model and inference worker outside the UI thread. */
export function createMoonshineVoice() {
  const [state, setState] = createSignal<MoonshineState>({ status: "idle" })
  let host: SttWorkerHost | undefined
  let attempt = 0

  onCleanup(() => {
    attempt += 1
    host?.close()
    host = undefined
  })

  const load = () => {
    if (state().status === "loading" || state().status === "ready") return

    const current = ++attempt
    setState({ status: "loading", attempt: current, progress: 0 })
    let worker: SttWorkerHost
    try {
      worker = host ?? new SttWorkerHost()
      host = worker
    } catch {
      setState({ status: "failed", attempt: current })
      return
    }
    worker.onProgress = (_id, loaded, total) => {
      const currentState = state()
      if (currentState.status !== "loading" || currentState.attempt !== current || !total) return
      setState({ ...currentState, progress: Math.max(currentState.progress, Math.min(1, loaded / total)) })
    }

    void worker
      .loadTranscriber({
        transcriberId: TRANSCRIBER_ID,
        modelArch: ModelArch.SmallStreaming,
        source: { kind: "catalog", language: "en" },
      })
      .then(() => {
        if (attempt === current) setState({ status: "ready", attempt: current })
      })
      .catch(() => {
        if (attempt === current) setState({ status: "failed", attempt: current })
      })
  }

  const cancel = () => {
    if (state().status !== "loading") return
    attempt += 1
    host?.close()
    host = undefined
    setState({ status: "idle" })
  }

  const createStream = async (streamId: string, listener: TranscriptEventListener): Promise<MoonshineStream> => {
    const worker = host
    if (!worker || state().status !== "ready") throw new Error("Moonshine is not ready.")

    await worker.createStream(TRANSCRIBER_ID, streamId, { updateInterval: 0.5, priority: 1 })
    worker.setListener(streamId, listener)
    try {
      await worker.start(streamId)
    } catch (error) {
      await worker.closeStream(streamId).catch(() => undefined)
      throw error
    }

    let closed = false
    return {
      addAudio(audio, sampleRate) {
        if (!closed && host === worker) worker.addAudio(streamId, audio, sampleRate)
      },
      async close() {
        if (closed) return
        closed = true
        await worker.stop(streamId).catch(() => undefined)
        await worker.closeStream(streamId).catch(() => undefined)
      },
    }
  }

  return { view: state, ready: () => state().status === "ready", load, cancel, createStream }
}
