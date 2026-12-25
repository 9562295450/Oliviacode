import type { PresetInfo } from "@/runtime/platform/platform"

type AnonymousAddon = Pick<PresetInfo, "id" | "origin" | "anonymous">
type AnonymousStarter = Pick<PresetInfo, "id" | "anonymous">

/**
 * Mirrors the desktop backend's resolver: an explicit flag wins, and a cached community entry
 * from an older build falls back to the shipped starter with the same id. Other origins do not
 * guess, so a local or starter entry without the flag is never treated as anonymous.
 */
export function resolveAnonymousPreset(
  addon: AnonymousAddon,
  starter: readonly AnonymousStarter[],
): boolean | undefined {
  if (addon.anonymous !== undefined) return addon.anonymous
  if (addon.origin !== "community") return undefined
  return starter.find((item) => item.id === addon.id)?.anonymous
}

/** Provider ids that are anonymous, including starter entries and cached entries missing the flag. */
export function anonymousProviderIDs(
  installed: readonly (AnonymousAddon & Pick<PresetInfo, "provider">)[],
  starter: readonly (AnonymousStarter & Pick<PresetInfo, "provider">)[],
): Set<string> {
  const ids = new Set<string>()

  for (const item of installed) {
    if (resolveAnonymousPreset(item, starter) === true) ids.add(item.provider)
  }

  for (const item of starter) {
    if (item.anonymous === true) ids.add(item.provider)
  }

  return ids
}

export function isAnonymousPreset(
  addon: AnonymousAddon,
  starter: readonly AnonymousStarter[],
): boolean {
  return resolveAnonymousPreset(addon, starter) === true
}
