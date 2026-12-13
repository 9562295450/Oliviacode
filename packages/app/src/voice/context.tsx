import { createSimpleContext } from "@opencode/ui/context"
import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { Schema } from "effect"
import type { SessionInfo } from "@opencode/client/promise"
import { usePlatform } from "@/runtime/platform/platform"
import type { ServerCtx } from "@/runtime/server/runtime"
import type { ServerConnection } from "@/runtime/server/registry"
import { sessionHref } from "@/shell/routes/session"
import { findSessionTab, useTabs } from "@/shell/tabs/tabs"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { Persistence } from "@/runtime/persistence/schema"
import type { createVoiceCall } from "./call"
import type { VoiceSelection } from "./tools"
import { createKokoroVoice } from "./kokoro"
import { createEdgeVoice, type ReplyVoiceMode } from "./edge-tts"
import { createMoonshineVoice } from "./moonshine"
import {
  createVoiceCallState,
  isConnecting,
  transitionVoiceCall,
  voiceCallView,
  type VoiceCallEffect,
  type VoiceCallEvent,
} from "./call-machine"

const LocalVoicePreference = Persistence.struct({ enabled: Schema.Boolean })

const VoiceReplyPreference = Persistence.struct({ mode: Schema.Literals(["kokoro", "edge", "silent"]) })

export const { provider: VoiceProvider, use: useVoice } = createSimpleContext({
  name: "Voice",
  init: () => {
    const platform = usePlatform()
    const navigate = useNavigate()
    const location = useLocation()
    const tabs = useTabs()
    const kokoro = createKokoroVoice()
    const edge = createEdgeVoice()
    const moonshine = createMoonshineVoice()
    const [localVoice, setLocalVoice] = persisted(Persist.global("voice.kokoro"), LocalVoicePreference, { enabled: false })
    // Reply voice: local Kokoro, streamed Edge, or silent captions. Seeded from the
    // older boolean preference so existing users keep the voice they had.
    const [replyMode, setReplyMode] = persisted(Persist.global("voice.reply"), VoiceReplyPreference, {
      mode: localVoice.enabled ? "kokoro" : "silent",
    })
    const [setupOpen, setSetupOpen] = createSignal(false)
    const [call, setCall] = createSignal(createVoiceCallState<ServerCtx>())
    const view = createMemo(() => voiceCallView(call()))

    // The call's microphone, recognizer and session tools, loaded on its first connect and kept across Rejoin.
    let session: ReturnType<typeof createVoiceCall> | undefined
    let selected: { sessionID: string; value: VoiceSelection | undefined } | undefined
    // The latest call teardown; the next join waits for the active-call IPC to release in order.
    let closing: Promise<unknown> = Promise.resolve()

    createEffect(() => {
      if (kokoro.view().status === "ready") kokoro.setEnabled(replyMode.mode === "kokoro")
    })

    const useReplyMode = (mode: ReplyVoiceMode) => {
      setReplyMode("mode", mode)
      setLocalVoice("enabled", mode === "kokoro")
      kokoro.setEnabled(mode === "kokoro")
      if (mode !== "edge") edge.interrupt()
    }

    // Resolves once the router shows href; voice must not report a move that didn't happen.
    const routed = (href: string, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const started = Date.now()

        const check = () => {
          if (signal.aborted) return reject(signal.reason)

          if (location.pathname === href) return resolve()

          if (Date.now() - started > 3000) return reject(new Error("Desktop did not show the session"))
          setTimeout(check, 50)
        }

        check()
      })

    const dispatch = (event: VoiceCallEvent<ServerCtx>) => {
      const current = untrack(call)
      const next = transitionVoiceCall(current, event)

      if (next.state !== current) setCall(next.state)
      next.effects.forEach(perform)
    }

    const perform = (effect: VoiceCallEffect<ServerCtx>) => {
      if (effect.type === "connect") return connect(effect)

      if (effect.type === "teardown") return teardown(effect)

      if (effect.type === "disconnect") {
        closing = Promise.all([closing, session?.disconnect(effect.attempt)])

        return
      }

      if (effect.type === "activate") return session?.activate(effect.attempt, effect.sync)

      if (effect.type === "instructions") return session?.instructions(effect.attempt, effect.viewing)
      session?.mute(effect.attempt, effect.muted)
    }

    const connect = (effect: Extract<VoiceCallEffect<ServerCtx>, { type: "connect" }>) => {
      const timer = setTimeout(() => dispatch({ type: "connect.timeout", attempt: effect.attempt }), effect.timeout)
      void closing
        .then(() => import("./call"))
        .then(({ createVoiceCall }) => {
          // A call that ended while the module loaded must not leave a session listening behind it.
          if (!isConnecting(untrack(call), effect.attempt)) return
          session ??= createVoiceCall({
            ctx: effect.ctx,
            platform,
            open: async (next, signal) => {
              const href = sessionHref(effect.server, next.id)

              // Subagent sessions open inside their root session's tab, which the titlebar finds from the route.
              const tab =
                findSessionTab(tabs.store, effect.server, next.id) ??
                (next.parentID ? undefined : tabs.addSessionTab({ server: effect.server, sessionId: next.id }))

              if (tab) tabs.remember(tab)
              navigate(href)
              await routed(href, signal)
              // A call that ended or dropped mid-open must not take over the view.
              signal.throwIfAborted()
              dispatch({ type: "session.viewed", server: effect.server, session: { id: next.id, title: next.title } })
            },
            tabs: () =>
              tabs.store.flatMap((tab) =>
                tab.type === "session" && tab.server === effect.server ? [tab.sessionId] : [],
              ),
            selection: (sessionID) => (selected?.sessionID === sessionID ? selected.value : undefined),
            call: () => untrack(call),
            dispatch,
            kokoro,
            edge,
            replyMode: () => replyMode.mode,
            moonshine,
          })

          return session.connect(effect.attempt, effect.viewing, effect.muted)
        })
        .catch(() => dispatch({ type: "connect.failed", attempt: effect.attempt, failure: "connection" }))
        .finally(() => clearTimeout(timer))
    }

    const teardown = (effect: Extract<VoiceCallEffect<ServerCtx>, { type: "teardown" }>) => {
      const done = Promise.all([closing, session?.dispose()])
      const timer = setTimeout(() => dispatch({ type: "end.timeout", attempt: effect.attempt }), effect.timeout)
      session = undefined
      closing = done
      void done.then(() => {
        clearTimeout(timer)
        dispatch({ type: "end.settled", attempt: effect.attempt })
      })
    }

    const end = () => dispatch({ type: "end" })

    window.addEventListener("pagehide", end)
    window.addEventListener("beforeunload", end)
    onCleanup(() => {
      window.removeEventListener("pagehide", end)
      window.removeEventListener("beforeunload", end)
      dispatch({ type: "disposed" })
    })

    return {
      view,
      kokoro,
      edge,
      moonshine,
      setupOpen,
      replyMode: () => replyMode.mode,
      useReplyMode,
      localVoice: () => replyMode.mode === "kokoro",
      openSetup: () => setSetupOpen(true),
      closeSetup: () => setSetupOpen(false),
      useLocalVoice(enabled: boolean) {
        useReplyMode(enabled ? "kokoro" : "silent")
      },
      end,
      mute: () => dispatch({ type: "mute.toggled" }),
      rejoin: () => dispatch({ type: "rejoin" }),
      /** Tells the call which session is on screen; ignored unless a call on that server is open. */
      syncSession(server: ServerConnection.Key, session: SessionInfo, selection?: VoiceSelection) {
        const active = untrack(call)
        if (
          active.status !== "idle" &&
          active.status !== "ending" &&
          active.server === server
        )
          selected = { sessionID: session.id, value: selection }
        dispatch({ type: "session.viewed", server, session: { id: session.id, title: session.title } })
      },
      start(server: ServerConnection.Key, ctx: ServerCtx, session: SessionInfo, selection?: VoiceSelection) {
        if (!moonshine.ready() || (replyMode.mode === "kokoro" && !kokoro.outputEnabled())) {
          setSetupOpen(true)
          return
        }
        setSetupOpen(false)
        selected = { sessionID: session.id, value: selection }
        dispatch({ type: "start", server, ctx, session: { id: session.id, title: session.title } })
      },
    }
  },
})
