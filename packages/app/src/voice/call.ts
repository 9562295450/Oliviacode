import type { SessionInfo } from "@opencode/client/promise"
import type { ServerCtx } from "@/runtime/server/runtime"
import type { Platform } from "@/runtime/platform/platform"
import { VoiceTools, type VoiceSelection } from "./tools"
import {
  isConnecting,
  isMuted,
  viewedSession,
  type VoiceCallEvent,
  type VoiceCallState,
  type VoiceFailureReason,
  type VoiceViewedSession,
} from "./call-machine"
import { createVoiceReplyState, transitionVoiceReply, type VoiceReplyEffect, type VoiceReplyEvent } from "./reply-machine"
import { INITIAL_VOICE_GATE_STATE, transitionVoiceGate, voiceGateDelay } from "./gate-machine"
import type { createKokoroVoice } from "./kokoro"
import type { createEdgeVoice, ReplyVoiceMode } from "./edge-tts"
import type { createMoonshineVoice, MoonshineStream } from "./moonshine"

type ActiveCall = {
  attempt: number
  abort: AbortController
  microphone?: MediaStream
  audio?: AudioContext
  source?: MediaStreamAudioSourceNode
  processor?: ScriptProcessorNode
  silentGain?: GainNode
  recognizer?: MoonshineStream
  platformActive?: boolean
}

class VoiceCallFailure extends Error {
  constructor(readonly reason: VoiceFailureReason) {
    super(reason)
  }
}

/** Local Moonshine transcription feeds the selected session; Kokoro optionally reads its reply. */
export function createVoiceCall(input: {
  ctx: ServerCtx
  platform: Platform
  open: (session: SessionInfo, signal: AbortSignal) => Promise<void>
  tabs: () => string[]
  selection: (sessionID: string) => VoiceSelection | undefined
  call: () => VoiceCallState<ServerCtx>
  dispatch: (event: VoiceCallEvent<ServerCtx>) => void
  kokoro: ReturnType<typeof createKokoroVoice>
  edge: ReturnType<typeof createEdgeVoice>
  replyMode: () => ReplyVoiceMode
  moonshine: ReturnType<typeof createMoonshineVoice>
}) {
  const tools = new VoiceTools(input.ctx, { open: input.open, tabs: input.tabs, selection: input.selection })
  let connection: ActiveCall | undefined
  let gates = INITIAL_VOICE_GATE_STATE
  let replies = createVoiceReplyState()
  let replyTimer: ReturnType<typeof setTimeout> | undefined
  let replyAbort: AbortController | undefined
  let utterance = 0

  const dirty = (sessionID: string) => {
    if (tools.replies.sessions.includes(sessionID)) dispatchReply({ type: "sessions.dirty", sessionIDs: [sessionID] })
  }

  const unlisten = input.ctx.sdk.event.on("session.idle", (event) => dirty(event.data.sessionID))

  // The idle event above does not reliably arrive in current engines; the status
  // event does, and idle is a status value. Listen to both so a finished reply
  // gets fetched when it lands, not when the user next speaks.
  const unlistenStatus = input.ctx.sdk.event.on("session.status", (event) => {
    if (event.data.status.type === "idle") dirty(event.data.sessionID)
  })

  async function join(attempt: number, _viewing: VoiceViewedSession, muted: boolean) {
    if (!isConnecting(input.call(), attempt) || !input.moonshine.ready()) throw new VoiceCallFailure("connection")

    const active: ActiveCall = { attempt, abort: new AbortController() }
    connection = active
    gates = transitionVoiceGate(gates, { type: "reset" })

    if (input.platform.requestMicrophone && !(await input.platform.requestMicrophone()))
      throw new VoiceCallFailure("microphone")
    active.abort.signal.throwIfAborted()
    await input.platform.setVoiceCallActive?.(true)
    active.platformActive = true
    active.abort.signal.throwIfAborted()

    if (!navigator.mediaDevices?.getUserMedia) throw new VoiceCallFailure("microphone")
    try {
      active.microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch {
      throw new VoiceCallFailure("microphone")
    }
    active.abort.signal.throwIfAborted()

    const streamID = `oliviacode-voice-${attempt}`
    const lineNumbers = new Map<string, number>()
    const lineTexts = new Map<string, string>()
    const submitted = new Set<string>()

    const reportLine = (line: { id: string; text: string }) => {
      const text = line.text.trim()
      if (!text) return
      let number = lineNumbers.get(line.id)
      if (number === undefined) {
        number = ++utterance
        lineNumbers.set(line.id, number)
      }
      if (lineTexts.get(line.id) === text) return
      lineTexts.set(line.id, text)
      input.kokoro.interrupt()
      input.edge.interrupt()
      gates = transitionVoiceGate(gates, { type: "heard", speaker: "user", now: Date.now() })
      input.dispatch({ type: "caption.updated", attempt, utterance: number, speaker: "user", text })
    }

    active.recognizer = await input.moonshine.createStream(streamID, {
      onLineStarted: ({ line }) => reportLine(line),
      onLineTextChanged: ({ line }) => reportLine(line),
      onLineCompleted: ({ line }) => {
        reportLine(line)
        const text = line.text.trim()
        if (!text || submitted.has(line.id) || connection !== active) return
        submitted.add(line.id)
        const target = viewedSession(input.call())
        if (!target) return
        const requestID = `moonshine-${attempt}-${line.id}`
        void tools
          .sendUtterance(text, target.id, requestID, active.abort.signal)
          .then(() => {
            gates = transitionVoiceGate(gates, { type: "answer", now: Date.now() })
            dispatchReply({ type: "sessions.dirty", sessionIDs: [target.id] })
          })
          .catch(() => {
            if (connection === active && !active.abort.signal.aborted)
              input.dispatch({ type: "call.dropped", attempt, failure: "connection" })
          })
      },
      onError: () => {
        if (connection === active) input.dispatch({ type: "call.dropped", attempt, failure: "connection" })
      },
    })
    active.abort.signal.throwIfAborted()

    active.audio = new AudioContext()
    await active.audio.resume()
    active.abort.signal.throwIfAborted()
    active.source = active.audio.createMediaStreamSource(active.microphone)
    active.processor = active.audio.createScriptProcessor(4096, 1, 1)
    active.silentGain = active.audio.createGain()
    active.silentGain.gain.value = 0
    active.processor.onaudioprocess = (event) => {
      if (connection !== active || active.abort.signal.aborted) return
      const samples = event.inputBuffer.getChannelData(0)
      let energy = 0
      for (let index = 0; index < samples.length; index += 1) energy += samples[index] * samples[index]
      const level = Math.sqrt(energy / samples.length)
      const now = Date.now()
      const user = !isMuted(input.call()) && level > 0.015
      const assistant = input.kokoro.view().status === "speaking" || input.edge.speaking()
      gates = transitionVoiceGate(gates, { type: "speech", user, assistant, now })
      input.dispatch({ type: "level.updated", attempt, mic: user ? level : 0, speaker: assistant ? 0.02 : 0 })
      active.recognizer?.addAudio(samples, event.inputBuffer.sampleRate)
    }
    active.source.connect(active.processor)
    active.processor.connect(active.silentGain)
    active.silentGain.connect(active.audio.destination)
    active.microphone.getAudioTracks().forEach((track) => (track.enabled = !muted))
  }

  function dispatchReply(event: VoiceReplyEvent) {
    const next = transitionVoiceReply(replies, event)
    replies = next.state
    next.effects.forEach(performReply)
  }

  function performReply(effect: VoiceReplyEffect) {
    if (effect.type === "fetch") {
      const abort = new AbortController()
      // The fetch usually fires at admission, before the reply exists, and the
      // idle event that should re-trigger it is unreliable — poll briefly
      // instead of announcing a turn late (or never).
      const timeout = setTimeout(() => abort.abort(), Math.max(effect.timeout, 45_000))
      replyAbort = abort
      void (async () => {
        let found: ReturnType<typeof tools.replies.reconcile> | undefined

        for (let tries = 0; tries < 24 && !abort.signal.aborted; tries++) {
          const messages = await tools.history(effect.sessionID, abort.signal).catch(() => undefined)
          if (!messages) break
          found = tools.replies.reconcile(effect.sessionID, messages)
          if (found.length > 0) break
          await new Promise((resolve) => setTimeout(resolve, 1_500))
        }

        if (abort.signal.aborted) return
        if (!found) {
          dispatchReply({ type: "fetch.failed", attempt: effect.attempt, sessionID: effect.sessionID })
          return
        }
        dispatchReply({
          type: "fetch.succeeded",
          attempt: effect.attempt,
          sessionID: effect.sessionID,
          replies: found,
        })
      })().finally(() => clearTimeout(timeout))
      return
    }

    if (effect.type === "fetch.abort") {
      replyAbort?.abort()
      return
    }

    if (effect.type === "hold") {
      gates = transitionVoiceGate(gates, { type: "hold", now: Date.now() })
      const check = () => {
        const ms = voiceGateDelay(gates, Date.now())
        if (!ms) return dispatchReply({ type: "gate.opened", attempt: effect.attempt })
        replyTimer = setTimeout(check, ms)
      }
      clearTimeout(replyTimer)
      replyTimer = setTimeout(check, 0)
      return
    }

    if (effect.type === "retry") {
      clearTimeout(replyTimer)
      replyTimer = setTimeout(() => dispatchReply({ type: "retry.due", attempt: effect.attempt }), effect.ms)
      return
    }

    if (effect.type === "wait.clear") {
      clearTimeout(replyTimer)
      gates = transitionVoiceGate(gates, { type: "release" })
      return
    }

    if (!connection) return
    const reply = effect.reply
    utterance += 1
    input.dispatch({ type: "caption.updated", attempt: connection.attempt, utterance, speaker: "assistant", text: reply.text })
    // Speak the whole reply, not its first paragraph: strip code fences, link
    // URLs, and markdown symbols, then cap generously instead of at 800 chars.
    const spoken = reply.text
      .replace(/```[\s\S]*?```/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_`#>|]/g, "")
      .trim()
      .slice(0, 6000)
    if (spoken) {
      const mode = input.replyMode()
      if (mode === "kokoro") {
        input.kokoro.push(spoken)
        input.kokoro.flush()
      } else if (mode === "edge") {
        input.edge.push(spoken)
        input.edge.flush()
      }
    }
    tools.replies.heard(reply.sessionID, [reply.messageID])
    gates = transitionVoiceGate(gates, { type: "announced", now: Date.now() })
    dispatchReply({ type: "announce.succeeded", attempt: effect.attempt, reply })
  }

  function release() {
    const active = connection
    connection = undefined
    replyAbort?.abort()
    clearTimeout(replyTimer)
    input.kokoro.interrupt()
    input.edge.interrupt()
    dispatchReply({ type: "call.disconnected" })
    if (!active) return Promise.resolve()

    active.abort.abort()
    if (active.processor) active.processor.onaudioprocess = null
    active.source?.disconnect()
    active.processor?.disconnect()
    active.silentGain?.disconnect()
    active.microphone?.getTracks().forEach((track) => track.stop())
    const stopped = active.recognizer?.close() ?? Promise.resolve()
    const closed = active.audio?.close().catch(() => undefined) ?? Promise.resolve()
    const inactive = active.platformActive ? input.platform.setVoiceCallActive?.(false).catch(() => undefined) : undefined
    return Promise.all([stopped, closed, inactive]).then(() => undefined)
  }

  return {
    connect(attempt: number, viewing: VoiceViewedSession, muted: boolean) {
      return join(attempt, viewing, muted).then(
        () => input.dispatch({ type: "connect.succeeded", attempt }),
        (error) => {
          if (error instanceof VoiceCallFailure)
            input.dispatch({ type: "connect.failed", attempt, failure: error.reason })
          else input.dispatch({ type: "connect.failed", attempt, failure: "connection" })
        },
      )
    },
    activate(_attempt: number, _sync?: VoiceViewedSession) {
      dispatchReply({ type: "call.connected", sessionIDs: tools.replies.sessions })
    },
    /** The local path follows the session shown in the UI; it needs no remote instruction update. */
    instructions(_attempt: number, _viewing: VoiceViewedSession) {},
    mute(_attempt: number, muted: boolean) {
      connection?.microphone?.getAudioTracks().forEach((track) => (track.enabled = !muted))
    },
    disconnect(attempt: number) {
      if (connection?.attempt !== attempt) return Promise.resolve()
      return release()
    },
    dispose() {
      unlisten()
      unlistenStatus()
      const released = release()
      dispatchReply({ type: "disposed" })
      return released
    },
  }
}
