import { Duration, Effect, FileSystem, Path, Redacted, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { PrinterRefused } from './contracts.ts'

/**
 * Uploads one file to a Bambu printer's storage root over implicit FTPS (port 990, user `bblp`, the access code as the
 * password) with `curl`. The code goes in a netrc file written 0600 into a temporary folder the upload owns and deletes,
 * so it never appears in a command line or a log; the printer's certificate is self-signed, so `--insecure` applies
 * to this one host. `endpoint` lets the tests point the same code at a plain-FTP test printer.
 *
 * Provenance: DSH `@dshfiles/orca-slicer` `src/ftps.ts` (MIT, read 2026-12-07): the flags and curl's exit-code hints.
 */

export interface UploadEndpoint {
  readonly scheme: 'ftps' | 'ftp'
  readonly port: number
}

const printerEndpoint: UploadEndpoint = { scheme: 'ftps', port: 990 }

const hintOf = (code: number) => {
  switch (code) {
    case 6:
    case 7:
      return 'the printer did not answer on its file port; check it is on and its address is current'
    case 28:
      return 'the upload timed out; check the printer’s Wi-Fi signal'
    case 35:
      return 'the TLS handshake failed'
    case 67:
      return 'the printer refused the login; check the access code'
    case 9:
    case 25:
      return 'the printer refused the file; check that its storage card is inserted and has room'
    default:
      return `curl exited with ${code}`
  }
}

const upload = Effect.fn('printer ftps upload')(function* (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly curl: string
  readonly host: string
  readonly accessCode: Redacted.Redacted<string>
  readonly file: string
  readonly remoteName: string
  readonly endpoint?: UploadEndpoint | undefined
  readonly timeout?: Duration.Input | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const endpoint = input.endpoint ?? printerEndpoint
  const failed = (message: string, hint: string) => new PrinterRefused({ reason: 'upload-failed', message, hint })
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-printer-upload-' })
      const netrc = path.join(folder, 'netrc')
      yield* fs.writeFileString(netrc, `machine ${input.host} login bblp password ${Redacted.value(input.accessCode)}\n`, { mode: 0o600 })
      const handle = yield* input.spawner.spawn(
        ChildProcess.make(
          input.curl,
          [
            '--silent',
            '--show-error',
            // The printer's certificate is self-signed, as on its MQTT and camera ports.
            '--insecure',
            '--ftp-pasv',
            '--ftp-skip-pasv-ip',
            '--connect-timeout',
            '10',
            '--netrc-file',
            netrc,
            '--upload-file',
            input.file,
            `${endpoint.scheme}://${input.host}:${endpoint.port}/${encodeURIComponent(input.remoteName)}`,
          ],
          { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', killSignal: 'SIGTERM', forceKillAfter: Duration.seconds(2) },
        ),
      )
      const [stderr, code] = yield* Effect.all(
        [
          Stream.runFold(
            handle.stderr,
            () => '',
            (text, chunk) => (text + new TextDecoder().decode(chunk)).slice(-2048),
          ),
          handle.exitCode,
        ],
        { concurrency: 2 },
      )
      const exit = Number(code)
      if (exit !== 0) {
        const said = stderr.split(Redacted.value(input.accessCode)).join('••••').trim().slice(0, 200)
        return yield* failed(
          `the file could not be sent to the printer: ${hintOf(exit)}${said === '' ? '' : ` (${said})`}`,
          'Nothing was started. Fix the cause above, then print again.',
        )
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: input.timeout ?? Duration.minutes(10),
        orElse: () => Effect.fail(failed('the upload took longer than 10 minutes', 'Nothing was started. Check the printer’s Wi-Fi signal, then print again.')),
      }),
      Effect.catchTag('PlatformError', error =>
        Effect.fail(failed(`the upload could not run: ${error.message}`, 'Install curl on the server (`sudo apt install curl`), then print again.')),
      ),
    ),
  )
})

export const Ftps = { upload } as const
