import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspaceReadRoots, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { print3dModels, print3dSlice, print3dSliceView } from '../src/contracts.ts'
import { print3dPlugin } from '../src/index.ts'

/**
 * A model outside the thread's project (`~/code/dsh-3d/…` for a thread on `~/projects/infra-perso`), opened from the
 * page: the page names the thread (`thread`) because it carries none of its own, the model is only read (any read
 * root), and the slice, a write, lands in the thread's workspace (`.tmp/print3d/`) since the model's folder is not in it.
 * The slicer is `sh` standing in for OrcaSlicer: it leaves a mark beside its job folder and fails.
 */

const page: Invocation = { participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'page' }

// The first argument is `--datadir <output>/<job>/data`: mark the folder the job folder was made in, then fail.
const marker = 'd=$(dirname "$(dirname "$1")"); touch "$d/job-was-here"; exit 3'

describe.skipIf(globalThis.process.platform === 'win32')('a model outside the thread’s workspace', () => {
  it.live('reads it in the named thread, and slices it into the thread workspace’s .tmp/print3d', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const fixtures = yield* path.fromFileUrl(new URL('fixtures/', import.meta.url))
      const installation = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-print3d-install-' })
      const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-print3d-project-' })
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-print3d-elsewhere-' })
      yield* fs.copyFile(path.join(fixtures, 'step-block.stl'), path.join(project, 'in-project.stl'))
      yield* fs.copyFile(path.join(fixtures, 'step-block.stl'), path.join(elsewhere, 'plateau.stl'))
      yield* fs.copyFile(path.join(fixtures, 'two-colour.gcode.3mf'), path.join(project, 'two-colour.gcode.3mf'))
      const workspace = definePlugin({
        id: 'test-workspace',
        version: '1.0.0',
        operations: [workspaceRoot, workspaceReadRoots],
        setup: Effect.succeed([
          contribute(workspaceRoot).impl({
            name: 'per-thread',
            strength: 'default',
            run: () => Effect.map(CurrentInvocation, invocation => ({ root: invocation.scope.thread === 'infra' ? project : installation })),
          }),
          contribute(workspaceReadRoots).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ roots: [elsewhere], home: null }) }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([
          workspace,
          print3dPlugin({ expose: false, orca: { cli: ['sh', '-c', marker], profilesDir: path.join(fixtures, 'profiles'), version: 'fixture' } }),
        ])

        // A relative path resolves in the named thread's workspace, not the installation's.
        const inProject = yield* kernel.invoke(print3dModels, { path: 'in-project.stl', thread: 'infra' }).pipe(withInvocation(page))
        assert.strictEqual(inProject.path, path.join(project, 'in-project.stl'))
        const sliced = yield* kernel.invoke(print3dSliceView, { path: 'two-colour.gcode.3mf', thread: 'infra', toolpaths: false }).pipe(withInvocation(page))
        assert.strictEqual(sliced.path, path.join(project, 'two-colour.gcode.3mf'))
        // An agent in another thread keeps its own workspace: `thread` never widens what it reaches.
        const agent: Invocation = { participant: { id: 'agent:coder', kind: 'agent' }, scope: { thread: 'other' }, correlationId: 'a' }
        const refused = yield* Effect.flip(kernel.invoke(print3dModels, { path: 'in-project.stl', thread: 'infra' }).pipe(withInvocation(agent)))
        assert.strictEqual(refused._tag, 'Print3dFileRefused')

        // A model in another folder reads, and its slice is written in the thread's workspace.
        const model = path.join(elsewhere, 'plateau.stl')
        const read = yield* kernel.invoke(print3dModels, { path: model, thread: 'infra' }).pipe(withInvocation(page))
        assert.strictEqual(read.path, model)
        const failed = yield* Effect.flip(kernel.invoke(print3dSlice, { path: model, thread: 'infra' }).pipe(withInvocation(page)))
        assert.notInclude(failed.message, 'cannot be read here', failed.message + ' / ' + failed.hint)
        assert.isTrue(yield* fs.exists(path.join(project, '.tmp', 'print3d', 'job-was-here')), `the slicer ran in the workspace’s .tmp/print3d: ${failed.message}`)
        assert.isFalse(yield* fs.exists(path.join(elsewhere, 'job-was-here')), 'nothing was written beside the model')

        // A model inside the workspace still slices beside itself.
        yield* Effect.flip(kernel.invoke(print3dSlice, { path: 'in-project.stl', thread: 'infra' }).pipe(withInvocation(page)))
        assert.isTrue(yield* fs.exists(path.join(project, 'job-was-here')), 'beside a model the workspace holds')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(installation, 'print3d.db') })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
