import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * A `.scene3d` file is JSON a person or an agent can read and write by hand:
 *
 * ```json
 * {
 *   "format": "scene3d",
 *   "version": 1,
 *   "title": "Living room",
 *   "units": "m",
 *   "background": "#1d1f24",
 *   "camera": { "position": [4, 3, 6], "target": [0, 0.5, 0] },
 *   "objects": {
 *     "floor": { "type": "plane", "size": [6, 0, 4], "color": "#8a7f6a" },
 *     "table": { "type": "box", "position": [0, 0.375, 0], "size": [1.2, 0.75, 0.8], "color": "#a0522d" }
 *   }
 * }
 * ```
 *
 * Y is up. Objects are keyed by a stable id, so two writers who touch different objects, or different fields of one
 * object, never collide: the merge works per object and per field (`merge.ts`).
 */

export const sceneExtension = 'scene3d'
export const sceneFormat = 'scene3d'
export const sceneVersion = 1

const Vec3 = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number])
export type Vec3 = typeof Vec3.Type

export const objectTypes = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'plane', 'text', 'line', 'light', 'group', 'mesh'] as const
export const ObjectType = Schema.Literals(objectTypes)
export type ObjectType = typeof ObjectType.Type

export const lightKinds = ['point', 'directional', 'spot', 'ambient', 'hemisphere'] as const

/** An object id: what other objects name as `parent`, and what `scene3d.patch` addresses. */
export const ObjectId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/u)).annotate({
  description: 'A stable object id: letters, digits, `_`, `.` or `-`, up to 64 characters (`table`, `chair-2`).',
})

export const partStatuses = ['todo', 'doing', 'done'] as const
export const PartStatus = Schema.Literals(partStatuses)
export type PartStatus = typeof PartStatus.Type

/**
 * What makes an object a part of an assembly: what kind of part it is (printed, cut, bought…), how many, of what, and
 * the files that make it. The parts list (`scene3d.parts`) groups objects by `ref` (the id when absent).
 */
export const Part = Schema.Struct({
  kind: Schema.String.annotate({
    description: 'A key of the scene’s `kinds` (`printed`, `cut`, `bought`, `hardware`, `host`… or your own): what the parts list filters by.',
  }),
  ref: Schema.optionalKey(
    Schema.String.annotate({ description: 'A part reference several objects share (`rail-panneau`): they count as one line of the parts list.' }),
  ),
  qty: Schema.optionalKey(
    Schema.Number.annotate({ description: 'How many this object stands for (4 screws drawn once). Default 1.' }),
  ),
  name: Schema.optionalKey(
    Schema.String.annotate({ description: 'The line’s name in the parts list when its objects are named one by one (`Platine d’angle` for `Platine av-g`…). Default the first object’s name.' }),
  ),
  material: Schema.optionalKey(Schema.String.annotate({ description: '`PETG`, `TPU 95A`, `CP 6 mm`, `M6×16`…' })),
  status: Schema.optionalKey(PartStatus.annotate({ description: 'Where it is: `todo`, `doing` (printing, ordered…), `done`.' })),
  files: Schema.optionalKey(
    Schema.Struct({
      print: Schema.optionalKey(Schema.String.annotate({ description: 'The model to print (STL, 3MF, OBJ), relative to the scene file.' })),
      cut: Schema.optionalKey(Schema.String.annotate({ description: 'The cut file (SVG, DXF), relative to the scene file.' })),
      source: Schema.optionalKey(Schema.String.annotate({ description: 'The source it is made from (`.scad`, `.FCStd`…), relative to the scene file.' })),
    }),
  ),
  link: Schema.optionalKey(Schema.String.annotate({ description: 'Where to buy it, or a datasheet.' })),
  supplier: Schema.optionalKey(Schema.String),
  price: Schema.optionalKey(Schema.Number.annotate({ description: 'Unit price, in the scene’s currency (euros unless said).' })),
  dims: Schema.optionalKey(Schema.String.annotate({ description: 'Its dimensions in words (`219×392`), for the parts list.' })),
})
export type Part = typeof Part.Type

/**
 * One object of a scene. Every field but `type` is optional and has a default, so `{"type": "box"}` is a 1×1×1 box at
 * the origin. `size` is the object's bounding box in scene units, the same for every shape: a sphere of `[2, 2, 2]` has a
 * radius of 1, a cylinder of `[0.5, 1, 0.5]` is half a unit wide and one tall, a `plane` lies flat (X by Z), a `torus`
 * lies flat with its tube as thick as `size[1]`. `position` is the centre of that box.
 */
export const SceneObject = Schema.Struct({
  type: ObjectType,
  name: Schema.optionalKey(Schema.String.annotate({ description: 'What a person calls it; the id when absent.' })),
  parent: Schema.optionalKey(
    Schema.String.annotate({ description: 'The id of the object (usually a `group`) this one moves with; its position is then relative to it.' }),
  ),
  position: Schema.optionalKey(Vec3.annotate({ description: 'Centre, in scene units, `[x, y, z]`; Y is up. Default `[0, 0, 0]`.' })),
  rotation: Schema.optionalKey(Vec3.annotate({ description: 'Rotation in degrees around X, Y and Z (applied in that order). Default `[0, 0, 0]`.' })),
  scale: Schema.optionalKey(Vec3.annotate({ description: 'Scale factors over `size`. Default `[1, 1, 1]`.' })),
  size: Schema.optionalKey(Vec3.annotate({ description: 'Bounding box in scene units, `[width (x), height (y), depth (z)]`. Default `[1, 1, 1]`.' })),
  color: Schema.optionalKey(Schema.String.annotate({ description: 'A CSS colour, `#rrggbb` preferred. Default a light grey.' })),
  opacity: Schema.optionalKey(Schema.Number.annotate({ description: '0 (invisible) to 1 (opaque). Default 1.' })),
  metalness: Schema.optionalKey(Schema.Number.annotate({ description: '0 to 1. Default 0.' })),
  roughness: Schema.optionalKey(Schema.Number.annotate({ description: '0 to 1. Default 0.8.' })),
  wireframe: Schema.optionalKey(Schema.Boolean),
  visible: Schema.optionalKey(Schema.Boolean.annotate({ description: 'false hides it (and its children). Default true.' })),
  text: Schema.optionalKey(Schema.String.annotate({ description: 'For `text`: the words drawn, `size[1]` high, facing +Z.' })),
  points: Schema.optionalKey(
    Schema.Array(Vec3).annotate({ description: 'For `line`: the points it joins, relative to `position`.' }),
  ),
  light: Schema.optionalKey(Schema.Literals(lightKinds).annotate({ description: 'For `light`: its kind. Default `point`.' })),
  intensity: Schema.optionalKey(Schema.Number.annotate({ description: 'For `light`: its strength. Default 1 (ambient 0.4).' })),
  note: Schema.optionalKey(Schema.String.annotate({ description: 'Free text for the people and agents working on the scene.' })),
  src: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'For `mesh`: a model file (STL, 3MF, OBJ) in millimetres, relative to the scene file or absolute. It is scaled to the scene units, and `position` is where the file’s origin goes (not its centre).',
    }),
  ),
  up: Schema.optionalKey(
    Schema.Literals(['y', 'z']).annotate({ description: 'For `mesh`: the file’s up axis; CAD files are Z-up. Default `z`.' }),
  ),
  part: Schema.optionalKey(Part.annotate({ description: 'Makes the object a part of the assembly, listed in the parts list.' })),
  explode: Schema.optionalKey(
    Vec3.annotate({ description: 'Where it moves (scene units) in the exploded view at full spread. Default: away from the assembly’s centre.' }),
  ),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json).annotate({ description: 'Any other data a tool wants kept with the object.' })),
  by: Schema.optionalKey(Schema.String.annotate({ description: 'Who changed it last; written by the server, ignored on input.' })),
})
export type SceneObject = typeof SceneObject.Type

export const SceneCamera = Schema.Struct({ position: Vec3, target: Vec3 })
export type SceneCamera = typeof SceneCamera.Type

export const kindActions = ['print', 'cut', 'buy', 'none'] as const

/** A kind of part: its label, its colour in the parts list, and what selecting such parts offers. */
export const PartKind = Schema.Struct({
  label: Schema.String,
  color: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(
    Schema.Literals(kindActions).annotate({
      description: '`print` offers a print plate of the selection, `cut` the download of its cut files, `buy` a shopping list. Default `none`.',
    }),
  ),
  order: Schema.optionalKey(Schema.Number.annotate({ description: 'Where it comes in the parts list; lower first.' })),
})
export type PartKind = typeof PartKind.Type

/** The kinds a scene without `kinds` has. */
export const defaultKinds: Readonly<Record<string, PartKind>> = {
  printed: { label: 'Printed', color: '#e8742a', action: 'print', order: 1 },
  cut: { label: 'Cut', color: '#c79a5b', action: 'cut', order: 2 },
  bought: { label: 'Bought', color: '#5b8def', action: 'buy', order: 3 },
  hardware: { label: 'Hardware', color: '#9aa0a6', action: 'buy', order: 4 },
  host: { label: 'Existing', color: '#7d8590', action: 'none', order: 5 },
}

/** A saved way of looking at the scene: a camera, a filter, parts to point at; an assembly step. */
export const SceneView = Schema.Struct({
  label: Schema.String,
  camera: Schema.optionalKey(SceneCamera),
  kinds: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: 'The kinds shown; all when absent.' })),
  highlight: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: 'Object ids or part refs to point at.' })),
  hide: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: 'Object ids or part refs hidden in this view.' })),
  explode: Schema.optionalKey(Schema.Number.annotate({ description: 'The exploded view’s spread, 0 (assembled) to 1.' })),
  note: Schema.optionalKey(Schema.String.annotate({ description: 'What to do or see at this step.' })),
})
export type SceneView = typeof SceneView.Type

/** The fields of a scene besides its objects: what `{"op": "meta"}` changes. */
export const SceneMeta = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  units: Schema.optionalKey(
    Schema.String.annotate({ description: 'What one unit is (`m`, `cm`, `mm`). Mesh files (in mm) are scaled to it. Default `m`.' }),
  ),
  background: Schema.optionalKey(Schema.String.annotate({ description: 'A CSS colour behind the scene.' })),
  grid: Schema.optionalKey(Schema.Boolean.annotate({ description: 'false hides the floor grid. Default true.' })),
  camera: Schema.optionalKey(SceneCamera.annotate({ description: 'Where a viewer opening the scene starts looking from.' })),
  kinds: Schema.optionalKey(
    Schema.Record(Schema.String, PartKind).annotate({
      description: 'The kinds of part this scene uses, by key (`imprime`: `{"label": "Imprimé", "action": "print"}`). Default: printed, cut, bought, hardware, host.',
    }),
  ),
  views: Schema.optionalKey(
    Schema.Array(SceneView).annotate({ description: 'Saved views, in order: also the assembly steps.' }),
  ),
})
export type SceneMeta = typeof SceneMeta.Type

export const Scene = Schema.Struct({
  format: Schema.Literal(sceneFormat),
  version: Schema.Literal(sceneVersion),
  ...SceneMeta.fields,
  objects: Schema.Record(Schema.String, SceneObject),
})
export type Scene = typeof Scene.Type

/** A path to a scene: relative to the workspace (or to `project`), or absolute. */
const ScenePath = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'A `.scene3d` file: relative to the thread’s workspace, or absolute.',
})

const ThreadField = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
    description: 'A thread whose workspace resolves the path, for a caller without a thread of its own (the web page); an agent keeps its own.',
  }),
)

const ProjectField = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
    description:
      'A known project folder (as `projects.list` names it) that resolves the path, for a caller without a thread of its own (the web page); an agent keeps its own workspace.',
  }),
)

/** A content hash of the file as written: what a writer read, so the server can merge what changed since. */
export const Revision = Schema.String.annotate({ description: 'The revision a read or a write answered (a content hash of the file).' })

/** One field two writers both changed since the base: the value kept and the value dropped. */
export const Conflict = Schema.Struct({
  /** The object id, or `scene` for a scene field (`title`, `camera`…). */
  object: Schema.String,
  /** The field, or `*` when one side removed the whole object and the other changed it. */
  field: Schema.String,
  kept: Schema.Literals(['yours', 'theirs']),
  yours: Schema.NullOr(Schema.Json),
  theirs: Schema.NullOr(Schema.Json),
  /** Who wrote `theirs`, when the file says. */
  by: Schema.NullOr(Schema.String),
})
export type Conflict = typeof Conflict.Type

export const SceneSnapshot = Schema.Struct({
  /** Absolute path of the file on the server. */
  path: Schema.String,
  name: Schema.String,
  revision: Revision,
  scene: Scene,
  /** What in the file was left out because it did not read as a scene field (an unknown type, a bad vector). */
  warnings: Schema.Array(Schema.String),
})
export type SceneSnapshot = typeof SceneSnapshot.Type

export const SceneWritten = Schema.Struct({
  ...SceneSnapshot.fields,
  /** `true` when another writer had changed the file since `baseRevision`: the answer is the merge. */
  merged: Schema.Boolean,
  /** `true` when `baseRevision` was named but is not known any more: the merge kept every object either side has. */
  baseUnknown: Schema.Boolean,
  conflicts: Schema.Array(Conflict),
  /** What this write changed, in words (`added table; set chair.color`). */
  summary: Schema.String,
})
export type SceneWritten = typeof SceneWritten.Type

export const SceneFile = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  /** Relative to the folder listed. */
  relative: Schema.String,
  modifiedAt: Schema.Number,
})
export type SceneFile = typeof SceneFile.Type

export const SceneProject = Schema.Struct({ path: Schema.String, name: Schema.String })
export type SceneProject = typeof SceneProject.Type

/** The scene cannot be read or written: not there, outside the workspace, not a scene, or a write that was refused. */
export class Scene3dRefused extends Schema.TaggedError<Scene3dRefused>()('Scene3dRefused', {
  reason: Schema.Literals(['not-found', 'outside-workspace', 'invalid', 'exists', 'unreadable', 'bad-patch', 'busy']),
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One edit of `scene3d.patch`. */
export const PatchOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal('add'),
    id: Schema.optionalKey(ObjectId.annotate({ description: 'The new object’s id; one is made from its type when absent (`box-3`).' })),
    object: SceneObject,
  }),
  Schema.Struct({
    op: Schema.Literal('set'),
    id: Schema.String,
    fields: Schema.Record(Schema.String, Schema.NullOr(Schema.Json)).annotate({
      description: 'The fields to change, as in the object (`{"color": "#ff0000", "position": [1, 0, 2]}`); `null` removes a field (back to its default).',
    }),
  }),
  Schema.Struct({ op: Schema.Literal('remove'), id: Schema.String }),
  Schema.Struct({
    op: Schema.Literal('meta'),
    fields: Schema.Record(Schema.String, Schema.NullOr(Schema.Json)).annotate({
      description: 'Scene fields to change: `title`, `units`, `background`, `grid`, `camera`, `kinds`, `views`; `null` removes one.',
    }),
  }),
])
export type PatchOp = typeof PatchOp.Type

export const scene3dFiles = defineOperation({
  id: 'scene3d.files',
  kind: 'query',
  description:
    'Lists the `.scene3d` scene files of the workspace (or of `project`), newest first, with the known projects to pick another folder from; it skips `node_modules`, `.git`, `.jj` and build output. Open one in the 3D scene panel by linking its absolute path in your answer (`[chariot.scene3d](/abs/path/chariot.scene3d)`): a click opens it. Read-only.',
  input: Schema.Struct({
    thread: ThreadField,
    project: ProjectField,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({
    /** The folder listed. */
    root: Schema.String,
    files: Schema.Array(SceneFile),
    truncated: Schema.Boolean,
    projects: Schema.Array(SceneProject),
  }),
  error: Scene3dRefused,
})

export const scene3dRead = defineOperation({
  id: 'scene3d.read',
  kind: 'query',
  description:
    'Reads a `.scene3d` scene: its objects by id, its title, camera and units, and its `revision`. Pass that revision as `baseRevision` to `scene3d.patch` or `scene3d.write` so edits made meanwhile by others are merged instead of overwritten. Read-only.',
  input: Schema.Struct({ path: ScenePath, thread: ThreadField, project: ProjectField }),
  output: SceneSnapshot,
  error: Scene3dRefused,
})

export const scene3dCreate = defineOperation({
  id: 'scene3d.create',
  kind: 'mutation',
  description:
    'Creates a new `.scene3d` scene file (the extension is added when missing), empty or with the given objects, and answers it with its revision. Refuses a file that already exists. The person sees it live in the 3D scene panel: link its absolute path in your answer (`[name.scene3d](/abs/path/name.scene3d)`): a click opens it. Runs only when the user asked.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    ...SceneMeta.fields,
    objects: Schema.optionalKey(Schema.Record(Schema.String, SceneObject)),
  }),
  output: SceneWritten,
  error: Scene3dRefused,
})

export const scene3dPatch = defineOperation({
  id: 'scene3d.patch',
  kind: 'mutation',
  description:
    'Edits a `.scene3d` scene with a list of operations, applied in order and saved at once: `{"op": "add", "id": "lamp", "object": {"type": "cylinder", ...}}`, `{"op": "set", "id": "lamp", "fields": {"color": "#ffcc00"}}`, `{"op": "remove", "id": "lamp"}`, `{"op": "meta", "fields": {"title": "..."}}`. Other people and agents may edit the same scene: pass the `revision` you read as `baseRevision` and the server merges per object and per field; when both changed the same field yours is kept and the answer lists it in `conflicts`. The person watching the scene sees the change live. Runs only when the user asked.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    ops: Schema.NonEmptyArray(PatchOp),
    baseRevision: Schema.optionalKey(Revision),
  }),
  output: SceneWritten,
  error: Scene3dRefused,
})

export const scene3dWrite = defineOperation({
  id: 'scene3d.write',
  kind: 'mutation',
  description:
    'Saves a whole `.scene3d` scene, merged with what others saved since `baseRevision` (the revision you read): an object or field only the other side changed keeps their change, one only you changed takes yours, and one both changed takes yours and is listed in `conflicts`. Without `baseRevision` the scene replaces the file. Prefer `scene3d.patch` for a few edits. Runs only when the user asked.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    scene: Scene,
    baseRevision: Schema.optionalKey(Revision),
  }),
  output: SceneWritten,
  error: Scene3dRefused,
})

export const SceneHistoryEntry = Schema.Struct({
  revision: Revision,
  at: Schema.Number,
  by: Schema.String,
  summary: Schema.String,
})
export type SceneHistoryEntry = typeof SceneHistoryEntry.Type

export const scene3dHistory = defineOperation({
  id: 'scene3d.history',
  kind: 'query',
  description:
    'The saves of a `.scene3d` scene this server saw, newest first: revision, time, who and what changed. Read-only.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ path: Schema.String, entries: Schema.Array(SceneHistoryEntry) }),
  error: Scene3dRefused,
})

/** A label the agent pins on an object while pointing at it. */
export const FocusLabel = Schema.Struct({
  id: Schema.String.annotate({ description: 'An object id or a part ref.' }),
  text: Schema.String,
})

/**
 * What an agent points at in a scene: the panels watching it frame those objects, light them up and show the message.
 * Kept in memory only (the latest per scene), never written to the file.
 */
export const SceneFocus = Schema.Struct({
  /** The object ids pointed at, refs and kinds resolved. */
  ids: Schema.Array(Schema.String),
  /** The kinds shown; every kind when empty. */
  kinds: Schema.Array(Schema.String),
  /** `true`: every other object is ghosted. */
  isolate: Schema.Boolean,
  explode: Schema.NullOr(Schema.Number),
  labels: Schema.Array(FocusLabel),
  camera: Schema.NullOr(SceneCamera),
  /** A saved view applied (its index in `views`). */
  view: Schema.NullOr(Schema.Int),
  message: Schema.NullOr(Schema.String),
  by: Schema.NullOr(Schema.String),
  at: Schema.Number,
})
export type SceneFocus = typeof SceneFocus.Type

/** What `scene3d.watch` sends: the scene now, then again after each change on disk; or why it cannot be shown. */
export const SceneEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', { snapshot: SceneSnapshot, by: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Missing', { path: Schema.String }),
  Schema.TaggedStruct('Invalid', { path: Schema.String, message: Schema.String }),
  /** An agent points at something (`scene3d.show`); `focus` null: it stopped pointing. */
  Schema.TaggedStruct('Focus', { focus: Schema.NullOr(SceneFocus) }),
])
export type SceneEvent = typeof SceneEvent.Type

export const scene3dWatch = defineOperation({
  id: 'scene3d.watch',
  kind: 'subscription',
  description:
    'A `.scene3d` scene now, then again after each change of its file, whoever made it (an agent’s patch, a person’s edit, a text editor). Read-only.',
  input: Schema.Struct({ path: ScenePath, thread: ThreadField, project: ProjectField }),
  output: SceneEvent,
  error: Scene3dRefused,
})

export const scene3dShow = defineOperation({
  id: 'scene3d.show',
  kind: 'mutation',
  description:
    'Points at things in a `.scene3d` scene for the person watching it in the 3D panel, without changing the file: `focus` (object ids, part refs, or `kind:<key>`) are lit up and framed, `isolate` ghosts everything else, `kinds` filters the parts shown, `explode` (0 to 1) spreads the assembly, `labels` pin a short text on objects, `view` applies a saved view by label or index, `message` is shown above the scene. `clear: true` stops pointing. Answers what matched and how many panels are watching (0: link the scene’s absolute path in your answer, a click opens it). Use it whenever you explain an assembly, a part or a step.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    focus: Schema.optionalKey(Schema.Array(Schema.String)),
    isolate: Schema.optionalKey(Schema.Boolean),
    kinds: Schema.optionalKey(Schema.Array(Schema.String)),
    // Some MCP clients send a number as a string ("0.35"): it is read as the number it spells.
    explode: Schema.optionalKey(Schema.Union([Schema.Number, Schema.NumberFromString]).check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
    labels: Schema.optionalKey(Schema.Array(FocusLabel)),
    view: Schema.optionalKey(Schema.Union([Schema.String, Schema.Int])),
    camera: Schema.optionalKey(SceneCamera.annotate({ description: 'Where to look from; framed on the focus when absent.' })),
    message: Schema.optionalKey(Schema.String),
    clear: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({
    path: Schema.String,
    ids: Schema.Array(Schema.String),
    /** Names in `focus` or `labels` that matched no object, ref or kind. */
    unknown: Schema.Array(Schema.String),
    /** Panels watching the scene now. */
    watchers: Schema.Int,
  }),
  error: Scene3dRefused,
})

/** A file a part names, resolved against the scene. */
export const PartFile = Schema.Struct({
  /** As the scene names it. */
  name: Schema.String,
  /** Absolute path on the server. */
  path: Schema.String,
  exists: Schema.Boolean,
})
export type PartFile = typeof PartFile.Type

/** One line of the parts list: every object of one ref (or one object without a ref). */
export const PartLine = Schema.Struct({
  ref: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  qty: Schema.Number,
  material: Schema.NullOr(Schema.String),
  /** `todo`, `doing`, `done`, or `mixed` when its objects differ. */
  status: Schema.Literals(['todo', 'doing', 'done', 'mixed']),
  objects: Schema.Array(Schema.String),
  print: Schema.NullOr(PartFile),
  cut: Schema.NullOr(PartFile),
  source: Schema.NullOr(PartFile),
  link: Schema.NullOr(Schema.String),
  supplier: Schema.NullOr(Schema.String),
  price: Schema.NullOr(Schema.Number),
  dims: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
})
export type PartLine = typeof PartLine.Type

export const scene3dParts = defineOperation({
  id: 'scene3d.parts',
  kind: 'query',
  description:
    'The parts list of a `.scene3d` assembly: every object with a `part`, grouped by `ref`, by kind (printed, cut, bought… as the scene’s `kinds` define them), with quantities, materials, status, and its print, cut and source files (whether each exists). `kinds` keeps only those. Read-only.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    kinds: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  output: Schema.Struct({
    path: Schema.String,
    title: Schema.NullOr(Schema.String),
    kinds: Schema.Array(Schema.Struct({ key: Schema.String, ...PartKind.fields, lines: Schema.Int, qty: Schema.Number })),
    lines: Schema.Array(PartLine),
  }),
  error: Scene3dRefused,
})

/** A file beside a scene (a mesh, a cut file) as bytes, base64: what the panel draws or downloads. */
export const scene3dAsset = defineOperation({
  id: 'scene3d.asset',
  kind: 'query',
  description:
    'Reads a file a `.scene3d` scene names (a part’s cut SVG, a source file), relative to the scene, as base64 bytes, up to 32 MB: what the 3D panel downloads. Read-only.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    file: Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Relative to the scene file, or absolute.' }),
  }),
  output: Schema.Struct({ path: Schema.String, name: Schema.String, size: Schema.Int, base64: Schema.String }),
  error: Scene3dRefused,
})

/** One drawable part of a mesh file: base64 `Float32Array` corners, 9 numbers per triangle, in the file's millimetres. */
export const MeshData = Schema.Struct({
  path: Schema.String,
  parts: Schema.Array(Schema.Struct({ name: Schema.String, colour: Schema.NullOr(Schema.String), positions: Schema.String })),
  triangles: Schema.Int,
  bounds: Schema.Struct({ min: Vec3, max: Vec3 }),
  notes: Schema.Array(Schema.String),
})
export type MeshData = typeof MeshData.Type

export const scene3dMesh = defineOperation({
  id: 'scene3d.mesh',
  kind: 'query',
  description:
    'Reads the model file (STL, 3MF, OBJ) of a `mesh` object, relative to the scene, as the triangles the 3D panel draws. Read-only.',
  input: Schema.Struct({
    path: ScenePath,
    thread: ThreadField,
    project: ProjectField,
    src: Schema.Trimmed.check(Schema.isNonEmpty()),
  }),
  output: MeshData,
  error: Scene3dRefused,
})

/** What a person has selected in a 3D panel: the parts (or objects) they point at with the mouse. */
export const PersonSelection = Schema.Struct({
  path: Schema.String,
  title: Schema.NullOr(Schema.String),
  /** The thread the panel was opened beside, if any. */
  thread: Schema.NullOr(Schema.String),
  by: Schema.String,
  at: Schema.Number,
  /** The parts lines the selection covers. */
  lines: Schema.Array(Schema.Struct({ ref: Schema.String, name: Schema.String, kind: Schema.String, qty: Schema.Number, material: Schema.NullOr(Schema.String), status: Schema.String })),
  /** Selected objects that belong to no part (scenery, a light…). */
  objects: Schema.Array(Schema.String),
})
export type PersonSelection = typeof PersonSelection.Type

export const scene3dSelect = defineOperation({
  id: 'scene3d.select',
  kind: 'mutation',
  description:
    'What the person selected in the 3D panel (object ids; empty clears it), kept in memory for the agents of the panel’s thread: `scene3d.selection` reads it and their turns are told. Changes no file.',
  input: Schema.Struct({ path: ScenePath, thread: ThreadField, project: ProjectField, ids: Schema.Array(Schema.String) }),
  output: Schema.Struct({ path: Schema.String, lines: Schema.Int }),
  error: Scene3dRefused,
})

export const scene3dSelection = defineOperation({
  id: 'scene3d.selection',
  kind: 'query',
  description:
    'What the person has selected right now in the 3D panel (the last 30 minutes): the scene, the parts lines (ref, name, kind, quantity) and other objects. When they say “this one”, “celle-ci”, “these parts” about an assembly, this is what they mean. `path` narrows it to one scene; without it, every scene of this thread’s panels. Read-only.',
  input: Schema.Struct({ path: Schema.optionalKey(ScenePath), thread: ThreadField, project: ProjectField }),
  output: Schema.Struct({ selections: Schema.Array(PersonSelection) }),
  error: Scene3dRefused,
})

export const InventoryScene = Schema.Struct({ project: Schema.NonEmptyString, path: Schema.NonEmptyString })
export const InventoryItem = Schema.Struct({
  scene: Schema.optionalKey(InventoryScene),
  web: Schema.String,
  name: Schema.String, quantity: Schema.NullOr(Schema.Number), status: Schema.String,
  location: Schema.String, code: Schema.NullOr(Schema.String), photo: Schema.NullOr(Schema.String),
  destination: Schema.NullOr(Schema.String),
})
export type InventoryItem = typeof InventoryItem.Type

export const scene3dInventory = defineOperation({
  id: 'scene3d.inventory',
  kind: 'query',
  description: 'Read one workshop inventory card for a rangement:412 reference in the chat.',
  input: Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)) }),
  output: Schema.Struct({ state: Schema.Literals(['ok', 'missing', 'offline']), item: Schema.NullOr(InventoryItem) }),
  error: Schema.Never,
})

export const operations = [
  scene3dInventory,
  scene3dFiles,
  scene3dRead,
  scene3dCreate,
  scene3dPatch,
  scene3dWrite,
  scene3dHistory,
  scene3dWatch,
  scene3dShow,
  scene3dParts,
  scene3dAsset,
  scene3dMesh,
  scene3dSelect,
  scene3dSelection,
] as const
