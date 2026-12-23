import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { projectsList } from '@notrecode/threads/projects'
import { insideRoot, makeResolver } from '@notrecode/tools-core/workspace'
import { Mesh } from './mesh.ts'
import { Clock, Deferred, Duration, Effect, FileSystem, Path, PubSub, Semaphore, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import {
  type Conflict,
  type PatchOp,
  type Scene,
  type SceneEvent,
  type SceneFile,
  type InventoryItem,
  type SceneFocus,
  type SceneMeta,
  type SceneObject,
  type SceneProject,
  Scene3dRefused,
  type SceneSnapshot,
  type SceneWritten,
  type PartFile,
  type PartLine,
  PersonSelection,
  scene3dAsset,
  scene3dInventory,
  scene3dCreate,
  scene3dFiles,
  scene3dHistory,
  scene3dMesh,
  scene3dParts,
  scene3dPatch,
  scene3dRead,
  scene3dSelect,
  scene3dSelection,
  scene3dShow,
  scene3dWatch,
  scene3dWrite,
  sceneExtension,
} from './contracts.ts'
import { readItem } from './inventory.ts'
import { inventoryPages } from './inventory-refs.ts'
import { applyOps, describeChange, emptyScene, merge3, parseScene, PatchRefused, revisionOf, sceneText, stamp } from './merge.ts'
import { kindsOf, partGroups, partOwner, resolveNames } from './parts.ts'
import { makeVersionStore, migrations } from './store.ts'
import {
  inventoryCard,
  scene3dAssemblyCards,
  scene3dAssemblyViews,
  scene3dToolCards,
  scene3dToolViews,
  scenePathOpener,
  studioPanel,
  viewSceneCommand,
} from './ui-metadata.ts'

export interface Scene3dPluginOptions {
  /** Mark the exposed operations with `exposeTools`. Needs the mcp plugin's `tools.exposed` in the generation. Default true. */
  readonly expose?: boolean | undefined
  /** The plugin's folder, whose built `ui/` (the panel and the tool card) it serves through `ui.module`; tests leave it out. */
  readonly inventory?: { readonly api: string; readonly web: string; readonly scene?: InventoryItem['scene'] } | undefined
  readonly uiRoot?: string | undefined
  /** How long a burst of file events settles before the scene is read again. Default 60 ms. */
  readonly settleMillis?: number | undefined
}

/** Folders a scene never lives in, or that hold thousands of files nobody draws. */
const skippedFolders = new Set(['node_modules', '.git', '.jj', '.hg', '.svn', 'dist', 'build', 'target', '.cache', '.direnv', '.venv', '.next', '.turbo'])
const sceneFileName = /\.scene3d$/iu
/** `name.ext` with a short extension: a file, not worth a stat to find out. */
const fileLike = /^[^.].*\.[A-Za-z0-9]{1,7}$/u
const maxListedFolders = 3000
const maxListedDepth = 8
/** A scene bigger than this is not a scene a person edits by hand: refused rather than parsed. */
const maxSceneBytes = 8 * 1_048_576
/** A file a scene names that the panel may fetch whole (a cut SVG, a mesh). */
const maxAssetBytes = 32 * 1_048_576
/** How long what an agent pointed at is shown again to a panel that opens the scene later. */
const focusFreshMillis = 15 * 60_000
/** How long what a person selected in a panel still counts as what they mean by “this one”. */
const selectionFreshMillis = 30 * 60_000
/** The agent turn's context collection, which the selection joins (by id, as the backlog's mentions do). */
const contextInjectId = 'agent.context.inject'
/** Saves retried when the file changes between reading it and writing it. */
const saveAttempts = 5

/** One entry of an agent turn's runtime context (`agent.context.inject`'s output). */
interface SelectionInjection {
  readonly kind: 'mention'
  readonly key: string
  readonly text: string
  readonly source: string
}

/** The file as it is on disk now: its text, revision and scene. */
interface OnDisk {
  readonly text: string
  readonly revision: string
  readonly scene: Scene
  readonly warnings: ReadonlyArray<string>
}

/** What a save makes of the file it found: the scene to write and what the merge said. */
interface Plan {
  readonly scene: Scene
  readonly merged: boolean
  readonly baseUnknown: boolean
  readonly conflicts: ReadonlyArray<Conflict>
}

interface Located {
  readonly absolute: string
  /** The folder the path was resolved in: the workspace, or the project the page named. */
  readonly root: string
}

type Where = { readonly thread?: string; readonly project?: string }

/**
 * Collaborative 3D scenes: one `.scene3d` file per scene, read and written by people (the panel) and agents (the tools)
 * at once. Saves of one file are serialised and merged against the version the writer read (kept in SQLite by
 * revision), so concurrent edits to different objects or fields all land and a same-field clash is reported, never
 * lost silently. The panel follows the file with `scene3d.watch`, so any writer's change, a text editor's too, shows live.
 */
export const scene3dPlugin = (options: Scene3dPluginOptions = {}) =>
  definePlugin({
    id: 'scene3d',
    version: '0.2.0',
    operations: [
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
      scene3dInventory,
      scene3dMesh,
      scene3dSelect,
      scene3dSelection,
    ],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const resolve = yield* makeResolver
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'scene3d', migrations })
      const versions = makeVersionStore(sql)
      /** One writer per file at a time; per generation, so a reload starts clean. */
      const locks = new Map<string, Semaphore.Semaphore>()
      const lockOf = (absolute: string) => {
        const known = locks.get(absolute)
        if (known !== undefined) return known
        const made = Semaphore.makeUnsafe(1)
        locks.set(absolute, made)
        return made
      }
      let temporaries = 0

      const refused = (input: string, error: unknown) => {
        // SAFETY: every failure a resolver or a filesystem raises carries these optional fields.
        const detail = error as { readonly _tag?: string; readonly message?: string; readonly hint?: string }
        return new Scene3dRefused({
          reason: detail._tag === 'PathOutsideWorkspace' ? 'outside-workspace' : 'not-found',
          path: input,
          message: detail.message ?? `the scene ${input} cannot be read`,
          hint: detail.hint ?? "Pass a path inside the thread's workspace; `scene3d.files` lists the scenes there.",
        })
      }

      const known = invoke(projectsList, {}).pipe(
        Effect.map(answer => answer.projects.map((project): SceneProject => ({ path: project.path, name: project.name }))),
        Effect.orElseSucceed((): ReadonlyArray<SceneProject> => []),
      )

      /** The real path of `absolute`'s nearest existing ancestor, with the missing tail appended. */
      const realOfNearest = (absolute: string): Effect.Effect<string> =>
        Effect.gen(function* () {
          const real = yield* Effect.option(fs.realPath(absolute))
          if (real._tag === 'Some') return real.value
          const parent = path.dirname(absolute)
          if (parent === absolute) return absolute
          return path.join(yield* realOfNearest(parent), path.basename(absolute))
        })

      /**
       * Where a path is, for a call: an agent's call resolves in its own thread's workspace whatever it passes; a call
       * with no thread of its own (the page, the CLI) may name a known project, or a thread whose workspace to use.
       */
      const locate = Effect.fn('scene3d locate')(function* (input: string, where: Where, access: 'read' | 'write') {
        const invocation = yield* CurrentInvocation
        if (invocation.scope.thread === undefined && where.project !== undefined) {
          const project = where.project
          const projects = yield* known
          if (!projects.some(candidate => candidate.path === project))
            return yield* new Scene3dRefused({
              reason: 'outside-workspace',
              path: input,
              message: `${project} is not a known project`,
              hint: 'Pick a project `projects.list` names, or add the folder with `notre projects add <path>`.',
            })
          const absolute = path.isAbsolute(input) ? path.normalize(input) : path.resolve(project, input)
          const realRoot = yield* fs.realPath(project).pipe(Effect.mapError(error => refused(input, error)))
          const real = yield* realOfNearest(absolute)
          if (insideRoot(path, realRoot, real) === undefined)
            return yield* new Scene3dRefused({
              reason: 'outside-workspace',
              path: input,
              message: `${input} is outside the project ${project}`,
              hint: 'Pass a path inside the project, or pick the project that holds it.',
            })
          return { absolute, root: project } satisfies Located
        }
        const thread = invocation.scope.thread === undefined ? where.thread : undefined
        const resolved = Effect.mapError(resolve(input, access), error => refused(input, error))
        const found = thread === undefined ? yield* resolved : yield* resolved.pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }))
        return { absolute: found.absolute, root: found.root } satisfies Located
      })

      const sceneFileOnly = (located: Located, input: string) =>
        sceneFileName.test(located.absolute)
          ? Effect.succeed(located)
          : Effect.fail(
              new Scene3dRefused({
                reason: 'invalid',
                path: input,
                message: `${input} is not a .${sceneExtension} file`,
                hint: `Scenes are files ending in .${sceneExtension}; \`scene3d.files\` lists them, \`scene3d.create\` makes one.`,
              }),
            )

      /** The file now, or undefined when there is none. */
      const onDisk = Effect.fn('scene3d read file')(function* (absolute: string) {
        const info = yield* Effect.option(fs.stat(absolute))
        if (info._tag === 'None') return undefined
        if (info.value.type !== 'File')
          return yield* new Scene3dRefused({ reason: 'invalid', path: absolute, message: `${absolute} is not a file`, hint: 'Name a .scene3d file.' })
        if (Number(info.value.size) > maxSceneBytes)
          return yield* new Scene3dRefused({
            reason: 'invalid',
            path: absolute,
            message: `${absolute} is ${Math.round(Number(info.value.size) / 1_048_576)} MB, more than a scene this plugin reads`,
            hint: 'Split the scene into smaller files.',
          })
        const text = yield* fs.readFileString(absolute).pipe(Effect.mapError(error => refused(absolute, error)))
        const parsed = parseScene(text)
        if ('error' in parsed)
          return yield* new Scene3dRefused({
            reason: 'invalid',
            path: absolute,
            message: `${absolute} does not read as a scene: ${parsed.error}`,
            hint: 'Fix the file by hand (it is JSON: `{"format": "scene3d", "version": 1, "objects": {…}}`), or write it again with `scene3d.write`.',
          })
        return { text, revision: revisionOf(text), scene: parsed.scene, warnings: parsed.warnings } satisfies OnDisk
      })

      const snapshotOf = (absolute: string, file: OnDisk): SceneSnapshot => ({
        path: absolute,
        name: path.basename(absolute),
        revision: file.revision,
        scene: file.scene,
        warnings: [...file.warnings],
      })

      /** Remembers a version someone read, so a save naming it as its base merges against it. */
      const remember = (absolute: string, file: OnDisk, by: string, summary: string) =>
        Effect.flatMap(Clock.currentTimeMillis, at => versions.record({ path: absolute, revision: file.revision, at, by, summary, text: file.text }))

      const baseOf = Effect.fn('scene3d base')(function* (absolute: string, revision: string) {
        const text = yield* versions.text(absolute, revision)
        if (text === undefined) return undefined
        const parsed = parseScene(text)
        return 'scene' in parsed ? parsed.scene : undefined
      })

      /** Writes beside the file, then renames over it: a reader (the panel, an editor) never sees half a scene. */
      const writeAtomically = (absolute: string, text: string) =>
        Effect.gen(function* () {
          temporaries += 1
          const temporary = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${Date.now().toString(36)}-${temporaries}.tmp`)
          yield* fs.writeFileString(temporary, text)
          yield* fs.rename(temporary, absolute).pipe(Effect.tapError(() => Effect.ignore(fs.remove(temporary))))
        }).pipe(
          Effect.mapError(
            error =>
              new Scene3dRefused({
                reason: 'unreadable',
                path: absolute,
                message: `the scene could not be written: ${error.message}`,
                hint: 'Check that the folder exists and is writable, then retry.',
              }),
          ),
        )

      /**
       * One save of one file: read it, let `plan` make the scene from what is there, and write that unless the file
       * changed meanwhile (an editor, another process), in which case the whole save runs again on the new file.
       */
      const commit = (absolute: string, plan: (current: OnDisk | undefined) => Effect.Effect<Plan, Scene3dRefused>) =>
        Semaphore.withPermits(
          lockOf(absolute),
          1,
          Effect.gen(function* () {
            const by = (yield* CurrentInvocation).participant.id
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each attempt reads what the previous one found changed
            for (let attempt = 0; attempt < saveAttempts; attempt++) {
              const current = yield* onDisk(absolute)
              if (current !== undefined) yield* remember(absolute, current, 'disk', 'read')
              const planned = yield* plan(current)
              const scene = stamp(planned.scene, current?.scene, by)
              const text = sceneText(scene)
              const revision = revisionOf(text)
              const summary = describeChange(current?.scene, scene)
              const written = (): SceneWritten => ({
                path: absolute,
                name: path.basename(absolute),
                revision,
                scene,
                warnings: [...(current?.warnings ?? [])],
                merged: planned.merged,
                baseUnknown: planned.baseUnknown,
                conflicts: [...planned.conflicts],
                summary,
              })
              if (current !== undefined && current.text === text) return written()
              const again = yield* Effect.option(fs.readFileString(absolute))
              const now = again._tag === 'None' ? undefined : revisionOf(again.value)
              if (now !== current?.revision) continue
              yield* writeAtomically(absolute, text)
              yield* Effect.flatMap(Clock.currentTimeMillis, at => versions.record({ path: absolute, revision, at, by, summary, text }))
              return written()
            }
            return yield* new Scene3dRefused({
              reason: 'busy',
              path: absolute,
              message: `${absolute} kept changing while it was being saved (${saveAttempts} tries)`,
              hint: 'Something rewrites the file continuously; stop it, then retry.',
            })
          }),
        )

      const patchRefused = (absolute: string) => (error: unknown) =>
        error instanceof PatchRefused
          ? new Scene3dRefused({
              reason: 'bad-patch',
              path: absolute,
              message: error.message,
              hint: 'Read the scene (`scene3d.read`) for its object ids and fields, then send the edit again.',
            })
          : new Scene3dRefused({ reason: 'bad-patch', path: absolute, message: String(error), hint: 'Check the operations, then retry.' })

      const missing = (absolute: string) =>
        new Scene3dRefused({
          reason: 'not-found',
          path: absolute,
          message: `there is no scene at ${absolute}`,
          hint: '`scene3d.files` lists the scenes; `scene3d.create` makes a new one.',
        })

      const read = Effect.fn('scene3d read')(function* (input: { readonly path: string } & Where) {
        const located = yield* Effect.flatMap(locate(input.path, input, 'read'), found => sceneFileOnly(found, input.path))
        const file = yield* onDisk(located.absolute)
        if (file === undefined) return yield* missing(located.absolute)
        yield* remember(located.absolute, file, 'disk', 'read')
        return snapshotOf(located.absolute, file)
      })

      const create = Effect.fn('scene3d create')(function* (input: typeof scene3dCreate.input.Type) {
        const named = sceneFileName.test(input.path) ? input.path : `${input.path}.${sceneExtension}`
        const located = yield* locate(named, input, 'write')
        yield* fs.makeDirectory(path.dirname(located.absolute), { recursive: true }).pipe(Effect.mapError(error => refused(named, error)))
        const { path: _path, thread: _thread, project: _project, objects: _objects, ...given } = input
        const meta: SceneMeta = { ...given, title: input.title ?? path.basename(located.absolute).replace(sceneFileName, '') }
        const objects: Record<string, SceneObject> = Object.fromEntries(Object.entries(input.objects ?? {}).map(([id, { by: _by, ...object }]) => [id, object]))
        return yield* commit(located.absolute, current =>
          current === undefined
            ? Effect.succeed({ scene: { ...emptyScene(meta), objects }, merged: false, baseUnknown: false, conflicts: [] })
            : Effect.fail(
                new Scene3dRefused({
                  reason: 'exists',
                  path: located.absolute,
                  message: `${located.absolute} already exists`,
                  hint: 'Edit it with `scene3d.patch`, or pick another name.',
                }),
              ),
        )
      })

      const patch = Effect.fn('scene3d patch')(function* (input: { readonly path: string; readonly ops: ReadonlyArray<PatchOp>; readonly baseRevision?: string } & Where) {
        const located = yield* Effect.flatMap(locate(input.path, input, 'write'), found => sceneFileOnly(found, input.path))
        return yield* commit(located.absolute, current =>
          Effect.gen(function* () {
            if (current === undefined) return yield* missing(located.absolute)
            const apply = (onto: Scene) =>
              Effect.try({ try: () => applyOps(onto, input.ops, current.scene).scene, catch: patchRefused(located.absolute) })
            if (input.baseRevision === undefined || input.baseRevision === current.revision)
              return { scene: yield* apply(current.scene), merged: false, baseUnknown: false, conflicts: [] }
            const base = yield* baseOf(located.absolute, input.baseRevision)
            // A patch says what to change, so without its base it still applies to the file as it is now; only the
            // clashes with what others changed meanwhile cannot be named.
            if (base === undefined) return { scene: yield* apply(current.scene), merged: true, baseUnknown: true, conflicts: [] }
            const yours = yield* apply(base)
            const merged = merge3(base, yours, current.scene)
            return { scene: merged.scene, merged: true, baseUnknown: false, conflicts: merged.conflicts }
          }),
        )
      })

      const write = Effect.fn('scene3d write')(function* (input: typeof scene3dWrite.input.Type) {
        const located = yield* Effect.flatMap(locate(input.path, input, 'write'), found => sceneFileOnly(found, input.path))
        return yield* commit(located.absolute, current =>
          Effect.gen(function* () {
            const yours = input.scene
            if (current === undefined || input.baseRevision === undefined || input.baseRevision === current.revision)
              return { scene: yours, merged: false, baseUnknown: false, conflicts: [] }
            const base = yield* baseOf(located.absolute, input.baseRevision)
            const merged = merge3(base, yours, current.scene)
            return { scene: merged.scene, merged: true, baseUnknown: base === undefined, conflicts: merged.conflicts }
          }),
        )
      })

      const history = Effect.fn('scene3d history')(function* (input: { readonly path: string; readonly limit?: number } & Where) {
        const located = yield* Effect.flatMap(locate(input.path, input, 'read'), found => sceneFileOnly(found, input.path))
        const entries = yield* versions.history(located.absolute, input.limit ?? 30)
        return { path: located.absolute, entries: entries.filter(entry => entry.by !== 'disk' || entry.summary !== 'read') }
      })

      /**
       * The scene files under the folder, newest first. Dependency and build folders are skipped; an entry named like a
       * file (`a.ts`) is not opened as a folder, so the walk stats only folders, scene files and names without an extension.
       */
      const listFiles = Effect.fn('scene3d list files')(function* (input: { readonly limit?: number } & Where) {
        const root = (yield* locate('.', input, 'read')).absolute
        const limit = input.limit ?? 100
        const found: Array<SceneFile> = []
        const folders: Array<{ readonly absolute: string; readonly depth: number }> = [{ absolute: root, depth: 0 }]
        const entriesOf = (folder: { readonly absolute: string; readonly depth: number }) =>
          fs.readDirectory(folder.absolute).pipe(
            Effect.orElseSucceed(() => []),
            Effect.map(names => names.filter(name => sceneFileName.test(name) || !(skippedFolders.has(name) || fileLike.test(name)))),
            Effect.flatMap(names =>
              Effect.forEach(
                names,
                name => {
                  const absolute = path.join(folder.absolute, name)
                  return fs.stat(absolute).pipe(
                    Effect.option,
                    Effect.map(info => ({ name, absolute, info })),
                  )
                },
                { concurrency: 16 },
              ),
            ),
          )
        let opened = 0
        // One folder after another, breadth first: the next ones are only known once this one is read.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each folder adds the folders the walk reads next
        for (const folder of folders) {
          if (opened === maxListedFolders) break
          opened += 1
          for (const { name, absolute, info } of yield* entriesOf(folder)) {
            if (info._tag === 'None') continue
            if (info.value.type === 'Directory') {
              if (folder.depth + 1 < maxListedDepth) folders.push({ absolute, depth: folder.depth + 1 })
            } else if (sceneFileName.test(name) && info.value.type === 'File')
              found.push({
                path: absolute,
                name,
                relative: path.relative(root, absolute),
                modifiedAt: info.value.mtime._tag === 'Some' ? info.value.mtime.value.getTime() : 0,
              })
          }
        }
        found.sort((a, b) => b.modifiedAt - a.modifiedAt)
        return { root, files: found.slice(0, limit), truncated: found.length > limit || opened < folders.length, projects: [...(yield* known)] }
      })

      /**
       * The scene now, then after each change of the file. The folder is watched rather than the file, since an atomic
       * save (ours, an editor's) replaces the file the watcher would hold; the first read waits for the watcher to be in
       * place, so no change between the two is missed. Bursts of events settle into one read, and a read that finds the
       * revision already sent sends nothing.
       */
      /** Per scene: what an agent points at now, the panels watching, and the hub the pointing goes out on. */
      const pointers = new Map<string, { latest: SceneFocus | null; watchers: number; hub: PubSub.PubSub<SceneEvent> }>()
      const pointerOf = Effect.fn('scene3d pointer')(function* (absolute: string) {
        const known = pointers.get(absolute)
        if (known !== undefined) return known
        const made = { latest: null, watchers: 0, hub: yield* PubSub.unbounded<SceneEvent>() }
        pointers.set(absolute, made)
        return made
      })

      const watch = (input: { readonly path: string } & Where) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const located = yield* Effect.flatMap(locate(input.path, input, 'read'), found => sceneFileOnly(found, input.path))
            const absolute = located.absolute
            const name = path.basename(absolute)
            const folder = path.dirname(absolute)
            const installed = yield* Deferred.make<void>()
            const now: Effect.Effect<SceneEvent> = onDisk(absolute).pipe(
              Effect.flatMap(file =>
                file === undefined
                  ? Effect.succeed<SceneEvent>({ _tag: 'Missing', path: absolute })
                  : remember(absolute, file, 'disk', 'read').pipe(
                      Effect.andThen(versions.writer(absolute, file.revision)),
                      Effect.map((by): SceneEvent => ({ _tag: 'Snapshot', snapshot: snapshotOf(absolute, file), by: by === undefined || by === 'disk' ? null : by })),
                    ),
              ),
              Effect.catch(error => Effect.succeed<SceneEvent>({ _tag: 'Invalid', path: absolute, message: error.message })),
            )
            const changes = fs.watch(folder, { onReady: () => Deferred.doneUnsafe(installed, Effect.void) }).pipe(
              Stream.filter(event => path.basename(event.path) === name),
              Stream.debounce(Duration.millis(options.settleMillis ?? 60)),
              Stream.mapEffect(() => now),
              Stream.mapError(error => refused(input.path, error)),
            )
            const first = Stream.fromEffect(Effect.andThen(Deferred.await(installed), now))
            const keyOf = (event: SceneEvent) => (event._tag === 'Snapshot' ? event.snapshot.revision : `${event._tag}:${'message' in event ? event.message : ''}`)
            const scene = Stream.merge(changes, first).pipe(Stream.changesWith((left, right) => keyOf(left) === keyOf(right)))
            // What an agent points at: the latest still fresh right after the first read, then each new one as it comes.
            const pointer = yield* pointerOf(absolute)
            pointer.watchers += 1
            const at = yield* Clock.currentTimeMillis
            const latest = pointer.latest
            const pending: ReadonlyArray<SceneEvent> = latest !== null && at - latest.at < focusFreshMillis ? [{ _tag: 'Focus', focus: latest }] : []
            const pointing = Stream.concat(Stream.fromIterable(pending), Stream.fromPubSub(pointer.hub))
            return Stream.merge(scene, pointing).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  pointer.watchers -= 1
                }),
              ),
            )
          }),
        )

      /** The scene a call names, read now. */
      const sceneAt = Effect.fn('scene3d scene at')(function* (input: { readonly path: string } & Where) {
        const located = yield* Effect.flatMap(locate(input.path, input, 'read'), found => sceneFileOnly(found, input.path))
        const file = yield* onDisk(located.absolute)
        if (file === undefined) return yield* missing(located.absolute)
        return { absolute: located.absolute, scene: file.scene }
      })

      const show = Effect.fn('scene3d show')(function* (input: typeof scene3dShow.input.Type) {
        const { absolute, scene } = yield* sceneAt(input)
        const pointer = yield* pointerOf(absolute)
        if (input.clear === true) {
          pointer.latest = null
          yield* PubSub.publish(pointer.hub, { _tag: 'Focus', focus: null })
          return { path: absolute, ids: [], unknown: [], watchers: pointer.watchers }
        }
        const views = scene.views ?? []
        const viewIndex =
          input.view === undefined
            ? -1
            : typeof input.view === 'number'
              ? input.view
              : views.findIndex(view => view.label.toLowerCase() === String(input.view).toLowerCase())
        const view = viewIndex >= 0 ? views[viewIndex] : undefined
        const focus = resolveNames(scene, [...(input.focus ?? []), ...(input.focus === undefined ? (view?.highlight ?? []) : [])])
        const labelled = (input.labels ?? []).flatMap(label => {
          const named = resolveNames(scene, [label.id])
          return named.ids.map(id => ({ id, text: label.text }))
        })
        const unknownLabels = (input.labels ?? []).filter(label => resolveNames(scene, [label.id]).ids.length === 0).map(label => label.id)
        const unknownView = input.view !== undefined && view === undefined ? [`view ${String(input.view)}`] : []
        const focusState: SceneFocus = {
          ids: [...focus.ids],
          kinds: [...(input.kinds ?? view?.kinds ?? [])],
          isolate: input.isolate ?? false,
          explode: input.explode ?? view?.explode ?? null,
          labels: labelled,
          camera: input.camera ?? view?.camera ?? null,
          view: view === undefined ? null : viewIndex,
          message: input.message ?? view?.note ?? null,
          by: (yield* CurrentInvocation).participant.id,
          at: yield* Clock.currentTimeMillis,
        }
        pointer.latest = focusState
        yield* PubSub.publish(pointer.hub, { _tag: 'Focus', focus: focusState })
        return { path: absolute, ids: focusState.ids, unknown: [...focus.unknown, ...unknownLabels, ...unknownView], watchers: pointer.watchers }
      })

      /**
       * What people selected in the panels, per scene: in memory, the latest per scene, never written. An agent of the
       * panel's thread reads it (`scene3d.selection`) and its turns are told, so “this one” needs no ids.
       */
      const selections = new Map<string, { readonly ids: ReadonlyArray<string>; readonly thread: string | null; readonly by: string; readonly at: number }>()

      const select = Effect.fn('scene3d select')(function* (input: typeof scene3dSelect.input.Type) {
        const { absolute, scene } = yield* sceneAt(input)
        const ids = input.ids.filter(id => scene.objects[id] !== undefined)
        if (ids.length === 0) {
          selections.delete(absolute)
          return { path: absolute, lines: 0 }
        }
        const invocation = yield* CurrentInvocation
        selections.set(absolute, { ids, thread: input.thread ?? invocation.scope.thread ?? null, by: invocation.participant.id, at: yield* Clock.currentTimeMillis })
        const chosen = new Set(ids)
        return { path: absolute, lines: partGroups(scene).filter(group => group.objects.some(id => chosen.has(id))).length }
      })

      /** The fresh selections of one thread's panels (or of one scene), read against the scenes as they are now. */
      const selectionsOf = Effect.fn('scene3d selections of')(function* (thread: string | undefined, only: string | undefined) {
        const now = yield* Clock.currentTimeMillis
        const found: Array<typeof PersonSelection.Type> = []
        for (const [absolute, chosen] of selections) {
          if (now - chosen.at > selectionFreshMillis) {
            selections.delete(absolute)
            continue
          }
          if (only !== undefined ? absolute !== only : thread !== undefined && chosen.thread !== null && chosen.thread !== thread) continue
          const file = yield* Effect.orElseSucceed(onDisk(absolute), () => undefined)
          if (file === undefined) continue
          const scene = file.scene
          const set = new Set(chosen.ids)
          const lines = partGroups(scene)
            .filter(group => group.objects.some(id => set.has(id)))
            .map(group => ({ ref: group.ref, name: group.name, kind: group.kind, qty: group.qty, material: group.material, status: group.status }))
          const objects = chosen.ids.filter(id => partOwner(scene, id) === undefined)
          if (lines.length + objects.length === 0) continue
          found.push({ path: absolute, title: scene.title ?? null, thread: chosen.thread, by: chosen.by, at: chosen.at, lines, objects })
        }
        return found
      })

      const selection = Effect.fn('scene3d selection')(function* (input: typeof scene3dSelection.input.Type) {
        const invocation = yield* CurrentInvocation
        const thread = invocation.scope.thread ?? input.thread
        const only = input.path === undefined ? undefined : (yield* sceneAt({ ...input, path: input.path })).absolute
        return { selections: yield* selectionsOf(thread, only) }
      })

      /** What a turn of the thread reads about the selection: one short entry per scene. */
      const selectionText = (chosen: typeof PersonSelection.Type, now: number) => {
        const minutes = Math.round((now - chosen.at) / 60_000)
        const when = minutes < 1 ? 'just now' : `${minutes} min ago`
        const parts = chosen.lines.map(line => `${line.qty} × ${line.name} (ref ${line.ref}, ${line.kind}${line.material === null ? '' : `, ${line.material}`})`)
        return [
          `In the 3D panel, the person has selected (${when}) in ${chosen.title ?? path.basename(chosen.path)} — ${chosen.path}:`,
          ...parts.map(part => `- ${part}`),
          ...(chosen.objects.length === 0 ? [] : [`- objects: ${chosen.objects.slice(0, 12).join(', ')}`]),
          '“This one”, “these”, “celle-ci” about the assembly most likely mean this selection; scene3d.show points back at it.',
        ].join('\n')
      }

      /** A file a scene names, resolved beside the scene and checked like the scene itself. */
      const besideScene = Effect.fn('scene3d beside')(function* (input: { readonly path: string } & Where, file: string) {
        const scene = yield* Effect.flatMap(locate(input.path, input, 'read'), found => sceneFileOnly(found, input.path))
        const wanted = path.isAbsolute(file) ? file : path.resolve(path.dirname(scene.absolute), file)
        return (yield* locate(wanted, input, 'read')).absolute
      })

      const fileOf = (input: { readonly path: string } & Where, name: string | undefined) =>
        name === undefined
          ? Effect.succeed(null)
          : besideScene(input, name).pipe(
              Effect.flatMap(absolute =>
                fs.exists(absolute).pipe(
                  Effect.orElseSucceed(() => false),
                  Effect.map((exists): PartFile => ({ name, path: absolute, exists })),
                ),
              ),
              Effect.orElseSucceed((): PartFile => ({ name, path: name, exists: false })),
            )

      const parts = Effect.fn('scene3d parts')(function* (input: typeof scene3dParts.input.Type) {
        const { absolute, scene } = yield* sceneAt(input)
        const wanted = input.kinds === undefined ? undefined : new Set(input.kinds)
        const groups = partGroups(scene).filter(group => wanted === undefined || wanted.has(group.kind))
        const lines = yield* Effect.forEach(
          groups,
          group =>
            Effect.gen(function* () {
              const files = group.part.files
              const line: PartLine = {
                ref: group.ref,
                name: group.name,
                kind: group.kind,
                qty: group.qty,
                material: group.material,
                status: group.status,
                objects: [...group.objects],
                print: yield* fileOf(input, files?.print),
                cut: yield* fileOf(input, files?.cut),
                source: yield* fileOf(input, files?.source),
                link: group.part.link ?? null,
                supplier: group.part.supplier ?? null,
                price: group.part.price ?? null,
                dims: group.part.dims ?? null,
                note: group.note,
              }
              return line
            }),
          { concurrency: 8 },
        )
        const kinds = kindsOf(scene)
          .filter(kind => wanted === undefined || wanted.has(kind.key))
          .map(kind => {
            const own = lines.filter(line => line.kind === kind.key)
            return { ...kind, lines: own.length, qty: own.reduce((total, line) => total + line.qty, 0) }
          })
        return { path: absolute, title: scene.title ?? null, kinds, lines }
      })

      const tooBig = (absolute: string, size: number) =>
        new Scene3dRefused({
          reason: 'invalid',
          path: absolute,
          message: `${absolute} is ${Math.round(size / 1_048_576)} MB, more than the panel fetches (${maxAssetBytes / 1_048_576} MB)`,
          hint: 'Open it from the file manager instead.',
        })

      const bytesBeside = Effect.fn('scene3d bytes beside')(function* (input: { readonly path: string } & Where, file: string) {
        const absolute = yield* besideScene(input, file)
        const info = yield* fs.stat(absolute).pipe(Effect.mapError(error => refused(absolute, error)))
        if (info.type !== 'File') return yield* new Scene3dRefused({ reason: 'invalid', path: absolute, message: `${absolute} is not a file`, hint: 'Name a file.' })
        if (Number(info.size) > maxAssetBytes) return yield* tooBig(absolute, Number(info.size))
        const bytes = yield* fs.readFile(absolute).pipe(Effect.mapError(error => refused(absolute, error)))
        return { absolute, bytes }
      })

      const asset = Effect.fn('scene3d asset')(function* (input: typeof scene3dAsset.input.Type) {
        const { absolute, bytes } = yield* bytesBeside(input, input.file)
        return { path: absolute, name: path.basename(absolute), size: bytes.length, base64: Base64.encode(bytes) }
      })

      const mesh = Effect.fn('scene3d mesh')(function* (input: typeof scene3dMesh.input.Type) {
        const { absolute, bytes } = yield* bytesBeside(input, input.src)
        const parsed = yield* Effect.tryPromise({
          try: () => Mesh.parse({ name: path.basename(absolute), bytes }),
          catch: error =>
            new Scene3dRefused({
              reason: 'unreadable',
              path: absolute,
              message: error instanceof Error ? error.message : String(error),
              hint: 'A mesh is an STL, 3MF or OBJ file in millimetres.',
            }),
        })
        return {
          path: absolute,
          parts: parsed.parts.map(part => ({ name: part.name, colour: part.colour, positions: Mesh.encode(part.positions) })),
          triangles: parsed.triangles,
          bounds: { min: [...parsed.bounds.min] as [number, number, number], max: [...parsed.bounds.max] as [number, number, number] },
          notes: [...parsed.notes],
        }
      })

      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'scene3d', root: options.uiRoot })]
      return [
        ...ui,
        ...(options.inventory ? inventoryPages : []),
        contributeUi({ plugin: 'scene3d', entries: [...(options.inventory ? [inventoryCard] : []), studioPanel, viewSceneCommand, scenePathOpener, ...scene3dToolViews, ...scene3dToolCards, ...scene3dAssemblyViews, ...scene3dAssemblyCards] }),
        contribute(scene3dFiles).impl({ name: 'walk', strength: 'default', run: input => listFiles(input) }),
        contribute(scene3dRead).impl({ name: 'file', strength: 'default', run: input => read(input) }),
        contribute(scene3dCreate).impl({ name: 'file', strength: 'default', run: input => create(input) }),
        contribute(scene3dPatch).impl({ name: 'file', strength: 'default', run: input => patch(input) }),
        contribute(scene3dWrite).impl({ name: 'file', strength: 'default', run: input => write(input) }),
        contribute(scene3dHistory).impl({ name: 'file', strength: 'default', run: input => history(input) }),
        contribute(scene3dWatch).impl({ name: 'file', strength: 'default', run: input => watch(input) }),
        contribute(scene3dShow).impl({ name: 'memory', strength: 'default', run: input => show(input) }),
        contribute(scene3dParts).impl({ name: 'file', strength: 'default', run: input => parts(input) }),
        contribute(scene3dInventory).impl({ name: 'workshop', strength: 'default', run: input => options.inventory
          ? readItem(input.id, options.inventory)
          : Effect.succeed({ state: 'offline' as const, item: null }) }),
        contribute(scene3dAsset).impl({ name: 'file', strength: 'default', run: input => asset(input) }),
        contribute(scene3dMesh).impl({ name: 'file', strength: 'default', run: input => mesh(input) }),
        contribute(scene3dSelect).impl({ name: 'memory', strength: 'default', run: input => select(input) }),
        contribute(scene3dSelection).impl({ name: 'memory', strength: 'default', run: input => selection(input) }),
        // The selection reaches the thread's turns without the loop knowing what a scene is (as the backlog's mentions do).
        contributeEach({
          select: operation => operation.id === contextInjectId,
          build: () => ({
            phase: 'finalize',
            name: 'scene3d-selection',
            map: (collected: ReadonlyArray<SelectionInjection>, input: { readonly threadId: string }) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis
                const found = (yield* selectionsOf(input.threadId, undefined)).filter(chosen => chosen.thread === input.threadId)
                return [
                  ...collected,
                  ...found.map((chosen): SelectionInjection => ({ kind: 'mention', key: `scene3d-selection:${chosen.path}`, source: 'notrecode-plugin-scene3d', text: selectionText(chosen, now) })),
                ]
              }).pipe(Effect.orElseSucceed(() => collected)),
          }),
        }),
        ...(options.expose === false
          ? []
          : [
              whenLoaded(
                exposeTools({
                  name: 'scene3d',
                  entries: [
                    {
                      _tag: 'Tool',
                      operation: scene3dFiles.id,
                      title: 'List the 3D scenes',
                      cli: { capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [{ each: 'files', lines: ['{relative}'] }, { status: 'open one: link its path in a thread, or + 3D scenes in a tab strip' }],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dRead.id,
                      title: 'Read a 3D scene',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: ['{name} — [[{scene.title} · ]]revision {revision}', { status: 'open it: link {path} in a thread' }],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dCreate.id,
                      title: 'Create a 3D scene',
                      cli: { positional: ['path'], capabilities: [] },
                      render: { _tag: 'Text', lines: ['{name} — {summary}', '{path}', { status: 'open it: link {path} in a thread' }] },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dPatch.id,
                      title: 'Edit a 3D scene',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '{name} — {summary}',
                          { each: 'conflicts', lines: [{ status: 'conflict on {object}.{field}: kept {kept}' }] },
                          { status: 'revision {revision} · open it: link {path} in a thread' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dWrite.id,
                      title: 'Save a whole 3D scene',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '{name} — {summary}',
                          { each: 'conflicts', lines: [{ status: 'conflict on {object}.{field}: kept {kept}' }] },
                          { status: 'revision {revision} · open it: link {path} in a thread' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dShow.id,
                      title: 'Point at parts of a 3D scene',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          'pointing at {ids|count} object(s) · {watchers} panel(s) watching',
                          '[[not found: {unknown|join}]]',
                          { status: 'open it: link {path} in a thread' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dParts.id,
                      title: 'The parts list of a 3D assembly',
                      cli: { positional: ['path'], capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [
                          '[[{title}]]',
                          { each: 'lines', lines: ['  {qty} × {name} [{kind}][[ · {material}]][[ · {dims}]] · {status}'] },
                          { status: 'open it: link {path} in a thread' },
                        ],
                      },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dHistory.id,
                      title: 'The saves of a 3D scene',
                      cli: { positional: ['path'], capabilities: [] },
                      render: { _tag: 'Text', lines: [{ each: 'entries', lines: ['{revision} {by}: {summary}'] }] },
                    },
                    {
                      _tag: 'Tool',
                      operation: scene3dSelection.id,
                      title: 'What the person selected in 3D',
                      cli: { capabilities: [] },
                      render: {
                        _tag: 'Text',
                        lines: [{ each: 'selections', lines: ['{path}', { each: 'lines', lines: ['  {qty} × {name} [{kind}]'] }] }, '{selections|count} scene(s) with a selection'],
                      },
                    },
                    { _tag: 'View', operation: scene3dSelect.id, reason: 'the 3D panel tells the thread’s agents what the person selected' },
                    { _tag: 'View', operation: scene3dWatch.id, reason: 'the 3D panel’s live feed of the scene and of what agents point at' },
                    { _tag: 'View', operation: scene3dInventory.id, reason: 'inline workshop inventory cards' },
                    { _tag: 'View', operation: scene3dAsset.id, reason: 'the 3D panel downloads a part’s cut file with it' },
                    { _tag: 'View', operation: scene3dMesh.id, reason: 'the 3D panel draws a `mesh` object’s model with it' },
                  ],
                }),
              ),
            ]),
      ]
    }),
  })
