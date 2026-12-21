// Copied from notrecode's artifacts plugin (plugins/artifacts/src/image-size.ts): the host lends a plugin outside notrecode
// no module of that plugin. Keep in step with it.
/** Pixel size of an image, read from its header: no decoding, so it costs the first bytes only. */
export interface ImageSize {
  readonly width: number
  readonly height: number
}

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0) => prefix.every((byte, index) => bytes[at + index] === byte)
const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length))
const uint16be = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)
const uint16le = (bytes: Uint8Array, at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
const uint24le = (bytes: Uint8Array, at: number) => uint16le(bytes, at) | ((bytes[at + 2] ?? 0) << 16)
const uint32be = (bytes: Uint8Array, at: number) => uint16be(bytes, at) * 65_536 + uint16be(bytes, at + 2)

const png = (bytes: Uint8Array): ImageSize | undefined =>
  startsWith(bytes, [0x89, 0x50, 0x4e, 0x47]) && ascii(bytes, 12, 4) === 'IHDR' ? { width: uint32be(bytes, 16), height: uint32be(bytes, 20) } : undefined

const gif = (bytes: Uint8Array): ImageSize | undefined =>
  ascii(bytes, 0, 4) === 'GIF8' ? { width: uint16le(bytes, 6), height: uint16le(bytes, 8) } : undefined

const webp = (bytes: Uint8Array): ImageSize | undefined => {
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return undefined
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8 ') return { width: uint16le(bytes, 26) & 0x3fff, height: uint16le(bytes, 28) & 0x3fff }
  if (chunk === 'VP8L') {
    const bits = (bytes[21] ?? 0) | ((bytes[22] ?? 0) << 8) | ((bytes[23] ?? 0) << 16) | ((bytes[24] ?? 0) << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') return { width: uint24le(bytes, 24) + 1, height: uint24le(bytes, 27) + 1 }
  return undefined
}

/** Start-of-frame markers: C0–CF except DHT (C4), JPG (C8) and DAC (CC). */
const isStartOfFrame = (marker: number) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc

const jpeg = (bytes: Uint8Array): ImageSize | undefined => {
  if (!startsWith(bytes, [0xff, 0xd8])) return undefined
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1] ?? 0
    if (isStartOfFrame(marker)) return { width: uint16be(bytes, at + 7), height: uint16be(bytes, at + 5) }
    at += 2 + uint16be(bytes, at + 2)
  }
  return undefined
}

/** The size a PNG, GIF, WebP or JPEG header declares; `undefined` for other bytes or a header past `bytes`. */
export const imageSizeOf = (bytes: Uint8Array): ImageSize | undefined => png(bytes) ?? gif(bytes) ?? webp(bytes) ?? jpeg(bytes)
