import {
  AmbientLight,
  Box3,
  BoxGeometry,
  BoxHelper,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  CapsuleGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  FrontSide,
  Euler,
  GridHelper,
  Group,
  HemisphereLight,
  type Light,
  Line,
  LineBasicMaterial,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  Raycaster,
  Scene,
  SphereGeometry,
  SpotLight,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  TorusGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import type { Scene as SceneFile, SceneCamera, SceneObject, Vec3 } from '../contracts.ts'
import { subtreeOf } from '../parts.ts'

/**
 * The 3D stage of a scene: one `<canvas>`, its renderer, and the scene's objects kept in step with the file by id. A
 * change rebuilds only the objects whose shape or look changed; a move only moves. Orbit with the mouse (OrbitControls),
 * fly with WASD and Q/E (Shift: faster), F frames the selection or everything; a click selects (Ctrl/Shift+click adds
 * to it), a double click frames what is under it, and the gizmo moves, turns or scales a single selection, reporting the
 * new transform once the drag ends. An assembly is drawn as asked: objects hidden or ghosted, some lit up (what an agent
 * points at, what the pointer is over), spread apart (exploded, eased), labelled. Everything it allocates is freed by
 * `dispose`, so a closed panel leaves no WebGL context or animation frame behind.
 */

export type GizmoMode = 'translate' | 'rotate' | 'scale'

export interface Transform {
  readonly position: Vec3
  readonly rotation: Vec3
  readonly scale: Vec3
}

export interface StageHandlers {
  /** A click: the object under it (null: nothing); `add` when Ctrl, Cmd or Shift was held. */
  readonly selected: (id: string | null, add: boolean) => void
  readonly transformed: (id: string, transform: Transform) => void
  /** The view stopped moving: where it looks from now (what a saved view keeps). */
  readonly moved: (camera: SceneCamera) => void
}

/** A model file's triangles, in its millimetres: what a `mesh` object draws. */
export interface LoadedMesh {
  readonly parts: ReadonlyArray<{ readonly name: string; readonly colour: string | null; readonly positions: Float32Array }>
}

export interface StageLabel {
  readonly id: string
  readonly text: string
}

export interface StageView {
  readonly scene: SceneFile
  readonly selected: ReadonlyArray<string>
  readonly mode: GizmoMode
  /** false: a click selects, but no gizmo is drawn (looking at an assembly, not editing it). */
  readonly gizmo: boolean
  /** Objects someone else just changed: they glow for a moment. */
  readonly flash: ReadonlyArray<string>
  /** Objects not drawn (with what they hold). */
  readonly hidden: ReadonlyArray<string>
  /** Objects drawn see-through and not picked: context, not subject. */
  readonly ghosted: ReadonlyArray<string>
  /** Objects lit up: what an agent points at. */
  readonly pointed: ReadonlyArray<string>
  /** Objects lit faintly: the parts list row under the pointer. */
  readonly hovered: ReadonlyArray<string>
  readonly labels: ReadonlyArray<StageLabel>
  /** The exploded view's spread, 0 (assembled) to 1. */
  readonly explode: number
  /** A `mesh` object's file, once read; undefined while it is read (or if it could not be). */
  readonly meshOf: (src: string) => LoadedMesh | undefined
}

export interface Stage {
  readonly show: (view: StageView) => void
  /** Frames these objects; the selection, else what is pointed at, else everything drawn, when none are given. */
  readonly frame: (ids?: ReadonlyArray<string>) => void
  readonly look: (camera: SceneCamera) => void
  /** A still picture of what is shown, as a PNG data URL; the stage stops drawing after it, so dispose it next. */
  readonly snapshot: (width: number, height: number, camera?: SceneCamera, ids?: ReadonlyArray<string>) => string
  readonly dispose: () => void
}

const background = '#1b1d21'
const flashColour = new Color('#f5a524')
const pointColour = new Color('#3fb6ff')
const flashMillis = 1400
const ghostOpacity = 0.1

/** Millimetres in one scene unit: mesh files are in millimetres. */
export const unitsPerMillimetre = (units: string | undefined): number => {
  switch ((units ?? 'm').trim().toLowerCase()) {
    case 'mm':
      return 1
    case 'cm':
      return 0.1
    case 'in':
    case 'inch':
      return 1 / 25.4
    default:
      return 0.001
  }
}

/** The fields that change what an object is made of; the others (where it stands, its name, its part) do not rebuild it. */
const shapeKey = (object: SceneObject, units: string | undefined, loaded: boolean): string => {
  const { position: _p, rotation: _r, scale: _s, name: _n, note: _o, data: _d, by: _b, parent: _a, part: _t, explode: _e, ...shape } = object
  return object.type === 'mesh' ? `${JSON.stringify(shape)}|${units ?? 'm'}|${loaded}` : JSON.stringify(shape)
}

const sizeOf = (object: SceneObject): Vec3 => {
  if (object.size !== undefined) return object.size
  if (object.type === 'plane') return [1, 0, 1]
  if (object.type === 'text') return [0, 0.3, 0]
  if (object.type === 'torus') return [1, 0.25, 1]
  return [1, 1, 1]
}

const positive = (value: number, fallback: number) => (Number.isFinite(value) && value > 0 ? value : fallback)

interface BaseLook {
  readonly opacity: number
  readonly transparent: boolean
  readonly depthWrite: boolean
}

const materialOf = (object: SceneObject, colour?: string) => {
  const opacity = object.opacity ?? 1
  return new MeshStandardMaterial({
    color: new Color(object.color ?? colour ?? '#c8ccd4'),
    metalness: object.metalness ?? 0.05,
    roughness: object.roughness ?? 0.7,
    wireframe: object.wireframe ?? false,
    transparent: opacity < 1,
    opacity,
    side: object.type === 'plane' || object.type === 'mesh' ? DoubleSide : FrontSide,
  })
}

/** A text label: the words drawn on a canvas, on a plane as tall as the object's height, as wide as the words. */
const textMesh = (object: SceneObject): Mesh => {
  const words = object.text ?? object.name ?? ''
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  const fontPixels = 96
  const font = `600 ${fontPixels}px system-ui, sans-serif`
  let width = 8
  if (context !== null) {
    context.font = font
    width = Math.max(8, Math.ceil(context.measureText(words).width) + 24)
  }
  canvas.width = width
  canvas.height = Math.round(fontPixels * 1.3)
  if (context !== null) {
    context.font = font
    context.fillStyle = object.color ?? '#ffffff'
    context.textBaseline = 'middle'
    context.fillText(words, 12, canvas.height / 2)
  }
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  const height = positive(sizeOf(object)[1], 0.3)
  const material = new MeshBasicMaterial({ map: texture, transparent: true, side: DoubleSide, opacity: object.opacity ?? 1, depthWrite: false })
  return new Mesh(new PlaneGeometry((height * canvas.width) / canvas.height, height), material)
}

/** A pinned label: a tag that keeps its size on screen and shows through what is in front of it. */
const labelSprite = (text: string): Sprite => {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  const fontPixels = 34
  const font = `600 ${fontPixels}px system-ui, sans-serif`
  let width = 40
  if (context !== null) {
    context.font = font
    width = Math.min(900, Math.ceil(context.measureText(text).width) + 28)
  }
  canvas.width = width
  canvas.height = Math.round(fontPixels * 1.6)
  if (context !== null) {
    context.fillStyle = 'rgba(16, 18, 22, 0.88)'
    context.beginPath()
    context.roundRect(0, 0, canvas.width, canvas.height, 10)
    context.fill()
    context.strokeStyle = '#3fb6ff'
    context.lineWidth = 3
    context.stroke()
    context.font = font
    context.fillStyle = '#ffffff'
    context.textBaseline = 'middle'
    context.fillText(text, 14, canvas.height / 2 + 1, canvas.width - 28)
  }
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  const sprite = new Sprite(new SpriteMaterial({ map: texture, depthTest: false, sizeAttenuation: false, transparent: true }))
  const height = 0.045
  sprite.scale.set((height * canvas.width) / canvas.height, height, 1)
  sprite.center.set(0.5, 0)
  sprite.renderOrder = 10
  return sprite
}

const lightOf = (object: SceneObject): Light => {
  const colour = new Color(object.color ?? '#ffffff')
  const intensity = object.intensity ?? 1
  switch (object.light ?? 'point') {
    case 'directional': {
      const light = new DirectionalLight(colour, intensity)
      light.position.set(0, 0, 0)
      light.target.position.set(0, -1, 0)
      light.add(light.target)
      return light
    }
    case 'spot': {
      const light = new SpotLight(colour, intensity * 10, 0, Math.PI / 5, 0.3, 1)
      light.target.position.set(0, -1, 0)
      light.add(light.target)
      return light
    }
    case 'ambient':
      return new AmbientLight(colour, intensity)
    case 'hemisphere':
      return new HemisphereLight(colour, new Color('#3a3530'), intensity)
    default:
      return new PointLight(colour, intensity * 10, 0, 1.5)
  }
}

/** A model file drawn: its parts in its millimetres, scaled to the scene units, turned Y-up if it is Z-up. */
const meshBody = (object: SceneObject, units: string | undefined, loaded: LoadedMesh | undefined): Object3D => {
  const holder = new Group()
  if (loaded === undefined) return holder
  const inner = new Group()
  const scale = unitsPerMillimetre(units)
  inner.scale.setScalar(scale)
  if ((object.up ?? 'z') === 'z') inner.rotation.x = -Math.PI / 2
  for (const part of loaded.parts) {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
    geometry.computeVertexNormals()
    inner.add(new Mesh(geometry, materialOf(object, part.colour ?? undefined)))
  }
  holder.add(inner)
  return holder
}

/** The drawn part of one object, inside its holder (which carries position, rotation and scale). */
const bodyOf = (object: SceneObject, units: string | undefined, loaded: LoadedMesh | undefined): Object3D => {
  const [w, h, d] = sizeOf(object)
  const width = positive(w, 1)
  const height = positive(h, 1)
  const depth = positive(d, 1)
  switch (object.type) {
    case 'box':
      return new Mesh(new BoxGeometry(width, height, depth), materialOf(object))
    case 'sphere': {
      const mesh = new Mesh(new SphereGeometry(0.5, 40, 24), materialOf(object))
      mesh.scale.set(width, height, depth)
      return mesh
    }
    case 'cylinder': {
      const mesh = new Mesh(new CylinderGeometry(0.5, 0.5, 1, 40), materialOf(object))
      mesh.scale.set(width, height, depth)
      return mesh
    }
    case 'cone': {
      const mesh = new Mesh(new ConeGeometry(0.5, 1, 40), materialOf(object))
      mesh.scale.set(width, height, depth)
      return mesh
    }
    case 'capsule': {
      const radius = width / 2
      const mesh = new Mesh(new CapsuleGeometry(radius, Math.max(0, height - width), 8, 24), materialOf(object))
      mesh.scale.z = depth / width
      return mesh
    }
    case 'torus': {
      // Lying flat: as wide as `size[0]` across, the tube as thick as `size[1]`.
      const tube = Math.min(height, width) / 2
      const mesh = new Mesh(new TorusGeometry(Math.max(0.001, width / 2 - tube), tube, 20, 64), materialOf(object))
      mesh.rotation.x = -Math.PI / 2
      mesh.scale.y = depth / width
      return mesh
    }
    case 'plane': {
      const mesh = new Mesh(new PlaneGeometry(1, 1), materialOf(object))
      mesh.rotation.x = -Math.PI / 2
      mesh.scale.set(width, positive(d, 1), 1)
      return mesh
    }
    case 'text':
      return textMesh(object)
    case 'line': {
      const points = (object.points ?? []).map(([x, y, z]) => new Vector3(x, y, z))
      return new Line(new BufferGeometry().setFromPoints(points), new LineBasicMaterial({ color: new Color(object.color ?? '#ffffff') }))
    }
    case 'light': {
      const holder = new Group()
      holder.add(lightOf(object))
      // A small bulb to see and pick the light by; it casts nothing.
      const bulb = new Mesh(new SphereGeometry(0.08, 16, 8), new MeshBasicMaterial({ color: new Color(object.color ?? '#ffe9a8'), wireframe: true }))
      holder.add(bulb)
      return holder
    }
    case 'mesh':
      return meshBody(object, units, loaded)
    case 'group':
      return new Group()
  }
}

const radians = (vector: Vec3 | undefined) => new Euler(MathUtils.degToRad(vector?.[0] ?? 0), MathUtils.degToRad(vector?.[1] ?? 0), MathUtils.degToRad(vector?.[2] ?? 0))
const rounded = (value: number, step: number) => Math.round(value / step) * step + 0

const disposeTree = (root: Object3D) =>
  root.traverse(node => {
    const drawn = node as Partial<Mesh>
    drawn.geometry?.dispose()
    const materials = drawn.material === undefined ? [] : Array.isArray(drawn.material) ? drawn.material : [drawn.material]
    for (const material of materials) {
      ;(material as Partial<MeshBasicMaterial>).map?.dispose()
      material.dispose()
    }
    if ('dispose' in node && typeof node.dispose === 'function' && !('isMesh' in node) && !('isSprite' in node)) (node as { dispose: () => void }).dispose()
  })

/** The standard materials of one object's body (not its children's: they have bodies of their own). */
const standardMaterials = (body: Object3D): ReadonlyArray<MeshStandardMaterial> => {
  const found: Array<MeshStandardMaterial> = []
  body.traverse(node => {
    const material = (node as Partial<Mesh>).material
    if (material instanceof MeshStandardMaterial) found.push(material)
  })
  return found
}

type Look = 'normal' | 'ghost'

interface Drawn {
  readonly holder: Group
  readonly body: Object3D
  key: string
  look: Look
  /** Where the file puts it; the exploded view moves it from there. */
  readonly base: Vector3
  /** Its full-spread offset, in its parent's space. */
  readonly spread: Vector3
  glow: number
}

/** A round grid step for a scene this big: 1, 2 or 5 times a power of ten. */
const niceSize = (extent: number): number => {
  const raw = Math.max(1e-3, extent)
  const power = 10 ** Math.floor(Math.log10(raw))
  for (const step of [1, 2, 5, 10]) if (step * power >= raw) return step * power
  return 10 * power
}

export const createStage = (canvas: HTMLCanvasElement, handlers: StageHandlers): Stage => {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false })
  renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1))
  renderer.outputColorSpace = SRGBColorSpace
  const world = new Scene()
  world.background = new Color(background)
  const camera = new PerspectiveCamera(50, 1, 0.01, 2000)
  camera.position.set(6, 5, 8)
  const orbit = new OrbitControls(camera, canvas)
  orbit.enableDamping = true
  orbit.dampingFactor = 0.12
  let gridSize = 20
  let grid = new GridHelper(gridSize, 20, new Color('#4a4f59'), new Color('#2c3036'))
  world.add(grid)
  // The light a scene without lights of its own is seen in.
  const defaultLights = new Group()
  defaultLights.add(new HemisphereLight(new Color('#ffffff'), new Color('#444038'), 1.4))
  const sun = new DirectionalLight(new Color('#ffffff'), 1.6)
  sun.position.set(5, 10, 7)
  defaultLights.add(sun)
  world.add(defaultLights)
  const content = new Group()
  world.add(content)
  const outlines = new Group()
  world.add(outlines)
  const pinned = new Group()
  world.add(pinned)
  const gizmo = new TransformControls(camera, canvas)
  const gizmoHelper = gizmo.getHelper()
  world.add(gizmoHelper)

  const drawn = new Map<string, Drawn>()
  const flashing = new Map<string, number>()
  let current: StageView | undefined
  let framedOnce = false
  let dragging = false
  let spread = 0
  let litIds = new Set<string>()
  let labelKey = ''
  const labelled: Array<{ readonly id: string; readonly sprite: Sprite }> = []

  gizmo.addEventListener('dragging-changed', event => {
    const active = Boolean(event.value)
    orbit.enabled = !active
    if (active) dragging = true
    else {
      const id = current?.selected.length === 1 ? current.selected[0] : undefined
      const entry = id === undefined ? undefined : drawn.get(id)
      if (id !== undefined && entry !== undefined) {
        const holder = entry.holder
        entry.base.copy(holder.position)
        handlers.transformed(id, {
          position: [rounded(holder.position.x, 0.001), rounded(holder.position.y, 0.001), rounded(holder.position.z, 0.001)],
          rotation: [
            rounded(MathUtils.radToDeg(holder.rotation.x), 0.1),
            rounded(MathUtils.radToDeg(holder.rotation.y), 0.1),
            rounded(MathUtils.radToDeg(holder.rotation.z), 0.1),
          ],
          scale: [rounded(holder.scale.x, 0.001), rounded(holder.scale.y, 0.001), rounded(holder.scale.z, 0.001)],
        })
      }
    }
  })

  const place = (entry: Drawn, object: SceneObject) => {
    const position = object.position ?? [0, 0, 0]
    entry.base.set(position[0], position[1], position[2])
    entry.holder.rotation.copy(radians(object.rotation))
    const scale = object.scale ?? [1, 1, 1]
    entry.holder.scale.set(scale[0], scale[1], scale[2])
  }

  /** Every object's exploded offset: its own `explode`, else (a part not inside another) away from the parts' centre. */
  const spreadAll = (scene: SceneFile) => {
    const inPart = (id: string): boolean => {
      let at = scene.objects[id]?.parent
      for (let depth = 0; at !== undefined && depth < 64; depth++) {
        const object = scene.objects[at]
        if (object === undefined) return false
        if (object.part !== undefined || object.explode !== undefined) return true
        at = object.parent
      }
      return false
    }
    const radial = Object.entries(scene.objects).filter(([id, object]) => object.explode === undefined && object.part !== undefined && !inPart(id))
    const centre = new Vector3()
    const box = new Box3()
    for (const [id] of radial) {
      const entry = drawn.get(id)
      if (entry !== undefined) box.expandByPoint(entry.base)
    }
    if (!box.isEmpty()) box.getCenter(centre)
    const size = box.isEmpty() ? 1 : Math.max(1e-3, box.getSize(new Vector3()).length())
    for (const [id, object] of Object.entries(scene.objects)) {
      const entry = drawn.get(id)
      if (entry === undefined) continue
      if (object.explode !== undefined) entry.spread.set(object.explode[0], object.explode[1], object.explode[2])
      else if (radial.some(([other]) => other === id)) {
        const away = entry.base.clone().sub(centre)
        if (away.lengthSq() < 1e-9) away.set(0, 1, 0)
        entry.spread.copy(away.multiplyScalar(0.6)).clampLength(0, size * 0.6)
      } else entry.spread.set(0, 0, 0)
    }
  }

  const sync = (view: StageView) => {
    const scene = view.scene
    world.background = new Color(scene.background ?? background)
    const ids = new Set(Object.keys(scene.objects))
    for (const [id, entry] of drawn)
      if (!ids.has(id)) {
        entry.holder.removeFromParent()
        disposeTree(entry.body)
        drawn.delete(id)
      }
    for (const [id, object] of Object.entries(scene.objects)) {
      const loaded = object.type === 'mesh' && object.src !== undefined ? view.meshOf(object.src) : undefined
      const key = shapeKey(object, scene.units, loaded !== undefined)
      let entry = drawn.get(id)
      if (entry !== undefined && entry.key !== key) {
        entry.body.removeFromParent()
        disposeTree(entry.body)
        const body = bodyOf(object, scene.units, loaded)
        entry.holder.add(body)
        entry = { ...entry, body, key, look: 'normal' }
        drawn.set(id, entry)
      }
      if (entry === undefined) {
        const holder = new Group()
        holder.userData['sceneId'] = id
        const body = bodyOf(object, scene.units, loaded)
        holder.add(body)
        entry = { holder, body, key, look: 'normal', base: new Vector3(), spread: new Vector3(), glow: 0 }
        drawn.set(id, entry)
      }
      place(entry, object)
    }
    // Parents after every object exists: a child named before its group still lands in it.
    for (const [id, object] of Object.entries(scene.objects)) {
      const entry = drawn.get(id)
      if (entry === undefined) continue
      const parent = object.parent === undefined || object.parent === id ? undefined : drawn.get(object.parent)?.holder
      const target = parent ?? content
      if (entry.holder.parent !== target) target.add(entry.holder)
    }
    defaultLights.visible = !Object.values(scene.objects).some(object => object.type === 'light')
    spreadAll(scene)
  }

  /** Where each object stands at the current spread, and whether it is drawn. */
  const arrange = () => {
    const scene = current?.scene
    if (scene === undefined) return
    const hidden = new Set(current?.hidden ?? [])
    for (const [id, entry] of drawn) {
      entry.holder.position.copy(entry.base).addScaledVector(entry.spread, spread)
      entry.holder.visible = (scene.objects[id]?.visible ?? true) && !hidden.has(id)
    }
  }

  /** Ghosted objects see-through; the others as the file says. */
  const applyLooks = (view: StageView) => {
    const ghosted = new Set(view.ghosted)
    for (const [id, entry] of drawn) {
      const look: Look = ghosted.has(id) ? 'ghost' : 'normal'
      if (look === entry.look) continue
      entry.look = look
      for (const material of standardMaterials(entry.body)) {
        const base = (material.userData['base'] as BaseLook | undefined) ?? { opacity: material.opacity, transparent: material.transparent, depthWrite: material.depthWrite }
        material.userData['base'] = base
        material.opacity = look === 'ghost' ? base.opacity * ghostOpacity : base.opacity
        material.transparent = look === 'ghost' ? true : base.transparent
        material.depthWrite = look === 'ghost' ? false : base.depthWrite
        material.needsUpdate = true
      }
    }
  }

  const expand = (ids: ReadonlyArray<string>, scene: SceneFile) => new Set(ids.flatMap(id => subtreeOf(scene, id)))

  /** A box around each selected object. */
  const outline = (view: StageView) => {
    for (const helper of outlines.children as Array<BoxHelper>) helper.dispose()
    outlines.clear()
    for (const id of view.selected) {
      const entry = drawn.get(id)
      if (entry === undefined) continue
      const helper = new BoxHelper(entry.holder, new Color('#4c9ffe'))
      helper.userData['sceneId'] = id
      outlines.add(helper)
    }
  }

  const pin = (view: StageView) => {
    const key = JSON.stringify(view.labels)
    if (key === labelKey) return
    labelKey = key
    for (const { sprite } of labelled) {
      sprite.removeFromParent()
      disposeTree(sprite)
    }
    labelled.length = 0
    for (const label of view.labels) {
      const sprite = labelSprite(label.text)
      pinned.add(sprite)
      labelled.push({ id: label.id, sprite })
    }
  }

  /** The grid as large as what is drawn, in round steps. */
  const fitGrid = (scene: SceneFile) => {
    const box = new Box3().setFromObject(content)
    const extent = box.isEmpty() ? 10 : Math.max(Math.abs(box.min.x), Math.abs(box.max.x), Math.abs(box.min.z), Math.abs(box.max.z)) * 2.4
    const size = niceSize(extent)
    if (size !== gridSize) {
      grid.removeFromParent()
      grid.dispose()
      gridSize = size
      grid = new GridHelper(size, 20, new Color('#4a4f59'), new Color('#2c3036'))
      world.add(grid)
    }
    grid.visible = scene.grid ?? true
  }

  const boundsOf = (roots: ReadonlyArray<Object3D>) => {
    const box = new Box3()
    for (const root of roots) if (root.visible) box.union(new Box3().setFromObject(root))
    return box.isEmpty() ? undefined : box
  }

  const frameBox = (box: Box3 | undefined) => {
    const centre = box?.getCenter(new Vector3()) ?? new Vector3(0, 0, 0)
    const radius = box === undefined ? 4 : Math.max(1e-3, box.getSize(new Vector3()).length() / 2)
    const distance = radius / Math.sin(MathUtils.degToRad(camera.fov / 2))
    const direction = camera.position.clone().sub(orbit.target)
    if (direction.lengthSq() < 1e-9) direction.set(0.6, 0.5, 0.8)
    direction.normalize()
    orbit.target.copy(centre)
    camera.position.copy(centre).addScaledVector(direction, distance * 1.1)
    camera.near = Math.max(1e-3, distance / 500)
    camera.far = Math.max(100, distance * 50)
    camera.updateProjectionMatrix()
  }

  /** A frame asked while the assembly spreads or closes waits for it to settle: it frames where things end up. */
  let pendingFrame: ReadonlyArray<string> | undefined
  const frame = (ids?: ReadonlyArray<string>) => {
    const view = current
    if (spread !== (view?.explode ?? 0)) {
      pendingFrame = ids ?? []
      return
    }
    const chosen = ids !== undefined && ids.length > 0 ? ids : view === undefined ? [] : view.selected.length > 0 ? view.selected : view.pointed
    const roots = chosen.flatMap(id => {
      const entry = drawn.get(id)
      return entry === undefined ? [] : [entry.holder]
    })
    if (roots.length > 0) return frameBox(boundsOf(roots))
    const ghosted = new Set(view?.ghosted ?? [])
    const shown = [...drawn].filter(([id, entry]) => !ghosted.has(id) && entry.holder.parent === content).map(([, entry]) => entry.holder)
    frameBox(boundsOf(shown.length > 0 ? shown : [content]))
  }

  const look = (saved: SceneCamera) => {
    camera.position.set(saved.position[0], saved.position[1], saved.position[2])
    orbit.target.set(saved.target[0], saved.target[1], saved.target[2])
    const distance = camera.position.distanceTo(orbit.target)
    camera.near = Math.max(1e-3, distance / 500)
    camera.far = Math.max(100, distance * 50)
    camera.updateProjectionMatrix()
  }

  const show = (view: StageView) => {
    current = view
    sync(view)
    arrange()
    applyLooks(view)
    const now = performance.now()
    for (const id of view.flash) flashing.set(id, now)
    litIds = expand(view.pointed, view.scene)
    const single = view.selected.length === 1 ? view.selected[0] : undefined
    const entry = single === undefined || !view.gizmo || view.explode > 0 ? undefined : drawn.get(single)
    if (entry === undefined) gizmo.detach()
    else if (gizmo.object !== entry.holder) gizmo.attach(entry.holder)
    gizmo.setMode(view.mode)
    outline(view)
    pin(view)
    if (!framedOnce && Object.keys(view.scene.objects).length > 0) {
      framedOnce = true
      fitGrid(view.scene)
      const saved = view.scene.camera
      if (saved === undefined) frame([])
      else look(saved)
    } else if (spread === 0 && view.explode === 0) fitGrid(view.scene)
  }

  /** The object under a point of the canvas, not counting what is hidden or ghosted. */
  const raycaster = new Raycaster()
  const pick = (event: MouseEvent): string | null => {
    const rect = canvas.getBoundingClientRect()
    const pointer = new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1)
    raycaster.setFromCamera(pointer, camera)
    raycaster.params.Line = { threshold: 0.05 * gridSize * 0.05 }
    const ghosted = new Set(current?.ghosted ?? [])
    const hits = raycaster.intersectObjects(content.children, true)
    for (const hit of hits) {
      let node: Object3D | null = hit.object
      let shown = true
      for (let at: Object3D | null = node; at !== null; at = at.parent) if (!at.visible) shown = false
      if (!shown) continue
      while (node !== null && node.userData['sceneId'] === undefined) node = node.parent
      if (node !== null) {
        const id = String(node.userData['sceneId'])
        if (!ghosted.has(id)) return id
      }
    }
    return null
  }

  // Picking: a click that did not drag the view or the gizmo selects what is under it, or nothing.
  let down: { x: number; y: number } | undefined
  const onPointerDown = (event: PointerEvent) => {
    down = { x: event.clientX, y: event.clientY }
    dragging = false
    canvas.focus({ preventScroll: true })
  }
  const onPointerUp = (event: PointerEvent) => {
    const start = down
    down = undefined
    if (start === undefined || dragging || event.button !== 0) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return
    handlers.selected(pick(event), event.ctrlKey || event.metaKey || event.shiftKey)
  }
  const onDoubleClick = (event: MouseEvent) => {
    const id = pick(event)
    if (id !== null) frame([id])
  }

  // Flying: held keys move the camera and what it looks at together.
  const held = new Set<string>()
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === 'f') {
      frame()
      event.preventDefault()
      return
    }
    if (key === 'escape') {
      handlers.selected(null, false)
      return
    }
    if (['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
      held.add(key)
      event.preventDefault()
    }
    if (key === 'shift') held.add('shift')
  }
  const onKeyUp = (event: KeyboardEvent) => {
    held.delete(event.key.toLowerCase())
    if (!event.shiftKey) held.delete('shift')
  }
  const onBlur = () => held.clear()
  const onOrbitEnd = () =>
    handlers.moved({
      position: [rounded(camera.position.x, 0.001), rounded(camera.position.y, 0.001), rounded(camera.position.z, 0.001)],
      target: [rounded(orbit.target.x, 0.001), rounded(orbit.target.y, 0.001), rounded(orbit.target.z, 0.001)],
    })
  orbit.addEventListener('end', onOrbitEnd)
  canvas.tabIndex = 0
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('dblclick', onDoubleClick)
  canvas.addEventListener('keydown', onKeyDown)
  canvas.addEventListener('keyup', onKeyUp)
  canvas.addEventListener('blur', onBlur)

  const resize = () => {
    const width = Math.max(1, canvas.clientWidth)
    const height = Math.max(1, canvas.clientHeight)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
  }
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)
  resize()

  /** Lights up what is pointed at (pulsing), what is hovered (faintly), and what just changed (fading). */
  const glow = (now: number) => {
    const view = current
    const hovered = view === undefined ? new Set<string>() : expand(view.hovered, view.scene)
    const pulse = 0.35 + 0.15 * Math.sin(now / 260)
    for (const [id, entry] of drawn) {
      const started = flashing.get(id)
      const left = started === undefined ? 0 : 1 - (now - started) / flashMillis
      if (started !== undefined && left <= 0) flashing.delete(id)
      const point = litIds.has(id) ? pulse : hovered.has(id) ? 0.22 : 0
      const flash = Math.max(0, left) * 0.6
      const level = Math.max(point, flash)
      if (level === 0 && entry.glow === 0) continue
      entry.glow = level
      const colour = flash > point ? flashColour : pointColour
      for (const material of standardMaterials(entry.body)) material.emissive.copy(colour).multiplyScalar(level)
    }
  }

  const forward = new Vector3()
  const right = new Vector3()
  const up = new Vector3(0, 1, 0)
  const box = new Box3()
  let last = performance.now()
  let frameRequest = 0
  const tick = (now: number) => {
    frameRequest = requestAnimationFrame(tick)
    const seconds = Math.min(0.1, (now - last) / 1000)
    last = now
    if (held.size > 0) {
      camera.getWorldDirection(forward)
      right.crossVectors(forward, up).normalize()
      const distance = camera.position.distanceTo(orbit.target)
      const speed = Math.max(gridSize / 20, distance) * (held.has('shift') ? 3 : 1) * seconds
      const move = new Vector3()
      if (held.has('w') || held.has('arrowup')) move.add(forward)
      if (held.has('s') || held.has('arrowdown')) move.sub(forward)
      if (held.has('d') || held.has('arrowright')) move.add(right)
      if (held.has('a') || held.has('arrowleft')) move.sub(right)
      if (held.has('e')) move.add(up)
      if (held.has('q')) move.sub(up)
      if (move.lengthSq() > 0) {
        move.normalize().multiplyScalar(speed)
        camera.position.add(move)
        orbit.target.add(move)
      }
    }
    const goal = current?.explode ?? 0
    if (spread !== goal) {
      spread = Math.abs(goal - spread) < 0.002 ? goal : spread + (goal - spread) * Math.min(1, seconds * 7)
      arrange()
      if (spread === goal && pendingFrame !== undefined) {
        const ids = pendingFrame
        pendingFrame = undefined
        frame(ids)
      }
    }
    glow(now)
    follow()
    orbit.update()
    renderer.render(world, camera)
  }

  /** Outlines and labels moved to where their objects are now. */
  const follow = () => {
    for (const helper of outlines.children as Array<BoxHelper>) {
      const entry = drawn.get(String(helper.userData['sceneId']))
      if (entry !== undefined) helper.setFromObject(entry.holder)
    }
    for (const { id, sprite } of labelled) {
      const entry = drawn.get(id)
      if (entry === undefined || !entry.holder.visible) {
        sprite.visible = false
        continue
      }
      box.setFromObject(entry.holder)
      sprite.visible = !box.isEmpty()
      if (!box.isEmpty()) sprite.position.set((box.min.x + box.max.x) / 2, box.max.y, (box.min.z + box.max.z) / 2)
    }
  }
  frameRequest = requestAnimationFrame(tick)

  /**
   * One still picture of what is shown, at `width × height` pixels, as a PNG data URL: the spread reached at once and the
   * view framed (on `ids`, else what is pointed at) or put at `saved`. A thread's card draws it, then disposes the stage.
   */
  const snapshot = (width: number, height: number, saved?: SceneCamera, ids?: ReadonlyArray<string>): string => {
    cancelAnimationFrame(frameRequest)
    observer.disconnect()
    renderer.setPixelRatio(1)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    const goal = current?.explode ?? 0
    if (spread !== goal) {
      spread = goal
      arrange()
    }
    pendingFrame = undefined
    if (saved === undefined) frame(ids)
    else look(saved)
    glow(performance.now())
    follow()
    orbit.update()
    renderer.render(world, camera)
    return canvas.toDataURL('image/png')
  }

  const dispose = () => {
    cancelAnimationFrame(frameRequest)
    observer.disconnect()
    canvas.removeEventListener('pointerdown', onPointerDown)
    canvas.removeEventListener('pointerup', onPointerUp)
    canvas.removeEventListener('dblclick', onDoubleClick)
    canvas.removeEventListener('keydown', onKeyDown)
    canvas.removeEventListener('keyup', onKeyUp)
    canvas.removeEventListener('blur', onBlur)
    orbit.removeEventListener('end', onOrbitEnd)
    gizmo.detach()
    gizmo.dispose()
    orbit.dispose()
    for (const entry of drawn.values()) disposeTree(entry.body)
    drawn.clear()
    for (const { sprite } of labelled) disposeTree(sprite)
    for (const helper of outlines.children as Array<BoxHelper>) helper.dispose()
    grid.dispose()
    renderer.dispose()
  }

  return { show, frame, look, snapshot, dispose }
}
