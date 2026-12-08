import { Effect, Schema } from 'effect'

/**
 * What a sliced `.gcode.3mf` says about itself, read from two of its entries: `Metadata/slice_info.config` (each plate
 * and the filaments it uses, with their Bambu filament id, material, colour and grams) and
 * `Metadata/project_settings.config` (the printer model it was sliced for, and the project's filament list). The
 * G-code itself is never inflated: only the central directory and those two entries are read.
 *
 * A second ZIP reader beside print3d's (`plugins/print3d/src/mesh.ts`): the two plugins must work without each other,
 * and neither exports one; plans/31 records folding both into a shared package.
 */

interface SlicedFilament {
  /** 1-based, as the file numbers its filaments. */
  readonly id: number
  readonly filamentId: string | null
  readonly material: string | null
  readonly colour: string | null
  readonly grams: number | null
}

interface SlicedPlate {
  readonly index: number
  readonly filaments: ReadonlyArray<SlicedFilament>
  readonly seconds: number | null
  readonly grams: number | null
}

export interface SlicedFile {
  /** `Bambu Lab X1 Carbon`, or null when the file does not say. */
  readonly printerModel: string | null
  readonly machinePreset: string | null
  /** How many filaments the project defines, used or not: the length `ams_mapping` must have. */
  readonly projectFilaments: number
  readonly plates: ReadonlyArray<SlicedPlate>
}

/** The bytes are not a sliced `.gcode.3mf`: not a ZIP, or a ZIP without a slice in it. */
class SlicedFileUnreadable extends Schema.TaggedError<SlicedFileUnreadable>()('SlicedFileUnreadable', { message: Schema.String, hint: Schema.String }) {}

const sliceAgain = 'Slice the model again (print3d.slice) and print the new .gcode.3mf.'

const decoder = new TextDecoder()

/** The named entries of a ZIP, inflated with `DecompressionStream` when deflated; others are not read. */
const entries = Effect.fn('printers read gcode.3mf')(function* (bytes: Uint8Array, wanted: ReadonlySet<string>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = -1
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at--) {
    if (view.getUint32(at, true) === 0x0605_4b50) {
      end = at
      break
    }
  }
  if (end < 0) return yield* new SlicedFileUnreadable({ hint: sliceAgain, message: 'the file is not a ZIP archive, so not a sliced .gcode.3mf' })
  const count = view.getUint16(end + 10, true)
  let at = view.getUint32(end + 16, true)
  const found = new Map<string, Uint8Array>()
  for (let entry = 0; entry < count && at + 46 <= bytes.length; entry++) {
    if (view.getUint32(at, true) !== 0x0201_4b50)
      return yield* new SlicedFileUnreadable({ hint: sliceAgain, message: 'the archive has a broken directory entry' })
    const method = view.getUint16(at + 10, true)
    const compressed = view.getUint32(at + 20, true)
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLength = view.getUint16(at + 32, true)
    const local = view.getUint32(at + 42, true)
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + extraLength + commentLength
    if (!wanted.has(name)) continue
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
    const data = bytes.subarray(start, start + compressed)
    if (method === 0) found.set(name, data)
    else if (method === 8) {
      const inflated = yield* Effect.tryPromise({
        try: () => new Response(new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer(),
        catch: cause => new SlicedFileUnreadable({ hint: sliceAgain, message: `${name} inside the archive cannot be inflated (${String(cause)})` }),
      })
      found.set(name, new Uint8Array(inflated))
    }
  }
  return found
})

const attribute = (tag: string, name: string): string | null => {
  const match = new RegExp(`\\b${name}="([^"]*)"`, 'u').exec(tag)
  return match === null ? null : (match[1] ?? null)
}

const number = (value: string | null) => {
  if (value === null || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const colourOf = (value: string | null) =>
  value !== null && /^#?[0-9A-Fa-f]{6}/u.test(value) ? `#${value.replace(/^#/u, '').slice(0, 6).toUpperCase()}` : null

const platesOf = (xml: string): ReadonlyArray<SlicedPlate> =>
  [...xml.matchAll(/<plate>([\s\S]*?)<\/plate>/gu)].map(([, body = '']) => {
    const metadata = new Map([...body.matchAll(/<metadata\b[^>]*>/gu)].map(([tag]) => [attribute(tag, 'key') ?? '', attribute(tag, 'value')] as const))
    return {
      index: number(metadata.get('index') ?? null) ?? 1,
      seconds: number(metadata.get('prediction') ?? null),
      grams: number(metadata.get('weight') ?? null),
      filaments: [...body.matchAll(/<filament\b[^>]*>/gu)].map(([tag]) => ({
        id: number(attribute(tag, 'id')) ?? 1,
        filamentId: attribute(tag, 'tray_info_idx') || null,
        material: attribute(tag, 'type') || null,
        colour: colourOf(attribute(tag, 'color')),
        grams: number(attribute(tag, 'used_g')),
      })),
    }
  })

const ProjectSettings = Schema.fromJsonString(
  Schema.Struct({
    printer_model: Schema.optionalKey(Schema.String),
    printer_settings_id: Schema.optionalKey(Schema.String),
    filament_type: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
)

const sliceInfo = 'Metadata/slice_info.config'
const projectSettings = 'Metadata/project_settings.config'

/** Reads what the print plan needs from a `.gcode.3mf`'s bytes. */
const read = Effect.fn('printers read slice')(function* (bytes: Uint8Array) {
  const found = yield* entries(bytes, new Set([sliceInfo, projectSettings]))
  const info = found.get(sliceInfo)
  if (info === undefined)
    return yield* new SlicedFileUnreadable({
      hint: sliceAgain,
      message: 'the archive has no Metadata/slice_info.config, so it was not sliced (a plain .3mf is a model, not a print)',
    })
  const settings = found.get(projectSettings)
  const decoded =
    settings === undefined
      ? undefined
      : Schema.decodeUnknownOption(ProjectSettings)(decoder.decode(settings)).pipe(value => (value._tag === 'Some' ? value.value : undefined))
  const plates = platesOf(decoder.decode(info))
  const used = Math.max(0, ...plates.flatMap(plate => plate.filaments.map(filament => filament.id)))
  return {
    printerModel: decoded?.printer_model ?? null,
    machinePreset: decoded?.printer_settings_id ?? null,
    projectFilaments: Math.max(decoded?.filament_type?.length ?? 0, used),
    plates,
  } satisfies SlicedFile
})

export const SlicedFiles = { read } as const
