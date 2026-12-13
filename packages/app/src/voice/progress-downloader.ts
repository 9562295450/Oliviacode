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
 * bytes (a memory operation, no network phase), and give every fetch a
 * stall deadline so a wedged socket fails fast into the retry path.
 */
export class ProgressDownloader extends AssetDownloader {
  override async fetchFile(url: string): Promise<Uint8Array> {
    const self = this as unknown as {
      openCache(): Promise<Cache | undefined>
      readWithProgress(response: Response, file: string): Promise<ArrayBuffer>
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

    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`)

    const file = url.split(/[?#]/)[0]?.split("/").pop() ?? url
    const buf = await self.readWithProgress(response, file)
    self.finishFile(buf.byteLength)

    if (cache) {
      await cache.put(url, new Response(buf.slice(0))).catch(() => undefined)
    }

    return new Uint8Array(buf)
  }
}
