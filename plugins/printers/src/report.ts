import { Option, Schema } from 'effect'
import type { AmsTray, AmsUnit, PrintJob, PrintState, Temperatures } from './contracts.ts'

/**
 * The `print` object of a Bambu Lab `device/<serial>/report` message. A `pushall` answer carries every field; later
 * messages carry only what changed, so reports merge: objects field by field, arrays whose items all carry an `id` by
 * id, any other value replaced.
 *
 * Provenance: DSH `@dshfiles/orca-slicer` `src/bambu-report.ts` (MIT, read 2026-12-07): the merge rule, the slot names
 * and the `ams_mapping` numbers. Reshaped onto the `printers` contract (`AmsUnit`, `AmsTray`, `PrintState`).
 */
type ReportValue = string | number | boolean | null | ReadonlyArray<ReportValue> | { readonly [key: string]: ReportValue }
export type Report = { readonly [key: string]: ReportValue }

const ReportValue: Schema.Codec<ReportValue> = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
  Schema.Array(Schema.suspend(() => ReportValue)),
  Schema.Record(
    Schema.String,
    Schema.suspend(() => ReportValue),
  ),
])

/** Only `print` is read; a `system` or `info` answer is not a report. */
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ print: Schema.Record(Schema.String, ReportValue) })))

const isObject = (value: ReportValue | undefined): value is { readonly [key: string]: ReportValue } =>
  value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)

const idOf = (value: ReportValue): string | undefined =>
  isObject(value) && (typeof value['id'] === 'string' || typeof value['id'] === 'number') ? String(value['id']) : undefined

const mergeValue = (base: ReportValue | undefined, delta: ReportValue): ReportValue => {
  if (isObject(base) && isObject(delta)) {
    const merged = new Map<string, ReportValue>(Object.entries(base))
    for (const [key, value] of Object.entries(delta)) merged.set(key, mergeValue(base[key], value))
    return Object.fromEntries(merged)
  }
  if (Array.isArray(base) && Array.isArray(delta) && delta.every(item => idOf(item) !== undefined) && base.every(item => idOf(item) !== undefined)) {
    const byId = new Map(base.map(item => [idOf(item), item] as const))
    for (const item of delta) byId.set(idOf(item), mergeValue(byId.get(idOf(item)), item))
    return [...byId.values()]
  }
  return delta
}

const decoder = new TextDecoder()

/** One MQTT payload's `print` object; undefined for anything that is not a report. */
const parse = (payload: Uint8Array | string): Report | undefined =>
  Option.getOrUndefined(decodeMessage(typeof payload === 'string' ? payload : decoder.decode(payload)).pipe(Option.map(message => message.print)))

const merge = (base: Report, delta: Report): Report => {
  const merged = mergeValue(base, delta)
  return isObject(merged) ? merged : base
}

const num = (value: ReportValue | undefined): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const int = (value: ReportValue | undefined): number | null => {
  const parsed = num(value)
  return parsed === null ? null : Math.round(parsed)
}

const text = (value: ReportValue | undefined): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

const colour = (value: ReportValue | undefined): string | null => {
  const raw = text(value)
  return raw !== null && /^[0-9A-Fa-f]{6}/u.test(raw) ? `#${raw.slice(0, 6).toUpperCase()}` : null
}

const letters = 'ABCDEFGH'
/** AMS HT units report ids 128… and hold one tray each; regular units are 0–7. */
const htFirst = 128
const isHt = (unit: number) => unit >= htFirst
const unitLabel = (unit: number) => (isHt(unit) ? `HT${unit - htFirst + 1}` : (letters[unit] ?? String(unit + 1)))
/** The number `ams_mapping` takes: unit n tray t is n×4+t, an HT unit its own id, the external spool null (254 on the wire). */
const mappingOf = (unit: number | null, tray: number) => (unit === null ? null : isHt(unit) ? unit : unit * 4 + tray)
const externalId = '254'

const trayOf = (input: {
  readonly raw: ReportValue
  readonly unit: number | null
  readonly active: string | null
  readonly presetFor: (filamentId: string | null) => string | null
}): AmsTray => {
  const value = isObject(input.raw) ? input.raw : {}
  const index = int(value['id']) ?? 0
  const material = text(value['tray_type'])
  const remain = num(value['remain'])
  const mapping = mappingOf(input.unit, index)
  const wireId = mapping === null ? externalId : String(mapping)
  const empty = material === null
  return {
    slot: input.unit === null ? 'Ext' : isHt(input.unit) ? unitLabel(input.unit) : `${unitLabel(input.unit)}${index + 1}`,
    mapping,
    empty,
    material,
    brand: empty ? null : text(value['tray_sub_brands']),
    // An empty holder still reports a colour and 0 %: neither describes a spool.
    colour: empty ? null : colour(value['tray_color']),
    remaining: empty || remain === null || remain < 0 ? null : remain,
    active: input.active !== null && input.active === wireId,
    preset: empty ? null : input.presetFor(text(value['tray_info_idx'])),
  }
}

/** Bambu's `gcode_state`, in the contract's words. */
const states: ReadonlyMap<string, PrintState> = new Map([
  ['IDLE', 'idle'],
  ['PREPARE', 'preparing'],
  ['SLICING', 'preparing'],
  ['RUNNING', 'printing'],
  ['PAUSE', 'paused'],
  ['FINISH', 'finished'],
  ['FAILED', 'failed'],
])

/** `0300_400C` from Bambu's `print_error` integer, the form its error pages are indexed by. */
const errorCode = (value: number) => {
  const hex = value.toString(16).toUpperCase().padStart(8, '0')
  return `${hex.slice(0, 4)}_${hex.slice(4)}`
}

interface ReportSummary {
  readonly state: PrintState
  readonly job: PrintJob | null
  readonly temperatures: Temperatures
  readonly error: string | null
  readonly ams: ReadonlyArray<AmsUnit>
  readonly external: AmsTray | null
}

/** The merged report as the contract's status, its trays named and mapped; `presetFor` turns a filament id into a preset. */
const summarize = (report: Report, presetFor: (filamentId: string | null) => string | null): ReportSummary => {
  const root = isObject(report['ams']) ? report['ams'] : undefined
  const active = text(root?.['tray_now'])
  const units = Array.isArray(root?.['ams']) ? root['ams'] : []
  const ams = units
    .flatMap(unit => {
      if (!isObject(unit)) return []
      const index = int(unit['id']) ?? 0
      const trays = Array.isArray(unit['tray']) ? unit['tray'] : []
      return [
        {
          index,
          unit: {
            label: unitLabel(index),
            humidity: int(unit['humidity']),
            temperature: num(unit['temp']),
            trays: trays.map(raw => trayOf({ raw, unit: index, active, presetFor })).toSorted((left, right) => (left.mapping ?? 0) - (right.mapping ?? 0)),
          } satisfies AmsUnit,
        },
      ]
    })
    .toSorted((left, right) => left.index - right.index)
    .map(entry => entry.unit)
  const gcodeState = text(report['gcode_state'])
  const state = gcodeState === null ? 'unknown' : (states.get(gcodeState) ?? 'unknown')
  const name = text(report['subtask_name']) ?? text(report['gcode_file'])
  const busy = state === 'printing' || state === 'paused' || state === 'preparing'
  const job: PrintJob | null =
    name === null || (!busy && state !== 'finished' && state !== 'failed')
      ? null
      : {
          name,
          progress: num(report['mc_percent']) ?? 0,
          layer: int(report['layer_num']),
          layers: int(report['total_layer_num']),
          remainingMinutes: int(report['mc_remaining_time']),
        }
  const printError = int(report['print_error'])
  const external = isObject(report['vt_tray']) ? trayOf({ raw: report['vt_tray'], unit: null, active, presetFor }) : null
  return {
    state,
    job,
    temperatures: {
      nozzle: num(report['nozzle_temper']),
      nozzleTarget: num(report['nozzle_target_temper']),
      bed: num(report['bed_temper']),
      bedTarget: num(report['bed_target_temper']),
      chamber: num(report['chamber_temper']),
    },
    error:
      printError === null || printError === 0
        ? null
        : `Printer error ${errorCode(printError)}: read its message on the printer's screen, or search the code on wiki.bambulab.com.`,
    ams,
    external,
  }
}

export const BambuReport = {
  parse,
  merge,
  summarize,
  /** The read-only request that makes the printer send its whole state. */
  pushAll: JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } }),
  /** The raw `gcode_state` (`RUNNING`, `PAUSE`…), what the pause/resume/stop checks compare. */
  gcodeStateOf: (report: Report) => text(report['gcode_state']),
} as const
