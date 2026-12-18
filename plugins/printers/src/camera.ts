import { Duration, Effect, Redacted, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { type CameraFormat, PrinterRefused } from './contracts.ts'

/**
 * The live camera as bytes: one `ffmpeg` per viewer reads the printer's RTSPS stream (X1 family:
 * `rtsps://bblp:<code>@<ip>:322/streaming/live/1`) and writes either fragmented MP4 (H.264, a `<video>` plays it as it
 * arrives) or multipart JPEG (an `<img>` shows each frame) to its stdout, which the HTTP route forwards. The process
 * lives in the stream's scope: when the viewer goes away the route's stream is interrupted, the scope closes and the
 * process is killed (SIGTERM, then SIGKILL after two seconds).
 *
 * Provenance: the RTSPS address and the self-signed certificate note come from DSH `@dshfiles/orca-slicer`
 * `src/camera.ts` (MIT, read 2026-12-07), which grabbed one still per request; this streams instead.
 */

export interface CameraSettings {
  readonly fps: number
  readonly bitrate: number
  readonly width: number
  readonly format: CameraFormat
}

export const cameraDefaults: CameraSettings = { fps: 15, bitrate: 1500, width: 1280, format: 'mp4' }

/** Where the picture comes from: a printer, or a synthetic test pattern (tests and the panel's own proof). */
export type CameraSource = { readonly _tag: 'Rtsps'; readonly host: string; readonly accessCode: Redacted.Redacted<string> } | { readonly _tag: 'TestPattern' }

/** The `multipart/x-mixed-replace` boundary the MJPEG output uses, as `cameraContentType.mjpeg` names it. */
const boundary = 'notrecodeframe'

const inputArgs = (source: CameraSource): ReadonlyArray<string> =>
  source._tag === 'TestPattern'
    ? ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30']
    : [
        '-rtsp_transport',
        'tcp',
        '-timeout',
        '10000000',
        '-i',
        `rtsps://bblp:${encodeURIComponent(Redacted.value(source.accessCode))}@${source.host}:322/streaming/live/1`,
      ]

/** The whole `ffmpeg` command line after the program name, for one source and one viewer's settings. */
const argsOf = (source: CameraSource, settings: CameraSettings): ReadonlyArray<string> => {
  const filter = `fps=${settings.fps},scale='min(${settings.width},iw)':-2`
  const rate = `${settings.bitrate}k`
  const output =
    settings.format === 'mp4'
      ? [
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-tune',
          'zerolatency',
          '-pix_fmt',
          'yuv420p',
          '-b:v',
          rate,
          '-maxrate',
          rate,
          '-bufsize',
          `${settings.bitrate * 2}k`,
          '-g',
          String(settings.fps * 2),
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          'pipe:1',
        ]
      : ['-c:v', 'mjpeg', '-b:v', rate, '-f', 'mpjpeg', '-boundary_tag', boundary, 'pipe:1']
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', ...inputArgs(source), '-an', '-vf', filter, ...output]
}

/** The last lines `ffmpeg` wrote, with the access code removed, as the refusal's words. */
const scrub = (text: string, source: CameraSource) => {
  const secret = source._tag === 'Rtsps' ? Redacted.value(source.accessCode) : ''
  const cleaned = secret === '' ? text : text.split(secret).join('••••').split(encodeURIComponent(secret)).join('••••')
  return cleaned.trim().split('\n').slice(-3).join(' ').slice(0, 300)
}

const refusalOf = (stderr: string, code: number | undefined) => {
  if (/401|Unauthorized/iu.test(stderr))
    return new PrinterRefused({
      reason: 'offline',
      message: 'the printer refused the camera login',
      hint: 'Check the access code: `notre printers update <id> --access-code …`.',
    })
  if (/Connection refused|No route|timed out|Connection timed out|Immediate exit requested/iu.test(stderr))
    return new PrinterRefused({
      reason: 'offline',
      message: `the printer's camera did not answer (${stderr || 'no output'})`,
      hint: 'Turn on "LAN Only Liveview" on the printer (Settings › Network) and check it is on, then reopen the camera.',
    })
  return new PrinterRefused({
    reason: 'unsupported',
    message: `the camera transcoder stopped${code === undefined ? '' : ` (exit ${code})`}: ${stderr || 'no output'}`,
    hint: 'Retry with a lower fps or bitrate; if it keeps failing, check `ffmpeg -version` on the server.',
  })
}

/**
 * The picture's bytes. The process is spawned when the stream is run and killed when it ends or is interrupted; a
 * process that exits on its own ends the stream with its refusal.
 */
const stream = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly ffmpeg: string
  readonly source: CameraSource
  readonly settings: CameraSettings
  /** Called with the process id once it runs: tests prove the process ends with its viewer. */
  readonly onStart?: ((pid: number) => Effect.Effect<void>) | undefined
}): Stream.Stream<Uint8Array, PrinterRefused> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const handle = yield* input.spawner
        .spawn(
          ChildProcess.make(input.ffmpeg, [...argsOf(input.source, input.settings)], {
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            killSignal: 'SIGTERM',
            forceKillAfter: Duration.seconds(2),
          }),
        )
        .pipe(
          Effect.mapError(
            () =>
              new PrinterRefused({
                reason: 'unsupported',
                message: `the camera needs ffmpeg, and ${input.ffmpeg} could not be started`,
                hint: 'Install ffmpeg on the server (`sudo apt install ffmpeg`, or a static build in ~/.local/bin), or set printers.ffmpeg to its path.',
              }),
          ),
        )
      if (input.onStart !== undefined) yield* input.onStart(Number(handle.pid))
      let stderr = ''
      yield* Stream.runForEach(handle.stderr, chunk =>
        Effect.sync(() => {
          stderr = (stderr + new TextDecoder().decode(chunk)).slice(-4096)
        }),
      ).pipe(Effect.ignore, Effect.forkScoped)
      const ended = Effect.gen(function* () {
        const code = yield* Effect.option(handle.exitCode)
        const exit = code._tag === 'Some' ? Number(code.value) : undefined
        if (exit === 0) return Stream.empty
        return Stream.fail(refusalOf(scrub(stderr, input.source), exit))
      })
      return handle.stdout.pipe(
        Stream.mapError(
          error => new PrinterRefused({ reason: 'unsupported', message: `reading the camera transcoder failed: ${error.message}`, hint: 'Reopen the camera.' }),
        ),
        Stream.concat(Stream.unwrap(ended)),
      )
    }).pipe(
      Effect.withSpan('printer camera stream', { attributes: { format: input.settings.format, fps: input.settings.fps, bitrate: input.settings.bitrate } }),
    ),
  )

export const Camera = { argsOf, stream } as const
