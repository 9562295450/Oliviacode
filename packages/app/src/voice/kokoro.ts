import { createMemo, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import {
  INITIAL_KOKORO_STATE,
  kokoroAttempt,
  transitionKokoro,
  type KokoroEvent,
  type KokoroState,
} from "./kokoro-machine"

type WorkerMessage =
  | { type: "progress"; attempt: number; progress: number }
  | { type: "loaded"; attempt: number }
  | { type: "audio"; attempt: number; utterance: number; samples: Float32Array; sampleRate: number }
  | { type: "failed"; attempt: number }

/**
 * Cut one sentence into units the synthesizer can start on sooner.
 *
 * The worker returns a whole unit's audio at once, so a 300-character sentence
 * is 300 characters of silence before the first sound. Clauses are the natural
 * smaller unit: they keep the prosody sane and get the first audio out in a
 * fraction of the time. Short text is left whole.
 */
export function speakableChunks(text: string, limit = 140): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.length <= limit) return [trimmed]

  const pieces = trimmed.split(/(?<=[,;:])\s+/)
  const chunks: string[] = []
  let current = ""

  for (const piece of pieces) {
    if (current && `${current} ${piece}`.length > limit) {
      chunks.push(current)
      current = piece
    } else {
      current = current ? `${current} ${piece}` : piece
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export function createKokoroVoice() {
  const [store, setStore] = createStore({ state: INITIAL_KOKORO_STATE as KokoroState, enabled: false })
  const view = createMemo(() => ({ ...store.state, enabled: store.enabled }))
  const outputEnabled = createMemo(
    () => store.enabled && (store.state.status === "ready" || store.state.status === "speaking"),
  )
  let worker: Worker | undefined
  let context: AudioContext | undefined
  let utterance = 0
  let inFlight = false
  let queue: string[] = []
  let sources: AudioBufferSourceNode[] = []
  let scheduledUntil = 0
  let pendingText = ""

  const dispatch = (event: KokoroEvent) => setStore("state", transitionKokoro(store.state, event))

  const idle = (attempt: number) => {
    if (queue.length || inFlight || sources.length) return
    dispatch({ type: "silent", attempt })
  }

  const next = (attempt: number) => {
    if (inFlight || queue.length === 0 || !worker) return
    const text = queue.shift()
    if (!text) return
    inFlight = true
    worker.postMessage({ type: "speak", attempt, utterance, text })
  }

  // No-progress deadline for a load: progress re-arms it, loaded/failed clears it.
  // Without it a wedged worker (deadlocked init after the download finished)
  // held the panel at its last percentage forever.
  const LOAD_TIMEOUT_MS = 180_000
  let loadTimer: ReturnType<typeof setTimeout> | undefined

  const clearLoadTimer = () => {
    if (loadTimer) clearTimeout(loadTimer)
    loadTimer = undefined
  }

  const armLoadTimer = (attempt: number) => {
    clearLoadTimer()
    loadTimer = setTimeout(() => {
      worker?.terminate()
      worker = undefined
      dispatch({ type: "failed", attempt })
    }, LOAD_TIMEOUT_MS)
  }

  const receive = (event: MessageEvent<WorkerMessage>) => {
    const message = event.data
    const state = store.state

    if (message.type === "progress") {
      armLoadTimer(message.attempt)
      return dispatch({ type: "progress", attempt: message.attempt, progress: message.progress })
    }
    if (message.type === "loaded") {
      clearLoadTimer()
      return dispatch({ type: "loaded", attempt: message.attempt })
    }
    if (message.type === "failed") {
      clearLoadTimer()
      inFlight = false
      queue = []
      sources.forEach((source) => source.stop())
      sources = []
      if (state.status === "loading") {
        worker?.terminate()
        worker = undefined
      }
      return dispatch({ type: "failed", attempt: message.attempt })
    }

    inFlight = false
    if (state.status !== "speaking" || state.attempt !== message.attempt || message.utterance !== utterance) {
      next(kokoroAttempt(state))
      return
    }

    context ??= new AudioContext()
    void context.resume()
    const buffer = context.createBuffer(1, message.samples.length, message.sampleRate)
    const samples = new Float32Array(message.samples.length)
    samples.set(message.samples)
    buffer.copyToChannel(samples, 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    const now = context.currentTime
    const startsAt = Math.max(now + 0.015, scheduledUntil)
    scheduledUntil = startsAt + buffer.duration
    sources.push(source)
    source.onended = () => {
      sources = sources.filter((active) => active !== source)
      idle(message.attempt)
    }
    source.start(startsAt)
    next(message.attempt)
  }

  const startWorker = () => {
    worker ??= new Worker(new URL("./kokoro.worker.ts", import.meta.url), { type: "module" })
    worker.onmessage = receive
    worker.onerror = () => dispatch({ type: "failed", attempt: kokoroAttempt(store.state) })
    return worker
  }

  onCleanup(() => {
    dispatch({ type: "disposed" })
    clearLoadTimer()
    worker?.terminate()
    sources.forEach((source) => source.stop())
    void context?.close().catch(() => undefined)
  })

  const interrupt = () => {
    pendingText = ""
    queue = []
    utterance += 1
    sources.forEach((source) => source.stop())
    sources = []
    scheduledUntil = 0
    if (store.state.status === "speaking") dispatch({ type: "silent", attempt: store.state.attempt })
  }

  return {
    view,
    outputEnabled,
    load() {
      if (store.state.status === "loading" || store.state.status === "ready" || store.state.status === "speaking") return
      const attempt = kokoroAttempt(store.state) + 1
      dispatch({ type: "load", attempt })
      armLoadTimer(attempt)
      context ??= new AudioContext()
      void context.resume().catch(() => undefined)
      startWorker().postMessage({ type: "load", attempt })
    },
    cancel() {
      if (store.state.status !== "loading") return
      clearLoadTimer()
      worker?.terminate()
      worker = undefined
      dispatch({ type: "cancel", attempt: store.state.attempt })
    },
    setEnabled(enabled: boolean) {
      if (store.state.status === "ready" || store.state.status === "speaking") setStore("enabled", enabled)
      if (!enabled) interrupt()
    },
    push(delta: string) {
      if (!store.enabled || store.state.status !== "ready" && store.state.status !== "speaking") return
      pendingText += delta
      const chunks = pendingText.split(/(?<=[.!?])\s+/)
      pendingText = chunks.pop() ?? ""
      queue = queue.concat(chunks.flatMap(speakableChunks))
      if (queue.length) {
        dispatch({ type: "speak", attempt: store.state.attempt })
        next(store.state.attempt)
      }
    },
    flush() {
      if (
        !store.enabled ||
        !pendingText.trim() ||
        (store.state.status !== "ready" && store.state.status !== "speaking")
      )
        return
      queue = queue.concat(speakableChunks(pendingText))
      pendingText = ""
      dispatch({ type: "speak", attempt: store.state.attempt })
      next(store.state.attempt)
    },
    interrupt() {
      interrupt()
    },
  }
}
