import { Clock, Deferred, Duration, Effect, Fiber, Queue, Schedule, Schema, type Scope } from 'effect'
import type * as Socket from 'effect/socket/Socket'

/**
 * The part of MQTT 3.1.1 a Bambu Lab printer speaks on its LAN port: CONNECT with a user name and a password,
 * SUBSCRIBE and PUBLISH at QoS 0, PINGREQ, DISCONNECT. Bytes in, bytes out: no Node buffer, no socket here, so the
 * codec runs (and is tested) on every host. `session` drives one connection over an `effect/socket` `Socket`.
 *
 * Provenance: the packet layout follows DSH `@dshfiles/orca-slicer` `src/mqtt.ts` (MIT, read 2026-12-07), rewritten on
 * `Uint8Array` and Effect; the server half (`decodeConnect`, `decodeSubscribe`, `connack`) exists for the test printer.
 */

const Type = { connect: 1, connack: 2, publish: 3, subscribe: 8, suback: 9, pingreq: 12, pingresp: 13, disconnect: 14 } as const

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const remainingLength = (length: number): Uint8Array => {
  const bytes: Array<number> = []
  let rest = length
  do {
    let byte = rest % 128
    rest = Math.floor(rest / 128)
    if (rest > 0) byte |= 0x80
    bytes.push(byte)
  } while (rest > 0)
  return Uint8Array.from(bytes)
}

const u16 = (value: number) => Uint8Array.of((value >> 8) & 0xff, value & 0xff)

/** A length-prefixed UTF-8 string, as every MQTT string field is. */
const utf8 = (text: string) => {
  const body = encoder.encode(text)
  return concat([u16(body.length), body])
}

const packet = (type: number, flags: number, body: Uint8Array) => concat([Uint8Array.of((type << 4) | flags), remainingLength(body.length), body])

export interface MqttFrame {
  readonly type: number
  readonly flags: number
  readonly body: Uint8Array
}

/**
 * Splits bytes into frames, keeping an incomplete tail for the next chunk. A frame declaring more than `maxFrameBytes`
 * is refused instead of buffered: a printer's full report is ~30 kB, so 4 MB is far above any honest frame.
 */
export class FrameReader {
  #tail: Uint8Array = new Uint8Array(0)
  readonly maxFrameBytes: number
  constructor(maxFrameBytes = 4 * 1024 * 1024) {
    this.maxFrameBytes = maxFrameBytes
  }

  push(chunk: Uint8Array): ReadonlyArray<MqttFrame> {
    const buffer = this.#tail.length === 0 ? chunk : concat([this.#tail, chunk])
    const frames: Array<MqttFrame> = []
    let offset = 0
    while (offset < buffer.length) {
      let multiplier = 1
      let length = 0
      let cursor = offset + 1
      let complete = false
      for (let index = 0; index < 4 && cursor < buffer.length; index += 1) {
        const byte = buffer[cursor] ?? 0
        cursor += 1
        length += (byte & 0x7f) * multiplier
        multiplier *= 128
        if ((byte & 0x80) === 0) {
          complete = true
          break
        }
      }
      if (complete && length > this.maxFrameBytes)
        throw new MqttProtocolError({
          message: `a frame of ${length} bytes is larger than the ${this.maxFrameBytes} allowed`,
          hint: 'Check the address names a Bambu Lab printer; the connection is retried.',
        })
      if (!complete || cursor + length > buffer.length) break
      const first = buffer[offset] ?? 0
      frames.push({ type: first >> 4, flags: first & 0x0f, body: buffer.slice(cursor, cursor + length) })
      offset = cursor + length
    }
    this.#tail = buffer.slice(offset)
    return frames
  }
}

/** The bytes did not follow MQTT 3.1.1: the peer is not a printer, or the connection was corrupted. */
class MqttProtocolError extends Schema.TaggedError<MqttProtocolError>()('MqttProtocolError', { message: Schema.String, hint: Schema.String }) {}

const readString = (body: Uint8Array, at: number) => {
  const length = ((body[at] ?? 0) << 8) | (body[at + 1] ?? 0)
  return { value: decoder.decode(body.subarray(at + 2, at + 2 + length)), next: at + 2 + length }
}

/** CONNACK return codes, in the words a person can act on (3.1.1 §3.2.2.3). */
const refusals: ReadonlyMap<number, string> = new Map([
  [1, 'the printer refused the MQTT protocol version'],
  [2, 'the printer refused the client id'],
  [3, 'the printer MQTT service is unavailable; restart the printer'],
  [4, 'the access code is wrong'],
  [5, 'the printer refused the login'],
])

export const Mqtt = {
  encode: {
    connect: (input: { readonly clientId: string; readonly username: string; readonly password: string; readonly keepAliveSeconds: number }) =>
      packet(
        Type.connect,
        0,
        // Protocol "MQTT" level 4, flags: user name + password + clean session.
        concat([utf8('MQTT'), Uint8Array.of(4, 0b1100_0010), u16(input.keepAliveSeconds), utf8(input.clientId), utf8(input.username), utf8(input.password)]),
      ),
    subscribe: (packetId: number, topic: string) => packet(Type.subscribe, 0b0010, concat([u16(packetId), utf8(topic), Uint8Array.of(0)])),
    publish: (topic: string, payload: string | Uint8Array) =>
      packet(Type.publish, 0, concat([utf8(topic), typeof payload === 'string' ? encoder.encode(payload) : payload])),
    pingreq: () => packet(Type.pingreq, 0, new Uint8Array(0)),
    pingresp: () => packet(Type.pingresp, 0, new Uint8Array(0)),
    disconnect: () => packet(Type.disconnect, 0, new Uint8Array(0)),
    connack: (code: number) => packet(Type.connack, 0, Uint8Array.of(0, code)),
    suback: (packetId: number) => packet(Type.suback, 0, concat([u16(packetId), Uint8Array.of(0)])),
  },
  type: Type,
  /** A PUBLISH frame's topic and payload (QoS 1/2 carry a packet id first, skipped). */
  decodePublish: (frame: MqttFrame) => {
    const topic = readString(frame.body, 0)
    const qos = (frame.flags >> 1) & 0b11
    return { topic: topic.value, payload: frame.body.subarray(topic.next + (qos > 0 ? 2 : 0)) }
  },
  /** CONNECT's client id, user name and password: what the test printer checks. */
  decodeConnect: (frame: MqttFrame) => {
    const protocol = readString(frame.body, 0)
    const flags = frame.body[protocol.next + 1] ?? 0
    const keepAlive = ((frame.body[protocol.next + 2] ?? 0) << 8) | (frame.body[protocol.next + 3] ?? 0)
    const clientId = readString(frame.body, protocol.next + 4)
    const username = (flags & 0x80) === 0 ? undefined : readString(frame.body, clientId.next)
    const password = (flags & 0x40) === 0 || username === undefined ? undefined : readString(frame.body, username.next)
    return { protocol: protocol.value, keepAlive, clientId: clientId.value, username: username?.value, password: password?.value }
  },
  decodeSubscribe: (frame: MqttFrame) => {
    const packetId = ((frame.body[0] ?? 0) << 8) | (frame.body[1] ?? 0)
    return { packetId, topic: readString(frame.body, 2).value }
  },
  refusal: (code: number) => refusals.get(code) ?? `the printer refused the connection (code ${code})`,
} as const

/** The printer answered CONNACK with a refusal: a wrong access code, most often. Retrying the same code cannot help. */
class MqttRefused extends Schema.TaggedError<MqttRefused>()('MqttRefused', { code: Schema.Int, message: Schema.String, hint: Schema.String }) {}

/** No CONNACK in time, or the connection closed before or after it. Retried with backoff. */
class MqttLost extends Schema.TaggedError<MqttLost>()('MqttLost', { message: Schema.String, hint: Schema.String }) {}

const lostHint = 'Check the printer is on and its address is current; the connection is retried.'

interface MqttMessage {
  readonly topic: string
  readonly payload: Uint8Array
}

/** One connected session: the messages it receives, and the two writes a printer client makes. */
export interface MqttSession {
  readonly messages: Queue.Dequeue<MqttMessage>
  readonly subscribe: (topic: string) => Effect.Effect<void, MqttLost>
  readonly publish: (topic: string, payload: string) => Effect.Effect<void, MqttLost>
  /** Completes when the connection ends, with why. */
  readonly closed: Deferred.Deferred<MqttLost>
}

const describeSocket = (error: Socket.SocketError) => {
  const reason = error.reason
  if (reason._tag === 'SocketCloseError') return 'the printer closed the connection'
  if (reason._tag === 'SocketOpenError')
    return reason.kind === 'Timeout' ? 'no answer within the connect timeout' : `could not connect (${String(reason.cause)})`
  return `${reason._tag}: ${String('cause' in reason ? reason.cause : '')}`
}

/**
 * Opens one MQTT session over `socket` in the caller's scope: CONNECT, wait for CONNACK, then a reader fiber that
 * queues every PUBLISH and a ping every half keep-alive. Closing the scope sends DISCONNECT (best effort) and closes the
 * socket; a dropped connection completes `closed` instead of failing a caller.
 */
const session = Effect.fn('printer mqtt session')(function* (input: {
  readonly socket: Socket.Socket
  readonly clientId: string
  readonly username: string
  readonly password: string
  readonly keepAliveSeconds?: number | undefined
  readonly connectTimeout?: Duration.Input | undefined
  /** How many unread messages are kept; older ones are dropped first (a report supersedes the last one). */
  readonly capacity?: number | undefined
}): Effect.fn.Return<MqttSession, MqttRefused | MqttLost, Scope.Scope> {
  const keepAlive = input.keepAliveSeconds ?? 60
  const reader = yield* input.socket.reader.pipe(Effect.mapError(error => new MqttLost({ hint: lostHint, message: describeSocket(error) })))
  const writer = yield* input.socket.writer
  const write = (bytes: Uint8Array) => writer.write(bytes).pipe(Effect.mapError(error => new MqttLost({ hint: lostHint, message: describeSocket(error) })))
  const frames = new FrameReader()
  const pending: Array<MqttFrame> = []
  /** The next frame from the socket, reading more bytes when none is buffered. */
  const next: Effect.Effect<MqttFrame, MqttLost> = Effect.suspend(() => {
    const first = pending.shift()
    if (first !== undefined) return Effect.succeed(first)
    return reader.pull.pipe(
      Effect.mapError(error => new MqttLost({ hint: lostHint, message: describeSocket(error) })),
      Effect.flatMap(chunks =>
        Effect.try({
          try: () => {
            for (const chunk of chunks) pending.push(...frames.push(typeof chunk === 'string' ? encoder.encode(chunk) : chunk))
          },
          catch: error => new MqttLost({ hint: lostHint, message: error instanceof MqttProtocolError ? error.message : String(error) }),
        }),
      ),
      Effect.flatMap(() => next),
    )
  })
  yield* write(Mqtt.encode.connect({ clientId: input.clientId, username: input.username, password: input.password, keepAliveSeconds: keepAlive }))
  const connack = yield* Effect.gen(function* () {
    for (;;) {
      const frame = yield* next
      if (frame.type === Type.connack) return frame
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: input.connectTimeout ?? Duration.seconds(10),
      orElse: () => Effect.fail(new MqttLost({ hint: lostHint, message: 'the printer accepted the connection but never answered the MQTT login' })),
    }),
  )
  const code = connack.body[1] ?? 0
  if (code !== 0)
    return yield* new MqttRefused({
      code,
      message: Mqtt.refusal(code),
      hint: 'Check the access code on the printer (Settings › Network, LAN only), then give it again: `notre printers update <id> --access-code …`.',
    })
  const messages = yield* Queue.sliding<MqttMessage>(input.capacity ?? 256)
  const closed = yield* Deferred.make<MqttLost>()
  const lost = (error: MqttLost) => Deferred.succeed(closed, error).pipe(Effect.asVoid)
  let lastSeen = yield* Clock.currentTimeMillis
  const readLoop = Effect.gen(function* () {
    for (;;) {
      const frame = yield* next
      lastSeen = yield* Clock.currentTimeMillis
      if (frame.type === Type.publish) yield* Queue.offer(messages, Mqtt.decodePublish(frame))
    }
  }).pipe(Effect.catch(lost))
  // A printer unplugged without closing its TCP connection never fails a read: no frame (not even a PINGRESP) for one
  // and a half keep-alive periods means it is gone.
  const watchdog = Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(Duration.seconds(Math.max(5, keepAlive / 2)))
      if ((yield* Clock.currentTimeMillis) - lastSeen > keepAlive * 1500)
        return yield* lost(new MqttLost({ hint: lostHint, message: `no word from the printer for ${Math.round(keepAlive * 1.5)} s` }))
    }
  })
  const pingLoop = write(Mqtt.encode.pingreq()).pipe(
    Effect.repeat(Schedule.spaced(Duration.seconds(Math.max(5, keepAlive / 2)))),
    Effect.delay(Duration.seconds(Math.max(5, keepAlive / 2))),
    Effect.catch(lost),
  )
  const readFiber = yield* Effect.forkScoped(readLoop)
  const pingFiber = yield* Effect.forkScoped(pingLoop)
  const watchFiber = yield* Effect.forkScoped(watchdog)
  let packetId = 0
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Fiber.interrupt(watchFiber)
      yield* Fiber.interrupt(pingFiber)
      yield* Fiber.interrupt(readFiber)
      yield* Effect.ignore(write(Mqtt.encode.disconnect()).pipe(Effect.timeout(Duration.seconds(1))))
    }),
  )
  return {
    messages,
    closed,
    subscribe: topic =>
      Effect.suspend(() => {
        packetId = (packetId % 65_535) + 1
        return write(Mqtt.encode.subscribe(packetId, topic))
      }),
    publish: (topic, payload) => write(Mqtt.encode.publish(topic, payload)),
  } satisfies MqttSession
})

/** A client id unique per connection, as two clients with one id would kick each other off the printer's broker. */
const clientId = Effect.sync(() => `notrecode-${crypto.randomUUID().slice(0, 13)}`)

export const MqttClient = { session, clientId } as const
