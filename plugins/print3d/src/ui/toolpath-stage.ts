import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  LineBasicMaterial,
  LineSegments,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Toolpaths } from '../contracts.ts'
import { SliceReader } from '../slice-view.ts'
import { type BedBox, Stage } from './stage.ts'

/**
 * The sliced view's stage: a slice's extrusion paths on the plate, one `LineSegments` per feature (Outer wall, Sparse
 * infill…), the layers up to the slider's drawn and the rest left out. A feature's segments come in G-code order, so its
 * layers never go down: the drawn range is a prefix found by a binary search, and moving the slider changes one draw
 * range per feature, never the geometry. Colouring by filament rewrites one colour attribute; nothing is rebuilt.
 *
 * Disposed entirely by the returned `dispose` (geometry, materials, renderer, the resize observer and the frame loop).
 */

export interface ToolpathView {
  readonly update: (next: { readonly layer: number; readonly colourBy: 'feature' | 'filament'; readonly hidden: ReadonlyArray<string> }) => void
  readonly dispose: () => void
}

interface Drawn {
  readonly name: string
  readonly layers: Uint16Array
  readonly filaments: Uint8Array
  readonly featureColour: Color
  readonly colours: BufferAttribute
  readonly geometry: BufferGeometry
  readonly lines: LineSegments<BufferGeometry, LineBasicMaterial>
}

/** Features that are not the part: the start and end sequences (the purge line, the wipe) and the prime tower. */
const aside = new Set(['Custom', 'Prime tower', 'Wipe tower'])

/** The features the camera frames: the part's own, or every one when the file prints nothing else. */
const framed = (names: ReadonlyArray<string>): ReadonlyArray<string> => {
  const part = names.filter(name => !aside.has(name))
  return part.length > 0 ? part : names
}

/** How many segments have a layer at or below `layer`: the prefix to draw, since layers only go up. */
const prefixUpTo = (layers: Uint16Array, layer: number): number => {
  let low = 0
  let high = layers.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((layers[middle] ?? 0) <= layer) low = middle + 1
    else high = middle
  }
  return low
}

const drawToolpaths = (
  canvas: HTMLCanvasElement,
  input: {
    readonly toolpaths: Toolpaths
    readonly layer: number
    readonly colourBy: 'feature' | 'filament'
    readonly hidden: ReadonlyArray<string>
    /** The bed the file was sliced for: its paths are in its coordinates. */
    readonly bed: BedBox | null
  },
): ToolpathView => {
  let renderer: WebGLRenderer
  try {
    renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false })
  } catch {
    return { update: () => {}, dispose: () => {} }
  }
  renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio ?? 1))
  renderer.outputColorSpace = SRGBColorSpace
  const scene = new Scene()
  scene.background = new Color('#1b1d21')
  const camera = new PerspectiveCamera(40, 1, 0.1, 10_000)
  camera.up.set(0, 0, 1)
  const group = new Group()
  scene.add(group)

  const filamentColours = input.toolpaths.filamentColours.map(colour => new Color(colour))
  const drawn: Array<Drawn> = []
  const min = new Vector3(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)
  const max = new Vector3(Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY)
  const framing = new Set(framed(input.toolpaths.features.map(feature => feature.name)))
  for (const feature of input.toolpaths.features) {
    const positions = SliceReader.decodePositions(input.toolpaths, feature.positions)
    if (positions.length === 0) continue
    // The camera frames what prints: the start and end sequences (`Custom`: the purge line, the wipe at the plate's
    // edge) would shrink the part to a dot.
    if (framing.has(feature.name))
      for (let index = 0; index + 2 < positions.length; index += 3) {
        min.set(Math.min(min.x, positions[index] ?? 0), Math.min(min.y, positions[index + 1] ?? 0), Math.min(min.z, positions[index + 2] ?? 0))
        max.set(Math.max(max.x, positions[index] ?? 0), Math.max(max.y, positions[index + 1] ?? 0), Math.max(max.z, positions[index + 2] ?? 0))
      }
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(positions, 3))
    const colours = new BufferAttribute(new Float32Array(positions.length), 3)
    geometry.setAttribute('color', colours)
    const material = new LineBasicMaterial({ vertexColors: true })
    const lines = new LineSegments(geometry, material)
    group.add(lines)
    drawn.push({
      name: feature.name,
      layers: SliceReader.decodeUint16(feature.layers),
      filaments: SliceReader.decodeUint8(feature.filaments),
      featureColour: new Color(feature.colour),
      colours,
      geometry,
      lines,
    })
  }

  const paint = (colourBy: 'feature' | 'filament') => {
    for (const entry of drawn) {
      const array = entry.colours.array
      for (let segment = 0; segment < entry.layers.length; segment++) {
        const colour = colourBy === 'filament' ? (filamentColours[entry.filaments[segment] ?? 0] ?? entry.featureColour) : entry.featureColour
        for (let corner = 0; corner < 2; corner++) {
          const at = (segment * 2 + corner) * 3
          array[at] = colour.r
          array[at + 1] = colour.g
          array[at + 2] = colour.b
        }
      }
      entry.colours.needsUpdate = true
    }
  }

  const show = (layer: number, hidden: ReadonlyArray<string>) => {
    for (const entry of drawn) {
      entry.lines.visible = !hidden.includes(entry.name)
      entry.geometry.setDrawRange(0, prefixUpTo(entry.layers, layer) * 2)
    }
  }

  let colourBy = input.colourBy
  paint(colourBy)
  show(input.layer, input.hidden)

  const disposeBed = Stage.drawBed(scene, input.bed ?? Stage.defaultBed)

  if (!Number.isFinite(min.x)) {
    min.set(0, 0, 0)
    max.set(20, 20, 20)
  }
  const centre = min.clone().add(max).multiplyScalar(0.5)
  const radius = Math.max(5, max.clone().sub(min).length() / 2)
  const direction = new Vector3(...Stage.viewDirection).normalize()
  const controls = new OrbitControls(camera, canvas)
  controls.target.copy(centre)
  controls.enableDamping = true
  controls.dampingFactor = 0.12
  controls.minDistance = Math.max(1, radius * 0.2)
  controls.maxDistance = radius * 24
  let touched = false
  controls.addEventListener('start', () => {
    touched = true
  })
  const resize = () => {
    const width = Math.max(1, canvas.clientWidth)
    const height = Math.max(1, canvas.clientHeight)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    if (!touched) {
      camera.position.copy(centre).addScaledVector(direction, Stage.fitDistance(radius, camera.aspect))
      camera.lookAt(centre)
      controls.update()
    }
  }
  resize()
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)

  let live = true
  let frame = 0
  const loop = () => {
    if (!live) return
    frame = requestAnimationFrame(loop)
    controls.update()
    renderer.render(scene, camera)
  }
  loop()

  return {
    update: next => {
      if (next.colourBy !== colourBy) {
        colourBy = next.colourBy
        paint(colourBy)
      }
      show(next.layer, next.hidden)
    },
    dispose: () => {
      live = false
      cancelAnimationFrame(frame)
      observer.disconnect()
      controls.dispose()
      for (const entry of drawn) {
        entry.geometry.dispose()
        entry.lines.material.dispose()
      }
      disposeBed()
      renderer.dispose()
    },
  }
}

/** The sliced view's stage as one namespace: draw a slice, and which features the camera frames. */
export class ToolpathStage {
  static readonly draw = drawToolpaths
  static readonly framed = framed
}
