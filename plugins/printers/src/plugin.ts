import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { contributeHttpStream, type HttpStream, httpStreamPrefix } from '@notrecode/runtime-contracts/http-streams'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { makeResolver } from '@notrecode/tools-core/workspace'
import { Clock, Duration, Effect, FileSystem, Option, Path, Redacted, Schema, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { Camera, type CameraSettings, type CameraSource, cameraDefaults } from './camera.ts'
import { BambuModel, Catalog } from './catalog.ts'
import {
  cameraContentType,
  type PrintOutcome,
  PrinterConfigRefused,
  PrinterRefused,
  type PrinterStatus,
  printersAdd,
  printersCamera,
  printersCameraStream,
  printersControl,
  printersList,
  printersPrint,
  printersRemove,
  printersStatus,
  printersUpdate,
  printersWatch,
} from './contracts.ts'
import { type PrinterLink, makeFleet } from './fleet.ts'
import { Ftps, type UploadEndpoint } from './ftps.ts'
import { SlicedFiles } from './gcode3mf.ts'
import { PrintPlanner } from './plan.ts'
import { exposures } from './exposures.ts'
import { BambuReport } from './report.ts'
import { makeStore, migrations, type PrinterRow } from './store.ts'
import { printersPanel, openPrintersCommand } from './ui-metadata.ts'

export interface PrintersPluginOptions {
  /** How a printer's MQTT socket opens: `bambuLink` (`node.ts`, TLS 8883) on a server; plain TCP in tests. */
  readonly link: PrinterLink
  /** The plugin's folder, whose built `ui/` (the panel island) it serves through `ui.module`; tests leave it out. */
  readonly uiRoot?: string | undefined
  /** Mark the operations exposed with `exposeTools` (needs the mcp plugin). Default true. */
  readonly expose?: boolean | undefined
  /** The `ffmpeg` the camera runs; default `ffmpeg` on the server's PATH. */
  readonly ffmpeg?: string | undefined
  /** The `curl` a print uploads with; default `curl` on the PATH. */
  readonly curl?: string | undefined
  /** Tests: where the upload goes (plain FTP to a test printer) instead of implicit FTPS on 990. */
  readonly upload?: UploadEndpoint | undefined
  /** Tests: the picture a camera stream transcodes instead of the printer's RTSPS. */
  readonly cameraSource?: ((printer: { readonly host: string; readonly accessCode: Redacted.Redacted<string> }) => CameraSource) | undefined
  /** Observes each camera transcoder's process id when it starts: tests prove the process ends with its viewer. */
  readonly cameraStarted?: ((pid: number) => Effect.Effect<void>) | undefined
  readonly reconnectMin?: Duration.Input | undefined
  readonly reconnectMax?: Duration.Input | undefined
  /** How long a print or a control waits for the printer's answer. Default 20 s. */
  readonly answerTimeout?: Duration.Input | undefined
  /** How long a camera link stays valid before it is opened. Default 60 s. */
  readonly cameraLinkTtl?: Duration.Input | undefined
}

/**
 * The camera's picture on the web app's origin (`GET /plugins/printers/camera/<printerId>?token=…&format=mp4|mjpeg`): an
 * `<video src>` or `<img src>` in the panel. The token `printers.camera` hands out is the credential the stream checks.
 */
const cameraHttpStream = {
  plugin: 'printers',
  path: 'camera',
  operation: printersCameraStream.id,
  authorization: 'plugin-link',
  description: 'A printer’s live camera, as printers.camera linked it.',
  param: 'printerId',
  query: ['token'],
  contentType: { default: cameraContentType.mp4, by: 'format', values: cameraContentType },
  statuses: { 'PrinterRefused.check-failed': 403, 'PrinterRefused.unknown-printer': 404, PrinterRefused: 502 },
} satisfies HttpStream

/** A camera that has not sent its first bytes in 30 s never will (LAN liveview off): refuse with why, not a hung link. */
const firstBytesWithin = <A, E, R>(stream: Stream.Stream<A, E, R>, refusal: PrinterRefused) =>
  Stream.scoped(
    Stream.unwrap(
      Stream.peel(stream, Sink.head()).pipe(
        Effect.timeoutOrElse({ duration: Duration.seconds(30), orElse: () => Effect.fail(refusal) }),
        Effect.map(([first, rest]) => Option.match(first, { onNone: () => rest, onSome: chunk => Stream.concat(Stream.make(chunk), rest) })),
      ),
    ),
  )

/** A resolver refusal's own words: why the path is out of reach, and its hint. */
const messageOf = (error: { readonly _tag: string }) =>
  ['message' in error && typeof error.message === 'string' ? error.message : error._tag, 'hint' in error && typeof error.hint === 'string' ? error.hint : '']
    .filter(part => part !== '')
    .join('. ')

const SetupFilaments = Schema.Struct({ filaments: Schema.Array(Schema.Struct({ name: Schema.String })) })
const StoredSecret = Schema.Struct({ reference: Schema.String })

/** States a control applies to, and the states that prove it took effect (a stopped job reports FAILED or IDLE). */
const controlFrom = { pause: ['RUNNING', 'PREPARE'], resume: ['PAUSE'], stop: ['RUNNING', 'PAUSE', 'PREPARE', 'SLICING'] } as const
const controlDone = { pause: ['PAUSE'], resume: ['RUNNING'], stop: ['FAILED', 'IDLE', 'FINISH'] } as const
const controlVerb = { pause: 'pause', resume: 'resume', stop: 'stop (cancel)' } as const

const hostPattern = /^(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+$|^\[?[0-9A-Fa-f:]+\]?$/u
const serialPattern = /^[0-9A-Z]{8,20}$/u

/**
 * 3D printers on the LAN, Bambu Lab first: their live state (one MQTT session each, opened only for a configured
 * printer), their AMS, the live camera transcoded on this server, and printing a sliced `.gcode.3mf` after checks the
 * caller sees first. Its public contract is `contracts.ts`; print3d's Print… dialog reaches it only through operations.
 */
export const printersPlugin = (options: PrintersPluginOptions) =>
  definePlugin({
    id: 'printers',
    version: '0.1.0',
    operations: [
      printersList,
      printersStatus,
      printersPrint,
      printersAdd,
      printersUpdate,
      printersRemove,
      printersControl,
      printersCamera,
      printersCameraStream,
      printersWatch,
    ],
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'printers', migrations })
      const store = yield* makeStore
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const resolve = yield* makeResolver
      const fleet = yield* makeFleet({ link: options.link, reconnectMin: options.reconnectMin, reconnectMax: options.reconnectMax })
      // Sessions start with the first printers call in this process, not at boot: a `notre` command that never asks a
      // printer anything never connects to one, and the server connects once something (the panel, an agent) asks.
      let started = false
      const ensureStarted = Effect.suspend(() => {
        if (started) return Effect.void
        started = true
        return Effect.flatMap(store.all, rows => Effect.forEach(rows, row => fleet.start(row), { discard: true })).pipe(Effect.orDie)
      })
      /** A printer still connecting has said nothing yet: wait for its first report (or its refusal) a few seconds. */
      const firstReport = (printerId: string, known: ReadonlySet<string> | undefined) =>
        fleet.watch(printerId, known).pipe(
          Stream.filter(status => status.reportedAt !== null || (status.printer.connection !== 'connecting' && status.printer.connection !== 'connected')),
          Stream.runHead,
          Effect.timeoutOption(Duration.seconds(8)),
          Effect.flatMap(found => (Option.isSome(found) && Option.isSome(found.value) ? Effect.succeed(found.value.value) : fleet.status(printerId, known))),
        )
      /** The printer's status now, after its first report when it is still connecting (a fresh process asks at once). */
      const current = (printerId: string, known: ReadonlySet<string> | undefined) =>
        Effect.flatMap(fleet.status(printerId, known), now =>
          now.reportedAt === null && now.printer.connection === 'connecting' ? firstReport(printerId, known) : Effect.succeed(now),
        )
      const answerTimeout = options.answerTimeout ?? Duration.seconds(20)
      const cameraTtl = Duration.toMillis(Duration.fromInputUnsafe(options.cameraLinkTtl ?? Duration.seconds(60)))
      const lastPushAll = new Map<string, number>()
      const sending = new Set<string>()
      const cameraLinks = new Map<string, { readonly printerId: string; readonly settings: CameraSettings; readonly expiresAt: number }>()
      let presets: { readonly at: number; readonly names: ReadonlySet<string> | undefined } | undefined

      /** The filament preset names the installed slicer ships, through print3d's own read; unknown while print3d is off. */
      const knownPresets = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (presets !== undefined && now - presets.at < 300_000) return presets.names
        const kernel = yield* Kernel
        const read = yield* kernel.invokeEncoded('print3d.setup', {}).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SetupFilaments)),
          Effect.map(setup => (setup.filaments.length === 0 ? undefined : new Set(setup.filaments.map(entry => entry.name)))),
          Effect.orElseSucceed(() => undefined),
        )
        presets = { at: now, names: read }
        return read
      })

      const configRefused = (reason: PrinterConfigRefused['reason'], message: string, hint: string) => new PrinterConfigRefused({ reason, message, hint })

      const validated = (input: { readonly name: string; readonly model: string; readonly host: string; readonly serial: string }) =>
        Effect.gen(function* () {
          if (!Schema.is(BambuModel)(input.model))
            return yield* configRefused('invalid', `${input.model} is not a printer model this plugin knows`, `Use one of ${Catalog.models.join(', ')}.`)
          const host = input.host.trim()
          if (!hostPattern.test(host))
            return yield* configRefused(
              'invalid',
              `${input.host} is not a network address`,
              'Use the address the printer’s screen shows under Settings › Network, e.g. 192.168.1.50.',
            )
          const serial = input.serial.trim()
          if (!serial.startsWith('secret:') && !serialPattern.test(serial.toUpperCase()))
            return yield* configRefused(
              'invalid',
              'the serial number is 8–20 letters and digits',
              'Read it on the printer’s screen (Settings › Device) or the label on its back.',
            )
          return { name: input.name.trim(), model: input.model, host, serial: serial.startsWith('secret:') ? serial : serial.toUpperCase() }
        })

      /** The access code as a reference: kept when it already is one, else stored through `secrets.set`. */
      const codeReference = (printerId: string, code: Redacted.Redacted<string>) =>
        Effect.gen(function* () {
          const value = Redacted.value(code).trim()
          if (value.startsWith('secret:')) return value
          if (value === '')
            return yield* configRefused('invalid', 'the access code is empty', 'Read it on the printer’s screen: Settings › Network (LAN only).')
          const kernel = yield* Kernel
          const stored = yield* kernel
            .invokeEncoded('secrets.set', { value, alias: `PRINTER_${printerId.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}_ACCESS_CODE`, replace: true })
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(StoredSecret)),
              Effect.mapError(() =>
                configRefused(
                  'secret-store',
                  'the access code could not be stored in the secret store',
                  'Run `notre doctor` to check the secret stores, or store it yourself with `notre secrets set` and pass `secret:ALIAS`.',
                ),
              ),
            )
          return stored.reference
        })

      const duplicateOf = (host: string, except: string | undefined) =>
        Effect.map(fleet.summaries, all => all.find(printer => printer.host === host && printer.id !== except))

      const rowOf = (printerId: string) =>
        Effect.flatMap(store.all, rows =>
          Option.match(Option.fromNullishOr(rows.find(row => row.id === printerId)), {
            onNone: () => Effect.fail(configRefused('unknown-printer', `no printer has the id ${printerId}`, 'List the printers with `notre printers list`.')),
            onSome: Effect.succeed,
          }),
        )

      const summaryOf = (printerId: string) =>
        Effect.map(fleet.require(printerId), () => undefined).pipe(
          Effect.andThen(fleet.summaries),
          Effect.map(all => all.find(each => each.id === printerId)),
        )

      const add = Effect.fn('printers add')(function* (input: typeof printersAdd.input.Type) {
        yield* ensureStarted
        const checked = yield* validated(input)
        const duplicate = yield* duplicateOf(checked.host, undefined)
        if (duplicate !== undefined)
          return yield* configRefused(
            'duplicate',
            `${duplicate.name} already uses ${checked.host}`,
            `Change that printer instead: \`notre printers update ${duplicate.id} …\`.`,
          )
        const id = `p-${crypto.randomUUID().slice(0, 8)}`
        const accessCode = yield* codeReference(id, input.accessCode)
        const now = yield* Clock.currentTimeMillis
        const row: PrinterRow = { id, provider: 'bambu', ...checked, access_code: accessCode, created_at: now, updated_at: now }
        yield* store.insert(row)
        yield* fleet.start(row)
        const summary = yield* summaryOf(id).pipe(Effect.orDie)
        if (summary === undefined) return yield* Effect.die('the printer just added is not in the fleet')
        return summary
      })

      const update = Effect.fn('printers update')(function* (input: typeof printersUpdate.input.Type) {
        yield* ensureStarted
        const current = yield* rowOf(input.printerId)
        const checked = yield* validated({
          name: input.name ?? current.name,
          model: input.model ?? current.model,
          host: input.host ?? current.host,
          serial: input.serial ?? current.serial,
        })
        const duplicate = yield* duplicateOf(checked.host, current.id)
        if (duplicate !== undefined)
          return yield* configRefused(
            'duplicate',
            `${duplicate.name} already uses ${checked.host}`,
            `Change that printer instead: \`notre printers update ${duplicate.id} …\`.`,
          )
        const accessCode = input.accessCode === undefined ? current.access_code : yield* codeReference(current.id, input.accessCode)
        const row: PrinterRow = { ...current, ...checked, access_code: accessCode, updated_at: yield* Clock.currentTimeMillis }
        yield* store.update(row)
        yield* fleet.start(row)
        const summary = yield* summaryOf(row.id).pipe(Effect.orDie)
        if (summary === undefined) return yield* Effect.die('the printer just updated is not in the fleet')
        return summary
      })

      const remove = Effect.fn('printers remove')(function* (input: typeof printersRemove.input.Type) {
        yield* ensureStarted
        const current = yield* rowOf(input.printerId)
        const summary = (yield* summaryOf(current.id).pipe(Effect.orElseSucceed(() => undefined))) ?? {
          id: current.id,
          name: current.name,
          provider: current.provider,
          model: current.model,
          host: current.host,
          machinePreset: Catalog.machinePreset(current.model),
          camera: Catalog.camera(current.model),
          connection: 'offline' as const,
        }
        const alias = current.access_code.slice('secret:'.length)
        if (input.confirm !== true)
          return {
            removed: false,
            printer: summary,
            hint: `Nothing was removed. Run it again with confirm: true (\`notre printers remove ${current.id} --confirm\`) to forget ${current.name}.`,
          }
        yield* store.remove(current.id)
        yield* fleet.stop(current.id)
        return {
          removed: true,
          printer: summary,
          hint: `${current.name} is forgotten. Its access code stays stored as ${current.access_code}; \`notre secrets remove ${alias} --confirm\` deletes it.`,
        }
      })

      const status = Effect.fn('printers status')(function* (input: typeof printersStatus.input.Type) {
        yield* ensureStarted
        if (input.refresh === true) {
          const now = yield* Clock.currentTimeMillis
          // Rate-limited: a printer that is asked for its whole state every second spends its own CPU answering.
          if (now - (lastPushAll.get(input.printerId) ?? 0) > 10_000) {
            lastPushAll.set(input.printerId, now)
            yield* Effect.ignore(fleet.pushAll(input.printerId))
          }
        }
        return yield* current(input.printerId, yield* knownPresets)
      })

      const control = Effect.fn('printers control')(function* (input: typeof printersControl.input.Type) {
        yield* ensureStarted
        const now = yield* current(input.printerId, undefined)
        const entry = yield* fleet.require(input.printerId)
        const raw = BambuReport.gcodeStateOf(entry.report)
        const allowed: ReadonlyArray<string> = controlFrom[input.action]
        if (now.printer.connection !== 'connected')
          return yield* new PrinterRefused({
            reason: 'offline',
            message: `${now.printer.name} is not connected; nothing was sent`,
            hint: now.error ?? 'Check the printer is on, then retry.',
          })
        if (raw === null || !allowed.includes(raw))
          return yield* new PrinterRefused({
            reason: 'busy',
            message: `${now.printer.name} is ${now.state}, so there is nothing to ${controlVerb[input.action]}`,
            hint: 'Read its state with `notre printers status`, then retry.',
          })
        if (input.confirm !== true)
          return {
            sent: false,
            action: input.action,
            state: now.state,
            message: `Would ${controlVerb[input.action]} the job on ${now.printer.name}. Run it again with confirm: true to send it.`,
          }
        const sequenceId = String((yield* Clock.currentTimeMillis) % 1_000_000_000)
        const done: ReadonlyArray<string> = controlDone[input.action]
        const answer = yield* fleet.request({
          printerId: input.printerId,
          payload: JSON.stringify({ print: { sequence_id: sequenceId, command: input.action, param: '' } }),
          timeout: answerTimeout,
          answered: delta => {
            if (delta['command'] === input.action && String(delta['sequence_id'] ?? sequenceId) === sequenceId) {
              const result = String(delta['result'] ?? '').toLowerCase()
              if (result === 'fail' || result === 'failed') return Option.some({ ok: false, reason: String(delta['reason'] ?? 'no reason given') })
            }
            const next = typeof delta['gcode_state'] === 'string' ? delta['gcode_state'] : undefined
            return next !== undefined && done.includes(next) ? Option.some({ ok: true, reason: next }) : Option.none()
          },
        })
        const after = yield* fleet.status(input.printerId, undefined)
        if (Option.isNone(answer))
          return {
            sent: true,
            action: input.action,
            state: after.state,
            message: `Sent; ${after.printer.name} did not confirm within ${Duration.format(Duration.fromInputUnsafe(answerTimeout))}. Check its screen.`,
          }
        if (!answer.value.ok)
          return yield* new PrinterRefused({
            reason: 'busy',
            message: `${after.printer.name} refused to ${controlVerb[input.action]} (${answer.value.reason})`,
            hint: 'Use the printer’s screen instead.',
          })
        return { sent: true, action: input.action, state: after.state, message: `${after.printer.name} is ${after.state}.` }
      })

      const readSliced = (absolute: string) =>
        fs.readFile(absolute).pipe(
          Effect.mapError(() => ({ ok: false as const, reason: `${absolute} cannot be read` })),
          Effect.flatMap(bytes => SlicedFiles.read(bytes).pipe(Effect.mapError(error => ({ ok: false as const, reason: `${error.message}; ${error.hint}` })))),
          Effect.map(file => ({ ok: true as const, file })),
          Effect.catch(failed => Effect.succeed(failed)),
        )

      const print = Effect.fn('printers print')(function* (input: typeof printersPrint.input.Type): Effect.fn.Return<PrintOutcome, PrinterRefused, Kernel> {
        yield* ensureStarted
        const now: PrinterStatus = yield* current(input.printerId, undefined)
        const located = yield* resolve(input.file, 'read').pipe(Effect.result)
        const absolute = located._tag === 'Success' ? located.success.absolute : input.file
        const sliced =
          located._tag === 'Failure'
            ? { ok: false as const, reason: `${input.file} cannot be read here (${messageOf(located.failure)})` }
            : yield* readSliced(absolute)
        const plan = PrintPlanner.plan({
          status: now,
          file: absolute,
          sliced,
          plate: input.plate ?? 1,
          trays: input.trays,
          bedLeveling: input.bedLeveling ?? true,
          flowCalibration: input.flowCalibration ?? false,
          timelapse: input.timelapse ?? false,
        })
        yield* Effect.annotateCurrentSpan({ printer: input.printerId, ready: plan.ready, filaments: plan.filaments.length, confirm: input.confirm === true })
        if (input.confirm !== true || !plan.ready) return { sent: false, plan, remoteName: null }
        if (sending.has(input.printerId))
          return yield* new PrinterRefused({
            reason: 'busy',
            message: `a print is already being sent to ${now.printer.name}`,
            hint: 'Wait for it to start, then check `notre printers status`.',
          })
        sending.add(input.printerId)
        return yield* Effect.gen(function* () {
          const credentials = yield* fleet.credentials(input.printerId)
          const remoteName = PrintPlanner.remoteName(absolute)
          yield* Ftps.upload({
            spawner,
            curl: options.curl ?? 'curl',
            host: credentials.host,
            accessCode: credentials.accessCode,
            file: absolute,
            remoteName,
            endpoint: options.upload,
          }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, paths))
          const sequenceId = String((yield* Clock.currentTimeMillis) % 1_000_000_000)
          const answer = yield* fleet.request({
            printerId: input.printerId,
            payload: PrintPlanner.projectFile({ plan, remoteName, sequenceId }),
            timeout: answerTimeout,
            answered: delta => {
              if (delta['command'] === 'project_file' && String(delta['sequence_id'] ?? sequenceId) === sequenceId) {
                const result = String(delta['result'] ?? '').toLowerCase()
                if (result === 'fail' || result === 'failed') return Option.some({ ok: false, reason: String(delta['reason'] ?? 'no reason given') })
                if (result === 'success') return Option.some({ ok: true, reason: 'accepted' })
              }
              const next = typeof delta['gcode_state'] === 'string' ? delta['gcode_state'] : undefined
              return next === 'PREPARE' || next === 'RUNNING' || next === 'SLICING' ? Option.some({ ok: true, reason: next }) : Option.none()
            },
          })
          if (Option.isSome(answer) && !answer.value.ok)
            return yield* new PrinterRefused({
              reason: 'check-failed',
              message: `${now.printer.name} refused the job (${answer.value.reason}); the file is on its storage as ${remoteName}`,
              hint: 'If its firmware has Authorization Control, turn on Developer Mode next to LAN-only mode on the printer, then print again.',
            })
          yield* Effect.ignore(fleet.pushAll(input.printerId))
          return { sent: true, plan, remoteName }
        }).pipe(Effect.ensuring(Effect.sync(() => sending.delete(input.printerId))))
      })

      const camera = Effect.fn('printers camera link')(function* (input: typeof printersCamera.input.Type) {
        yield* ensureStarted
        const now = yield* fleet.status(input.printerId, undefined)
        if (!now.printer.camera)
          return yield* new PrinterRefused({
            reason: 'unsupported',
            message: `the ${Catalog.label(now.printer.model)} camera uses Bambu's own JPEG stream, which this plugin does not read yet`,
            hint: 'Watch it in Bambu Handy or Bambu Studio; the X1 family streams here.',
          })
        const at = yield* Clock.currentTimeMillis
        for (const [token, link] of cameraLinks) if (link.expiresAt < at) cameraLinks.delete(token)
        const settings: CameraSettings = {
          fps: input.fps ?? cameraDefaults.fps,
          bitrate: input.bitrate ?? cameraDefaults.bitrate,
          width: input.width ?? cameraDefaults.width,
          format: input.format ?? cameraDefaults.format,
        }
        const token = crypto.randomUUID()
        const expiresAt = at + cameraTtl
        cameraLinks.set(token, { printerId: input.printerId, settings, expiresAt })
        return {
          url: `${httpStreamPrefix}printers/camera/${encodeURIComponent(input.printerId)}?token=${token}`,
          ...settings,
          expiresAt,
        }
      })

      const cameraStream = (input: typeof printersCameraStream.input.Type) =>
        Effect.gen(function* () {
          yield* ensureStarted
          const at = yield* Clock.currentTimeMillis
          const link = cameraLinks.get(input.token)
          if (link === undefined || link.expiresAt < at || link.printerId !== input.printerId)
            return yield* new PrinterRefused({
              reason: 'check-failed',
              message: 'the camera link expired or is for another printer',
              hint: 'Ask printers.camera for a fresh link.',
            })
          const credentials = yield* fleet.credentials(input.printerId)
          const source: CameraSource =
            options.cameraSource?.({ host: credentials.host, accessCode: credentials.accessCode }) ??
            ({ _tag: 'Rtsps', host: credentials.host, accessCode: credentials.accessCode } as const)
          return firstBytesWithin(
            Camera.stream({ spawner, ffmpeg: options.ffmpeg ?? 'ffmpeg', source, settings: link.settings, onStart: options.cameraStarted }),
            new PrinterRefused({ reason: 'offline', message: 'the camera sent nothing within 30 s', hint: 'Turn on "LAN Only Liveview" on the printer, then reopen the camera.' }),
          )
        })

      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'printers', root: options.uiRoot })]
      return [
        ...ui,
        contributeUi({ plugin: 'printers', entries: [printersPanel, openPrintersCommand] }),
        contributeHttpStream({ plugin: 'printers', entries: [cameraHttpStream] }),
        contribute(printersList).impl({
          name: 'bambu',
          strength: 'default',
          run: () =>
            Effect.andThen(
              ensureStarted,
              Effect.map(fleet.summaries, printers => ({ printers })),
            ),
        }),
        contribute(printersStatus).impl({ name: 'bambu', strength: 'default', run: status }),
        contribute(printersAdd).impl({ name: 'bambu', strength: 'default', run: add }),
        contribute(printersUpdate).impl({ name: 'bambu', strength: 'default', run: update }),
        contribute(printersRemove).impl({ name: 'bambu', strength: 'default', run: remove }),
        contribute(printersControl).impl({ name: 'bambu', strength: 'default', run: control }),
        contribute(printersPrint).impl({ name: 'bambu', strength: 'default', run: print }),
        contribute(printersCamera).impl({ name: 'bambu', strength: 'default', run: camera }),
        contribute(printersCameraStream).impl({ name: 'bambu', strength: 'default', run: input => Stream.unwrap(cameraStream(input)) }),
        contribute(printersWatch).impl({
          name: 'bambu',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.andThen(
                ensureStarted,
                Effect.map(knownPresets, known => fleet.watch(input.printerId, known)),
              ),
            ),
        }),
        ...(options.expose === false ? [] : [whenLoaded(exposeTools({ name: 'printers', entries: exposures }))]),
      ]
    }),
  })
