import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { printersAdd, printersCamera } from '../src/contracts.ts'
import { printersPlugin } from '../src/plugin.ts'
import { SecretNotFound, Secrets } from '@notrecode/runtime-contracts/secrets'
import { workspaceReadRoots, workspaceRoot } from '@notrecode/tools-core/contracts'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Duration, Effect, FileSystem, Layer, Option, Redacted, Schedule, Stream } from 'effect'
import { HttpServer } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { httpStreams, httpStreamsBase } from '@notrecode/runtime-contracts/http-streams'
import { httpStreamsRoute } from '@notrecode/runtime'

/**
 * The camera stream printers declares (`/plugins/printers/camera/…`, the runtime's generic HTTP stream route) end to end
 * over real HTTP: one `ffmpeg` per viewer (a synthetic test pattern stands in for the
 * printer's RTSPS), the picture arriving as fragmented MP4 or multipart JPEG, and the process gone once the viewer
 * disconnects. A stale or foreign link is refused with its reason before any process starts.
 */

/** The `ffmpeg` on this machine's PATH; without one the suite is skipped, as the camera needs it on a server too. */
const ffmpeg = await Effect.runPromise(
  Effect.flatMap(Effect.service(ChildProcessSpawner.ChildProcessSpawner), spawner =>
    Stream.runFold(
      spawner.streamString(ChildProcess.make('sh', ['-c', 'command -v ffmpeg'], { stdin: 'ignore' })),
      () => '',
      (text, chunk) => text + chunk,
    ),
  ).pipe(
    Effect.map(found => (found.trim() === '' ? undefined : found.trim())),
    Effect.orElseSucceed(() => undefined),
    Effect.provide(NodeServices.layer),
  ),
)

const secrets = Layer.succeed(Secrets, {
  resolve: (ref: string) =>
    ref === 'secret:CODE'
      ? Effect.succeed(Redacted.make('AC0DE123'))
      : Effect.fail(new SecretNotFound({ ref, variable: 'X', message: `${ref} is not set`, hint: 'set it' })),
})

const fixtures = (root: string) =>
  definePlugin({
    id: 'fixtures',
    version: '1',
    operations: [workspaceRoot, workspaceReadRoots],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({ name: 'test', run: () => Effect.succeed({ root }) }),
      contribute(workspaceReadRoots).impl({ name: 'test', run: () => Effect.succeed({ roots: [], home: null }) }),
    ]),
  })

/** Whether the process still runs: `kill -0` sends no signal, it only asks. */
const alive = (pid: number) =>
  Effect.flatMap(Effect.service(ChildProcessSpawner.ChildProcessSpawner), spawner =>
    spawner.exitCode(ChildProcess.make('kill', ['-0', String(pid)], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })),
  ).pipe(Effect.map(code => Number(code) === 0))

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-camera-' })
  const started: Array<number> = []
  const kernel = yield* makeKernel([
    definePlugin({ id: 'runtime', version: '1', operations: [httpStreams], setup: Effect.succeed([httpStreamsBase]) }),
    fixtures(root),
    printersPlugin({
      // No printer answers MQTT here: the camera does not need the status session.
      link: { mqtt: () => NodeSocket.makeNet({ host: '127.0.0.1', port: 9 }) },
      expose: false,
      ffmpeg: ffmpeg ?? 'ffmpeg',
      cameraSource: () => ({ _tag: 'TestPattern' }),
      cameraStarted: pid => Effect.sync(() => started.push(pid)),
      reconnectMin: Duration.seconds(30),
    }),
  ]).pipe(Effect.provide(secrets))
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(httpStreamsRoute({ kernel }).app)
  const base = HttpServer.formatAddress(server.address)
  const printer = yield* kernel.invoke(printersAdd, {
    name: 'Atelier',
    model: 'X1C',
    host: '127.0.0.1',
    serial: '00M09A350100123',
    accessCode: Redacted.make('secret:CODE'),
  })
  return { kernel, base, printer, started }
})

/** Opens the link like a `<video>` does and reads until `bytes` arrived, then hands back the head and the abort. */
const open = (url: string, bytes: number) =>
  Effect.promise(async () => {
    const controller = new AbortController()
    const response = await fetch(url, { signal: controller.signal })
    const reader = response.body?.getReader()
    const parts: Array<Uint8Array> = []
    let length = 0
    while (reader !== undefined && length < bytes) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
      length += next.value.length
    }
    const head = new Uint8Array(length)
    let at = 0
    for (const part of parts) {
      head.set(part, at)
      at += part.length
    }
    return { status: response.status, type: response.headers.get('content-type'), head, abort: () => controller.abort() }
  })

const environment = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

describe.skipIf(ffmpeg === undefined)('printer camera route', () => {
  it.live(
    'streams fragmented MP4 to one viewer and ends its ffmpeg when the viewer disconnects',
    () =>
      Effect.gen(function* () {
        const { kernel, base, printer, started } = yield* setup
        const link = yield* kernel.invoke(printersCamera, { printerId: printer.id, fps: 10, width: 640 })
        assert.match(link.url, /^\/plugins\/printers\/camera\/p-[\w-]+\?token=/u)
        const viewer = yield* open(`${base}${link.url}&format=mp4`, 4096)
        assert.strictEqual(viewer.status, 200)
        assert.strictEqual(viewer.type, 'video/mp4')
        assert.strictEqual(new TextDecoder().decode(viewer.head.subarray(4, 8)), 'ftyp', 'an MP4 starts with its ftyp box')
        assert.lengthOf(started, 1, 'one process for one viewer')
        const pid = started[0] ?? 0
        assert.isTrue(yield* alive(pid))
        viewer.abort()
        // The kill is SIGTERM, then SIGKILL after 2 s: wait on the process itself, bounded.
        yield* alive(pid).pipe(
          Effect.repeat({ while: running => running, schedule: Schedule.spaced(Duration.millis(100)) }),
          Effect.timeout(Duration.seconds(6)),
        )
        assert.isFalse(yield* alive(pid), 'the transcoder ended with its viewer')
      }).pipe(Effect.scoped, Effect.provide(environment)),
    20_000,
  )

  it.live(
    'serves multipart JPEG for an <img>, and refuses a link for another printer or one that is not a link',
    () =>
      Effect.gen(function* () {
        const { kernel, base, printer, started } = yield* setup
        const link = yield* kernel.invoke(printersCamera, { printerId: printer.id, fps: 5, width: 320, format: 'mjpeg' })
        const viewer = yield* open(`${base}${link.url}&format=mjpeg`, 2048)
        assert.strictEqual(viewer.type, 'multipart/x-mixed-replace;boundary=notrecodeframe')
        assert.include(new TextDecoder().decode(viewer.head.subarray(0, 64)), '--notrecodeframe')
        viewer.abort()
        const token = Option.getOrElse(Option.fromNullishOr(new URLSearchParams(link.url.split('?')[1]).get('token')), () => '')
        const foreign = yield* open(`${base}/plugins/printers/camera/p-other?token=${token}`, 1)
        assert.strictEqual(foreign.status, 403)
        const forged = yield* open(`${base}/plugins/printers/camera/${printer.id}?token=forged`, 1)
        assert.strictEqual(forged.status, 403)
        assert.match(new TextDecoder().decode(forged.head), /fresh link/u)
        assert.lengthOf(started, 1, 'a refused link started no process')
      }).pipe(Effect.scoped, Effect.provide(environment)),
    20_000,
  )
})
