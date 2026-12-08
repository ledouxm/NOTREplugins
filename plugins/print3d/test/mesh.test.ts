import { assert, describe, it } from '@effect/vitest'
import { Mesh, MeshUnreadable } from '../src/mesh.ts'

/**
 * The mesh readers (`plugins/print3d/src/mesh.ts`): an ASCII STL, a binary STL, an OBJ with two materials and a 3MF ZIP
 * built here byte by byte (uncompressed entries, the shape the reader walks: end-of-directory, central directory, local
 * headers). The 3MF case also carries what makes multifilament real: two parts, the second one's `extruder` 2.
 */

const encode = (text: string) => new TextEncoder().encode(text)

const asciiStl = `solid tetra
facet normal 0 0 -1
 outer loop
  vertex 0 0 0
  vertex 10 0 0
  vertex 0 10 0
 endloop
endfacet
facet normal 0 0 1
 outer loop
  vertex 0 0 5
  vertex 0 10 0
  vertex 10 0 0
 endloop
endfacet
endsolid tetra
`

/** A binary STL of `count` triangles, each one the same 10 mm triangle at z = 0, `z` mm apart. */
const binaryStl = (count: number): Uint8Array => {
  const bytes = new Uint8Array(84 + count * 50)
  const view = new DataView(bytes.buffer)
  encode('binary stl made by the test').forEach((byte, at) => {
    bytes[at] = byte
  })
  view.setUint32(80, count, true)
  for (let triangle = 0; triangle < count; triangle++) {
    const at = 84 + triangle * 50
    view.setFloat32(at, 0, true)
    view.setFloat32(at + 4, 0, true)
    view.setFloat32(at + 8, 1, true)
    const corners = [
      [0, 0, triangle],
      [10, 0, triangle],
      [0, 10, triangle],
    ] as const
    for (const [index, corner] of corners.entries()) for (const [axis, value] of corner.entries()) view.setFloat32(at + 12 + index * 12 + axis * 4, value, true)
  }
  return bytes
}

/** A ZIP of stored (method 0) entries: what a 3MF is, minus the deflate. */
const zip = (files: ReadonlyArray<{ readonly name: string; readonly text: string }>): Uint8Array => {
  const chunks: Array<Uint8Array> = []
  const directory: Array<Uint8Array> = []
  let offset = 0
  for (const file of files) {
    const name = encode(file.name)
    const data = encode(file.text)
    const local = new Uint8Array(30 + name.length + data.length)
    const view = new DataView(local.buffer)
    view.setUint32(0, 0x0403_4b50, true)
    view.setUint16(26, name.length, true)
    view.setUint32(18, data.length, true)
    view.setUint32(22, data.length, true)
    local.set(name, 30)
    local.set(data, 30 + name.length)
    chunks.push(local)
    const entry = new Uint8Array(46 + name.length)
    const entryView = new DataView(entry.buffer)
    entryView.setUint32(0, 0x0201_4b50, true)
    entryView.setUint16(10, 0, true)
    entryView.setUint32(20, data.length, true)
    entryView.setUint32(24, data.length, true)
    entryView.setUint16(28, name.length, true)
    entryView.setUint32(42, offset, true)
    entry.set(name, 46)
    directory.push(entry)
    offset += local.length
  }
  const central = new Uint8Array(directory.reduce((total, entry) => total + entry.length, 0))
  let at = 0
  for (const entry of directory) {
    central.set(entry, at)
    at += entry.length
  }
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x0605_4b50, true)
  endView.setUint16(10, files.length, true)
  endView.setUint32(12, central.length, true)
  endView.setUint32(16, offset, true)
  return new Uint8Array([...chunks.flatMap(chunk => [...chunk]), ...central, ...end])
}

const threeMfModel = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter">
 <resources>
  <object id="1" type="model">
   <mesh>
    <vertices>
     <vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/>
    </vertices>
    <triangles>
     <triangle v1="0" v2="1" v3="2"/>
    </triangles>
   </mesh>
  </object>
  <object id="2" type="model">
   <mesh>
    <vertices>
     <vertex x="0" y="0" z="5"/><vertex x="5" y="0" z="5"/><vertex x="0" y="5" z="5"/>
    </vertices>
    <triangles>
     <triangle v1="0" v2="1" v3="2"/>
    </triangles>
   </mesh>
  </object>
 </resources>
 <build><item objectid="1"/><item objectid="2"/></build>
</model>`

const threeMfSettings = `<?xml version="1.0" encoding="UTF-8"?>
<config>
 <object id="2">
  <metadata key="name" value="base"/>
  <part id="1" subtype="normal_part">
   <metadata key="name" value="base"/>
   <metadata key="extruder" value="2"/>
  </part>
 </object>
</config>`

describe('the model readers', () => {
  it('reads an ASCII STL as one part of two triangles', async () => {
    const model = await Mesh.parse({ name: 'tetra.stl', bytes: encode(asciiStl) })
    assert.strictEqual(model.format, 'stl')
    assert.strictEqual(model.parts.length, 1)
    // The one part of an STL is named after its file, never a generic "model" (OpenSCAD writes `solid OpenSCAD_Model`).
    assert.strictEqual(model.parts[0]?.name, 'tetra')
    assert.strictEqual(model.triangles, 2)
    assert.strictEqual(model.parts[0]?.filament, 1)
    assert.strictEqual(model.filaments, 1)
    // Nine numbers per triangle, and the box spans 10 mm on X and Y and 5 mm up.
    assert.strictEqual(model.parts[0]?.positions.length, 18)
    assert.deepStrictEqual(model.bounds.min, [0, 0, 0])
    assert.deepStrictEqual(model.bounds.max, [10, 10, 5])
  })

  it('tells a binary STL from an ASCII one by its length, not its header', async () => {
    const model = await Mesh.parse({ name: 'plate.stl', bytes: binaryStl(3) })
    assert.strictEqual(model.parts[0]?.triangles, 3)
    assert.deepStrictEqual(model.bounds.max, [10, 10, 2])
  })

  it('reads an OBJ as one part per material, triangulating a quad', async () => {
    const obj = ['v 0 0 0', 'v 10 0 0', 'v 10 10 0', 'v 0 10 0', 'usemtl red', 'f 1 2 3 4', 'usemtl blue', 'f 1 2 3'].join('\n')
    const model = await Mesh.parse({ name: 'quad.obj', bytes: encode(obj) })
    assert.deepStrictEqual(
      model.parts.map(part => [part.name, part.triangles]),
      [
        ['red', 2],
        ['blue', 1],
      ],
    )
    assert.strictEqual(model.triangles, 3)
  })

  it('reads a 3MF as its two parts, the second one on filament 2', async () => {
    const bytes = zip([
      { name: '3D/3dmodel.model', text: threeMfModel },
      { name: 'Metadata/model_settings.config', text: threeMfSettings },
    ])
    const model = await Mesh.parse({ name: 'two-colour.3mf', bytes })
    assert.strictEqual(model.format, '3mf')
    assert.deepStrictEqual(
      model.parts.map(part => [part.name, part.filament, part.triangles]),
      [
        ['object 1', 1, 1],
        ['base', 2, 1],
      ],
    )
    // The highest extruder the file names is what the print dialog offers trays for.
    assert.strictEqual(model.filaments, 2)
  })

  it('refuses a file it cannot read, with the reason a person can act on', async () => {
    const refusal = async (name: string, bytes: Uint8Array) => {
      try {
        await Mesh.parse({ name, bytes })
        return undefined
      } catch (error) {
        return error instanceof MeshUnreadable ? error : new MeshUnreadable('corrupt', String(error))
      }
    }
    const empty = await refusal('nothing.stl', new Uint8Array())
    assert.strictEqual(empty?.reason, 'empty')
    const step = await refusal('part.step', encode('ISO-10303-21;'))
    assert.strictEqual(step?.reason, 'format')
    assert.match(step?.message ?? '', /STEP/u)
    const broken = await refusal('broken.stl', encode('this is a text file that is not a mesh' + 'x'.repeat(200)))
    assert.strictEqual(broken?.reason, 'corrupt')
  })
})
