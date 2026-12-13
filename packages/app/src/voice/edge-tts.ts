import { createSignal, onCleanup } from "solid-js"

/**
 * Edge cloud text-to-speech: the no-download reply voice.
 *
 * Kokoro needs a 82M model resident in memory; a weak laptop feels that.
 * Edge streams neural speech from Microsoft's speech endpoint instead —
 * nothing to download, nothing to keep resident, at the cost of a network
 * round trip and sending the reply text to Microsoft. That trade is the
 * user's to make in voice setup, where the disclaimer lives next to it.
 *
 * Protocol (the public Edge read-aloud websocket): a SHA-256 Sec-MS-GEC v2
 * token in the URL, a speech.config frame, then one SSML frame per utterance;
 * audio returns as header-framed mp3 chunks until `turn.end`.
 */

export type EdgeVoiceState =
  | { status: "idle" }
  | { status: "speaking" }
  | { status: "failed"; message: string }

/** Which voice speaks replies: resident local model, streamed cloud, or captions only. */
export type ReplyVoiceMode = "kokoro" | "edge" | "silent"

const TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
const GEC_VERSION = "2-143.0.3650.96"
const WSS_URL = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1"
const SYNTH_TIMEOUT_MS = 30_000

const uuidHex = () =>
  ([1e7].join("") + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) =>
    (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & 15)).toString(16),
  )

const toUpperHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()

// Sec-MS-GEC v2: "<CS64 checksum>-<SHA-256>" over Edge's copyright line + the v1 input.
const EDGE_COPYRIGHT = "Copyright (C) Microsoft Corporation. All rights reserved."
const SWAP_FIRST = { word: 0xef0569fb, sum: 0x76f50f34, product: 0xc3efea97 }
const SWAP_SECOND = { word: 0xc31713db, sum: 0x1881ce3c, product: 0x35bd1ec9 }
const MIX_FIRST = [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83]
const MIX_SECOND = [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69]

const swapHalves = (value: number) => ((value << 16) | (value >>> 16)) >>> 0

function swapTerm(word: number, key: number, multipliers: { word: number; sum: number; product: number }) {
  const sum = (Math.imul(word, key) + Math.imul(swapHalves(word), multipliers.word)) | 0
  const product = Math.imul(swapHalves(sum), multipliers.sum) >>> 0
  return (Math.imul(swapHalves(product), multipliers.product) + product) >>> 0
}

function swapAndMultiply(value: number, multipliers: readonly number[]) {
  let result = value >>> 0
  for (const multiplier of multipliers) result = Math.imul(swapHalves(result), multiplier) >>> 0
  return result
}

function cs64(message: Uint8Array, digest: Uint8Array): Uint8Array {
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
  const firstKey = (view.getUint32(0, true) | 1) >>> 0
  const secondKey = (view.getUint32(4, true) | 1) >>> 0
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8)
  padded.set(message)
  const words = new DataView(padded.buffer)
  let swapSum = 0
  let lastSwap = 0
  let mix = 0
  let mixSum = 0

  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true)
    const secondWord = words.getUint32(offset + 4, true)
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST)
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND)
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0
    mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST)
    mixSum = (mixSum + mix) >>> 0
    mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND)
    mixSum = (mixSum + mix) >>> 0
  }

  const checksum = new Uint8Array(8)
  const checksumView = new DataView(checksum.buffer)
  checksumView.setUint32(0, lastSwap ^ mix, true)
  checksumView.setUint32(4, swapSum ^ mixSum, true)
  return checksum
}

export async function secMsGec(): Promise<string> {
  const ticks = Math.floor(Date.now() / 1000) + 11644473600
  const rounded = (ticks - (ticks % 300)) * 10_000_000
  const message = new TextEncoder().encode(`${EDGE_COPYRIGHT}${rounded}${TOKEN}`)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", message))
  return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`
}

const escapeXml = (text: string) =>
  text.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] ?? c)

/** Synthesizes one utterance to an mp3 Blob. Rejects on timeout, socket, or empty audio. */
export async function synthesizeEdge(text: string, voice = "en-US-AriaNeural"): Promise<Blob> {
  const token = await secMsGec()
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
    try {
      let text = queue.shift()
      while (text !== undefined && gen === generation) {
        setState({ status: "speaking" })
        try {
          const blob = await synthesizeEdge(text)
          if (gen !== generation) break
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
        text = queue.shift()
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
      queue.push(text)
      void pump()
    },
    flush() {
      // Utterances synthesize one at a time; a flush is just the queue draining.
    },
    interrupt,
  }
}

export type EdgeVoice = ReturnType<typeof createEdgeVoice>
