import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"

/**
 * Per-model token limits advertised by a provider endpoint. Written into a model's config
 * `limit` so the engine does not fall back to its 200k context / 32k output default.
 */
export const ModelLimit = Schema.Struct({
  context: Schema.Int,
  output: Schema.Int,
})

export type ModelLimit = typeof ModelLimit.Type

/**
 * A provider addon.
 *
 * An addon is inert data: it names a provider id the engine already knows from its own
 * catalogue, and the base URL to point it at. It never carries a credential. The shipped starter
 * file is a convenience the user applies explicitly; nothing is applied on first run.
 */
export const Preset = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  /** Provider id in the engine's catalogue, e.g. `openai`. */
  provider: Schema.String,
  baseURL: Schema.String,
  docsURL: Schema.optionalKey(Schema.String),
  /** Optional line shown next to the entry, for whatever credential the endpoint expects. */
  keyHint: Schema.optionalKey(Schema.String),
  /**
   * Applies with no credential and clears any stale API-key fields or Authorization header an
   * earlier attempt left on the provider, so the endpoint's anonymous tier is used.
   */
  anonymous: Schema.optionalKey(Schema.Boolean),
  /**
   * Model ids the endpoint serves. Present only when the provider id is not in the engine's
   * catalogue: applying the entry then writes a custom provider instead of a base URL.
   */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Optional context/output limits keyed by model id. */
  modelLimits: Schema.optionalKey(Schema.Record(Schema.String, ModelLimit)),
})

export type Preset = typeof Preset.Type

/** Where an addon came from, so the UI can say it out loud. */
export const AddonOrigin = Schema.Literals(["local", "starter", "community"])

export const Addon = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  provider: Schema.String,
  baseURL: Schema.String,
  docsURL: Schema.optionalKey(Schema.String),
  keyHint: Schema.optionalKey(Schema.String),
  anonymous: Schema.optionalKey(Schema.Boolean),
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  modelLimits: Schema.optionalKey(Schema.Record(Schema.String, ModelLimit)),
  origin: AddonOrigin,
})

export type Addon = typeof Addon.Type

/** The registry a user asked to load. Validated and capped, never trusted beyond that. */
export const PresetFetch = Rpc.make("PresetFetch", {
  payload: { url: Schema.String },
  success: Schema.Struct({
    ok: Schema.Boolean,
    url: Schema.String,
    addons: Schema.Array(Addon),
    error: Schema.optionalKey(Schema.String),
  }),
})

export const PresetList = Rpc.make("PresetList", { success: Schema.Array(Addon) })

/**
 * Entries from the shipped starter template.
 *
 * These are offered in the add-ons dialog only. They are not installed, they do not appear in the
 * provider list, and nothing is written until the user presses one.
 */
export const PresetStarter = Rpc.make("PresetStarter", { success: Schema.Array(Addon) })

export const PresetApply = Rpc.make("PresetApply", {
  payload: { id: Schema.String },
  success: Schema.Struct({
    ok: Schema.Boolean,
    /** The config file written, so the UI can show where the value landed. */
    path: Schema.String,
    error: Schema.optionalKey(Schema.String),
  }),
})

export const PresetSave = Rpc.make("PresetSave", {
  payload: {
    id: Schema.String,
    name: Schema.String,
    baseURL: Schema.String,
    models: Schema.Array(Schema.String),
  },
  success: Schema.Struct({ ok: Schema.Boolean, path: Schema.String, error: Schema.optionalKey(Schema.String) }),
})

export const PresetRpcs = RpcGroup.make(PresetFetch, PresetList, PresetStarter, PresetApply, PresetSave)
