import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Preset } from "../../shared/ipc-rpc/presets"
import {
  mergeProviderModels,
  migrateAnonymousPlaceholderAuth,
  migrateEngineConfig,
  migrateProviderPackages,
  migrateStarterModels,
  resolveAnonymous,
  stripAnonymousPlaceholderAuth,
  stripBom,
  writeCustomProvider,
  writePreset,
  writeProviderBaseURL,
} from "./presets-config"

const BOM = "\uFEFF"

test("validates the shipped community starter including Malbe Free model limits", () => {
  const raw = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../../../../community-presets.json"), "utf8"))
  const starter = Schema.decodeUnknownSync(Schema.Struct({ presets: Schema.Array(Preset) }))(raw)
  const entry = starter.presets.find((item) => item.id === "malbe-free")

  expect(entry?.models).toHaveLength(15)
  expect(entry?.modelLimits?.["openrouter/free"]).toEqual({ context: 200_000, output: 32_000 })
  expect(entry?.modelLimits?.["scaledown/toolcall:free"]).toEqual({
    context: 1_000_000,
    output: 900_000,
  })
})

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "presets-config-"))
  return { dir, file: path.join(dir, "opencode.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe("migrateProviderPackages", () => {
  test("fills missing and bare AI SDK packages for OpenAI-compatible providers", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify(
          {
            provider: {
              "malbe-free": {
                name: "Malbe Free",
                settings: { baseURL: "https://ai-gateway.kilo.ai/api/v1" },
                models: {
                  "upstage/solar-mini-4-5-free": { name: "upstage/solar-mini-4-5-free" },
                  "kilo-auto/free": { name: "kilo-auto/free" },
                },
              },
              "old-custom": {
                name: "Old Custom",
                package: "@ai-sdk/openai-compatible",
                settings: { baseURL: "https://example.com/v1" },
                models: { chat: { name: "chat" } },
              },
              native: {
                name: "Native",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://example.com/v2" },
                models: { chat: { name: "chat" } },
              },
              "native-npm": {
                name: "Native npm",
                npm: "@opencode/ai/providers/openai-compatible",
                settings: {},
                models: { chat: { name: "chat" } },
              },
              "no-url": { name: "No URL", settings: {}, models: { chat: { name: "chat" } } },
            },
          },
          null,
          2,
        ) + "\n",
      )

      expect(migrateProviderPackages(file)).toEqual({ ok: true, path: file })

      const config = JSON.parse(readFileSync(file, "utf8"))
      expect(config.provider["malbe-free"].npm).toBe("@ai-sdk/openai-compatible")
      expect(config.provider["malbe-free"].package).toBe("aisdk:@ai-sdk/openai-compatible")
      expect(config.provider["malbe-free"].options.baseURL).toBe("https://ai-gateway.kilo.ai/api/v1")
      expect(config.provider["malbe-free"].models["upstage/solar-mini-4-5-free"].package).toBe(
        "aisdk:@ai-sdk/openai-compatible",
      )
      expect(config.provider["old-custom"].npm).toBe("@ai-sdk/openai-compatible")
      expect(config.provider["old-custom"].package).toBe("aisdk:@ai-sdk/openai-compatible")
      expect(config.provider["old-custom"].options.baseURL).toBe("https://example.com/v1")
      expect(config.provider.native.npm).toBe("@ai-sdk/openai-compatible")
      expect(config.provider.native.package).toBe("aisdk:@ai-sdk/openai-compatible")
      expect(config.provider.native.options.baseURL).toBe("https://example.com/v2")
      expect(config.provider["native-npm"].npm).toBe("@ai-sdk/openai-compatible")
      expect(config.provider["native-npm"].package).toBeUndefined()
      expect(config.provider["no-url"].npm).toBe("@ai-sdk/openai-compatible")
      expect(config.provider["no-url"].package).toBe("aisdk:@ai-sdk/openai-compatible")

      const before = readFileSync(file, "utf8")
      expect(migrateProviderPackages(file)).toEqual({ ok: true, path: file })
      expect(readFileSync(file, "utf8")).toBe(before)
    } finally {
      cleanup()
    }
  })
})

test("writes the graft-local starter as a custom OpenAI-compatible provider", () => {
  const { file, cleanup } = tempDir()

  try {
    const presets = JSON.parse(
      readFileSync(path.resolve(import.meta.dir, "../../../../../community-presets.json"), "utf8"),
    ) as { presets: Array<{ id: string } & Record<string, unknown>> }
    const entry = presets.presets.find((item) => item.id === "graft-local")
    expect(entry).toBeDefined()
    expect(writePreset(file, entry as never)).toEqual({ ok: true, path: file })

    const config = JSON.parse(readFileSync(file, "utf8"))
    expect(config.provider["graft-local"].options.baseURL).toBe("http://127.0.0.1:8787/v1")
    expect(Object.keys(config.provider["graft-local"].models)).toEqual([
      "blue/DeepSeek-V4.1-Flash",
      "caetydid/gemma-4-31b-g32",
    ])
  } finally {
    cleanup()
  }
})

test("ships a graft-local starter in presets.json", () => {
  const { file, cleanup } = tempDir()

  try {
    const presets = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../../../../presets.json"), "utf8")) as {
      presets: Array<{ id: string } & Record<string, unknown>>
    }
    const entry = presets.presets.find((item) => item.id === "graft-local")
    expect(entry).toBeDefined()
    expect(writePreset(file, entry as never)).toEqual({ ok: true, path: file })

    const config = JSON.parse(readFileSync(file, "utf8"))
    expect(config.provider["graft-local"].options.baseURL).toBe("http://127.0.0.1:8787/v1")
  } finally {
    cleanup()
  }
})

test("migrates the engine jsonc config the app prefers", () => {
    const { dir, cleanup } = tempDir()
    const previous = process.env.XDG_CONFIG_HOME

    try {
      mkdirSync(path.join(dir, "opencode"), { recursive: true })
      process.env.XDG_CONFIG_HOME = dir
      writeFileSync(
        path.join(dir, "opencode/opencode.jsonc"),
        JSON.stringify(
          {
            provider: {
              "free-600m-provider": {
                name: "Free 600M",
                settings: { baseURL: "https://example.com/v1" },
                models: { "gemini-4-neon": { name: "gemini-4-neon" } },
              },
            },
          },
          null,
          2,
        ) + "\n",
      )

      expect(migrateEngineConfig()).toEqual({ ok: true, path: path.join(dir, "opencode/opencode.jsonc") })

      const config = JSON.parse(readFileSync(path.join(dir, "opencode/opencode.jsonc"), "utf8"))
      expect(config.provider["free-600m-provider"].npm).toBe("@ai-sdk/openai-compatible")
      expect(config.provider["free-600m-provider"].package).toBe("aisdk:@ai-sdk/openai-compatible")
      expect(config.provider["free-600m-provider"].options.baseURL).toBe("https://example.com/v1")
      expect(config.provider["free-600m-provider"].models["gemini-4-neon"].package).toBe(
        "aisdk:@ai-sdk/openai-compatible",
      )
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      cleanup()
    }
  })
describe("stripAnonymousPlaceholderAuth", () => {
  test("removes literal public placeholders from anonymous providers and keeps real credentials", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify(
          {
            provider: {
              "malbe-free": {
                name: "Malbe Free",
                apiKey: "public",
                headers: {
                  Authorization: "Bearer public",
                  "x-api-key": "public",
                  "X-Keep": "yes",
                },
                options: {
                  baseURL: "https://ai-gateway.kilo.ai/api/v1",
                  apiKey: "public",
                  authToken: "public",
                  timeout: 300000,
                  headers: { "api-key": "public", "x-opt": "yes" },
                },
                settings: { apiKey: "public" },
                models: {
                  "kilo-auto/free": {
                    name: "kilo-auto/free",
                    apiKey: "public",
                    options: { apiKey: "public", topP: 0.9 },
                    settings: { authToken: "public" },
                    headers: { Authorization: "Bearer public", "x-model": "yes" },
                  },
                },
              },
              "real-key-provider": {
                apiKey: "public",
                options: { apiKey: "public" },
              },
            },
          },
          null,
          2,
        ) + "\n",
      )

      expect(stripAnonymousPlaceholderAuth(file, ["malbe-free"])).toEqual({ ok: true, path: file })

      const config = JSON.parse(readFileSync(file, "utf8"))
      expect(config.provider["malbe-free"]).toEqual({
        name: "Malbe Free",
        headers: { "X-Keep": "yes" },
        options: {
          baseURL: "https://ai-gateway.kilo.ai/api/v1",
          timeout: 300000,
          headers: { "x-opt": "yes" },
        },
        settings: {},
        models: {
          "kilo-auto/free": {
            name: "kilo-auto/free",
            options: { topP: 0.9 },
            settings: {},
            headers: { "x-model": "yes" },
          },
        },
      })
      expect(config.provider["real-key-provider"]).toEqual({
        apiKey: "public",
        options: { apiKey: "public" },
      })
    } finally {
      cleanup()
    }
  })

  test("keeps a real Kilo PAT key and OAuth-derived header untouched", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify({
          provider: {
            "malbe-free": {
              options: { apiKey: "kilo_pat_real" },
              headers: { authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.real" },
            },
          },
        }),
      )
      const before = readFileSync(file, "utf8")
      expect(stripAnonymousPlaceholderAuth(file, ["malbe-free"])).toEqual({ ok: true, path: file })
      expect(readFileSync(file, "utf8")).toBe(before)
    } finally {
      cleanup()
    }
  })

  test("migrates both config filenames and heals a BOM", () => {
    const { dir, cleanup } = tempDir()
    const previous = process.env.XDG_CONFIG_HOME

    try {
      mkdirSync(path.join(dir, "opencode"), { recursive: true })
      process.env.XDG_CONFIG_HOME = dir
      const file = path.join(dir, "opencode/opencode.jsonc")
      writeFileSync(
        file,
        BOM + JSON.stringify({ provider: { "malbe-free": { options: { apiKey: "public", baseURL: "x" } } } }),
        "utf8",
      )

      expect(migrateAnonymousPlaceholderAuth(["malbe-free"])).toEqual({ ok: true, path: file })

      const text = readFileSync(file, "utf8")
      expect(text.charCodeAt(0)).not.toBe(0xfeff)
      expect(JSON.parse(text).provider["malbe-free"]).toEqual({ options: { baseURL: "x" } })
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      cleanup()
    }
  })
})

describe("writeProviderBaseURL", () => {
  test("writes through a UTF-8 BOM and heals the file", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(file, BOM + JSON.stringify({ theme: "dark", provider: { opencode: { name: "OpenCode" } } }), "utf8")

      const result = writeProviderBaseURL(file, "opencode", "https://opencode.ai/zen/v1")

      expect(result).toEqual({ ok: true, path: file })

      const text = readFileSync(file, "utf8")
      expect(text.charCodeAt(0)).not.toBe(0xfeff)

      const config = JSON.parse(text)
      expect(config.theme).toBe("dark")
      expect(config.provider.opencode.name).toBe("OpenCode")
      expect(config.provider.opencode.options.baseURL).toBe("https://opencode.ai/zen/v1")
    } finally {
      cleanup()
    }
  })

  test("creates the file and its directory when neither exists", () => {
    const { dir, cleanup } = tempDir()

    try {
      const file = path.join(dir, "nested", "deeper", "opencode.json")
      const result = writeProviderBaseURL(file, "zen", "https://example.test/v1")

      expect(result.ok).toBe(true)
      expect(JSON.parse(readFileSync(file, "utf8")).provider.zen.options.baseURL).toBe("https://example.test/v1")
    } finally {
      cleanup()
    }
  })

  test("reports the file and JSON position for malformed input instead of throwing", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(file, '{ "provider": { , } }', "utf8")

      const result = writeProviderBaseURL(file, "opencode", "https://opencode.ai/zen/v1")

      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected failure")
      expect(result.path).toBe(file)
      expect(result.error).toContain(file)
      expect(result.error).toContain("not valid JSON")
    } finally {
      cleanup()
    }
  })

  test("refuses a jsonc file whose comments would be lost", () => {
    const { dir, cleanup } = tempDir()

    try {
      const file = path.join(dir, "opencode.jsonc")
      writeFileSync(file, '{\n  // keep me\n  "theme": "dark"\n}\n', "utf8")

      const result = writeProviderBaseURL(file, "opencode", "https://opencode.ai/zen/v1")

      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected failure")
      expect(result.error).toContain("comments")
      expect(readFileSync(file, "utf8")).toContain("// keep me")
    } finally {
      cleanup()
    }
  })

  test("rejects a top-level array", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(file, "[]", "utf8")

      const result = writeProviderBaseURL(file, "opencode", "https://opencode.ai/zen/v1")

      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected failure")
      expect(result.error).toContain("JSON object")
    } finally {
      cleanup()
    }
  })

  test("keeps existing provider options", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify({ provider: { zen: { options: { apiKey: "anything", timeout: 300000 } } } }),
        "utf8",
      )

      expect(writeProviderBaseURL(file, "zen", "http://127.0.0.1:8787/v1").ok).toBe(true)

      const options = JSON.parse(readFileSync(file, "utf8")).provider.zen.options
      expect(options).toEqual({ apiKey: "anything", timeout: 300000, baseURL: "http://127.0.0.1:8787/v1" })
    } finally {
      cleanup()
    }
  })

  test("anonymous apply clears stale credentials and headers while keeping other settings", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify(
          {
            theme: "dark",
            provider: {
              "malbe-free": {
                name: "Malbe Free (old)",
                apiKey: "stale-top-key",
                authToken: "stale-top-auth",
                accessToken: "stale-top-access",
                headers: {
                  Authorization: "Bearer stale-top-bearer",
                  "x-api-key": "stale-top-x-key",
                  "api-key": "stale-top-api-key",
                  "X-Keep": "yes-top",
                },
                options: {
                  baseURL: "https://old.example/v1",
                  apiKey: "stale-options-key",
                  authToken: "stale-options-auth",
                  accessToken: "stale-options-access",
                  timeout: 300000,
                  headers: {
                    authorization: "Bearer stale-options-bearer",
                    "x-api-key": "stale-options-x-key",
                    "x-opt": "yes-option",
                  },
                },
                settings: {
                  apiKey: "stale-settings-key",
                  authToken: "stale-settings-auth",
                  accessToken: "stale-settings-access",
                },
                models: {
                  "kilo-auto/free": {
                    name: "Kilo Auto",
                    apiKey: "stale-model-key",
                    authToken: "stale-model-auth",
                    accessToken: "stale-model-access",
                    headers: {
                      Authorization: "Bearer stale-model-bearer",
                      "api-key": "stale-model-api-key",
                      "x-model": "yes-model",
                    },
                    options: { apiKey: "stale-model-options-key", topP: 0.9 },
                    settings: { apiKey: "stale-model-settings-key", temperature: 0.2 },
                  },
                },
              },
              neighbour: { options: { apiKey: "keep-neighbour-key" } },
            },
          },
          null,
          2,
        ),
        "utf8",
      )

      expect(
        writeProviderBaseURL(file, "malbe-free", "https://ai-gateway.kilo.ai/api/v1", { anonymous: true }),
      ).toEqual({ ok: true, path: file })

      const config = JSON.parse(readFileSync(file, "utf8"))
      const malbe = config.provider["malbe-free"]

      expect(config.theme).toBe("dark")
      expect(config.provider.neighbour).toEqual({ options: { apiKey: "keep-neighbour-key" } })
      expect(malbe).toEqual({
        name: "Malbe Free (old)",
        headers: { "X-Keep": "yes-top" },
        options: {
          baseURL: "https://ai-gateway.kilo.ai/api/v1",
          timeout: 300000,
          headers: { "x-opt": "yes-option" },
        },
        models: {
          "kilo-auto/free": {
            name: "Kilo Auto",
            headers: { "x-model": "yes-model" },
            options: { topP: 0.9 },
            settings: { temperature: 0.2 },
          },
        },
      })
      expect(JSON.stringify(malbe)).not.toMatch(/stale|authorization|x-api-key|api-key|apiKey|authToken|accessToken/i)
    } finally {
      cleanup()
    }
  })

  test("anonymous false leaves stored credentials untouched", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify({
          provider: {
            "malbe-free": {
              apiKey: "stored-key",
              headers: { Authorization: "Bearer stored" },
              options: { baseURL: "https://old.example/v1", apiKey: "stored-options-key" },
            },
          },
        }),
        "utf8",
      )

      expect(
        writeProviderBaseURL(file, "malbe-free", "https://ai-gateway.kilo.ai/api/v1", { anonymous: false }),
      ).toEqual({ ok: true, path: file })

      expect(JSON.parse(readFileSync(file, "utf8")).provider["malbe-free"]).toEqual({
        apiKey: "stored-key",
        headers: { Authorization: "Bearer stored" },
        options: { baseURL: "https://ai-gateway.kilo.ai/api/v1", apiKey: "stored-options-key" },
      })
    } finally {
      cleanup()
    }
  })
})

describe("writeCustomProvider", () => {
  test("writes a full provider entry beside the existing ones", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(file, BOM + JSON.stringify({ provider: { zen: { options: { baseURL: "http://127.0.0.1:8787/v1" } } } }), "utf8")

      const result = writeCustomProvider(file, {
        id: "verify-test",
        name: "Verify Test",
        baseURL: "https://example.test/v1",
        models: ["m1", "m2"],
      })

      expect(result).toEqual({ ok: true, path: file })

      const config = JSON.parse(readFileSync(file, "utf8"))
      expect(config.provider.zen.options.baseURL).toBe("http://127.0.0.1:8787/v1")
      expect(config.provider["verify-test"]).toEqual({
        name: "Verify Test",
        npm: "@ai-sdk/openai-compatible",
        package: "aisdk:@ai-sdk/openai-compatible",
        options: { baseURL: "https://example.test/v1" },
        settings: { baseURL: "https://example.test/v1" },
        models: {
          m1: { name: "m1", package: "aisdk:@ai-sdk/openai-compatible" },
          m2: { name: "m2", package: "aisdk:@ai-sdk/openai-compatible" },
        },
      })
    } finally {
      cleanup()
    }
  })
})

describe("writePreset", () => {
  test("writes only the base URL for a provider the catalogue already knows", () => {
    const { file, cleanup } = tempDir()

    try {
      const result = writePreset(file, {
        provider: "opencode",
        label: "OpenCode Zen",
        baseURL: "https://opencode.ai/zen/v1",
      })

      expect(result).toEqual({ ok: true, path: file })
      expect(JSON.parse(readFileSync(file, "utf8")).provider.opencode).toEqual({
        options: { baseURL: "https://opencode.ai/zen/v1" },
      })
    } finally {
      cleanup()
    }
  })

  test("writes a custom provider when the entry carries a models list", () => {
    const { file, cleanup } = tempDir()

    try {
      const result = writePreset(file, {
        provider: "demonroute",
        label: "Demon Route",
        baseURL: "https://api.demonroute.com/v1",
        models: ["m1", "m2"],
      })

      expect(result).toEqual({ ok: true, path: file })
      expect(JSON.parse(readFileSync(file, "utf8")).provider.demonroute).toEqual({
        name: "Demon Route",
        npm: "@ai-sdk/openai-compatible",
        package: "aisdk:@ai-sdk/openai-compatible",
        options: { baseURL: "https://api.demonroute.com/v1" },
        settings: { baseURL: "https://api.demonroute.com/v1" },
        models: {
          m1: { name: "m1", package: "aisdk:@ai-sdk/openai-compatible" },
          m2: { name: "m2", package: "aisdk:@ai-sdk/openai-compatible" },
        },
      })
    } finally {
      cleanup()
    }
  })

  test("writes per-model context and output limits when supplied", () => {
    const { file, cleanup } = tempDir()

    try {
      const result = writePreset(file, {
        provider: "limited",
        label: "Limited",
        baseURL: "https://example.test/v1",
        models: ["m1", "m2", "m3"],
        modelLimits: {
          m1: { context: 512_000, output: 64_000 },
          m2: { context: 262_144, output: 8_192 },
        },
      })

      expect(result).toEqual({ ok: true, path: file })
      expect(JSON.parse(readFileSync(file, "utf8")).provider.limited.models).toEqual({
        m1: {
          name: "m1",
          package: "aisdk:@ai-sdk/openai-compatible",
          limit: { context: 512_000, output: 64_000 },
        },
        m2: {
          name: "m2",
          package: "aisdk:@ai-sdk/openai-compatible",
          limit: { context: 262_144, output: 8_192 },
        },
        m3: { name: "m3", package: "aisdk:@ai-sdk/openai-compatible" },
      })
    } finally {
      cleanup()
    }
  })

  test("writes the Malbe Free custom provider with the AI SDK package prefix", () => {
    const { file, cleanup } = tempDir()

    try {
      const result = writePreset(file, {
        provider: "malbe-free",
        label: "Malbe Free (Kilo Gateway)",
        baseURL: "https://ai-gateway.kilo.ai/api/v1",
        models: ["upstage/solar-mini-4-5-free", "kilo-auto/free"],
      })

      expect(result).toEqual({ ok: true, path: file })
      expect(JSON.parse(readFileSync(file, "utf8")).provider["malbe-free"]).toEqual({
        name: "Malbe Free (Kilo Gateway)",
        npm: "@ai-sdk/openai-compatible",
        package: "aisdk:@ai-sdk/openai-compatible",
        options: { baseURL: "https://ai-gateway.kilo.ai/api/v1" },
        settings: { baseURL: "https://ai-gateway.kilo.ai/api/v1" },
        models: {
          "upstage/solar-mini-4-5-free": { name: "upstage/solar-mini-4-5-free", package: "aisdk:@ai-sdk/openai-compatible" },
          "kilo-auto/free": { name: "kilo-auto/free", package: "aisdk:@ai-sdk/openai-compatible" },
        },
      })
    } finally {
      cleanup()
    }
  })

  test("treats an empty models list as a plain base URL entry", () => {
    const { file, cleanup } = tempDir()

    try {
      const result = writePreset(file, {
        provider: "opencode",
        label: "OpenCode Zen",
        baseURL: "https://opencode.ai/zen/v1",
        models: [],
      })

      expect(result).toEqual({ ok: true, path: file })
      expect(JSON.parse(readFileSync(file, "utf8")).provider.opencode).toEqual({
        options: { baseURL: "https://opencode.ai/zen/v1" },
      })
    } finally {
      cleanup()
    }
  })

  test("ships Malbe Free as an anonymous entry that clears stale credentials on apply", () => {
    const { file, cleanup } = tempDir()

    try {
      const presets = JSON.parse(
        readFileSync(path.resolve(import.meta.dir, "../../../../../community-presets.json"), "utf8"),
      ) as {
        presets: Array<
          {
            id: string
            label: string
            models?: readonly string[]
            modelLimits?: Record<string, { context: number; output: number }>
            anonymous?: boolean
          } & Record<string, unknown>
        >
      }
      const entry = presets.presets.find((item) => item.id === "malbe-free")
      expect(entry?.anonymous).toBe(true)
      if (!entry) throw new Error("malbe-free entry missing")
      if (!entry.modelLimits) throw new Error("malbe-free modelLimits missing")
      expect(entry.models?.length).toBe(15)
      expect(entry.modelLimits["upstage/solar-mini-4-5-free"]).toEqual({ context: 524_288, output: 131_072 })
      expect(entry.modelLimits["kilo-auto/free"]).toEqual({ context: 256_000, output: 32_768 })

      writeFileSync(
        file,
        JSON.stringify({
          provider: {
            "malbe-free": {
              name: "Malbe Free (old)",
              apiKey: "stale-top-key",
              headers: { Authorization: "Bearer stale-top-bearer", "x-trace": "keep-top" },
              options: {
                baseURL: "https://old.example/v1",
                apiKey: "stale-options-key",
                timeout: 300000,
                headers: { "x-api-key": "stale-options-x-key", "x-opt": "keep-option" },
              },
              settings: { apiKey: "stale-settings-key" },
              models: {
                "old/stale": {
                  name: "Old stale",
                  apiKey: "stale-model-key",
                  headers: { Authorization: "Bearer stale-model-bearer" },
                },
              },
            },
          },
        }),
        "utf8",
      )

      expect(writePreset(file, entry as never)).toEqual({ ok: true, path: file })

      const config = JSON.parse(readFileSync(file, "utf8"))
      const malbe = config.provider["malbe-free"]
      expect(malbe).toEqual({
        name: entry.label,
        npm: "@ai-sdk/openai-compatible",
        package: "aisdk:@ai-sdk/openai-compatible",
        headers: { "x-trace": "keep-top" },
        options: {
          baseURL: "https://ai-gateway.kilo.ai/api/v1",
          timeout: 300000,
          headers: { "x-opt": "keep-option" },
        },
        settings: { baseURL: "https://ai-gateway.kilo.ai/api/v1" },
        models: Object.fromEntries(
          (entry.models ?? []).map((model) => [
            model,
            {
              name: model,
              package: "aisdk:@ai-sdk/openai-compatible",
              limit: entry.modelLimits?.[model],
            },
          ]),
        ),
      })
      for (const model of entry.models ?? []) {
        expect(malbe.models[model].limit).toEqual(entry.modelLimits?.[model])
      }
      expect(Object.keys(malbe.models)).toHaveLength(15)
      expect(JSON.stringify(malbe)).not.toMatch(/stale|authorization|x-api-key|api-key|apiKey|authToken|accessToken/i)
    } finally {
      cleanup()
    }
  })
})

describe("mergeProviderModels", () => {
  test("adds missing models and limits without overwriting custom models or limits", () => {
    const { file, cleanup } = tempDir()

    try {
      writeFileSync(
        file,
        JSON.stringify(
          {
            theme: "dark",
            provider: {
              "malbe-free": {
                name: "Malbe Free (Kilo Gateway)",
                options: { baseURL: "https://ai-gateway.kilo.ai/api/v1" },
                models: {
                  "kilo-auto/free": {
                    name: "Kilo Auto custom",
                    package: "aisdk:@ai-sdk/openai-compatible",
                    limit: { context: 128_000, output: 16_000 },
                    settings: { temperature: 0.2 },
                  },
                  "upstage/solar-mini-4-5-free": { name: "upstage/solar-mini-4-5-free" },
                  "custom/local": { name: "custom/local", package: "aisdk:@ai-sdk/openai-compatible" },
                },
              },
              other: { name: "Other" },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      )

      const updates = [
        {
          provider: "malbe-free",
          models: ["kilo-auto/free", "upstage/solar-mini-4-5-free", "openrouter/free"],
          modelLimits: {
            "kilo-auto/free": { context: 256_000, output: 32_768 },
            "upstage/solar-mini-4-5-free": { context: 524_288, output: 131_072 },
            "openrouter/free": { context: 200_000, output: 32_000 },
          },
        },
        {
          provider: "missing-provider",
          models: ["m1"],
          modelLimits: { m1: { context: 1_000, output: 100 } },
        },
      ]

      expect(mergeProviderModels(file, updates)).toEqual({ ok: true, path: file })

      const config = JSON.parse(readFileSync(file, "utf8"))
      const malbe = config.provider["malbe-free"]
      expect(config.theme).toBe("dark")
      expect(config.provider["missing-provider"]).toBeUndefined()
      expect(malbe.models["kilo-auto/free"]).toEqual({
        name: "Kilo Auto custom",
        package: "aisdk:@ai-sdk/openai-compatible",
        limit: { context: 128_000, output: 16_000 },
        settings: { temperature: 0.2 },
      })
      expect(malbe.models["upstage/solar-mini-4-5-free"]).toEqual({
        name: "upstage/solar-mini-4-5-free",
        package: "aisdk:@ai-sdk/openai-compatible",
        limit: { context: 524_288, output: 131_072 },
      })
      expect(malbe.models["openrouter/free"]).toEqual({
        name: "openrouter/free",
        package: "aisdk:@ai-sdk/openai-compatible",
        limit: { context: 200_000, output: 32_000 },
      })
      expect(malbe.models["custom/local"]).toEqual({
        name: "custom/local",
        package: "aisdk:@ai-sdk/openai-compatible",
      })

      const before = readFileSync(file, "utf8")
      expect(mergeProviderModels(file, updates)).toEqual({ ok: true, path: file })
      expect(readFileSync(file, "utf8")).toBe(before)
    } finally {
      cleanup()
    }
  })

  test("migrateStarterModels repairs an existing engine config in place", () => {
    const { dir, cleanup } = tempDir()
    const previous = process.env.XDG_CONFIG_HOME

    try {
      mkdirSync(path.join(dir, "opencode"), { recursive: true })
      process.env.XDG_CONFIG_HOME = dir
      const file = path.join(dir, "opencode/opencode.json")
      writeFileSync(
        file,
        JSON.stringify(
          {
            provider: {
              "malbe-free": {
                name: "Malbe Free (Kilo Gateway)",
                models: {
                  "kilo-auto/free": { name: "kilo-auto/free", package: "aisdk:@ai-sdk/openai-compatible" },
                },
              },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      )

      const result = migrateStarterModels([
        {
          provider: "malbe-free",
          models: ["kilo-auto/free", "upstage/solar-mini-4-5-free"],
          modelLimits: {
            "kilo-auto/free": { context: 256_000, output: 32_768 },
            "upstage/solar-mini-4-5-free": { context: 524_288, output: 131_072 },
          },
        },
      ])

      expect(result).toEqual({ ok: true, path: file })
      const models = JSON.parse(readFileSync(file, "utf8")).provider["malbe-free"].models
      expect(models["kilo-auto/free"].limit).toEqual({ context: 256_000, output: 32_768 })
      expect(models["upstage/solar-mini-4-5-free"]).toEqual({
        name: "upstage/solar-mini-4-5-free",
        package: "aisdk:@ai-sdk/openai-compatible",
        limit: { context: 524_288, output: 131_072 },
      })
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      cleanup()
    }
  })
})

describe("resolveAnonymous", () => {
  test("prefers an explicit flag and falls back to the shipped starter for cached community entries", () => {
    const starter = [{ id: "malbe-free", anonymous: true }, { id: "graft-local" }]

    expect(resolveAnonymous({ id: "malbe-free", origin: "community" }, starter)).toBe(true)
    expect(resolveAnonymous({ id: "malbe-free", origin: "community", anonymous: false }, starter)).toBe(false)
    expect(resolveAnonymous({ id: "malbe-free", origin: "local" }, starter)).toBeUndefined()
    expect(resolveAnonymous({ id: "graft-local", origin: "community" }, starter)).toBeUndefined()
    expect(resolveAnonymous({ id: "unknown", origin: "community" }, starter)).toBeUndefined()
  })
})

describe("stripBom", () => {
  test("removes only a leading BOM", () => {
    expect(stripBom(BOM + "{}")).toBe("{}")
    expect(stripBom("{}" + BOM)).toBe("{}" + BOM)
  })
})
