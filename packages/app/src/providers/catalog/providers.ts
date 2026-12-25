import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { normalizeProviderList } from "@/runtime/server/global-sync/utils"
import { isServiceUnavailableError } from "@opencode/client/promise"
import { retry } from "@opencode/util/retry"
import { Iterable, pipe } from "effect"
import { createEffect, createMemo, type Accessor } from "solid-js"
import type { ProviderListResponse } from "@/runtime/server/types"
import { useIntegrations } from "./integrations"
import { popularProviders } from "./order"
import { useAnonymousProviders, useProviderAddons } from "./addons"

export { popularProviders } from "./order"

const emptyProviderCatalog: ProviderListResponse = { all: new Map(), connected: [], default: {} }

const popularProviderSet = new Set(popularProviders)

// A cold Location lists its catalogs once its plugins activate, which can take longer than the server's 5 s wait.
export const syncWhileBooting = <A>(load: () => Promise<A>) =>
  retry(load, { attempts: 12, delay: 1000, maxDelay: 5000, retryIf: isServiceUnavailableError })

export function useProviders(directory: Accessor<string | undefined>) {
  const data = useData()
  const sdk = useServerSDK()

  const location = () => {
    const dir = directory()

    return dir ? { directory: dir } : undefined
  }

  createEffect(() => {
    if (sdk.connection.status() !== "connected") return
    const ref = location()
    void (async () => {
      if (!ref) await data.location.syncInfo()
      const resolved = ref ?? data.location.default()
      await syncWhileBooting(() =>
        Promise.all([
          data.location.provider.sync(resolved),
          data.location.model.sync(resolved),
          data.location.config.sync(resolved),
        ]),
      )
    })().catch(() => undefined)
  })
  const integrations = useIntegrations(directory)

  const addons = useProviderAddons()
  const anonymousProviders = useAnonymousProviders()

  const providers = createMemo(() => {
    const ref = location()
    const provider = data.location.provider.list(ref)
    const model = data.location.model.list(ref)

    if (!provider || !model) return emptyProviderCatalog

    return normalizeProviderList(provider, model)
  })

  // A provider is visible only when the user supplied it here: either an add-on names it, or it
  // holds a credential typed into this app. The engine's keyless catalogue, and anything it merely
  // detected from the environment, is not a provider the user chose, so a fresh install lists
  // nothing at all. No provider id is hardcoded here; the starter template is where the app points
  // at a community endpoint, and it is data.
  const credentialProviders = createMemo(
    () =>
      new Set(
        integrations
          .list()
          .filter((integration) => integration.connections.some((connection) => connection.type === "credential"))
          .map((integration) => integration.id),
      ),
  )

  // A provider the user wrote into their own config, including one added from Settings with no API
  // key. It is a provider they supplied, so a keyless local endpoint stays listed.
  const configuredProviders = createMemo(
    () =>
      new Set(
        (data.location.config.list(location()) ?? []).flatMap((entry) =>
          entry.type === "document" ? Object.keys(entry.info.providers ?? {}) : [],
        ),
      ),
  )

  const supplied = createMemo(() => {
    const listed = addons()
    const credentials = credentialProviders()
    const configured = configuredProviders()
    const visible = (id: string) => listed.has(id) || credentials.has(id) || configured.has(id)

    const all = new Map([...providers().all].filter(([id]) => visible(id)))

    return {
      all,
      connected: providers().connected.filter((id) => all.has(id)),
      default: providers().default,
    } satisfies ProviderListResponse
  })

  const ready = () => {
    const ref = location()

    return data.location.provider.list(ref) !== undefined && data.location.model.list(ref) !== undefined
  }

  return {
    ready,
    all: () => supplied().all,
    default: () => supplied().default,
    // V2 servers list only available providers, so the connectable catalog
    // comes from the integration list, with the provider catalog as fallback.
    // Only providers the user supplied are offered; the catalogue alone lists nothing.
    popular: () => {
      const catalog = integrations
        .list()
        .filter((integration) => popularProviderSet.has(integration.id) && supplied().all.has(integration.id))
        .map((integration) => ({ id: integration.id, name: integration.name }))

      const seen = new Set(catalog.map((integration) => integration.id))

      return pipe(
        supplied().all,
        Iterable.map(([, p]) => p),
        Iterable.filter((p) => popularProviderSet.has(p.id) && !seen.has(p.id)),
        Iterable.map((p) => ({ id: p.id, name: p.name })),
        (v) => [...catalog, ...v],
      )
    },
    connected: () => {
      const connected = new Set(supplied().connected)

      return pipe(
        supplied().all,
        Iterable.map(([, p]) => p),
        Iterable.filter((p) => connected.has(p.id)),
        (v) => Array.from(v),
      )
    },
    // A real connection the user made here: a credential they entered in this app. An add-on only
    // points a base URL somewhere, and environment detection is not a connection at all.
    anyConnection: () => {
      if (!integrations.ready() || !ready()) return undefined

      const configured = configuredProviders()

      return credentialProviders().size > 0 || [...configured].some((id) => anonymousProviders().has(id))
    },
    paid: () => {
      const connected = new Set(providers().connected)

      const paid = [
        ...Iterable.filter(
          providers().all,
          ([id]) =>
            connected.has(id) &&
            (id !== "opencode" || Object.values(providers().all.get(id)?.models ?? {}).some((m) => m.cost?.input)),
        ),
      ]

      return paid
    },
  }
}
