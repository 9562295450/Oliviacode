import { describe, expect, test } from "bun:test"
import { EDGE_CLIENT_TOKEN, secMsGecV2 } from "./edge-token"

// Vectors generated with the upstream Python reference (rany2/edge-tts drm.py,
// generate_sec_ms_gec_v2) — the token the current Edge endpoint accepts.
const VECTORS: Array<[number, string]> = [
  [1700000000, "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2"],
  [1700000100, "0919602B5750900A-EC9DD394F23CB5635CF62A0E8E24136DCD32B26D10C543B10082E482D7516397"],
  [1790000000, "D4216A7D3DE0C94F-91D741832FD084A110FDAD52BE2FFA569C6EA5F7D06A9429380A398738F4559A"],
  [1760000000.5, "6D50DDDB91812C33-DD68EFB01898B0750C9797D51A5FF93471DFDAE6888A1039D532CBDCCE54545D"],
]

describe("secMsGecV2", () => {
  test.each(VECTORS)("matches the Python reference at %s", (unixSeconds, expected) => {
    expect(secMsGecV2(unixSeconds, EDGE_CLIENT_TOKEN)).toBe(expected)
  })

  test("is stable inside a five-minute window and rolls at the boundary", () => {
    const base = 1700000100
    expect(secMsGecV2(base, EDGE_CLIENT_TOKEN)).toBe(secMsGecV2(base + 299, EDGE_CLIENT_TOKEN))
    expect(secMsGecV2(base, EDGE_CLIENT_TOKEN)).not.toBe(secMsGecV2(base + 300, EDGE_CLIENT_TOKEN))
  })

  test("format is CS64-SHA256 hex", () => {
    expect(secMsGecV2(1700000000, EDGE_CLIENT_TOKEN)).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/)
  })
})
