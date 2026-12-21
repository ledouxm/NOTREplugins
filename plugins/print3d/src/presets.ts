import { Schema } from 'effect'

/**
 * OrcaSlicer's presets, read as data: the vendor tree an install ships (`profiles/<vendor>/<kind>/*.json`) is a graph of
 * `inherits` chains, and OrcaSlicer's own CLI does not resolve a user preset by name, so `Presets` resolves the chain
 * itself and hands the CLI one flat file per preset (DSH's `@dshfiles/orca-slicer` found the same and did the same).
 *
 * The option catalogue (labels, units, choices, ranges) is ported from DSH's `src/options.ts` (MIT). Everything here is
 * pure: a map of preset files in, a flat record out, so a test reads a fixture tree without a slicer.
 */

/** One value a preset file holds: the JSON scalars and lists OrcaSlicer writes (a per-extruder value is a list). */
export const PresetValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Array(Schema.Union([Schema.String, Schema.Number]))])
export type PresetValue = typeof PresetValue.Type

/** A preset's values by key, as a `.json` file holds them before the chain is resolved. */
export const PresetValues = Schema.Record(Schema.String, PresetValue)
export type PresetValues = typeof PresetValues.Type

/** One preset file of the vendor tree. */
export interface PresetFile {
  /** Its name: the file name without `.json`, which is also what `inherits` names. */
  readonly id: string
  readonly json: PresetValues
}

/** The keys of a preset that describe the file rather than the print: never shown as a setting, never overridden. */
const bookkeeping = new Set(['type', 'name', 'inherits', 'from', 'setting_id', 'instantiation', 'renamed_from', 'description', 'version', 'filament_id'])

/** Keys that identify or wire a preset rather than tune a print; overriding one would corrupt the slice. */
const isProtected = (key: string): boolean =>
  bookkeeping.has(key) ||
  /^(compatible_printers(_condition)?|compatible_prints(_condition)?|printer_model|printer_variant|print_settings_id|filament_settings_id|printer_settings_id)$/u.test(
    key,
  ) ||
  key.endsWith('_gcode')

const OptionChoice = Schema.Struct({ value: Schema.String, label: Schema.String })

/** How a panel draws one option: a number field (with its unit), a percentage, an on/off switch, a list, or text. */
const OptionControl = Schema.Literals(['number', 'percent', 'toggle', 'choice', 'text'])
type OptionControl = typeof OptionControl.Type

/** One option of the resolved presets, as the panel lists it: what the preset says, what the slice will use. */
export const PresetOption = Schema.Struct({
  key: Schema.String,
  /** What a person reads (`Infill density`); the key itself when the catalogue has no label for it. */
  label: Schema.String,
  /** The group it is drawn under (Quality, Strength, Support, Adhesion, Speed, Filament, Others). */
  group: Schema.String,
  /** Which preset file an override of it is written into. */
  scope: Schema.Literals(['process', 'filament']),
  /** The value the slice will use: the override when there is one, else the preset's. */
  value: Schema.String,
  /** The value the preset chain gives, as text; empty when nothing defines it. */
  preset: Schema.String,
  /** True when `value` comes from an override, not from the preset. */
  overridden: Schema.Boolean,
  /** One of the twelve drawn without opening All settings…. */
  principal: Schema.Boolean,
  control: OptionControl,
  unit: Schema.String,
  /** The values a `choice` takes, in the slicer's order. */
  choices: Schema.Array(OptionChoice),
})
export type PresetOption = typeof PresetOption.Type

/** The three kinds a slice needs, and the scope a setting is written into: the machine, the process, the filaments. */
export const PresetKind = Schema.Literals(['machine', 'process', 'filament'])
export type PresetKind = typeof PresetKind.Type

/** Build plates the Bambu filament presets carry a bed temperature for; `curr_bed_type` takes the name. */
const plates = [
  { name: 'Textured PEI Plate', temperatureKey: 'textured_plate_temp' },
  { name: 'Cool Plate', temperatureKey: 'cool_plate_temp' },
  { name: 'Engineering Plate', temperatureKey: 'eng_plate_temp' },
  { name: 'High Temp Plate', temperatureKey: 'hot_plate_temp' },
  { name: 'Cool Plate (SuperTack)', temperatureKey: 'supertack_plate_temp' },
  { name: 'Textured Cool Plate', temperatureKey: 'textured_cool_plate_temp' },
] as const

const temperatureKeyOf = (plate: string): string => plates.find(candidate => candidate.name === plate)?.temperatureKey ?? 'textured_plate_temp'

interface Catalogued {
  readonly label: string
  readonly control: OptionControl
  readonly unit?: string
  readonly choices?: ReadonlyArray<readonly [string, string]>
  readonly min?: number
  readonly max?: number
  readonly integer?: boolean
}

const choice = (...values: ReadonlyArray<readonly [string, string]>): Pick<Catalogued, 'control' | 'choices'> => ({ control: 'choice', choices: values })
const number = (min: number, max: number, unit = '', integer = false): Pick<Catalogued, 'control' | 'unit' | 'min' | 'max' | 'integer'> => ({
  control: 'number',
  unit,
  min,
  max,
  integer,
})

/** What the panel knows about an option beyond its key: OrcaSlicer's own words, units and choices. */
const catalogue: ReadonlyMap<string, Catalogued> = new Map<string, Catalogued>([
  ['layer_height', { label: 'Layer height', ...number(0.04, 0.8, 'mm') }],
  ['initial_layer_print_height', { label: 'First layer height', ...number(0.05, 0.8, 'mm') }],
  ['seam_position', { label: 'Seam', ...choice(['aligned', 'Aligned'], ['nearest', 'Nearest'], ['back', 'Back'], ['random', 'Random']) }],
  [
    'ironing_type',
    { label: 'Ironing', ...choice(['no ironing', 'None'], ['top', 'Top surfaces'], ['topmost', 'Topmost surface'], ['solid', 'All solid layers']) },
  ],
  ['wall_loops', { label: 'Walls', ...number(0, 50, '', true) }],
  ['top_shell_layers', { label: 'Top shell layers', ...number(0, 100, '', true) }],
  ['bottom_shell_layers', { label: 'Bottom shell layers', ...number(0, 100, '', true) }],
  ['sparse_infill_density', { label: 'Infill density', control: 'percent', unit: '%', min: 0, max: 100 }],
  [
    'sparse_infill_pattern',
    {
      label: 'Infill pattern',
      ...choice(
        ['crosshatch', 'Cross hatch'],
        ['gyroid', 'Gyroid'],
        ['grid', 'Grid'],
        ['cubic', 'Cubic'],
        ['adaptivecubic', 'Adaptive cubic'],
        ['supportcubic', 'Support cubic'],
        ['lightning', 'Lightning'],
        ['honeycomb', 'Honeycomb'],
        ['3dhoneycomb', '3D honeycomb'],
        ['triangles', 'Triangles'],
        ['tri-hexagon', 'Tri-hexagon'],
        ['rectilinear', 'Rectilinear'],
        ['alignedrectilinear', 'Aligned rectilinear'],
        ['zig-zag', 'Zig zag'],
        ['line', 'Line'],
        ['concentric', 'Concentric'],
      ),
    },
  ],
  ['enable_support', { label: 'Supports', control: 'toggle' }],
  [
    'support_type',
    {
      label: 'Support type',
      ...choice(['tree(auto)', 'Tree (auto)'], ['normal(auto)', 'Normal (auto)'], ['tree(manual)', 'Tree (manual)'], ['normal(manual)', 'Normal (manual)']),
    },
  ],
  ['support_threshold_angle', { label: 'Support threshold angle', ...number(0, 90, '°', true) }],
  ['support_on_build_plate_only', { label: 'Supports on build plate only', control: 'toggle' }],
  [
    'brim_type',
    {
      label: 'Brim',
      ...choice(
        ['auto_brim', 'Auto'],
        ['no_brim', 'None'],
        ['outer_only', 'Outer only'],
        ['inner_only', 'Inner only'],
        ['outer_and_inner', 'Outer and inner'],
        ['brim_ears', 'Mouse ears'],
      ),
    },
  ],
  ['brim_width', { label: 'Brim width', ...number(0, 100, 'mm') }],
  ['skirt_loops', { label: 'Skirt loops', ...number(0, 10, '', true) }],
  ['outer_wall_speed', { label: 'Outer wall speed', ...number(1, 1000, 'mm/s') }],
  ['inner_wall_speed', { label: 'Inner wall speed', ...number(1, 1000, 'mm/s') }],
  ['sparse_infill_speed', { label: 'Infill speed', ...number(1, 1000, 'mm/s') }],
  ['enable_prime_tower', { label: 'Prime tower', control: 'toggle' }],
  ['print_sequence', { label: 'Print sequence', ...choice(['by layer', 'By layer'], ['by object', 'By object']) }],
  ['nozzle_temperature', { label: 'Nozzle temperature', ...number(150, 350, '°C', true) }],
  ['nozzle_temperature_initial_layer', { label: 'Nozzle temperature (first layer)', ...number(150, 350, '°C', true) }],
  ['filament_flow_ratio', { label: 'Flow ratio', ...number(0.5, 1.5) }],
  ['filament_max_volumetric_speed', { label: 'Max volumetric speed', ...number(1, 100, 'mm³/s') }],
  ['fan_max_speed', { label: 'Max part-cooling fan', ...number(0, 100, '%', true) }],
  ['fan_min_speed', { label: 'Min part-cooling fan', ...number(0, 100, '%', true) }],
  ...plates.flatMap(plate => [
    [plate.temperatureKey, { label: `Bed temperature (${plate.name})`, ...number(0, 120, '°C', true) }] as const,
    [`${plate.temperatureKey}_initial_layer`, { label: `Bed temperature, first layer (${plate.name})`, ...number(0, 120, '°C', true) }] as const,
  ]),
])

/** A key a person reads when the catalogue has no label for it: `adaptive_layer_height` → `Adaptive layer height`. */
const humanised = (key: string): string => {
  const words = key.replaceAll('_', ' ').trim()
  return words === '' ? key : `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

/** A value as text: a per-extruder list reads as its first entry, `true`/`false` as `1`/`0`, as the slicer writes them. */
const textOf = (value: PresetValue | undefined): string => {
  if (value === undefined) return ''
  if (Array.isArray(value)) return value.length === 0 ? '' : String(value[0])
  if (typeof value === 'boolean') return value ? '1' : '0'
  return String(value)
}

/** The value a key's control expects, from what a person or an agent typed: `25` for a percent is `25%`, `on` is `1`. */
const normalise = (key: string, raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } => {
  const entry = catalogue.get(key)
  const text = raw.trim()
  if (entry === undefined) return text === '' ? { ok: false, error: `${key} needs a value` } : { ok: true, value: text }
  switch (entry.control) {
    case 'toggle':
      if (/^(1|true|on|yes)$/iu.test(text)) return { ok: true, value: '1' }
      if (/^(0|false|off|no)$/iu.test(text)) return { ok: true, value: '0' }
      return { ok: false, error: `${entry.label} takes on or off` }
    case 'choice': {
      const found = (entry.choices ?? []).find(([value, label]) => value === text || label.toLowerCase() === text.toLowerCase())
      return found === undefined
        ? { ok: false, error: `${entry.label} takes one of: ${(entry.choices ?? []).map(([value]) => value).join(', ')}` }
        : { ok: true, value: found[0] }
    }
    case 'percent': {
      const value = Number(text.replace(/%$/u, ''))
      if (!Number.isFinite(value) || value < (entry.min ?? 0) || value > (entry.max ?? 100))
        return { ok: false, error: `${entry.label} takes a percentage from ${entry.min ?? 0} to ${entry.max ?? 100}` }
      return { ok: true, value: `${Number(value.toFixed(4))}%` }
    }
    case 'number': {
      const value = Number(text)
      const unit = entry.unit === undefined || entry.unit === '' ? '' : ` ${entry.unit}`
      if (!Number.isFinite(value) || value < (entry.min ?? Number.NEGATIVE_INFINITY) || value > (entry.max ?? Number.POSITIVE_INFINITY))
        return { ok: false, error: `${entry.label} takes a number from ${entry.min ?? '-∞'} to ${entry.max ?? '∞'}${unit}` }
      if (entry.integer === true && !Number.isInteger(value)) return { ok: false, error: `${entry.label} takes a whole number` }
      return { ok: true, value: String(Number(value.toFixed(4))) }
    }
    case 'text':
      return { ok: true, value: text }
  }
}

/** OrcaSlicer's presets as operations: resolve a chain, group a key, list what a setup offers. Every method is pure. */
export class Presets {
  /**
   * The options drawn without opening anything: the twelve a person changes on most prints. The owner asked for the
   * principal ones drawn and every other one behind a single click, so this list is the whole of "principal". The bed
   * temperature is the key of the plate the slice uses (`textured_plate_temp` on a textured PEI plate).
   */
  static principal(plate: string): ReadonlyArray<string> {
    return [
      'layer_height',
      'initial_layer_print_height',
      'wall_loops',
      'sparse_infill_density',
      'sparse_infill_pattern',
      'enable_support',
      'brim_type',
      'seam_position',
      'ironing_type',
      'outer_wall_speed',
      'nozzle_temperature',
      temperatureKeyOf(plate),
    ]
  }

  static readonly plates = plates

  /**
   * Whether a slice keeps a file's own placement (`--arrange 0`) rather than arranging it: a 3MF says where each object
   * stands, and when every object is on the bed that is where it prints; an STL or OBJ names no placement, and a 3MF
   * modelled off the bed is arranged. The 3D view asks the same question, so it shows the layout the slice prints.
   */
  static keepsPlacement(input: {
    readonly format: string
    readonly bounds: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] }
    readonly bed: { readonly min: readonly [number, number]; readonly max: readonly [number, number] } | null
  }): boolean {
    if (input.format !== '3mf' || input.bed === null) return false
    const { min, max } = input.bounds
    return min[0] >= input.bed.min[0] && min[1] >= input.bed.min[1] && max[0] <= input.bed.max[0] && max[1] <= input.bed.max[1]
  }

  /**
   * A bed from OrcaSlicer's `printable_area` (`["0x0", "256x0", "256x256", "0x256"]`, or the config block's
   * `0x0,256x0,…`) and `printable_height`: the box around its points; null when it names fewer than three.
   */
  static bedOf(
    area: ReadonlyArray<string>,
    height: string | undefined,
  ): { readonly min: readonly [number, number]; readonly max: readonly [number, number]; readonly height: number | null } | null {
    const points = area.flatMap(point => {
      const match = /^\s*(-?[\d.]+)\s*x\s*(-?[\d.]+)\s*$/u.exec(point)
      return match === null ? [] : [[Number(match[1]), Number(match[2])] as const]
    })
    if (points.length < 3) return null
    const xs = points.map(point => point[0])
    const ys = points.map(point => point[1])
    const tall = Number(height)
    return {
      min: [Math.min(...xs), Math.min(...ys)],
      max: [Math.max(...xs), Math.max(...ys)],
      height: height !== undefined && Number.isFinite(tall) && tall > 0 ? tall : null,
    }
  }
  /** OrcaSlicer's `bed_exclude_area` (`["0x0", "18x0", "18x28", "0x28"]`) as the box around its points; null when empty. */
  static excludeOf(area: ReadonlyArray<string>): { readonly min: readonly [number, number]; readonly max: readonly [number, number] } | null {
    const bed = Presets.bedOf(area, undefined)
    return bed === null || bed.max[0] <= bed.min[0] || bed.max[1] <= bed.min[1] ? null : { min: bed.min, max: bed.max }
  }
  static readonly temperatureKeyOf = temperatureKeyOf
  static readonly isProtected = isProtected
  static readonly normalise = normalise
  static readonly textOf = textOf

  /** The scope of a setting: which of the files an override of it is written into. */
  static scopeOf(key: string): 'process' | 'filament' {
    if (
      /^(nozzle_temperature|hot_plate_temp|cool_plate_temp|eng_plate_temp|textured_plate_temp|supertack_plate_temp|textured_cool_plate_temp|filament_|fan_|cool|slow_down|overhang_fan|close_fan|reduce_fan|additional_cooling|pressure_advance|enable_pressure_advance)/u.test(
        key,
      )
    )
      return 'filament'
    return 'process'
  }

  /** A preset with every value its chain defines, its own values winning over the ones it inherits. */
  static flatten(input: { readonly file: PresetFile; readonly lookup: (name: string) => PresetFile | undefined }): Record<string, PresetValue> {
    const chain: Array<PresetFile> = []
    const seen = new Set<string>()
    let current: PresetFile | undefined = input.file
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id)
      chain.unshift(current)
      const parent: PresetValue | undefined = current.json['inherits']
      current = typeof parent === 'string' && parent !== '' ? input.lookup(parent) : undefined
    }
    const flat = new Map<string, PresetValue>()
    for (const file of chain) for (const [key, value] of Object.entries(file.json)) if (key !== 'inherits') flat.set(key, value)
    return Object.fromEntries(flat)
  }

  /**
   * How a preset's `inherits` is looked up: in the preset's own vendor first (`BBL/fdm_machine_common`), then by the bare
   * name, because sixty vendors ship a template of the same name and only their own one is the parent.
   */
  static lookupFrom(files: ReadonlyMap<string, PresetFile>, id: string): (name: string) => PresetFile | undefined {
    const slash = id.indexOf('/')
    const vendor = slash < 0 ? '' : id.slice(0, slash)
    return name => (vendor === '' ? undefined : files.get(`${vendor}/${name}`)) ?? files.get(name)
  }

  /** The group a key is listed under: OrcaSlicer's own tabs, so a person who knows the slicer finds its setting. */
  static groupOf(key: string): string {
    if (/support|raft/u.test(key)) return 'Support'
    if (/brim|skirt|adhesion|elephant|draft_shield/u.test(key)) return 'Adhesion'
    if (
      /^(nozzle_temperature|.*plate_temp|filament_|fan_|cool|slow_down|overhang_fan|close_fan|reduce_fan|additional_cooling|pressure_advance|enable_pressure_advance|temperature)/u.test(
        key,
      )
    )
      return 'Filament'
    if (/infill|wall_loops|top_shell|bottom_shell|sparse|solid_|line_width|wall/u.test(key)) return 'Strength'
    if (/speed|acceleration|jerk|travel/u.test(key)) return 'Speed'
    if (/layer_height|layer_print_height|seam|ironing|fuzzy|precision|resolution|arc_fitting|order|bridge/u.test(key)) return 'Quality'
    return 'Others'
  }

  /** The panel's groups in the order they are drawn. */
  static readonly groups = ['Quality', 'Strength', 'Support', 'Adhesion', 'Speed', 'Filament', 'Others'] as const

  /**
   * Every option the process and filament presets define, the principal ones first, then by group and key. `overrides`
   * are the values the person or the agent changed here, so each option says its preset value and whether it left it.
   */
  static optionsOf(input: {
    readonly process: PresetValues
    readonly filament: PresetValues
    readonly overrides?: Readonly<Record<string, string>>
    readonly plate: string
  }): ReadonlyArray<PresetOption> {
    const principal = new Map(Presets.principal(input.plate).map((key, index) => [key, index]))
    const values = new Map<string, PresetOption>()
    for (const [scope, record] of [
      ['process', input.process],
      ['filament', input.filament],
    ] as const)
      for (const [key, value] of Object.entries(record)) {
        if (isProtected(key) || /^(compatible_|inherits)/u.test(key)) continue
        // A scope's own keys win: a filament key repeated in a process file still belongs to the filament.
        if (values.has(key) && Presets.scopeOf(key) !== scope) continue
        const entry = catalogue.get(key)
        const text = textOf(value)
        const override = input.overrides?.[key]
        values.set(key, {
          key,
          label: entry?.label ?? humanised(key),
          group: Presets.groupOf(key),
          scope: Presets.scopeOf(key),
          value: override ?? text,
          preset: text,
          overridden: override !== undefined && override !== text,
          principal: principal.has(key),
          control: entry?.control ?? 'text',
          unit: entry?.unit ?? '',
          choices: (entry?.choices ?? []).map(([choiceValue, label]) => ({ value: choiceValue, label })),
        })
      }
    const groupRank = new Map<string, number>(Presets.groups.map((group, index) => [group, index]))
    return [...values.values()].toSorted((left, right) => {
      const leftPrincipal = principal.get(left.key)
      const rightPrincipal = principal.get(right.key)
      if (leftPrincipal !== undefined || rightPrincipal !== undefined)
        return (leftPrincipal ?? Number.MAX_SAFE_INTEGER) - (rightPrincipal ?? Number.MAX_SAFE_INTEGER)
      const byGroup = (groupRank.get(left.group) ?? 99) - (groupRank.get(right.group) ?? 99)
      return byGroup !== 0 ? byGroup : left.key.localeCompare(right.key)
    })
  }

  /**
   * One override written into a preset as the CLI reads it: a per-extruder list stays a list of the same length, a
   * scalar stays text, as OrcaSlicer's own files spell their values.
   */
  static apply(base: PresetValue | undefined, value: string): PresetValue {
    if (Array.isArray(base)) return Array.from({ length: Math.max(1, base.length) }, () => value)
    return value
  }
}
