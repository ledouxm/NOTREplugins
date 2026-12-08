import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Presets } from '../presets.ts'

/**
 * The 3D stage: one `<canvas>`, its own renderer, and the parts of a model on a build plate — the same picture a slicer's
 * prepare tab opens on (a dark bench, a 220 mm plate, the model lit from the front left), drawn with three.js.
 *
 * It is deliberately small: orbit, zoom and pan (OrbitControls), a colour per filament, and a rebuild whenever the parts
 * or the hidden set change. Everything it allocates is disposed by the function it returns, so a panel that closes leaves
 * no WebGL context and no animation frame behind (`drawStage` is called once per drawn model and its dispose runs on
 * unmount).
 */

export interface StagePart {
  readonly name: string
  readonly filament: number
  readonly colour: string | null
  /** Nine numbers per triangle. */
  readonly positions: Float32Array
}

interface StageInput {
  readonly parts: ReadonlyArray<StagePart>
  readonly hidden: ReadonlyArray<string>
  /** The printer's bed the model is drawn on (the chosen printer preset's); a 256 mm square when none is known. */
  readonly bed: BedBox | null
  /** `keep`: the file says where its parts stand (a 3MF), so they stay there when they are on the bed; else centred. */
  readonly arrange: 'centre' | 'keep'
  /** How many filaments the file names, so a part's colour comes from its filament. */
  readonly filaments: number
  /** The colour each filament prints in (filament 1 first): the chosen presets', or the AMS trays'. A part the file colours keeps its own. */
  readonly filamentColours?: ReadonlyArray<string>
}

/** A bed as the stages read it: the printable rectangle in machine millimetres (the contract's `Bed`). */
export interface BedBox {
  readonly min: readonly [number, number]
  readonly max: readonly [number, number]
  readonly height: number | null
}

/** Where both stages look from: the front right, above the bed, as a slicer's preview opens (Z up). */
const viewDirection: readonly [number, number, number] = [1.6, -1.9, 1.5]

/** The bed a stage draws when nobody named one: a Bambu Lab X1's 256 mm square, origin at its corner. */
const defaultBed: BedBox = { min: [0, 0], max: [256, 256], height: null }

/**
 * Where a model goes on the bed, as an offset to add to its coordinates: centred on the bed and standing on it, which is
 * where OrcaSlicer's arrange (`--arrange 1`) puts a single object, so the 3D view shows the part where it will print.
 */
const placement = (
  bounds: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] },
  bed: BedBox,
  mode: 'centre' | 'keep' = 'centre',
): [number, number, number] => {
  const round = (value: number) => Math.round(value * 1000) / 1000 + 0
  // `keep`: a 3MF whose objects all stand on the bed prints where they are (the slice does not rearrange it).
  if (mode === 'keep' && Presets.keepsPlacement({ format: '3mf', bounds, bed })) return [0, 0, round(-bounds.min[2])]
  return [
    round((bed.min[0] + bed.max[0]) / 2 - (bounds.min[0] + bounds.max[0]) / 2),
    round((bed.min[1] + bed.max[1]) / 2 - (bounds.min[1] + bounds.max[1]) / 2),
    round(-bounds.min[2]),
  ]
}

/** The bed drawn in a scene: a 10 mm grid over its rectangle and its outline, just under z = 0 so nothing fights it. */
const drawBed = (scene: Scene, bed: BedBox): (() => void) => {
  const width = bed.max[0] - bed.min[0]
  const depth = bed.max[1] - bed.min[1]
  const side = Math.max(width, depth)
  const grid = new GridHelper(side, Math.max(1, Math.round(side / 10)), new Color('#3b3f46'), new Color('#2a2d33'))
  // A slicer's plate lies in XY with Z up; three's helpers lie in XZ, so the grid is turned up to meet it.
  grid.rotation.x = Math.PI / 2
  grid.position.set(bed.min[0] + width / 2, bed.min[1] + depth / 2, -0.05)
  scene.add(grid)
  const outline = new BufferGeometry()
  outline.setAttribute(
    'position',
    new BufferAttribute(new Float32Array([bed.min[0], bed.min[1], 0, bed.max[0], bed.min[1], 0, bed.max[0], bed.max[1], 0, bed.min[0], bed.max[1], 0]), 3),
  )
  const edge = new LineBasicMaterial({ color: new Color('#6b707a') })
  scene.add(new LineLoop(outline, edge))
  return () => {
    grid.dispose()
    outline.dispose()
    edge.dispose()
  }
}

/** The colours a part prints in when its file names none: OrcaSlicer's own order, so a multi-colour file reads the same. */
const filamentColours = ['#f2f2f2', '#e8552d', '#f7c948', '#4a9de0', '#7bc86c', '#b07be0', '#e05fa0', '#5fd6c8']

const colourOf = (part: StagePart, filaments: number, chosen: ReadonlyArray<string> = []): string =>
  chosen[part.filament - 1] ?? part.colour ?? filamentColours[(Math.max(1, part.filament) - 1) % (filaments > 0 ? filamentColours.length : 1)] ?? '#f2f2f2'

/** The field of view the stage draws with, in degrees, vertically. */
const verticalFov = 40

/**
 * How far from the centre the camera must stand for a sphere of `radius` to fit the view, whatever the pane's shape: the
 * narrower of the vertical and horizontal fields decides, so a tall narrow dock does not crop the sides (the vertical one
 * alone framed a 360 px dock far too close).
 */
const fitDistance = (radius: number, aspect: number, fovDegrees = verticalFov): number => {
  const vertical = (fovDegrees * Math.PI) / 180
  const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * Math.max(0.05, aspect))
  const tightest = Math.min(vertical, horizontal)
  // 12 % of air around the model, as a slicer's "fit" leaves.
  return (radius / Math.sin(tightest / 2)) * 1.12
}

/** The middle of the parts' box and its size, so the camera can frame what is drawn whatever its scale. */
const frameOf = (parts: ReadonlyArray<StagePart>) => {
  const min = new Vector3(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)
  const max = new Vector3(Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY)
  for (const part of parts)
    for (let at = 0; at + 2 < part.positions.length; at += 3) {
      min.set(Math.min(min.x, part.positions[at] ?? 0), Math.min(min.y, part.positions[at + 1] ?? 0), Math.min(min.z, part.positions[at + 2] ?? 0))
      max.set(Math.max(max.x, part.positions[at] ?? 0), Math.max(max.y, part.positions[at + 1] ?? 0), Math.max(max.z, part.positions[at + 2] ?? 0))
    }
  if (!Number.isFinite(min.x)) {
    min.set(-10, -10, -10)
    max.set(10, 10, 10)
  }
  return { centre: min.clone().add(max).multiplyScalar(0.5), size: max.clone().sub(min) }
}

/**
 * Draws one model into `canvas` and returns the function that takes it all down. A canvas that cannot get a WebGL
 * context answers an empty dispose and draws nothing: the panel still lists the parts and the numbers.
 */
const drawStage = (canvas: HTMLCanvasElement, input: StageInput): (() => void) => {
  let renderer: WebGLRenderer
  try {
    renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false })
  } catch {
    return () => {}
  }
  renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio ?? 1))
  renderer.outputColorSpace = SRGBColorSpace
  const scene = new Scene()
  scene.background = new Color('#1b1d21')
  const camera = new PerspectiveCamera(verticalFov, 1, 0.1, 10_000)
  const model = new Group()
  scene.add(model)
  const bed = input.bed ?? defaultBed

  const visible = input.parts.filter(part => !input.hidden.includes(part.name))
  // Each part's creases as quiet lines, beside the model (not in it): a black or dark grey filament still reads on the dark bench.
  const creases = new Group()
  scene.add(creases)
  const edgeMaterial = new LineBasicMaterial({ color: new Color('#8a8f98'), transparent: true, opacity: 0.55 })
  const edges: Array<EdgesGeometry> = []
  for (const part of visible) {
    if (part.positions.length === 0) continue
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
    geometry.computeVertexNormals()
    const material = new MeshStandardMaterial({
      color: new Color(colourOf(part, input.filaments, input.filamentColours)),
      roughness: 0.62,
      metalness: 0.05,
      side: DoubleSide,
    })
    model.add(new Mesh(geometry, material))
    const crease = new EdgesGeometry(geometry, 30)
    edges.push(crease)
    creases.add(new LineSegments(crease, edgeMaterial))
  }

  // Every part moves together, by the placement of the whole file: hiding a part does not move the others.
  const whole = frameOf(input.parts)
  const offset = placement(
    {
      min: [whole.centre.x - whole.size.x / 2, whole.centre.y - whole.size.y / 2, whole.centre.z - whole.size.z / 2],
      max: [whole.centre.x + whole.size.x / 2, whole.centre.y + whole.size.y / 2, whole.centre.z + whole.size.z / 2],
    },
    bed,
    input.arrange,
  )
  model.position.set(offset[0], offset[1], offset[2])
  creases.position.copy(model.position)
  const disposeBed = drawBed(scene, bed)
  scene.add(new AmbientLight(0xffffff, 1.1))
  const key = new DirectionalLight(0xffffff, 2.1)
  key.position.set(120, -140, 180)
  scene.add(key)
  const fill = new DirectionalLight(0xffffff, 0.6)
  fill.position.set(-160, 120, 80)
  scene.add(fill)

  // The camera frames the model where it stands on the bed, not the bed: a small part fills the view.
  const shown = frameOf(visible.length > 0 ? visible : input.parts)
  const frame = { centre: shown.centre.clone().add(new Vector3(offset[0], offset[1], offset[2])), size: shown.size }
  const radius = Math.max(5, frame.size.length() / 2)
  // The file's own axes: Z up, as every slicer reads an STL; the camera looks from the front right, above the plate.
  const direction = new Vector3(...viewDirection).normalize()
  camera.up.set(0, 0, 1)

  const controls = new OrbitControls(camera, canvas)
  controls.target.copy(frame.centre)
  controls.enableDamping = true
  controls.dampingFactor = 0.12
  controls.minDistance = Math.max(1, radius * 0.25)
  controls.maxDistance = radius * 24
  // Until the person orbits or zooms, a resize frames the model again; after, the view is theirs.
  let touched = false
  controls.addEventListener('start', () => {
    touched = true
  })

  const fit = (aspect: number) => {
    const distance = fitDistance(radius, aspect)
    camera.position.copy(frame.centre).addScaledVector(direction, distance)
    camera.lookAt(frame.centre)
    controls.update()
  }

  const resize = () => {
    const width = Math.max(1, canvas.clientWidth)
    const height = Math.max(1, canvas.clientHeight)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    if (!touched) fit(camera.aspect)
  }
  resize()
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)

  let live = true
  let frameHandle = 0
  const loop = () => {
    if (!live) return
    frameHandle = requestAnimationFrame(loop)
    controls.update()
    renderer.render(scene, camera)
  }
  loop()

  return () => {
    live = false
    cancelAnimationFrame(frameHandle)
    observer.disconnect()
    controls.dispose()
    for (const edge of edges) edge.dispose()
    edgeMaterial.dispose()
    for (const child of model.children) {
      // SAFETY: the model group holds only the meshes this function added, each with that geometry and material.
      const mesh = child as Mesh<BufferGeometry, MeshStandardMaterial>
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
    disposeBed()
    renderer.dispose()
  }
}

/** The model stage as one namespace: draw a model, a part's colour, and how far the camera stands to fit a sphere. */
export class Stage {
  static readonly draw = drawStage
  static readonly colourOf = colourOf
  static readonly fitDistance = fitDistance
  static readonly placement = placement
  static readonly drawBed = drawBed
  static readonly defaultBed = defaultBed
  static readonly viewDirection = viewDirection
}
