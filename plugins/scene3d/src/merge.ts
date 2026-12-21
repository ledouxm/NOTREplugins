import { Option, Schema } from 'effect'
import {
  type Conflict,
  type PatchOp,
  type Scene,
  SceneMeta,
  SceneObject,
  sceneFormat,
  sceneVersion,
} from './contracts.ts'

/**
 * The scene file's pure side: reading a file leniently, writing it the same way every time, its revision, applying a
 * patch, and the three-way merge that lets several writers save the same scene. Nothing here touches the disk.
 */

type Json = Schema.Json
type JsonObject = { readonly [key: string]: Json }
type Mutable<Value> = { -readonly [Key in keyof Value]: Value[Key] }

export const emptyScene = (meta: Partial<Omit<Scene, 'format' | 'version' | 'objects'>> = {}): Scene => ({
  format: sceneFormat,
  version: sceneVersion,
  ...meta,
  objects: {},
})

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** JSON with object keys sorted: two values are equal when their canonical texts are. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isObject(value))
    return `{${Object.keys(value)
      .filter(key => value[key] !== undefined)
      .toSorted()
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

export const same = (left: unknown, right: unknown): boolean => canonical(left) === canonical(right)

const objectFields = SceneObject.fields
const metaFields = SceneMeta.fields
const metaKeys = Object.keys(metaFields) as ReadonlyArray<keyof typeof metaFields>

/** One field checked alone against its schema, so a bad field drops only itself. */
const fieldOf = (fields: Schema.Struct.Fields, key: string, value: unknown): Option.Option<unknown> => {
  const schema = fields[key]
  if (schema === undefined) return Option.none()
  return Option.map(Schema.decodeUnknownOption(Schema.Struct({ [key]: schema }) as unknown as Schema.Codec<unknown>)({ [key]: value }), decoded => (decoded as Record<string, unknown>)[key])
}

/**
 * A file's text as a scene, keeping what reads and naming what does not: a person or an agent editing the file by hand
 * may leave one bad vector or an unknown field, and the rest of the scene should still show.
 */
export const parseScene = (text: string): { readonly scene: Scene; readonly warnings: ReadonlyArray<string> } | { readonly error: string } => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { error: `the file is not JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!isObject(raw)) return { error: 'the file is not a JSON object' }
  if (raw['format'] !== undefined && raw['format'] !== sceneFormat) return { error: `the file's format is ${JSON.stringify(raw['format'])}, not "scene3d"` }
  const warnings: Array<string> = []
  const scene: Mutable<Scene> = emptyScene()
  for (const key of metaKeys) {
    if (raw[key] === undefined) continue
    const value = fieldOf(metaFields, key, raw[key])
    if (Option.isSome(value)) Object.assign(scene, { [key]: value.value })
    else warnings.push(`scene field ${key} was left out: it does not read as a ${key}`)
  }
  for (const key of Object.keys(raw))
    if (!['format', 'version', 'objects', ...metaKeys].includes(key)) warnings.push(`unknown scene field ${key} was left out`)
  const objects = raw['objects'] ?? {}
  if (!isObject(objects)) return { error: 'the file’s objects is not a JSON object keyed by id' }
  const read: Record<string, SceneObject> = {}
  for (const [id, value] of Object.entries(objects)) {
    if (!isObject(value)) {
      warnings.push(`object ${id} was left out: it is not a JSON object`)
      continue
    }
    const type = fieldOf(objectFields, 'type', value['type'])
    if (Option.isNone(type)) {
      warnings.push(`object ${id} was left out: its type ${JSON.stringify(value['type'])} is not one of the known shapes`)
      continue
    }
    const object: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(value)) {
      const decoded = fieldOf(objectFields, key, field)
      if (Option.isSome(decoded)) object[key] = decoded.value
      else warnings.push(key in objectFields ? `${id}.${key} was left out: it does not read as a ${key}` : `${id}.${key} is not a scene field and was left out`)
    }
    read[id] = object as SceneObject
  }
  return { scene: { ...scene, objects: read }, warnings }
}

/** Arrays of plain values on one line (`[1, 0, 2]`), the rest indented: a scene a person can read in a diff. */
const pretty = (value: unknown, indent: string): string => {
  if (Array.isArray(value)) {
    if (value.every(item => !isObject(item) && !Array.isArray(item))) return `[${value.map(item => JSON.stringify(item)).join(', ')}]`
    if (value.length === 0) return '[]'
    const inner = `${indent}  `
    return `[\n${value.map(item => inner + pretty(item, inner)).join(',\n')}\n${indent}]`
  }
  if (isObject(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined)
    if (keys.length === 0) return '{}'
    const inner = `${indent}  `
    return `{\n${keys.map(key => `${inner}${JSON.stringify(key)}: ${pretty(value[key], inner)}`).join(',\n')}\n${indent}}`
  }
  return JSON.stringify(value) ?? 'null'
}

const sceneKeyOrder = ['format', 'version', 'title', 'units', 'background', 'grid', 'camera', 'kinds', 'views', 'objects'] as const
const objectKeyOrder = Object.keys(objectFields)

const ordered = <Value extends object>(value: Value, order: ReadonlyArray<string>): Value => {
  const record = value as Record<string, unknown>
  const keys = [...order.filter(key => key in record), ...Object.keys(record).filter(key => !order.includes(key))]
  return Object.fromEntries(keys.map(key => [key, record[key]])) as Value
}

/** The file's text for a scene: the same scene always writes the same bytes, so its revision is stable. */
export const sceneText = (scene: Scene): string => {
  const objects = Object.fromEntries(Object.entries(scene.objects).map(([id, object]) => [id, ordered(object, objectKeyOrder)]))
  return `${pretty(ordered({ ...scene, objects }, sceneKeyOrder), '')}\n`
}

/** cyrb53: a fast 53-bit string hash. */
const cyrb53 = (text: string, seed: number): number => {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

/** A file's revision: a hash of its exact text, so any change on disk (a text editor's too) is a new revision. */
export const revisionOf = (text: string): string => `${cyrb53(text, 0).toString(16).padStart(14, '0')}${cyrb53(text, 1).toString(16).padStart(14, '0')}`

/** An id for a new object of `type` that `taken` does not hold: `box-1`, `box-2`… */
export const freshId = (type: string, taken: (id: string) => boolean): string => {
  for (let count = 1; ; count++) {
    const id = `${type}-${count}`
    if (!taken(id)) return id
  }
}

export class PatchRefused extends Error {}

const withoutBy = (object: SceneObject | undefined): Omit<SceneObject, 'by'> | undefined => {
  if (object === undefined) return undefined
  const { by: _by, ...rest } = object
  return rest
}

/**
 * The patch applied to `base`. An object the patch names that `base` lacks but `current` holds (another writer added it
 * after the base was read) is taken from `current` first, so the patch can change what the writer was just shown.
 */
export const applyOps = (
  base: Scene,
  ops: ReadonlyArray<PatchOp>,
  current?: Scene,
): { readonly scene: Scene; readonly summary: ReadonlyArray<string> } => {
  const objects: Record<string, SceneObject> = { ...base.objects }
  let meta: Record<string, unknown> = Object.fromEntries(metaKeys.flatMap(key => (base[key] === undefined ? [] : [[key, base[key]]])))
  const summary: Array<string> = []
  const lookup = (id: string) => {
    const own = objects[id]
    if (own !== undefined) return own
    const theirs = current?.objects[id]
    if (theirs !== undefined) objects[id] = theirs
    return theirs
  }
  const checked = (id: string, object: unknown): SceneObject => {
    const decoded = Schema.decodeUnknownOption(SceneObject)(object)
    if (Option.isNone(decoded)) throw new PatchRefused(`${id} would not be a valid object: ${JSON.stringify(object)}`)
    return decoded.value
  }
  for (const op of ops) {
    switch (op.op) {
      case 'add': {
        const id = op.id ?? freshId(op.object.type, taken => lookup(taken) !== undefined)
        if (lookup(id) !== undefined) throw new PatchRefused(`there is already an object ${id}`)
        const { by: _by, ...object } = op.object
        objects[id] = checked(id, object)
        summary.push(`added ${id}`)
        break
      }
      case 'set': {
        const object = lookup(op.id)
        if (object === undefined) throw new PatchRefused(`there is no object ${op.id}`)
        const next: Record<string, unknown> = { ...object }
        for (const [key, value] of Object.entries(op.fields)) {
          if (key === 'by') continue
          if (value === null) delete next[key]
          else next[key] = value
        }
        objects[op.id] = checked(op.id, next)
        summary.push(`set ${Object.keys(op.fields).map(key => `${op.id}.${key}`).join(', ')}`)
        break
      }
      case 'remove': {
        if (lookup(op.id) === undefined) {
          summary.push(`${op.id} was already gone`)
          break
        }
        delete objects[op.id]
        // Its children stay, at the top level: removing a group never removes what someone else put in it.
        for (const [id, object] of Object.entries(objects))
          if (object.parent === op.id) {
            const { parent: _parent, ...rest } = object
            objects[id] = rest
          }
        summary.push(`removed ${op.id}`)
        break
      }
      case 'meta': {
        const next: Record<string, unknown> = { ...meta }
        for (const [key, value] of Object.entries(op.fields)) {
          if (!(metaKeys as ReadonlyArray<string>).includes(key)) throw new PatchRefused(`${key} is not a scene field (${metaKeys.join(', ')})`)
          if (value === null) delete next[key]
          else next[key] = value
        }
        const decoded = Schema.decodeUnknownOption(SceneMeta)(next)
        if (Option.isNone(decoded)) throw new PatchRefused(`the scene fields would not be valid: ${JSON.stringify(op.fields)}`)
        meta = { ...decoded.value }
        summary.push(`set ${Object.keys(op.fields).join(', ')}`)
        break
      }
    }
  }
  return { scene: { format: sceneFormat, version: sceneVersion, ...meta, objects }, summary }
}

interface FieldMerge {
  readonly value: unknown
  readonly conflict?: { readonly yours: unknown; readonly theirs: unknown }
}

/** One value, three ways: the side that changed it wins; both changed it differently, yours wins and it is a conflict. */
const mergeValue = (base: unknown, yours: unknown, theirs: unknown): FieldMerge => {
  if (same(yours, theirs)) return { value: yours }
  if (same(yours, base)) return { value: theirs }
  if (same(theirs, base)) return { value: yours }
  return { value: yours, conflict: { yours, theirs } }
}

const asJson = (value: unknown): Json | null => (value === undefined ? null : (value as Json))

/**
 * `yours` and `theirs`, two scenes both made from `base`, as one: per scene field, per object, per object field.
 *
 * - An object only one side added, changed or removed takes that side's change.
 * - Both changed one field differently: yours is kept, and the conflict names both values.
 * - One side removed an object the other changed: the changed object is kept (work is never dropped silently), and the
 *   conflict says so (`field: '*'`).
 *
 * `base` undefined means the base is not known any more: every object either side has is kept, fields both hold
 * differently take yours.
 */
export const merge3 = (
  base: Scene | undefined,
  yours: Scene,
  theirs: Scene,
): { readonly scene: Scene; readonly conflicts: ReadonlyArray<Conflict> } => {
  const conflicts: Array<Conflict> = []
  const scene: Record<string, unknown> = { format: sceneFormat, version: sceneVersion }
  for (const key of metaKeys) {
    const merged = mergeValue(base?.[key], yours[key], theirs[key])
    if (merged.value !== undefined) scene[key] = merged.value
    if (merged.conflict !== undefined)
      conflicts.push({ object: 'scene', field: key, kept: 'yours', yours: asJson(merged.conflict.yours), theirs: asJson(merged.conflict.theirs), by: null })
  }
  const objects: Record<string, SceneObject> = {}
  const ids = [...new Set([...Object.keys(theirs.objects), ...Object.keys(yours.objects), ...Object.keys(base?.objects ?? {})])]
  for (const id of ids) {
    const was = withoutBy(base?.objects[id])
    const mine = withoutBy(yours.objects[id])
    const other = theirs.objects[id]
    const others = withoutBy(other)
    const by = other?.by ?? null
    if (mine === undefined && others === undefined) continue
    if (mine === undefined) {
      // Removed on your side (or never seen there, when the base is unknown).
      if (was === undefined || same(was, others)) {
        if (was === undefined && others !== undefined) objects[id] = other as SceneObject
        continue
      }
      objects[id] = other as SceneObject
      conflicts.push({ object: id, field: '*', kept: 'theirs', yours: null, theirs: asJson(others), by })
      continue
    }
    if (others === undefined) {
      if (was !== undefined && same(was, mine)) continue
      objects[id] = mine as SceneObject
      if (was !== undefined) conflicts.push({ object: id, field: '*', kept: 'yours', yours: asJson(mine), theirs: null, by: null })
      continue
    }
    const merged: Record<string, unknown> = {}
    const keys = [...new Set([...Object.keys(others), ...Object.keys(mine), ...Object.keys(was ?? {})])]
    for (const key of keys) {
      const field = mergeValue((was as Record<string, unknown> | undefined)?.[key], (mine as Record<string, unknown>)[key], (others as Record<string, unknown>)[key])
      if (field.value !== undefined) merged[key] = field.value
      if (field.conflict !== undefined)
        conflicts.push({ object: id, field: key, kept: 'yours', yours: asJson(field.conflict.yours), theirs: asJson(field.conflict.theirs), by })
    }
    if (other?.by !== undefined) merged['by'] = other.by
    objects[id] = merged as SceneObject
  }
  // An object whose parent is gone moves to the top level rather than pointing at nothing.
  for (const [id, object] of Object.entries(objects))
    if (object.parent !== undefined && objects[object.parent] === undefined) {
      const { parent: _parent, ...rest } = object
      objects[id] = rest
    }
  return { scene: { ...(scene as Omit<Scene, 'objects'>), objects }, conflicts }
}

/** Marks with `by` every object that differs from what the file held before this save. */
export const stamp = (scene: Scene, before: Scene | undefined, by: string): Scene => {
  const objects: Record<string, SceneObject> = {}
  for (const [id, object] of Object.entries(scene.objects)) {
    const previous = before?.objects[id]
    objects[id] = same(withoutBy(object), withoutBy(previous)) ? (previous ?? object) : { ...object, by }
  }
  return { ...scene, objects }
}

/** In words, what changed from `before` to `after`: `added lamp; changed table, chair; removed rug`. */
export const describeChange = (before: Scene | undefined, after: Scene): string => {
  const added: Array<string> = []
  const changed: Array<string> = []
  const removed: Array<string> = []
  for (const [id, object] of Object.entries(after.objects)) {
    const previous = before?.objects[id]
    if (previous === undefined) added.push(id)
    else if (!same(withoutBy(previous), withoutBy(object))) changed.push(id)
  }
  for (const id of Object.keys(before?.objects ?? {})) if (after.objects[id] === undefined) removed.push(id)
  const metaChanged = metaKeys.filter(key => !same(before?.[key], after[key]))
  const parts = [
    added.length > 0 ? `added ${added.join(', ')}` : '',
    changed.length > 0 ? `changed ${changed.join(', ')}` : '',
    removed.length > 0 ? `removed ${removed.join(', ')}` : '',
    metaChanged.length > 0 ? `set ${metaChanged.join(', ')}` : '',
  ].filter(part => part !== '')
  return parts.length === 0 ? 'no change' : parts.join('; ')
}
