import { For, Show, createEffect, createMemo, createSignal } from "solid-js"
import { createMediaQuery } from "@solid-primitives/media"
import { Icon } from "@opencode/ui/icon"
import { useLanguage } from "@/runtime/i18n/language"
import { useCommand } from "@/shell/commands/command"
import { useCurrentRoute } from "@/shell/state/layout"
import { tabKey, useTabs, type Tab } from "@/shell/tabs/tabs"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal, useServerCtx } from "@/runtime/server/runtime"
import { sessionPreview, sessionRowLabel } from "@/session/title"
import { SponsorSlot } from "@/shell/sponsors/SponsorSlot"
import { OwlMark } from "./owl"
import "./olivia.css"
import "./owl-tokens.css"

/**
 * The queue.
 *
 * Every open tab is a row in a ledger: an ordinal, a state dot, the title, and the
 * close seat. Newest first, because the row the composer is about to write into is the
 * one the eye wants at the top. Sessions come from the tab store, so a row opens exactly
 * what the tab strip opens.
 */

/**
 * Keeps the persisted row cache honest for one queue row.
 *
 * The titlebar tab strip is the usual writer of `tabs.info` (title, directory, preview),
 * but the Olivia shell mounts it minimal — no strip — so without this the queue would
 * read the cache as it stood at restore time and every row would keep its placeholder
 * label after the engine named the session. Same sync the strip entry runs, scoped to
 * the row that needs it.
 */
function OliviaQueueRowSync(props: { tab: Tab }) {
  const tabs = useTabs()
  const global = useGlobal()
  const serverCtx = useServerCtx(() => {
    if (props.tab.type !== "session") return
    return global.servers.list().find((item) => ServerConnection.key(item) === props.tab.server)
  })

  createEffect(() => {
    const ctx = serverCtx()
    const tab = props.tab
    if (!ctx || tab.type !== "session") return
    const value = ctx.data.session.get(tab.sessionId)
    if (!value) return
    const messages = ctx.data.session.message.list(value.id)
    tabs.rememberSessionInfo(
      tab,
      value,
      messages?.some((message) => message.type === "user") ?? false,
      sessionPreview(messages?.find((message) => message.type === "user")?.text),
    )
  })

  return null
}

/**
 * One row's live facts, read from the engine that owns the tab.
 *
 * A running session gets a pulsing dot, and a session that has spent money
 * shows what it spent in mono. Both come from the same session record the
 * timeline reads, so the row cannot disagree with the session it opens.
 */
function OliviaRowMeta(props: { tab: Tab }) {
  const global = useGlobal()
  const serverCtx = useServerCtx(() => {
    if (props.tab.type !== "session") return
    return global.servers.list().find((item) => ServerConnection.key(item) === props.tab.server)
  })

  const info = () => {
    const ctx = serverCtx()
    const tab = props.tab
    if (!ctx || tab.type !== "session") return undefined
    return ctx.data.session.get(tab.sessionId)
  }

  const running = () => {
    const ctx = serverCtx()
    const tab = props.tab
    if (!ctx || tab.type !== "session") return false
    return ctx.data.session.status(tab.sessionId) === "running"
  }

  const spend = () => {
    const value = info()
    return value ? Number(value.cost) : 0
  }

  return (
    <Show when={info()}>
      <span data-slot="olivia-row-meta" data-running={running() ? "" : undefined}>
        <Show when={running()}>
          <span data-slot="olivia-row-live" aria-hidden="true" />
        </Show>
        <Show when={spend() > 0}>
          <span data-slot="olivia-row-cost" title="Session spend">
            ${spend() < 0.01 ? "<0.01" : spend().toFixed(2)}
          </span>
        </Show>
      </span>
    </Show>
  )
}
export function OliviaSidebar() {
  // The build channel, not a fixed word: a release build carries no channel badge at all.
  const channel = import.meta.env.VITE_OPENCODE_CHANNEL ?? "dev"
  const tabs = useTabs()
  const language = useLanguage()
  const command = useCommand()
  const route = useCurrentRoute()

  const [open, setOpen] = createSignal(true)
  const [closed, setClosed] = createSignal<Readonly<Record<string, boolean>>>({})
  const narrow = createMediaQuery("(max-width: 860px)")

  // Below 860px the inspector retires first; the queue stays, because it is the only
  // list of open work the window has.
  const rows = createMemo(() => tabs.store.slice().reverse())

  // A workspace is the unit a person thinks in: one project's sessions together, the
  // most recently touched workspace first, each group collapsible. A flat list of
  // ninety rows is a log; this is a fleet.
  const groups = createMemo(() => {
    const map = new Map<string, Tab[]>()

    for (const tab of rows()) {
      const directory = tabs.info[tabKey(tab)]?.directory ?? ""
      const key = directory || "other"
      const list = map.get(key) ?? []
      list.push(tab)
      map.set(key, list)
    }

    return [...map.entries()].map(([key, entries]) => ({
      key,
      label: key.split(/[\\/]/).filter(Boolean).at(-1) ?? "Other",
      directory: key === "other" ? undefined : key,
      rows: entries,
    }))
  })

  const toggleGroup = (key: string) =>
    setClosed({ ...closed(), [key]: !closed()[key] })

  const active = (tab: Tab) => {
    const current = route()

    if (tab.type === "draft") return current.type === "draft" && current.draftID === tab.draftID

    return current.type === "session" && current.sessionId === tab.sessionId
  }

  const label = (tab: Tab) => {
    const info = tabs.info[tabKey(tab)]
    const named = sessionRowLabel(info, "")

    if (named) return named
    if (tab.type === "draft") {
      const id = tab.draftID.slice(-5).toUpperCase()
      return language.t("home.sessions.draftSession", { id })
    }
    const id = tab.sessionId.slice(-5).toUpperCase()

    return language.t(info?.prompted ? "home.sessions.unnamed" : "home.sessions.emptySession", { id })
  }

  const select = (tab: Tab) => tabs.select(tab)

  // One click starts a session where the group lives: the draft opens on the
  // new-session screen with that workspace as its location, and the existing
  // promotion path turns it into a session when the first prompt is sent.
  const spawn = (directory: string | undefined) => {
    if (!directory) return
    const server = tabs.store.find((tab) => tab.type === "draft" || tab.type === "session")?.server
    if (!server) return
    void tabs.newDraft({ server, directory }, "")
  }

  const close = (tab: Tab) => {
    const index = tabs.store.findIndex((item) => tabKey(item) === tabKey(tab))

    if (index !== -1) tabs.closeTab(index)
  }

  return (
    <aside data-slot="olivia-sidebar">
      <header data-slot="olivia-head">
        <span data-slot="olivia-logo">
          <OwlMark size={20} />
        </span>
        <span data-slot="olivia-wordmark">oliviacode</span>
        <Show when={channel !== "prod"}>
          <span data-slot="olivia-beta">{channel === "beta" ? "Beta" : "Dev"}</span>
        </Show>
      </header>

      <div data-slot="olivia-actions">
        <button type="button" data-slot="olivia-new" onClick={() => command.trigger("tab.new")}>
          <Icon name="plus" />
          <span>New session</span>
        </button>
        <button type="button" data-slot="olivia-search" onClick={() => command.trigger("sessions.search")}>
          <Icon name="magnifying-glass" />
          <span>Search</span>
          <kbd>{command.keybind("sessions.search")}</kbd>
        </button>
      </div>

      <div data-slot="olivia-section-head">
        <button
          type="button"
          data-slot="olivia-section-grow"
          data-open={open() ? "" : undefined}
          onClick={() => setOpen(!open())}
        >
          <Icon name="chevron-down" />
          <span>Queue</span>
        </button>
        <span data-slot="olivia-count">{rows().length}</span>
        <button
          type="button"
          data-slot="olivia-icon"
          title="Filter sessions"
          aria-label="Filter sessions"
          onClick={() => command.trigger("sessions.search")}
        >
          <Icon name="sliders" />
        </button>
      </div>

      <Show when={open()}>
        <div data-slot="olivia-sessions">
          <For each={groups()}>
            {(group) => (
              <section data-slot="olivia-group">
                <div data-slot="olivia-group-bar">
                  <button
                    type="button"
                    data-slot="olivia-group-head"
                    data-open={closed()[group.key] ? undefined : ""}
                    title={group.directory}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <Icon name="chevron-down" />
                    <span>{group.label}</span>
                    <span data-slot="olivia-count">{group.rows.length}</span>
                  </button>
                  <button
                    type="button"
                    data-slot="olivia-group-new"
                    title={group.directory ? `New session in ${group.label}` : "New session"}
                    aria-label={group.directory ? `New session in ${group.label}` : "New session"}
                    disabled={!group.directory}
                    onClick={() => spawn(group.directory)}
                  >
                    <Icon name="plus" />
                  </button>
                </div>
                <Show when={!closed()[group.key]}>
                  <For each={group.rows}>
                    {(tab, index) => (
                      <div
                        data-slot="olivia-row"
                        data-active={active(tab) ? "" : undefined}
                        data-empty={
                          sessionRowLabel(tabs.info[tabKey(tab)], "") ? undefined : ""
                        }
                        data-owl-talon={active(tab) ? "" : undefined}
                        style={{ "--olivia-row-index": index() }}
                      >
                        <OliviaQueueRowSync tab={tab} />
                        <button
                          type="button"
                          data-slot="olivia-row-open"
                          aria-label={`Open ${label(tab)}`}
                          aria-current={active(tab) ? "page" : undefined}
                          onClick={() => select(tab)}
                        >
                          <span data-slot="olivia-row-index" aria-hidden="true">
                            {String(index() + 1).padStart(2, "0")}
                          </span>
                          <span data-slot="olivia-row-dot" data-active={active(tab) ? "" : undefined} aria-hidden="true" />
                          <span data-slot="olivia-row-title" title={label(tab)}>
                            {label(tab)}
                          </span>
                        </button>
                        <OliviaRowMeta tab={tab} />
                        <button
                          type="button"
                          data-slot="olivia-row-close"
                          title="Close session"
                          aria-label={`Close ${label(tab)}`}
                          onClick={() => close(tab)}
                        >
                          <Icon name="xmark-small" />
                        </button>
                      </div>
                    )}
                  </For>
                </Show>
              </section>
            )}
          </For>
          <Show when={rows().length === 0}>
            <p data-slot="olivia-empty">Nothing open. Start a session and it lands here.</p>
          </Show>
        </div>
      </Show>

      <div data-slot="olivia-sidebar-bottom">
        <span data-slot="olivia-queue-foot">
          <span>{narrow() ? "" : `${rows().length} open`}</span>
          <span data-mono="">{tabs.closed.length} recent</span>
        </span>
        <SponsorSlot slot="sidebar" />
      </div>
    </aside>
  )
}
