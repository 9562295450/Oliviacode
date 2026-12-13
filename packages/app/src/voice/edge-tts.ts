import { createSignal, onCleanup } from "solid-js"
import { EDGE_CLIENT_TOKEN, secMsGec } from "./edge-token"

/**
 * Edge cloud text-to-speech: the no-download reply voice.
 *
 * Kokoro needs a 82M model resident in memory; a weak laptop feels that.
 * Edge streams neural speech from Microsoft's speech endpoint instead —
 * nothing to download, nothing to keep resident, at the cost of a network
 * round trip and sending the reply text to Microsoft. That trade is the
 * user's to make in voice setup, where the disclaimer lives next to it.
 *
 * Protocol (the public Edge read-aloud websocket): a Sec-MS-GEC v2 token
 * (see edge-token.ts) in the URL, a speech.config frame, then one SSML frame per utterance;
 * audio returns as header-framed mp3 chunks until `turn.end`.
 */

export type EdgeVoiceState =
  | { status: "idle" }
  | { status: "speaking" }
  | { status: "failed"; message: string }

/** Which voice speaks replies: resident local model, streamed cloud, or captions only. */
export type ReplyVoiceMode = "kokoro" | "edge" | "silent"

const TOKEN = EDGE_CLIENT_TOKEN
const GEC_VERSION = "2-143.0.3650.75"
const WSS_URL = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1"
const SYNTH_TIMEOUT_MS = 30_000

const uuidHex = () =>
  ([1e7].join("") + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) =>
    (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & 15)).toString(16),
  )

const escapeXml = (text: string) =>
  text.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] ?? c)

/** Synthesizes one utterance to an mp3 Blob. Rejects on timeout, socket, or empty audio. */
export async function synthesizeEdge(text: string, voice = "en-US-AriaNeural"): Promise<Blob> {
  const token = secMsGec()
  const requestId = uuidHex()
  const url = `${WSS_URL}?TrustedClientToken=${TOKEN}&Sec-MS-GEC=${token}&Sec-MS-GEC-Version=${GEC_VERSION}&ConnectionId=${uuidHex()}`

  return new Promise<Blob>((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.binaryType = "arraybuffer"
    const chunks: Uint8Array[] = []
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error("Edge TTS timed out. Check your connection and try again."))
    }, SYNTH_TIMEOUT_MS)

    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      if (error) {
        reject(error)
        return
      }
      const blob = new Blob(chunks as BlobPart[], { type: "audio/mpeg" })
      if (blob.size < 100) reject(new Error("Edge TTS returned no audio."))
      else resolve(blob)
    }

    socket.onopen = () => {
      const timestamp = new Date().toISOString()
      socket.send(
        `X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`,
      )
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="en-US"><voice name="${voice}"><prosody rate="+0%">${escapeXml(text)}</prosody></voice></speak>`
      socket.send(
        `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}\r\nPath:ssml\r\n\r\n${ssml}`,
      )
    }

    socket.onmessage = (event) => {
      if (typeof event.data === "string") {
        if (event.data.includes("Path:turn.end")) finish()
        return
      }
      const bytes = new Uint8Array(event.data as ArrayBuffer)
      const headerEnd = findHeaderEnd(bytes)
      if (headerEnd >= 0) chunks.push(bytes.slice(headerEnd))
    }

    socket.onerror = () => finish(new Error("Edge TTS connection failed. Check your connection and try again."))
    socket.onclose = () => {
      if (!settled) finish(new Error("Edge TTS connection closed before synthesis completed."))
    }
  })
}

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i + 4
  }
  return -1
}

/**
 * Queued reply playback over Edge synthesis. Same push/flush/interrupt shape
 * as the Kokoro voice, so the call can speak through either one.
 */
export function createEdgeVoice() {
  const [state, setState] = createSignal<EdgeVoiceState>({ status: "idle" })
  const queue: string[] = []
  let generation = 0
  let pumping = false
  let audio: HTMLAudioElement | undefined
  let audioUrl: string | undefined

  const stopAudio = () => {
    audio?.pause()
    audio = undefined
    if (audioUrl) URL.revokeObjectURL(audioUrl)
    audioUrl = undefined
  }

  const play = async (blob: Blob, gen: number) => {
    audioUrl = URL.createObjectURL(blob)
    const element = new Audio(audioUrl)
    audio = element
    await new Promise<void>((resolve, reject) => {
      element.onended = () => resolve()
      element.onerror = () => reject(new Error("Edge TTS audio could not be played on this device."))
      void element.play().catch(reject)
      // An interrupt pauses the element; the generation check after settle decides.
      const check = () => {
        if (gen !== generation) resolve()
      }
      void check
    })
    if (audio === element) stopAudio()
  }

  const pump = async () => {
    if (pumping) return
    pumping = true
    const gen = generation
    const launch = (text: string) => {
      const pending = synthesizeEdge(text)
      // An interrupt may abandon this promise un-awaited; mark it handled.
      void pending.catch(() => undefined)
      return pending
    }
    try {
      let text = queue.shift()
      let pending = text === undefined ? undefined : launch(text)
      while (pending && gen === generation) {
        setState({ status: "speaking" })
        let blob: Blob
        try {
          blob = await pending
        } catch (error) {
          if (gen === generation) {
            setState({
              status: "failed",
              message: error instanceof Error ? error.message : String(error),
            })
            queue.length = 0
          }
          break
        }
        if (gen !== generation) break
        // Synthesize the next utterance while this one plays, so sentence
        // boundaries have no network-shaped gap in them.
        text = queue.shift()
        pending = text === undefined ? undefined : launch(text)
        try {
          await play(blob, gen)
        } catch (error) {
          if (gen === generation) {
            setState({
              status: "failed",
              message: error instanceof Error ? error.message : String(error),
            })
            queue.length = 0
          }
          break
        }
      }
    } finally {
      pumping = false
      if (gen === generation && state().status === "speaking") setState({ status: "idle" })
      if (queue.length > 0 && gen === generation) void pump()
    }
  }

  const interrupt = () => {
    generation += 1
    queue.length = 0
    stopAudio()
    if (state().status === "speaking") setState({ status: "idle" })
  }

  onCleanup(() => {
    generation += 1
    queue.length = 0
    stopAudio()
  })

  return {
    view: state,
    speaking: () => state().status === "speaking",
    push(text: string) {
      if (!text.trim()) return
      // One utterance per sentence: the first audio starts after the first
      // sentence synthesizes, not after the whole reply does.
      const parts = text.match(/[^.!?\n]+[.!?]+["')\]]*\s*|[^.!?\n]+\n+/g) ?? [text]
      for (const part of parts) {
        const trimmed = part.trim()
        if (!trimmed) continue
        if (trimmed.length <= 400) queue.push(trimmed)
        else {
          let rest = trimmed
          while (rest.length > 400) {
            const cut = rest.lastIndexOf(" ", 400)
            const at = cut > 100 ? cut : 400
            queue.push(rest.slice(0, at).trim())
            rest = rest.slice(at).trim()
          }
          if (rest) queue.push(rest)
        }
      }
      if (queue.length) void pump()
    },
    flush() {
      // Utterances synthesize one at a time; a flush is just the queue draining.
    },
    interrupt,
  }
}

export type EdgeVoice = ReturnType<typeof createEdgeVoice>
