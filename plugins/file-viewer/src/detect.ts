import { imageSizeOf } from './image-size.ts'
import { isTextual, sniffMediaType } from './sniff.ts'
import { Effect } from 'effect'
import type { FileKind } from './contracts.ts'

/**
 * The sniffing detection builds on: the artifacts plugin's own (`sniff.ts`, `image-size.ts` are copies of it, since the
 * host does not lend that plugin's modules to a plugin outside notrecode), handed in so a test can swap it.
 */
export interface Sniffing {
  readonly sniffMediaType: typeof sniffMediaType
  readonly isTextual: typeof isTextual
  readonly imageSizeOf: typeof imageSizeOf
}

/**
 * What a file is, decided from its first bytes, its declared type and its name. The artifacts plugin's sniffer is the
 * base (a known signature beats a declared type or an extension, so a `.png` that is an executable never draws as a
 * picture); this module adds the formats a viewer draws and a model never needs (BMP, ICO, sound, QuickTime) and the
 * text formats told apart only by their name (TSV, Mermaid, the languages a code view highlights).
 */

/** The bytes detection looks at: enough for a JPEG frame header behind its EXIF block, and for the text check. */
const sniffBytes = 64 * 1024

const extensionOf = (name: string): string => {
  const base = name.slice(name.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

const baseNameOf = (name: string): string => name.slice(name.lastIndexOf('/') + 1).toLowerCase()

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0) =>
  bytes.length >= at + prefix.length && prefix.every((byte, index) => bytes[at + index] === byte)
const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length))

/** `BM`, zero reserved bytes and a known info header size: a text file that starts with `BM` stays text. */
const isBmp = (bytes: Uint8Array) =>
  ascii(bytes, 0, 2) === 'BM' &&
  bytes.length >= 26 &&
  [6, 7, 8, 9].every(at => bytes[at] === 0) &&
  [12, 40, 52, 56, 64, 108, 124].includes((bytes[14] ?? 0) | ((bytes[15] ?? 0) << 8))

/** The formats the artifacts sniffer leaves as `application/octet-stream` or calls a movie, by their own signature. */
const viewerSignature = (bytes: Uint8Array): string | undefined => {
  if (ascii(bytes, 4, 4) === 'ftyp') {
    const brand = ascii(bytes, 8, 4)
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4'
    if (brand === 'qt  ') return 'video/quicktime'
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE') return 'audio/wav'
  if (ascii(bytes, 0, 4) === 'OggS') return 'audio/ogg'
  if (ascii(bytes, 0, 4) === 'fLaC') return 'audio/flac'
  if (ascii(bytes, 0, 3) === 'ID3' || (bytes.length > 1 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0 && ((bytes[1] ?? 0) & 0x06) !== 0))
    return 'audio/mpeg'
  if (isBmp(bytes)) return 'image/bmp'
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00]) && bytes.length >= 6 && (bytes[4] ?? 0) + (bytes[5] ?? 0) > 0) return 'image/vnd.microsoft.icon'
  return undefined
}

/** Text formats the sniffer calls `text/plain`, named by their extension. */
const textTypes: ReadonlyMap<string, string> = new Map([
  ['md', 'text/markdown'],
  ['markdown', 'text/markdown'],
  ['mdx', 'text/markdown'],
  ['csv', 'text/csv'],
  ['tsv', 'text/tab-separated-values'],
  ['html', 'text/html'],
  ['htm', 'text/html'],
  ['json', 'application/json'],
  ['svg', 'image/svg+xml'],
  ['mmd', 'text/vnd.mermaid'],
  ['mermaid', 'text/vnd.mermaid'],
  ['xml', 'application/xml'],
  ['yaml', 'application/yaml'],
  ['yml', 'application/yaml'],
  ['toml', 'application/toml'],
])

/**
 * The media type of a file from its first bytes (`head`, up to `sniffBytes`), its declared type and its name. A viewer
 * signature (BMP, ICO, WAV…) is checked before the artifacts sniffer, whose answer then stands unless it only said
 * `text/plain`, where the name's extension refines it (`.tsv`, `.mmd`).
 */
const mediaTypeOf =
  ({ sniffMediaType }: Sniffing) =>
  (options: { readonly head: Uint8Array; readonly declared?: string | undefined; readonly name: string }): string => {
    const own = viewerSignature(options.head)
    if (own !== undefined) return own
    const sniffed = sniffMediaType({ bytes: options.head, declared: options.declared, name: options.name })
    if (sniffed !== 'text/plain') return sniffed
    return textTypes.get(extensionOf(options.name)) ?? sniffed
  }

/** The language a code view highlights a file as, from its extension (or its whole name: `Dockerfile`, `Makefile`). */
const languages: ReadonlyMap<string, string> = new Map([
  ['ts', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['tsx', 'tsx'],
  ['js', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['jsx', 'jsx'],
  ['py', 'python'],
  ['pyi', 'python'],
  ['rs', 'rust'],
  ['go', 'go'],
  ['java', 'java'],
  ['kt', 'kotlin'],
  ['kts', 'kotlin'],
  ['swift', 'swift'],
  ['c', 'c'],
  ['h', 'c'],
  ['cc', 'cpp'],
  ['cpp', 'cpp'],
  ['cxx', 'cpp'],
  ['hpp', 'cpp'],
  ['cs', 'csharp'],
  ['rb', 'ruby'],
  ['php', 'php'],
  ['sh', 'shell'],
  ['bash', 'shell'],
  ['zsh', 'shell'],
  ['fish', 'fish'],
  ['ps1', 'powershell'],
  ['lua', 'lua'],
  ['sql', 'sql'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['toml', 'toml'],
  ['ini', 'ini'],
  ['xml', 'xml'],
  ['css', 'css'],
  ['scss', 'scss'],
  ['less', 'less'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['nix', 'nix'],
  ['zig', 'zig'],
  ['ex', 'elixir'],
  ['exs', 'elixir'],
  ['erl', 'erlang'],
  ['hs', 'haskell'],
  ['ml', 'ocaml'],
  ['scala', 'scala'],
  ['clj', 'clojure'],
  ['dart', 'dart'],
  ['r', 'r'],
  ['jl', 'julia'],
  ['pl', 'perl'],
  ['graphql', 'graphql'],
  ['gql', 'graphql'],
  ['proto', 'protobuf'],
  ['tf', 'hcl'],
  ['hcl', 'hcl'],
  ['diff', 'diff'],
  ['patch', 'diff'],
  // JSON with comments or trailing commas does not parse as JSON, so it reads as code rather than as a tree.
  ['jsonc', 'jsonc'],
  ['json5', 'json5'],
  ['jsonl', 'json'],
  ['ndjson', 'json'],
])

const namedLanguages: ReadonlyMap<string, string> = new Map([
  ['dockerfile', 'dockerfile'],
  ['containerfile', 'dockerfile'],
  ['makefile', 'makefile'],
  ['justfile', 'just'],
])

interface Detected {
  readonly kind: FileKind
  readonly language: string | null
}

/**
 * How the viewer draws a file of this media type and name. Decided by the media type first (a picture, a PDF, a sound),
 * then, for text, by the name: Markdown, CSV/TSV, JSON, HTML, Mermaid and SVG have their own renderers, a known
 * programming language is `code` with its language (YAML and TOML included: a highlighted view, not a tree), and other
 * text is `text`. Bytes nothing draws are `binary`.
 */
const detect =
  ({ isTextual }: Sniffing) =>
  (options: { readonly mediaType: string; readonly name: string }): Detected => {
    const mediaType = options.mediaType.toLowerCase()
    const extension = extensionOf(options.name)
    const plain = (kind: FileKind): Detected => ({ kind, language: null })
    if (mediaType === 'image/svg+xml') return plain('svg')
    if (mediaType.startsWith('image/')) return plain('image')
    if (mediaType.startsWith('video/')) return plain('video')
    if (mediaType.startsWith('audio/')) return plain('audio')
    if (mediaType === 'application/pdf') return plain('pdf')
    if (mediaType === 'text/vnd.mermaid') return plain('mermaid')
    if (!isTextual(mediaType)) return plain('binary')
    if (mediaType === 'text/markdown') return plain('markdown')
    if (mediaType === 'text/html') return plain('html')
    if (mediaType === 'text/csv' || mediaType === 'text/tab-separated-values') return plain('csv')
    if (mediaType === 'application/json' && extension !== 'jsonc' && extension !== 'json5') return plain('json')
    const language = languages.get(extension) ?? namedLanguages.get(baseNameOf(options.name))
    if (language !== undefined) return { kind: 'code', language }
    return plain('text')
  }

const uint16le = (bytes: Uint8Array, at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
const int32le = (bytes: Uint8Array, at: number) => uint16le(bytes, at) | (uint16le(bytes, at + 2) << 16)
const uint32be = (bytes: Uint8Array, at: number) =>
  ((bytes[at] ?? 0) * 0x1000000 + (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0))) >>> 0

/** BMP: width and height (bottom-up when negative) in the info header. */
const bmpSize = (bytes: Uint8Array) => (isBmp(bytes) ? { width: Math.abs(int32le(bytes, 18)), height: Math.abs(int32le(bytes, 22)) } : undefined)

/** ICO: the first image's size, where 0 means 256. */
const icoSize = (bytes: Uint8Array) =>
  startsWith(bytes, [0x00, 0x00, 0x01, 0x00]) && bytes.length >= 8
    ? { width: bytes[6] === 0 ? 256 : (bytes[6] ?? 0), height: bytes[7] === 0 ? 256 : (bytes[7] ?? 0) }
    : undefined

/** AVIF / HEIF: the first `ispe` (image spatial extents) property: version and flags, then width and height. */
const ispeSize = (bytes: Uint8Array) => {
  for (let at = 0; at + 16 <= bytes.length; at++)
    if (bytes[at] === 0x69 && ascii(bytes, at, 4) === 'ispe') return { width: uint32be(bytes, at + 8), height: uint32be(bytes, at + 12) }
  return undefined
}

/** An SVG's own size: its root `width`/`height` in pixels, else its `viewBox`. */
const svgSize = (text: string) => {
  const root = /<svg\b[^>]*>/iu.exec(text)?.[0]
  if (root === undefined) return undefined
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, 'iu').exec(root)?.[1]
  const width = attribute('width')
  const height = attribute('height')
  if (width !== undefined && height !== undefined) return { width: Math.round(Number(width)), height: Math.round(Number(height)) }
  const box = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/iu.exec(root)
  return box === null ? undefined : { width: Math.round(Number(box[1])), height: Math.round(Number(box[2])) }
}

/** A picture's pixel size from its first bytes, without decoding it; `undefined` when the header says none. */
const pixelSizeOf =
  ({ imageSizeOf }: Sniffing) =>
  (options: { readonly head: Uint8Array; readonly mediaType: string }): { readonly width: number; readonly height: number } | undefined => {
    if (options.mediaType === 'image/svg+xml') return svgSize(new TextDecoder().decode(options.head.subarray(0, 4096)))
    if (!options.mediaType.startsWith('image/')) return undefined
    const size = imageSizeOf(options.head) ?? bmpSize(options.head) ?? icoSize(options.head) ?? ispeSize(options.head)
    return size !== undefined && size.width > 0 && size.height > 0 ? size : undefined
  }

/** File detection: the media type, the kind and language, and the pixel size of a file from its first bytes and name. */
export class Detect {
  /** How many leading bytes detection reads. */
  static readonly sniffBytes = sniffBytes
  /** Detection over the artifacts plugin's sniffing. */
  static readonly make = (sniffing: Sniffing) => ({
    mediaTypeOf: mediaTypeOf(sniffing),
    kindOf: detect(sniffing),
    pixelSizeOf: pixelSizeOf(sniffing),
  })
  /** Detection over the copied sniffing. */
  static readonly load = Effect.sync(() => Detect.make({ sniffMediaType, isTextual, imageSizeOf }))
}
