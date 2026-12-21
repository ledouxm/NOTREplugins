import { describe, expect, it } from 'vitest'
import type { Scene } from '../src/contracts.ts'
import { applyOps, describeChange, emptyScene, merge3, parseScene, PatchRefused, revisionOf, same, sceneText, stamp } from '../src/merge.ts'

const base: Scene = {
  ...emptyScene({ title: 'Room' }),
  objects: {
    table: { type: 'box', position: [0, 0.375, 0], size: [1.2, 0.75, 0.8], color: '#a0522d' },
    chair: { type: 'box', position: [1, 0.25, 0], size: [0.5, 0.5, 0.5], color: '#ffffff' },
  },
}

describe('parseScene', () => {
  it('reads a written scene back as it was', () => {
    const read = parseScene(sceneText(base))
    expect('scene' in read && read.scene).toEqual(base)
    expect('warnings' in read && read.warnings).toEqual([])
  })

  it('keeps what reads and names what does not', () => {
    const read = parseScene(
      JSON.stringify({
        format: 'scene3d',
        version: 1,
        title: 'T',
        extra: 1,
        objects: { a: { type: 'box', position: [1, 2], color: '#fff', glow: true }, b: { type: 'teapot' }, c: 3 },
      }),
    )
    if (!('scene' in read)) throw new Error(read.error)
    expect(read.scene.objects).toEqual({ a: { type: 'box', color: '#fff' } })
    expect(read.warnings).toHaveLength(5)
  })

  it('refuses what is not a scene', () => {
    expect(parseScene('{')).toHaveProperty('error')
    expect(parseScene('[]')).toHaveProperty('error')
    expect(parseScene('{"format":"gltf"}')).toHaveProperty('error')
  })
})

describe('sceneText and revisionOf', () => {
  it('writes the same scene to the same bytes whatever the key order', () => {
    const shuffled: Scene = { objects: { table: { color: '#a0522d', size: [1.2, 0.75, 0.8], type: 'box', position: [0, 0.375, 0] }, chair: base.objects['chair']! }, title: 'Room', version: 1, format: 'scene3d' }
    expect(sceneText(shuffled)).toBe(sceneText(base))
    expect(revisionOf(sceneText(shuffled))).toBe(revisionOf(sceneText(base)))
    expect(sceneText(base)).toContain('"position": [0, 0.375, 0]')
  })

  it('tells two texts apart', () => {
    expect(revisionOf('a')).not.toBe(revisionOf('b'))
    expect(revisionOf('a')).toHaveLength(28)
  })
})

describe('applyOps', () => {
  it('adds, sets, removes and changes the scene fields in order', () => {
    const { scene, summary } = applyOps(base, [
      { op: 'add', object: { type: 'sphere' } },
      { op: 'add', id: 'lamp', object: { type: 'light', light: 'point', by: 'forged' } },
      { op: 'set', id: 'chair', fields: { color: '#000000', size: null } },
      { op: 'remove', id: 'table' },
      { op: 'meta', fields: { title: 'Studio', grid: false } },
    ])
    expect(Object.keys(scene.objects)).toEqual(['chair', 'sphere-1', 'lamp'])
    expect(scene.objects['lamp']).toEqual({ type: 'light', light: 'point' })
    expect(scene.objects['chair']).toEqual({ type: 'box', position: [1, 0.25, 0], color: '#000000' })
    expect(scene.title).toBe('Studio')
    expect(scene.grid).toBe(false)
    expect(summary).toHaveLength(5)
  })

  it('refuses an edit that names nothing or makes an invalid object', () => {
    expect(() => applyOps(base, [{ op: 'set', id: 'sofa', fields: { color: '#fff' } }])).toThrow(PatchRefused)
    expect(() => applyOps(base, [{ op: 'set', id: 'chair', fields: { position: 'here' } }])).toThrow(PatchRefused)
    expect(() => applyOps(base, [{ op: 'add', id: 'chair', object: { type: 'box' } }])).toThrow(PatchRefused)
    expect(() => applyOps(base, [{ op: 'meta', fields: { colour: 'red' } }])).toThrow(PatchRefused)
  })

  it('takes an object another writer added since the base from the current file', () => {
    const current: Scene = { ...base, objects: { ...base.objects, rug: { type: 'plane', color: '#ccc' } } }
    const { scene } = applyOps(base, [{ op: 'set', id: 'rug', fields: { color: '#f00' } }], current)
    expect(scene.objects['rug']).toEqual({ type: 'plane', color: '#f00' })
  })

  it('keeps the children of a removed group, at the top level', () => {
    const grouped: Scene = { ...base, objects: { g: { type: 'group' }, a: { type: 'box', parent: 'g' } } }
    expect(applyOps(grouped, [{ op: 'remove', id: 'g' }]).scene.objects).toEqual({ a: { type: 'box' } })
  })
})

describe('merge3', () => {
  const edit = (scene: Scene, ops: Parameters<typeof applyOps>[1]) => applyOps(scene, ops).scene

  it('merges changes to different objects and different fields without a conflict', () => {
    const yours = edit(base, [
      { op: 'set', id: 'table', fields: { color: '#000000' } },
      { op: 'add', id: 'lamp', object: { type: 'light' } },
    ])
    const theirs = edit(base, [
      { op: 'set', id: 'table', fields: { position: [2, 0.375, 0] } },
      { op: 'remove', id: 'chair' },
      { op: 'meta', fields: { title: 'Their room' } },
    ])
    const { scene, conflicts } = merge3(base, yours, theirs)
    expect(conflicts).toEqual([])
    expect(scene.objects['table']).toEqual({ type: 'box', position: [2, 0.375, 0], size: [1.2, 0.75, 0.8], color: '#000000' })
    expect(scene.objects['chair']).toBeUndefined()
    expect(scene.objects['lamp']).toEqual({ type: 'light' })
    expect(scene.title).toBe('Their room')
  })

  it('keeps yours on a field both changed and names both values', () => {
    const yours = edit(base, [{ op: 'set', id: 'chair', fields: { color: '#ff0000' } }])
    const theirs = { ...edit(base, [{ op: 'set', id: 'chair', fields: { color: '#00ff00' } }]) }
    const stamped = stamp(theirs, base, 'agent:b')
    const { scene, conflicts } = merge3(base, yours, stamped)
    expect(scene.objects['chair']?.color).toBe('#ff0000')
    expect(conflicts).toEqual([{ object: 'chair', field: 'color', kept: 'yours', yours: '#ff0000', theirs: '#00ff00', by: 'agent:b' }])
  })

  it('keeps an object one side changed and the other removed, and says so', () => {
    const changed = edit(base, [{ op: 'set', id: 'chair', fields: { color: '#123456' } }])
    const removed = edit(base, [{ op: 'remove', id: 'chair' }])
    const theirsChanged = merge3(base, removed, changed)
    expect(theirsChanged.scene.objects['chair']?.color).toBe('#123456')
    expect(theirsChanged.conflicts).toMatchObject([{ object: 'chair', field: '*', kept: 'theirs' }])
    const yoursChanged = merge3(base, changed, removed)
    expect(yoursChanged.scene.objects['chair']?.color).toBe('#123456')
    expect(yoursChanged.conflicts).toMatchObject([{ object: 'chair', field: '*', kept: 'yours' }])
  })

  it('agrees with itself when both made the same change', () => {
    const yours = edit(base, [{ op: 'set', id: 'chair', fields: { color: '#ff0000' } }])
    expect(merge3(base, yours, yours).conflicts).toEqual([])
  })

  it('keeps every object either side has when the base is unknown', () => {
    const yours = edit(base, [{ op: 'remove', id: 'chair' }, { op: 'set', id: 'table', fields: { color: '#000' } }])
    const theirs = edit(base, [{ op: 'add', id: 'rug', object: { type: 'plane' } }])
    const { scene, conflicts } = merge3(undefined, yours, theirs)
    expect(Object.keys(scene.objects).toSorted()).toEqual(['chair', 'rug', 'table'])
    expect(scene.objects['table']?.color).toBe('#000')
    expect(conflicts).toMatchObject([{ object: 'table', field: 'color', kept: 'yours' }])
  })

  it('drops a parent that the other side removed', () => {
    const grouped: Scene = { ...base, objects: { g: { type: 'group' }, a: { type: 'box' } } }
    const yours = edit(grouped, [{ op: 'set', id: 'a', fields: { parent: 'g' } }])
    const theirs = edit(grouped, [{ op: 'remove', id: 'g' }])
    expect(merge3(grouped, yours, theirs).scene.objects).toEqual({ a: { type: 'box' } })
  })
})

describe('stamp and describeChange', () => {
  it('marks only what changed', () => {
    const after = applyOps(base, [{ op: 'set', id: 'chair', fields: { color: '#000' } }]).scene
    const stamped = stamp(after, base, 'agent:a')
    expect(stamped.objects['chair']?.by).toBe('agent:a')
    expect(stamped.objects['table']?.by).toBeUndefined()
    expect(same(stamp(stamped, stamped, 'agent:b'), stamped)).toBe(true)
  })

  it('says what changed in words', () => {
    const after = applyOps(base, [
      { op: 'add', id: 'lamp', object: { type: 'light' } },
      { op: 'remove', id: 'table' },
      { op: 'set', id: 'chair', fields: { color: '#000' } },
    ]).scene
    expect(describeChange(base, after)).toBe('added lamp; changed chair; removed table')
    expect(describeChange(base, base)).toBe('no change')
  })
})
