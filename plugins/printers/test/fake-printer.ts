import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { Deferred, Effect, Schema } from 'effect'
import { CloseEvent } from 'effect/socket/Socket'
import { FrameReader, Mqtt } from '../src/mqtt.ts'
import type { Report } from '../src/report.ts'

/**
 * A test printer: a real MQTT 3.1.1 broker on a loopback TCP port that answers like a Bambu Lab printer in LAN mode
 * (login `bblp` + access code, `device/<serial>/report` and `/request`), and a real FTP server that stores what is
 * uploaded. Not a mock: the plugin's own codec, session and curl talk to them over sockets.
 */

type Json = { readonly [key: string]: typeof Schema.Json.Type }

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

const portOf = (address: { readonly _tag: string }) => ('port' in address && typeof address.port === 'number' ? address.port : 0)

export interface FakePrinter {
  readonly port: number
  /** Every request a client published, decoded. */
  readonly requests: Array<Json>
  /** How many logins were accepted and refused. */
  readonly logins: { accepted: number; refused: number }
  /** Sends a partial report to every connected client (and merges it into the full state `pushall` answers). */
  readonly push: (delta: Json) => Effect.Effect<void>
  /** Closes every client connection, as a printer that reboots does. */
  readonly drop: Effect.Effect<void>
}

const mergeInto = (base: Map<string, typeof Schema.Json.Type>, delta: Json) => {
  for (const [key, value] of Object.entries(delta)) base.set(key, value)
}

export const fakePrinter = (options: { readonly serial: string; readonly code: string; readonly report: Json }) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
    const state = new Map<string, typeof Schema.Json.Type>(Object.entries(options.report))
    const requests: Array<Json> = []
    const logins = { accepted: 0, refused: 0 }
    const clients = new Map<number, { readonly send: (bytes: Uint8Array) => Effect.Effect<void>; readonly close: Effect.Effect<void> }>()
    let next = 0
    const reportOf = (print: Json) => Mqtt.encode.publish(`device/${options.serial}/report`, JSON.stringify({ print }))
    const push = (delta: Json) =>
      Effect.gen(function* () {
        mergeInto(state, delta)
        yield* Effect.forEach([...clients.values()], client => client.send(reportOf(delta)), { discard: true })
      })
    yield* server
      .run(socket =>
        Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader
            const writer = yield* socket.writer
            const closed = yield* Deferred.make<void>()
            const id = next++
            const send = (bytes: Uint8Array) => Effect.ignore(writer.write(bytes))
            const frames = new FrameReader()
            const handle = Effect.fn(function* (frame: { readonly type: number; readonly flags: number; readonly body: Uint8Array }) {
              if (frame.type === Mqtt.type.connect) {
                const login = Mqtt.decodeConnect(frame)
                if (login.username !== 'bblp' || login.password !== options.code) {
                  logins.refused++
                  yield* send(Mqtt.encode.connack(4))
                  return false
                }
                logins.accepted++
                clients.set(id, {
                  send,
                  close: Effect.ignore(writer.write(new CloseEvent())).pipe(Effect.andThen(Deferred.succeed(closed, undefined)), Effect.asVoid),
                })
                yield* send(Mqtt.encode.connack(0))
              } else if (frame.type === Mqtt.type.subscribe) yield* send(Mqtt.encode.suback(Mqtt.decodeSubscribe(frame).packetId))
              else if (frame.type === Mqtt.type.pingreq) yield* send(Mqtt.encode.pingresp())
              else if (frame.type === Mqtt.type.disconnect) return false
              else if (frame.type === Mqtt.type.publish) {
                const message = Mqtt.decodePublish(frame)
                const json = decodeJson(new TextDecoder().decode(message.payload))
                if (json._tag === 'None') return true
                requests.push(json.value)
                const pushing = json.value['pushing']
                const print = json.value['print']
                if (typeof pushing === 'object' && pushing !== null && 'command' in pushing && pushing.command === 'pushall')
                  yield* send(reportOf({ ...Object.fromEntries(state), command: 'push_status' }))
                if (typeof print === 'object' && print !== null && 'command' in print) {
                  const sequence = 'sequence_id' in print ? print.sequence_id : '0'
                  if (print.command === 'project_file') {
                    yield* push({ command: 'project_file', sequence_id: sequence, result: 'success' })
                    yield* push({ gcode_state: 'PREPARE', subtask_name: 'subtask_name' in print ? print.subtask_name : 'job' })
                  }
                  if (print.command === 'pause') yield* push({ gcode_state: 'PAUSE' })
                  if (print.command === 'resume') yield* push({ gcode_state: 'RUNNING' })
                  if (print.command === 'stop') yield* push({ gcode_state: 'FAILED' })
                }
              }
              return true
            })
            const loop = Effect.gen(function* () {
              for (;;) {
                const chunks = yield* reader.pull
                for (const chunk of chunks)
                  for (const frame of frames.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)) if (!(yield* handle(frame))) return
              }
            })
            yield* Effect.raceFirst(Effect.ignore(loop), Deferred.await(closed))
            clients.delete(id)
          }),
        ),
      )
      .pipe(Effect.forkScoped)
    return {
      port: portOf(server.address),
      requests,
      logins,
      push,
      drop: Effect.suspend(() => Effect.forEach([...clients.values()], client => client.close, { discard: true })),
    } satisfies FakePrinter
  })

interface FakeFtp {
  readonly port: number
  /** Every file stored, by name. */
  readonly files: Map<string, Uint8Array>
  /** The logins that were refused. */
  readonly refused: Array<string>
}

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** A plain FTP server enough for `curl --upload-file` in passive mode: login, EPSV/PASV, STOR, QUIT. */
export const fakeFtp = (options: { readonly code: string }) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
    const files = new Map<string, Uint8Array>()
    const refused: Array<string> = []
    yield* server
      .run(socket =>
        Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader
            const writer = yield* socket.writer
            const say = (line: string) => Effect.ignore(writer.write(new TextEncoder().encode(`${line}\r\n`)))
            yield* say('220 test printer ready')
            let buffer = ''
            let user = ''
            let upload: Deferred.Deferred<Uint8Array> | undefined
            let dataPort = 0
            const passive = Effect.gen(function* () {
              const data = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
              const received = yield* Deferred.make<Uint8Array>()
              yield* data
                .run(connection =>
                  Effect.scoped(
                    Effect.gen(function* () {
                      const dataReader = yield* connection.reader
                      const parts: Array<Uint8Array> = []
                      yield* Effect.gen(function* () {
                        for (;;) for (const chunk of yield* dataReader.pull) parts.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
                      }).pipe(Effect.ignore)
                      yield* Deferred.succeed(received, concat(parts))
                    }),
                  ),
                )
                .pipe(Effect.forkScoped)
              upload = received
              dataPort = portOf(data.address)
            })
            for (;;) {
              const chunks = yield* reader.pull.pipe(Effect.option)
              if (chunks._tag === 'None') return
              for (const chunk of chunks.value) buffer += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
              let end = buffer.indexOf('\r\n')
              while (end >= 0) {
                const line = buffer.slice(0, end)
                buffer = buffer.slice(end + 2)
                end = buffer.indexOf('\r\n')
                const [verb = '', ...rest] = line.split(' ')
                const argument = rest.join(' ')
                switch (verb.toUpperCase()) {
                  case 'USER':
                    user = argument
                    yield* say('331 password please')
                    break
                  case 'PASS':
                    if (user === 'bblp' && argument === options.code) yield* say('230 logged in')
                    else {
                      refused.push(user)
                      yield* say('530 login incorrect')
                    }
                    break
                  case 'PWD':
                    yield* say('257 "/"')
                    break
                  case 'CWD':
                    yield* say('250 ok')
                    break
                  case 'TYPE':
                    yield* say('200 type set')
                    break
                  case 'EPSV':
                    yield* passive
                    yield* say(`229 Entering Extended Passive Mode (|||${dataPort}|)`)
                    break
                  case 'PASV':
                    yield* passive
                    yield* say(`227 Entering Passive Mode (127,0,0,1,${dataPort >> 8},${dataPort & 0xff})`)
                    break
                  case 'STOR': {
                    yield* say('150 ok to send data')
                    if (upload !== undefined) files.set(argument, yield* Deferred.await(upload))
                    yield* say('226 transfer complete')
                    break
                  }
                  case 'QUIT':
                    yield* say('221 bye')
                    return
                  default:
                    yield* say('502 not implemented')
                }
              }
            }
          }),
        ),
      )
      .pipe(Effect.forkScoped)
    return { port: portOf(server.address), files, refused } satisfies FakeFtp
  })

/**
 * An X1C's `pushall` answer, trimmed to what the plugin reads: idle, temperatures, one AMS with four trays (A1 active,
 * A4 empty) and the external spool. Values as a real printer sends them (strings for most numbers).
 */
export const x1cReport = {
  gcode_state: 'IDLE',
  nozzle_temper: 24.5,
  nozzle_target_temper: 0,
  bed_temper: 23.9,
  bed_target_temper: 0,
  chamber_temper: 22,
  mc_percent: 0,
  print_error: 0,
  ams: {
    tray_now: '0',
    ams: [
      {
        id: '0',
        humidity: '4',
        temp: '23.1',
        tray: [
          { id: '0', tray_type: 'PLA', tray_sub_brands: 'PLA Basic', tray_color: 'F2754EFF', remain: 80, tray_info_idx: 'GFA00' },
          { id: '1', tray_type: 'PETG', tray_sub_brands: 'PETG HF', tray_color: '000000FF', remain: -1, tray_info_idx: 'GFG02' },
          { id: '2', tray_type: 'PLA', tray_sub_brands: 'PLA Matte', tray_color: 'FFFFFFFF', remain: 35, tray_info_idx: 'GFA01' },
          { id: '3' },
        ],
      },
    ],
  },
  vt_tray: { id: '254', tray_type: 'TPU', tray_color: '00AE42FF', remain: 0, tray_info_idx: 'GFU01' },
} satisfies Report
