import { loadMoonshineModule, TextToSpeech } from "@moonshine-ai/moonshine-wasm"
import wasmUrl from "@moonshine-ai/moonshine-wasm/moonshine.wasm?url"
import { ProgressDownloader } from "./progress-downloader"

/**
 * Kokoro-82M spoken replies, synthesized by the Moonshine WASM instead of
 * transformers.js. Same host protocol as before (load → progress/loaded/
 * failed, speak → audio). The native engine shares the STT module, wasm,
 * and model cache, and measured roughly 2x faster than the JS phonemizer
 * path in end-to-end smokes — the first reply no longer pays lazy session
 * creation inside the call, because load warms the synthesizer up once.
 * Piper voices are not used: the upstream native loader rejects in-memory
 * voice directories (see voice setup notes); catalog Kokoro loads by
 * filename and works.
 */

type Request =
  | { type: "load"; attempt: number }
  | { type: "speak"; attempt: number; utterance: number; text: string }

type Response =
  | { type: "progress"; attempt: number; progress: number }
  | { type: "loaded"; attempt: number }
  | { type: "audio"; attempt: number; utterance: number; samples: Float32Array; sampleRate: number }
  | { type: "failed"; attempt: number }

const worker = globalThis as unknown as {
  addEventListener(type: "message", listener: (event: MessageEvent<Request>) => void): void
  postMessage(message: Response, transfer?: Transferable[]): void
}
let tts: TextToSpeech | undefined
let synthesis = Promise.resolve()

async function make(attempt: number, onFirstProgress?: () => void): Promise<TextToSpeech> {
  const report = (fraction: number) => {
    onFirstProgress?.()
    worker.postMessage({ type: "progress", attempt, progress: fraction } satisfies Response)
  }
  const mod = await loadMoonshineModule({
    locateFile: (path) => (path.endsWith(".wasm") ? wasmUrl : path),
  })
  const engine = new TextToSpeech()
    .language("en_us")
    .voice("kokoro_af_heart")
    .useModule(mod)
    .useDownloader(new ProgressDownloader({ onProgress: report }))
    .onProgress(report)
  await engine.load()
  // Warm-up synthesis: create the sessions now (setup), not inside the first reply.
  try {
    engine.synthesize("Ready.")
  } catch {
    // A failed warm-up must not fail the load; the first real speak retries once.
  }
  return engine
}

worker.addEventListener("message", (event: MessageEvent<Request>) => {
  const request = event.data

  if (request.type === "load") {
    // Bound only the silent init phase (module load + pthread pool): the first
    // download progress disarms it, because a slow-but-progressing download is
    // governed by the downloader's stall deadline, not a total timeout.
    const LOAD_TIMEOUT_MS = 90_000
    let timer: ReturnType<typeof setTimeout> | undefined
    const downloading = { current: false }
    const originalMake = make
    const timedMake = Promise.race([
      originalMake(request.attempt, () => {
        downloading.current = true
        if (timer) clearTimeout(timer)
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Kokoro load timed out")), LOAD_TIMEOUT_MS)
      }),
    ])
    void timedMake.then(
      (engine) => {
        tts = engine
        worker.postMessage({ type: "loaded", attempt: request.attempt } satisfies Response)
      },
      () => worker.postMessage({ type: "failed", attempt: request.attempt } satisfies Response),
    ).finally(() => {
      if (timer) clearTimeout(timer)
    })

    return
  }

  synthesis = synthesis.then(async () => {
    if (!tts) return worker.postMessage({ type: "failed", attempt: request.attempt } satisfies Response)

    const speak = () => {
      const result = tts!.synthesize(request.text)
      const samples = result.audio.slice()
      worker.postMessage(
        {
          type: "audio",
          attempt: request.attempt,
          utterance: request.utterance,
          samples,
          sampleRate: result.sampleRate,
        } satisfies Response,
        [samples.buffer as ArrayBuffer],
      )
    }

    try {
      speak()
    } catch {
      // One rebuild-and-retry instead of wedging the host on a dead engine.
      try {
        tts = await make(request.attempt)
        speak()
      } catch {
        worker.postMessage({ type: "failed", attempt: request.attempt } satisfies Response)
      }
    }
  })
})
