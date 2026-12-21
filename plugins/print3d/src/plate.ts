/**
 * A print plate made of several model files: their parts laid out side by side on the bed (shelf packing, the
 * deepest first), as many plates as they need, each written as a plain 3MF whose build items say where every part
 * stands. A slice of such a file keeps that placement (`Presets.keepsPlacement`), so what the 3D view shows is what
 * prints. Pure: no disk, no Effect; the plugin reads the files and writes the plates.
 */

export interface PlateBed {
  readonly min: readonly [number, number]
  readonly max: readonly [number, number]
  /** Areas nothing may stand on (OrcaSlicer's `bed_exclude_area`, e.g. the X1's front-left corner), as boxes. */
  readonly exclude?: ReadonlyArray<{ readonly min: readonly [number, number]; readonly max: readonly [number, number] }>
}

/** One part to lay out: its full-resolution corners (`x y z` three times per triangle) and how many copies. */
export interface PlateInput {
  readonly name: string
  readonly corners: ArrayLike<number>
  readonly copies: number
}

/** A part ready to place: centred on X and Y, standing on Z = 0, turned a quarter when only that fits. */
interface Shape {
  readonly index: number
  readonly name: string
  readonly corners: Float32Array
  readonly width: number
  readonly depth: number
  readonly height: number
}

export interface Placement {
  /** The input it comes from. */
  readonly index: number
  readonly name: string
  /** The centre of its footprint on the bed. */
  readonly x: number
  readonly y: number
  readonly width: number
  readonly depth: number
  readonly turned: boolean
}

export interface PlateLayout {
  readonly placements: ReadonlyArray<Placement>
}

export interface PackOutcome {
  readonly plates: ReadonlyArray<PlateLayout>
  /** The local shape of every input (centred, on Z = 0, turned when it had to be), by input index. */
  readonly shapes: ReadonlyArray<{ readonly corners: Float32Array; readonly turned: boolean } | undefined>
  /** Inputs whose footprint fits no way on the bed. */
  readonly tooBig: ReadonlyArray<{ readonly name: string; readonly width: number; readonly depth: number }>
}

const boxOf = (corners: ArrayLike<number>) => {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (let at = 0; at + 2 < corners.length; at += 3)
    for (let axis = 0; axis < 3; axis++) {
      const value = corners[at + axis] ?? 0
      if (value < (min[axis] ?? 0)) min[axis] = value
      if (value > (max[axis] ?? 0)) max[axis] = value
    }
  return { min, max }
}

/** The corners centred on X and Y, the lowest point on Z = 0, and turned a quarter around Z when `turn`. */
const shapeOf = (index: number, input: PlateInput, turn: boolean): Shape => {
  const { min, max } = boxOf(input.corners)
  const cx = ((min[0] ?? 0) + (max[0] ?? 0)) / 2
  const cy = ((min[1] ?? 0) + (max[1] ?? 0)) / 2
  const z0 = min[2] ?? 0
  const corners = new Float32Array(input.corners.length)
  for (let at = 0; at + 2 < input.corners.length; at += 3) {
    const x = (input.corners[at] ?? 0) - cx
    const y = (input.corners[at + 1] ?? 0) - cy
    corners[at] = turn ? -y : x
    corners[at + 1] = turn ? x : y
    corners[at + 2] = (input.corners[at + 2] ?? 0) - z0
  }
  const width = (max[0] ?? 0) - (min[0] ?? 0)
  const depth = (max[1] ?? 0) - (min[1] ?? 0)
  return { index, name: input.name, corners, width: turn ? depth : width, depth: turn ? width : depth, height: (max[2] ?? 0) - z0 }
}

/**
 * Lays the inputs out on as many beds as they need: rows from the front left, the deepest parts first, `gap` between
 * parts and `margin` from the edges. A part wider than the bed but not deeper is turned a quarter. A part that would
 * stand on an excluded area moves right past it (or to the next row); one that fits nowhere beside it on an empty
 * bed is placed as if there were none, for the slicer to report.
 */
export const packPlates = (inputs: ReadonlyArray<PlateInput>, bed: PlateBed, options: { readonly gap?: number; readonly margin?: number } = {}): PackOutcome => {
  const gap = options.gap ?? 6
  const margin = options.margin ?? 5
  const left = bed.min[0] + margin
  const front = bed.min[1] + margin
  const usableWidth = bed.max[0] - bed.min[0] - 2 * margin
  const usableDepth = bed.max[1] - bed.min[1] - 2 * margin
  // Excluded areas in the layout's coordinates (from the margins' corner).
  const zones = (bed.exclude ?? []).map(zone => ({ min: [zone.min[0] - left, zone.min[1] - front], max: [zone.max[0] - left, zone.max[1] - front] }) as const)
  const zoneUnder = (x: number, y: number, width: number, depth: number) =>
    zones.find(zone => x < zone.max[0] + gap && x + width > zone.min[0] - gap && y < zone.max[1] + gap && y + depth > zone.min[1] - gap)
  const shapes: Array<{ readonly corners: Float32Array; readonly turned: boolean } | undefined> = []
  const tooBig: Array<{ readonly name: string; readonly width: number; readonly depth: number }> = []
  const copies: Array<Shape & { readonly turned: boolean }> = []
  for (const [index, input] of inputs.entries()) {
    const straight = shapeOf(index, input, false)
    const fits = (shape: Shape) => shape.width <= usableWidth && shape.depth <= usableDepth
    const turned = !fits(straight) && fits(shapeOf(index, input, true))
    const shape = turned ? shapeOf(index, input, true) : straight
    if (!fits(shape)) {
      tooBig.push({ name: input.name, width: straight.width, depth: straight.depth })
      shapes.push(undefined)
      continue
    }
    shapes.push({ corners: shape.corners, turned })
    for (let copy = 0; copy < Math.max(1, Math.floor(input.copies)); copy++) copies.push({ ...shape, turned })
  }
  copies.sort((a, b) => b.depth - a.depth || b.width - a.width)
  const plates: Array<Array<Placement>> = []
  let plate: Array<Placement> = []
  let x = 0
  let rowY = 0
  let rowDepth = 0
  for (const shape of copies) {
    let avoid = zones.length > 0
    for (;;) {
      if (x > 0 && x + shape.width > usableWidth) {
        rowY += rowDepth + gap
        x = 0
        rowDepth = 0
      }
      if (rowY + shape.depth > usableDepth) {
        if (plate.length === 0) {
          // Nowhere beside the excluded areas on an empty bed: back to the corner, zones ignored.
          avoid = false
          x = 0
          rowY = 0
          rowDepth = 0
          break
        }
        plates.push(plate)
        plate = []
        x = 0
        rowY = 0
        rowDepth = 0
      }
      const zone = avoid ? zoneUnder(x, rowY, shape.width, shape.depth) : undefined
      if (zone === undefined) break
      x = Math.max(x, zone.max[0] + gap)
      if (x + shape.width > usableWidth && rowDepth === 0) {
        // Nothing in this row yet and no room past the zone: start the row below it.
        rowY = zone.max[1] + gap
        x = 0
      }
    }
    plate.push({
      index: shape.index,
      name: shape.name,
      x: left + x + shape.width / 2,
      y: front + rowY + shape.depth / 2,
      width: shape.width,
      depth: shape.depth,
      turned: shape.turned,
    })
    x += shape.width + gap
    rowDepth = Math.max(rowDepth, shape.depth)
  }
  if (plate.length > 0) plates.push(plate)
  return { plates: plates.map(placements => ({ placements })), shapes, tooBig }
}

// ---------------------------------------------------------------- 3MF

const escapeXml = (text: string) => text.replace(/[<>&"']/gu, char => `&#${char.charCodeAt(0)};`)

const number = (value: number) => {
  const rounded = Math.round(value * 1e5) / 1e5
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

/** One `<object>`'s mesh: shared vertices (so the slicer sees a closed solid), then the triangles that name them. */
const meshXml = (corners: Float32Array): string => {
  const index = new Map<string, number>()
  const vertices: Array<string> = []
  const triangles: Array<string> = []
  const corner = (at: number) => {
    const key = `${number(corners[at] ?? 0)} ${number(corners[at + 1] ?? 0)} ${number(corners[at + 2] ?? 0)}`
    let found = index.get(key)
    if (found === undefined) {
      found = vertices.length
      index.set(key, found)
      const [x, y, z] = key.split(' ')
      vertices.push(`<vertex x="${x}" y="${y}" z="${z}"/>`)
    }
    return found
  }
  for (let at = 0; at + 8 < corners.length; at += 9) {
    const a = corner(at)
    const b = corner(at + 3)
    const c = corner(at + 6)
    if (a !== b && b !== c && a !== c) triangles.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`)
  }
  return `<mesh><vertices>${vertices.join('')}</vertices><triangles>${triangles.join('')}</triangles></mesh>`
}

/**
 * A 3MF of one plate: one `<object>` per distinct part, one build `<item>` per copy, moved to where the layout put it.
 */
export const plateThreeMf = (plate: PlateLayout, shapes: PackOutcome['shapes'], title: string): Uint8Array => {
  const used = [...new Set(plate.placements.map(placement => placement.index))]
  const objectId = new Map(used.map((index, at) => [index, at + 1]))
  const objects = used.map(index => {
    const shape = shapes[index]
    const name = plate.placements.find(placement => placement.index === index)?.name ?? `part ${index + 1}`
    return `<object id="${objectId.get(index)}" name="${escapeXml(name)}" type="model">${meshXml(shape?.corners ?? new Float32Array())}</object>`
  })
  const items = plate.placements.map(
    placement => `<item objectid="${objectId.get(placement.index)}" transform="1 0 0 0 1 0 0 0 1 ${number(placement.x)} ${number(placement.y)} 0" printable="1"/>`,
  )
  const model = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    `<metadata name="Title">${escapeXml(title)}</metadata>`,
    '<metadata name="Application">notrecode print3d.plate</metadata>',
    `<resources>${objects.join('')}</resources>`,
    `<build>${items.join('')}</build>`,
    '</model>',
  ].join('\n')
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'
  const encoder = new TextEncoder()
  return zipStored([
    { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
    { name: '_rels/.rels', data: encoder.encode(rels) },
    { name: '3D/3dmodel.model', data: encoder.encode(model) },
  ])
}

// ---------------------------------------------------------------- ZIP

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export const crc32 = (data: Uint8Array): number => {
  let crc = 0xffff_ffff
  for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffff_ffff) >>> 0
}

/**
 * A ZIP whose entries are stored, not deflated: every reader opens it, and a page can build one for a bundle of cut
 * files with the same few lines.
 */
export const zipStored = (entries: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array }>): Uint8Array => {
  const encoder = new TextEncoder()
  const locals: Array<Uint8Array> = []
  const centrals: Array<Uint8Array> = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const crc = crc32(entry.data)
    const local = new Uint8Array(30 + name.length)
    const head = new DataView(local.buffer)
    head.setUint32(0, 0x0403_4b50, true)
    head.setUint16(4, 20, true)
    head.setUint16(6, 0x0800, true) // UTF-8 names
    head.setUint16(8, 0, true)
    head.setUint32(14, crc, true)
    head.setUint32(18, entry.data.length, true)
    head.setUint32(22, entry.data.length, true)
    head.setUint16(26, name.length, true)
    local.set(name, 30)
    const central = new Uint8Array(46 + name.length)
    const dir = new DataView(central.buffer)
    dir.setUint32(0, 0x0201_4b50, true)
    dir.setUint16(4, 20, true)
    dir.setUint16(6, 20, true)
    dir.setUint16(8, 0x0800, true)
    dir.setUint32(16, crc, true)
    dir.setUint32(20, entry.data.length, true)
    dir.setUint32(24, entry.data.length, true)
    dir.setUint16(28, name.length, true)
    dir.setUint32(42, offset, true)
    central.set(name, 46)
    locals.push(local, entry.data)
    centrals.push(central)
    offset += local.length + entry.data.length
  }
  const centralSize = centrals.reduce((total, part) => total + part.length, 0)
  const end = new Uint8Array(22)
  const tail = new DataView(end.buffer)
  tail.setUint32(0, 0x0605_4b50, true)
  tail.setUint16(8, entries.length, true)
  tail.setUint16(10, entries.length, true)
  tail.setUint32(12, centralSize, true)
  tail.setUint32(16, offset, true)
  const out = new Uint8Array(offset + centralSize + 22)
  let at = 0
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at)
    at += part.length
  }
  return out
}
