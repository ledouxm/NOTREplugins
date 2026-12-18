import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { SecretNotFound, Secrets } from '@notrecode/runtime-contracts/secrets'
import { workspaceReadRoots, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Duration, Effect, FileSystem, Layer, Path, Redacted, Stream } from 'effect'
import {
  type PrinterStatus,
  printersAdd,
  printersControl,
  printersList,
  printersPrint,
  printersRemove,
  printersStatus,
  printersUpdate,
  printersWatch,
} from '../src/contracts.ts'
import { printersPlugin } from '../src/plugin.ts'
import { slicedFile } from './sliced-file.ts'
import { type FakePrinter, fakeFtp, fakePrinter, x1cReport } from './fake-printer.ts'

/**
 * The plugin end to end on a kernel, against a test printer that speaks the real protocol over loopback sockets: a
 * configured printer connects and reports live, a partial report updates it, a wrong code parks it in `error`, a dropped
 * connection comes back, and a print with `confirm` uploads by FTP and starts with the tray mapping.
 */

const code = 'AC0DE123'
const serial = '00M09A350100123'

/** The secret store a real install has, in memory: `secrets.set` writes it and `Secrets` resolves from it. */
const memorySecrets = (values: Map<string, string>) =>
  Layer.succeed(Secrets, {
    resolve: (ref: string) => {
      const alias = ref.replace(/^secret:/u, '')
      const value = values.get(alias)
      return value === undefined
        ? Effect.fail(new SecretNotFound({ ref, variable: `NOTRECODE_SECRET_${alias}`, message: `${ref} is not set`, hint: `notre secrets set ${alias}` }))
        : Effect.succeed(Redacted.make(value))
    },
  })

const fixtures = (input: { readonly root: string; readonly secrets: Map<string, string> }) =>
  definePlugin({
    id: 'fixtures',
    version: '1',
    operations: [workspaceRoot, workspaceReadRoots, secretsSet],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({ name: 'test', run: () => Effect.succeed({ root: input.root }) }),
      contribute(workspaceReadRoots).impl({ name: 'test', run: () => Effect.succeed({ roots: [], home: null }) }),
      contribute(secretsSet).impl({
        name: 'memory',
        run: request =>
          Effect.sync(() => {
            const alias = request.alias ?? 'X'
            input.secrets.set(alias, Redacted.value(request.value))
            return { alias, reference: `secret:${alias}`, store: 'memory', location: 'memory' }
          }),
      }),
    ]),
  })

interface Setup {
  readonly kernel: KernelShape
  readonly printer: FakePrinter
  readonly root: string
  readonly secrets: Map<string, string>
  readonly ftp: Effect.Success<ReturnType<typeof fakeFtp>>
}

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-printers-' })
  const secrets = new Map<string, string>([['X1C_CODE', code]])
  const printer = yield* fakePrinter({ serial, code, report: x1cReport })
  const ftp = yield* fakeFtp({ code })
  const kernel = yield* makeKernel([
    fixtures({ root, secrets }),
    printersPlugin({
      // Every printer this test adds is the test printer, over plain TCP.
      link: { mqtt: () => NodeSocket.makeNet({ host: '127.0.0.1', port: printer.port }) },
      upload: { scheme: 'ftp', port: ftp.port },
      expose: false,
      reconnectMin: Duration.millis(400),
      reconnectMax: Duration.millis(800),
      answerTimeout: Duration.seconds(3),
    }),
  ]).pipe(Effect.provide(memorySecrets(secrets)))
  return { kernel, printer, root, secrets, ftp } satisfies Setup
})

/** The first status of a watch that satisfies `ok`: the printer's own reports drive it, so no sleep is needed. */
const until = (kernel: KernelShape, printerId: string, ok: (status: PrinterStatus) => boolean) =>
  kernel.stream(printersWatch, { printerId }).pipe(Stream.filter(ok), Stream.runHead, Effect.flatMap(Effect.fromOption), Effect.timeout(Duration.seconds(5)))

/** A refusal's reason and hint, whatever else the kernel could have answered (an unknown operation has neither). */
const reasonOf = (error: { readonly _tag: string }) => ('reason' in error && typeof error.reason === 'string' ? error.reason : String(error))
const hintOf = (error: { readonly _tag: string }) => ('hint' in error && typeof error.hint === 'string' ? error.hint : String(error))
const messageOf = (error: { readonly _tag: string }) => ('message' in error && typeof error.message === 'string' ? error.message : String(error))

const environment = Layer.mergeAll(NodeServices.layer, SqliteClient.layer({ filename: ':memory:' }))

const live = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.scoped, Effect.provide(environment))

describe('printers', () => {
  it.live('connects a configured printer and reports it live: temperatures and the four AMS trays, then a partial report', () =>
    live(
      Effect.gen(function* () {
        const { kernel, printer } = yield* setup
        assert.deepStrictEqual((yield* kernel.invoke(printersList, {})).printers, [], 'no printer, no session')
        const added = yield* kernel.invoke(printersAdd, {
          name: 'Atelier',
          model: 'X1C',
          host: '127.0.0.1',
          serial,
          accessCode: Redacted.make('secret:X1C_CODE'),
        })
        const connected = yield* until(kernel, added.id, status => status.printer.connection === 'connected' && status.reportedAt !== null)
        assert.strictEqual(connected.state, 'idle')
        assert.strictEqual(connected.temperatures.nozzle, 24.5)
        assert.deepStrictEqual(
          connected.ams[0]?.trays.map(tray => [tray.slot, tray.material, tray.colour]),
          [
            ['A1', 'PLA', '#F2754E'],
            ['A2', 'PETG', '#000000'],
            ['A3', 'PLA', '#FFFFFF'],
            ['A4', null, null],
          ],
        )
        assert.deepInclude(printer.requests[0], { pushing: { sequence_id: '0', command: 'pushall' } }, 'the session asks for the full state first')
        yield* printer.push({ nozzle_temper: 180.5, gcode_state: 'RUNNING', subtask_name: 'cube', mc_percent: 10 })
        const printing = yield* until(kernel, added.id, status => status.temperatures.nozzle === 180.5)
        assert.strictEqual(printing.state, 'printing')
        assert.deepInclude(printing.job, { name: 'cube', progress: 10 })
        assert.lengthOf(printing.ams[0]?.trays ?? [], 4, 'the partial report kept the trays')
        const listed = yield* kernel.invoke(printersList, {})
        assert.strictEqual(listed.printers[0]?.connection, 'connected')
        assert.notInclude(JSON.stringify(listed), code, 'the access code is never in an answer')
        assert.notInclude(JSON.stringify(printing), serial, 'nor the serial')
      }),
    ),
  )

  it.live('connects only when a printers call asks, and a first status waits for the printer’s first report', () =>
    live(
      Effect.gen(function* () {
        const { kernel, printer, root, secrets } = yield* setup
        const added = yield* kernel.invoke(printersAdd, {
          name: 'Atelier',
          model: 'X1C',
          host: '127.0.0.1',
          serial,
          accessCode: Redacted.make('secret:X1C_CODE'),
        })
        yield* until(kernel, added.id, status => status.reportedAt !== null)
        const before = printer.logins.accepted
        // A second process on the same database, as a `notre` command is: it loads the plugin, and connects to nothing.
        const second = yield* makeKernel([
          fixtures({ root, secrets }),
          printersPlugin({ link: { mqtt: () => NodeSocket.makeNet({ host: '127.0.0.1', port: printer.port }) }, expose: false }),
        ]).pipe(Effect.provide(memorySecrets(secrets)))
        assert.strictEqual(printer.logins.accepted, before, 'booting the plugin opened no session')
        const first = yield* second.invoke(printersStatus, { printerId: added.id })
        assert.strictEqual(printer.logins.accepted, before + 1, 'the first call connected')
        assert.isNotNull(first.reportedAt, 'and answered with the printer’s report, not an empty "connecting"')
        assert.strictEqual(first.temperatures.nozzle, 24.5)
      }),
    ),
  )

  it.live('parks a printer whose code is refused in error, without retrying, and reconnects one whose connection drops', () =>
    live(
      Effect.gen(function* () {
        const { kernel, printer, secrets } = yield* setup
        const added = yield* kernel.invoke(printersAdd, { name: 'Atelier', model: 'X1C', host: '127.0.0.1', serial, accessCode: Redacted.make('WRONG000') })
        assert.strictEqual(
          secrets.get(`PRINTER_${added.id.toUpperCase().replace(/-/gu, '_')}_ACCESS_CODE`),
          'WRONG000',
          'a pasted code went to the secret store',
        )
        const refused = yield* until(kernel, added.id, status => status.printer.connection === 'error')
        assert.match(refused.error ?? '', /access code is wrong/u)
        assert.strictEqual(printer.logins.refused, 1, 'a refused login is not retried')
        yield* kernel.invoke(printersUpdate, { printerId: added.id, accessCode: Redacted.make('secret:X1C_CODE') })
        yield* until(kernel, added.id, status => status.printer.connection === 'connected')
        yield* printer.drop
        yield* until(kernel, added.id, status => status.printer.connection === 'offline')
        const back = yield* until(kernel, added.id, status => status.printer.connection === 'connected')
        assert.isNull(back.error)
        assert.isAtLeast(printer.logins.accepted, 2, 'it logged in again after the drop')
      }),
    ),
  )

  it.live('prints only with confirm: a preview sends nothing, then the file is uploaded and started with its tray mapping', () =>
    live(
      Effect.gen(function* () {
        const { kernel, printer, root, ftp } = yield* setup
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const file = path.join(root, 'cube.gcode.3mf')
        yield* fs.writeFile(
          file,
          slicedFile({ printerModel: 'Bambu Lab X1 Carbon', filaments: [{ id: 1, type: 'PLA', color: '#FFFFFF', idx: 'GFA01', grams: 4 }] }),
        )
        const added = yield* kernel.invoke(printersAdd, {
          name: 'Atelier',
          model: 'X1C',
          host: '127.0.0.1',
          serial,
          accessCode: Redacted.make('secret:X1C_CODE'),
        })
        yield* until(kernel, added.id, status => status.printer.connection === 'connected' && status.reportedAt !== null)
        const preview = yield* kernel.invoke(printersPrint, { printerId: added.id, file, trays: [{ filament: 1, slot: 'A3' }] })
        assert.isFalse(preview.sent)
        assert.isTrue(preview.plan.ready, JSON.stringify(preview.plan.checks))
        assert.strictEqual(ftp.files.size, 0, 'a preview uploads nothing')
        const wrong = yield* kernel.invoke(printersPrint, { printerId: added.id, file, trays: [{ filament: 1, slot: 'A2' }], confirm: true })
        assert.isFalse(wrong.sent, 'a failed check sends nothing, confirm or not')
        assert.isFalse(printer.requests.some(request => JSON.stringify(request).includes('project_file')))
        const sent = yield* kernel.invoke(printersPrint, { printerId: added.id, file, trays: [{ filament: 1, slot: 'A3' }], confirm: true })
        assert.isTrue(sent.sent)
        assert.strictEqual(sent.remoteName, 'cube.gcode.3mf')
        assert.deepStrictEqual([...ftp.files.keys()], ['cube.gcode.3mf'])
        assert.strictEqual(ftp.files.get('cube.gcode.3mf')?.length, (yield* fs.readFile(file)).length, 'the whole file arrived')
        const started = printer.requests.find(request => JSON.stringify(request).includes('project_file'))
        assert.deepInclude(started?.['print'], {
          command: 'project_file',
          url: 'file:///sdcard/cube.gcode.3mf',
          ams_mapping: [2],
          use_ams: true,
          bed_leveling: true,
        })
        yield* until(kernel, added.id, status => status.state === 'preparing')
      }),
    ),
  )

  it.live('pauses and stops only with confirm, and refuses what the printer is not doing', () =>
    live(
      Effect.gen(function* () {
        const { kernel, printer } = yield* setup
        const added = yield* kernel.invoke(printersAdd, {
          name: 'Atelier',
          model: 'X1C',
          host: '127.0.0.1',
          serial,
          accessCode: Redacted.make('secret:X1C_CODE'),
        })
        yield* until(kernel, added.id, status => status.printer.connection === 'connected' && status.reportedAt !== null)
        const idle = yield* Effect.flip(kernel.invoke(printersControl, { printerId: added.id, action: 'pause' }))
        assert.strictEqual(reasonOf(idle), 'busy')
        assert.match(messageOf(idle), /nothing to pause/u)
        yield* printer.push({ gcode_state: 'RUNNING', subtask_name: 'cube' })
        yield* until(kernel, added.id, status => status.state === 'printing')
        const preview = yield* kernel.invoke(printersControl, { printerId: added.id, action: 'stop' })
        assert.isFalse(preview.sent)
        assert.isFalse(
          printer.requests.some(request => JSON.stringify(request).includes('"stop"')),
          'a preview sends nothing',
        )
        const paused = yield* kernel.invoke(printersControl, { printerId: added.id, action: 'pause', confirm: true })
        assert.deepInclude(paused, { sent: true, state: 'paused' })
        const stopped = yield* kernel.invoke(printersControl, { printerId: added.id, action: 'stop', confirm: true })
        assert.deepInclude(stopped, { sent: true, state: 'failed' })
      }),
    ),
  )

  it.live('refuses a bad model, address or serial and a second printer on the same address; remove previews first', () =>
    live(
      Effect.gen(function* () {
        const { kernel } = yield* setup
        const add = (input: { readonly model?: string; readonly host?: string; readonly serial?: string }) =>
          kernel.invoke(printersAdd, {
            name: 'A',
            model: input.model ?? 'X1C',
            host: input.host ?? '127.0.0.1',
            serial: input.serial ?? serial,
            accessCode: Redacted.make('secret:X1C_CODE'),
          })
        assert.match(hintOf(yield* Effect.flip(add({ model: 'Ender3' }))), /X1C, X1, X1E/u)
        assert.strictEqual(reasonOf(yield* Effect.flip(add({ host: 'not an address!' }))), 'invalid')
        assert.strictEqual(reasonOf(yield* Effect.flip(add({ serial: 'short' }))), 'invalid')
        const first = yield* add({})
        assert.strictEqual(reasonOf(yield* Effect.flip(add({}))), 'duplicate')
        const preview = yield* kernel.invoke(printersRemove, { printerId: first.id })
        assert.isFalse(preview.removed)
        assert.lengthOf((yield* kernel.invoke(printersList, {})).printers, 1, 'a preview removes nothing')
        const removed = yield* kernel.invoke(printersRemove, { printerId: first.id, confirm: true })
        assert.isTrue(removed.removed)
        assert.match(removed.hint, /notre secrets remove X1C_CODE --confirm/u)
        assert.lengthOf((yield* kernel.invoke(printersList, {})).printers, 0)
        const unknown = yield* Effect.flip(kernel.invoke(printersStatus, { printerId: first.id }))
        assert.strictEqual(reasonOf(unknown), 'unknown-printer')
      }),
    ),
  )
})
