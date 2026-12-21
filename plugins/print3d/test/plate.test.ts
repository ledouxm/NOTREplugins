import { assert, describe, it } from '@effect/vitest'
import { Mesh } from '../src/mesh.ts'
import { crc32, packPlates, plateThreeMf } from '../src/plate.ts'
import { Presets } from '../src/presets.ts'

/**
 * The print plate (`plugins/print3d/src/plate.ts`): parts laid out on the bed without overlapping, spilling onto a
 * second plate when the first is full, turned when only that fits, and written as a 3MF the model reader opens again
 * with every part where the layout put it (so a slice keeps the placement).
 */

/** A closed box `w × d × h` with its corner at `origin`: twelve triangles. */
const box = (w: number, d: number, h: number, origin: readonly [number, number, number] = [0, 0, 0]): Float32Array => {
  const [ox, oy, oz] = origin
  const p = (x: number, y: number, z: number) => [ox + x * w, oy + y * d, oz + z * h]
  const quads = [
    [p(0, 0, 0), p(0, 1, 0), p(1, 1, 0), p(1, 0, 0)],
    [p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1)],
    [p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1)],
    [p(0, 1, 0), p(0, 1, 1), p(1, 1, 1), p(1, 1, 0)],
    [p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0)],
    [p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1)],
  ]
  return new Float32Array(quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d].flat() as Array<number>))
}

const bed = { min: [0, 0] as const, max: [256, 256] as const }

const overlaps = (a: { x: number; y: number; width: number; depth: number }, b: typeof a) =>
  Math.abs(a.x - b.x) * 2 < a.width + b.width && Math.abs(a.y - b.y) * 2 < a.depth + b.depth

describe('print3d plate', () => {
  it('lays copies out on one bed without overlap, inside the margins', () => {
    const packed = packPlates([{ name: 'rail', corners: box(60, 30, 15, [100, 100, 40]), copies: 6 }], bed)
    assert.strictEqual(packed.plates.length, 1)
    const placements = packed.plates[0]?.placements ?? []
    assert.strictEqual(placements.length, 6)
    for (const [index, a] of placements.entries()) {
      assert.isAtLeast(a.x - a.width / 2, 5)
      assert.isAtMost(a.y + a.depth / 2, 251)
      for (const b of placements.slice(index + 1)) assert.isFalse(overlaps(a, b))
    }
  })

  it('keeps clear of an excluded area, as the X1C front-left corner', () => {
    const x1c = { min: [0, 0], max: [256, 256], exclude: [{ min: [0, 0], max: [18, 28] }] } as const
    const packed = packPlates([{ name: 'pied', corners: box(110, 110, 108), copies: 4 }], x1c)
    assert.strictEqual(packed.plates.length, 1)
    const placements = packed.plates[0]?.placements ?? []
    assert.strictEqual(placements.length, 4)
    const zone = { x: 9, y: 14, width: 18, depth: 28 }
    for (const [index, a] of placements.entries()) {
      assert.isFalse(overlaps(a, zone))
      assert.isAtMost(a.x + a.width / 2, 251)
      for (const b of placements.slice(index + 1)) assert.isFalse(overlaps(a, b))
    }
    // Wider than what is left beside the zone: the row starts above it instead.
    const wide = packPlates([{ name: 'plaque', corners: box(240, 60, 4), copies: 1 }], x1c)
    const placed = wide.plates[0]?.placements[0]
    assert.isFalse(placed === undefined || overlaps(placed, zone))
  })

  it('spills onto a second plate and turns what only fits turned', () => {
    const packed = packPlates(
      [
        { name: 'panel', corners: box(200, 120, 6), copies: 3 },
        { name: 'long', corners: box(30, 300, 6), copies: 1 },
        { name: 'huge', corners: box(400, 400, 6), copies: 1 },
      ],
      { min: [0, 0], max: [256, 320] },
    )
    assert.strictEqual(packed.plates.length, 2)
    assert.deepStrictEqual(packed.tooBig.map(part => part.name), ['huge'])
    assert.isFalse(packed.shapes[1]?.turned ?? true)
    const turned = packPlates([{ name: 'long', corners: box(300, 30, 6), copies: 1 }], { min: [0, 0], max: [256, 320] })
    assert.isTrue(turned.plates[0]?.placements[0]?.turned ?? false)
  })

  it('writes a 3MF the reader opens with each copy where it was placed, and a slice keeps it', async () => {
    const packed = packPlates(
      [
        { name: 'equerre', corners: box(40, 40, 30, [-500, 20, 10]), copies: 2 },
        { name: 'cale', corners: box(20, 10, 5), copies: 1 },
      ],
      bed,
    )
    const plate = packed.plates[0]
    assert.isDefined(plate)
    if (plate === undefined) return
    const bytes = plateThreeMf(plate, packed.shapes, 'test')
    const model = await Mesh.parse({ name: 'plate.3mf', bytes })
    assert.strictEqual(model.parts.length, 3)
    assert.strictEqual(model.triangles, 36)
    for (const [index, part] of model.parts.entries()) {
      const placed = plate.placements[index]
      assert.closeTo((part.bounds.min[0] + part.bounds.max[0]) / 2, placed?.x ?? NaN, 1e-3)
      assert.closeTo((part.bounds.min[1] + part.bounds.max[1]) / 2, placed?.y ?? NaN, 1e-3)
      assert.closeTo(part.bounds.min[2], 0, 1e-6)
    }
    assert.isTrue(Presets.keepsPlacement({ format: model.format, bounds: model.bounds, bed }))
  })

  it('computes the ZIP checksum the standard way', () => {
    assert.strictEqual(crc32(new TextEncoder().encode('123456789')), 0xcbf4_3926)
  })
})
