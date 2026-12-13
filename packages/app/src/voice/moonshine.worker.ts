import { ModelArch, Transcriber, type Stream, type TranscriptEventListener } from "@moonshine-ai/moonshine-wasm"
import wasmUrl from "@moonshine-ai/moonshine-wasm/moonshine.wasm?url"
import { ProgressDownloader } from "./progress-downloader"

/**
 * Our own Moonshine STT worker.
 *
 * The package's `SttWorkerHost` spawns `./stt-worker.js` relative to its own
 * module URL. In the packaged renderer that resolves inside a bundled chunk,
 * whose sibling imports (`./transcriber.js`, `./module.js`) were never emitted
 * into the asar — the worker died on its first import and the setup panel sat
 * at 0% forever. Owning the worker entry, like the Kokoro worker, makes the
 * bundler walk the whole graph (Transcriber, module glue, wasm) into real
 * hashed assets that the `oc://` handler can actually serve.
 */

type HostMessage =
  | { type: "load"; attempt: number }
  | { type: "createStream"; streamId: string }
  | { type: "audio"; streamId: string; samples: ArrayBuffer; sampleRate: number }
  | { type: "stop"; streamId: string }
  | { type: "closeStream"; streamId: string }
  | { type: "close" }

let transcriber: Transcriber | undefined
const streams = new Map<string, Stream>()
const needsPass = new Set<string>()
let passQueued = false
let chain: Promise<unknown> = Promise.resolve()

const post = (message: unknown) => postMessage(message)

function listenerFor(streamId: string): TranscriptEventListener {
  const emit = (name: string, line: unknown) => post({ type: "event", streamId, name, line })
  return {
    onLineStarted: (event) => emit("onLineStarted", event.line),
    onLineUpdated: (event) => emit("onLineUpdated", event.line),
    onLineTextChanged: (event) => emit("onLineTextChanged", event.line),
    onLineSpeakersChanged: (event) => emit("onLineSpeakersChanged", event.line),
    onLineCompleted: (event) => emit("onLineCompleted", event.line),
    onError: (event) =>
      post({
        type: "errorEvent",
        streamId,
        message: event.error instanceof Error ? event.error.message : String(event.error),
      }),
  }
}

function queuePasses() {
  if (passQueued) return
  passQueued = true
  chain = chain
    .then(() => {
      passQueued = false
      const ids = [...needsPass]
      needsPass.clear()
      for (const id of ids) {
        try {
          streams.get(id)?.transcribe()
        } catch {
          // Stream already dispatched onError to the host.
        }
      }
    })
    .catch(() => undefined)
}

/** Module init spawns the wasm pthread pool; if a pool worker never answers, this is the only way out. */
const INIT_TIMEOUT_MS = 90_000
/** Re-arms the host's 120s no-progress timer so a slow-but-alive init on a weak laptop is not killed as wedged. */
const HEARTBEAT_MS = 10_000

async function load(attempt: number) {
  transcriber?.close()
  transcriber = undefined

  const heartbeat = setInterval(() => post({ type: "progress", attempt, progress: 0 }), HEARTBEAT_MS)

  // The timeout guards only the silent init phase (wasm load + pthread pool).
  // The first byte of model download disarms it: a slow-but-progressing
  // download is governed by the downloader's stall deadline instead, and
  // racing the whole load against 90s killed healthy slow downloads at ~11%.
  let initTimer: ReturnType<typeof setTimeout> | undefined
  let downloading = false

  const attemptLoad = () =>
    Transcriber.load({
      language: "en",
      modelArch: ModelArch.SmallStreaming,
      downloader: new ProgressDownloader({
        onProgress: (loaded, total) => {
          if (!downloading) {
            downloading = true
            if (initTimer) clearTimeout(initTimer)
          }
          if (total) post({ type: "progress", attempt, progress: Math.min(1, loaded / total) })
        },
      }),
      moduleOptions: {
        // The wasm binary is a bundled asset; everything else resolves normally.
        locateFile: (path) => (path.endsWith(".wasm") ? wasmUrl : path),
      },
    })

  const withTimeout = async () => {
    const timeout = new Promise<never>((_, reject) => {
      initTimer = setTimeout(
        () => reject(new Error("Speech engine failed to start (worker pool did not respond). Try again.")),
        INIT_TIMEOUT_MS,
      )
    })
    try {
      return await Promise.race([attemptLoad(), timeout])
    } finally {
      if (initTimer) clearTimeout(initTimer)
      initTimer = undefined
    }
  }

  try {
    try {
      transcriber = await withTimeout()
    } catch (error) {
      // A cache entry kept from an older build can mismatch the manifest size
      // forever (hits skip the network). Evict the model cache and retry once
      // instead of failing every prepare the same way.
      if (!(error instanceof Error) || !/size mismatch/i.test(error.message) || typeof caches === "undefined") throw error
      await caches.delete("moonshine-models-v1").catch(() => false)
      transcriber = await withTimeout()
    }
  } finally {
    clearInterval(heartbeat)
  }
  post({ type: "loaded", attempt })
}

self.onmessage = (event: MessageEvent<HostMessage>) => {
  const msg = event.data

  if (msg.type === "load") {
    void load(msg.attempt).catch((error: unknown) =>
      post({ type: "failed", attempt: msg.attempt, message: error instanceof Error ? error.message : String(error) }),
    )
    return
  }

  if (msg.type === "audio") {
    const stream = streams.get(msg.streamId)
    if (!stream) return
    stream.addAudio(new Float32Array(msg.samples), msg.sampleRate)
    needsPass.add(msg.streamId)
    queuePasses()
    return
  }

  chain = chain
    .then(async () => {
      switch (msg.type) {
        case "createStream": {
          if (!transcriber) throw new Error("Moonshine is not loaded.")
          streams.get(msg.streamId)?.close()
          const stream = transcriber.createStream({ updateInterval: 0.5 })
          stream.addListener(listenerFor(msg.streamId))
          streams.set(msg.streamId, stream)
          stream.start()
          post({ type: "created", streamId: msg.streamId })
          return
        }
        case "stop": {
          needsPass.delete(msg.streamId)
          streams.get(msg.streamId)?.stop()
          return
        }
        case "closeStream": {
          needsPass.delete(msg.streamId)
          streams.get(msg.streamId)?.close()
          streams.delete(msg.streamId)
          return
        }
        case "close": {
          for (const stream of streams.values()) stream.close()
          streams.clear()
          needsPass.clear()
          transcriber?.close()
          transcriber = undefined
          return
        }
        default:
          return
      }
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if ("streamId" in msg) post({ type: "errorEvent", streamId: msg.streamId, message })
      else post({ type: "failed", attempt: -1, message })
    })
}
