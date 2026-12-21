import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { makeResolver } from '@notrecode/tools-core/workspace'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import {
  type MeshPart,
  type ModelFile,
  Print3dConfigureRefused,
  Print3dFileRefused,
  type Print3dModel,
  type Print3dSetup,
  Print3dSliceRefused,
  type SliceFilament,
  type SliceOutcome,
  type SliceView,
  type PlateOutcome,
  print3dConfigure,
  print3dPlate,
  print3dFiles,
  print3dModels,
  print3dSetup,
  print3dSlice,
  print3dSliceView,
} from './contracts.ts'
import { Mesh, MeshUnreadable, maxModelBytes } from './mesh.ts'
import { packPlates, plateThreeMf, type PlateInput } from './plate.ts'
import { Orca, type OrcaInstall, type PresetEntry, type PresetTree } from './orca.ts'
import { type PresetFile, Presets, type PresetValues } from './presets.ts'
import { SliceReader } from './slice-view.ts'
import { emptySetup, makeSetupStore, migrations, type SetupRow, type StoredSetup } from './store.ts'
import { modelPathOpener, print3dToolCards, print3dToolViews, viewModelCommand, viewerPanel } from './ui-metadata.ts'

export interface Print3dPluginOptions {
  /** Mark the exposed operations with `exposeTools`. Needs the mcp plugin's `tools.exposed` in the generation. Default true. */
  readonly expose?: boolean | undefined
  /**
   * The OrcaSlicer to use instead of looking for one (the Flatpak, then `orca-slicer` on `PATH`): its command prefix and
   * its preset folder. A host with the slicer somewhere else names it here; tests name a fixture preset tree.
   */
  readonly orca?: { readonly cli: ReadonlyArray<string>; readonly profilesDir: string; readonly flatpak?: boolean; readonly version?: string } | undefined
  /** The plugin's folder, whose built `ui/` (the 3D view and the tool card) it serves through `ui.module`; tests leave it out. */
  readonly uiRoot?: string | undefined
}

/** How long the preset tree is trusted before it is read again: an install does not change mid-session. */
const presetsFreshMillis = 300_000
/** Changes the setup answer lists. */
const historyShown = 20
/** The plate a slice uses when nobody picked one: what a Bambu Lab X1 Carbon ships with. */
const defaultPlate = 'Textured PEI Plate'
/** Distinct colours for filaments nobody gave one: the slicer's own first colours. */
const filamentPalette = ['#F2F2F2', '#E8552D', '#F7C948', '#4A9DE0', '#7BC86C', '#B07BE0', '#E05FA0', '#5FD6C8']

/** `#RRGGBB` from what a preset or a person wrote (`ffffff`, `#FFFFFFFF`), or undefined when it names no colour. */
const hexOf = (value: string | undefined): string | undefined => {
  const match = /^#?([0-9A-Fa-f]{6})(?:[0-9A-Fa-f]{2})?$/u.exec(value?.trim() ?? '')
  return match?.[1] === undefined ? undefined : `#${match[1].toUpperCase()}`
}

/** A record being filled in before it is handed out: the same fields, writable. */
type Draft<Value> = { -readonly [Key in keyof Value]: Value[Key] }
type DraftEntry = Draft<PresetEntry>
type DraftFilament = Draft<SliceFilament>
type DraftSetup = Draft<StoredSetup>

/** The entry whose name matches the first pattern that matches anything: a default a person would have picked. */
const prefer = (entries: ReadonlyArray<PresetEntry>, patterns: ReadonlyArray<RegExp>): PresetEntry | undefined => {
  for (const pattern of patterns) {
    const found = entries.find(entry => pattern.test(entry.name))
    if (found !== undefined) return found
  }
  return entries[0]
}

/** The install and its preset tree at one moment: found, or the one step that installs it. */
type Snapshot =
  | {
      readonly at: number
      readonly kind: 'ready'
      readonly install: OrcaInstall
      readonly presets: PresetTree
      readonly files: ReadonlyMap<string, PresetFile>
      /** Per printer name: the processes and filaments made for it, with each filament's material and colour. */
      readonly compatible: Map<string, { readonly processes: ReadonlyArray<PresetEntry>; readonly filaments: ReadonlyArray<PresetEntry> }>
    }
  | { readonly at: number; readonly kind: 'missing'; readonly hint: string }

type Ready = Extract<Snapshot, { readonly kind: 'ready' }>

/** A setup with every part resolved against the install: what a slice would run with. */
interface Chosen {
  readonly printer: PresetEntry
  readonly process: PresetEntry
  readonly plate: string
  readonly filaments: ReadonlyArray<SliceFilament>
  readonly overrides: Readonly<Record<string, string>>
}

const listOf = (value: PresetValues[string] | undefined): ReadonlyArray<string> => {
  if (value === undefined) return []
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string') return value.split(';').filter(part => part !== '')
  return [String(value)]
}

/** In words, what one configure call changed: `Infill density 15% → 25%`, `Printer → Bambu Lab X1 Carbon 0.4 nozzle`. */
const summaryOf = (before: Chosen | undefined, after: Chosen, labels: (key: string) => string): string => {
  const parts: Array<string> = []
  if (before?.printer.id !== after.printer.id) parts.push(`Printer → ${after.printer.name}`)
  if (before?.process.id !== after.process.id) parts.push(`Process → ${after.process.name}`)
  if (before?.plate !== after.plate) parts.push(`Plate → ${after.plate}`)
  if (JSON.stringify(before?.filaments ?? []) !== JSON.stringify(after.filaments)) parts.push(`Filaments → ${after.filaments.length}`)
  const keys = new Set([...Object.keys(before?.overrides ?? {}), ...Object.keys(after.overrides)])
  for (const key of [...keys].toSorted()) {
    const was = before?.overrides[key]
    const now = after.overrides[key]
    if (was === now) continue
    parts.push(now === undefined ? `${labels(key)} reset` : `${labels(key)} ${was ?? 'preset'} → ${now}`)
  }
  return parts.length === 0 ? 'No change' : parts.join(', ')
}

/**
 * 3D models and their slices: one viewer for STL, 3MF and OBJ, and OrcaSlicer's own CLI behind it. The viewer panel
 * opens in the right dock, draws the parts on the plate, and its Slice tab shows the twelve principal settings with
 * every other preset key one click away; the setup is stored (with its history) so the panel and the agent share it;
 * slicing writes `<name>.gcode.3mf` beside the model and sends nothing to a printer (that is the `printers` plugin's
 * job, through its own operation, which the Print… dialog calls by contract).
 */
/** Folders a model file never lives in, or that hold thousands of files nobody prints. */
const skippedFolders = new Set(['node_modules', '.git', '.jj', '.hg', '.svn', 'dist', 'build', 'target', '.cache', '.direnv', '.venv', '.next', '.turbo'])
const modelFileName = /\.(stl|3mf|obj)$/iu
/** `name.ext` with a short extension: a file, not worth a stat to find out. */
const fileLike = /^[^.].*\.[A-Za-z0-9]{1,5}$/u
const maxListedFolders = 3000
const maxListedDepth = 8

/**
 * Runs `effect` in the thread a call names when the call carries no thread of its own (the web page): paths resolve in
 * that thread's workspace. An agent's call keeps its own thread, so `thread` never widens what it reaches.
 */
const inThread = <A, E, R>(thread: string | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const invocation = yield* CurrentInvocation
    if (thread === undefined || invocation.scope.thread !== undefined) return yield* effect
    return yield* effect.pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }))
  })

export const print3dPlugin = (options: Print3dPluginOptions = {}) =>
  definePlugin({
    id: 'print3d',
    version: '0.2.0',
    operations: [print3dModels, print3dFiles, print3dSetup, print3dConfigure, print3dSlice, print3dSliceView, print3dPlate],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const resolve = yield* makeResolver
      const clock = yield* Clock.Clock
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'print3d', migrations })
      const store = makeSetupStore(sql)
      let cache: Snapshot | undefined

      /** The install and its preset tree, read at most every `presetsFreshMillis`. */
      const presetsNow: Effect.Effect<Snapshot> = Effect.gen(function* () {
        const now = clock.currentTimeMillisUnsafe()
        if (cache !== undefined && now - cache.at < presetsFreshMillis) return cache
        const configured = options.orca
        const located: { readonly install: OrcaInstall } | { readonly missing: string } =
          configured === undefined
            ? yield* Orca.locate({ spawner, fs, path })
            : {
                install: {
                  cli: configured.cli,
                  flatpak: configured.flatpak ?? false,
                  version: configured.version ?? 'configured',
                  profilesDir: configured.profilesDir,
                },
              }
        if (!('install' in located)) {
          cache = { at: now, kind: 'missing', hint: located.missing }
          return cache
        }
        const read = yield* Orca.readPresets({ fs, path, install: located.install })
        cache = { at: now, kind: 'ready', install: located.install, presets: read.presets, files: read.files, compatible: new Map() }
        return cache
      })

      const flat = (snapshot: Ready, id: string) => {
        const file = snapshot.files.get(id)
        return file === undefined ? undefined : Presets.flatten({ file, lookup: Presets.lookupFrom(snapshot.files, file.id) })
      }

      /** The processes and filaments made for one printer (its name in their `compatible_printers`), filaments with material and colour. */
      const compatibleWith = (snapshot: Ready, printer: PresetEntry) => {
        const known = snapshot.compatible.get(printer.name)
        if (known !== undefined) return known
        const fits = (entry: PresetEntry, values: PresetValues | undefined) => {
          const printers = listOf(values?.['compatible_printers'])
          return printers.length === 0 ? entry.vendor === printer.vendor : printers.includes(printer.name)
        }
        const processes = snapshot.presets.processes.filter(entry => fits(entry, flat(snapshot, entry.id)))
        const filaments = snapshot.presets.filaments.flatMap(entry => {
          const values = flat(snapshot, entry.id)
          if (!fits(entry, values)) return []
          const described: DraftEntry = { ...entry }
          const material = listOf(values?.['filament_type'])[0]
          // `default_filament_colour` is often `[""]`: the first colour either list really names.
          const colour = [...listOf(values?.['default_filament_colour']), ...listOf(values?.['filament_colour'])].map(hexOf).find(each => each !== undefined)
          if (material !== undefined) described.material = material
          if (colour !== undefined) described.colour = colour
          else delete described.colour
          return [described]
        })
        const answer = { processes, filaments }
        snapshot.compatible.set(printer.name, answer)
        return answer
      }

      /** The setup a caller states, resolved against the install: the stored values fill what it leaves out, the defaults the rest. */
      const choose = (snapshot: Ready, setup: StoredSetup, modelFilaments = 1): Chosen | undefined => {
        const printer =
          snapshot.presets.printers.find(entry => entry.id === setup.printer || entry.name === setup.printer) ??
          prefer(snapshot.presets.printers, [/^Bambu Lab X1 Carbon 0\.4 nozzle$/u, /X1 Carbon 0\.4/u, /X1 Carbon/u, /Bambu/u])
        if (printer === undefined) return undefined
        const fitting = compatibleWith(snapshot, printer)
        const process =
          fitting.processes.find(entry => entry.id === setup.process || entry.name === setup.process) ??
          snapshot.presets.processes.find(entry => entry.id === setup.process || entry.name === setup.process) ??
          prefer(fitting.processes, [/^0\.20mm Standard @BBL X1C$/u, /^0\.20mm Standard/u, /0\.20mm/u]) ??
          prefer(snapshot.presets.processes, [/0\.20mm Standard/u])
        const fallback = prefer(fitting.filaments, [/^Bambu PLA Basic @BBL X1C$/u, /^Bambu PLA Basic/u, /PLA Basic/u, /PLA/u]) ?? snapshot.presets.filaments[0]
        if (process === undefined || fallback === undefined) return undefined
        const findFilament = (id: string) =>
          fitting.filaments.find(entry => entry.id === id || entry.name === id) ??
          snapshot.presets.filaments.find(entry => entry.id === id || entry.name === id)
        const stated = setup.filaments ?? []
        const count = Math.max(1, modelFilaments, stated.length)
        const filaments = Array.from({ length: count }, (_, index): SliceFilament => {
          const asked = stated[index]
          const entry = (asked === undefined ? undefined : findFilament(asked.preset)) ?? fallback
          const own = index === 0 ? hexOf(entry.colour) : undefined
          const colour = hexOf(asked?.colour) ?? own ?? filamentPalette[index % filamentPalette.length] ?? '#F2F2F2'
          const filament: DraftFilament = { preset: entry.id, colour: colour.toUpperCase() }
          if (asked?.slot !== undefined) filament.slot = asked.slot
          return filament
        })
        const plate = setup.plate !== undefined && Presets.plates.some(candidate => candidate.name === setup.plate) ? setup.plate : defaultPlate
        return { printer, process, plate, filaments, overrides: setup.overrides }
      }

      /** The stored setup with the fields a caller gave over it; its overrides add to the stored ones. */
      const merged = (
        stored: StoredSetup,
        input: {
          readonly printer?: string
          readonly process?: string
          readonly plate?: string
          readonly filaments?: ReadonlyArray<SliceFilament>
          readonly overrides?: Readonly<Record<string, string>>
        },
      ): StoredSetup => {
        const next: DraftSetup = { ...stored, overrides: { ...stored.overrides, ...input.overrides } }
        if (input.printer !== undefined) next.printer = input.printer
        if (input.process !== undefined) next.process = input.process
        if (input.plate !== undefined) next.plate = input.plate
        if (input.filaments !== undefined) next.filaments = input.filaments
        return next
      }

      /** The newest row and the stored setup it holds; the defaults when nothing was ever configured. */
      const current = Effect.map(store.recent(historyShown), rows => ({ rows, setup: rows[0]?.setup ?? emptySetup }))

      const undoableOf = (rows: ReadonlyArray<SetupRow>) => {
        const newest = rows[0]
        // `base` -1 marks an undo that landed on the defaults: there is nothing before it.
        return newest !== undefined && newest.base !== -1
      }

      const answer = (snapshot: Snapshot, setup: StoredSetup, rows: ReadonlyArray<SetupRow>): Print3dSetup => {
        const history = rows.map(row => ({ seq: row.seq, at: row.at, by: row.by, summary: row.summary }))
        const undoable = undoableOf(rows)
        const base = { plates: Presets.plates.map(plate => plate.name), history, undoable, overrides: { ...setup.overrides }, bed: null }
        if (snapshot.kind === 'missing')
          return {
            ...base,
            available: false,
            cli: null,
            version: null,
            hint: snapshot.hint,
            printers: [],
            processes: [],
            filaments: [],
            printer: null,
            process: null,
            plate: setup.plate ?? defaultPlate,
            chosenFilaments: [],
            options: [],
            warnings: [],
          }
        const chosen = choose(snapshot, setup)
        if (chosen === undefined)
          return {
            ...base,
            available: false,
            cli: snapshot.install.cli.join(' '),
            version: snapshot.install.version,
            hint: 'This OrcaSlicer install ships no printer, process or filament preset a slice can use: open OrcaSlicer once so it writes its presets, then open this tab again.',
            printers: [...snapshot.presets.printers],
            processes: [...snapshot.presets.processes],
            filaments: [...snapshot.presets.filaments],
            printer: null,
            process: null,
            plate: setup.plate ?? defaultPlate,
            chosenFilaments: [],
            options: [],
            warnings: [],
          }
        const fitting = compatibleWith(snapshot, chosen.printer)
        const machine = flat(snapshot, chosen.printer.id) ?? {}
        const height = listOf(machine['printable_height'])[0]
        const process = flat(snapshot, chosen.process.id) ?? {}
        const filament = flat(snapshot, chosen.filaments[0]?.preset ?? '') ?? {}
        const options = Presets.optionsOf({ process, filament, overrides: chosen.overrides, plate: chosen.plate })
        const warnings: Array<string> = []
        const bed = options.find(option => option.key === Presets.temperatureKeyOf(chosen.plate))
        if (bed !== undefined && bed.value === '0')
          warnings.push(`This filament is not rated for the ${chosen.plate} (bed temperature 0 °C): pick another plate or set its bed temperature.`)
        const unknown = Object.keys(chosen.overrides).filter(key => !options.some(option => option.key === key))
        if (unknown.length > 0) warnings.push(`Overridden but not defined by these presets, so passed to OrcaSlicer as is: ${unknown.join(', ')}.`)
        return {
          ...base,
          available: true,
          cli: snapshot.install.cli.join(' '),
          version: snapshot.install.version,
          hint: snapshot.install.profilesDir === null ? 'OrcaSlicer was found but its preset folder was not: open the slicer once, then retry.' : '',
          printers: [...snapshot.presets.printers],
          processes: [...fitting.processes],
          filaments: [...fitting.filaments],
          printer: chosen.printer.id,
          process: chosen.process.id,
          plate: chosen.plate,
          bed: Presets.bedOf(listOf(machine['printable_area']), height),
          chosenFilaments: [...chosen.filaments],
          options: [...options],
          warnings,
        }
      }

      const setupOf = Effect.fn('print3d setup')(function* (input: Parameters<typeof merged>[1]) {
        const snapshot = yield* presetsNow
        const nothing: ReadonlyArray<SetupRow> = []
        const now = yield* current.pipe(Effect.orElseSucceed(() => ({ rows: nothing, setup: emptySetup })))
        return answer(snapshot, merged(now.setup, input), now.rows)
      })

      const configure = Effect.fn('print3d configure')(function* (input: typeof print3dConfigure.input.Type) {
        const snapshot = yield* presetsNow
        const now = yield* current
        const by = (yield* CurrentInvocation).participant.id
        const at = yield* Clock.currentTimeMillis
        const newest = now.rows[0]
        if (input.undo === true) {
          if (newest === undefined || !undoableOf(now.rows))
            return yield* new Print3dConfigureRefused({
              message: 'there is no setup change left to undo',
              hint: 'The setup is already the one it started from; change a value to make a new one.',
            })
          const target = newest.base <= 0 ? undefined : yield* store.bySeq(newest.base)
          yield* store.append({ at, by, summary: `Undo: ${newest.summary}`, setup: target?.setup ?? emptySetup, base: target === undefined ? -1 : target.base })
          const after = yield* current
          return answer(snapshot, after.setup, after.rows)
        }
        if (input.plate !== undefined && !Presets.plates.some(plate => plate.name === input.plate))
          return yield* new Print3dConfigureRefused({
            message: `${input.plate} is not a build plate OrcaSlicer knows`,
            hint: `Pick one of: ${Presets.plates.map(plate => plate.name).join(', ')}.`,
          })
        if (snapshot.kind === 'ready') {
          for (const [field, id, entries] of [
            ['printer', input.printer, snapshot.presets.printers],
            ['process', input.process, snapshot.presets.processes],
          ] as const)
            if (id !== undefined && !entries.some(entry => entry.id === id || entry.name === id))
              return yield* new Print3dConfigureRefused({
                message: `no ${field} preset named ${id} is installed`,
                hint: `\`notre print3d setup --json\` lists the ${field} presets this OrcaSlicer ships.`,
              })
          for (const filament of input.filaments ?? [])
            if (!snapshot.presets.filaments.some(entry => entry.id === filament.preset || entry.name === filament.preset))
              return yield* new Print3dConfigureRefused({
                message: `no filament preset named ${filament.preset} is installed`,
                hint: '`notre print3d setup --json` lists the filament presets made for this printer.',
              })
        }
        const overrides: Record<string, string> = input.resetAll === true ? {} : { ...now.setup.overrides }
        for (const key of input.reset ?? []) delete overrides[key]
        for (const [key, raw] of Object.entries<string>(input.set ?? {})) {
          if (Presets.isProtected(key))
            return yield* new Print3dConfigureRefused({
              message: `${key} names or wires a preset and cannot be overridden`,
              hint: 'Pick another preset instead of changing this key.',
            })
          const normalised = Presets.normalise(key, raw)
          if (!normalised.ok)
            return yield* new Print3dConfigureRefused({
              message: normalised.error,
              hint: 'Give a value the option takes; All settings… in the Slice tab shows its preset value.',
            })
          overrides[key] = normalised.value
        }
        const next: StoredSetup = merged({ ...now.setup, overrides: {} }, { ...input, overrides })
        // A value equal to its preset is no override: resetting by typing the preset value leaves nothing behind.
        if (snapshot.kind === 'ready') {
          const chosen = choose(snapshot, next)
          if (chosen !== undefined) {
            const options = Presets.optionsOf({
              process: flat(snapshot, chosen.process.id) ?? {},
              filament: flat(snapshot, chosen.filaments[0]?.preset ?? '') ?? {},
              overrides: {},
              plate: chosen.plate,
            })
            for (const [key, value] of Object.entries(next.overrides)) if (options.find(option => option.key === key)?.preset === value) delete overrides[key]
          }
        }
        const stored: StoredSetup = { ...next, overrides }
        const labels = (key: string) => {
          if (snapshot.kind !== 'ready') return key
          const chosen = choose(snapshot, stored)
          const process = chosen === undefined ? {} : (flat(snapshot, chosen.process.id) ?? {})
          return Presets.optionsOf({ process, filament: {}, plate: chosen?.plate ?? defaultPlate }).find(option => option.key === key)?.label ?? key
        }
        const before = snapshot.kind === 'ready' ? choose(snapshot, now.setup) : undefined
        const after = snapshot.kind === 'ready' ? choose(snapshot, stored) : undefined
        const summary = after === undefined ? 'Setup changed' : summaryOf(before, after, labels)
        yield* store.append({ at, by, summary, setup: stored, base: newest === undefined ? 0 : newest.base === -1 ? 0 : newest.seq })
        yield* Effect.annotateCurrentSpan({ 'print3d.overrides': Object.keys(overrides).length })
        const after2 = yield* current
        return answer(snapshot, after2.setup, after2.rows)
      })

      const refused = (input: string, error: unknown) => {
        // SAFETY: every failure a resolver or a filesystem raises carries these optional fields.
        const detail = error as { readonly _tag?: string; readonly message?: string; readonly hint?: string }
        return new Print3dFileRefused({
          reason: detail._tag === 'PathOutsideWorkspace' ? 'outside-workspace' : 'not-found',
          path: input,
          message: detail.message ?? `the file ${input} cannot be read`,
          hint: detail.hint ?? "Pass a path inside the thread's workspace or the home folder; `notre fs ls` lists what is there.",
        })
      }

      const unreadable = (absolute: string, error: unknown) =>
        error instanceof MeshUnreadable
          ? new Print3dFileRefused({
              reason: error.reason === 'empty' || error.reason === 'corrupt' ? 'unreadable' : error.reason === 'format' ? 'unsupported-format' : error.reason,
              path: absolute,
              message: error.message,
              hint:
                error.reason === 'format'
                  ? 'OrcaSlicer converts STEP and other formats to a 3MF: open the file there, save it as a 3MF, and open that here.'
                  : 'Open the file in OrcaSlicer to see whether it reads there; a truncated file has to come from its source again.',
            })
          : new Print3dFileRefused({
              reason: 'unreadable',
              path: absolute,
              message: `reading ${absolute} failed: ${String(error)}`,
              hint: 'Open the file in OrcaSlicer to see whether it reads there.',
            })

      /** A file of the workspace as bytes, refused with its reason when it is not a readable file under the size cap. */
      const readBytes = Effect.fn('print3d read file')(function* (input: string) {
        const located = yield* resolve(input, 'read').pipe(Effect.mapError(error => refused(input, error)))
        const stat = yield* fs.stat(located.absolute).pipe(Effect.mapError(error => refused(input, error)))
        if (stat.type === 'Directory')
          return yield* new Print3dFileRefused({
            reason: 'unsupported-format',
            path: located.absolute,
            message: `${located.absolute} is a folder, not a file`,
            hint: 'Name a file ending in .stl, .3mf, .obj or .gcode.3mf.',
          })
        if (Number(stat.size) > maxModelBytes)
          return yield* new Print3dFileRefused({
            reason: 'too-large',
            path: located.absolute,
            message: `${located.absolute} is ${Math.round(Number(stat.size) / 1_048_576)} MB, more than this view reads (${maxModelBytes / 1_048_576} MB)`,
            hint: 'Open it in OrcaSlicer itself, or split the plate into smaller files.',
          })
        const bytes = yield* fs.readFile(located.absolute).pipe(Effect.mapError(error => refused(input, error)))
        return { absolute: located.absolute, bytes }
      })

      /**
       * The model files under the thread's workspace, newest first. Ignored folders are walked too (slices land in
       * `.tmp/`), dependency and build folders are not; an entry named like a file (`a.ts`) is not opened as a folder,
       * so the walk stats only folders, model files and names without an extension.
       */
      const listFiles = Effect.fn('print3d list files')(function* (input: { readonly thread?: string; readonly limit?: number }) {
        const root = yield* resolve('.', 'read').pipe(Effect.mapError(error => refused('.', error)))
        const limit = input.limit ?? 50
        const found: Array<ModelFile & { readonly at: number }> = []
        const folders: Array<{ readonly absolute: string; readonly depth: number }> = [{ absolute: root.absolute, depth: 0 }]
        const entriesOf = (folder: { readonly absolute: string; readonly depth: number }) =>
          fs.readDirectory(folder.absolute).pipe(
            Effect.orElseSucceed(() => []),
            Effect.map(names => names.filter(name => modelFileName.test(name) || !(skippedFolders.has(name) || fileLike.test(name)))),
            Effect.flatMap(names =>
              Effect.forEach(
                names,
                name => {
                  const absolute = path.join(folder.absolute, name)
                  return fs.stat(absolute).pipe(
                    Effect.option,
                    Effect.map(info => ({ name, absolute, info })),
                  )
                },
                { concurrency: 16 },
              ),
            ),
          )
        let opened = 0
        // One folder after another, breadth first: the next ones are only known once this one is read.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each folder adds the folders the walk reads next
        for (const folder of folders) {
          if (opened === maxListedFolders) break
          opened += 1
          for (const { name, absolute, info } of yield* entriesOf(folder)) {
            if (info._tag === 'None') continue
            if (info.value.type === 'Directory') {
              if (folder.depth + 1 < maxListedDepth) folders.push({ absolute, depth: folder.depth + 1 })
            } else if (modelFileName.test(name) && info.value.type === 'File')
              found.push({ path: absolute, name, at: info.value.mtime._tag === 'Some' ? info.value.mtime.value.getTime() : 0 })
          }
        }
        yield* Effect.annotateCurrentSpan({ 'print3d.folders': opened, 'print3d.files': found.length })
        found.sort((a, b) => b.at - a.at)
        return {
          files: found.slice(0, limit).map(file => ({ path: file.path, name: file.name })),
          truncated: found.length > limit || opened < folders.length,
        }
      })

      const readModel = Effect.fn('print3d read model')(function* (input: string): Effect.fn.Return<Print3dModel, Print3dFileRefused, Kernel> {
        const { absolute, bytes } = yield* readBytes(input)
        const parsed = yield* Effect.tryPromise({
          try: () => Mesh.parse({ name: path.basename(absolute), bytes }),
          catch: error => unreadable(absolute, error),
        })
        yield* Effect.annotateCurrentSpan({ 'print3d.parts': parsed.parts.length, 'print3d.triangles': parsed.triangles })
        const parts: ReadonlyArray<MeshPart> = parsed.parts.map(part => ({
          name: part.name,
          filament: part.filament,
          colour: part.colour,
          triangles: part.triangles,
          positions: Mesh.encode(part.positions),
          bounds: part.bounds,
        }))
        return {
          path: absolute,
          name: path.basename(absolute),
          format: parsed.format,
          parts,
          triangles: parsed.triangles,
          bounds: parsed.bounds,
          filaments: parsed.filaments,
          sizeBytes: bytes.length,
          notes: [...parsed.notes],
        }
      })

      const readSlice = Effect.fn('print3d read slice')(function* (input: {
        readonly path: string
        readonly toolpaths?: boolean | undefined
      }): Effect.fn.Return<SliceView, Print3dFileRefused, Kernel> {
        const { absolute, bytes } = yield* readBytes(input.path)
        const view = yield* Effect.tryPromise({
          try: () => SliceReader.read({ path: absolute, name: path.basename(absolute), bytes, toolpaths: input.toolpaths !== false }),
          catch: error => unreadable(absolute, error),
        })
        yield* Effect.annotateCurrentSpan({ 'print3d.layers': view.layers ?? 0, 'print3d.features': view.toolpaths?.features.length ?? 0 })
        return view
      })

      /** The bed of a printer preset, as print3d.setup answers it. */
      const bedOfPrinter = (snapshot: Ready, id: string) => {
        const machine = flat(snapshot, id) ?? {}
        return Presets.bedOf(listOf(machine['printable_area']), listOf(machine['printable_height'])[0])
      }

      const runSlice = Effect.fn('print3d slice')(function* (
        input: typeof print3dSlice.input.Type,
      ): Effect.fn.Return<SliceOutcome, Print3dSliceRefused, Kernel> {
        const snapshot = yield* presetsNow
        if (snapshot.kind === 'missing') return yield* new Print3dSliceRefused({ message: 'OrcaSlicer was not found on this host', hint: snapshot.hint })
        // SAFETY: a resolver failure is raised by fs or by the path guard, each carrying a message.
        const messageOf = (error: unknown) => (error as { readonly message?: string }).message ?? 'unknown error'
        // The model is only read, so it may sit in any folder notrecode reads (another project, `~/code/…`).
        const located = yield* resolve(input.path, 'read').pipe(
          Effect.mapError(
            error =>
              new Print3dSliceRefused({
                message: `the model ${input.path} cannot be read here: ${messageOf(error)}`,
                hint: 'Pass a path inside the thread’s workspace or under your home folder (not a hidden folder).',
              }),
          ),
        )
        // The slice is a write: beside the model when the workspace holds that folder, else in the workspace's own
        // `.tmp/print3d/`, so neither a page nor an agent writes outside the thread's workspace.
        const beside = path.join(path.dirname(located.absolute), `${path.basename(located.absolute).replace(/\.[^.]+$/u, '')}.gcode.3mf`)
        const outputDir = yield* resolve(beside, 'write').pipe(
          Effect.map(() => path.dirname(located.absolute)),
          Effect.catch(() =>
            resolve(path.join('.tmp', 'print3d'), 'write').pipe(
              Effect.tap(folder => fs.makeDirectory(folder.absolute, { recursive: true })),
              Effect.map(folder => folder.absolute),
              Effect.mapError(
                error =>
                  new Print3dSliceRefused({
                    message: `the slice of ${located.absolute} has nowhere to go: ${messageOf(error)}`,
                    hint: 'Open the thread on a project folder (`notre threads set-project`), or move the model into it.',
                  }),
              ),
            ),
          ),
        )
        // A 3MF names its filaments per part: the slice loads at least that many, padded from the setup's first.
        const bytes = yield* fs.readFile(located.absolute).pipe(Effect.option)
        const parsed =
          bytes._tag === 'None'
            ? undefined
            : yield* Effect.tryPromise(() => Mesh.parse({ name: path.basename(located.absolute), bytes: bytes.value })).pipe(
                Effect.orElseSucceed(() => undefined),
              )
        const modelFilaments = parsed?.filaments ?? 1
        const stored = yield* current.pipe(
          Effect.map(now => now.setup),
          Effect.orElseSucceed(() => emptySetup),
        )
        const chosen = choose(snapshot, merged(stored, input), modelFilaments)
        if (chosen === undefined)
          return yield* new Print3dSliceRefused({
            message: 'this OrcaSlicer install ships no preset a slice can use',
            hint: 'Open OrcaSlicer once so it writes its presets, then pick a printer, a process and a filament in the Slice tab.',
          })
        const outcome = yield* Orca.slice({
          spawner,
          fs,
          path,
          request: {
            install: snapshot.install,
            files: snapshot.files,
            model: located.absolute,
            outputDir,
            printer: chosen.printer.id,
            process: chosen.process.id,
            plate: chosen.plate,
            filaments: chosen.filaments,
            overrides: chosen.overrides,
            // The same question the 3D view asks, so both show the layout the printer prints.
            arrange: !(
              parsed !== undefined && Presets.keepsPlacement({ format: parsed.format, bounds: parsed.bounds, bed: bedOfPrinter(snapshot, chosen.printer.id) })
            ),
          },
        }).pipe(Effect.mapError(error => new Print3dSliceRefused(error)))
        const view = outcome.view
        yield* Effect.annotateCurrentSpan({ 'print3d.layers': view.layers ?? 0, 'print3d.seconds': view.seconds ?? 0 })
        return {
          output: outcome.output,
          model: located.absolute,
          name: path.basename(outcome.output),
          printer: chosen.printer.name,
          process: chosen.process.name,
          plate: chosen.plate,
          filaments: view.filaments,
          grams: view.grams,
          seconds: view.seconds,
          time: view.totalTime,
          layers: view.layers,
          warnings: view.warnings,
          said: outcome.said,
        }
      })

      /** The bed a plate is laid out on: the stored printer's, else an X1's 256 × 256. */
      const plateBed = Effect.gen(function* () {
        const fallback = { min: [0, 0] as const, max: [256, 256] as const, printer: null }
        const snapshot = yield* presetsNow
        if (snapshot.kind === 'missing') return fallback
        const stored = yield* current.pipe(
          Effect.map(now => now.setup),
          Effect.orElseSucceed(() => emptySetup),
        )
        const chosen = choose(snapshot, stored)
        if (chosen === undefined) return fallback
        const bed = bedOfPrinter(snapshot, chosen.printer.id)
        const excluded = Presets.excludeOf(listOf((flat(snapshot, chosen.printer.id) ?? {})['bed_exclude_area']))
        return bed === null
          ? fallback
          : { min: bed.min, max: bed.max, exclude: excluded === null ? [] : [excluded], printer: chosen.printer.name }
      })

      const makePlate = Effect.fn('print3d plate')(function* (input: typeof print3dPlate.input.Type): Effect.fn.Return<PlateOutcome, Print3dFileRefused, Kernel> {
        const inputs: Array<PlateInput & { readonly source: string }> = []
        for (const item of input.items) {
          const { absolute, bytes } = yield* readBytes(item.path)
          const parts = yield* Effect.tryPromise({ try: () => Mesh.raw({ name: path.basename(absolute), bytes }), catch: error => unreadable(absolute, error) })
          // A file is laid out whole, its parts where the file put them relative to each other.
          const corners = new Float32Array(parts.reduce((total, part) => total + part.corners.length, 0))
          let at = 0
          for (const part of parts) {
            corners.set(part.corners, at)
            at += part.corners.length
          }
          const name = path.basename(absolute).replace(/\.[^.]+$/u, '').replace(/-print$/u, '')
          inputs.push({ name, corners, copies: item.copies ?? 1, source: absolute })
        }
        const bed = yield* plateBed
        const packed = packPlates(inputs, bed, input.gap === undefined ? {} : { gap: input.gap })
        const first = inputs[0]?.source ?? '.'
        const name = input.name ?? 'plate'
        const folder = yield* (input.folder === undefined ? resolve(path.dirname(first), 'write') : resolve(input.folder, 'write')).pipe(
          Effect.catch(error =>
            input.folder === undefined ? resolve(path.join('.tmp', 'print3d'), 'write') : Effect.fail(error),
          ),
          Effect.mapError(error => refused(input.folder ?? first, error)),
        )
        yield* fs.makeDirectory(folder.absolute, { recursive: true }).pipe(Effect.mapError(error => refused(folder.absolute, error)))
        const plates: Array<PlateOutcome['plates'][number]> = []
        for (const [index, plate] of packed.plates.entries()) {
          const file = packed.plates.length === 1 ? `${name}.3mf` : `${name}-${index + 1}.3mf`
          const target = path.join(folder.absolute, file)
          const bytes = plateThreeMf(plate, packed.shapes, `${name} ${index + 1}/${packed.plates.length}`)
          const temporary = `${target}.tmp`
          yield* fs.writeFile(temporary, bytes).pipe(
            Effect.flatMap(() => fs.rename(temporary, target)),
            Effect.mapError(error => refused(target, error)),
          )
          plates.push({
            path: target,
            name: file,
            parts: plate.placements.map(placement => ({
              name: placement.name,
              source: inputs[placement.index]?.source ?? '',
              x: Math.round(placement.x * 10) / 10,
              y: Math.round(placement.y * 10) / 10,
              turned: placement.turned,
            })),
          })
        }
        yield* Effect.annotateCurrentSpan({ 'print3d.plates': plates.length, 'print3d.items': inputs.length })
        return { plates, bed: { min: [bed.min[0], bed.min[1]], max: [bed.max[0], bed.max[1]], printer: bed.printer }, tooBig: packed.tooBig }
      })

      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'print3d', root: options.uiRoot })]
      return [
        ...ui,
        contributeUi({ plugin: 'print3d', entries: [viewerPanel, viewModelCommand, modelPathOpener, ...print3dToolViews, ...print3dToolCards] }),
        contribute(print3dModels).impl({ name: 'viewer', strength: 'default', run: input => inThread(input.thread, readModel(input.path)) }),
        contribute(print3dFiles).impl({ name: 'walk', strength: 'default', run: input => inThread(input.thread, listFiles(input)) }),
        contribute(print3dSetup).impl({ name: 'stored', strength: 'default', run: input => setupOf(input) }),
        contribute(print3dConfigure).impl({ name: 'stored', strength: 'default', run: input => configure(input) }),
        contribute(print3dSlice).impl({ name: 'orca', strength: 'default', run: input => inThread(input.thread, runSlice(input)) }),
        contribute(print3dSliceView).impl({ name: 'reader', strength: 'default', run: input => inThread(input.thread, readSlice(input)) }),
        contribute(print3dPlate).impl({ name: 'shelf', strength: 'default', run: input => inThread(input.thread, makePlate(input)) }),
        ...(options.expose === false
          ? []
          : [
              whenLoaded(
                exposeTools({
                  name: 'print3d',
                  entries: [
                    {
                      _tag: 'Tool',
                      operation: print3dModels.id,
                      title: 'Show a 3D model',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '{name} — {format}, {triangles} triangles in {parts|count} part(s)',
                          { status: 'open it in the 3D view: notre page print3d.view path={path}' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: print3dFiles.id,
                      title: 'List the 3D model files',
                      cli: { capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [{ each: 'files', lines: ['{path}'] }, { status: 'open one in the 3D view: notre page print3d.view path=<path>' }],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: print3dSetup.id,
                      title: 'The slicing setup and its settings',
                      cli: { capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '[[OrcaSlicer {version}]]',
                          '[[{hint}]]',
                          'printer {printer} · process {process} · {plate}',
                          { status: '{options|count} option(s), principal ones first' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: print3dConfigure.id,
                      title: 'Change the slicing setup',
                      cli: { capabilities: [] },
                      render: { _tag: 'Text', lines: ['printer {printer} · process {process} · {plate}', { status: '[[{history|first|pick:summary}]]' }] },
                    },
                    {
                      _tag: 'Tool',
                      operation: print3dSlice.id,
                      title: 'Slice a 3D model',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '{name} — {printer} · {process} · {plate}',
                          '[[{time}]][[ · {layers} layers]][[ · {grams} g]]',
                          { each: 'filaments', lines: ['  filament {index}: [[{material} ]][[{colour} ]][[{grams} g]]'] },
                          '{output}',
                          { status: 'open it: notre page print3d.view path={output}' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: print3dPlate.id,
                      title: 'Lay models out on a print plate',
                      cli: { capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          { each: 'plates', lines: ['{path} — {parts|count} part(s)'] },
                          { each: 'tooBig', lines: [{ status: 'too big for the bed: {name}' }] },
                          { status: 'open one: notre page print3d.view path=<path>' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: print3dSliceView.id,
                      title: 'Read a sliced file',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '{name} — [[{printer}]][[ · {process}]]',
                          '[[{totalTime}]][[ · {layers} layers]][[ · {grams} g]]',
                          { each: 'filaments', lines: ['  filament {index}: [[{material} ]][[{colour} ]][[{grams} g]]'] },
                          { each: 'warnings', lines: [{ status: 'warning: {.}' }] },
                        ],
                      },
                    },
                  ],
                }),
              ),
            ]),
      ]
    }),
  })
