export * as DesktopInitialization from "./desktop-initialization"

import { app } from "electron"
import { Context, Effect, Layer } from "effect"
import { DesktopLogging } from "../native/logging"
import { migrateEngineConfig } from "../ipc-handlers/presets-config"
import { migrateAnonymousProviderAuth, migrateAnonymousProviderModels } from "../ipc-handlers/presets"
import { marks } from "./marks"
import {
  isolateEngineEnvironment,
  loadProxyEnvironment,
  preferApplicationEnvironment,
  prepareApplicationEnvironment,
  prepareDesktop,
} from "./environment"

export interface Interface {
  readonly version: string
}

export class Service extends Context.Service<Service, Interface>()("opencode/desktop/DesktopInitialization") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const logging = yield* DesktopLogging.Service
    yield* preferApplicationEnvironment
    yield* isolateEngineEnvironment
    const migration = yield* Effect.try(() => migrateEngineConfig())
    if (!migration.ok)
      yield* Effect.logWarning("provider package migration skipped", { path: migration.path, error: migration.error })
    const anonymousMigration = yield* Effect.try(() => migrateAnonymousProviderAuth())
    if (!anonymousMigration.ok)
      yield* Effect.logWarning("anonymous provider credential migration skipped", {
        path: anonymousMigration.path,
        error: anonymousMigration.error,
      })
    const anonymousModels = yield* Effect.try(() => migrateAnonymousProviderModels())
    if (!anonymousModels.ok)
      yield* Effect.logWarning("anonymous provider model migration skipped", {
        path: anonymousModels.path,
        error: anonymousModels.error,
      })
    // System certificates, the proxy and the net log serve later network work; the first window and
    // its IPC port do not wait for them.
    yield* Effect.forkScoped(
      prepareApplicationEnvironment.pipe(Effect.andThen(loadProxyEnvironment), Effect.andThen(logging.startNetwork)),
    )
    yield* Effect.promise(() => app.whenReady())
    yield* prepareDesktop
    marks.init = Date.now()

    return Service.of({
      version: app.getVersion(),
    })
  }),
)
