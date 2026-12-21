import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Fiber, FileSystem, Path, Schema, Stream } from 'effect'
import {
  scene3dAsset,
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
} from '../src/contracts.ts'
import { scene3dPlugin } from '../src/index.ts'

/**
 * The plugin through a real kernel, on a temporary workspace: two agents editing one scene from the same revision, the
 * merge and its conflicts, the refusals, the listing and the live watch seeing a change a text editor made.
 */

const alice: Invocation = { participant: { id: 'agent:alice', kind: 'agent' }, scope: {}, correlationId: 'a' }
const bob: Invocation = { participant: { id: 'agent:bob', kind: 'agent' }, scope: {}, correlationId: 'b' }

/** Why a call was refused: the plugin's reason, or the kernel's own tag. */
const reasonOf = (error: { readonly _tag: string }) => ('reason' in error ? String(error.reason) : error._tag)

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const workspace = yield* fs.makeTempDirectoryScoped()
  const database = path.join(yield* fs.makeTempDirectoryScoped(), 'scene3d.db')
  const root = definePlugin({
    id: 'test-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root: workspace }) })]),
  })
  return { fs, path, workspace, database, root }
})

describe('scene3d through the kernel', () => {
  it.effect('merges two agents’ edits from the same revision and reports the field both changed', () =>
    Effect.gen(function* () {
      const { fs, path, workspace, database, root } = yield* harness
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, scene3dPlugin({ expose: false })])
        const created = yield* kernel
          .invoke(scene3dCreate, {
            path: 'rooms/salon',
            objects: {
              table: { type: 'box', position: [0, 0.375, 0], size: [1.2, 0.75, 0.8], color: '#a0522d' },
              chair: { type: 'box', position: [1, 0.25, 0], size: [0.5, 0.5, 0.5] },
            },
          })
          .pipe(withInvocation(alice))
        assert.strictEqual(created.name, 'salon.scene3d')
        assert.strictEqual(created.scene.title, 'salon')
        assert.strictEqual(created.scene.objects['table']?.by, 'agent:alice')
        assert.isTrue(yield* fs.exists(path.join(workspace, 'rooms/salon.scene3d')))
        const base = created.revision

        const again = yield* Effect.flip(kernel.invoke(scene3dCreate, { path: 'rooms/salon.scene3d' }))
        assert.strictEqual(reasonOf(again), 'exists')

        // Bob and Alice both start from `base`.
        const byBob = yield* kernel
          .invoke(scene3dPatch, { path: 'rooms/salon.scene3d', baseRevision: base, ops: [{ op: 'set', id: 'chair', fields: { color: '#00ff00' } }] })
          .pipe(withInvocation(bob))
        assert.isFalse(byBob.merged)
        const byAlice = yield* kernel
          .invoke(scene3dPatch, {
            path: 'rooms/salon.scene3d',
            baseRevision: base,
            ops: [
              { op: 'set', id: 'table', fields: { position: [2, 0.375, 0] } },
              { op: 'add', id: 'lamp', object: { type: 'light', light: 'point', position: [0, 2, 0] } },
            ],
          })
          .pipe(withInvocation(alice))
        assert.isTrue(byAlice.merged)
        assert.deepStrictEqual(byAlice.conflicts, [])
        assert.strictEqual(byAlice.scene.objects['chair']?.color, '#00ff00', 'Bob’s change survives')
        assert.deepStrictEqual(byAlice.scene.objects['table']?.position, [2, 0.375, 0])
        assert.strictEqual(byAlice.scene.objects['lamp']?.by, 'agent:alice')

        // Alice changes the colour Bob changed, still from `base`: hers is kept, his is named.
        const clash = yield* kernel
          .invoke(scene3dPatch, { path: 'rooms/salon.scene3d', baseRevision: base, ops: [{ op: 'set', id: 'chair', fields: { color: '#ff0000' } }] })
          .pipe(withInvocation(alice))
        assert.deepStrictEqual(clash.conflicts, [{ object: 'chair', field: 'color', kept: 'yours', yours: '#ff0000', theirs: '#00ff00', by: 'agent:bob' }])
        assert.strictEqual(clash.scene.objects['lamp']?.type, 'light', 'the lamp added since the base stays')

        // A whole-scene write from an unknown revision keeps every object either side has.
        const written = yield* kernel.invoke(scene3dWrite, {
          path: 'rooms/salon.scene3d',
          baseRevision: 'f'.repeat(28),
          scene: { format: 'scene3d', version: 1, objects: { rug: { type: 'plane', size: [2, 0, 3] } } },
        })
        assert.isTrue(written.baseUnknown)
        assert.deepStrictEqual(Object.keys(written.scene.objects).toSorted(), ['chair', 'lamp', 'rug', 'table'])

        const read = yield* kernel.invoke(scene3dRead, { path: 'rooms/salon.scene3d' })
        assert.strictEqual(read.revision, written.revision)
        const history = yield* kernel.invoke(scene3dHistory, { path: 'rooms/salon.scene3d' })
        assert.deepStrictEqual(
          history.entries.map(entry => entry.by),
          ['local', 'agent:alice', 'agent:alice', 'agent:bob', 'agent:alice'],
          'newest first: the write (no participant: local), the clash, the merge, Bob, the creation',
        )

        const files = yield* kernel.invoke(scene3dFiles, {})
        assert.deepStrictEqual(
          files.files.map(file => file.relative),
          [path.join('rooms', 'salon.scene3d')],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a path outside the workspace, a file that is not a scene, and an edit naming nothing', () =>
    Effect.gen(function* () {
      const { database, root } = yield* harness
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, scene3dPlugin({ expose: false })])
        const outside = yield* Effect.flip(kernel.invoke(scene3dCreate, { path: '../elsewhere.scene3d' }))
        assert.strictEqual(reasonOf(outside), 'outside-workspace')
        const notScene = yield* Effect.flip(kernel.invoke(scene3dRead, { path: 'notes.txt' }))
        assert.strictEqual(reasonOf(notScene), 'invalid')
        const missing = yield* Effect.flip(kernel.invoke(scene3dRead, { path: 'nothing.scene3d' }))
        assert.strictEqual(reasonOf(missing), 'not-found')
        yield* kernel.invoke(scene3dCreate, { path: 'a.scene3d' })
        const bad = yield* Effect.flip(kernel.invoke(scene3dPatch, { path: 'a.scene3d', ops: [{ op: 'remove', id: 'x' }, { op: 'set', id: 'ghost', fields: {} }] }))
        assert.strictEqual(reasonOf(bad), 'bad-patch')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('sends the scene, then each change of the file, whoever wrote it', () =>
    Effect.gen(function* () {
      const { fs, path, workspace, database, root } = yield* harness
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, scene3dPlugin({ expose: false, settleMillis: 20 })])
        yield* kernel.invoke(scene3dCreate, { path: 'live.scene3d', objects: { a: { type: 'sphere' } } }).pipe(withInvocation(alice))
        const seen: Array<string> = []
        const events = yield* kernel.stream(scene3dWatch, { path: 'live.scene3d' }).pipe(
          Stream.tap(event => Effect.sync(() => seen.push(event._tag === 'Snapshot' ? Object.keys(event.snapshot.scene.objects).join(',') : event._tag))),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkScoped,
        )
        yield* Effect.sleep('300 millis')
        yield* kernel.invoke(scene3dPatch, { path: 'live.scene3d', ops: [{ op: 'add', id: 'b', object: { type: 'box' } }] }).pipe(withInvocation(bob))
        yield* Effect.sleep('300 millis')
        // A text editor's save: not through the plugin at all.
        yield* fs.writeFileString(path.join(workspace, 'live.scene3d'), '{"format":"scene3d","version":1,"objects":{"c":{"type":"cone"}}}\n')
        const all = yield* Fiber.await(events).pipe(Effect.timeout('5 seconds'))
        assert.strictEqual(all._tag, 'Success')
        assert.deepStrictEqual(seen, ['a', 'a,b', 'c'])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('lists an assembly’s parts, reads its files, and sends what an agent points at to the panel watching', () =>
    Effect.gen(function* () {
      const { fs, path, workspace, database, root } = yield* harness
      yield* fs.makeDirectory(path.join(workspace, 'kit/laser'), { recursive: true })
      yield* fs.writeFileString(path.join(workspace, 'kit/laser/panneau.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
      yield* fs.writeFileString(
        path.join(workspace, 'kit/cale.stl'),
        'solid cale\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 0\nendloop\nendfacet\nendsolid cale\n',
      )
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([root, scene3dPlugin({ expose: false, settleMillis: 20 })])
        yield* kernel.invoke(scene3dCreate, {
          path: 'kit/chariot.scene3d',
          units: 'mm',
          views: [{ label: 'Étape 1', highlight: ['rail'], explode: 0.5, note: 'Visser les rails' }],
          objects: {
            'rail-1': { type: 'box', part: { kind: 'printed', ref: 'rail', material: 'PETG', files: { print: 'cale.stl' } } },
            'rail-2': { type: 'box', part: { kind: 'printed', ref: 'rail', material: 'PETG', status: 'done' } },
            panneau: { type: 'box', part: { kind: 'cut', qty: 2, files: { cut: 'laser/panneau.svg' } } },
            vis: { type: 'cylinder', part: { kind: 'hardware', qty: 16, material: 'M6×16' } },
            sol: { type: 'plane' },
          },
        })
        const list = yield* kernel.invoke(scene3dParts, { path: 'kit/chariot.scene3d' })
        assert.deepStrictEqual(
          list.lines.map(line => [line.ref, line.qty, line.status]),
          [
            ['rail', 2, 'mixed'],
            ['panneau', 2, 'todo'],
            ['vis', 16, 'todo'],
          ],
        )
        assert.isTrue(list.lines[0]?.print?.exists ?? false)
        assert.isTrue(list.lines[1]?.cut?.exists ?? false)
        assert.deepStrictEqual(
          list.kinds.filter(kind => kind.lines > 0).map(kind => [kind.key, kind.qty]),
          [
            ['printed', 2],
            ['cut', 2],
            ['hardware', 16],
          ],
        )
        const cut = yield* kernel.invoke(scene3dParts, { path: 'kit/chariot.scene3d', kinds: ['cut'] })
        assert.deepStrictEqual(cut.lines.map(line => line.ref), ['panneau'])

        const svg = yield* kernel.invoke(scene3dAsset, { path: 'kit/chariot.scene3d', file: 'laser/panneau.svg' })
        assert.strictEqual(atob(svg.base64), '<svg xmlns="http://www.w3.org/2000/svg"/>')
        const outside = yield* Effect.flip(kernel.invoke(scene3dAsset, { path: 'kit/chariot.scene3d', file: '../../../etc/passwd' }))
        assert.strictEqual(reasonOf(outside), 'outside-workspace')
        const mesh = yield* kernel.invoke(scene3dMesh, { path: 'kit/chariot.scene3d', src: 'cale.stl' })
        assert.strictEqual(mesh.triangles, 1)
        assert.deepStrictEqual(mesh.bounds.max, [10, 10, 0])

        const nobody = yield* kernel.invoke(scene3dShow, { path: 'kit/chariot.scene3d', focus: ['rail'] }).pipe(withInvocation(alice))
        assert.strictEqual(nobody.watchers, 0)
        const seen: Array<string> = []
        const events = yield* kernel.stream(scene3dWatch, { path: 'kit/chariot.scene3d' }).pipe(
          Stream.tap(event =>
            Effect.sync(() =>
              seen.push(event._tag === 'Focus' ? `focus:${event.focus === null ? 'none' : `${event.focus.ids.join(',')}|${event.focus.message ?? ''}`}` : event._tag),
            ),
          ),
          Stream.take(4),
          Stream.runCollect,
          Effect.forkScoped,
        )
        yield* Effect.sleep('300 millis')
        const shown = yield* kernel
          .invoke(scene3dShow, { path: 'kit/chariot.scene3d', view: 'étape 1', labels: [{ id: 'kind:cut', text: 'CP 6' }, { id: 'nope', text: '?' }] })
          .pipe(withInvocation(alice))
        assert.strictEqual(shown.watchers, 1)
        assert.deepStrictEqual(shown.ids, ['rail-1', 'rail-2'])
        assert.deepStrictEqual(shown.unknown, ['nope'])
        // A spread sent as a string (as some MCP clients do) is read as its number; out of 0..1 it is refused.
        const decode = Schema.decodeUnknownSync(scene3dShow.input)
        assert.strictEqual(decode({ path: 'kit/chariot.scene3d', explode: '0.35' }).explode, 0.35)
        assert.throws(() => decode({ path: 'kit/chariot.scene3d', explode: '3' }))
        yield* kernel.invoke(scene3dShow, { path: 'kit/chariot.scene3d', clear: true })
        const all = yield* Fiber.await(events).pipe(Effect.timeout('5 seconds'))
        assert.strictEqual(all._tag, 'Success')
        // The pointing made before the panel opened is shown to it, then each new one.
        assert.deepStrictEqual([...seen].toSorted(), ['Snapshot', 'focus:none', 'focus:rail-1,rail-2|', 'focus:rail-1,rail-2|Visser les rails'].toSorted())

        // What the person selects in the panel reaches the agents of that panel's thread, and only them.
        const person: Invocation = { participant: { id: 'person:martin', kind: 'human' }, scope: { thread: 'thread-1' }, correlationId: 'p' }
        const inThread = (thread: string): Invocation => ({ ...alice, scope: { thread } })
        const selected = yield* kernel.invoke(scene3dSelect, { path: 'kit/chariot.scene3d', ids: ['rail-2', 'panneau', 'sol', 'ghost'] }).pipe(withInvocation(person))
        assert.strictEqual(selected.lines, 2)
        const seenHere = yield* kernel.invoke(scene3dSelection, {}).pipe(withInvocation(inThread('thread-1')))
        assert.deepStrictEqual(
          seenHere.selections.map(chosen => [chosen.by, chosen.thread, chosen.lines.map(line => `${line.qty}×${line.ref}`), chosen.objects]),
          [['person:martin', 'thread-1', ['2×rail', '2×panneau'], ['sol']]],
        )
        const elsewhere = yield* kernel.invoke(scene3dSelection, {}).pipe(withInvocation(inThread('thread-2')))
        assert.deepStrictEqual(elsewhere.selections, [])
        yield* kernel.invoke(scene3dSelect, { path: 'kit/chariot.scene3d', ids: [] }).pipe(withInvocation(person))
        const cleared = yield* kernel.invoke(scene3dSelection, {}).pipe(withInvocation(inThread('thread-1')))
        assert.deepStrictEqual(cleared.selections, [])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
