import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { print3dConfigure, print3dSlice, print3dSliceView } from '../src/contracts.ts'
import { print3dPlugin } from '../src/index.ts'
import { Mesh } from '../src/mesh.ts'
import { Orca } from '../src/orca.ts'
import { SliceReader } from '../src/slice-view.ts'

/**
 * A real slice with the OrcaSlicer this host has (the Flatpak `com.orcaslicer.OrcaSlicer`, 2.4.2 when written): the
 * repository's fixtures sliced for a Bambu Lab X1 Carbon 0.4 nozzle, 0.20mm Standard @BBL X1C, Bambu PLA Basic, and the
 * slice read back by `print3d.sliceView` with its totals checked against the G-code's own header. Skipped, saying why,
 * on a host without OrcaSlicer. The models are copied into a folder of this checkout (under the home folder): the
 * Flatpak cannot see the system's `/tmp`.
 */

const located = await Effect.runPromise(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Orca.locate({ spawner, fs: yield* FileSystem.FileSystem, path: yield* Path.Path })
  }).pipe(Effect.provide(NodeServices.layer)),
)
const absent = 'install' in located ? false : `this proof runs the real OrcaSlicer, which is not installed: ${located.missing}`

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fixtures = yield* path.fromFileUrl(new URL('fixtures/', import.meta.url))
  const root = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(fixtures), prefix: '.slice-run-' })
  for (const name of ['step-block.stl', 'two-colour.3mf']) yield* fs.copyFile(path.join(fixtures, name), path.join(root, name))
  const plugin = definePlugin({
    id: 'test-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root }) })]),
  })
  return { root, plugin, database: path.join(root, 'print3d.db') }
})

/** The G-code header's own numbers, read without the plugin's reader. */
const headerOf = (bytes: Uint8Array) =>
  Effect.promise(async () => {
    const gcode = new TextDecoder().decode((await Mesh.unzip(bytes, name => name === 'Metadata/plate_1.gcode')).get('Metadata/plate_1.gcode'))
    const read = (pattern: RegExp) => pattern.exec(gcode)?.[1] ?? 'missing'
    return {
      layers: Number(read(/^; total layer number: (\d+)$/mu)),
      time: read(/total estimated time: ([^\n]+)$/mu),
      grams: read(/^; filament used \[g\] = ([^\n]+)$/mu)
        .split(',')
        .map(Number),
    }
  })

// Two real slices: each OrcaSlicer run takes a few seconds on the owner's machine, the Flatpak's start included.
const timeout = 180_000

describe.skipIf(absent)('a real OrcaSlicer slice', () => {
  it.live(
    'slices the step block and the two-colour 3MF, and the slice view agrees with the G-code header',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { plugin, database } = yield* workspace
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([plugin, print3dPlugin({ expose: false })])
          const single = yield* kernel.invoke(print3dSlice, { path: 'step-block.stl' })
          assert.strictEqual(single.printer, 'Bambu Lab X1 Carbon 0.4 nozzle')
          assert.strictEqual(single.process, '0.20mm Standard @BBL X1C')
          assert.strictEqual(single.plate, 'Textured PEI Plate')
          assert.isTrue(single.output.endsWith('/step-block.gcode.3mf'))
          const singleHeader = yield* headerOf(yield* fs.readFile(single.output))
          assert.strictEqual(single.layers, singleHeader.layers)
          assert.strictEqual(single.time, singleHeader.time)
          assert.deepStrictEqual(
            single.filaments.map(filament => filament.grams),
            singleHeader.grams,
          )
          assert.deepStrictEqual(
            single.filaments.map(filament => filament.material),
            ['PLA'],
          )

          // The owner's AMS colours, an override, and the two-filament file: two filaments, two weights, the override applied.
          yield* kernel.invoke(print3dConfigure, {
            filaments: [
              { preset: 'Bambu PLA Basic @BBL X1C', colour: '#161616', slot: 'A1' },
              { preset: 'Bambu PLA Basic @BBL X1C', colour: '#F98C36', slot: 'A2' },
            ],
            set: { sparse_infill_density: '25%' },
          })
          const double = yield* kernel.invoke(print3dSlice, { path: 'two-colour.3mf' })
          const view = yield* kernel.invoke(print3dSliceView, { path: double.output })
          const header = yield* headerOf(yield* fs.readFile(double.output))
          assert.strictEqual(view.layers, header.layers)
          assert.strictEqual(view.totalTime, header.time)
          assert.deepStrictEqual(
            view.filaments.map(filament => [filament.index, filament.colour, filament.grams]),
            [
              [1, '#161616', header.grams[0] ?? null],
              [2, '#F98C36', header.grams[1] ?? null],
            ],
          )
          assert.deepInclude(view.settings, { key: 'sparse_infill_density', label: 'Infill', value: '25%' })
          assert.include(view.toolpaths?.features.map(feature => feature.name) ?? [], 'Prime tower', 'two filaments on one plate print a prime tower')
          assert.strictEqual(view.toolpaths?.layerZ.length, header.layers)
          // The setup now holds two filaments; a one-part STL still slices with one, the first.
          const again = yield* kernel.invoke(print3dSlice, { path: 'step-block.stl' })
          assert.deepStrictEqual(
            again.filaments.map(filament => [filament.index, filament.colour]),
            [[1, '#161616']],
          )
          // A 3MF prints where its file placed its objects (base at x 100–120, tower at 130–142): not rearranged, so the
          // 3D view and the slice show the same layout.
          const outer = view.toolpaths?.features.find(feature => feature.name === 'Outer wall')
          const xs =
            outer === undefined || view.toolpaths === null
              ? []
              : [...SliceReader.decodePositions(view.toolpaths, outer.positions)].filter((_, index) => index % 3 === 0)
          assert.approximately(Math.min(...xs), 100, 1)
          assert.approximately(Math.max(...xs), 142, 1)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
