import {
  AssetDownloader,
  ModelArch,
  Transcriber,
  type Stream,
  type TranscriptEventListener,
} from "@moonshine-ai/moonshine-wasm"
import wasmUrl from "@moonshine-ai/moonshine-wasm/moonshine.wasm?url"

/**
 * Progress-first downloader.
 *
 * The stock downloader awaits `cache.put(url, response.clone())` before it
 * reads a single byte for progress — the entire first model file transfers
 * in silence, the panel sits at 0%, and a slow or stalled CDN socket plus
 * the host's no-progress timeout turned that into kill-and-retry forever.
 * Read the body with progress first, then cache the assembled bytes (a
 * memory operation, no network phase), and give every fetch a stall deadline.
 */
class ProgressDownloader extends AssetDownloader {
  override async fetchFile(url: string): Promise<Uint8Array> {
    const self = this as unknown as {
      openCache(): Promise<Cache | undefined>
      readWithProgress(response: Response, file: string): Promise<ArrayBuffer>
      reportProgress(loaded: number, total: number | undefined, file: string): void
      finishFile(bytes: number): void
    }
    const cache = await self.openCache()

    if (cache) {
      const hit = await cache.match(url)
      if (hit) {
        const buf = await hit.arrayBuffer()
        self.reportProgress(buf.byteLength, buf.byteLength, url.split(/[?#]/)[0]?.split("/").pop() ?? url)
        self.finishFile(buf.byteLength)
        return new Uint8Array(buf)
      }
    }

    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`)

    const file = url.split(/[?#]/)[0]?.split("/").pop() ?? url
    const buf = await self.readWithProgress(response, file)
    self.finishFile(buf.byteLength)

    if (cache) {
      await cache.put(url, new Response(buf.slice(0))).catch(() => undefined)
    }

    return new Uint8Array(buf)
  }
}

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
const INIT_TIMEOUT_MS = 45_000

async function load(attempt: number) {
  transcriber?.close()
  transcriber = undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Speech engine failed to start (worker pool did not respond). Try again.")),
      INIT_TIMEOUT_MS,
    )
  })
  try {
    transcriber = await Promise.race([
      Transcriber.load({
        language: "en",
        modelArch: ModelArch.SmallStreaming,
        downloader: new ProgressDownloader({
          onProgress: (loaded, total) => {
            if (total) post({ type: "progress", attempt, progress: Math.min(1, loaded / total) })
          },
        }),
        moduleOptions: {
          // The wasm binary is a bundled asset; everything else resolves normally.
          locateFile: (path) => (path.endsWith(".wasm") ? wasmUrl : path),
        },
      }),
      timeout,
    ])
  } finally {
    if (timer) clearTimeout(timer)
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
