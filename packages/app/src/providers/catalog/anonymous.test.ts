import { expect, test } from "bun:test"
import { anonymousProviderIDs, isAnonymousPreset, resolveAnonymousPreset } from "./anonymous"

const starterAnonymous = { id: "malbe-free", provider: "malbe-free", anonymous: true }

test("an explicit anonymous flag wins over the starter fallback", () => {
  expect(resolveAnonymousPreset({ id: "malbe-free", origin: "community", anonymous: false }, [starterAnonymous])).toBe(
    false,
  )
  expect(resolveAnonymousPreset({ id: "other", origin: "starter", anonymous: true }, [starterAnonymous])).toBe(true)
})

test("only a cached community entry falls back to the shipped starter flag", () => {
  expect(resolveAnonymousPreset({ id: "malbe-free", origin: "community" }, [starterAnonymous])).toBe(true)
  expect(resolveAnonymousPreset({ id: "malbe-free", origin: "local" }, [starterAnonymous])).toBeUndefined()
  expect(resolveAnonymousPreset({ id: "malbe-free", origin: "starter" }, [starterAnonymous])).toBeUndefined()
  expect(resolveAnonymousPreset({ id: "missing", origin: "community" }, [starterAnonymous])).toBeUndefined()
})

test("anonymous provider ids union installed entries and anonymous starter entries", () => {
  const ids = anonymousProviderIDs(
    [
      { id: "malbe-free", provider: "malbe-free", origin: "community" },
      { id: "local-free", provider: "local-free", origin: "local", anonymous: true },
      { id: "graft-local", provider: "graft-local", origin: "starter", anonymous: false },
    ],
    [starterAnonymous, { id: "opencode", provider: "opencode", anonymous: false }],
  )

  expect([...ids].toSorted()).toEqual(["local-free", "malbe-free"])
})

test("isAnonymousPreset folds the resolver to a boolean", () => {
  expect(isAnonymousPreset({ id: "malbe-free", origin: "community" }, [starterAnonymous])).toBe(true)
  expect(isAnonymousPreset({ id: "graft-local", origin: "local" }, [starterAnonymous])).toBe(false)
})
