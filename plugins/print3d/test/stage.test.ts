import { assert, describe, it } from '@effect/vitest'
import { Stage } from '../src/ui/stage.ts'
import { ToolpathStage } from '../src/ui/toolpath-stage.ts'

/**
 * Where the 3D view and the Sliced tab put things: the model on the printer's bed as OrcaSlicer's arrange puts a single
 * object (centred, standing on the bed), and the camera framed on what prints rather than on the whole plate.
 */
describe('the stages’ placement', () => {
  const bed = { min: [0, 0], max: [256, 256], height: 250 } as const

  it('centres a model on the bed and stands it on it, wherever its file placed it', () => {
    // An STL modelled at the origin (0..20 × 0..20 × 0..20) moves to the bed's centre, its bottom on the bed.
    assert.deepStrictEqual(Stage.placement({ min: [0, 0, 0], max: [20, 20, 20] }, bed), [118, 118, 0])
    // A slicer's 3MF already around the centre barely moves; one floating at z = 5 comes down.
    assert.deepStrictEqual(Stage.placement({ min: [100, 110, 5], max: [142, 130, 29] }, bed), [7, 8, -5])
    // A bed whose origin is its centre (a delta printer) centres the model on 0, 0.
    assert.deepStrictEqual(Stage.placement({ min: [0, 0, 0], max: [10, 10, 10] }, { min: [-100, -100], max: [100, 100], height: 200 }), [-5, -5, 0])
  })

  it('keeps a 3MF where its file placed it on the bed, as the slice does (no rearranging), only standing it on the bed', () => {
    assert.deepStrictEqual(Stage.placement({ min: [100, 110, 5], max: [142, 130, 29] }, bed, 'keep'), [0, 0, -5])
    // A 3MF modelled off the bed (an exported part at the origin) is centred, as a slice arranges it.
    assert.deepStrictEqual(Stage.placement({ min: [-10, -10, 0], max: [10, 10, 5] }, bed, 'keep'), [128, 128, 0])
  })

  it('frames the parts that print, not the purge line or the prime tower, unless nothing else is there', () => {
    assert.deepStrictEqual(ToolpathStage.framed(['Custom', 'Outer wall', 'Prime tower', 'Sparse infill']), ['Outer wall', 'Sparse infill'])
    assert.deepStrictEqual(ToolpathStage.framed(['Custom', 'Prime tower']), ['Custom', 'Prime tower'])
  })
})
