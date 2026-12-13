import { AssetDownloader } from "@moonshine-ai/moonshine-wasm"

/**
 * Progress-first model downloader, shared by the Moonshine STT and Kokoro
 * workers.
 *
 * The stock downloader awaits `cache.put(url, response.clone())` before it
 * reads a single byte for progress — the entire first model file transfers
 * in silence, the setup panel sits at 0%, and a slow or stalled CDN socket
 * plus the host's no-progress timeout turned that into kill-and-retry
 * forever. Read the body with progress first, then cache the assembled
 * bytes (a memory operation, no network phase).
 *
 * The deadline is a stall deadline, not a total one: abort only when no
 * chunk arrives for 30s. A total timeout aborts every large file on a slow
 * link no matter how steadily it progresses, so the retry restarted from
 * byte zero forever. Each file also gets one retry for transient failures
 * (network reset, stall, HTTP 5xx/429) before giving up.
 */
const STALL_MS = 60_000
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 1_000

class StallError extends Error {}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function retryable(error: unknown) {
  if (error instanceof HttpError) return error.status === 429 || error.status >= 500
  return true
}

const stallError = (file: string) => new StallError(`No data received for ${STALL_MS / 1000}s while downloading ${file}`)

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Report = (loaded: number, total: number | undefined) => void

async function downloadOnce(url: string, file: string, report: Report): Promise<ArrayBuffer> {
  const response = await fetchWithStall(url, file)
  if (!response.ok)
    throw new HttpError(response.status, `Failed to download ${url}: ${response.status} ${response.statusText}`)
  return readWithStall(response, file, report)
}

async function download(url: string, file: string, report: Report): Promise<ArrayBuffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url, file, report)
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !retryable(error)) throw error
      await delay(RETRY_DELAY_MS)
    }
  }
}

async function fetchWithStall(url: string, file: string): Promise<Response> {
  const controller = new AbortController()
  let stalled = false
  const timer = setTimeout(() => {
    stalled = true
    controller.abort()
  }, STALL_MS)
  try {
    return await fetch(url, { signal: controller.signal })
  } catch (error) {
    if (stalled) throw stallError(file)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function readWithStall(response: Response, file: string, report: Report): Promise<ArrayBuffer> {
  const total = Number(response.headers.get("content-length")) || undefined
  if (!response.body) {
    const buf = await response.arrayBuffer()
    report(buf.byteLength, total)
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stall = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(stallError(file)), STALL_MS)
    })
    let result: Awaited<ReturnType<typeof reader.read>>
    try {
      result = await Promise.race([reader.read(), stall])
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (result.done) break
    if (result.value) {
      chunks.push(result.value)
      loaded += result.value.byteLength
      report(loaded, total)
    }
  }
  const merged = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged.buffer
}

export class ProgressDownloader extends AssetDownloader {
  override async fetchFile(url: string): Promise<Uint8Array> {
    const self = this as unknown as {
      openCache(): Promise<Cache | undefined>
      reportProgress(loaded: number, total: number | undefined, file: string): void
      finishFile(bytes: number): void
    }
    const cache = await self.openCache()

    if (cache) {
      const hit = await cache.match(url)
      if (hit) {
        const buf = await hit.arrayBuffer()
        self.reportProgress(buf.byteLength, buf.byteLength, url.split(/[?#]/)[0]?.split("/").pop() ?? url)
        self.finishFile(buf.byteLength)
        return new Uint8Array(buf)
      }
    }

    const file = url.split(/[?#]/)[0]?.split("/").pop() ?? url
    const buf = await download(url, file, (loaded, total) => self.reportProgress(loaded, total, file))
    self.finishFile(buf.byteLength)

    // Cache only fully-read bytes: downloadManifest size-checks every file, so a
    // truncated entry would fail that check on every later attempt while cache
    // hits skip the network — a permanent mismatch loop.
    if (cache) {
      await cache.put(url, new Response(buf.slice(0))).catch(() => undefined)
    }

    return new Uint8Array(buf)
  }
}
