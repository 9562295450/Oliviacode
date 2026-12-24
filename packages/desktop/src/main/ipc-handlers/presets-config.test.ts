import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  migrateEngineConfig,
  migrateProviderPackages,
  stripBom,
  writeCustomProvider,
  writePreset,
  writeProviderBaseURL,
} from "./presets-config"

const BOM = "\uFEFF"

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
      expect(config.provider["malbe-free"].package).toBe("@opencode/ai/providers/openai-compatible")
      expect(config.provider["malbe-free"].models["upstage/solar-mini-4-5-free"].package).toBe(
        "@opencode/ai/providers/openai-compatible",
      )
      expect(config.provider["old-custom"].package).toBe("@opencode/ai/providers/openai-compatible")
      expect(config.provider.native.package).toBe("@opencode/ai/providers/openai-compatible")
      expect(config.provider["native-npm"].package).toBeUndefined()
      expect(config.provider["no-url"].package).toBe("@opencode/ai/providers/openai-compatible")

      const before = readFileSync(file, "utf8")
      expect(migrateProviderPackages(file)).toEqual({ ok: true, path: file })
      expect(readFileSync(file, "utf8")).toBe(before)
    } finally {
      cleanup()
    }
  })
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
      expect(config.provider["free-600m-provider"].package).toBe("@opencode/ai/providers/openai-compatible")
      expect(config.provider["free-600m-provider"].models["gemini-4-neon"].package).toBe(
        "@opencode/ai/providers/openai-compatible",
      )
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      cleanup()
    }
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
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: "https://example.test/v1" },
        models: { m1: { name: "m1" }, m2: { name: "m2" } },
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
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: "https://api.demonroute.com/v1" },
        models: { m1: { name: "m1" }, m2: { name: "m2" } },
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
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: "https://ai-gateway.kilo.ai/api/v1" },
        models: {
          "upstage/solar-mini-4-5-free": { name: "upstage/solar-mini-4-5-free" },
          "kilo-auto/free": { name: "kilo-auto/free" },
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
})

describe("stripBom", () => {
  test("removes only a leading BOM", () => {
    expect(stripBom(BOM + "{}")).toBe("{}")
    expect(stripBom("{}" + BOM)).toBe("{}" + BOM)
  })
})
