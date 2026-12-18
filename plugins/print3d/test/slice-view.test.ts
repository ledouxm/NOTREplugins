import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Mesh } from '../src/mesh.ts'
import { SliceReader } from '../src/slice-view.ts'

/**
 * The `.gcode.3mf` reader (`src/slice-view.ts`) against a file OrcaSlicer 2.4.2 really wrote: `fixtures/two-colour.gcode.3mf`
 * is `fixtures/two-colour.3mf` sliced for a Bambu Lab X1 Carbon 0.4 nozzle, 0.20mm Standard @BBL X1C, two Bambu PLA Basic
 * (#161616 and #F98C36) on a textured PEI plate. Every total the reader answers is checked against the G-code's own header
 * and footer, read here independently.
 */

const fixture = (name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const file = path.join(yield* path.fromFileUrl(new URL('fixtures/', import.meta.url)), name)
    return { file, bytes: yield* fs.readFile(file) }
  })

describe('the sliced file reader', () => {
  it.effect('reads time, layers, grams per filament and colours that match the G-code header and slice_info', () =>
    Effect.gen(function* () {
      const { file, bytes } = yield* fixture('two-colour.gcode.3mf')
      const view = yield* Effect.promise(() => SliceReader.read({ path: file, name: 'two-colour.gcode.3mf', bytes }))
      // The G-code itself, read without the reader: its header and footer are the ground truth.
      const gcode = new TextDecoder().decode(
        (yield* Effect.promise(() => Mesh.unzip(bytes, name => name === 'Metadata/plate_1.gcode'))).get('Metadata/plate_1.gcode'),
      )
      const header = (pattern: RegExp) => pattern.exec(gcode)?.[1] ?? 'missing'
      assert.strictEqual(String(view.layers), header(/^; total layer number: (\d+)$/mu))
      assert.strictEqual(view.totalTime, header(/total estimated time: ([^\n]+)$/mu))
      assert.strictEqual(view.seconds, 1 * 3600 + 58 * 60 + 48)
      assert.strictEqual(String(view.maxZ?.toFixed(2)), header(/^; max_z_height: ([\d.]+)$/mu))
      const grams = header(/^; filament used \[g\] = ([^\n]+)$/mu)
        .split(',')
        .map(value => Number(value))
      assert.deepStrictEqual(
        view.filaments.map(filament => filament.grams),
        grams,
      )
      assert.strictEqual(view.grams, Math.round(grams.reduce((sum, value) => sum + value, 0) * 100) / 100)
      assert.deepStrictEqual(
        view.filaments.map(filament => [filament.index, filament.material, filament.colour]),
        [
          [1, 'PLA', '#161616'],
          [2, 'PLA', '#F98C36'],
        ],
      )
      assert.strictEqual(view.plate, 'Textured PEI Plate')
      // The bed the file was sliced for, from its config block: what the Sliced tab draws the paths on.
      assert.deepStrictEqual(view.bed, { min: [0, 0], max: [256, 256], height: 250 })
      assert.strictEqual(view.process, '0.20mm Standard @BBL X1C', 'the notrecode prefix a slice adds to its preset names comes off')
      assert.deepInclude(view.settings, { key: 'layer_height', label: 'Layer height (mm)', value: '0.2' })
      assert.include(view.warnings, 'bed temperature too high than filament')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('draws the paths by feature and layer, both filaments, every layer from the first to the last', () =>
    Effect.gen(function* () {
      const { file, bytes } = yield* fixture('two-colour.gcode.3mf')
      const view = yield* Effect.promise(() => SliceReader.read({ path: file, name: 'two-colour.gcode.3mf', bytes }))
      const paths = view.toolpaths
      assert.isNotNull(paths)
      if (paths === null) return
      const names = paths.features.map(feature => feature.name)
      for (const name of ['Outer wall', 'Inner wall', 'Sparse infill', 'Prime tower']) assert.include(names, name)
      assert.strictEqual(paths.layerZ.length, view.layers)
      assert.strictEqual(paths.layerZ[0], 0.2)
      assert.strictEqual(paths.layerZ.at(-1), 24)
      assert.deepStrictEqual(paths.filamentColours.slice(0, 2), ['#161616', '#F98C36'])
      const outer = paths.features.find(feature => feature.name === 'Outer wall')
      assert.isDefined(outer)
      if (outer === undefined) return
      const positions = SliceReader.decodePositions(paths, outer.positions)
      const layers = SliceReader.decodeUint16(outer.layers)
      const filaments = SliceReader.decodeUint8(outer.filaments)
      assert.strictEqual(positions.length, outer.segments * 6)
      assert.strictEqual(layers.length, outer.segments)
      assert.strictEqual(Math.max(...layers), (view.layers ?? 0) - 1)
      assert.deepStrictEqual([...new Set(filaments)].toSorted(), [0, 1], 'the base prints in filament 1, the tower in filament 2')
      // Dequantized, a wall stays on the plate and under the tallest part (24 mm), within the quantization step.
      let top = 0
      for (let index = 2; index < positions.length; index += 3) top = Math.max(top, positions[index] ?? 0)
      assert.approximately(top, 24, 0.01)
      assert.isFalse(paths.thinned)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('cuts the paths to a budget and says so, keeping every layer', async () => {
    const bytes = await Effect.runPromise(fixture('two-colour.gcode.3mf').pipe(Effect.provide(NodeServices.layer)))
    const view = await SliceReader.read({ path: bytes.file, name: 'x', bytes: bytes.bytes, budget: 2_000 })
    const total = view.toolpaths?.features.reduce((sum, feature) => sum + feature.segments, 0) ?? 0
    assert.isAtMost(total, 2_000)
    assert.isTrue(view.toolpaths?.thinned)
    assert.strictEqual(view.toolpaths?.layerZ.length, view.layers)
  })

  it('reads the ;TYPE: and ;LAYER_CHANGE comments PrusaSlicer writes, relative extrusion and arcs', () => {
    const gcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';TYPE:External perimeter',
      'G1 X0 Y0 Z0.2 F600',
      'G1 X10 Y0 E0.5',
      'G1 X10 Y10 E0.5',
      ';TYPE:Solid infill',
      'G1 X0 Y10 E0.5',
      ';LAYER_CHANGE',
      ';Z:0.4',
      'G1 Z0.4',
      ';TYPE:External perimeter',
      'G2 X20 Y10 I5 J0 E1.0',
      'T1',
      'G1 X20 Y0 E0.4',
      'T1000',
      'G1 X0 Y0 E0.4',
    ].join('\n')
    const runs = SliceReader.extrusionRuns(gcode)
    assert.deepStrictEqual(
      runs.runs.map(run => [run.feature, run.layer, run.filament]),
      [
        ['External perimeter', 0, 0],
        ['Solid infill', 0, 0],
        ['External perimeter', 1, 0],
        ['External perimeter', 1, 1],
      ],
    )
    assert.deepStrictEqual(runs.layerZ, [0.2, 0.4])
    // The arc is drawn with chords no longer than 0.6 mm: a half circle of radius 5 is at least 27 of them.
    assert.isAtLeast((runs.runs[2]?.points.length ?? 0) / 3 - 1, 27)
    // T1000 is a Bambu sequence code, not a filament: the last move stays on filament 2 (T1).
    assert.strictEqual(runs.runs.at(-1)?.filament, 1)
    assert.strictEqual(SliceReader.secondsOf('1d 2h 3m 4s'), 93_784)
    assert.strictEqual(SliceReader.secondsOf('34m 5s'), 2045)
    assert.isNull(SliceReader.secondsOf('soon'))
  })
})
