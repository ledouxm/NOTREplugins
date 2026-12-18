import { Base64 } from 'effect/encoding'
import type { SliceView, SliceViewFilament, Toolpaths } from './contracts.ts'
import { Mesh, MeshUnreadable } from './mesh.ts'
import { Presets } from './presets.ts'

/**
 * What a sliced `.gcode.3mf` will print, read back from the archive itself: the extrusion paths of plate 1 by feature and
 * layer (walls, infill, supports…), the settings written in the G-code's config block, OrcaSlicer's own estimates and
 * warnings, and the weight of every filament. Pure: bytes in, the contract's `SliceView` out, so a test reads a fixture
 * without a slicer and the server reads the file a slice just wrote.
 *
 * Ported from DSH's `@dshfiles/orca-slicer` `src/slice-view.ts` (MIT): the config block, `slice_info.config`, the
 * feature palette and the run merging are its reading; the parser here is written for speed on a 5 MB plate (no regular
 * expression per move) and also reads the `;TYPE:` / `;LAYER_CHANGE` comments PrusaSlicer-family slicers write.
 */

/** Segments handed to a page at most: ~16 bytes each after quantizing, so a big plate stays a few megabytes. */
const maxToolpathSegments = 250_000
/** A merged run may stray this far (mm) from the straight line it replaces. */
const mergeTolerance = 0.02
/** Arcs (G2/G3) are drawn with chords no longer than this (mm). */
const arcChord = 0.6
/** `T<n>` selects filament n only below this; T255, T1000, T1100… are Bambu start/end-sequence codes. */
const maxTools = 255

/** OrcaSlicer's preview palette, so the colours read as they do in its own Preview tab. */
const featureColours: ReadonlyMap<string, string> = new Map(
  Object.entries({
    'Outer wall': '#ff7d38',
    'Inner wall': '#ffd23f',
    'Overhang wall': '#3c6bff',
    'Sparse infill': '#b0322a',
    'Internal solid infill': '#9b3fd1',
    'Solid infill': '#9b3fd1',
    'Top surface': '#ff4d6a',
    'Bottom surface': '#6c5ce7',
    Bridge: '#4aa3df',
    'Internal Bridge': '#2d8bc9',
    'Gap infill': '#20c5a0',
    Brim: '#12b886',
    Skirt: '#12b886',
    Support: '#2fb344',
    'Support interface': '#8bd17c',
    'Support transition': '#5c9e3e',
    Ironing: '#f582ae',
    'Prime tower': '#9e9e9e',
    Custom: '#8a8f98',
  }),
)
const fallbackColour = '#8a8f98'
/** Filament colours when the G-code names none: distinct, readable on the dark stage. */
const filamentPalette = ['#E8A33D', '#3D8BE8', '#E85D75', '#3DBE8B', '#9B6BE8', '#E8D23D', '#3DC8D8', '#B0794A']

/** Settings worth showing beside the paths, in this order; `bed` is the bed temperature of the plate it was sliced on. */
const keySettings: ReadonlyArray<readonly [key: string, label: string]> = [
  ['layer_height', 'Layer height (mm)'],
  ['initial_layer_print_height', 'First layer (mm)'],
  ['wall_loops', 'Walls'],
  ['top_shell_layers', 'Top layers'],
  ['bottom_shell_layers', 'Bottom layers'],
  ['sparse_infill_density', 'Infill'],
  ['sparse_infill_pattern', 'Infill pattern'],
  ['enable_support', 'Supports'],
  ['brim_type', 'Brim'],
  ['seam_position', 'Seam'],
  ['ironing_type', 'Ironing'],
  ['enable_prime_tower', 'Prime tower'],
  ['nozzle_temperature', 'Nozzle (°C)'],
  ['bed', 'Bed (°C)'],
]

/** The bed temperature key each build plate reads in a filament preset (`curr_bed_type` names the plate). */
const plateTemperatureKeys: ReadonlyMap<string, string> = new Map(
  Object.entries({
    'Textured PEI Plate': 'textured_plate_temp',
    'High Temp Plate': 'hot_plate_temp',
    'Cool Plate': 'cool_plate_temp',
    'Engineering Plate': 'eng_plate_temp',
    'Cool Plate (SuperTack)': 'supertack_plate_temp',
    'Textured Cool Plate': 'textured_cool_plate_temp',
  }),
)

/** `; key = value` lines between CONFIG_BLOCK_START and CONFIG_BLOCK_END; quoted values lose their quotes. */
const configBlock = (gcode: string): Map<string, string> => {
  const config = new Map<string, string>()
  const start = gcode.indexOf('; CONFIG_BLOCK_START')
  const end = gcode.indexOf('; CONFIG_BLOCK_END')
  if (start < 0 || end < start) return config
  for (const line of gcode.slice(start, end).split('\n')) {
    const match = /^; ([A-Za-z0-9_]+) = (.*)$/u.exec(line)
    if (match?.[1] === undefined) continue
    const value = (match[2] ?? '').trim()
    config.set(match[1], value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value)
  }
  return config
}

/** A preset name as a person picked it: the `notrecode N · ` a slice prefixes (`maocode N · ` before the rename) to keep two filaments apart comes off. */
const presetName = (name: string | null | undefined): string | null => (name === null || name === undefined ? null : name.replace(/^(?:notrecode|maocode)(?: \d+)? · /u, ''))

/** A per-filament config value (`#FFFFFF;#161616`), one entry per filament; empty entries are null. */
const filamentList = (value: string | undefined): ReadonlyArray<string | null> =>
  value === undefined || value.trim() === ''
    ? []
    : value.split(';').map(entry => {
        const trimmed = entry.trim().replace(/^"|"$/gu, '').trim()
        return trimmed === '' ? null : trimmed
      })

const hexColour = (value: string | null | undefined): string | null => {
  const match = /^#?([0-9A-Fa-f]{6})(?:[0-9A-Fa-f]{2})?$/u.exec(value?.trim() ?? '')
  return match?.[1] === undefined ? null : `#${match[1].toUpperCase()}`
}

const finiteOrNull = (value: string | null | undefined): number | null => {
  const parsed = value === undefined || value === null || value.trim() === '' ? Number.NaN : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const round2 = (value: number): number => Math.round(value * 100) / 100

/** `1d 2h 3m 4s` / `34m 5s` / `5s`, as OrcaSlicer writes an estimate, in seconds; null when nothing reads. */
const secondsOf = (text: string): number | null => {
  const match = /^\s*(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?\s*$/u.exec(text)
  if (match === null || text.trim() === '') return null
  const [, days, hours, minutes, seconds] = match
  return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)
}

/** `; filament used [g] = 5.95, 0.60` (after the moves, outside the config block): one number per filament. */
const usedPerFilament = (gcode: string, unit: 'g' | 'mm'): ReadonlyArray<number | null> => {
  const match = new RegExp(`^; filament used \\[${unit}\\] = ([^\\n]+)$`, 'mu').exec(gcode.slice(-200_000))
  return match?.[1] === undefined ? [] : match[1].split(',').map(finiteOrNull)
}

const attributeOf = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`, 'u').exec(tag)?.[1]

/** slice_info.config: weight, every filament OrcaSlicer used, its own warnings. */
const readSliceInfo = (xml: string) => {
  const metadata = (key: string): string | undefined => new RegExp(`<metadata key="${key}" value="([^"]*)"`, 'u').exec(xml)?.[1]
  const filaments = [...xml.matchAll(/<filament\s[^>]*>/gu)].flatMap(match => {
    const tag = match[0]
    const id = finiteOrNull(attributeOf(tag, 'id'))
    if (id === null || !Number.isInteger(id) || id < 1) return []
    return [
      {
        index: id,
        material: attributeOf(tag, 'type') ?? null,
        colour: hexColour(attributeOf(tag, 'color')),
        grams: finiteOrNull(attributeOf(tag, 'used_g')),
        metres: finiteOrNull(attributeOf(tag, 'used_m')),
      },
    ]
  })
  const warnings = [...xml.matchAll(/<warning\s[^>]*msg="([^"]*)"/gu)].map(match => (match[1] ?? '').replaceAll('_', ' ')).filter(text => text !== '')
  return { weight: finiteOrNull(metadata('weight')), prediction: finiteOrNull(metadata('prediction')), filaments, warnings }
}

const headerValue = (gcode: string, pattern: RegExp): string | null => pattern.exec(gcode.slice(0, 6_000))?.[1]?.trim() ?? null

interface Run {
  readonly feature: string
  readonly layer: number
  readonly filament: number
  readonly points: Array<number>
}

/** The feature a comment line names: `; FEATURE: Outer wall` (Orca, Bambu) or `;TYPE:External perimeter` (Prusa family). */
const featureOf = (line: string): string | undefined => {
  if (line.startsWith('; FEATURE:')) return line.slice(10).trim() || 'Custom'
  if (line.startsWith(';TYPE:')) return line.slice(6).trim() || 'Custom'
  return undefined
}

/** The G-code's extrusion moves as polylines: one per continuous run of one feature, one filament, in one layer. */
const extrusionRuns = (gcode: string) => {
  const runs: Array<Run> = []
  const layerZ: Array<number> = []
  const extruded = new Map<string, number>()
  let feature = 'Custom'
  let layer = 0
  let filament = 0
  let seenLayer = false
  let absoluteXyz = true
  let absoluteE = true
  let x = 0
  let y = 0
  let z = 0
  let e = 0
  let current: Run | undefined
  let sourceSegments = 0
  const close = (): void => {
    if (current !== undefined && current.points.length >= 6) runs.push(current)
    current = undefined
  }
  const extrudeTo = (nx: number, ny: number, nz: number, amount: number): void => {
    if (current === undefined || current.feature !== feature || current.layer !== layer || current.filament !== filament) {
      close()
      current = { feature, layer, filament, points: [x, y, z] }
    }
    current.points.push(nx, ny, nz)
    sourceSegments++
    extruded.set(feature, (extruded.get(feature) ?? 0) + amount)
  }
  let start = 0
  while (start < gcode.length) {
    let end = gcode.indexOf('\n', start)
    if (end < 0) end = gcode.length
    const line = gcode.slice(start, end).trim()
    start = end + 1
    if (line === '') continue
    if (line.charCodeAt(0) === 59 /* ; */) {
      const named = featureOf(line)
      if (named !== undefined) {
        close()
        feature = named
      } else if (line === '; CHANGE_LAYER' || line === ';LAYER_CHANGE') {
        close()
        if (seenLayer) layer++
        seenLayer = true
      } else if (line.startsWith('; Z_HEIGHT:') || line.startsWith(';Z:')) {
        const value = Number(line.slice(line.indexOf(':') + 1))
        if (Number.isFinite(value)) layerZ[layer] = value
      }
      continue
    }
    const semicolon = line.indexOf(';')
    const code = semicolon < 0 ? line : line.slice(0, semicolon)
    const words = code.split(/\s+/u)
    const command = (words[0] ?? '').toUpperCase()
    if (command.charCodeAt(0) === 84 /* T */) {
      const tool = Number(command.slice(1))
      if (Number.isInteger(tool) && tool >= 0 && tool < maxTools) {
        close()
        filament = tool
      }
      continue
    }
    if (command === 'G90') absoluteXyz = true
    else if (command === 'G91') absoluteXyz = false
    else if (command === 'M82') absoluteE = true
    else if (command === 'M83') absoluteE = false
    else if (command === 'G92') {
      for (const word of words) if (word.charCodeAt(0) === 69 /* E */) e = Number(word.slice(1)) || 0
    } else if (command === 'G0' || command === 'G1' || command === 'G2' || command === 'G3') {
      let wx: number | undefined
      let wy: number | undefined
      let wz: number | undefined
      let we: number | undefined
      let wi = 0
      let wj = 0
      for (let index = 1; index < words.length; index++) {
        const word = words[index] ?? ''
        const value = Number(word.slice(1))
        if (!Number.isFinite(value)) continue
        switch (word.charCodeAt(0)) {
          case 88:
            wx = value
            break
          case 89:
            wy = value
            break
          case 90:
            wz = value
            break
          case 69:
            we = value
            break
          case 73:
            wi = value
            break
          case 74:
            wj = value
            break
          default:
            break
        }
      }
      const nx = wx === undefined ? x : absoluteXyz ? wx : x + wx
      const ny = wy === undefined ? y : absoluteXyz ? wy : y + wy
      const nz = wz === undefined ? z : absoluteXyz ? wz : z + wz
      const amount = we === undefined ? 0 : absoluteE ? we - e : we
      if (we !== undefined) e = absoluteE ? we : e + we
      const moves = nx !== x || ny !== y
      if (amount > 0 && moves && (command === 'G2' || command === 'G3')) {
        const cx = x + wi
        const cy = y + wj
        const radius = Math.hypot(wi, wj)
        const from = Math.atan2(y - cy, x - cx)
        let to = Math.atan2(ny - cy, nx - cx)
        const clockwise = command === 'G2'
        if (clockwise && to >= from) to -= 2 * Math.PI
        if (!clockwise && to <= from) to += 2 * Math.PI
        const steps = Math.max(1, Math.min(180, Math.ceil((Math.abs(to - from) * radius) / arcChord)))
        const share = amount / steps
        for (let step = 1; step <= steps; step++) {
          const angle = step === steps ? to : from + ((to - from) * step) / steps
          const px = step === steps ? nx : cx + radius * Math.cos(angle)
          const py = step === steps ? ny : cy + radius * Math.sin(angle)
          const pz = z + ((nz - z) * step) / steps
          extrudeTo(px, py, pz, share)
          x = px
          y = py
          z = pz
        }
        continue
      }
      if (amount > 0 && moves) extrudeTo(nx, ny, nz, amount)
      else if (moves || nz !== z) close()
      x = nx
      y = ny
      z = nz
    }
  }
  close()
  return { runs, layerZ, extruded, sourceSegments }
}

/** Merges consecutive points while the merged segment stays within `tolerance` of every point it replaces. */
const mergeRun = (points: ReadonlyArray<number>, tolerance: number): ReadonlyArray<number> => {
  const count = points.length / 3
  if (count <= 2) return points
  const out = [points[0] ?? 0, points[1] ?? 0, points[2] ?? 0]
  let anchor = 0
  let pending: Array<number> = []
  for (let index = 1; index < count; index++) {
    const ax = points[anchor * 3] ?? 0
    const ay = points[anchor * 3 + 1] ?? 0
    const px = points[index * 3] ?? 0
    const py = points[index * 3 + 1] ?? 0
    const length = Math.hypot(px - ax, py - ay)
    const fits =
      length > 1e-9 &&
      pending.every(candidate => {
        const qx = points[candidate * 3] ?? 0
        const qy = points[candidate * 3 + 1] ?? 0
        return Math.abs((px - ax) * (ay - qy) - (ax - qx) * (py - ay)) / length <= tolerance
      })
    if (!fits && pending.length > 0) {
      const last = pending[pending.length - 1] ?? index - 1
      out.push(points[last * 3] ?? 0, points[last * 3 + 1] ?? 0, points[last * 3 + 2] ?? 0)
      anchor = last
      pending = []
      index--
      continue
    }
    pending.push(index)
  }
  out.push(points[(count - 1) * 3] ?? 0, points[(count - 1) * 3 + 1] ?? 0, points[(count - 1) * 3 + 2] ?? 0)
  return out
}

const bytesOf = (view: ArrayBufferView): string => Base64.encode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))

/** The extrusion paths of one G-code, merged and thinned to `budget` segments, quantized in one frame. */
const readToolpaths = (gcode: string, colours: ReadonlyArray<string>, budget = maxToolpathSegments): Toolpaths => {
  const { runs, layerZ, extruded, sourceSegments } = extrusionRuns(gcode)
  let tolerance = mergeTolerance
  let merged = runs.map(run => ({ run, points: mergeRun(run.points, tolerance) }))
  const segmentsOf = (list: typeof merged): number => list.reduce((sum, entry) => sum + entry.points.length / 3 - 1, 0)
  let thinned = false
  for (let attempt = 0; attempt < 8 && segmentsOf(merged) > budget; attempt++) {
    tolerance *= 2.5
    thinned = true
    merged = runs.map(run => ({ run, points: mergeRun(run.points, tolerance) }))
  }
  const byFeature = new Map<string, { readonly segments: Array<number>; readonly layers: Array<number>; readonly filaments: Array<number> }>()
  let left = budget
  for (const { run, points } of merged) {
    const entry = byFeature.get(run.feature) ?? { segments: [], layers: [], filaments: [] }
    byFeature.set(run.feature, entry)
    for (let index = 0; index + 5 < points.length && left > 0; index += 3, left--) {
      entry.segments.push(
        points[index] ?? 0,
        points[index + 1] ?? 0,
        points[index + 2] ?? 0,
        points[index + 3] ?? 0,
        points[index + 4] ?? 0,
        points[index + 5] ?? 0,
      )
      entry.layers.push(run.layer)
      entry.filaments.push(run.filament)
    }
  }
  if (left === 0) thinned = true
  // One frame for every feature: a corner and a step per axis, each coordinate a Uint16 within it.
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  for (const entry of byFeature.values())
    for (let index = 0; index < entry.segments.length; index++) {
      const axis = index % 3
      const value = entry.segments[index] ?? 0
      if (value < (min[axis] ?? 0)) min[axis] = value
      if (value > (max[axis] ?? 0)) max[axis] = value
    }
  const corner = (axis: number) => (Number.isFinite(min[axis]) ? (min[axis] ?? 0) : 0)
  const step = (axis: number) => {
    const span = Number.isFinite(max[axis]) ? (max[axis] ?? 0) - corner(axis) : 0
    return span > 0 ? span / 65_535 : 1
  }
  const origin: [number, number, number] = [corner(0), corner(1), corner(2)]
  const scale: [number, number, number] = [step(0), step(1), step(2)]
  const features = [...byFeature.entries()]
    .filter(([, entry]) => entry.layers.length > 0)
    .map(([name, entry]) => {
      const quantized = new Uint16Array(entry.segments.length)
      for (let index = 0; index < entry.segments.length; index++) {
        const axis = index % 3
        quantized[index] = Math.round(((entry.segments[index] ?? 0) - (origin[axis] ?? 0)) / (scale[axis] ?? 1))
      }
      return {
        name,
        colour: featureColours.get(name) ?? fallbackColour,
        segments: entry.layers.length,
        extrudedMm: round2(extruded.get(name) ?? 0),
        positions: bytesOf(quantized),
        layers: bytesOf(Uint16Array.from(entry.layers, value => Math.min(65_535, value))),
        filaments: bytesOf(Uint8Array.from(entry.filaments)),
      }
    })
  const lastLayer = runs.reduce((highest, run) => Math.max(highest, run.layer), 0)
  const filled: Array<number> = []
  for (let index = 0; index <= lastLayer; index++) filled.push(round2(layerZ[index] ?? filled[index - 1] ?? 0))
  return { origin, scale, layerZ: filled, features, filamentColours: [...colours], sourceSegments, thinned }
}

/** Every filament the slice uses: slice_info's list when it has one (only the used ones), else the config's lists. */
const readFilaments = (gcode: string, config: Map<string, string>, info: ReturnType<typeof readSliceInfo> | undefined): ReadonlyArray<SliceViewFilament> => {
  const presets = filamentList(config.get('filament_settings_id'))
  const types = filamentList(config.get('filament_type'))
  const colours = filamentList(config.get('filament_colour'))
  const grams = usedPerFilament(gcode, 'g')
  const millimetres = usedPerFilament(gcode, 'mm')
  const fromConfig = (index: number): SliceViewFilament => ({
    index,
    preset: presetName(presets[index - 1]),
    material: types[index - 1] ?? null,
    colour: hexColour(colours[index - 1]),
    grams: grams[index - 1] ?? null,
    metres: millimetres[index - 1] === undefined || millimetres[index - 1] === null ? null : round2((millimetres[index - 1] ?? 0) / 1000),
  })
  if (info !== undefined && info.filaments.length > 0)
    return info.filaments
      .map(filament => {
        const known = fromConfig(filament.index)
        return {
          index: filament.index,
          preset: known.preset,
          material: filament.material ?? known.material,
          colour: filament.colour ?? known.colour,
          grams: filament.grams ?? known.grams,
          metres: filament.metres ?? known.metres,
        }
      })
      .toSorted((left, right) => left.index - right.index)
  const count = Math.max(presets.length, types.length, colours.length, grams.length)
  const all = Array.from({ length: count }, (_, index) => fromConfig(index + 1))
  // Loaded but unused filaments (0 g) are left out, unless that would leave none.
  const used = all.filter(filament => filament.grams !== 0)
  return used.length > 0 ? used : all.slice(0, 1)
}

const readSettings = (config: Map<string, string>) => {
  const plate = config.get('curr_bed_type')
  const out: Array<{ readonly key: string; readonly label: string; readonly value: string }> = []
  for (const [key, label] of keySettings) {
    const raw = key === 'bed' ? (plate === undefined ? undefined : config.get(plateTemperatureKeys.get(plate) ?? '')) : config.get(key)
    const value = raw?.split(',')[0]?.trim()
    if (value === undefined || value === '') continue
    out.push({ key, label, value: key === 'enable_support' || key === 'enable_prime_tower' ? (value === '1' ? 'on' : 'off') : value })
  }
  return out
}

/**
 * Reads a sliced `.gcode.3mf`: plate 1's G-code and `slice_info.config`. `toolpaths: false` skips the paths (a slice's
 * own summary needs only the numbers).
 */
const read = async (input: {
  readonly path: string
  readonly name: string
  readonly bytes: Uint8Array
  readonly toolpaths?: boolean
  readonly budget?: number
}): Promise<SliceView> => {
  const files = await Mesh.unzip(input.bytes, name => name === 'Metadata/plate_1.gcode' || name === 'Metadata/slice_info.config')
  const gcodeBytes = files.get('Metadata/plate_1.gcode')
  if (gcodeBytes === undefined)
    throw new MeshUnreadable('corrupt', `${input.name} holds no Metadata/plate_1.gcode: it is a model, not a slice; slice it to see its paths`)
  const decoder = new TextDecoder()
  const gcode = decoder.decode(gcodeBytes)
  const infoBytes = files.get('Metadata/slice_info.config')
  const info = infoBytes === undefined ? undefined : readSliceInfo(decoder.decode(infoBytes))
  const config = configBlock(gcode)
  const filaments = readFilaments(gcode, config, info)
  const times = /^; model printing time: ([^;\n]+); total estimated time: ([^\n]+)$/mu.exec(gcode.slice(0, 6_000))
  const layers = headerValue(gcode, /^; total layer number: (\d+)/mu)
  const maxZ = headerValue(gcode, /^; max_z_height: ([\d.]+)/mu)
  const knownGrams = filaments.map(filament => filament.grams).filter((value): value is number => value !== null)
  const grams = knownGrams.length > 0 ? round2(knownGrams.reduce((sum, value) => sum + value, 0)) : (info?.weight ?? null)
  const named = filamentList(config.get('filament_colour'))
  const toolCount = Math.max(1, named.length, ...filaments.map(filament => filament.index))
  const colours = Array.from({ length: toolCount }, (_, index) => hexColour(named[index]) ?? filamentPalette[index % filamentPalette.length] ?? fallbackColour)
  return {
    path: input.path,
    name: input.name,
    sizeBytes: input.bytes.byteLength,
    printer: config.get('printer_settings_id') ?? null,
    process: presetName(config.get('print_settings_id')),
    plate: config.get('curr_bed_type') ?? null,
    bed: Presets.bedOf((config.get('printable_area') ?? '').split(','), config.get('printable_height')),
    filaments: [...filaments],
    totalTime: times?.[2]?.trim() ?? null,
    seconds: times?.[2] === undefined ? (info?.prediction ?? null) : secondsOf(times[2]),
    layers: layers === null ? null : Number(layers),
    maxZ: maxZ === null ? null : Number(maxZ),
    grams,
    settings: readSettings(config),
    warnings: info?.warnings ?? [],
    toolpaths: input.toolpaths === false ? null : readToolpaths(gcode, colours, input.budget),
  }
}

/** The quantized toolpaths back as millimetres, in a page: six numbers per segment. */
const decodePositions = (toolpaths: Pick<Toolpaths, 'origin' | 'scale'>, base64: string): Float32Array => {
  const bytes = Base64.decode(base64)
  if (bytes._tag === 'Failure') return new Float32Array(0)
  const copy = new Uint8Array(bytes.success)
  const quantized = new Uint16Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 2))
  const out = new Float32Array(quantized.length)
  const [ox, oy, oz] = toolpaths.origin
  const [sx, sy, sz] = toolpaths.scale
  for (let index = 0; index + 2 < quantized.length; index += 3) {
    out[index] = ox + (quantized[index] ?? 0) * sx
    out[index + 1] = oy + (quantized[index + 1] ?? 0) * sy
    out[index + 2] = oz + (quantized[index + 2] ?? 0) * sz
  }
  return out
}

const decodeUint16 = (base64: string): Uint16Array => {
  const bytes = Base64.decode(base64)
  if (bytes._tag === 'Failure') return new Uint16Array(0)
  const copy = new Uint8Array(bytes.success)
  return new Uint16Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 2))
}

const decodeUint8 = (base64: string): Uint8Array => {
  const bytes = Base64.decode(base64)
  return bytes._tag === 'Failure' ? new Uint8Array(0) : new Uint8Array(bytes.success)
}

/** The slice reader as one namespace: `read` an archive, and the pieces a test or a page needs on their own. */
export class SliceReader {
  static readonly read = read
  static readonly configBlock = configBlock
  static readonly extrusionRuns = extrusionRuns
  static readonly mergeRun = mergeRun
  static readonly readToolpaths = readToolpaths
  static readonly secondsOf = secondsOf
  static readonly decodePositions = decodePositions
  static readonly decodeUint16 = decodeUint16
  static readonly decodeUint8 = decodeUint8
}
