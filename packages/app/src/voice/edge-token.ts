/**
 * Sec-MS-GEC v2 token for the Edge speech endpoint, ported from the public
 * reference implementation (rany2/edge-tts `drm.py`, PR #492): Microsoft
 * replaced the plain SHA-256 token in Oct 2026 with a custom SHA-256 (hidden
 * 57-byte prefix folded into the initial state) plus a CS64 checksum half,
 * formatted "<16 hex>-<64 hex>". The v1 token now draws HTTP 403. The
 * constants and round structure below are that algorithm's, verified
 * byte-for-byte against the Python reference on fixed timestamps.
 */

export const EDGE_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"

/** Current-time v2 token. */
export function secMsGec(): string {
  return secMsGecV2(Date.now() / 1000, EDGE_CLIENT_TOKEN)
}

const INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
const STATE_ATTRS = [0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x4bd35ab, 0xfeb0a7e4, 0x3effbd2]
const SCHEDULE = [0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0xcfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6, 0xf0c31573, 0x7058ce4e, 0x7188e606, 0xe5ab33, 0xd258b060, 0x72766564]
const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0xfc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x6ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]
const BLOCK_K = K.map((v, i) => (i === 14 ? 0xc9dc06a7 : v))
const COEF = [[0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038], [0xc89c5933, 0xb328cbdf], [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c], [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb], [0x6064cf3, 0xfa51a3da], [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61], [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167]]
const CS64_FACTOR = 0x82893933
const CS64_ADJ0 = 0xf2f90b1a
const CS64_ADJ1 = 0xb1a0000
const SIGMA1_ADJ = 0x000b92c0
const SIGMA0_ADJ = 0x059c0b80

const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0
const sigma0 = (x: number) => (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0
const sigma1 = (x: number) => (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0
const bigSigma0 = (x: number) => (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22)) >>> 0
const bigSigma1 = (x: number) => (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25)) >>> 0
const rol16 = (v: number) => (((v << 16) | (v >>> 16)) >>> 0)

function expand(words: number[], start: number) {
  for (let i = start; i < 64; i++)
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0
}

function rounds(state: readonly number[], words: readonly number[], firstRound: number, constants: readonly number[]) {
  let [a, b, c, d, e, f, g, h] = state
  for (let i = firstRound; i < 64; i++) {
    const t1 = (h + bigSigma1(e) + (((e & f) ^ (~e & g)) >>> 0) + constants[i] + words[i]) >>> 0
    const t2 = (bigSigma0(a) + (((a & b) ^ (a & c) ^ (b & c)) >>> 0)) >>> 0
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
  }
  return [a, b, c, d, e, f, g, h]
}

function shaInit(data: Uint8Array) {
  const words = new Array(64).fill(0)
  for (let i = 0; i < 14; i++) words[i] = SCHEDULE[i]
  words[14] = ((data[0] << 16) | (data[1] << 8) | data[2]) >>> 0
  words[15] = ((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0
  for (let i = 16; i < 30; i++) {
    let v = SCHEDULE[i - 16]
    if (i - 2 >= 14) v += i === 16 ? ((sigma1(words[i - 2]) ^ SIGMA1_ADJ) >>> 0) : sigma1(words[i - 2])
    if (i - 7 >= 14) v += words[i - 7]
    if (i - 15 >= 14) v += i === 29 ? ((sigma0(words[i - 15]) ^ SIGMA0_ADJ) >>> 0) : sigma0(words[i - 15])
    words[i] = v >>> 0
  }
  words[30] = (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + 0xc9dc06a7 - K[14]) >>> 0
  expand(words, 31)
  const working = rounds(STATE_ATTRS, words, 14, BLOCK_K)
  return INITIAL.map((v, i) => (v + working[i]) >>> 0)
}

function shaDigest(data: Uint8Array) {
  const length = 57 + data.length
  const tail = Math.floor(((55 - length) % 64 + 64) % 64)
  const padded = new Uint8Array(data.length - 7 + 1 + tail + 8)
  padded.set(data.subarray(7), 0)
  padded[data.length - 7] = 0x80
  new DataView(padded.buffer, padded.byteOffset, padded.byteLength).setBigUint64(padded.length - 8, BigInt(length * 8), false)
  let state = shaInit(data.subarray(0, 7))
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength)
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = Array.from({ length: 16 }, (_, i) => view.getUint32(offset + i * 4, false))
    expand(words, 16)
    const working = rounds(state, words, 0, K)
    state = state.map((v, i) => (v + working[i]) >>> 0)
  }
  const out = new Uint8Array(32)
  const ov = new DataView(out.buffer)
  state.forEach((v, i) => ov.setUint32(i * 4, v, false))
  return out
}

function wordsLe4Even(data: Uint8Array) {
  const padded = new Uint8Array(Math.ceil(data.length / 4) * 4)
  padded.set(data)
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength)
  const words = Array.from({ length: padded.length / 4 }, (_, i) => view.getUint32(i * 4, true))
  if (words.length % 2) words.push(0)
  return words
}

function cs64Digest(data: Uint8Array, digest: Uint8Array) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
  const keyA = (dv.getUint32(0, true) | 1) >>> 0
  const keyB = (dv.getUint32(4, true) | 1) >>> 0
  const factors = [Math.imul(keyA, CS64_FACTOR) >>> 0, Math.imul(keyB, CS64_FACTOR) >>> 0]
  const terms = COEF.map(([coef], i) => Math.imul(coef, factors[i % 2]) >>> 0)
  const offsets = COEF.map(([, offset]) => offset)
  const prefixed = new Uint8Array(data.length + 1)
  prefixed.set(data, 1)
  wordsLe4Even(prefixed).forEach((word, index) => {
    let term = Math.imul(word, index % 2 === 0 ? keyA : keyB) >>> 0
    let offset = Math.imul(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0
    if (index === 0) {
      term = (term + Math.imul(CS64_ADJ0, factors[0])) >>> 0
      offset = (offset + CS64_ADJ1) >>> 0
    }
    terms.push(term); offsets.push(offset)
  })
  let swapAcc = 0, swapLast = 0, state = 0, acc = 0
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i], y = terms[i + 1]
    let t = rol16((offsets[i] + x) >>> 0)
    let q = Math.imul(t, 0x76f50f34) >>> 0
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0
    t = rol16((offsets[i + 1] + y) >>> 0)
    q = Math.imul(t, 0x1881ce3c) >>> 0
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0
    swapAcc = (swapAcc + swapLast) >>> 0
    state = (Math.imul(state, keyA) + x) >>> 0
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0
    acc = (acc + state) >>> 0
    t = (Math.imul(state, keyB) + y) >>> 0
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0
    acc = (acc + state) >>> 0
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0]
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()

export function secMsGecV2(unixSeconds: number, token: string) {
  let ticks = unixSeconds + 11644473600
  ticks -= ticks % 300
  ticks *= 1e7
  const data = new TextEncoder().encode(`${BigInt(Math.round(ticks)).toString()}${token}`)
  const digest = shaDigest(data)
  const [w0, w1] = cs64Digest(data, digest)
  const tail = new Uint8Array(8)
  const tv = new DataView(tail.buffer)
  tv.setUint32(0, w0, true); tv.setUint32(4, w1, true)
  return `${hex(tail)}-${hex(digest)}`
}
