import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseEnvText } from "../src/env"
import { verifySponsorManifest } from "../src/manifest"
import type { SignedSponsorManifest } from "../src/types"

const cliPath = resolve(import.meta.dir, "../src/cli.ts")
const tempDirs: string[] = []
const dataDir = mkdtempSync(join(tmpdir(), "graft-cli-"))
tempDirs.push(dataDir)

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.startsWith("GRAFT_")) continue
    env[key] = value
  }
  return { ...env, ...extra }
}

function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "run", cliPath, ...args, "--data-dir", dataDir],
    cwd: dataDir,
    env: cleanEnv(extraEnv),
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

function cliJson<T>(args: string[]): T {
  const result = cli([...args, "--json"])
  if (result.code !== 0) throw new Error(`cli ${args.join(" ")} failed: ${result.stderr}`)
  return JSON.parse(result.stdout) as T
}

describe("graft CLI", () => {
  test("help and version", () => {
    const help = cli(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("Usage:")
    expect(help.stdout).toContain("zero-card")
    const version = cli(["--version"])
    expect(version.code).toBe(0)
    expect(version.stdout.trim()).toBe("graft 0.1.0")
  })

  test("init writes graft.env with tokens and a signing key", () => {
    const init = cliJson<{
      ok: boolean
      dataDir: string
      envPath: string
      adminToken: string
      gatewayToken: string
      keyId: string
      publicKeySpkiBase64: string
    }>(["init"])
    expect(init.ok).toBe(true)
    expect(init.dataDir).toBe(dataDir)
    expect(init.adminToken).toStartWith("graft_")
    expect(init.gatewayToken).toStartWith("graft_")
    expect(init.adminToken).not.toBe(init.gatewayToken)
    expect(init.keyId).toMatch(/^ed25519-/)
    expect(existsSync(init.envPath)).toBe(true)
    const envText = readFileSync(init.envPath, "utf8")
    expect(envText).toContain(`GRAFT_ADMIN_TOKEN=${init.adminToken}`)
    expect(envText).toContain("GRAFT_PORT=8787")
    expect(parseEnvText(envText).GRAFT_DATA_DIR).toBe(dataDir)

    // Re-running init keeps tokens and keys.
    const second = cliJson<{ adminToken: string; gatewayToken: string; keyId: string }>(["init"])
    expect(second.adminToken).toBe(init.adminToken)
    expect(second.gatewayToken).toBe(init.gatewayToken)
    expect(second.keyId).toBe(init.keyId)

    const status = cliJson<{ tokens: Record<string, string>; keyId: string; counts: { organs: number } }>(["status"])
    expect(status.tokens).toEqual({ admin: "set", gateway: "set" })
    expect(status.keyId).toBe(init.keyId)
    expect(status.counts.organs).toBe(0)

    const key = cliJson<{ keyId: string; algorithm: string; publicKeySpkiBase64: string }>(["key", "public"])
    expect(key.keyId).toBe(init.keyId)
    expect(key.algorithm).toBe("ed25519")
    expect(key.publicKeySpkiBase64).toBe(init.publicKeySpkiBase64)

    const forced = cliJson<{ adminToken: string }>(["init", "--force"])
    expect(forced.adminToken).not.toBe(init.adminToken)
    const back = cliJson<{ adminToken: string; gatewayToken: string; keyId: string }>(["init", "--force"])
    expect(back.adminToken).not.toBe(forced.adminToken)
    // Keys persist across token rotation.
    expect(back.keyId).toBe(init.keyId)
  })

  test("organ add, list, toggle, reset and remove", () => {
    const added = cliJson<{ organ: { id: string; kind: string; models: string[]; priority: number } }>([
      "organ",
      "add",
      "mock-a",
      "--kind",
      "mock",
      "--models",
      "mock-1,mock-2",
      "--priority",
      "3",
      "--limit-requests",
      "5",
      "--limit-tokens",
      "1000",
    ])
    expect(added.organ.id).toBe("mock-a")
    expect(added.organ.models).toEqual(["mock-1", "mock-2"])
    expect(added.organ.priority).toBe(3)

    const real = cli([
      "organ",
      "add",
      "relay",
      "--kind",
      "openai-compatible",
      "--base-url",
      "https://relay.example/v1",
      "--api-key",
      "sk-cli",
      "--models",
      "m1",
      "--model-map",
      "fast=m1",
      "--default-model",
      "m1",
    ])
    expect(real.code).toBe(0)

    const list = cliJson<{ organs: Array<{ organ: { id: string; kind: string; modelMap: Record<string, string> } }> }>([
      "organ",
      "list",
    ])
    expect(list.organs.map((row) => row.organ.id).sort()).toEqual(["mock-a", "relay"])
    expect(list.organs.find((row) => row.organ.id === "relay")!.organ.modelMap).toEqual({ fast: "m1" })

    expect(cli(["organ", "disable", "mock-a"]).code).toBe(0)
    expect(
      cliJson<{ organs: Array<{ organ: { id: string; enabled: boolean } }> }>(["organ", "list"]).organs.find(
        (row) => row.organ.id === "mock-a",
      )!.organ.enabled,
    ).toBe(false)
    expect(cli(["organ", "enable", "mock-a"]).code).toBe(0)
    const reset = cliJson<{ ok: boolean; bucket: { usedRequests: number } }>(["organ", "reset-bucket", "mock-a"])
    expect(reset.ok).toBe(true)
    expect(reset.bucket.usedRequests).toBe(0)

    const removed = cliJson<{ ok: boolean }>(["organ", "remove", "relay"])
    expect(removed.ok).toBe(true)
    expect(cli(["organ", "remove", "relay"]).code).toBe(1)
    expect(cli(["organ", "add"]).code).toBe(1)
    expect(cli(["organ", "add", "bad", "--kind", "openai-compatible"]).stderr).toContain("graft:")
    expect(cli(["organ", "add", "x", "--kind", "mock", "--priority", "abc"]).stderr).toContain("number")
  })

  test("sponsor add, manifest, list, toggles and removal", () => {
    const added = cliJson<{ ok: boolean; sponsor: { id: string; active: boolean } }>([
      "sponsor",
      "add",
      "acme",
      "--slot",
      "sidebar",
      "--title",
      "Acme Dev Tools",
      "--body",
      "Fast builds",
      "--click-url",
      "https://acme.example/",
      "--weight",
      "2",
      "--ends-at",
      "2030-01-01T00:00:00Z",
    ])
    expect(added.ok).toBe(true)
    expect(added.sponsor.active).toBe(true)

    const manifest = cliJson<{
      manifest: SignedSponsorManifest
      publicKeySpkiBase64: string
      keyId: string
    }>(["manifest"])
    expect(verifySponsorManifest(manifest.manifest, manifest.publicKeySpkiBase64)).toBe(true)
    expect(manifest.manifest.keyId).toBe(manifest.keyId)
    expect(manifest.manifest.payload.slots.sidebar.map((s) => s.id)).toEqual(["acme"])

    const list = cliJson<{ sponsors: Array<{ id: string; active: boolean }> }>(["sponsor", "list"])
    expect(list.sponsors.map((s) => s.id)).toEqual(["acme"])
    expect(cli(["sponsor", "disable", "acme"]).code).toBe(0)
    expect(cliJson<{ sponsors: Array<{ active: boolean }> }>(["sponsor", "list"]).sponsors[0].active).toBe(false)
    expect(cli(["sponsor", "enable", "acme"]).code).toBe(0)
    const emptyManifest = (() => {
      expect(cli(["sponsor", "disable", "acme"]).code).toBe(0)
      return cliJson<{ manifest: SignedSponsorManifest }>(["manifest"])
    })()
    expect(emptyManifest.manifest.payload.slots).toEqual({})
    expect(cli(["sponsor", "enable", "acme"]).code).toBe(0)

    expect(cli(["sponsor", "add", "bad", "--slot", "sidebar"]).code).toBe(1)
    expect(cli(["sponsor", "remove", "acme"]).code).toBe(0)
    expect(cli(["sponsor", "remove", "acme"]).code).toBe(1)
  })

  test("tick, backup, registration and error handling", () => {
    const tick = cliJson<{
      rolledBuckets: number
      backupPath: string | null
      errors: string[]
    }>(["tick"])
    expect(tick.rolledBuckets).toBe(0)
    expect(tick.backupPath).not.toBeNull()
    expect(existsSync(tick.backupPath!)).toBe(true)
    expect(tick.errors).toEqual([])

    const again = cliJson<{ backupPath: string | null }>(["tick"])
    expect(again.backupPath).toBeNull()

    const manual = join(dataDir, "manual-backup.sqlite")
    const backup = cliJson<{ ok: boolean; path: string }>(["backup", "--out", manual])
    expect(backup.ok).toBe(true)
    expect(backup.path).toBe(manual)
    expect(existsSync(manual)).toBe(true)

    const registration = cliJson<{
      items: Array<{ id: string; status: string }>
      zeroCardSpine: string
    }>(["registration"])
    expect(registration.zeroCardSpine).toContain("Oracle skipped")
    expect(registration.items.find((i) => i.id === "oracle")!.status).toBe("skipped")
    expect(registration.items.find((i) => i.id === "local-spine")!.status).toBe("configured")

    const unknown = cli(["definitely-not-a-command"])
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain("unknown command")
    const badOrgan = cli(["organ", "explode"])
    expect(badOrgan.code).toBe(1)
    expect(badOrgan.stderr).toContain("unknown organ subcommand")
  })
})
