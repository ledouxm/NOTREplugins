import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Schema, type Scope, Stream } from 'effect'
import type { PresetEntry, SliceFilament, SliceView } from './contracts.ts'
import { MeshUnreadable } from './mesh.ts'
import { type PresetFile, type PresetKind, type PresetValues, Presets, PresetValues as PresetValuesSchema } from './presets.ts'
import { SliceReader } from './slice-view.ts'

/**
 * The OrcaSlicer CLI on this host: where it is, which presets it ships, and how to run one slice through it.
 *
 * Two installs are looked for, the ones a person actually has: the Flatpak (`com.orcaslicer.OrcaSlicer`, whose presets
 * live in the app's `share/OrcaSlicer/profiles`) and a native `orca-slicer` on `PATH`. Nothing is guessed: a missing
 * install answers the one command that installs it, and a missing preset tree answers which folder was looked for.
 */

/** A preset a person can pick is the contract's own `PresetEntry`; the panel draws it as it comes. */
export type { PresetEntry }

export interface PresetTree {
  readonly printers: ReadonlyArray<PresetEntry>
  readonly processes: ReadonlyArray<PresetEntry>
  readonly filaments: ReadonlyArray<PresetEntry>
}

export interface OrcaInstall {
  /** The command line prefix, `['flatpak', 'run', 'com.orcaslicer.OrcaSlicer']` for the Flatpak. */
  readonly cli: ReadonlyArray<string>
  /** The Flatpak: a slice grants it its job folder (`--filesystem`), because the app's own `/tmp` is private. */
  readonly flatpak: boolean
  readonly version: string
  readonly profilesDir: string | null
}

interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs one program with its arguments and reads all of its output; `undefined` when it could not start at all. */
const run = Effect.fn('print3d run')(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: { readonly program: string; readonly args: ReadonlyArray<string>; readonly env?: Record<string, string>; readonly cwd?: string | undefined },
) {
  const options: ChildProcess.CommandOptions = { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', extendEnv: command.env === undefined }
  const started = yield* Effect.option(
    Effect.scoped(
      Effect.flatMap(
        spawner.spawn(
          ChildProcess.make(command.program, [...command.args], {
            ...options,
            cwd: command.cwd,
            env: command.env,
          }),
        ),
        handle =>
          Effect.all(
            {
              stdout: Stream.runFold(
                handle.stdout,
                () => '',
                (text, chunk) => text + new TextDecoder().decode(chunk),
              ),
              stderr: Stream.runFold(
                handle.stderr,
                () => '',
                (text, chunk) => text + new TextDecoder().decode(chunk),
              ),
              code: handle.exitCode,
            },
            { concurrency: 3 },
          ),
      ),
    ),
  )
  if (started._tag === 'None') return undefined
  return { code: started.value.code ?? -1, stdout: started.value.stdout, stderr: started.value.stderr } satisfies CommandResult
})

/** The version line `orca-slicer --help` starts with (`OrcaSlicer-2.4.2:`), or the whole first line when it does not. */
const versionOf = (help: string): string => {
  const first = help.split('\n')[0]?.trim() ?? ''
  return /^OrcaSlicer-([\w.-]+):$/u.exec(first)?.[1] ?? first.slice(0, 40)
}

/**
 * The OrcaSlicer this host has, or the one next step that installs it. The Flatpak is tried first because it is what the
 * presets come from; a native install is found on `PATH` and its provider's profile folder.
 */
const locate = Effect.fn('print3d locate')(function* (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}): Effect.fn.Return<{ readonly install: OrcaInstall } | { readonly missing: string }> {
  // `flatpak info` names the version and the folder without starting the app (its `--help` writes a `result.json`
  // into whatever folder it was started from).
  const flatpak = yield* run(input.spawner, { program: 'flatpak', args: ['info', '--show-location', 'com.orcaslicer.OrcaSlicer'] })
  if (flatpak !== undefined && flatpak.code === 0) {
    const location = flatpak.stdout.trim()
    const info = yield* run(input.spawner, { program: 'flatpak', args: ['info', 'com.orcaslicer.OrcaSlicer'] })
    const version = /^\s*Version:\s*(\S+)/mu.exec(info?.stdout ?? '')?.[1] ?? 'unknown'
    return {
      install: {
        cli: ['flatpak', 'run', 'com.orcaslicer.OrcaSlicer'],
        flatpak: true,
        version,
        profilesDir: input.path.join(location, 'files/share/OrcaSlicer/profiles'),
      },
    }
  }
  // A native `--help` leaves a `result.json` behind too: it runs in a folder of its own, removed after.
  const native = yield* Effect.scoped(
    Effect.flatMap(input.fs.makeTempDirectoryScoped({ prefix: 'notrecode-orca-help-' }).pipe(Effect.option), folder =>
      run(input.spawner, { program: 'orca-slicer', args: ['--help'], cwd: folder._tag === 'Some' ? folder.value : undefined }),
    ),
  )
  if (native !== undefined && native.code === 0) {
    for (const folder of ['/usr/share/OrcaSlicer/profiles', '/usr/local/share/OrcaSlicer/profiles', '/opt/OrcaSlicer/resources/profiles']) {
      const found = yield* input.fs.exists(folder).pipe(Effect.orElseSucceed(() => false))
      if (found) return { install: { cli: ['orca-slicer'], flatpak: false, version: versionOf(native.stdout), profilesDir: folder } }
    }
    return { install: { cli: ['orca-slicer'], flatpak: false, version: versionOf(native.stdout), profilesDir: null } }
  }
  return {
    missing: 'Install OrcaSlicer and its presets with `flatpak install --user flathub com.orcaslicer.OrcaSlicer`, then open this tab again.',
  }
})

/** Every preset of one kind, across every vendor the install ships (`BBL` is Bambu Lab's). */
const readKind = Effect.fn('print3d presets')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly profilesDir: string
  readonly kind: PresetKind
}): Effect.fn.Return<{ readonly files: ReadonlyArray<PresetFile>; readonly entries: ReadonlyArray<PresetEntry> }> {
  const vendors = yield* Effect.option(input.fs.readDirectory(input.profilesDir))
  if (vendors._tag === 'None') return { files: [], entries: [] }
  const files: Array<PresetFile> = []
  const entries: Array<PresetEntry> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- vendor by vendor, so the list keeps the folder's order
  for (const vendor of vendors.value) {
    const folder = input.path.join(input.profilesDir, vendor, input.kind)
    const present = yield* input.fs.exists(folder).pipe(Effect.orElseSucceed(() => false))
    if (!present) continue
    const names = yield* Effect.option(input.fs.readDirectory(folder))
    if (names._tag === 'None') continue
    // Sequential on purpose: each preset is one file read, and the list stays in the order the folder printed.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one file read per preset, in folder order
    for (const file of names.value.filter(name => name.endsWith('.json')).toSorted()) {
      const text = yield* Effect.option(input.fs.readFileString(input.path.join(folder, file)))
      if (text._tag === 'None') continue
      const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(PresetValuesSchema))(text.value)
      if (decoded._tag === 'None') continue
      const json = decoded.value
      // A template (`"instantiation": "false"`) is a parent, not something a person picks.
      if (json['instantiation'] === 'false') {
        files.push({ id: `${vendor}/${file.replace(/\.json$/u, '')}`, json })
        continue
      }
      const id = `${vendor}/${file.replace(/\.json$/u, '')}`
      files.push({ id, json })
      const material = typeof json['filament_type'] === 'string' ? json['filament_type'].split(';')[0] : undefined
      const colour =
        typeof json['filament_colour'] === 'string'
          ? json['filament_colour'].split(';')[0]
          : typeof json['default_filament_colour'] === 'string'
            ? json['default_filament_colour']
            : undefined
      // SAFETY: a preset entry is these three strings plus the two the file may name, each read as a string above.
      entries.push(
        Object.assign(
          { id, name: typeof json['name'] === 'string' ? json['name'] : file.replace(/\.json$/u, ''), vendor },
          material === undefined ? { material: '' } : { material },
          colour === undefined ? { colour: '' } : { colour },
        ) as PresetEntry,
      )
    }
  }
  return { files, entries }
})

/** Every preset the install ships, by kind, with the files a slice resolves its chains from. */
const readPresets = Effect.fn('print3d read presets')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly install: OrcaInstall
}): Effect.fn.Return<{ readonly presets: PresetTree; readonly files: ReadonlyMap<string, PresetFile> }> {
  const empty = { files: [], entries: [] } as const
  const [machines, processes, filaments] =
    input.install.profilesDir === null
      ? [empty, empty, empty]
      : yield* Effect.all(
          [
            readKind({ ...input, profilesDir: input.install.profilesDir, kind: 'machine' as const }),
            readKind({ ...input, profilesDir: input.install.profilesDir, kind: 'process' as const }),
            readKind({ ...input, profilesDir: input.install.profilesDir, kind: 'filament' as const }),
          ] as const,
          { concurrency: 3 },
        )
  const files = new Map<string, PresetFile>()
  // A preset names its parent by *name*, not by vendor path, and sixty vendors ship a template called
  // `fdm_machine_common`: every file answers `vendor/file` and `vendor/name`, and the bare name only as a last resort
  // (`Presets.lookupFrom` asks the preset's own vendor first).
  const all = [...machines.files, ...processes.files, ...filaments.files]
  for (const file of all) {
    files.set(file.id, file)
    const name = file.json['name']
    const vendor = file.id.slice(0, file.id.indexOf('/'))
    if (typeof name === 'string' && !files.has(`${vendor}/${name}`)) files.set(`${vendor}/${name}`, file)
  }
  for (const file of all) {
    const name = file.json['name']
    if (typeof name === 'string' && !files.has(name)) files.set(name, file)
  }
  const byName = (entries: ReadonlyArray<PresetEntry>) => entries.toSorted((left, right) => left.name.localeCompare(right.name))
  return {
    presets: { printers: byName(machines.entries), processes: byName(processes.entries), filaments: byName(filaments.entries) },
    files,
  }
})

/** One slice: the model, the three presets, the plate, the overrides. */
interface SliceRequest {
  readonly install: OrcaInstall
  readonly files: ReadonlyMap<string, PresetFile>
  readonly model: string
  readonly printer: string
  readonly process: string
  readonly plate: string
  readonly filaments: ReadonlyArray<SliceFilament>
  readonly overrides: Readonly<Record<string, string>>
  /** `false`: the file's own placement is kept (`--arrange 0`, a 3MF whose objects stand on the bed). */
  readonly arrange: boolean
  /** Where the job folder and `<name>.gcode.3mf` go; default the model's own folder. */
  readonly outputDir?: string | undefined
}

interface SliceResult {
  readonly output: string
  /** The sliced file read back, without its paths: the numbers the CLI does not print. */
  readonly view: SliceView
  /** The CLI's own last lines: what it said when it worked or failed. */
  readonly said: ReadonlyArray<string>
}

/** OrcaSlicer's `result.json`: what it says it did, `return_code` 0 when it did. */
const ResultReport = Schema.Struct({
  return_code: Schema.optionalKey(Schema.Number),
  error_string: Schema.optionalKey(Schema.String),
  sliced_plates: Schema.optionalKey(Schema.Array(Schema.Struct({ warning_message: Schema.optionalKey(Schema.String) }))),
})

/** What a CLI return code means, in words, for the codes a person can act on (OrcaSlicer's `CLI_*` constants). */
const returnCodes: ReadonlyMap<number, string> = new Map([
  [-3, 'a file it was given was not found'],
  [-5, 'a preset file was refused'],
  [-16, 'the 3MF names a printer it cannot switch to'],
  [-17, 'the process preset is not compatible with the printer'],
  [-50, 'the model does not fit the plate or is empty'],
])

/**
 * Slices one model with OrcaSlicer and writes `<name>.gcode.3mf` beside it. The presets are resolved here and written
 * flat into a job folder beside the model (the Flatpak's own `/tmp` is private, the model's folder is one it may be
 * granted), the model is copied in, `--slice 0` runs plate 1 and `--export-3mf` writes the result there; the file is
 * moved beside the model and the job folder removed. Nothing leaves the machine: the printer is a preset here, and the
 * Flatpak runs with no network.
 */
const slice = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly request: SliceRequest
}) => Effect.scoped(sliceIn(input))

const sliceIn = Effect.fn('print3d slice')(function* (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly request: SliceRequest
}): Effect.fn.Return<SliceResult, { readonly message: string; readonly hint: string }, Scope.Scope> {
  const { fs, path, request } = input
  const presetOf = (id: string) => {
    const file = request.files.get(id)
    return file === undefined ? undefined : Presets.flatten({ file, lookup: Presets.lookupFrom(request.files, file.id) })
  }
  const broken = (message: string, hint: string) => Effect.fail({ message, hint })
  const process = presetOf(request.process)
  const machine = presetOf(request.printer)
  if (process === undefined)
    return yield* broken(`the process preset ${request.process} is not in OrcaSlicer's install`, 'Pick another process in the Slice tab.')
  if (machine === undefined)
    return yield* broken(`the printer preset ${request.printer} is not in OrcaSlicer's install`, 'Pick another printer in the Slice tab.')
  const filaments: Array<{ readonly choice: SliceFilament; readonly values: Record<string, PresetValues[string]> }> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first missing preset fails the slice, in filament order
  for (const choice of request.filaments) {
    const values = presetOf(choice.preset)
    if (values === undefined)
      return yield* broken(`the filament preset ${choice.preset} is not in OrcaSlicer's install`, 'Pick another filament in the Slice tab.')
    filaments.push({ choice, values })
  }

  // The printer stays a system preset under its shipped name: OrcaSlicer refuses a "User" printer as incompatible with
  // every process, and the process presets name it in `compatible_printers` (DSH's finding, `setup.ts`).
  machine['from'] = 'system'
  process['from'] = 'User'
  process['name'] = `notrecode · ${String(process['name'] ?? request.process)}`
  process['curr_bed_type'] = request.plate
  for (const [key, value] of Object.entries(request.overrides))
    if (Presets.scopeOf(key) === 'process' && !Presets.isProtected(key)) process[key] = Presets.apply(process[key], value)
  for (const [index, filament] of filaments.entries()) {
    filament.values['from'] = 'User'
    // OrcaSlicer keys loaded filaments by name: two filaments of one preset still need two names.
    filament.values['name'] = `notrecode ${index + 1} · ${String(filament.values['name'] ?? filament.choice.preset)}`
    filament.values['filament_colour'] = [filament.choice.colour.toUpperCase()]
    for (const [key, value] of Object.entries(request.overrides))
      if (Presets.scopeOf(key) === 'filament' && !Presets.isProtected(key)) filament.values[key] = Presets.apply(filament.values[key], value)
  }

  const outputDir = request.outputDir ?? path.dirname(request.model)
  const modelName = path.basename(request.model)
  const outputName = `${modelName.replace(/\.[^.]+$/u, '')}.gcode.3mf`
  const unwritable = () => ({
    message: `the slice could not write its job folder in ${outputDir}`,
    hint: 'Slice a model in a folder this server may write to (the thread’s workspace), or copy the model there first.',
  })
  const job = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory: outputDir, prefix: '.print3d-slice-' }).pipe(Effect.mapError(unwritable)),
    // The presets, the copy of the model and the CLI's own data live only for this slice.
    directory => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
  )
  const write = (name: string, json: PresetValues) => fs.writeFileString(path.join(job, name), JSON.stringify(json)).pipe(Effect.mapError(unwritable))
  yield* write('machine.json', machine)
  yield* write('process.json', process)
  const filamentFiles = filaments.map((_, index) => `filament-${index + 1}.json`)
  for (const [index, filament] of filaments.entries()) yield* write(filamentFiles[index] ?? 'filament.json', filament.values)
  const jobModel = path.join(job, modelName)
  yield* fs.copyFile(request.model, jobModel).pipe(Effect.mapError(unwritable))
  yield* fs.makeDirectory(path.join(job, 'out')).pipe(Effect.mapError(unwritable))

  const [program = '', ...prefix] = request.install.cli
  // The Flatpak sees only what it is granted: the job folder, as its home too, and no network.
  const sandbox = request.install.flatpak
    ? [
        `--filesystem=${job}:rw`,
        '--unshare=network',
        `--env=HOME=${job}`,
        `--env=XDG_CONFIG_HOME=${job}/.config`,
        `--env=XDG_CACHE_HOME=${job}/.cache`,
        `--env=XDG_DATA_HOME=${job}/.local/share`,
        `--env=XDG_STATE_HOME=${job}/.local/state`,
      ]
    : []
  const launcher = request.install.flatpak ? [prefix[0] ?? 'run', ...sandbox, ...prefix.slice(1)] : prefix
  const args = [
    ...launcher,
    '--datadir',
    path.join(job, 'data'),
    '--arrange',
    request.arrange ? '1' : '0',
    '--orient',
    '0',
    '--slice',
    '0',
    '--load-settings',
    `${path.join(job, 'machine.json')};${path.join(job, 'process.json')}`,
    '--load-filaments',
    filamentFiles.map(name => path.join(job, name)).join(';'),
    '--outputdir',
    path.join(job, 'out'),
    '--export-3mf',
    outputName,
    jobModel,
  ]
  yield* Effect.annotateCurrentSpan({ 'print3d.printer': request.printer, 'print3d.filaments': filaments.length })
  // Its working folder is the job's: OrcaSlicer drops a log and a `result.json` there whatever `--outputdir` says.
  const ran = yield* run(input.spawner, { program, args, cwd: job })
  if (ran === undefined)
    return yield* broken(
      `OrcaSlicer could not start (${program} was not found)`,
      'Install OrcaSlicer with `flatpak install --user flathub com.orcaslicer.OrcaSlicer`, then retry.',
    )
  const said = `${ran.stdout}\n${ran.stderr}`
    .split('\n')
    .map(line => line.trim().replaceAll(job, '<job>'))
    .filter(line => line !== '')
  const report = yield* fs
    .readFileString(path.join(job, 'out', 'result.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ResultReport))), Effect.option)
  const produced = path.join(job, 'out', outputName)
  const wrote = yield* fs.exists(produced).pipe(Effect.orElseSucceed(() => false))
  const code = report._tag === 'Some' ? (report.value.return_code ?? 0) : ran.code
  if (!wrote || code !== 0) {
    const meaning = returnCodes.get(code)
    return yield* broken(
      `OrcaSlicer could not slice ${modelName}${meaning === undefined ? '' : `: ${meaning}`} (exit ${ran.code}${report._tag === 'Some' && report.value.error_string !== undefined ? `, ${report.value.error_string}` : ''})`,
      code === -17
        ? 'Pick a process made for this printer (its name ends with the printer, like @BBL X1C) in the Slice tab.'
        : 'Read what OrcaSlicer said below; a model that does not fit the plate and a preset made for another printer are the usual causes.',
    )
  }
  const output = path.join(outputDir, outputName)
  yield* fs.copyFile(produced, output).pipe(Effect.mapError(unwritable))
  const bytes = yield* fs.readFile(output).pipe(Effect.mapError(unwritable))
  const view = yield* Effect.tryPromise({
    try: () => SliceReader.read({ path: output, name: outputName, bytes, toolpaths: false }),
    catch: error => ({
      message: `OrcaSlicer wrote ${outputName} but it cannot be read back: ${error instanceof MeshUnreadable || error instanceof Error ? error.message : String(error)}`,
      hint: 'Slice again; if it keeps failing, open the file in OrcaSlicer to see whether it reads there.',
    }),
  })
  const reported = report._tag === 'Some' ? (report.value.sliced_plates ?? []).map(plate => plate.warning_message ?? '').filter(text => text !== '') : []
  return { output, view: { ...view, warnings: [...reported, ...view.warnings] }, said: said.slice(-8) }
})

/**
 * OrcaSlicer's CLI, as one namespace: find the install (`locate`), read the presets it ships (`readPresets`) and run one
 * slice through it (`slice`).
 */
export class Orca {
  static readonly run = run
  static readonly locate = locate
  static readonly readPresets = readPresets
  static readonly slice = slice
}
