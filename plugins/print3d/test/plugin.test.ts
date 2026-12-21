import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { printersList, printersPrint, printersStatus } from 'notrecode-plugin-printers/contracts'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { print3dConfigure, print3dFiles, print3dModels, print3dSetup, print3dSlice, print3dSliceView } from '../src/contracts.ts'
import { print3dPlugin } from '../src/index.ts'
import { testPrintersPlugin } from './printers-fixture.ts'

/**
 * The plugin through a real kernel: the stored setup with its history and undo, the sliced-file reader as an operation,
 * the model reader, and the UI it declares. OrcaSlicer is the fixture preset tree (`fixtures/profiles`), named through the
 * plugin's own `orca` option, so this runs on a host without the slicer; the real slice is `orca.system.test.ts`.
 */

const agent: Invocation = { participant: { id: 'agent:coder', kind: 'agent' }, scope: {}, correlationId: 'c1' }

/** The registry the web app's layout plugin owns, with no entries of its own: print3d's declarations are all it lists. */
const uiBase = definePlugin({
  id: 'test-ui',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const harness = Effect.gen(function* () {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const fixtures = yield* path.fromFileUrl(new URL('fixtures/', import.meta.url))
  const database = path.join(yield* fs.makeTempDirectoryScoped(), 'print3d.db')
  const root = definePlugin({
    id: 'test-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root: fixtures }) })]),
  })
  return { fixtures, database, root, profiles: path.join(fixtures, 'profiles') }
})

const plugin = (profiles: string) => print3dPlugin({ expose: false, orca: { cli: ['orca-slicer-fixture'], profilesDir: profiles, version: 'fixture' } })

describe('print3d through the kernel', () => {
  it.effect('stores a setup change with who made it, marks it overridden, and undoes it as a new change', () =>
    Effect.gen(function* () {
      const { database, root, profiles } = yield* harness
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, plugin(profiles)])
        const first = yield* kernel.invoke(print3dSetup, {})
        assert.isTrue(first.available)
        assert.strictEqual(first.printer, 'BBL/Bambu Lab X1 Carbon 0.4 nozzle')
        assert.strictEqual(first.process, 'BBL/0.20mm Standard @BBL X1C')
        assert.strictEqual(first.plate, 'Textured PEI Plate')
        assert.deepStrictEqual(first.bed, { min: [0, 0], max: [256, 256], height: 250 }, 'the printer preset’s printable area and height')
        assert.deepStrictEqual(first.chosenFilaments, [{ preset: 'BBL/Bambu PLA Basic @BBL X1C', colour: '#FFFFFF' }])
        assert.deepStrictEqual(
          first.options.filter(option => option.principal).map(option => option.key),
          [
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
            'textured_plate_temp',
          ],
          'the twelve principal options, the bed temperature of the textured plate last',
        )
        assert.isFalse(
          first.options.some(option => option.key === 'machine_start_gcode'),
          'G-code blocks are not settings',
        )
        assert.isFalse(first.undoable)

        const changed = yield* kernel.invoke(print3dConfigure, { set: { sparse_infill_density: '25', wall_loops: '3' } }).pipe(withInvocation(agent))
        const infill = changed.options.find(option => option.key === 'sparse_infill_density')
        assert.deepInclude(infill, { value: '25%', preset: '15%', overridden: true, control: 'percent', group: 'Strength', label: 'Infill density' })
        assert.deepStrictEqual(changed.overrides, { sparse_infill_density: '25%', wall_loops: '3' })
        assert.deepInclude(changed.history[0], { by: 'agent:coder', summary: 'Infill density preset → 25%, Walls preset → 3' })
        assert.isTrue(changed.undoable)

        const plate = yield* kernel.invoke(print3dConfigure, { plate: 'Cool Plate', reset: ['wall_loops'] })
        assert.strictEqual(plate.plate, 'Cool Plate')
        assert.deepStrictEqual(plate.overrides, { sparse_infill_density: '25%' })
        assert.include(
          plate.options.filter(option => option.principal).map(option => option.key),
          'cool_plate_temp',
        )
        assert.strictEqual(plate.history[0]?.summary, 'Plate → Cool Plate, Walls reset')

        // Typing the preset value back is no override.
        const same = yield* kernel.invoke(print3dConfigure, { set: { sparse_infill_density: '15%' } })
        assert.deepStrictEqual(same.overrides, {})

        // Undo walks back one change at a time, each undo a recorded change of its own.
        const undone = yield* kernel.invoke(print3dConfigure, { undo: true })
        assert.deepStrictEqual(undone.overrides, { sparse_infill_density: '25%' })
        assert.strictEqual(undone.history[0]?.summary, 'Undo: Infill density reset')
        const twice = yield* kernel.invoke(print3dConfigure, { undo: true })
        assert.deepStrictEqual(twice.overrides, { sparse_infill_density: '25%', wall_loops: '3' })
        assert.strictEqual(twice.plate, 'Textured PEI Plate')
        const thrice = yield* kernel.invoke(print3dConfigure, { undo: true })
        assert.deepStrictEqual(thrice.overrides, {})
        assert.isFalse(thrice.undoable)
        assert.strictEqual(thrice.history.length, 6, 'three changes and three undos, none rewritten')
        const none = yield* Effect.flip(kernel.invoke(print3dConfigure, { undo: true }))
        assert.strictEqual(none._tag, 'Print3dConfigureRefused')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a value an option does not take, an unknown plate or preset, and a key that wires a preset', () =>
    Effect.gen(function* () {
      const { database, root, profiles } = yield* harness
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, plugin(profiles)])
        const refusals = yield* Effect.all([
          Effect.flip(kernel.invoke(print3dConfigure, { set: { sparse_infill_density: '140' } })),
          Effect.flip(kernel.invoke(print3dConfigure, { set: { sparse_infill_pattern: 'spirals' } })),
          Effect.flip(kernel.invoke(print3dConfigure, { plate: 'Glass' })),
          Effect.flip(kernel.invoke(print3dConfigure, { process: '0.08mm Imaginary' })),
          Effect.flip(kernel.invoke(print3dConfigure, { set: { compatible_printers: 'x' } })),
        ])
        assert.deepStrictEqual(
          refusals.map(error => error.message),
          [
            'Infill density takes a percentage from 0 to 100',
            'Infill pattern takes one of: crosshatch, gyroid, grid, cubic, adaptivecubic, supportcubic, lightning, honeycomb, 3dhoneycomb, triangles, tri-hexagon, rectilinear, alignedrectilinear, zig-zag, line, concentric',
            'Glass is not a build plate OrcaSlicer knows',
            'no process preset named 0.08mm Imaginary is installed',
            'compatible_printers names or wires a preset and cannot be overridden',
          ],
        )
        assert.isFalse((yield* kernel.invoke(print3dSetup, {})).undoable, 'a refused change records nothing')
        // A preset given by its name works as well as by its id, and a preview stores nothing.
        const preview = yield* kernel.invoke(print3dSetup, { process: '0.12mm Fine @BBL X1C' })
        assert.strictEqual(preview.options.find(option => option.key === 'layer_height')?.preset, '0.12')
        assert.strictEqual((yield* kernel.invoke(print3dSetup, {})).process, 'BBL/0.20mm Standard @BBL X1C')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads a model and a sliced file of the workspace, and refuses a model given as a slice', () =>
    Effect.gen(function* () {
      const { database, root, profiles } = yield* harness
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, plugin(profiles)])
        const model = yield* kernel.invoke(print3dModels, { path: 'two-colour.3mf' })
        assert.deepStrictEqual(
          model.parts.map(part => [part.name, part.filament]),
          [
            ['base', 1],
            ['tower', 2],
          ],
        )
        // Each part stands where the file's build plate puts it (`<item transform>`): the tower 30 mm right of the base.
        assert.deepStrictEqual(
          model.parts.map(part => [part.bounds.min[0], part.bounds.max[2]]),
          [
            [100, 12],
            [130, 24],
          ],
        )
        const sliced = yield* kernel.invoke(print3dSliceView, { path: 'two-colour.gcode.3mf', toolpaths: false })
        assert.strictEqual(sliced.layers, 120)
        assert.isNull(sliced.toolpaths)
        assert.deepStrictEqual(
          sliced.filaments.map(filament => filament.grams),
          [10.31, 10.68],
        )
        const wrong = yield* Effect.flip(kernel.invokeEncoded(print3dSliceView.id, { path: 'two-colour.3mf' }))
        assert.strictEqual(wrong._tag, 'InvalidInput', 'a model is not a .gcode.3mf: refused at the boundary')
        const missing = yield* Effect.flip(kernel.invoke(print3dSliceView, { path: 'gone.gcode.3mf' }))
        assert.deepInclude(missing, { _tag: 'Print3dFileRefused', reason: 'not-found' })
        // The fixture slicer does not run: the slice says so with the step that installs one.
        const refused = yield* Effect.flip(kernel.invoke(print3dSlice, { path: 'step-block.stl' }))
        assert.strictEqual(refused._tag, 'Print3dSliceRefused')
        assert.include(refused.hint, 'flatpak install')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('lists the workspace models newest first, ignored folders included, dependency folders and other files left out', () =>
    Effect.gen(function* () {
      const { database, profiles } = yield* harness
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const workspace = yield* fs.makeTempDirectoryScoped()
      const write = (relative: string, at: number) =>
        Effect.gen(function* () {
          const file = path.join(workspace, relative)
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          yield* fs.writeFileString(file, 'solid x\nendsolid x\n')
          yield* fs.utimes(file, new Date(at), new Date(at))
        })
      yield* write('parts/box.stl', 1_000_000)
      yield* write('.tmp/impressions/plate.gcode.3mf', 3_000_000)
      yield* write('parts/lid.3MF', 2_000_000)
      yield* write('node_modules/pkg/fixture.stl', 4_000_000)
      yield* write('notes.md', 5_000_000)
      const root = definePlugin({
        id: 'test-workspace',
        version: '1.0.0',
        operations: [workspaceRoot],
        setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root: workspace }) })]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, plugin(profiles)])
        const listed = yield* kernel.invoke(print3dFiles, {})
        assert.deepStrictEqual(
          listed.files.map(file => file.path),
          ['.tmp/impressions/plate.gcode.3mf', 'parts/lid.3MF', 'parts/box.stl'].map(relative => path.join(workspace, relative)),
        )
        assert.strictEqual(listed.files[0]?.name, 'plate.gcode.3mf')
        assert.isFalse(listed.truncated)
        const first = yield* kernel.invoke(print3dFiles, { limit: 1 })
        assert.deepStrictEqual(
          first.files.map(file => file.name),
          ['plate.gcode.3mf'],
        )
        assert.isTrue(first.truncated)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('declares its panel, tool rows and transcript cards as data, and works beside a printers provider or without one', () =>
    Effect.gen(function* () {
      const { database, root, profiles } = yield* harness
      yield* Effect.gen(function* () {
        const alone = yield* makeKernel([uiBase, root, plugin(profiles)])
        const entries = yield* alone.invoke(uiContributions, {})
        const ours = entries.filter(entry => entry.plugin === 'print3d')
        assert.deepStrictEqual(ours.map(entry => `${entry._tag}:${entry.id}`).toSorted(), [
          'PageCommand:page.print3d.view',
          'PanelKind:print3d.viewer',
          'PathOpener:model',
          'SlotItem:print3d.card.print3d.models',
          'SlotItem:print3d.card.print3d.slice',
          'ToolView:print3d.view.print3d.configure',
          'ToolView:print3d.view.print3d.models',
          'ToolView:print3d.view.print3d.slice',
          'ToolView:print3d.view.print3d.sliceView',
        ])
        const view = ours.find(entry => entry._tag === 'PageCommand')
        assert.isTrue(view?._tag === 'PageCommand' && view.palette === undefined, 'no palette row without a path: it could only be refused')
        assert.strictEqual(view?._tag === 'PageCommand' ? view.rows?.operation : undefined, print3dFiles.id, 'one palette row per model file')
        const missing = yield* Effect.flip(alone.invoke(printersList, {}))
        assert.isDefined(missing, 'with no printers plugin the contract is simply not served: the dialog names the next step')

        // Beside a provider of the printers contract, print3d still slices and reads; the provider answers its contract.
        const both = yield* makeKernel([root, plugin(profiles), testPrintersPlugin()])
        assert.isTrue((yield* both.invoke(print3dSetup, {})).available)
        const printers = yield* both.invoke(printersList, {})
        assert.deepStrictEqual(
          printers.printers.map(printer => printer.name),
          ['Workshop X1C'],
        )
        const status = yield* both.invoke(printersStatus, { printerId: 'x1c' })
        assert.deepStrictEqual(
          status.ams[0]?.trays.map(tray => `${tray.slot} ${tray.material} ${tray.colour}`),
          ['A1 PLA #161616', 'A2 PLA #F98C36', 'A3 PETG #161616', 'A4 PLA #FFFFFF'],
        )
        const plan = yield* both.invoke(printersPrint, {
          printerId: 'x1c',
          file: 'two-colour.gcode.3mf',
          trays: [
            { filament: 1, slot: 'A1' },
            { filament: 2, slot: 'A3' },
          ],
        })
        assert.isFalse(plan.sent)
        assert.isFalse(plan.plan.ready, 'filament 2 is PLA and A3 holds PETG: a check fails and nothing is sent')
        assert.deepStrictEqual(plan.plan.amsMapping, [0, 2])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
