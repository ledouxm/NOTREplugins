import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Duration, Effect, Fiber, FileSystem, Path, Schedule } from 'effect'
import { print3dSlice } from '../src/contracts.ts'
import { print3dPlugin } from '../src/index.ts'

/**
 * Cancelling a slice: the slicer is a process the operation owns, so interrupting `print3d.slice` (the panel's Cancel,
 * a dropped connection) stops it and removes its job folder. The slicer here is `sh` standing in for OrcaSlicer: it
 * writes its own pid beside the model, then sleeps (`exec`, so the pid is the sleeping process).
 */

// The script reads the job folder from `--datadir <job>/data`, the first argument the slice passes.
const sleeper = 'd=$(dirname "$(dirname "$1")"); echo $$ > "$d/sleeper.pid"; exec sleep 30'

// `/proc/<pid>` is how the test sees the process: Linux only, where the owner slices.
describe.skipIf(globalThis.process.platform !== 'linux')('cancelling a slice', () => {
  it.live(
    'stops the slicer process and removes the job folder when the call is interrupted',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const fixtures = yield* path.fromFileUrl(new URL('fixtures/', import.meta.url))
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-print3d-cancel-' })
        yield* fs.copyFile(path.join(fixtures, 'step-block.stl'), path.join(root, 'step-block.stl'))
        const workspace = definePlugin({
          id: 'test-workspace',
          version: '1.0.0',
          operations: [workspaceRoot],
          setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root }) })]),
        })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([
            workspace,
            print3dPlugin({ expose: false, orca: { cli: ['sh', '-c', sleeper], profilesDir: path.join(fixtures, 'profiles'), version: 'fixture' } }),
          ])
          const slicing = yield* Effect.forkChild(kernel.invoke(print3dSlice, { path: 'step-block.stl' }))
          // The signal: the stand-in slicer has started and written its pid (bounded, never a fixed sleep).
          const pidFile = path.join(root, 'sleeper.pid')
          yield* fs.exists(pidFile).pipe(
            Effect.flatMap(found => (found ? Effect.void : Effect.fail('not yet'))),
            Effect.retry(Schedule.spaced(Duration.millis(20))),
            Effect.timeout(Duration.seconds(10)),
          )
          const pid = (yield* fs.readFileString(pidFile)).trim()
          assert.isTrue(yield* fs.exists(`/proc/${pid}`), 'the slicer runs')
          assert.isTrue(
            (yield* fs.readDirectory(root)).some(name => name.startsWith('.print3d-slice-')),
            'its job folder exists',
          )
          yield* Fiber.interrupt(slicing)
          assert.isFalse(yield* fs.exists(`/proc/${pid}`), 'the slicer is stopped with the call')
          assert.isFalse(
            (yield* fs.readDirectory(root)).some(name => name.startsWith('.print3d-slice-')),
            'and its job folder removed',
          )
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(root, 'print3d.db') })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
