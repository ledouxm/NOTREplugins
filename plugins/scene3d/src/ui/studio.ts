import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { Download } from './download.ts'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { Mesh } from 'notrecode-plugin-print3d/mesh'
import {
  Conflict,
  lightKinds,
  type ObjectType,
  PartLine,
  PatchOp,
  Scene,
  SceneCamera,
  SceneEvent,
  SceneFile,
  SceneFocus,
  type SceneObject,
  SceneProject,
  type SceneView,
  type Vec3,
  scene3dCreate,
  scene3dFiles,
  scene3dMesh,
  scene3dSelect,
  scene3dParts,
  scene3dPatch,
  scene3dWatch,
} from '../contracts.ts'
import { applyOps, freshId, same } from '../merge.ts'
import { type PartGroup, kindOfObject, kindsOf, partGroups, partOwner, resolveNames, subtreeOf } from '../parts.ts'
import { downloadCuts, makePlates, money, type PlateGroup, planCuts, planPlates, shoppingText, slug } from './actions.ts'
import { createStage, type GizmoMode, type LoadedMesh, type Stage } from './stage.ts'

/**
 * The 3D scenes panel: one `.scene3d` file drawn live and navigable, shared with the agents that edit it. The **Scenes**
 * tab picks a project (or the thread's workspace) and lists its scenes, and makes a new one; **Parts** is the assembly's
 * parts list (shown first when the scene has parts): filtered by kind (printed, cut, bought… as the scene defines them),
 * spread apart, stepped through its saved views, and the parts selected sent on (a print plate, the cut files, a shopping
 * list); **Objects** lists the scene's objects and adds primitives; **Selection** edits the selected object's fields.
 * Every edit is drawn at once and sent as a `scene3d.patch` from the revision last seen, so the server merges it with
 * what agents wrote meanwhile; the `scene3d.watch` subscription then brings every writer's change, which glows for a
 * moment where it landed, and what an agent points at (`scene3d.show`), which lights up with its message above.
 */

const Tab = Schema.Literals(['scenes', 'parts', 'objects', 'selection'])
type Tab = typeof Tab.Type
const Mode = Schema.Literals(['translate', 'rotate', 'scale'])
const Status = Schema.Literals(['none', 'loading', 'live', 'missing', 'invalid'])
const FilesState = Schema.Literals(['idle', 'loading', 'ready', 'failed'])
const Tone = Schema.Literals(['info', 'warn', 'error'])
const FilterMode = Schema.Literals(['hide', 'ghost'])
const Busy = Schema.Literals(['none', 'plate', 'cuts'])

const Model = Schema.Struct({
  instance: Schema.String,
  path: Schema.String,
  project: Schema.String,
  threadId: Schema.String,
  status: Status,
  message: Schema.String,
  scene: Schema.NullOr(Scene),
  revision: Schema.String,
  /** Bumped whenever the drawn scene changes, so the canvas redraws; the scene itself reaches it beside the model. */
  version: Schema.Int,
  frameTick: Schema.Int,
  /** What the next frame frames; the selection, else what is pointed at, else everything, when empty. */
  frameIds: Schema.Array(Schema.String),
  /** Bumped to move the view to the camera kept beside the model (a saved view's, an agent's). */
  cameraTick: Schema.Int,
  /** Bumped when a mesh file arrives, so the canvas draws it. */
  meshTick: Schema.Int,
  flash: Schema.Array(Schema.String),
  selected: Schema.Array(Schema.String),
  hovered: Schema.Array(Schema.String),
  tab: Tab,
  mode: Mode,
  lastBy: Schema.String,
  /** Patches sent and not answered yet: a watched scene that arrives meanwhile waits, so it never undoes an edit drawn. */
  pending: Schema.Int,
  waiting: Schema.NullOr(SceneEvent),
  notice: Schema.NullOr(Schema.Struct({ tone: Tone, text: Schema.String })),
  filesState: FilesState,
  filesMessage: Schema.String,
  root: Schema.String,
  files: Schema.Array(SceneFile),
  projects: Schema.Array(SceneProject),
  truncated: Schema.Boolean,
  newName: Schema.String,
  /** The parts list as the server reads it: each part's files resolved and checked. */
  lines: Schema.Array(PartLine),
  hiddenKinds: Schema.Array(Schema.String),
  filterMode: FilterMode,
  hideDone: Schema.Boolean,
  /** The exploded view's spread, 0 to 1. */
  explode: Schema.Number,
  /** Everything but the selection ghosted. */
  isolate: Schema.Boolean,
  /** What an agent points at now. */
  focus: Schema.NullOr(SceneFocus),
  /** false: the view stays where the person put it, and what an agent points at waits in `heldFocus`. */
  follow: Schema.Boolean,
  heldFocus: Schema.NullOr(SceneFocus),
  /** false: the labels an agent pins stay hidden, whatever it points at next. */
  showLabels: Schema.Boolean,
  /** The saved view applied (its index), until something else is picked. */
  viewIndex: Schema.NullOr(Schema.Int),
  busy: Busy,
  /** The plates made last: each one opens in the print panel. */
  plates: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String })),
})
type Model = typeof Model.Type

const StudioMessage = UiSchema.TaggedEnum({
  Began: { instance: Schema.String, path: Schema.String, project: Schema.String, threadId: Schema.String },
  Watched: { event: SceneEvent },
  WatchFailed: { message: Schema.String },
  FilesRead: { root: Schema.String, files: Schema.Array(SceneFile), projects: Schema.Array(SceneProject), truncated: Schema.Boolean },
  FilesFailed: { message: Schema.String },
  RefreshFiles: {},
  PickedProject: { value: Schema.String },
  OpenedFile: { path: Schema.String },
  TypedName: { value: Schema.String },
  CreateScene: {},
  Created: { path: Schema.String },
  CreateFailed: { message: Schema.String },
  PickedTab: { value: Schema.String },
  PickedMode: { value: Schema.String },
  Frame: {},
  Selected: { id: Schema.NullOr(Schema.String) },
  Picked: { id: Schema.NullOr(Schema.String), add: Schema.Boolean },
  Added: { type: Schema.String },
  Transformed: { id: Schema.String, position: Schema.Array(Schema.Number), rotation: Schema.Array(Schema.Number), scale: Schema.Array(Schema.Number) },
  SetField: { id: Schema.String, field: Schema.String, value: Schema.Json },
  SetVector: { id: Schema.String, field: Schema.String, axis: Schema.Int, value: Schema.String },
  Removed: { id: Schema.String },
  Duplicated: { id: Schema.String },
  Patched: { scene: Scene, revision: Schema.String, summary: Schema.String, conflicts: Schema.Array(Conflict), baseUnknown: Schema.Boolean },
  PatchFailed: { message: Schema.String },
  Dismissed: {},
  MeshesRead: { failed: Schema.Array(Schema.String) },
  LinesRead: { lines: Schema.Array(PartLine) },
  KindToggled: { key: Schema.String },
  KindOnly: { key: Schema.String },
  KindsAll: {},
  PickedFilter: { value: Schema.String },
  ToggledDone: {},
  Exploded: { value: Schema.String },
  PartClicked: { ref: Schema.String, add: Schema.Boolean },
  PartToggled: { ref: Schema.String },
  PartFramed: { ref: Schema.String },
  PartHovered: { ref: Schema.NullOr(Schema.String) },
  KindSelected: { key: Schema.String },
  StatusCycled: { ref: Schema.String },
  Isolated: {},
  Cleared: {},
  FocusCleared: {},
  FollowToggled: {},
  HeldShown: {},
  LabelsToggled: {},
  ViewApplied: { index: Schema.Int },
  ViewSaved: {},
  ViewRemoved: { index: Schema.Int },
  PlateAsked: {},
  Plated: { plates: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String })), tooBig: Schema.Array(Schema.String), skipped: Schema.Array(Schema.String) },
  PlateFailed: { message: Schema.String },
  OpenedPlate: { path: Schema.String },
  OpenedModel: { path: Schema.String },
  CutsAsked: {},
  CutsSaved: { count: Schema.Int, skipped: Schema.Array(Schema.String) },
  CutsFailed: { message: Schema.String },
  ShoppingCopied: {},
  CsvSaved: {},
  Delivered: { text: Schema.String },
})
type StudioMessage = typeof StudioMessage.Type

/** What the canvases draw and the patches start from, by panel instance: the mount sees its args, never the model. */
const scenes = new Map<string, Scene>()
const revisions = new Map<string, string>()
/** Mesh files read, by instance and `src`; `null` while read or when it could not be. */
const meshes = new Map<string, LoadedMesh | null>()
const meshKey = (instance: string, src: string) => `${instance}\n${src}`
/** Where to look from on the next `cameraTick`, and where the view looks from now (what a saved view keeps). */
const cameras = new Map<string, SceneCamera>()
const cameraNow = new Map<string, SceneCamera>()

const whereOf = (model: { readonly project: string; readonly threadId: string }) =>
  model.project !== '' ? { project: model.project } : model.threadId === '' ? {} : { thread: model.threadId }

const nameOf = (path: string) => path.split('/').at(-1) ?? path
const baseNameOf = (path: string) => nameOf(path).replace(/\.scene3d$/iu, '')

class ReadParams extends Command.Service<ReadParams>()('scene3d-studio/ReadParams', { args: {}, success: StudioMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const instance = yield* Effect.map(Effect.serviceOption(IslandInstance), found =>
        Option.match(found, { onNone: () => 'scene3d', onSome: value => value.id.replace(/[^\w-]/gu, '-') }),
      )
      return () =>
        Effect.succeed(
          StudioMessage.Began({ instance, path: params['path'] ?? '', project: params['project'] ?? '', threadId: params['threadId'] ?? '' }),
        )
    }),
  )
}

class ListFiles extends Command.Service<ListFiles>()('scene3d-studio/ListFiles', {
  args: { project: Schema.String, threadId: Schema.String },
  success: StudioMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: { readonly project: string; readonly threadId: string }) =>
        client.invoke(scene3dFiles, { ...whereOf(args), limit: 300 }).pipe(
          Effect.map(found => StudioMessage.FilesRead({ root: found.root, files: [...found.files], projects: [...found.projects], truncated: found.truncated })),
          Effect.catch(error => Effect.succeed(StudioMessage.FilesFailed({ message: describeError(error) }))),
        )
    }),
  )
}

class SendPatch extends Command.Service<SendPatch>()('scene3d-studio/SendPatch', {
  args: { instance: Schema.String, path: Schema.String, project: Schema.String, threadId: Schema.String, ops: Schema.Array(PatchOp) },
  success: StudioMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: {
        readonly instance: string
        readonly path: string
        readonly project: string
        readonly threadId: string
        readonly ops: ReadonlyArray<typeof PatchOp.Type>
      }) => {
        const [first, ...rest] = args.ops
        if (first === undefined) return Effect.succeed(StudioMessage.PatchFailed({ message: 'nothing to save' }))
        // The base is read when the patch runs, not when it was asked: patches queue, and each starts from the last answer.
        const base = revisions.get(args.instance)
        return client.invoke(scene3dPatch, { path: args.path, ...whereOf(args), ops: [first, ...rest], ...(base === undefined ? {} : { baseRevision: base }) }).pipe(
          Effect.tap(written => Effect.sync(() => revisions.set(args.instance, written.revision))),
          Effect.map(written =>
            StudioMessage.Patched({
              scene: written.scene,
              revision: written.revision,
              summary: written.summary,
              conflicts: [...written.conflicts],
              baseUnknown: written.baseUnknown,
            }),
          ),
          Effect.catch(error => Effect.succeed(StudioMessage.PatchFailed({ message: describeError(error) }))),
        )
      }
    }),
  )
}

class CreateFile extends Command.Service<CreateFile>()('scene3d-studio/CreateFile', {
  args: { path: Schema.String, project: Schema.String, threadId: Schema.String },
  success: StudioMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: { readonly path: string; readonly project: string; readonly threadId: string }) =>
        client
          .invoke(scene3dCreate, {
            path: args.path,
            ...whereOf(args),
            objects: {
              floor: { type: 'plane', name: 'Floor', size: [10, 0, 10], color: '#3a3f47' },
              'box-1': { type: 'box', position: [0, 0.5, 0], size: [1, 1, 1], color: '#4c9ffe' },
            },
          })
          .pipe(
            Effect.map(created => StudioMessage.Created({ path: created.path })),
            Effect.catch(error => Effect.succeed(StudioMessage.CreateFailed({ message: describeError(error) }))),
          )
    }),
  )
}

const Where = { instance: Schema.String, path: Schema.String, project: Schema.String, threadId: Schema.String }
type Where = { readonly instance: string; readonly path: string; readonly project: string; readonly threadId: string }

/** The `mesh` objects' files not read yet, read once per panel and kept beside it for the canvas. */
class LoadMeshes extends Command.Service<LoadMeshes>()('scene3d-studio/LoadMeshes', {
  args: { ...Where, srcs: Schema.Array(Schema.String) },
  success: StudioMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: Where & { readonly srcs: ReadonlyArray<string> }) =>
        Effect.forEach(
          args.srcs,
          src =>
            client.invoke(scene3dMesh, { path: args.path, ...whereOf(args), src }).pipe(
              Effect.map(read => {
                meshes.set(meshKey(args.instance, src), {
                  parts: read.parts.map(part => ({ name: part.name, colour: part.colour, positions: Mesh.decode(part.positions) })),
                })
                return []
              }),
              Effect.catch(error => Effect.succeed([`${src}: ${describeError(error)}`])),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map(failed => StudioMessage.MeshesRead({ failed: failed.flat() })))
    }),
  )
}

/** The parts list with its files checked on disk; read again after each change of the scene. */
class LoadLines extends Command.Service<LoadLines>()('scene3d-studio/LoadLines', { args: Where, success: StudioMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: Where) =>
        client.invoke(scene3dParts, { path: args.path, ...whereOf(args) }).pipe(
          Effect.map(read => StudioMessage.LinesRead({ lines: [...read.lines] })),
          // The list still shows from the scene itself; only the files' state is missing.
          Effect.catch(() => Effect.succeed(StudioMessage.LinesRead({ lines: [] }))),
        )
    }),
  )
}

const PlateGroupSchema = Schema.Struct({ name: Schema.String, items: Schema.Array(Schema.Struct({ path: Schema.String, copies: Schema.Int })) })

/** The selected printed parts on print plates, one set of plates per material: nothing is sliced or printed. */
class MakePlate extends Command.Service<MakePlate>()('scene3d-studio/MakePlate', {
  args: { threadId: Schema.String, groups: Schema.Array(PlateGroupSchema), skipped: Schema.Array(Schema.String) },
  success: StudioMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: { readonly threadId: string; readonly groups: ReadonlyArray<PlateGroup>; readonly skipped: ReadonlyArray<string> }) =>
        makePlates(client, args.threadId, args.groups).pipe(
          Effect.map(made => StudioMessage.Plated({ plates: made.plates, tooBig: made.tooBig, skipped: [...args.skipped] })),
          Effect.catch(error => Effect.succeed(StudioMessage.PlateFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** The selected parts' cut files onto the person's disk: one as it is, several in one zip. */
class SaveCuts extends Command.Service<SaveCuts>()('scene3d-studio/SaveCuts', {
  args: { ...Where, files: Schema.Array(Schema.String), zipName: Schema.String, skipped: Schema.Array(Schema.String) },
  success: StudioMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: Where & { readonly files: ReadonlyArray<string>; readonly zipName: string; readonly skipped: ReadonlyArray<string> }) =>
        downloadCuts(client, { path: args.path, ...whereOf(args) }, args.files, args.zipName).pipe(
          Effect.map(count => StudioMessage.CutsSaved({ count, skipped: [...args.skipped] })),
          Effect.catch(error => Effect.succeed(StudioMessage.CutsFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Text onto the clipboard, or onto the disk as a file. */
class Deliver extends Command.Service<Deliver>()('scene3d-studio/Deliver', {
  args: { text: Schema.String, file: Schema.String, done: Schema.String },
  success: StudioMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args: { readonly text: string; readonly file: string; readonly done: string }) =>
      args.file === ''
        ? copyText(args.text).pipe(
            Effect.map(copied => StudioMessage.Delivered({ text: copied ? args.done : 'The clipboard refused it: the browser keeps it from this page.' })),
          )
        : Download.blob(new Blob([args.text], { type: 'text/csv;charset=utf-8' }), args.file).pipe(Effect.as(StudioMessage.Delivered({ text: args.done }))),
    ),
  )
}

type StageOut =
  | { readonly _tag: 'select'; readonly id: string | null; readonly add: boolean }
  | { readonly _tag: 'transform'; readonly id: string; readonly position: Vec3; readonly rotation: Vec3; readonly scale: Vec3 }

const StageLabel = Schema.Struct({ id: Schema.String, text: Schema.String })

const StageArgs = {
  instance: Schema.String,
  version: Schema.Int,
  selected: Schema.Array(Schema.String),
  mode: Mode,
  gizmo: Schema.Boolean,
  frameTick: Schema.Int,
  frameIds: Schema.Array(Schema.String),
  cameraTick: Schema.Int,
  meshTick: Schema.Int,
  flash: Schema.Array(Schema.String),
  hidden: Schema.Array(Schema.String),
  ghosted: Schema.Array(Schema.String),
  pointed: Schema.Array(Schema.String),
  hovered: Schema.Array(Schema.String),
  labels: Schema.Array(StageLabel),
  explode: Schema.Number,
}

/** The canvas: created once per mount, shown again for each change of its args, freed when the panel closes. */
const DrawScene = Mount.makeStream('Scene3dStage', { args: StageArgs }, (canvas: HTMLCanvasElement, args, changes) =>
  Stream.callback<StageOut>(queue =>
    Effect.gen(function* () {
      const stage = yield* Effect.acquireRelease(
        Effect.sync(
          (): Stage =>
            createStage(canvas, {
              selected: (id, add) => Queue.offerUnsafe(queue, { _tag: 'select', id, add }),
              transformed: (id, transform) => Queue.offerUnsafe(queue, { _tag: 'transform', id, ...transform }),
              moved: camera => cameraNow.set(args.instance, camera),
            }),
        ),
        made => Effect.sync(() => made.dispose()),
      )
      let frameTick = args.frameTick
      let cameraTick = args.cameraTick
      const show = (next: typeof args) => {
        const scene = scenes.get(next.instance)
        if (scene !== undefined)
          stage.show({
            scene,
            selected: next.selected,
            mode: next.mode as GizmoMode,
            gizmo: next.gizmo,
            flash: next.flash,
            hidden: next.hidden,
            ghosted: next.ghosted,
            pointed: next.pointed,
            hovered: next.hovered,
            labels: next.labels,
            explode: next.explode,
            meshOf: src => meshes.get(meshKey(next.instance, src)) ?? undefined,
          })
        if (next.cameraTick !== cameraTick) {
          cameraTick = next.cameraTick
          const camera = cameras.get(next.instance)
          if (camera !== undefined) stage.look(camera)
        }
        if (next.frameTick !== frameTick) {
          frameTick = next.frameTick
          stage.frame(next.frameIds)
        }
      }
      show(args)
      yield* Effect.forkScoped(Stream.runForEach(changes, next => Effect.sync(() => show(next))))
    }),
  ),
)

const starterObjects: Record<string, SceneObject> = {
  box: { type: 'box', position: [0, 0.5, 0], size: [1, 1, 1], color: '#4c9ffe' },
  sphere: { type: 'sphere', position: [0, 0.5, 0], size: [1, 1, 1], color: '#e8552d' },
  cylinder: { type: 'cylinder', position: [0, 0.5, 0], size: [0.8, 1, 0.8], color: '#7bc86c' },
  cone: { type: 'cone', position: [0, 0.5, 0], size: [0.8, 1, 0.8], color: '#f7c948' },
  torus: { type: 'torus', position: [0, 0.15, 0], size: [1, 0.3, 1], color: '#b07be0' },
  capsule: { type: 'capsule', position: [0, 0.75, 0], size: [0.5, 1.5, 0.5], color: '#5fd6c8' },
  plane: { type: 'plane', position: [0, 0, 0], size: [4, 0, 4], color: '#6b707a' },
  text: { type: 'text', position: [0, 1.5, 0], size: [0, 0.4, 0], text: 'Label', color: '#ffffff' },
  line: { type: 'line', points: [[0, 0, 0], [1, 1, 0], [2, 0, 0]], color: '#ffffff' },
  light: { type: 'light', light: 'point', position: [0, 3, 0], intensity: 1, color: '#ffffff' },
  group: { type: 'group', name: 'Group' },
}
const addable: ReadonlyArray<ObjectType> = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'plane', 'text', 'line', 'light', 'group']

const initial: Model = {
  instance: 'scene3d',
  path: '',
  project: '',
  threadId: '',
  status: 'none',
  message: '',
  scene: null,
  revision: '',
  version: 0,
  frameTick: 0,
  frameIds: [],
  cameraTick: 0,
  meshTick: 0,
  flash: [],
  selected: [],
  hovered: [],
  tab: 'scenes',
  mode: 'translate',
  lastBy: '',
  pending: 0,
  waiting: null,
  notice: null,
  filesState: 'idle',
  filesMessage: '',
  root: '',
  files: [],
  projects: [],
  truncated: false,
  newName: '',
  lines: [],
  hiddenKinds: [],
  filterMode: 'ghost',
  hideDone: false,
  explode: 0,
  isolate: false,
  focus: null,
  follow: true,
  heldFocus: null,
  showLabels: true,
  viewIndex: null,
  busy: 'none',
  plates: [],
}

const hasParts = (scene: Scene | null) => scene !== null && Object.values(scene.objects).some(object => object.part !== undefined)

/** The objects whose fields differ between two scenes (added or changed): what glows when someone else wrote it. */
const changedIds = (before: Scene | null, after: Scene): ReadonlyArray<string> =>
  before === null ? [] : Object.entries(after.objects).filter(([id, object]) => !same(before.objects[id], object)).map(([id]) => id)

/** The model with a scene drawn: kept beside it for the canvas, and the selection dropped where its objects went. */
const withScene = (model: Model, scene: Scene, flash: ReadonlyArray<string> = []): Model => {
  scenes.set(model.instance, scene)
  return {
    ...model,
    scene,
    version: model.version + 1,
    flash: [...flash],
    selected: model.selected.filter(id => scene.objects[id] !== undefined),
  }
}

/** A saved view applied: its kinds, its spread, its camera (else framed on what it points at). */
const applyView = (model: Model, index: number): Model => {
  const view = model.scene?.views?.[index]
  const scene = model.scene
  if (view === undefined || scene === null) return model
  const kinds = kindsOf(scene).map(kind => kind.key)
  const base: Model = {
    ...model,
    viewIndex: index,
    hiddenKinds: view.kinds === undefined ? [] : kinds.filter(key => !view.kinds?.includes(key)),
    explode: view.explode ?? 0,
    isolate: false,
    version: model.version + 1,
  }
  if (view.camera !== undefined) {
    cameras.set(model.instance, view.camera)
    return { ...base, cameraTick: model.cameraTick + 1 }
  }
  return { ...base, frameTick: model.frameTick + 1, frameIds: [...resolveNames(scene, view.highlight ?? []).ids] }
}

/** A watched event applied: the scene, the revision, who wrote it; or what an agent points at. */
const applyEvent = (model: Model, event: SceneEvent): Model => {
  switch (event._tag) {
    case 'Missing':
      return { ...model, status: 'missing', message: `${nameOf(event.path)} is not there (yet). It shows as soon as it is written.` }
    case 'Invalid':
      return { ...model, status: 'invalid', message: event.message }
    case 'Snapshot': {
      revisions.set(model.instance, event.snapshot.revision)
      const first = model.scene === null
      const next = withScene(model, event.snapshot.scene, changedIds(model.scene, event.snapshot.scene))
      const warnings = event.snapshot.warnings
      return {
        ...next,
        status: 'live',
        message: '',
        revision: event.snapshot.revision,
        lastBy: event.by ?? model.lastBy,
        tab: first && hasParts(event.snapshot.scene) && model.tab === 'objects' ? 'parts' : next.tab,
        notice: warnings.length === 0 ? model.notice : { tone: 'warn', text: `Parts of the file were skipped: ${warnings.slice(0, 3).join('; ')}` },
      }
    }
    case 'Focus': {
      const focus = event.focus
      if (focus === null) return { ...model, focus: null, version: model.version + 1 }
      const scene = model.scene
      const kinds = scene === null ? [] : kindsOf(scene).map(kind => kind.key)
      const viewed = focus.view === null ? model : applyView(model, focus.view)
      const next: Model = {
        ...viewed,
        focus,
        tab: hasParts(scene) && model.tab !== 'selection' ? 'parts' : model.tab,
        explode: focus.explode ?? viewed.explode,
        hiddenKinds: focus.kinds.length > 0 ? kinds.filter(key => !focus.kinds.includes(key)) : viewed.hiddenKinds,
        isolate: false,
        version: model.version + 1,
      }
      if (focus.camera !== null) {
        cameras.set(model.instance, focus.camera)
        return { ...next, cameraTick: next.cameraTick + 1 }
      }
      if (focus.ids.length > 0) return { ...next, frameTick: next.frameTick + 1, frameIds: [...focus.ids] }
      return next
    }
  }
}

type Update = { readonly next: Model; readonly ops: ReadonlyArray<typeof PatchOp.Type> }

/** An edit drawn at once and sent: the ops applied to the scene shown, then queued for the server. */
const edit = (model: Model, ops: ReadonlyArray<typeof PatchOp.Type>, also: Partial<Model> = {}): Update | undefined => {
  if (model.scene === null || model.path === '') return undefined
  try {
    const scene = applyOps(model.scene, ops).scene
    return { next: { ...withScene(model, scene), ...also, pending: model.pending + 1 }, ops }
  } catch (error) {
    return { next: { ...model, notice: { tone: 'error', text: error instanceof Error ? error.message : String(error) } }, ops: [] }
  }
}

const conflictText = (conflicts: ReadonlyArray<typeof Conflict.Type>) =>
  conflicts
    .slice(0, 4)
    .map(conflict => `${conflict.object}${conflict.field === '*' ? '' : `.${conflict.field}`} (kept ${conflict.kept === 'yours' ? 'your edit' : `${conflict.by ?? 'the other'}'s`})`)
    .join(', ')

/**
 * What the canvas draws of the assembly: the objects hidden or ghosted (by kind, done, isolation), those lit up (an agent's
 * focus, a saved view's highlight), the labels pinned. Lights are never hidden or ghosted: they light what is left.
 */
const drawState = (model: Model) => {
  const scene = model.scene
  const empty: ReadonlyArray<string> = []
  if (scene === null) return { hidden: empty, ghosted: empty, pointed: empty, labels: [] as ReadonlyArray<{ id: string; text: string }> }
  const view: SceneView | undefined = model.viewIndex === null ? undefined : scene.views?.[model.viewIndex]
  const focus = model.focus
  const statusOf = (id: string) => {
    const owner = partOwner(scene, id)
    return owner === undefined ? undefined : scene.objects[owner]?.part?.status
  }
  const filtered = (id: string) => {
    const kind = kindOfObject(scene, id)
    return (kind !== undefined && model.hiddenKinds.includes(kind)) || (model.hideDone && statusOf(id) === 'done')
  }
  const isolating = focus?.isolate === true ? focus.ids : model.isolate ? model.selected : empty
  let keep: Set<string> | undefined
  if (isolating.length > 0) {
    keep = new Set(isolating.flatMap(id => subtreeOf(scene, id)))
    for (const id of isolating)
      for (let at = scene.objects[id]?.parent, depth = 0; at !== undefined && depth < 64; at = scene.objects[at]?.parent, depth++) keep.add(at)
  }
  const viewHidden = new Set(resolveNames(scene, view?.hide ?? []).ids.flatMap(id => subtreeOf(scene, id)))
  const hidden: Array<string> = []
  const ghosted: Array<string> = []
  for (const [id, object] of Object.entries(scene.objects)) {
    if (object.type === 'light') continue
    if (viewHidden.has(id) || (filtered(id) && model.filterMode === 'hide')) hidden.push(id)
    else if (filtered(id) || (keep !== undefined && !keep.has(id))) ghosted.push(id)
  }
  const pointed = focus !== null ? focus.ids : resolveNames(scene, view?.highlight ?? []).ids
  const labels = (focus?.labels ?? []).flatMap(label => {
    const [id] = resolveNames(scene, [label.id]).ids
    return id === undefined ? [] : [{ id, text: label.text }]
  })
  return { hidden, ghosted, pointed, labels }
}

/** The `mesh` files the scene names that this panel has not asked for yet: asked now (nothing when none), drawn when they come. */
const meshCommand = (model: Model) => {
  const scene = model.scene
  const srcs = new Set<string>()
  if (scene !== null && model.path !== '')
    for (const object of Object.values(scene.objects))
      if (object.type === 'mesh' && object.src !== undefined && !meshes.has(meshKey(model.instance, object.src))) srcs.add(object.src)
  for (const src of srcs) meshes.set(meshKey(model.instance, src), null)
  return LoadMeshes.make({ instance: model.instance, path: model.path, project: model.project, threadId: model.threadId, srcs: [...srcs] })
}

const linesCommand = (model: Model) => LoadLines.make({ instance: model.instance, path: model.path, project: model.project, threadId: model.threadId })

/** The parts lines the selection covers (a line is in it when any of its objects is). */
const selectedGroups = (model: Model): ReadonlyArray<PartGroup> => {
  if (model.scene === null || model.selected.length === 0) return []
  const chosen = new Set(model.selected)
  return partGroups(model.scene).filter(group => group.objects.some(id => chosen.has(id)))
}

const actionOf = (model: Model, kind: string) => (model.scene === null ? undefined : kindsOf(model.scene).find(entry => entry.key === kind)?.action)

/** A shopping list in plain text: what to buy, how many, where, and the total known. */
const shoppingList = (model: Model, groups: ReadonlyArray<PartGroup>) => shoppingText(model.scene?.title ?? baseNameOf(model.path), groups)

const csvCell = (value: string | number | null | undefined) => {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",;\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** The whole parts list as CSV (opens in a spreadsheet): one row per line, its files and its status. */
const partsCsv = (model: Model) => {
  const scene = model.scene
  if (scene === null) return ''
  const labels = new Map(kindsOf(scene).map(kind => [kind.key, kind.label]))
  const known = new Map(model.lines.map(line => [line.ref, line]))
  const header = ['ref', 'name', 'kind', 'qty', 'material', 'dims', 'status', 'supplier', 'price', 'link', 'print', 'cut', 'note']
  const rows = partGroups(scene).map(group => {
    const part = group.part
    const line = known.get(group.ref)
    return [
      group.ref,
      group.name,
      labels.get(group.kind) ?? group.kind,
      group.qty,
      group.material,
      part.dims,
      group.status,
      part.supplier,
      part.price,
      part.link,
      line?.print?.name ?? part.files?.print,
      line?.cut?.name ?? part.files?.cut,
      group.note,
    ]
      .map(csvCell)
      .join(',')
  })
  return `${header.join(',')}\n${rows.join('\n')}\n`
}

const Def = Html.component({ name: 'Scene3dStudio', model: Model, message: StudioMessage, events: IslandEvents })

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0, backgroundColor: 'bg' }),
  toolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.5,
    paddingInline: 1.5,
    paddingBlock: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  spacer: css.class({ flex: '1 1 auto' }),
  stageBox: css.class({ position: 'relative', flex: '1 1 58%', minHeight: '220px', backgroundColor: 'bg-inverse', overflow: 'hidden' }),
  canvas: css.class({ display: 'block', width: '100%', height: '100%', outline: 'none', touchAction: 'none' }),
  hint: css.class({
    position: 'absolute',
    left: '8px',
    bottom: '8px',
    fontSize: '2xs',
    color: 'fg-muted',
    backgroundColor: 'bg-raised',
    opacity: 0.85,
    borderRadius: 'sm',
    paddingInline: 0.75,
    paddingBlock: 0.25,
    pointerEvents: 'none',
    paneTight: { display: 'none' },
  }),
  banner: css.class({
    position: 'absolute',
    left: '8px',
    right: '8px',
    top: '8px',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    paddingInline: 1,
    paddingBlock: 0.75,
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'accent',
    overflowWrap: 'anywhere',
  }),
  bannerText: css.class({ flex: '1 1 auto', minWidth: 0, whiteSpace: 'pre-wrap' }),
  bannerBy: css.class({ fontWeight: 'medium', marginRight: 0.5 }),
  stateBox: css.class({ flex: '1 1 58%', minHeight: '220px', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 2 }),
  notice: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, paddingInline: 1.5, paddingBlock: 0.75, fontSize: 'xs', overflowWrap: 'anywhere' }),
  noticeInfo: css.class({ backgroundColor: 'bg-raised', color: 'fg' }),
  noticeWarn: css.class({ backgroundColor: 'bg-raised', color: 'fg', borderLeftWidth: '3px', borderLeftStyle: 'solid', borderLeftColor: 'accent' }),
  noticeError: css.class({ backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  tabs: css.class({ paddingInline: 1.5, paddingTop: 1 }),
  body: css.class({ flex: '1 1 42%', minHeight: '160px', overflowY: 'auto', paddingInline: 1.5, paddingBlock: 1, display: 'flex', flexDirection: 'column', gap: 1 }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    paddingInline: 1,
    paddingBlock: 0.75,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { backgroundColor: 'bg-hover', fontWeight: 'medium' },
    touch: { minHeight: '44px' },
  }),
  partRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    paddingLeft: 0.75,
    borderRadius: 'md',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-selected="true"]': { backgroundColor: 'bg-hover' },
    '&[data-done="true"]': { opacity: 0.6 },
  }),
  rowMain: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowMeta: css.class({ flex: 'none', fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  warn: css.class({ flex: 'none', fontSize: 'xs', color: 'danger-ink' }),
  swatch: css.class({ flex: 'none', width: '10px', height: '10px', borderRadius: 'xs', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border' }),
  check: css.class({ flex: 'none', width: '16px', height: '16px', margin: 0, cursor: 'pointer', $raw: { accentColor: 'var(--mao-color-accent)' } }),
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '26px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'full',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    textDecoration: 'line-through',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { color: 'fg', backgroundColor: 'bg-raised', textDecoration: 'none' },
    touch: { height: '36px' },
  }),
  dot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full' }),
  pill: css.class({
    flex: 'none',
    minWidth: '52px',
    height: '22px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'full',
    font: 'inherit',
    fontSize: '2xs',
    fontWeight: 'medium',
    cursor: 'pointer',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    '&[data-status="doing"]': { backgroundColor: 'accent', color: 'accent-fg' },
    '&[data-status="done"]': { backgroundColor: 'success-subtle', color: 'success-ink' },
  }),
  kindHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, marginTop: 0.75, fontSize: 'xs', color: 'fg-muted' }),
  kindLabel: css.class({ fontWeight: 'medium', color: 'fg', textTransform: 'uppercase' }),
  controls: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, fontSize: 'xs', color: 'fg-muted' }),
  range: css.class({ width: '120px', $raw: { accentColor: 'var(--mao-color-accent)' } }),
  actionBar: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.5,
    padding: 0.75,
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
  }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    padding: 1,
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    fontSize: 'sm',
  }),
  facts: css.class({ display: 'grid', gridTemplateColumns: '90px 1fr', gap: 0.5, fontSize: 'xs', margin: 0 }),
  form: css.class({ display: 'flex', gap: 0.75, alignItems: 'center' }),
  field: css.class({ display: 'grid', gridTemplateColumns: '84px 1fr', alignItems: 'center', gap: 1, fontSize: 'sm' }),
  label: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    height: '30px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    touch: { height: '44px' },
  }),
  colour: css.class({ width: '44px', height: '30px', padding: 0, border: 0, backgroundColor: 'transparent', cursor: 'pointer' }),
  triple: css.class({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 0.5 }),
  muted: css.class({ fontSize: 'xs', color: 'fg-muted', margin: 0, overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75 }),
  section: css.class({ fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted', textTransform: 'uppercase', margin: 0, marginTop: 0.5 }),
}

const button = (h: Html.H<StudioMessage>, label: string, message: StudioMessage, kind: string = buttonClasses.ghostXs) =>
  h.button.attr('type', 'button').class(kind).on('click', message).children(label)

const statusLine = (model: Model): string => {
  switch (model.status) {
    case 'none':
      return 'No scene open'
    case 'loading':
      return 'Connecting…'
    case 'missing':
      return 'Waiting for the file'
    case 'invalid':
      return 'The file does not read as a scene'
    case 'live': {
      const count = Object.keys(model.scene?.objects ?? {}).length
      const saving = model.pending > 0 ? ' · saving…' : ''
      const by = model.lastBy === '' ? '' : ` · last change by ${model.lastBy}`
      return `Live · ${count} object${count === 1 ? '' : 's'}${by}${saving}`
    }
  }
}

const fileList = Def.fragment((h, model: Model) => {
  const projectOptions = [
    { value: '', label: model.threadId === '' ? 'Default workspace' : "This thread's workspace" },
    ...model.projects.map(project => ({ value: project.path, label: project.name })),
  ]
  const known = projectOptions.some(option => option.value === model.project)
  return h.div.class(css.class({ display: 'flex', flexDirection: 'column', gap: 1 })).children(
    SelectField(h, {
      key: 'scene3d-project',
      props: {
        id: `scene3d-project-${model.instance}`,
        label: 'Project',
        value: model.project,
        options: known ? projectOptions : [...projectOptions, { value: model.project, label: nameOf(model.project) }],
        wide: true,
      },
      onEmit: ({ value }) => StudioMessage.PickedProject({ value }),
    }),
    h.div.class(styles.form).children(
      h.input
        .attr('type', 'text')
        .attr('placeholder', 'new-scene')
        .attr('aria-label', 'Name of a new scene')
        .attr('data-scene3d-new-name', '')
        .class(styles.input)
        .value(model.newName)
        .on('input', ({ value }) => StudioMessage.TypedName({ value }))
        .on('change', ({ value }) => StudioMessage.TypedName({ value })),
      button(h, 'New scene', StudioMessage.CreateScene(), buttonClasses.secondarySm),
    ),
    model.filesState === 'loading' && model.files.length === 0
      ? PanelParts.loading(h, { label: 'Listing the scenes', rows: 3 })
      : model.filesState === 'failed'
        ? PanelParts.error(h, { message: model.filesMessage, recovery: 'Pick another project, or retry.', action: { label: 'Retry', onPress: StudioMessage.RefreshFiles() } })
        : model.files.length === 0
          ? PanelParts.empty(h, {
              title: 'No scene here yet',
              text: `No .scene3d file under ${model.root === '' ? 'this folder' : model.root}. Name one above, or ask an agent to make one.`,
            })
          : h.ul.class(styles.list).attr('data-scene3d-files', '').children(
              ...model.files.map(file =>
                h.li.key(file.path).children(
                  h.button
                    .attr('type', 'button')
                    .attr('aria-current', file.path === model.path ? 'true' : 'false')
                    .attr('title', file.path)
                    .class(styles.row)
                    .on('click', StudioMessage.OpenedFile({ path: file.path }))
                    .children(h.span.class(styles.rowMain).children(file.relative), h.span.class(styles.rowMeta).children(ago(file.modifiedAt))),
                ),
              ),
            ),
    model.truncated ? h.p.class(styles.muted).children('Only the newest scenes are listed.') : null,
    h.div.class(styles.actions).children(button(h, 'Refresh', StudioMessage.RefreshFiles())),
  )
})

const ago = (millis: number) => {
  if (millis === 0) return ''
  const minutes = Math.round((Date.now() - millis) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h`
  return new Date(millis).toLocaleDateString()
}

const statusLabel: Record<PartGroup['status'], string> = { todo: 'to do', doing: 'doing', done: 'done', mixed: 'mixed' }

/** The actions on the parts selected: what their kinds offer (a plate, cut files, a shopping list), and looking at them. */
const selectionBar = Def.fragment((h, model: Model) => {
  const groups = selectedGroups(model)
  if (groups.length === 0) return null
  const pieces = groups.reduce((total, group) => total + group.qty, 0)
  const printable = groups.filter(group => actionOf(model, group.kind) === 'print')
  const cuttable = groups.filter(group => actionOf(model, group.kind) === 'cut')
  const buyable = groups.filter(group => actionOf(model, group.kind) === 'buy')
  return h.div.class(styles.actionBar).attr('data-scene3d-selection-bar', '').children(
    h.span.class(styles.rowMain).children(`${groups.length} part${groups.length === 1 ? '' : 's'} · ${pieces} pc${pieces === 1 ? '' : 's'}`),
    printable.length === 0
      ? null
      : h.button
          .attr('type', 'button')
          .attr('data-scene3d-plate', '')
          .attr('disabled', model.busy === 'none' ? undefined : '')
          .class(buttonClasses.primarySm)
          .on('click', StudioMessage.PlateAsked())
          .children(model.busy === 'plate' ? 'Laying out…' : `Print plate (${printable.reduce((total, group) => total + group.qty, 0)})`),
    cuttable.length === 0
      ? null
      : h.button
          .attr('type', 'button')
          .attr('data-scene3d-cuts', '')
          .attr('disabled', model.busy === 'none' ? undefined : '')
          .class(buttonClasses.secondarySm)
          .on('click', StudioMessage.CutsAsked())
          .children(model.busy === 'cuts' ? 'Reading…' : `Cut files (${cuttable.length})`),
    buyable.length === 0 ? null : button(h, 'Copy shopping list', StudioMessage.ShoppingCopied(), buttonClasses.secondarySm),
    button(h, 'Frame', StudioMessage.Frame()),
    button(h, model.isolate ? 'Show all' : 'Isolate', StudioMessage.Isolated()),
    button(h, 'Clear', StudioMessage.Cleared()),
    model.threadId === '' ? null : h.span.class(styles.rowMeta).attr('title', 'Say “this one” in the thread: its agent knows what is selected here.').children('The thread’s agent sees this selection'),
  )
})

/** The one part selected, in full: its facts, its files (open the model, download the cut), where to buy it. */
const partCard = Def.fragment((h, model: Model) => {
  const groups = selectedGroups(model)
  const [group] = groups
  if (groups.length !== 1 || group === undefined || model.scene === null) return null
  const part = group.part
  const line = model.lines.find(candidate => candidate.ref === group.ref)
  const kind = kindsOf(model.scene).find(entry => entry.key === group.kind)
  const fact = (label: string, value: string | number | null | undefined) =>
    value === null || value === undefined || value === '' ? [] : [h.dt.class(styles.label).children(label), h.dd.attr('style', 'margin:0').children(String(value))]
  const fileRow = (label: string, file: typeof PartLine.Type['print'], action: StudioMessage | null) =>
    file === null
      ? []
      : [
          h.dt.class(styles.label).children(label),
          h.dd.attr('style', 'margin:0;display:flex;gap:6px;align-items:center;min-width:0').children(
            h.span.class(styles.rowMain).attr('title', file.path).children(file.name),
            file.exists ? (action === null ? null : button(h, 'Open', action)) : h.span.class(styles.warn).children('missing'),
          ),
        ]
  return h.div.class(styles.card).attr('data-scene3d-part-card', group.ref).children(
    h.div.class(styles.form).children(
      h.span.class(styles.dot).attr('style', `background:${kind?.color ?? '#888'}`),
      h.strong.class(styles.rowMain).children(group.name),
      h.span.class(styles.rowMeta).children(`${kind?.label ?? group.kind} · ×${group.qty}`),
    ),
    h.dl.class(styles.facts).children(
      ...fact('Ref', group.ref),
      ...fact('Material', group.material),
      ...fact('Size', part.dims),
      ...fact('Status', statusLabel[group.status]),
      ...fact('Supplier', part.supplier),
      ...fact('Price', part.price === undefined ? undefined : `${money(part.price)} each · ${money(part.price * group.qty)}`),
      ...fileRow('Print', line?.print ?? null, line?.print?.exists === true ? StudioMessage.OpenedModel({ path: line.print.path }) : null),
      ...fileRow('Cut', line?.cut ?? null, null),
      ...fileRow('Source', line?.source ?? null, null),
      ...(part.link === undefined
        ? []
        : [
            h.dt.class(styles.label).children('Link'),
            h.dd
              .attr('style', 'margin:0;min-width:0')
              .children(h.a.attr('href', part.link).attr('target', '_blank').attr('rel', 'noopener noreferrer').class(styles.rowMain).children(part.link)),
          ]),
    ),
    group.note === null ? null : h.p.class(styles.muted).attr('style', 'white-space:pre-wrap').children(group.note),
  )
})

/** The saved views: the assembly's steps, one after another. */
const viewStrip = Def.fragment((h, model: Model) => {
  const views = model.scene?.views ?? []
  const index = model.viewIndex
  const current = index === null ? undefined : views[index]
  return h.div.class(css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 })).children(
    h.div.class(styles.chips).attr('data-scene3d-views', '').children(
      views.length === 0
        ? null
        : button(h, '◀', StudioMessage.ViewApplied({ index: index === null ? views.length - 1 : Math.max(0, index - 1) })),
      ...views.map((view, at) =>
        h.button
          .key(`view-${at}`)
          .attr('type', 'button')
          .attr('aria-pressed', String(at === index))
          .attr('title', view.note ?? view.label)
          .class(styles.chip)
          .attr('style', 'text-decoration:none')
          .on('click', StudioMessage.ViewApplied({ index: at }))
          .children(`${at + 1}. ${view.label}`),
      ),
      views.length === 0
        ? null
        : button(h, '▶', StudioMessage.ViewApplied({ index: index === null ? 0 : Math.min(views.length - 1, index + 1) })),
      button(h, '+ Save view', StudioMessage.ViewSaved()),
      index === null ? null : button(h, 'Forget it', StudioMessage.ViewRemoved({ index })),
    ),
    current?.note === undefined ? null : h.p.class(styles.muted).attr('style', 'white-space:pre-wrap').children(current.note),
  )
})

const partsPanel = Def.fragment((h, model: Model) => {
  const scene = model.scene
  if (scene === null) return null
  const groups = partGroups(scene)
  if (groups.length === 0)
    return h.div.class(css.class({ display: 'flex', flexDirection: 'column', gap: 1 })).children(
      PanelParts.empty(h, {
        title: 'No parts yet',
        text: 'An object becomes a part with a `part` field: its kind (printed, cut, bought…), a ref, a quantity, its files. Ask the agent to describe the assembly.',
      }),
      viewStrip(h, model),
    )
  const kinds = kindsOf(scene)
  const known = new Map(model.lines.map(line => [line.ref, line]))
  const chosen = new Set(model.selected)
  const pieces = groups.reduce((total, group) => total + group.qty, 0)
  const done = groups.filter(group => group.status === 'done').length
  return h.div.class(css.class({ display: 'flex', flexDirection: 'column', gap: 1 })).attr('data-scene3d-parts', '').children(
    h.div.class(styles.chips).attr('data-scene3d-kinds', '').children(
      ...kinds.flatMap(kind => {
        const ofKind = groups.filter(group => group.kind === kind.key)
        if (ofKind.length === 0) return []
        return [
          h.button
            .key(`kind-${kind.key}`)
            .attr('type', 'button')
            .attr('aria-pressed', String(!model.hiddenKinds.includes(kind.key)))
            .attr('title', 'Click: show or hide · Double-click: only this kind')
            .attr('data-scene3d-kind', kind.key)
            .class(styles.chip)
            .on('click', StudioMessage.KindToggled({ key: kind.key }))
            .on('dblclick', StudioMessage.KindOnly({ key: kind.key }))
            .children(
              h.span.class(styles.dot).attr('style', `background:${kind.color ?? '#888'}`),
              kind.label,
              h.span.class(styles.rowMeta).children(String(ofKind.reduce((total, group) => total + group.qty, 0))),
            ),
        ]
      }),
      model.hiddenKinds.length === 0 ? null : button(h, 'All', StudioMessage.KindsAll()),
    ),
    h.div.class(styles.controls).children(
      PanelParts.segmented(h, {
        label: 'Filtered parts',
        value: model.filterMode,
        options: [
          { value: 'ghost', label: 'Ghost' },
          { value: 'hide', label: 'Hide' },
        ],
        onPick: value => StudioMessage.PickedFilter({ value }),
        marker: 'data-scene3d-filter',
      }),
      h.label.attr('style', 'display:flex;align-items:center;gap:6px').children(
        'Exploded',
        h.input
          .attr('type', 'range')
          .attr('min', '0')
          .attr('max', '100')
          .attr('step', '1')
          .attr('aria-label', 'Exploded view')
          .attr('data-scene3d-explode', '')
          .class(styles.range)
          .value(String(Math.round(model.explode * 100)))
          .on('input', ({ value }) => StudioMessage.Exploded({ value })),
      ),
      switchControl(h, {
        id: `scene3d-hide-done-${model.instance}`,
        label: `Hide done (${done}/${groups.length})`,
        checked: model.hideDone,
        onToggle: StudioMessage.ToggledDone(),
        showLabel: true,
        labelAfter: true,
      }),
    ),
    viewStrip(h, model),
    selectionBar(h, model),
    partCard(h, model),
    ...kinds.flatMap(kind => {
      const ofKind = groups.filter(group => group.kind === kind.key && !(model.hideDone && group.status === 'done'))
      if (ofKind.length === 0 || model.hiddenKinds.includes(kind.key)) return []
      const action = kind.action ?? 'none'
      return [
        h.div.key(`head-${kind.key}`).class(styles.kindHead).children(
          h.span.class(styles.dot).attr('style', `background:${kind.color ?? '#888'}`),
          h.span.class(styles.kindLabel).children(kind.label),
          h.span.children(`${ofKind.length} line${ofKind.length === 1 ? '' : 's'} · ${ofKind.reduce((total, group) => total + group.qty, 0)} pcs`),
          h.span.class(styles.spacer),
          button(h, 'Select all', StudioMessage.KindSelected({ key: kind.key })),
        ),
        h.ul.key(`list-${kind.key}`).class(styles.list).children(
          ...ofKind.map(group => {
            const line = known.get(group.ref)
            const all = group.objects.every(id => chosen.has(id))
            const some = group.objects.some(id => chosen.has(id))
            const missing =
              action === 'print' && line !== undefined && (line.print === null || !line.print.exists)
                ? 'no print file'
                : action === 'cut' && line !== undefined && (line.cut === null || !line.cut.exists)
                  ? 'no cut file'
                  : null
            return h.li
              .key(group.ref)
              .class(styles.partRow)
              .attr('data-selected', String(some))
              .attr('data-done', String(group.status === 'done'))
              .attr('data-scene3d-part', group.ref)
              .on('mouseenter', StudioMessage.PartHovered({ ref: group.ref }))
              .on('mouseleave', StudioMessage.PartHovered({ ref: null }))
              .children(
                h.input
                  .attr('type', 'checkbox')
                  .attr('aria-label', `Select ${group.name}`)
                  .class(styles.check)
                  .checked(all)
                  .on('change', StudioMessage.PartToggled({ ref: group.ref })),
                h.button
                  .attr('type', 'button')
                  .attr('title', 'Click: select · Ctrl/Shift+click: add · Double-click: frame')
                  .class(styles.row)
                  .on('click', ({ ctrl, meta, shift }) => StudioMessage.PartClicked({ ref: group.ref, add: ctrl || meta || shift }))
                  .on('dblclick', StudioMessage.PartFramed({ ref: group.ref }))
                  .children(
                    h.span.class(styles.rowMain).children(group.name),
                    missing === null ? null : h.span.class(styles.warn).children(missing),
                    h.span.class(styles.rowMeta).children([`×${group.qty}`, group.material].filter(value => value !== null).join(' · ')),
                  ),
                h.button
                  .attr('type', 'button')
                  .attr('title', 'Status: click for the next one')
                  .attr('data-status', group.status)
                  .class(styles.pill)
                  .on('click', StudioMessage.StatusCycled({ ref: group.ref }))
                  .children(statusLabel[group.status]),
              )
          }),
        ),
      ]
    }),
    h.p.class(styles.muted).children(`${groups.length} lines · ${pieces} pieces · ${done} done`),
    h.div.class(styles.actions).children(button(h, 'Export CSV', StudioMessage.CsvSaved())),
  )
})

const objectList = Def.fragment((h, model: Model) => {
  const objects = Object.entries(model.scene?.objects ?? {})
  const depthOf = (id: string): number => {
    let depth = 0
    let parent = model.scene?.objects[id]?.parent
    while (parent !== undefined && depth < 8) {
      depth += 1
      parent = model.scene?.objects[parent]?.parent
    }
    return depth
  }
  return h.div.class(css.class({ display: 'flex', flexDirection: 'column', gap: 1 })).children(
    h.div.class(styles.actions).children(...addable.map(type => button(h, `+ ${type}`, StudioMessage.Added({ type })))),
    objects.length === 0
      ? PanelParts.empty(h, { title: 'An empty scene', text: 'Add a primitive above, or ask an agent to build something.' })
      : h.ul.class(styles.list).attr('data-scene3d-objects', '').children(
          ...objects.map(([id, object]) =>
            h.li.key(id).children(
              h.button
                .attr('type', 'button')
                .attr('aria-current', model.selected.includes(id) ? 'true' : 'false')
                .attr('style', `padding-left:${8 + depthOf(id) * 14}px`)
                .class(styles.row)
                .on('click', StudioMessage.Selected({ id }))
                .children(
                  h.span
                    .class(styles.swatch)
                    .attr('style', `background:${object.color ?? 'transparent'}`)
                    .attr('aria-hidden', 'true'),
                  h.span.class(styles.rowMain).children(object.name === undefined ? id : `${object.name} · ${id}`),
                  h.span.class(styles.rowMeta).children(object.type === 'light' ? `${object.light ?? 'point'} light` : object.type),
                ),
            ),
          ),
        ),
  )
})

const numberText = (value: number | undefined) => (value === undefined ? '' : String(Math.round(value * 1000) / 1000))

const vectorField = (h: Html.H<StudioMessage>, id: string, field: 'position' | 'rotation' | 'size' | 'scale', label: string, value: Vec3 | undefined, fallback: Vec3) =>
  h.div.class(styles.field).children(
    h.span.class(styles.label).children(label),
    h.div.class(styles.triple).children(
      ...(['x', 'y', 'z'] as const).map((axisName, axis) =>
        h.input
          .key(`${field}-${axisName}`)
          .attr('type', 'number')
          .attr('step', field === 'rotation' ? '5' : '0.1')
          .attr('aria-label', `${label} ${axisName}`)
          .class(styles.input)
          .value(numberText((value ?? fallback)[axis]))
          .on('change', ({ value: typed }) => StudioMessage.SetVector({ id, field, axis, value: typed })),
      ),
    ),
  )

const inspector = Def.fragment((h, model: Model) => {
  const id = model.selected.at(-1) ?? null
  const object = id === null ? undefined : model.scene?.objects[id]
  if (id === null || object === undefined)
    return PanelParts.empty(h, { title: 'Nothing selected', text: 'Click an object in the view or in Objects.' })
  const text = (field: 'name' | 'text' | 'note' | 'src', label: string) =>
    h.div.class(styles.field).children(
      h.span.class(styles.label).children(label),
      h.input
        .key(`${id}-${field}`)
        .attr('type', 'text')
        .attr('aria-label', label)
        .class(styles.input)
        .value(object[field] ?? '')
        .on('change', ({ value }) => StudioMessage.SetField({ id, field, value: value === '' ? null : value })),
    )
  const number = (field: 'opacity' | 'intensity' | 'metalness' | 'roughness', label: string, step: string) =>
    h.div.class(styles.field).children(
      h.span.class(styles.label).children(label),
      h.input
        .key(`${id}-${field}`)
        .attr('type', 'number')
        .attr('step', step)
        .attr('min', '0')
        .attr('aria-label', label)
        .class(styles.input)
        .value(numberText(object[field]))
        .on('change', ({ value }) => StudioMessage.SetField({ id, field, value: value === '' ? null : Number(value) })),
    )
  const colour = (object.color ?? '#c8ccd4').replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/iu, '#$1$1$2$2$3$3').slice(0, 7).toLowerCase()
  const parents = Object.entries(model.scene?.objects ?? {}).filter(([other, candidate]) => other !== id && candidate.type === 'group')
  const solid = !(object.type === 'light' || object.type === 'group' || object.type === 'line')
  return h.div.class(css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 })).attr('data-scene3d-inspector', id).children(
    h.p
      .class(styles.muted)
      .children(
        `${object.type}${object.type === 'light' ? ` (${object.light ?? 'point'})` : ''} · ${id}${object.by === undefined ? '' : ` · last changed by ${object.by}`}${model.selected.length > 1 ? ` · ${model.selected.length} selected` : ''}`,
      ),
    text('name', 'Name'),
    h.div.class(styles.field).children(
      h.span.class(styles.label).children('Colour'),
      h.input
        .key(`${id}-color`)
        .attr('type', 'color')
        .attr('aria-label', 'Colour')
        .attr('value', colour)
        .class(styles.colour)
        .value(colour)
        .on('change', ({ value }) => StudioMessage.SetField({ id, field: 'color', value })),
    ),
    object.type === 'line' ? null : vectorField(h, id, 'position', 'Position', object.position, [0, 0, 0]),
    object.type === 'line' ? null : vectorField(h, id, 'rotation', 'Rotation °', object.rotation, [0, 0, 0]),
    solid && object.type !== 'mesh' ? vectorField(h, id, 'size', 'Size', object.size, [1, 1, 1]) : null,
    vectorField(h, id, 'scale', 'Scale', object.scale, [1, 1, 1]),
    object.type === 'text' ? text('text', 'Text') : null,
    object.type === 'mesh' ? text('src', 'File') : null,
    object.type === 'light'
      ? SelectField(h, {
          key: `${id}-light`,
          props: {
            id: `scene3d-light-${model.instance}`,
            label: 'Light kind',
            value: object.light ?? 'point',
            options: lightKinds.map(kind => ({ value: kind, label: kind })),
            wide: true,
          },
          onEmit: ({ value }) => StudioMessage.SetField({ id, field: 'light', value }),
        })
      : null,
    object.type === 'light' ? number('intensity', 'Intensity', '0.1') : null,
    solid ? number('opacity', 'Opacity', '0.1') : null,
    solid && object.type !== 'text' ? number('metalness', 'Metalness', '0.1') : null,
    solid && object.type !== 'text' ? number('roughness', 'Roughness', '0.1') : null,
    parents.length === 0
      ? null
      : SelectField(h, {
          key: `${id}-parent`,
          props: {
            id: `scene3d-parent-${model.instance}`,
            label: 'In group',
            value: object.parent ?? '',
            options: [{ value: '', label: 'None' }, ...parents.map(([other, group]) => ({ value: other, label: group.name ?? other }))],
            wide: true,
          },
          onEmit: ({ value }) => StudioMessage.SetField({ id, field: 'parent', value: value === '' ? null : value }),
        }),
    h.div.class(styles.actions).children(
      switchControl(h, {
        id: `scene3d-visible-${model.instance}`,
        label: 'Visible',
        checked: object.visible ?? true,
        onToggle: StudioMessage.SetField({ id, field: 'visible', value: (object.visible ?? true) ? false : null }),
        showLabel: true,
        labelAfter: true,
      }),
      solid
        ? switchControl(h, {
            id: `scene3d-wireframe-${model.instance}`,
            label: 'Wireframe',
            checked: object.wireframe ?? false,
            onToggle: StudioMessage.SetField({ id, field: 'wireframe', value: object.wireframe === true ? null : true }),
            showLabel: true,
            labelAfter: true,
          })
        : null,
    ),
    text('note', 'Note'),
    h.div.class(styles.actions).children(
      button(h, 'Duplicate', StudioMessage.Duplicated({ id }), buttonClasses.secondarySm),
      button(h, 'Delete', StudioMessage.Removed({ id }), buttonClasses.dangerGhost),
    ),
  )
})

/** What an agent points at, said above the scene, with the way back to the whole assembly. */
const focusBanner = Def.fragment((h, model: Model) => {
  const focus = model.focus
  const view = model.viewIndex === null ? undefined : model.scene?.views?.[model.viewIndex]
  const text = focus?.message ?? (focus === null ? view?.note : undefined) ?? null
  const pointing = focus !== null && (focus.ids.length > 0 || focus.isolate || focus.labels.length > 0)
  const held = model.heldFocus
  const followButton = button(h, model.follow ? 'Freeze' : 'Follow the agent', StudioMessage.FollowToggled())
  if (held !== null)
    // Frozen: what the agent points at waits here, and the view stays where the person put it.
    return h.div.class(styles.banner).attr('role', 'status').attr('data-scene3d-held', '').children(
      h.span.class(styles.bannerText).children(
        held.by === null ? null : h.span.class(styles.bannerBy).children(`${held.by}:`),
        held.message ?? `points at ${held.ids.length} object${held.ids.length === 1 ? '' : 's'}`,
      ),
      button(h, 'Show', StudioMessage.HeldShown(), buttonClasses.secondarySm),
      followButton,
    )
  if (text === null && !pointing) return model.follow ? null : h.div.class(styles.banner).attr('data-scene3d-frozen', '').children(h.span.class(styles.bannerText).children('Frozen: the agent’s pointing waits here.'), followButton)
  return h.div.class(styles.banner).attr('role', 'status').attr('data-scene3d-focus', '').children(
    h.span.class(styles.bannerText).children(
      focus?.by === null || focus?.by === undefined ? null : h.span.class(styles.bannerBy).children(`${focus.by}:`),
      text ?? `${focus?.ids.length ?? 0} object${focus?.ids.length === 1 ? '' : 's'} pointed at`,
    ),
    button(h, 'Show everything', StudioMessage.FocusCleared(), buttonClasses.secondarySm),
    focus === null ? null : followButton,
  )
})

const view = Def.fragment((h, model: Model) => {
  const title = model.scene?.title ?? (model.path === '' ? '3D scenes' : nameOf(model.path))
  const open = model.path !== ''
  const assembly = hasParts(model.scene)
  const drawn = drawState(model)
  const scene = model.scene
  const hovered = scene === null || model.hovered.length === 0 ? [] : model.hovered
  const stage =
    open && scene !== null
      ? h.div.class(styles.stageBox).children(
          h.canvas
            .class(styles.canvas)
            .attr('aria-label', `3D view of ${title}`)
            .attr('data-scene3d-canvas', '')
            .onMount(
              DrawScene({
                instance: model.instance,
                version: model.version,
                selected: [...model.selected],
                mode: model.mode,
                gizmo: model.tab === 'objects' || model.tab === 'selection',
                frameTick: model.frameTick,
                frameIds: [...model.frameIds],
                cameraTick: model.cameraTick,
                meshTick: model.meshTick,
                flash: [...model.flash],
                hidden: [...drawn.hidden],
                ghosted: [...drawn.ghosted],
                pointed: [...drawn.pointed],
                hovered: [...hovered],
                labels: model.showLabels ? drawn.labels.map(label => ({ ...label })) : [],
                explode: model.explode,
              }).pipe(
                Mount.map(out =>
                  out._tag === 'select'
                    ? StudioMessage.Picked({ id: out.id, add: out.add })
                    : StudioMessage.Transformed({ id: out.id, position: [...out.position], rotation: [...out.rotation], scale: [...out.scale] }),
                ),
              ),
            ),
          focusBanner(h, model),
          h.span
            .class(styles.hint)
            .children('Drag: orbit · Right-drag: pan · Wheel: zoom · WASD/QE: fly · F: frame · Click: select · Ctrl+click: add · Double-click: frame'),
        )
      : h.div.class(styles.stateBox).children(
          !open
            ? PanelParts.empty(h, { title: 'Pick a scene', text: 'Choose a project and a .scene3d file below, or make a new one.' })
            : model.status === 'invalid'
              ? PanelParts.error(h, { message: model.message, recovery: 'Fix the file, or ask the agent to rewrite it; this view follows it.' })
              : model.status === 'missing'
                ? PanelParts.empty(h, { title: 'Waiting for the file', text: model.message })
                : PanelParts.loading(h, { label: 'Opening the scene', rows: 3 }),
        )
  const tabs: ReadonlyArray<{ readonly value: Tab; readonly label: string }> = open
    ? [
        { value: 'scenes', label: 'Scenes' },
        { value: 'parts', label: assembly && scene !== null ? `Parts (${partGroups(scene).length})` : 'Parts' },
        { value: 'objects', label: 'Objects' },
        { value: 'selection', label: 'Selection' },
      ]
    : [{ value: 'scenes', label: 'Scenes' }]
  const tab = open ? model.tab : 'scenes'
  const notice = model.notice
  const editing = tab === 'objects' || tab === 'selection'
  return h.div.class(styles.root).attr('data-scene3d-studio', model.path).children(
    PanelParts.header(h, { title, subtitle: open ? statusLine(model) : 'Collaborative 3D scenes', level: 2 }),
    open && scene !== null
      ? h.div.class(styles.toolbar).children(
          editing
            ? PanelParts.segmented(h, {
                label: 'Gizmo',
                value: model.mode,
                options: [
                  { value: 'translate', label: 'Move' },
                  { value: 'rotate', label: 'Rotate' },
                  { value: 'scale', label: 'Scale' },
                ],
                onPick: value => StudioMessage.PickedMode({ value }),
                marker: 'data-scene3d-mode',
              })
            : null,
          h.span.class(styles.spacer),
          editing ? button(h, '+ Box', StudioMessage.Added({ type: 'box' })) : null,
          editing ? button(h, '+ Light', StudioMessage.Added({ type: 'light' })) : null,
          model.plates.length === 0 ? null : button(h, `Open plate${model.plates.length === 1 ? '' : ` (${model.plates.length})`}`, StudioMessage.OpenedPlate({ path: model.plates[0]?.path ?? '' })),
          drawn.labels.length === 0
            ? null
            : button(h, model.showLabels ? 'Hide labels' : `Show labels (${drawn.labels.length})`, StudioMessage.LabelsToggled()),
          button(h, 'Frame', StudioMessage.Frame()),
        )
      : null,
    stage,
    notice === null
      ? null
      : h.div
          .attr('role', notice.tone === 'error' ? 'alert' : 'status')
          .class(`${styles.notice} ${notice.tone === 'error' ? styles.noticeError : notice.tone === 'warn' ? styles.noticeWarn : styles.noticeInfo}`)
          .children(
            h.span.class(styles.rowMain).attr('style', 'white-space:pre-wrap').children(notice.text),
            ...model.plates.slice(1).map(plate => button(h, plate.name, StudioMessage.OpenedPlate({ path: plate.path }))),
            button(h, 'Dismiss', StudioMessage.Dismissed()),
          ),
    h.div.class(styles.tabs).children(
      PanelParts.segmented(h, { label: 'Panel', value: tab, options: tabs, onPick: value => StudioMessage.PickedTab({ value }), marker: 'data-scene3d-tab' }),
    ),
    h.div
      .class(styles.body)
      .children(tab === 'scenes' ? fileList(h, model) : tab === 'parts' ? partsPanel(h, model) : tab === 'objects' ? objectList(h, model) : inspector(h, model)),
  )
})

/** Another file in this panel: the old scene dropped, the params kept with the layout so a reload reopens it. */
const openFile = (model: Model, path: string) => {
  scenes.delete(model.instance)
  revisions.delete(model.instance)
  for (const key of meshes.keys()) if (key.startsWith(`${model.instance}\n`)) meshes.delete(key)
  const next: Model = {
    ...model,
    path,
    scene: null,
    revision: '',
    status: 'loading',
    selected: [],
    hovered: [],
    lastBy: '',
    waiting: null,
    pending: 0,
    tab: 'objects',
    lines: [],
    hiddenKinds: [],
    explode: 0,
    isolate: false,
    focus: null,
    heldFocus: null,
    viewIndex: null,
    plates: [],
  }
  const params: Record<string, string> = { path }
  if (model.project !== '') params['project'] = model.project
  if (model.threadId !== '') params['threadId'] = model.threadId
  return { next, params, title: baseNameOf(path) }
}

const listCommand = (model: Model) => ListFiles.make({ project: model.project, threadId: model.threadId })
const patchCommand = (model: Model, ops: ReadonlyArray<typeof PatchOp.Type>) =>
  SendPatch.make({ instance: model.instance, path: model.path, project: model.project, threadId: model.threadId, ops: [...ops] })

const parsedAxis = (typed: string): number | undefined => {
  const value = Number(typed.replace(',', '.'))
  return typed.trim() === '' || !Number.isFinite(value) ? undefined : value
}

/** The selection after picking some objects: them alone, or added to (taken from, if all there) what was selected. */
const pickObjects = (selected: ReadonlyArray<string>, ids: ReadonlyArray<string>, add: boolean): ReadonlyArray<string> => {
  if (!add) return ids
  const all = ids.every(id => selected.includes(id))
  return all ? selected.filter(id => !ids.includes(id)) : [...selected, ...ids.filter(id => !selected.includes(id))]
}

const groupOf = (model: Model, ref: string) => (model.scene === null ? undefined : partGroups(model.scene).find(group => group.ref === ref))

const nextStatus = (status: PartGroup['status']) => (status === 'todo' ? 'doing' : status === 'doing' ? 'done' : status === 'done' ? 'todo' : 'done')

export const Scene3dStudioNoDeps = Def.make({
  init: $ => $.set(initial).run(ReadParams.make()),
  update: {
    Began: ($, began) => {
      const next: Model = { ...$.model, ...began, status: began.path === '' ? 'none' : 'loading', tab: began.path === '' ? 'scenes' : 'objects', filesState: 'loading' }
      return $.set(next).run(listCommand(next))
    },
    Watched: ($, { event }) => {
      // What an agent points at changes no file: it never waits for a save.
      if (event._tag === 'Focus')
        return !$.model.follow && event.focus !== null ? $.set({ ...$.model, heldFocus: event.focus }) : $.set({ ...applyEvent($.model, event), heldFocus: null })
      if ($.model.pending > 0) return $.set({ ...$.model, waiting: event })
      const next = applyEvent($.model, event)
      if (event._tag !== 'Snapshot') return $.set(next)
      return $.set(next).run(linesCommand(next)).run(meshCommand(next))
    },
    WatchFailed: ($, { message }) => $.set({ ...$.model, status: 'invalid', message }),
    FilesRead: ($, found) =>
      $.set({ ...$.model, filesState: 'ready', filesMessage: '', root: found.root, files: [...found.files], projects: [...found.projects], truncated: found.truncated }),
    FilesFailed: ($, { message }) => $.set({ ...$.model, filesState: 'failed', filesMessage: message }),
    RefreshFiles: $ => $.set({ ...$.model, filesState: 'loading' }).run(listCommand($.model)),
    PickedProject: ($, { value }) => {
      const next: Model = { ...$.model, project: value, filesState: 'loading', files: [] }
      return $.set(next).run(listCommand(next))
    },
    OpenedFile: ($, { path }) => {
      if (path === $.model.path) return $.set({ ...$.model, tab: hasParts($.model.scene) ? 'parts' : 'objects' })
      const opened = openFile($.model, path)
      return $.set(opened.next).emit(IslandEvents.ParamsChanged({ params: opened.params })).emit(IslandEvents.TitleChanged({ title: opened.title }))
    },
    TypedName: ($, { value }) => $.set({ ...$.model, newName: value }),
    CreateScene: $ => {
      const name = $.model.newName.trim()
      if (name === '') return $.set({ ...$.model, notice: { tone: 'info', text: 'Type a name for the new scene first.' } })
      const path = $.model.project !== '' && !name.startsWith('/') ? `${$.model.project.replace(/\/$/u, '')}/${name}` : name
      return $.set({ ...$.model, notice: null }).run(CreateFile.make({ path, project: $.model.project, threadId: $.model.threadId }))
    },
    Created: ($, { path }) => {
      const opened = openFile({ ...$.model, newName: '', notice: { tone: 'info', text: `Created ${nameOf(path)}.` } }, path)
      return $.set(opened.next)
        .run(listCommand(opened.next))
        .emit(IslandEvents.ParamsChanged({ params: opened.params }))
        .emit(IslandEvents.TitleChanged({ title: opened.title }))
    },
    CreateFailed: ($, { message }) => $.set({ ...$.model, notice: { tone: 'error', text: message } }),
    PickedTab: ($, { value }) => $.set({ ...$.model, tab: Schema.is(Tab)(value) ? value : 'scenes', version: $.model.version + 1 }),
    PickedMode: ($, { value }) => $.set({ ...$.model, mode: Schema.is(Mode)(value) ? value : 'translate' }),
    Frame: $ => $.set({ ...$.model, frameTick: $.model.frameTick + 1, frameIds: [] }),
    Selected: ($, { id }) => $.set({ ...$.model, selected: id === null ? [] : [id], version: $.model.version + 1, tab: id === null ? $.model.tab : 'selection' }),
    Picked: ($, { id, add }) => {
      const scene = $.model.scene
      if (id === null || scene === null) return $.set({ ...$.model, selected: add ? $.model.selected : [], isolate: add ? $.model.isolate : false })
      // Looking at the parts, a click takes the whole part (every object of its ref); editing, the object itself.
      if ($.model.tab === 'parts' || $.model.tab === 'scenes') {
        const owner = partOwner(scene, id)
        const group = owner === undefined ? undefined : partGroups(scene).find(candidate => candidate.objects.includes(owner))
        const ids = group?.objects ?? [id]
        return $.set({ ...$.model, selected: [...pickObjects($.model.selected, ids, add)], tab: group === undefined ? $.model.tab : 'parts' })
      }
      return $.set({ ...$.model, selected: [...pickObjects($.model.selected, [id], add)], tab: 'selection' })
    },
    Added: ($, { type }) => {
      const scene = $.model.scene
      const starter = starterObjects[type]
      if (scene === null || starter === undefined) return $.set($.model)
      const id = freshId(type, taken => scene.objects[taken] !== undefined)
      const update = edit($.model, [{ op: 'add', id, object: starter }], { selected: [id], tab: 'selection' })
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    Transformed: ($, moved) => {
      const vec = (values: ReadonlyArray<number>): Vec3 => [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0]
      const update = edit($.model, [{ op: 'set', id: moved.id, fields: { position: [...vec(moved.position)], rotation: [...vec(moved.rotation)], scale: [...vec(moved.scale)] } }])
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    SetField: ($, { id, field, value }) => {
      const current = $.model.scene?.objects[id]
      if (current === undefined || same((current as Record<string, unknown>)[field] ?? null, value)) return $.set($.model)
      const update = edit($.model, [{ op: 'set', id, fields: { [field]: value } }])
      if (update === undefined) return $.set($.model)
      return $.set(update.next).run(patchCommand(update.next, update.ops)).run(meshCommand(update.next))
    },
    SetVector: ($, { id, field, axis, value }) => {
      const object = $.model.scene?.objects[id]
      const parsed = parsedAxis(value)
      if (object === undefined || parsed === undefined) return $.set($.model)
      const fallback: Vec3 = field === 'size' || field === 'scale' ? [1, 1, 1] : [0, 0, 0]
      const before = ((object as Record<string, unknown>)[field] as Vec3 | undefined) ?? fallback
      const next: Array<number> = [...before]
      next[axis] = parsed
      const update = edit($.model, [{ op: 'set', id, fields: { [field]: next } }])
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    Removed: ($, { id }) => {
      const update = edit($.model, [{ op: 'remove', id }], { selected: [] })
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    Duplicated: ($, { id }) => {
      const scene = $.model.scene
      const object = scene?.objects[id]
      if (scene === null || object === undefined) return $.set($.model)
      const copy = freshId(object.type, taken => scene.objects[taken] !== undefined)
      const { by: _by, ...rest } = object
      const position = object.position ?? [0, 0, 0]
      const update = edit($.model, [{ op: 'add', id: copy, object: { ...rest, position: [position[0] + 0.5, position[1], position[2] + 0.5] } }], { selected: [copy] })
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    Patched: ($, written) => {
      const pending = Math.max(0, $.model.pending - 1)
      const notice =
        written.conflicts.length > 0
          ? { tone: 'warn' as const, text: `Someone else changed the same thing meanwhile: ${conflictText(written.conflicts)}.` }
          : written.baseUnknown
            ? { tone: 'info' as const, text: 'Saved on the latest version of the file.' }
            : $.model.notice
      const settled: Model = { ...$.model, pending, notice }
      if (pending > 0) return $.set(settled)
      // Nothing else in flight: the newest watched scene if one waited, else the scene this save wrote.
      const waiting = settled.waiting
      const next =
        waiting !== null ? applyEvent({ ...settled, waiting: null }, waiting) : { ...withScene(settled, written.scene), revision: written.revision }
      if (waiting === null) revisions.set(settled.instance, written.revision)
      return $.set(next).run(linesCommand(next)).run(meshCommand(next))
    },
    PatchFailed: ($, { message }) => {
      const pending = Math.max(0, $.model.pending - 1)
      const settled: Model = { ...$.model, pending, notice: { tone: 'error', text: `Not saved: ${message}` } }
      const waiting = settled.waiting
      return pending === 0 && waiting !== null ? $.set(applyEvent({ ...settled, waiting: null }, waiting)) : $.set(settled)
    },
    Dismissed: $ => $.set({ ...$.model, notice: null, plates: [] }),
    MeshesRead: ($, { failed }) =>
      $.set({
        ...$.model,
        meshTick: $.model.meshTick + 1,
        notice: failed.length === 0 ? $.model.notice : { tone: 'warn', text: `Not drawn: ${failed.slice(0, 3).join('; ')}` },
      }),
    LinesRead: ($, { lines }) => $.set({ ...$.model, lines: [...lines] }),
    KindToggled: ($, { key }) => {
      const hidden = $.model.hiddenKinds.includes(key) ? $.model.hiddenKinds.filter(other => other !== key) : [...$.model.hiddenKinds, key]
      return $.set({ ...$.model, hiddenKinds: hidden, viewIndex: null })
    },
    KindOnly: ($, { key }) => {
      const scene = $.model.scene
      if (scene === null) return $.set($.model)
      return $.set({ ...$.model, hiddenKinds: kindsOf(scene).map(kind => kind.key).filter(other => other !== key), viewIndex: null })
    },
    KindsAll: $ => $.set({ ...$.model, hiddenKinds: [], viewIndex: null }),
    PickedFilter: ($, { value }) => $.set({ ...$.model, filterMode: Schema.is(FilterMode)(value) ? value : 'ghost' }),
    ToggledDone: $ => $.set({ ...$.model, hideDone: !$.model.hideDone }),
    Exploded: ($, { value }) => {
      const spread = Number(value)
      return $.set({ ...$.model, explode: Number.isFinite(spread) ? Math.min(1, Math.max(0, spread / 100)) : 0 })
    },
    PartClicked: ($, { ref, add }) => {
      const group = groupOf($.model, ref)
      if (group === undefined) return $.set($.model)
      return $.set({ ...$.model, selected: [...pickObjects($.model.selected, group.objects, add)] })
    },
    PartToggled: ($, { ref }) => {
      const group = groupOf($.model, ref)
      if (group === undefined) return $.set($.model)
      return $.set({ ...$.model, selected: [...pickObjects($.model.selected, group.objects, true)] })
    },
    PartFramed: ($, { ref }) => {
      const group = groupOf($.model, ref)
      if (group === undefined) return $.set($.model)
      return $.set({ ...$.model, selected: [...group.objects], frameTick: $.model.frameTick + 1, frameIds: [...group.objects] })
    },
    PartHovered: ($, { ref }) => {
      const group = ref === null ? undefined : groupOf($.model, ref)
      return $.set({ ...$.model, hovered: group === undefined ? [] : [...group.objects] })
    },
    KindSelected: ($, { key }) => {
      const scene = $.model.scene
      if (scene === null) return $.set($.model)
      const ids = partGroups(scene)
        .filter(group => group.kind === key && !($.model.hideDone && group.status === 'done'))
        .flatMap(group => group.objects)
      return $.set({ ...$.model, selected: [...ids] })
    },
    StatusCycled: ($, { ref }) => {
      const scene = $.model.scene
      const group = groupOf($.model, ref)
      if (scene === null || group === undefined) return $.set($.model)
      const status = nextStatus(group.status)
      const ops = group.objects.flatMap(id => {
        const part = scene.objects[id]?.part
        return part === undefined ? [] : [{ op: 'set' as const, id, fields: { part: { ...part, status } } }]
      })
      const update = edit($.model, ops)
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    Isolated: $ => $.set({ ...$.model, isolate: !$.model.isolate && $.model.selected.length > 0 }),
    Cleared: $ => $.set({ ...$.model, selected: [], isolate: false }),
    FollowToggled: $ => {
      const held = $.model.heldFocus
      const next: Model = { ...$.model, follow: !$.model.follow, heldFocus: null }
      return $.set(next.follow && held !== null ? applyEvent(next, { _tag: 'Focus', focus: held }) : next)
    },
    LabelsToggled: $ => $.set({ ...$.model, showLabels: !$.model.showLabels }),
    HeldShown: $ => {
      const held = $.model.heldFocus
      return held === null ? $.set($.model) : $.set({ ...applyEvent($.model, { _tag: 'Focus', focus: held }), heldFocus: null })
    },
    FocusCleared: $ => $.set({ ...$.model, focus: null, heldFocus: null, viewIndex: null, hiddenKinds: [], explode: 0, isolate: false, frameTick: $.model.frameTick + 1, frameIds: [] }),
    ViewApplied: ($, { index }) => $.set({ ...applyView($.model, index), focus: null }),
    ViewSaved: $ => {
      const scene = $.model.scene
      if (scene === null) return $.set($.model)
      const views = scene.views ?? []
      const kinds = kindsOf(scene).map(kind => kind.key)
      const camera = cameraNow.get($.model.instance)
      const highlight = selectedGroups($.model).map(group => group.ref)
      const saved: SceneView = {
        label: `View ${views.length + 1}`,
        ...(camera === undefined ? {} : { camera }),
        ...($.model.hiddenKinds.length === 0 ? {} : { kinds: kinds.filter(key => !$.model.hiddenKinds.includes(key)) }),
        ...(highlight.length === 0 ? {} : { highlight }),
        ...($.model.explode === 0 ? {} : { explode: Math.round($.model.explode * 100) / 100 }),
      }
      const update = edit($.model, [{ op: 'meta', fields: { views: [...views, saved] } }], { viewIndex: views.length })
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    ViewRemoved: ($, { index }) => {
      const views = $.model.scene?.views ?? []
      if (views[index] === undefined) return $.set($.model)
      const left = views.filter((_, at) => at !== index)
      const update = edit($.model, [{ op: 'meta', fields: { views: left.length === 0 ? null : left } }], { viewIndex: null })
      return update === undefined ? $.set($.model) : $.set(update.next).run(patchCommand(update.next, update.ops))
    },
    PlateAsked: $ => {
      const printable = selectedGroups($.model).filter(group => actionOf($.model, group.kind) === 'print')
      const { groups, skipped } = planPlates($.model.lines, printable, $.model.path)
      if (groups.length === 0)
        return $.set({ ...$.model, notice: { tone: 'warn', text: `No print file for ${skipped.join(', ')}: give each part \`files.print\` (an STL or 3MF beside the scene).` } })
      return $.set({ ...$.model, busy: 'plate', notice: null }).run(MakePlate.make({ threadId: $.model.threadId, groups: groups.map(group => ({ name: group.name, items: [...group.items] })), skipped }))
    },
    Plated: ($, { plates, tooBig, skipped }) => {
      const [first] = plates
      const lines = [
        plates.length === 0 ? 'No plate made.' : `${plates.length} plate${plates.length === 1 ? '' : 's'}: ${plates.map(plate => plate.name).join(', ')}. Nothing is sliced or printed yet.`,
        tooBig.length === 0 ? '' : `Too big for the bed: ${tooBig.join(', ')}.`,
        skipped.length === 0 ? '' : `No print file: ${skipped.join(', ')}.`,
      ].filter(line => line !== '')
      const next: Model = { ...$.model, busy: 'none', plates: [...plates], notice: { tone: tooBig.length + skipped.length > 0 ? 'warn' : 'info', text: lines.join('\n') } }
      return first === undefined ? $.set(next) : $.set(next).emit(IslandEvents.OpenPanel({ kind: 'print3d.viewer', params: { path: first.path, threadId: $.model.threadId }, beside: true }))
    },
    PlateFailed: ($, { message }) => $.set({ ...$.model, busy: 'none', notice: { tone: 'error', text: `No plate: ${message}` } }),
    OpenedPlate: ($, { path }) =>
      path === '' ? $.set($.model) : $.set($.model).emit(IslandEvents.OpenPanel({ kind: 'print3d.viewer', params: { path, threadId: $.model.threadId }, beside: true })),
    OpenedModel: ($, { path }) => $.set($.model).emit(IslandEvents.OpenPanel({ kind: 'print3d.viewer', params: { path, threadId: $.model.threadId }, beside: true })),
    CutsAsked: $ => {
      const cuttable = selectedGroups($.model).filter(group => actionOf($.model, group.kind) === 'cut')
      const { files, skipped } = planCuts($.model.lines, cuttable)
      if (files.length === 0)
        return $.set({ ...$.model, notice: { tone: 'warn', text: `No cut file for ${skipped.join(', ')}: give each part \`files.cut\` (an SVG beside the scene).` } })
      return $.set({ ...$.model, busy: 'cuts', notice: null }).run(
        SaveCuts.make({
          instance: $.model.instance,
          path: $.model.path,
          project: $.model.project,
          threadId: $.model.threadId,
          files,
          zipName: `${slug(baseNameOf($.model.path))}-cuts.zip`,
          skipped,
        }),
      )
    },
    CutsSaved: ($, { count, skipped }) =>
      $.set({
        ...$.model,
        busy: 'none',
        notice: {
          tone: skipped.length > 0 ? 'warn' : 'info',
          text: `${count} cut file${count === 1 ? '' : 's'} downloaded${count > 1 ? ' (one zip)' : ''}.${skipped.length === 0 ? '' : ` No cut file: ${skipped.join(', ')}.`} Nothing was sent to the laser.`,
        },
      }),
    CutsFailed: ($, { message }) => $.set({ ...$.model, busy: 'none', notice: { tone: 'error', text: `No download: ${message}` } }),
    ShoppingCopied: $ => {
      const buyable = selectedGroups($.model).filter(group => actionOf($.model, group.kind) === 'buy')
      return $.set($.model).run(Deliver.make({ text: shoppingList($.model, buyable), file: '', done: `Shopping list copied (${buyable.length} lines).` }))
    },
    CsvSaved: $ => $.set($.model).run(Deliver.make({ text: partsCsv($.model), file: `${slug(baseNameOf($.model.path))}-parts.csv`, done: 'Parts list saved as CSV.' })),
    Delivered: ($, { text }) => $.set({ ...$.model, notice: { tone: 'info', text } }),
  },
  subscriptions: ({ model }) => [
    // What the person selects reaches the thread's agents (`scene3d.select`), once the clicks settle.
    Subscription.make('scene3d-select', [model.path, model.project, model.threadId, model.selected.join('\n')], ([path, project, threadId, selected]) =>
      path === ''
        ? Stream.empty
        : Stream.unwrap(
            Effect.sleep('400 millis').pipe(
              Effect.andThen(Effect.service(KernelClient)),
              Effect.flatMap(client => client.invoke(scene3dSelect, { path, ...whereOf({ project, threadId }), ids: selected === '' ? [] : selected.split('\n') })),
              Effect.ignore,
              Effect.as(Stream.empty),
            ),
          ),
    ),
    Subscription.make('scene3d-watch', [model.path, model.project, model.threadId], ([path, project, threadId]) =>
      path === ''
        ? Stream.empty
        : Stream.unwrap(Effect.map(Effect.service(KernelClient), client => client.stream(scene3dWatch, { path, ...whereOf({ project, threadId }) }))).pipe(
            Stream.map(event => StudioMessage.Watched({ event })),
            Stream.catchCause(cause => Stream.make(StudioMessage.WatchFailed({ message: describeError(cause) }))),
          ),
    ),
  ],
  view: (h, model) => view(h, model),
})

export const Scene3dStudio = Scene3dStudioNoDeps.pipe(
  Component.provide(
    [ReadParams.layer, ListFiles.layer, SendPatch.layer, CreateFile.layer, LoadMeshes.layer, LoadLines.layer, MakePlate.layer, SaveCuts.layer, Deliver.layer],
    { local: true },
  ),
)

export default { component: Scene3dStudio, events: IslandEvents } satisfies IslandModule
