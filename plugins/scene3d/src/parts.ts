import { defaultKinds, type Part, type PartKind, type Scene, type SceneObject } from './contracts.ts'

/**
 * An assembly's pure side, shared by the server (`scene3d.parts`, `scene3d.show`) and the panel: the kinds a scene
 * uses, its parts grouped by ref, and the names an agent or a person points with (an id, a ref, `kind:<key>`) turned
 * into object ids.
 */

export interface KindEntry extends PartKind {
  readonly key: string
}

/** The scene's kinds in order, with any kind a part names that the scene does not define (labelled by its key). */
export const kindsOf = (scene: Scene): ReadonlyArray<KindEntry> => {
  const defined = scene.kinds ?? defaultKinds
  const entries: Array<KindEntry> = Object.entries(defined).map(([key, kind]) => ({ key, ...kind }))
  for (const object of Object.values(scene.objects))
    if (object.part !== undefined && !entries.some(entry => entry.key === object.part?.kind)) entries.push({ key: object.part.kind, label: object.part.kind })
  return entries
    .map((entry, index) => ({ entry, index }))
    .toSorted((a, b) => (a.entry.order ?? 100 + a.index) - (b.entry.order ?? 100 + b.index))
    .map(({ entry }) => entry)
}

export interface PartGroup {
  readonly ref: string
  readonly name: string
  readonly kind: string
  readonly qty: number
  readonly material: string | null
  readonly status: 'todo' | 'doing' | 'done' | 'mixed'
  /** The objects of this ref, in the scene's order. */
  readonly objects: ReadonlyArray<string>
  /** The first object's part: files, link, price… */
  readonly part: Part
  readonly note: string | null
}

const refOf = (id: string, part: Part) => part.ref ?? id

/** The scene's parts, one entry per ref, in the order their first object comes. */
export const partGroups = (scene: Scene): ReadonlyArray<PartGroup> => {
  const groups = new Map<string, { objects: Array<string>; parts: Array<Part>; first: SceneObject; firstId: string }>()
  for (const [id, object] of Object.entries(scene.objects)) {
    const part = object.part
    if (part === undefined) continue
    const ref = refOf(id, part)
    const known = groups.get(ref)
    if (known === undefined) groups.set(ref, { objects: [id], parts: [part], first: object, firstId: id })
    else {
      known.objects.push(id)
      known.parts.push(part)
    }
  }
  return [...groups].map(([ref, group]) => {
    const statuses = new Set(group.parts.map(part => part.status ?? 'todo'))
    const status = statuses.size === 1 ? [...statuses][0] ?? 'todo' : 'mixed'
    const first = group.parts[0] as Part
    return {
      ref,
      name: group.parts.find(part => part.name !== undefined)?.name ?? group.first.name ?? ref,
      kind: first.kind,
      qty: group.parts.reduce((total, part) => total + (part.qty ?? 1), 0),
      material: group.parts.find(part => part.material !== undefined)?.material ?? null,
      status,
      objects: group.objects,
      part: first,
      note: group.first.note ?? null,
    }
  })
}

/** An object and everything under it (its children, theirs…). */
export const subtreeOf = (scene: Scene, id: string): ReadonlyArray<string> => {
  const children = new Map<string, Array<string>>()
  for (const [child, object] of Object.entries(scene.objects))
    if (object.parent !== undefined) children.set(object.parent, [...(children.get(object.parent) ?? []), child])
  const out: Array<string> = []
  const walk = (at: string, depth: number) => {
    if (depth > 64 || out.includes(at)) return
    out.push(at)
    for (const child of children.get(at) ?? []) walk(child, depth + 1)
  }
  walk(id, 0)
  return out
}

/** The part an object belongs to: its own, or the nearest ancestor's. */
export const partOwner = (scene: Scene, id: string): string | undefined => {
  let at: string | undefined = id
  for (let depth = 0; at !== undefined && depth < 64; depth++) {
    const object: SceneObject | undefined = scene.objects[at]
    if (object === undefined) return undefined
    if (object.part !== undefined) return at
    at = object.parent
  }
  return undefined
}

/** The kind of an object: its part's, or its nearest ancestor's; undefined for scenery. */
export const kindOfObject = (scene: Scene, id: string): string | undefined => {
  const owner = partOwner(scene, id)
  return owner === undefined ? undefined : scene.objects[owner]?.part?.kind
}

/**
 * Names as object ids: an id names itself, a ref every object of that ref, `kind:<key>` every part of that kind. What
 * names nothing comes back in `unknown`.
 */
export const resolveNames = (scene: Scene, names: ReadonlyArray<string>): { readonly ids: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> } => {
  const ids: Array<string> = []
  const unknown: Array<string> = []
  const add = (id: string) => {
    if (!ids.includes(id)) ids.push(id)
  }
  for (const name of names) {
    if (scene.objects[name] !== undefined) {
      add(name)
      continue
    }
    const kind = name.startsWith('kind:') ? name.slice(5) : undefined
    const matched = Object.entries(scene.objects).filter(([id, object]) =>
      object.part === undefined ? false : kind === undefined ? refOf(id, object.part) === name : object.part.kind === kind,
    )
    if (matched.length === 0) unknown.push(name)
    for (const [id] of matched) add(id)
  }
  return { ids, unknown }
}
