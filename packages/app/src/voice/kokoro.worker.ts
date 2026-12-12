import { KokoroTTS } from "kokoro-js"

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
let model: KokoroTTS | undefined
let synthesis = Promise.resolve()

worker.addEventListener("message", (event: MessageEvent<Request>) => {
  const request = event.data

  if (request.type === "load") {
    void KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
      dtype: "q8",
      device: "wasm",
      progress_callback: (progress) => {
        if (!("progress" in progress) || typeof progress.progress !== "number") return
        worker.postMessage({ type: "progress", attempt: request.attempt, progress: progress.progress } satisfies Response)
      },
    }).then(
      (tts) => {
        model = tts
        worker.postMessage({ type: "loaded", attempt: request.attempt } satisfies Response)
      },
      () => worker.postMessage({ type: "failed", attempt: request.attempt } satisfies Response),
    )

    return
  }

  synthesis = synthesis.then(async () => {
    if (!model) return worker.postMessage({ type: "failed", attempt: request.attempt } satisfies Response)

    try {
      const audio = await model.generate(request.text, { voice: "af_heart" })
      const samples = audio.audio.slice()
      worker.postMessage(
        {
          type: "audio",
          attempt: request.attempt,
          utterance: request.utterance,
          samples,
          sampleRate: audio.sampling_rate,
        } satisfies Response,
        [samples.buffer as ArrayBuffer],
      )
    } catch {
      worker.postMessage({ type: "failed", attempt: request.attempt } satisfies Response)
    }
  })
})
