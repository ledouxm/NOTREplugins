import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Clock, Deferred, Duration, Effect, FiberMap, Option, PubSub, Queue, Redacted, Stream } from 'effect'
import type * as Socket from 'effect/socket/Socket'
import { Catalog } from './catalog.ts'
import { type ConnectionState, PrinterRefused, type PrinterStatus, type PrinterSummary } from './contracts.ts'
import { MqttClient, type MqttSession } from './mqtt.ts'
import { BambuReport, type Report } from './report.ts'
import type { PrinterRow } from './store.ts'

/**
 * Every configured printer's live link: one MQTT session per printer in the plugin's scope, its reports merged into one
 * state, reconnected with a doubling backoff (5 s → 2 min) when the connection drops, and parked in `error` when the
 * printer refuses the login (a wrong code is not retried; changing the printer starts it again). A printer with no
 * configuration has no session, so a plugin with no printer opens no socket at all.
 *
 * The lifecycle is a loop with a `Schedule`-shaped delay, not an XState machine: it has one event (the connection
 * ended) and its state is a reported field, which Effect's scoped fibers and interruption already own (AGENTS.md:
 * Effect owns resources and concurrency, XState explicit multi-event lifecycles).
 */

/** Opens the socket a printer's MQTT session runs on: TLS on port 8883 for a real printer (`node.ts`), plain TCP in tests. */
export interface PrinterLink {
  readonly mqtt: (host: string) => Effect.Effect<Socket.Socket>
}

export interface FleetOptions {
  readonly link: PrinterLink
  readonly reconnectMin?: Duration.Input | undefined
  readonly reconnectMax?: Duration.Input | undefined
}

interface Live {
  row: PrinterRow
  connection: ConnectionState
  /** Why the printer is not connected, in words with the next step; null while connected. */
  problem: string | null
  report: Report
  reportedAt: number | null
  session: MqttSession | undefined
  serial: string | undefined
}

/** A report delta as it arrived, for a command waiting on the printer's answer. */
export interface Delta {
  readonly printerId: string
  readonly delta: Report
}

const resolveRef = (value: string) =>
  value.startsWith('secret:')
    ? Effect.flatMap(Effect.service(Secrets), secrets => secrets.resolve(value)).pipe(
        Effect.map(Option.some),
        Effect.catchTag('SecretNotFound', () => Effect.succeed(Option.none())),
      )
    : Effect.succeed(Option.some(Redacted.make(value)))

export const makeFleet = Effect.fn('printers fleet start')(function* (options: FleetOptions) {
  const live = new Map<string, Live>()
  const changes = yield* PubSub.sliding<string>(256)
  const deltas = yield* PubSub.sliding<Delta>(256)
  const sessions = yield* FiberMap.make<string>()
  const services = yield* Effect.context<Secrets>()
  const minDelay = Duration.fromInputUnsafe(options.reconnectMin ?? Duration.seconds(5))
  const maxDelay = Duration.fromInputUnsafe(options.reconnectMax ?? Duration.minutes(2))

  const changed = (id: string) => PubSub.publish(changes, id).pipe(Effect.asVoid)
  const set = (entry: Live, patch: Partial<Live>) =>
    Effect.suspend(() => {
      Object.assign(entry, patch)
      return changed(entry.row.id)
    })

  /** One connection, from open to close: subscribes, asks for the full report, merges every report until it drops. */
  const connectOnce = (entry: Live, code: Redacted.Redacted<string>, serial: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* options.link.mqtt(entry.row.host)
        const session = yield* MqttClient.session({ socket, clientId: yield* MqttClient.clientId, username: 'bblp', password: Redacted.value(code) })
        yield* session.subscribe(`device/${serial}/report`)
        yield* session.publish(`device/${serial}/request`, BambuReport.pushAll)
        yield* set(entry, { connection: 'connected', problem: null, session })
        const reports = Effect.gen(function* () {
          for (;;) {
            const message = yield* Queue.take(session.messages)
            if (message.topic !== `device/${serial}/report`) continue
            const delta = BambuReport.parse(message.payload)
            if (delta === undefined) continue
            const now = yield* Clock.currentTimeMillis
            entry.report = BambuReport.merge(entry.report, delta)
            entry.reportedAt = now
            yield* PubSub.publish(deltas, { printerId: entry.row.id, delta })
            yield* changed(entry.row.id)
          }
        })
        yield* Effect.forkScoped(reports)
        return yield* Deferred.await(session.closed)
      }).pipe(Effect.withSpan('printer connect', { attributes: { printer: entry.row.id, model: entry.row.model } })),
    ).pipe(Effect.ensuring(Effect.sync(() => (entry.session = undefined))))

  /** The printer's whole life while configured: resolve its secrets, connect, and reconnect with backoff. */
  const run = (entry: Live) =>
    Effect.gen(function* () {
      const code = yield* resolveRef(entry.row.access_code)
      const serial = yield* resolveRef(entry.row.serial)
      if (Option.isNone(code) || Option.isNone(serial)) {
        const missing = Option.isNone(code) ? entry.row.access_code : entry.row.serial
        const alias = missing.slice('secret:'.length)
        yield* set(entry, {
          connection: 'error',
          problem: `${missing} is not set in the secret store, so ${entry.row.name} cannot connect. Store it with \`notre secrets set ${alias}\` or give the printer its code again with \`notre printers update ${entry.row.id} --access-code …\`.`,
        })
        return yield* Effect.never
      }
      entry.serial = Redacted.value(serial.value)
      let delay = minDelay
      for (;;) {
        yield* set(entry, { connection: 'connecting' })
        const outcome = yield* Effect.result(connectOnce(entry, code.value, Redacted.value(serial.value)))
        if (outcome._tag === 'Failure' && outcome.failure._tag === 'MqttRefused') {
          yield* set(entry, {
            connection: 'error',
            problem: `${entry.row.name} refused the login: ${outcome.failure.message}. Check the access code on the printer (Settings › Network, LAN only), then \`notre printers update ${entry.row.id} --access-code …\`.`,
          })
          return yield* Effect.never
        }
        const reason = outcome._tag === 'Failure' ? outcome.failure.message : outcome.success.message
        yield* set(entry, {
          connection: 'offline',
          problem: `Cannot reach ${entry.row.name} at ${entry.row.host} (${reason}); retrying in ${Math.round(Duration.toSeconds(delay))} s. Check the printer is on and its address is current.`,
        })
        yield* Effect.sleep(delay)
        delay = Duration.min(Duration.times(delay, 2), maxDelay)
      }
    }).pipe(Effect.provideContext(services))

  const start = (row: PrinterRow) =>
    Effect.gen(function* () {
      const previous = live.get(row.id)
      const entry: Live = {
        row,
        connection: 'connecting',
        problem: null,
        report: previous !== undefined && previous.row.host === row.host && previous.row.serial === row.serial ? previous.report : {},
        reportedAt: previous?.reportedAt ?? null,
        session: undefined,
        serial: undefined,
      }
      live.set(row.id, entry)
      yield* FiberMap.run(sessions, row.id, run(entry))
      yield* changed(row.id)
    })

  const stop = (id: string) =>
    Effect.gen(function* () {
      yield* FiberMap.remove(sessions, id)
      live.delete(id)
      yield* changed(id)
    })

  const summaryOf = (entry: Live): PrinterSummary => ({
    id: entry.row.id,
    name: entry.row.name,
    provider: entry.row.provider,
    model: entry.row.model,
    host: entry.row.host,
    machinePreset: Catalog.machinePreset(entry.row.model),
    camera: Catalog.camera(entry.row.model),
    connection: entry.connection,
  })

  const statusOf = (entry: Live, known: ReadonlySet<string> | undefined): PrinterStatus => {
    const summary = BambuReport.summarize(entry.report, filamentId => Catalog.presetFor({ filamentId, model: entry.row.model, known }))
    const connected = entry.connection === 'connected'
    return {
      printer: summaryOf(entry),
      state: connected ? summary.state : entry.reportedAt === null ? 'unknown' : 'offline',
      job: summary.job,
      temperatures: summary.temperatures,
      // The contract has one error line: the printer's own error, else why it is not connected.
      error: summary.error ?? entry.problem,
      ams: summary.ams,
      external: summary.external,
      reportedAt: entry.reportedAt,
    }
  }

  const unknown = (printerId: string) =>
    new PrinterRefused({
      reason: 'unknown-printer',
      message: `no printer has the id ${printerId}`,
      hint: 'List the printers with `notre printers list`, or add one with `notre printers add`.',
    })

  const require = (printerId: string) =>
    Effect.suspend(() => {
      const entry = live.get(printerId)
      return entry === undefined ? Effect.fail(unknown(printerId)) : Effect.succeed(entry)
    })

  /** Sends one request on the printer's session; refused when it is not connected. */
  const publish = (printerId: string, payload: string) =>
    Effect.gen(function* () {
      const entry = yield* require(printerId)
      const session = entry.session
      if (session === undefined || entry.serial === undefined || entry.connection !== 'connected')
        return yield* new PrinterRefused({
          reason: 'offline',
          message: `${entry.row.name} is not connected (${entry.connection}); nothing was sent`,
          hint: entry.problem ?? 'Check the printer is on and on the LAN, then retry.',
        })
      yield* session.publish(`device/${entry.serial}/request`, payload).pipe(
        Effect.mapError(
          error =>
            new PrinterRefused({
              reason: 'offline',
              message: `the connection to ${entry.row.name} dropped: ${error.message}`,
              hint: 'Retry once the printer reconnects.',
            }),
        ),
      )
    })

  /**
   * Publishes `payload` and waits for the first report delta `answered` recognises, up to `timeout`: `None` when the
   * printer said nothing in time. Subscribed before the publish, so a fast answer is never missed.
   */
  const request = <A>(input: {
    readonly printerId: string
    readonly payload: string
    readonly answered: (delta: Report) => Option.Option<A>
    readonly timeout: Duration.Input
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(deltas)
        yield* publish(input.printerId, input.payload)
        const waiting = Effect.gen(function* () {
          for (;;) {
            const next = yield* PubSub.take(subscription)
            if (next.printerId !== input.printerId) continue
            const found = input.answered(next.delta)
            if (Option.isSome(found)) return found.value
          }
        })
        return yield* waiting.pipe(Effect.timeoutOption(input.timeout))
      }),
    )

  /** Asks a connected printer to resend its whole state (rate-limited by the caller). */
  const pushAll = (printerId: string) => publish(printerId, BambuReport.pushAll)

  /** The printer's status each time it changes, starting with the current one. */
  const watch = (printerId: string, known: ReadonlySet<string> | undefined): Stream.Stream<PrinterStatus, PrinterRefused> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the first read: a change between the two is never lost.
        const subscription = yield* PubSub.subscribe(changes)
        const first = yield* require(printerId)
        const later = Stream.fromSubscription(subscription).pipe(
          Stream.filter(id => id === printerId),
          Stream.debounce(Duration.millis(150)),
          Stream.mapEffect(() => require(printerId)),
          Stream.map(entry => statusOf(entry, known)),
        )
        return Stream.concat(Stream.make(statusOf(first, known)), later)
      }),
    )

  return {
    start,
    stop,
    require,
    summaries: Effect.sync(() => [...live.values()].map(summaryOf)),
    status: (printerId: string, known: ReadonlySet<string> | undefined) => Effect.map(require(printerId), entry => statusOf(entry, known)),
    watch,
    publish,
    request,
    pushAll,
    /** The secrets a camera or an upload needs, resolved now; never kept beyond the call. */
    credentials: (printerId: string) =>
      Effect.gen(function* () {
        const entry = yield* require(printerId)
        const code = yield* resolveRef(entry.row.access_code).pipe(Effect.provideContext(services))
        if (Option.isNone(code))
          return yield* new PrinterRefused({
            reason: 'offline',
            message: `${entry.row.access_code} is not set in the secret store`,
            hint: `Give ${entry.row.name} its access code again: \`notre printers update ${entry.row.id} --access-code …\`.`,
          })
        return { host: entry.row.host, accessCode: code.value, row: entry.row }
      }),
  } as const
})
