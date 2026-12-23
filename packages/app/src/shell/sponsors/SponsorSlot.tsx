// First-party sponsor card, rendered in the sidebar footer and while the egress lane
// is waiting/exhausted. Static copy/image/link only: no frame, no script, no cookie.

import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import {
  getSharedSponsorClient,
  type SponsorClient,
  type SponsorSelection,
} from "./client"
import { isSafeExternalUrl, type SponsorSlotName } from "./manifest"
import { sponsorsHidden } from "./preferences"

const ROTATION_TICK_MS = 30_000

export function SponsorSlot(props: {
  slot: SponsorSlotName
  /** Injectable for tests; `undefined` uses the env-configured shared client, `null` disables. */
  client?: SponsorClient | null
}) {
  const platform = usePlatform()
  const language = useLanguage()
  const [tick, setTick] = createSignal(0)

  const client = createMemo<SponsorClient | null>(() => {
    if (props.client !== undefined) return props.client
    return getSharedSponsorClient()
  })

  createEffect(() => {
    const active = client()
    if (!active) return
    void active.load()
    const timer = setInterval(() => {
      void active.load()
      setTick((value) => value + 1)
    }, ROTATION_TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const selection = createMemo<SponsorSelection | null>(() => {
    tick()
    const active = client()
    if (!active || sponsorsHidden()) return null
    active.manifest()
    return active.select(props.slot)
  })

  createEffect(() => {
    if (sponsorsHidden()) return
    const current = selection()
    if (!current) return
    client()?.recordImpression(current)
  })

  const follow = (current: SponsorSelection) => {
    if (!isSafeExternalUrl(current.sponsor.click)) return
    client()?.recordClick(current)
    platform.openExternal(current.sponsor.click)
  }

  return (
    <Show when={selection()}>
      {(current) => (
        <aside
          data-slot="sponsor-slot"
          data-sponsor-slot={props.slot}
          aria-label={language.t("sponsor.card.label")}
        >
          <div data-slot="sponsor-card">
            <span data-slot="sponsor-card-label">{language.t("sponsor.label")}</span>
            <a
              data-slot="sponsor-card-link"
              href={current().sponsor.click}
              rel="noopener noreferrer sponsored"
              target="_blank"
              onClick={(event) => {
                event.preventDefault()
                follow(current())
              }}
            >
              <Show when={current().sponsor.image}>
                {(image) => (
                  <img
                    data-slot="sponsor-card-image"
                    src={image()}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                  />
                )}
              </Show>
              <span data-slot="sponsor-card-title">{current().sponsor.title}</span>
              <span data-slot="sponsor-card-body">{current().sponsor.body}</span>
            </a>
          </div>
        </aside>
      )}
    </Show>
  )
}
