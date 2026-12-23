import { Base64 } from 'effect/encoding'

/**
 * Reading the mesh out of a 3D file, without a dependency: STL (binary and ASCII), 3MF (a ZIP of XML) and OBJ.
 *
 * Everything is in millimetres, in the file's own coordinates: placing the parts on the plate is the caller's job, so a
 * file always reads the same whatever a panel or a slice did to it last. A part keeps the 1-based filament its own file
 * names (a 3MF part's `extruder`), and a file nothing names is one part on filament 1.
 *
 * The triangles handed out are for drawing: at most `displayTriangles`, dropped evenly (never a real decimation) and said
 * so in `notes`, because a slicer reads the file again rather than this. `DecompressionStream` (a browser, Node 18+ and
 * workerd all have it) opens the 3MF, so no zip package is pinned and the same code runs on every host.
 */

/** Triangles one part hands to a viewer; a bigger one is thinned and says so. */
const displayTriangles = 60_000

/** Bytes of a file worth reading as a model: a 3MF of a whole plate stays well under it. */
export const maxModelBytes = 96 * 1024 * 1024

interface Bounds {
  readonly min: readonly [number, number, number]
  readonly max: readonly [number, number, number]
}

interface ParsedPart {
  readonly name: string
  /** 1-based: the filament this part prints with (a 3MF part's `extruder`, else 1). */
  readonly filament: number
  /** `#RRGGBB`, when the file names a colour for it. */
  readonly colour: string | null
  readonly triangles: number
  /** Corners, 9 numbers per triangle (`x y z` three times), thinned to `displayTriangles`. */
  readonly positions: Float32Array
  readonly bounds: Bounds
}

export interface ParsedModel {
  readonly format: 'stl' | '3mf' | 'obj'
  readonly parts: ReadonlyArray<ParsedPart>
  readonly triangles: number
  readonly bounds: Bounds
  /** The highest filament any part names. */
  readonly filaments: number
  readonly notes: ReadonlyArray<string>
}

/** A file that is not a mesh this reader knows, with the reason a person can act on. */
export class MeshUnreadable extends Error {
  readonly reason: 'format' | 'empty' | 'corrupt' | 'too-large'

  constructor(reason: 'format' | 'empty' | 'corrupt' | 'too-large', message: string) {
    super(message)
    this.reason = reason
  }
}

/** The extension a file is read as, `undefined` for one this reader does not know. */
const formatOf = (name: string): 'stl' | '3mf' | 'obj' | undefined => {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return extension === 'stl' || extension === '3mf' || extension === 'obj' ? extension : undefined
}

/** The parts of a model file as it holds them, every triangle kept: what a print plate is written from. */
const rawModel = async (input: {
  readonly name: string
  readonly bytes: Uint8Array
}): Promise<{ readonly format: 'stl' | '3mf' | 'obj'; readonly raw: ReadonlyArray<RawPart> }> => {
  if (input.bytes.length === 0) throw new MeshUnreadable('empty', `${input.name} is empty`)
  if (input.bytes.length > maxModelBytes) throw new MeshUnreadable('too-large', `${input.name} is larger than ${maxModelBytes} bytes`)
  const format = formatOf(input.name)
  if (format === undefined)
    throw new MeshUnreadable('format', `${input.name} is not a model this view reads: STL, 3MF and OBJ open here, and STEP needs the slicer to convert it`)
  const raw =
    format === 'stl'
      ? stlParts(input.bytes, input.name.replace(/\.[^.]+$/u, '') || 'model')
      : format === 'obj'
        ? objParts(input.bytes)
        : await threeMfParts(input.bytes)
  if (raw.every(part => part.triangles === 0)) throw new MeshUnreadable('corrupt', `${input.name} holds no triangle`)
  return { format, raw }
}

/** Reads a model file: the format comes from its name, never from its bytes. */
const parseModel = async (input: { readonly name: string; readonly bytes: Uint8Array }): Promise<ParsedModel> => {
  const { format, raw } = await rawModel(input)
  const parts = raw.map(clean)
  return {
    format,
    parts,
    triangles: parts.reduce((total, part) => total + part.triangles, 0),
    bounds: boundsOf(parts.map(part => part.bounds)),
    filaments: Math.max(1, ...parts.map(part => part.filament)),
    notes: notesOf(raw, parts),
  }
}

/** A part as a reader built it, before the display cap and the bounds. */
interface RawPart {
  readonly name: string
  readonly filament: number
  readonly colour: string | null
  /** `x y z` three times per triangle. */
  readonly corners: ArrayLike<number>
  readonly triangles: number
}

const boundsOf = (bounds: ReadonlyArray<Bounds>): Bounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  for (const box of bounds)
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis] ?? Infinity, box.min[axis] ?? Infinity)
      max[axis] = Math.max(max[axis] ?? -Infinity, box.max[axis] ?? -Infinity)
    }
  return Number.isFinite(min[0]) ? { min, max } : { min: [0, 0, 0], max: [0, 0, 0] }
}

const boundsOfCorners = (corners: ArrayLike<number>): Bounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  for (let index = 0; index + 2 < corners.length; index += 3) {
    for (let axis = 0; axis < 3; axis++) {
      const value = corners[index + axis] ?? 0
      min[axis] = Math.min(min[axis] ?? Infinity, value)
      max[axis] = Math.max(max[axis] ?? -Infinity, value)
    }
  }
  return Number.isFinite(min[0]) ? { min, max } : { min: [0, 0, 0], max: [0, 0, 0] }
}

/** A part with its display triangles: beyond the cap, every `step`-th triangle is kept. */
const clean = (part: RawPart): ParsedPart => {
  const keep = part.triangles > displayTriangles ? Math.ceil(part.triangles / displayTriangles) : 1
  const drawn = keep === 1 ? part.triangles : Math.ceil(part.triangles / keep)
  const positions = new Float32Array(drawn * 9)
  let at = 0
  for (let triangle = 0; triangle < part.triangles; triangle += keep) {
    for (let corner = 0; corner < 9; corner++) positions[at++] = part.corners[triangle * 9 + corner] ?? 0
  }
  return {
    name: part.name,
    filament: part.filament,
    colour: part.colour,
    triangles: part.triangles,
    positions: positions.subarray(0, at),
    bounds: boundsOfCorners(positions.subarray(0, at)),
  }
}

const notesOf = (raw: ReadonlyArray<RawPart>, parts: ReadonlyArray<ParsedPart>): ReadonlyArray<string> => {
  const notes: Array<string> = []
  for (const [index, part] of parts.entries()) {
    const drawn = raw[index]?.triangles ?? 0
    if (part.triangles > displayTriangles)
      notes.push(`${part.name}: drawing ${Math.round((displayTriangles / drawn) * 100)} % of ${drawn} triangles; the slicer reads them all`)
  }
  return notes
}

// ---------------------------------------------------------------- STL

const asciiStl = (text: string, name: string): ReadonlyArray<RawPart> => {
  const corners: Array<number> = []
  let triangles = 0
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/u)
    if (parts[0] !== 'vertex' || parts.length < 4) continue
    corners.push(Number(parts[1]), Number(parts[2]), Number(parts[3]))
    if (corners.length % 9 === 0) triangles += 1
  }
  return [{ name, filament: 1, colour: null, corners, triangles }]
}

const binaryStl = (bytes: Uint8Array, name: string): ReadonlyArray<RawPart> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint32(80, true)
  if (count === 0) throw new MeshUnreadable('corrupt', `${name} is a binary STL whose header says it holds no triangle`)
  const corners = new Float32Array(count * 9)
  let at = 0
  for (let triangle = 0; triangle < count; triangle++) {
    const start = 84 + triangle * 50 + 12
    for (let corner = 0; corner < 9; corner++) corners[at++] = view.getFloat32(start + corner * 4, true)
  }
  return [{ name, filament: 1, colour: null, corners, triangles: count }]
}

const stlParts = (bytes: Uint8Array, name = 'model'): ReadonlyArray<RawPart> => {
  const binary = bytes.length >= 84 && 84 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true) * 50 === bytes.length
  if (binary) return binaryStl(bytes, name)
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(1024, bytes.length))).trimStart()
  if (!head.startsWith('solid')) throw new MeshUnreadable('corrupt', `${name} is neither a binary STL nor an ASCII one (it does not start with "solid")`)
  return asciiStl(new TextDecoder().decode(bytes), name)
}

// ---------------------------------------------------------------- OBJ

const objParts = (bytes: Uint8Array): ReadonlyArray<RawPart> => {
  const vertices: Array<number> = []
  const byName = new Map<string, Array<number>>()
  let current = 'model'
  for (const line of new TextDecoder().decode(bytes).split('\n')) {
    const fields = line.trim().split(/\s+/u)
    if (fields[0] === 'v' && fields.length >= 4) vertices.push(Number(fields[1]), Number(fields[2]), Number(fields[3]))
    else if (fields[0] === 'usemtl' && fields[1] !== undefined) current = fields[1]
    else if (fields[0] === 'f' && fields.length >= 4) {
      const corners = [...byName].find(([name]) => name === current)?.[1] ?? []
      // A face is a fan: `f 1 2 3 4` is two triangles around its first corner. Negative indices count from the end.
      const index = (field: string) => {
        const raw = Number(field.split('/')[0])
        return raw < 0 ? vertices.length / 3 + raw : raw - 1
      }
      const first = index(fields[1] ?? '1')
      for (let corner = 2; corner < fields.length - 1; corner++) {
        const second = index(fields[corner] ?? '1')
        const third = index(fields[corner + 1] ?? '1')
        for (const at of [first, second, third]) corners.push(vertices[at * 3] ?? 0, vertices[at * 3 + 1] ?? 0, vertices[at * 3 + 2] ?? 0)
      }
      byName.set(current, corners)
    }
  }
  return [...byName].map(([name, corners]) => ({ name, filament: 1, colour: null, corners, triangles: Math.floor(corners.length / 9) }))
}

// ---------------------------------------------------------------- 3MF

/** One file of a ZIP: read from its central directory, inflated with `DecompressionStream` when it is deflated. */
const unzip = async (bytes: Uint8Array, wanted: (name: string) => boolean = () => true): Promise<Map<string, Uint8Array>> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = -1
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at--) {
    if (view.getUint32(at, true) === 0x0605_4b50) {
      end = at
      break
    }
  }
  if (end < 0) throw new MeshUnreadable('corrupt', 'the 3MF is not a ZIP archive (no end-of-directory record)')
  const count = view.getUint16(end + 10, true)
  let at = view.getUint32(end + 16, true)
  const files = new Map<string, Uint8Array>()
  const decoder = new TextDecoder()
  for (let entry = 0; entry < count; entry++) {
    if (view.getUint32(at, true) !== 0x0201_4b50) throw new MeshUnreadable('corrupt', 'the 3MF ZIP holds a broken directory entry')
    const method = view.getUint16(at + 10, true)
    const compressed = view.getUint32(at + 20, true)
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLength = view.getUint16(at + 32, true)
    const local = view.getUint32(at + 42, true)
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + extraLength + commentLength
    if (!wanted(name)) continue
    const localNameLength = view.getUint16(local + 26, true)
    const localExtraLength = view.getUint16(local + 28, true)
    const start = local + 30 + localNameLength + localExtraLength
    const data = bytes.subarray(start, start + compressed)
    if (method === 0) files.set(name, data)
    else if (method === 8 && typeof DecompressionStream === 'function')
      files.set(
        name,
        new Uint8Array(await new Response(new Blob([new Uint8Array(data).buffer]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()),
      )
    // Any other method (a 3MF never uses one) is skipped rather than guessed at.
  }
  return files
}

/** A 3MF transform: twelve numbers, the 3×3 matrix by rows then the translation (`m00 m01 m02 … m30 m31 m32`). */
type Matrix = ReadonlyArray<number>
const identity: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]

const matrixOf = (text: string | undefined): Matrix => {
  const numbers = (text ?? '').trim().split(/\s+/u).map(Number)
  return numbers.length === 12 && numbers.every(Number.isFinite) ? numbers : identity
}

/** Corners moved by a 3MF transform: `p' = p × M + t`, as the 3MF core spec multiplies a row vector. */
const transformed = (corners: ReadonlyArray<number>, m: Matrix): Array<number> => {
  if (m === identity) return [...corners]
  const out: Array<number> = Array.from({ length: corners.length })
  for (let at = 0; at + 2 < corners.length; at += 3) {
    const x = corners[at] ?? 0
    const y = corners[at + 1] ?? 0
    const z = corners[at + 2] ?? 0
    out[at] = x * (m[0] ?? 1) + y * (m[3] ?? 0) + z * (m[6] ?? 0) + (m[9] ?? 0)
    out[at + 1] = x * (m[1] ?? 0) + y * (m[4] ?? 1) + z * (m[7] ?? 0) + (m[10] ?? 0)
    out[at + 2] = x * (m[2] ?? 0) + y * (m[5] ?? 0) + z * (m[8] ?? 1) + (m[11] ?? 0)
  }
  return out
}

/** The mesh of one `<object>`: its own vertices and triangles, or the objects its `<components>` name. */
const threeMfParts = async (bytes: Uint8Array): Promise<ReadonlyArray<RawPart>> => {
  const files = await unzip(bytes)
  const decoder = new TextDecoder()
  const modelNames = [...files.keys()].filter(name => /^3D\/.*\.model$/u.test(name)).toSorted()
  if (modelNames.length === 0) throw new MeshUnreadable('corrupt', 'the 3MF holds no 3D model part (3D/*.model)')
  const settings = files.get('Metadata/model_settings.config')
  const settingsXml = settings === undefined ? '' : decoder.decode(settings)
  // A part's filament and name, by object id and part id (`<part id="1"><metadata key="extruder" value="2"/>`).
  const partFilament = new Map<string, number>()
  const partName = new Map<string, string>()
  const objectName = new Map<string, string>()
  for (const object of settingsXml.matchAll(/<object\b[^>]*id="(\d+)"[^>]*>([\s\S]*?)<\/object>/gu)) {
    const id = object[1] ?? ''
    const body = object[2] ?? ''
    for (const metadata of body.matchAll(/<metadata\b[^>]*key="(name|extruder)"[^>]*value="([^"]*)"[^>]*\/?>/gu))
      if (metadata[1] === 'name') objectName.set(id, metadata[2] ?? '')
    for (const part of body.matchAll(/<part\b[^>]*id="(\d+)"[^>]*>([\s\S]*?)<\/part>/gu)) {
      const partId = part[1] ?? ''
      const partBody = part[2] ?? ''
      for (const metadata of partBody.matchAll(/<metadata\b[^>]*key="(name|extruder)"[^>]*value="([^"]*)"[^>]*\/?>/gu)) {
        if (metadata[1] === 'extruder') partFilament.set(`${id}:${partId}`, Math.max(1, Number(metadata[2])))
        if (metadata[1] === 'name') partName.set(`${id}:${partId}`, metadata[2] ?? '')
      }
    }
  }
  const parts: Array<RawPart> = []
  for (const modelName of modelNames) {
    const xml = decoder.decode(files.get(modelName) ?? new Uint8Array())
    const objects = new Map<
      string,
      { readonly corners: Array<number>; readonly triangles: number; readonly components: ReadonlyArray<{ readonly id: string; readonly transform: Matrix }> }
    >()
    for (const object of xml.matchAll(/<object\b[^>]*id="(\d+)"[^>]*>([\s\S]*?)<\/object>/gu)) {
      const id = object[1] ?? ''
      const body = object[2] ?? ''
      const vertices: Array<number> = []
      for (const vertex of body.matchAll(/<vertex\b[^>]*x="([^"]*)"[^>]*y="([^"]*)"[^>]*z="([^"]*)"[^>]*\/?>/gu))
        vertices.push(Number(vertex[1]), Number(vertex[2]), Number(vertex[3]))
      const corners: Array<number> = []
      for (const triangle of body.matchAll(/<triangle\b[^>]*v1="(\d+)"[^>]*v2="(\d+)"[^>]*v3="(\d+)"[^>]*\/?>/gu))
        for (const corner of [triangle[1], triangle[2], triangle[3]])
          corners.push(vertices[Number(corner) * 3] ?? 0, vertices[Number(corner) * 3 + 1] ?? 0, vertices[Number(corner) * 3 + 2] ?? 0)
      const components = [...body.matchAll(/<component\b[^>]*>/gu)].flatMap(match => {
        const objectId = /\bobjectid="([^"]*)"/u.exec(match[0])?.[1]
        return objectId === undefined ? [] : [{ id: objectId, transform: matrixOf(/\btransform="([^"]*)"/u.exec(match[0])?.[1]) }]
      })
      objects.set(id, { corners, triangles: Math.floor(corners.length / 9), components })
    }
    // Where the build plate puts each object (`<build><item objectid transform>`): a slicer's 3MF places its parts there.
    const build = [...xml.matchAll(/<item\b[^>]*>/gu)].flatMap(match => {
      const objectId = /\bobjectid="([^"]*)"/u.exec(match[0])?.[1]
      return objectId === undefined ? [] : [{ id: objectId, transform: matrixOf(/\btransform="([^"]*)"/u.exec(match[0])?.[1]) }]
    })
    const placed = build.length > 0 ? build : [...objects.keys()].map(id => ({ id, transform: identity }))
    for (const { id, transform } of placed) {
      const object = objects.get(id)
      if (object === undefined) continue
      if (object.triangles > 0) {
        const filament = partFilament.get(`${id}:1`) ?? 1
        parts.push({
          name: objectName.get(id) ?? objectName.get(`${id}:1`) ?? partName.get(`${id}:1`) ?? `object ${id}`,
          filament,
          colour: null,
          corners: transformed(object.corners, transform),
          triangles: object.triangles,
        })
        continue
      }
      // An assembly (`<components>`): each component's own object is a part, with its settings if the file names them.
      for (const [index, component] of object.components.entries()) {
        const child = objects.get(component.id)
        if (child === undefined || child.triangles === 0) continue
        const filament =
          partFilament.get(`${component.id}:${index + 1}`) ?? partFilament.get(`${id}:${index + 1}`) ?? partFilament.get(`${component.id}:1`) ?? 1
        const name =
          partName.get(`${component.id}:${index + 1}`) ?? partName.get(`${id}:${index + 1}`) ?? objectName.get(component.id) ?? `object ${component.id}`
        parts.push({
          name,
          filament,
          colour: null,
          corners: transformed(transformed(child.corners, component.transform), transform),
          triangles: child.triangles,
        })
      }
    }
  }
  return parts
}

/**
 * The model files a viewer reads, as one namespace: `Mesh.parse` hands back the parts and their triangles, and
 * `Mesh.encode`/`Mesh.decode` carry the corners between the server and a page as bytes, not as JSON numbers.
 */
export class Mesh {
  /** One part's corners as the base64 of its `Float32Array`: what `print3d.models` hands a page. */
  static encode(positions: Float32Array): string {
    return Base64.encode(new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength))
  }

  /** The reverse, in a page: the corners of a part it was handed. */
  static decode(base64: string): Float32Array {
    const bytes = Base64.decode(base64)
    if (bytes._tag === 'Failure') return new Float32Array(0)
    return new Float32Array(bytes.success.buffer, bytes.success.byteOffset, Math.floor(bytes.success.byteLength / 4))
  }

  /** Reads a model file: the format comes from its name, never from its bytes. */
  static async parse(input: { readonly name: string; readonly bytes: Uint8Array }): Promise<ParsedModel> {
    return parseModel(input)
  }

  /**
   * The parts of a model file with every triangle, not thinned for drawing: what `print3d.plate` lays out and writes
   * again, so the slicer gets the whole mesh.
   */
  static async raw(input: { readonly name: string; readonly bytes: Uint8Array }): Promise<
    ReadonlyArray<{ readonly name: string; readonly filament: number; readonly corners: ArrayLike<number>; readonly triangles: number }>
  > {
    return (await rawModel(input)).raw
  }

  /**
   * The entries of a ZIP (a 3MF, a sliced `.gcode.3mf`) that `wanted` names, inflated: the slice reader opens
   * `Metadata/plate_1.gcode` and `slice_info.config` with the same walk the model reader uses.
   */
  static unzip(bytes: Uint8Array, wanted?: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
    return unzip(bytes, wanted)
  }

  /** The extension a file is read as, `undefined` for one this reader does not know. */
  static formatOf(name: string): 'stl' | '3mf' | 'obj' | undefined {
    return formatOf(name)
  }
}
