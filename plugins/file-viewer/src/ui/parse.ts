import { Option, Schema } from 'effect'

/**
 * The viewer's pure readings of a file's text or bytes: a delimited table (quote-aware, RFC 4180), a JSON value as the
 * rows of a collapsible tree, a hex and ASCII dump, and the sizes and words the top bar shows. No DOM, so the tests read
 * them directly and the renderers stay drawing only.
 */

/** A table's delimiter: a tab for `.tsv` or `text/tab-separated-values`, else whichever of tab and comma the first line has more of. */
const delimiterOf = (options: { readonly name: string; readonly mediaType: string; readonly text: string }): ',' | '\t' => {
  if (/\.tsv$/iu.test(options.name) || options.mediaType.includes('tab-separated')) return '\t'
  const first = options.text.slice(0, options.text.indexOf('\n') === -1 ? undefined : options.text.indexOf('\n'))
  const tabs = first.split('\t').length
  const commas = first.split(',').length
  return tabs > commas ? '\t' : ','
}

/**
 * Rows of a delimited text: a quoted field keeps its delimiters, line breaks and doubled quotes (`""` is one `"`); CRLF and
 * LF both end a row; a last empty line adds no row.
 */
const parseDelimited = (text: string, delimiter: string): ReadonlyArray<ReadonlyArray<string>> => {
  const rows: Array<Array<string>> = []
  let row: Array<string> = []
  let field = ''
  let quoted = false
  let at = 0
  while (at < text.length) {
    const char = text[at] ?? ''
    if (quoted) {
      if (char === '"') {
        if (text[at + 1] === '"') {
          field += '"'
          at += 2
          continue
        }
        quoted = false
      } else field += char
      at += 1
      continue
    }
    if (char === '"' && field === '') quoted = true
    else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      if (char === '\r' && text[at + 1] === '\n') at += 1
    } else field += char
    at += 1
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** A text's table: the first row is the header; every row is padded to the widest. */
const tableOf = (options: { readonly name: string; readonly mediaType: string; readonly text: string }) => {
  const rows = parseDelimited(options.text, delimiterOf(options))
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0)
  const padded = rows.map(row => (row.length === width ? row : [...row, ...Array.from({ length: width - row.length }, () => '')]))
  return { header: padded[0] ?? [], rows: padded.slice(1) }
}

const numeric = /^\s*-?(?:\d+(?:[.,]\d+)?|\.\d+)(?:e[-+]?\d+)?\s*%?\s*$/iu

/** Rows sorted by one column: numbers as numbers, words in the reader's collation, empty cells last either way. */
const sortRows = (rows: ReadonlyArray<ReadonlyArray<string>>, sort: { readonly column: number; readonly descending: boolean } | undefined) => {
  if (sort === undefined) return rows
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  const cell = (row: ReadonlyArray<string>) => row[sort.column] ?? ''
  return rows.toSorted((left, right) => {
    const a = cell(left)
    const b = cell(right)
    if (a === '' || b === '') return a === b ? 0 : a === '' ? 1 : -1
    const order = numeric.test(a) && numeric.test(b) ? Number.parseFloat(a.replace(',', '.')) - Number.parseFloat(b.replace(',', '.')) : collator.compare(a, b)
    return sort.descending ? -order : order
  })
}

/** A sort as the URL spells it, `2:desc`; undefined for none or a column the table lacks. */
const readSort = (text: string, columns: number) => {
  const match = /^(\d+):(asc|desc)$/u.exec(text)
  const column = Number(match?.[1])
  return match === null || !(column < columns) ? undefined : { column, descending: match[2] === 'desc' }
}

/** The next sort a header press asks for: ascending, then descending, then none. */
const nextSort = (text: string, column: number) => (text === `${column}:asc` ? `${column}:desc` : text === `${column}:desc` ? '' : `${column}:asc`)

type Json = Schema.Json

/** One drawn row of a JSON tree: its path (`$.items[2].name`), depth, key, and either a leaf's text or a branch's size. */
export interface JsonRow {
  readonly path: string
  readonly depth: number
  readonly key: string
  readonly kind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
  /** A leaf's value as JSON writes it; a branch's `{…}` or `[…]` summary. */
  readonly text: string
  readonly size: number
  readonly open: boolean
}

const kindOf = (value: Json): JsonRow['kind'] => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  switch (typeof value) {
    case 'object':
      return 'object'
    case 'string':
      return 'string'
    case 'number':
      return 'number'
    default:
      return 'boolean'
  }
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** A JSON text's value, or undefined when it is not JSON. */
const parseJson = (text: string): { readonly value: Json } | undefined => Option.getOrUndefined(Option.map(decodeJson(text), value => ({ value })))

/** A branch's children with their keys: an array's indexes, an object's names. */
const entriesOf = (node: Json): ReadonlyArray<readonly [string, Json]> => {
  if (Array.isArray(node)) return node.map((child: Json, index: number) => [String(index), child] as const)
  if (typeof node === 'object' && node !== null) return Object.entries(node)
  return []
}

const isOpen = (options: {
  readonly path: string
  readonly depth: number
  readonly open: 'default' | 'all' | 'none'
  readonly flipped: ReadonlySet<string>
}) => {
  const base = options.open === 'all' ? true : options.open === 'none' ? options.depth === 0 : options.depth < 2
  return options.flipped.has(options.path) ? !base : base
}

/**
 * The rows a tree draws, depth first, a closed branch's children left out: at most `limit`, and whether more were left.
 * `open` is the baseline (the first two levels, all, or only the root) and `flipped` the paths a person toggled from it.
 */
const jsonRows = (value: Json, options: { readonly open: 'default' | 'all' | 'none'; readonly flipped: ReadonlyArray<string>; readonly limit: number }) => {
  const rows: Array<JsonRow> = []
  const flipped = new Set(options.flipped)
  let clipped = false
  const visit = (node: Json, path: string, key: string, depth: number) => {
    if (rows.length >= options.limit) {
      clipped = true
      return
    }
    const kind = kindOf(node)
    if (kind === 'array' || kind === 'object') {
      const entries = entriesOf(node)
      const open = isOpen({ path, depth, open: options.open, flipped })
      rows.push({ path, depth, key, kind, text: kind === 'array' ? `[${entries.length}]` : `{${entries.length}}`, size: entries.length, open })
      if (!open) return
      for (const [childKey, child] of entries) visit(child, kind === 'array' ? `${path}[${childKey}]` : `${path}.${childKey}`, childKey, depth + 1)
      return
    }
    rows.push({ path, depth, key, kind, text: JSON.stringify(node), size: 0, open: false })
  }
  visit(value, '$', '', 0)
  return { rows, clipped }
}

/** Base64 as bytes: what the binary view dumps. */
const bytesOf = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at)
  return bytes
}

/** `xxd`'s rows: the offset, sixteen bytes in hex (a gap after eight), and their printable ASCII, `.` for the rest. */
const hexRows = (bytes: Uint8Array, limit: number) =>
  Array.from({ length: Math.ceil(Math.min(bytes.length, limit) / 16) }, (_, row) => {
    const chunk = [...bytes.subarray(row * 16, Math.min(row * 16 + 16, limit))]
    const hex = chunk.map(byte => byte.toString(16).padStart(2, '0'))
    return {
      offset: (row * 16).toString(16).padStart(8, '0'),
      hex: [hex.slice(0, 8).join(' '), hex.slice(8).join(' ')].filter(half => half !== '').join('  '),
      ascii: chunk.map(byte => (byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.')).join(''),
    }
  })

/** A size as a person reads it: `812 B`, `14.2 KB`, `3.1 MB`. */
const sizeText = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** The lines of a text, a last empty line (a file's final newline) left out. */
const linesOf = (text: string) => {
  const lines = text.split(/\r?\n/u)
  return lines.length > 1 && lines.at(-1) === '' ? lines.slice(0, -1) : lines
}

/** The viewer's readings, one export as `Highlight` is. */
export class FileText {
  static readonly delimiterOf = delimiterOf
  static readonly parseDelimited = parseDelimited
  static readonly tableOf = tableOf
  static readonly sortRows = sortRows
  static readonly readSort = readSort
  static readonly nextSort = nextSort
  static readonly parseJson = parseJson
  static readonly jsonRows = jsonRows
  static readonly bytesOf = bytesOf
  static readonly hexRows = hexRows
  static readonly sizeText = sizeText
  static readonly linesOf = linesOf
}
