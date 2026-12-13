import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Schema } from "effect"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack, type ParentProps } from "solid-js"
import type { SessionInfo } from "@opencode/client/promise"
import { useServer } from "@/runtime/server/current"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { Persistence } from "@/runtime/persistence/schema"
import { useVoice } from "./context"
import type { VoiceSelection } from "./tools"
import {
  canGrabVoicePanel,
  canToggleVoiceCaptions,
  fillVoicePanelBounds,
  HYDRATING_VOICE_PANEL_STATE,
  transitionVoicePanel,
  voicePanelOffset,
  voicePanelTransform,
  type MutablePanelBounds,
  type VoicePanelEvent,
} from "./panel-machine"
import "./voice.css"

// Where the panel was dragged to, as an offset from its bottom-right home.
const PanelState = Persistence.struct({
  x: Schema.Number,
  y: Schema.Number,
  expanded: Schema.Boolean,
})

export function VoiceComposer(
  props: ParentProps<{ session: SessionInfo | undefined; selection: () => VoiceSelection | undefined }>,
) {
  const voice = useVoice()
  const server = useServer()
  const language = useLanguage()
  const platform = usePlatform()

  // Voice ships in every channel: the models are an optional download from the setup
  // panel, so a prod build without them still offers the call and its setup.
  const enabled = () => platform.platform === "desktop"

  createEffect(() => {
    const session = props.session

    if (session) voice.syncSession(server.key, session, props.selection())
  })

  return (
    <>
      {props.children}
      <Show when={enabled() && props.session && voice.view().canStart}>
        <div class="voice-call-action">
          <Button size="small" variant="ghost" onClick={voice.openSetup}>
            {language.t("voice.setup.open")}
          </Button>
        </div>
      </Show>
    </>
  )
}

/**
 * The mic that lives in the composer itself, beside the model control: the call's front
 * door. The call surface stays the floating panel; this button only starts it.
 */
export function VoiceMicButton(props: { session: SessionInfo | undefined; selection: () => VoiceSelection | undefined }) {
  const voice = useVoice()
  const server = useServer()
  const language = useLanguage()
  const platform = usePlatform()

  const enabled = () => platform.platform === "desktop"

  return (
    <Show when={enabled() && props.session && voice.view().canStart}>
      <span class="voice-mic-wrap" data-active={voice.view().panelOpen ? "" : undefined}>
        <IconButton
          size="small"
          variant="ghost"
          icon={<Icon name="outline-wave-audio" />}
          aria-label={language.t("voice.call")}
          title={language.t("voice.call")}
          onClick={() => {
            const session = props.session

            if (session) voice.start(server.key, server.ctx, session, props.selection())
          }}
        />
      </span>
    </Show>
  )
}

/** The call's floating panel. It sits beside the composer, never replaces it, and can be dragged anywhere. */
export function VoiceOverlay() {
  const voice = useVoice()

  return (
    <>
      <Show when={voice.view().panelOpen}>
        <VoicePanel />
      </Show>
      <Show when={voice.setupOpen()}>
        <VoiceSetupPanel />
      </Show>
    </>
  )
}

function VoiceSetupPanel() {
  const voice = useVoice()
  const language = useLanguage()
  const state = () => voice.kokoro.view()
  const ready = () => state().status === "ready" || state().status === "speaking"
  const moonshine = () => voice.moonshine.view()
  const recognizerReady = () => moonshine().status === "ready"
  const moonshineLoading = () => {
    const current = moonshine()
    return current.status === "loading" ? current : undefined
  }
  const kokoroLoading = () => {
    const current = state()
    return current.status === "loading" ? current : undefined
  }

  return (
    <section class="voice-panel voice-setup" aria-labelledby="voice-setup-title">
      <div class="voice-setup-heading">
        <VoiceOrb state={state().status} />
        <div>
          <h2 id="voice-setup-title">{language.t("voice.setup.title")}</h2>
          <p>{language.t("voice.setup.intro")}</p>
        </div>
        <IconButton
          type="button"
          size="small"
          variant="ghost-muted"
          icon={<Icon name="close" />}
          aria-label={language.t("voice.setup.close")}
          onClick={voice.closeSetup}
        />
      </div>
      <p class="voice-setup-instructions">{language.t("voice.setup.instructions")}</p>
      <p class="voice-cloud-note">{language.t("voice.setup.cloudNote")}</p>
      <div class="voice-setup-models">
        <section class="voice-model-card" aria-labelledby="voice-moonshine-title">
          <div class="voice-model-heading">
            <h3 id="voice-moonshine-title">{language.t("voice.setup.moonshine.title")}</h3>
            <Show when={recognizerReady()}>
              <span class="voice-model-ready">{language.t("voice.setup.moonshine.ready")}</span>
            </Show>
          </div>
          <p>{language.t("voice.setup.moonshine.description")}</p>
          <Show when={moonshineLoading()}>
            {(loading) => (
              <div class="voice-download-progress">
                <progress
                  max="1"
                  value={loading().progress}
                  aria-label={language.t("voice.setup.moonshine.progress")}
                />
                <span>
                  {language.t("voice.setup.moonshine.loading")} {Math.round(loading().progress * 100)}%
                </span>
              </div>
            )}
          </Show>
          <Show when={moonshine().status === "failed"}>
            <p class="voice-status" role="alert">{language.t("voice.setup.moonshine.failed")}</p>
          </Show>
          <div class="voice-setup-actions">
            <Show
              when={moonshine().status !== "loading"}
              fallback={
                <Button size="small" variant="outline" onClick={voice.moonshine.cancel}>
                  {language.t("voice.setup.cancel")}
                </Button>
              }
            >
              <Button size="small" variant="outline" disabled={recognizerReady()} onClick={voice.moonshine.load}>
                {language.t(
                  recognizerReady()
                    ? "voice.setup.moonshine.ready"
                    : moonshine().status === "failed"
                      ? "voice.setup.retry"
                      : "voice.setup.moonshine.download",
                )}
              </Button>
            </Show>
          </div>
        </section>

        <section class="voice-model-card" aria-labelledby="voice-kokoro-title">
          <div class="voice-model-heading">
            <h3 id="voice-kokoro-title">{language.t("voice.setup.kokoro.title")}</h3>
          </div>
          <p>{language.t("voice.setup.kokoro.description")}</p>
          <Show when={kokoroLoading()}>
            {(loading) => (
              <div class="voice-download-progress">
                <progress max="1" value={loading().progress} aria-label={language.t("voice.setup.progress")} />
                <span>
                  {language.t("voice.setup.downloading")} {Math.round(loading().progress * 100)}%
                </span>
              </div>
            )}
          </Show>
          <Show when={state().status === "failed"}>
            <p class="voice-status" role="alert">{language.t("voice.setup.failed")}</p>
          </Show>
          <div class="voice-setup-actions">
            <Show
              when={state().status !== "loading"}
              fallback={
                <Button size="small" variant="outline" onClick={voice.kokoro.cancel}>
                  {language.t("voice.setup.cancel")}
                </Button>
              }
            >
              <Button size="small" variant="outline" disabled={ready()} onClick={voice.kokoro.load}>
                {language.t(ready() ? "voice.setup.downloaded" : state().status === "failed" ? "voice.setup.retry" : "voice.setup.download")}
              </Button>
            </Show>
            <Button
              size="small"
              variant={voice.localVoice() ? "contrast" : "ghost"}
              disabled={!ready() && !voice.localVoice()}
              aria-pressed={voice.localVoice()}
              onClick={() => voice.useLocalVoice(!voice.localVoice())}
            >
              {language.t(voice.localVoice() ? "voice.setup.localOn" : "voice.setup.localOff")}
            </Button>
          </div>
        </section>

        <section class="voice-model-card" aria-labelledby="voice-edge-title">
          <div class="voice-model-heading">
            <h3 id="voice-edge-title">{language.t("voice.setup.edge.title")}</h3>
            <Show when={voice.replyMode() === "edge"}>
              <span class="voice-model-ready">{language.t("voice.setup.edgeOn")}</span>
            </Show>
          </div>
          <p>{language.t("voice.setup.edge.description")}</p>
          <p class="voice-cloud-note">{language.t("voice.setup.edge.disclaimer")}</p>
          <Show when={voice.edge.view().status === "failed"}>
            <p class="voice-status" role="alert">
              {language.t("voice.setup.edgeFailed")}
            </p>
          </Show>
          <div class="voice-setup-actions">
            <Button
              size="small"
              variant={voice.replyMode() === "edge" ? "contrast" : "ghost"}
              aria-pressed={voice.replyMode() === "edge"}
              onClick={() => voice.useReplyMode(voice.replyMode() === "edge" ? "silent" : "edge")}
            >
              {language.t(voice.replyMode() === "edge" ? "voice.setup.edgeOn" : "voice.setup.edgeOff")}
            </Button>
          </div>
        </section>
      </div>
    </section>
  )
}

function VoicePanel() {
  const voice = useVoice()
  const language = useLanguage()
  let panel!: HTMLElement
  // One phase drives the orb, the waveform, the label and the panel glow, so
  // the whole surface agrees about what the call is doing right now.
  const phase = () => {
    const view = voice.view()
    if (voice.kokoro.view().status === "speaking" || voice.edge.speaking()) return "speaking"
    if (view.connecting) return "connecting"
    if (view.muted && view.canMute) return "muted"
    if (view.level > 0.05) return "listening"
    if (view.latestCaption?.speaker === "user") return "thinking"
    return "ready"
  }
  const orbState = phase

  // The mic level lands on the panel as a CSS variable once per meter tick;
  // the orb and bars read it with their own smoothing, nothing re-renders.
  createEffect(() => {
    if (panel) panel.style.setProperty("--voice-level", String(voice.view().level))
  })

  const [position, setPosition, , ready] = persisted(Persist.global("voice.panel"), PanelState, {
    x: 0,
    y: 0,
    expanded: false,
  })

  // A signal, not a store: a drag moves the dragging state in place.
  const [panelState, setPanelState] = createSignal(HYDRATING_VOICE_PANEL_STATE)
  // Reused by every move and resize, so a drag allocates nothing.
  const move = { type: "pointer.move" as const, pointerId: 0, clientX: 0, clientY: 0 }
  const resize = { type: "resize" as const, bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0 } }

  // Measured against the offset painted now, so a saved position that has not painted yet cannot skew it.
  const bounds = (out: MutablePanelBounds) =>
    fillVoicePanelBounds(
      out,
      panel.getBoundingClientRect(),
      voicePanelOffset(untrack(panelState)),
      window.innerWidth,
      window.innerHeight,
    )

  const dispatch = (event: VoicePanelEvent) => {
    const prev = untrack(panelState)
    const prevX = voicePanelOffset(prev).x
    const prevY = voicePanelOffset(prev).y
    const next = transitionVoicePanel(prev, event)

    if (next === prev) {
      if (next.status === "dragging" && (next.x !== prevX || next.y !== prevY))
        panel.style.transform = voicePanelTransform(next)

      return
    }

    if (prev.status === "dragging" && panel.hasPointerCapture(prev.pointerId))
      panel.releasePointerCapture(prev.pointerId)

    if (next.status === "dragging") panel.setPointerCapture(next.pointerId)
    // Saved when a load, resize or drag settles it, and when the panel closes mid-drag; never before it loaded.
    const settled = next.status === "idle" ? next : prev.status === "dragging" ? prev : undefined

    if (settled && settled.x !== position.x) setPosition("x", settled.x)

    if (settled && settled.y !== position.y) setPosition("y", settled.y)
    setPanelState(next)
  }

  const onResize = () => {
    bounds(resize.bounds)
    dispatch(resize)
  }

  onMount(() => {
    const observer = new ResizeObserver(onResize)
    observer.observe(panel)
    window.addEventListener("resize", onResize)
    onCleanup(() => {
      observer.disconnect()
      window.removeEventListener("resize", onResize)
    })
  })
  makeEventListener(window, "blur", () => dispatch({ type: "blur" }))
  // Registered after `persisted`, so it runs before its cleanup and an unmount mid-drag still saves the position.
  onCleanup(() => dispatch({ type: "disposed" }))

  // A saved position from a larger window is pulled back on screen once storage has loaded.
  createEffect(() => {
    if (ready())
      untrack(() =>
        dispatch({
          type: "hydrated",
          x: position.x,
          y: position.y,
          bounds: bounds({ minX: 0, maxX: 0, minY: 0, maxY: 0 }),
        }),
      )
  })

  const speaker = (value: "user" | "assistant") => language.t(value === "user" ? "voice.you" : "voice.assistant")

  return (
    <section
      ref={panel}
      class="voice-panel"
      data-phase={phase()}
      aria-label={language.t("voice.panel")}
      style={{ transform: voicePanelTransform(panelState()) }}
      onPointerDown={(event) => {
        if (
          !canGrabVoicePanel(panelState()) ||
          event.button !== 0 ||
          !(event.target instanceof Element) ||
          event.target.closest("button") ||
          onScrollbar(event)
        )
          return
        event.preventDefault()
        dispatch({
          type: "pointer.down",
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          bounds: bounds({ minX: 0, maxX: 0, minY: 0, maxY: 0 }),
        })
      }}
      onPointerMove={(event) => {
        move.pointerId = event.pointerId
        move.clientX = event.clientX
        move.clientY = event.clientY
        dispatch(move)
      }}
      onPointerUp={(event) => dispatch({ type: "pointer.up", pointerId: event.pointerId })}
      onPointerCancel={(event) => dispatch({ type: "pointer.up", pointerId: event.pointerId })}
      onLostPointerCapture={(event) => dispatch({ type: "pointer.up", pointerId: event.pointerId })}
      // Pointer presses never move focus, so typing in the composer carries on while the call is controlled.
      onMouseDown={(event) => {
        if (!onScrollbar(event)) event.preventDefault()
      }}
    >
      <div class="voice-controls">
        <VoiceOrb state={orbState()} />
        <div class="voice-heading">
          <span class="voice-title">{voice.view().title}</span>
          <Show when={phase()} keyed>
            {(current) => (
              <span class="voice-phase-label" role="status">
                {language.t(`voice.phase.${current}`)}
              </span>
            )}
          </Show>
        </div>
        <div class="voice-actions">
          <Show when={voice.view().canRejoin}>
            <button type="button" class="voice-btn" onClick={voice.rejoin}>
              {language.t("voice.rejoin")}
            </button>
          </Show>
          <button
            type="button"
            class="voice-btn"
            data-muted={voice.view().muted ? "" : undefined}
            disabled={!voice.view().canMute}
            aria-pressed={voice.view().muted}
            onClick={voice.mute}
          >
            <Icon name={voice.view().muted ? "outline-audio" : "outline-wave-audio"} />
            {language.t(voice.view().muted ? "voice.unmute" : "voice.mute")}
          </button>
          <button type="button" class="voice-btn voice-btn-end" onClick={voice.end}>
            <Icon name="stop" />
            {language.t("voice.end")}
          </button>
          <IconButton
            type="button"
            size="small"
            variant="ghost-muted"
            icon={<Icon name={position.expanded ? "chevron-down" : "chevron-up"} />}
            aria-expanded={position.expanded}
            aria-label={language.t(position.expanded ? "voice.captions.hide" : "voice.captions.show")}
            disabled={!canToggleVoiceCaptions(panelState())}
            onClick={() => setPosition("expanded", !position.expanded)}
          />
        </div>
      </div>
      <VoiceWave />
      <meter class="voice-level" min={0} max={1} value={voice.view().level} aria-label={language.t("voice.level")} />
      <Show when={voice.kokoro.view().status === "failed"}>
        <p class="voice-status" role="alert">{language.t("voice.setup.failed")}</p>
      </Show>
      <Show when={voice.view().failure}>
        {(failure) => (
          <p class="voice-status" role="alert">
            {language.t(`voice.failure.${failure()}`)}
          </p>
        )}
      </Show>
      <Show
        when={position.expanded}
        fallback={
          <Show when={voice.view().latestCaption} keyed>
            {(latest) => (
              <p class="voice-caption voice-latest">
                <span>{speaker(latest.speaker)}</span> {latest.text}
              </p>
            )}
          </Show>
        }
      >
        <div class="voice-captions" data-scrollable>
          <For each={voice.view().captions}>
            {(caption, index) => (
              <p
                class="voice-caption"
                style={`animation-delay:${Math.min(index() * 35, 210)}ms`}
              >
                <span>{speaker(caption.speaker)}</span> {caption.text}
              </p>
            )}
          </For>
        </div>
      </Show>
    </section>
  )
}

function VoiceOrb(props: { state: string }) {
  return (
    <span class="voice-orb" data-state={props.state} aria-hidden="true">
      <span class="voice-orb-halo" />
      <span class="voice-orb-ring" />
      <span class="voice-orb-ring voice-orb-ring-late" />
      <span class="voice-orb-core" />
    </span>
  )
}

/**
 * The amplitude bar field under the controls: a pill of bars that breathe
 * with the mic level while listening and dance on their own clocks while
 * the reply plays. Heights come from the panel's --voice-level variable,
 * so the meter tick never re-renders the tree.
 */
function VoiceWave() {
  const bars = Array.from({ length: 28 }, (_, i) => 0.3 + 0.7 * Math.abs(Math.sin(i * 1.63)))
  return (
    <div class="voice-wave" aria-hidden="true">
      <For each={bars}>
        {(gain, i) => (
          <span
            class="voice-wave-bar"
            style={`--bar-gain:${gain.toFixed(3)};animation-delay:${(i() % 9) * 90}ms`}
          />
        )}
      </For>
    </div>
  )
}

// A press on a scroll container's own scrollbar lands outside its client box; it scrolls rather than drags.
function onScrollbar(event: MouseEvent) {
  const target = event.target

  return (
    target instanceof HTMLElement &&
    target.hasAttribute("data-scrollable") &&
    (event.offsetX >= target.clientWidth || event.offsetY >= target.clientHeight)
  )
}
