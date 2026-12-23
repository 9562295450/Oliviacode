// Local-only sponsor visibility toggle. Stored in localStorage, never synced,
// never reported. Default: sponsor cards visible.

import { createSignal } from "solid-js"

export const SPONSOR_HIDDEN_STORAGE_KEY = "oliviacode.sponsors.hidden"

function localStorageOrNull(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage
  } catch {
    return null
  }
}

export function readSponsorsHidden(): boolean {
  const storage = localStorageOrNull()
  if (!storage) return false
  try {
    return storage.getItem(SPONSOR_HIDDEN_STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

const [hidden, setHidden] = createSignal(readSponsorsHidden())

export const sponsorsHidden = hidden

export function setSponsorsHidden(value: boolean): void {
  const next = Boolean(value)
  const storage = localStorageOrNull()
  if (storage) {
    try {
      if (next) storage.setItem(SPONSOR_HIDDEN_STORAGE_KEY, "1")
      else storage.removeItem(SPONSOR_HIDDEN_STORAGE_KEY)
    } catch {
      // Storage can be unavailable or full; the in-memory toggle still applies this session.
    }
  }
  setHidden(next)
}

export function refreshSponsorsHidden(): void {
  setHidden(readSponsorsHidden())
}
