import { artifactIdOf, artifactScheme, artifactsGet } from './artifacts-contract.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, type Kernel } from '@notrecode/kernel/kernel-service'
import type { Resolver } from '@notrecode/tools-core/workspace'
import { Effect, FileSystem, Option, Path, type PlatformError, Result, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import { type FilePreview, filesPreview, type PreviewInput, PreviewFailure, PreviewNotFound, PreviewRefused, textKinds } from './contracts.ts'
import { Detect } from './detect.ts'
import { fileViewerDefaults, type FileViewerOptions } from './settings.ts'

type PreviewError = PreviewNotFound | PreviewRefused | PreviewFailure

type Limits = { readonly maxTextChars: number; readonly maxInlineBytes: number; readonly binaryHeadBytes: number }

/**
 * Where a preview's bytes come from: a workspace file streamed up to the bytes asked (never the whole of a large file),
 * or a stored file fetched once through `artifacts.get`, so the artifacts plugin stays the owner of stored bytes.
 */
interface Body {
  readonly source: string
  readonly origin: FilePreview['origin']
  readonly name: string
  readonly size: number
  readonly declared: string | undefined
  readonly modifiedAt: number | null
  readonly src: string | null
  /** The first `count` bytes (all of them when the file is shorter); `undefined` when this host cannot read them. */
  readonly read: (count: number) => Effect.Effect<Uint8Array | undefined, PreviewError | InvokeError, Kernel>
  /** A text window read elsewhere, for a stored text file too large to fetch whole. */
  readonly textWindow?: (
    offset: number,
    maxChars: number,
  ) => Effect.Effect<{ readonly content: string; readonly truncated: boolean } | undefined, InvokeError, Kernel>
}

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0]
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

/** Decodes UTF-8; a prefix of a longer file drops a multi-byte character cut at its end instead of showing `�`. */
const decodeText = (bytes: Uint8Array, whole: boolean) => new TextDecoder('utf-8').decode(bytes, { stream: !whole })

const missingWorkspace = (source: string) =>
  new PreviewRefused({
    source,
    reason: 'no-workspace',
    message: `${source} is a path, and no workspace answers for this call`,
    hint: 'Open the file from a thread that works in a project, pass `--thread <id>` (`notre threads list`), or name a stored file (`artifact:sha256:…`, `notre artifacts list`).',
  })

/**
 * How many leading bytes an answer carries: a binary's head under `auto` and `text`, the whole file under the inline limit, and
 * above it the limit's worth when base64 was asked for explicitly, nothing otherwise (the panel shows size and type).
 */
const bytesToCarry = (options: { readonly size: number; readonly binary: boolean; readonly include: PreviewInput['include']; readonly limits: Limits }) => {
  if ((options.include === 'auto' || options.include === 'text') && options.binary) return Math.min(options.size, options.limits.binaryHeadBytes)
  if (options.size <= options.limits.maxInlineBytes) return options.size
  return options.include === 'base64' ? options.limits.maxInlineBytes : 0
}

const isMissing = (error: InvokeError) => error._tag === 'ResolutionError' && (error.kind === 'UnknownOperation' || error.kind === 'MissingImpl')

export const previewContribution = Effect.fn('files preview setup')(function* (options: {
  readonly resolve: Resolver
  readonly settings?: FileViewerOptions | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const limits: Limits = { ...fileViewerDefaults, ...options.settings }
  const detect = yield* Detect.load

  const platformFailure = (source: string, verb: string) => (error: PlatformError.PlatformError) =>
    new PreviewFailure({
      source,
      message: `could not ${verb} ${source}: ${error.message}`,
      hint: 'Check that the file is readable by the user notrecode runs as, then open it again.',
    })

  /** Resolves in the thread a client names, like `fs.readImage`: an agent's own thread always wins, so `thread` never widens its reach. */
  const resolveIn = (source: string, thread: string | undefined) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const resolved = options.resolve(source, 'read')
      return yield* thread === undefined || invocation.scope.thread !== undefined
        ? resolved
        : resolved.pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }))
    }).pipe(
      Effect.catchTags({
        PathOutsideWorkspace: error =>
          Effect.fail(
            new PreviewRefused({
              source,
              reason: 'outside-workspace',
              message: `${source} is outside the thread's workspace (${error.root})`,
              hint: 'Open a file inside the thread’s project, or store it first with `notre artifacts put --path <file>` and open the stored copy.',
            }),
          ),
        FsFailure: error => Effect.fail(new PreviewFailure({ source, message: error.message, hint: error.hint })),
        ResolutionError: error => (isMissing(error) ? Effect.fail(missingWorkspace(source)) : Effect.fail(error)),
      }),
    )

  const workspaceBody = (source: string, thread: string | undefined) =>
    Effect.gen(function* () {
      const target = yield* resolveIn(source, thread)
      const info = yield* fs.stat(target.absolute).pipe(
        Effect.catchIf(
          error => error.reason._tag === 'NotFound',
          () =>
            Effect.fail(
              new PreviewNotFound({
                source: target.relative,
                message: `nothing exists at ${target.relative}`,
                hint: `It was moved or removed since it was mentioned: look for ${path.basename(target.relative)} in the Files panel, or ask the agent where it saved it.`,
              }),
            ),
        ),
        Effect.mapError(error => (error._tag === 'PlatformError' ? platformFailure(target.relative, 'read')(error) : error)),
      )
      if (info.type !== 'File')
        return yield* new PreviewRefused({
          source: target.relative,
          reason: 'not-a-file',
          message: `${target.relative} is a ${info.type === 'Directory' ? 'folder' : 'special file'}, not a file`,
          hint: 'Pick one file inside it: the Files panel lists what a folder holds.',
        })

      const size = Number(info.size)
      const read = (count: number) =>
        count <= 0
          ? Effect.succeed(new Uint8Array(0))
          : fs.stream(target.absolute, { bytesToRead: Math.min(count, size) }).pipe(
              Stream.runCollect,
              Effect.map(chunks => concat(Array.from(chunks))),
              Effect.mapError(platformFailure(target.relative, 'read')),
            )
      return {
        source: target.relative,
        origin: 'workspace',
        name: path.basename(target.absolute),
        size,
        declared: undefined,
        modifiedAt: Option.getOrNull(Option.map(info.mtime, date => date.getTime())),
        src: null,
        read,
      } satisfies Body
    })

  const artifactBody = (source: string) =>
    Effect.gen(function* () {
      const id = artifactIdOf(source) ?? source.slice(artifactScheme.length)
      const notFound = (hint: string) =>
        new PreviewNotFound({ source, message: `no stored file is named ${source}`, hint: `${hint} \`notre artifacts list\` lists the stored files.` })
      const ask = <A>(
        input: { readonly include: 'none' | 'base64' | 'text'; readonly offset?: number; readonly maxChars?: number },
        use: (answer: typeof artifactsGet.output.Type) => A,
      ) =>
        invoke(artifactsGet, { id, ...input }).pipe(
          Effect.map(use),
          Effect.catchTags({
            ArtifactNotFound: error => Effect.fail(notFound(error.hint)),
            ArtifactIdInvalid: error => Effect.fail(notFound(error.hint)),
            ArtifactStorageFailure: error => Effect.fail(new PreviewFailure({ source, message: error.message, hint: error.hint })),
            ResolutionError: error =>
              isMissing(error)
                ? Effect.fail(
                    new PreviewRefused({
                      source,
                      reason: 'no-artifacts',
                      message: 'stored files are off on this installation, so an `artifact:` source cannot be read',
                      hint: 'Turn the artifacts plugin on with `notre plugins enable artifacts`, or open a path of the thread’s workspace instead.',
                    }),
                  )
                : Effect.fail(error),
          }),
        )
      const meta = yield* ask({ include: 'none' }, answer => answer)
      const artifact = meta.artifact
      const normalized = `${artifactScheme}${artifact.id}`
      const fetchable = artifact.size <= limits.maxInlineBytes
      // One fetch per preview: detection, pixel size, text and base64 all read the same bytes.
      const whole = yield* Effect.cached(
        ask({ include: 'base64' }, answer =>
          answer.base64 === null ? new Uint8Array(0) : Result.getOrElse(Base64.decode(answer.base64), () => new Uint8Array(0)),
        ),
      )

      return {
        source: normalized,
        origin: 'artifact',
        name: artifact.name ?? artifact.id.slice(0, 'sha256:'.length + 12),
        size: artifact.size,
        declared: artifact.mediaType,
        modifiedAt: artifact.createdAt,
        src: meta.handle.path,
        read: count => (fetchable ? Effect.map(whole, bytes => bytes.subarray(0, count)) : Effect.succeed(undefined)),
        textWindow: (offset, maxChars) =>
          ask({ include: 'text', offset, maxChars }, answer => (answer.text === null ? undefined : { content: answer.text, truncated: answer.truncated })).pipe(
            Effect.catch(error =>
              error._tag === 'PreviewNotFound' || error._tag === 'PreviewFailure' || error._tag === 'PreviewRefused'
                ? Effect.succeed(undefined)
                : Effect.fail(error),
            ),
          ),
      } satisfies Body
    })

  const build = (body: Body, input: PreviewInput) =>
    Effect.gen(function* () {
      const head = yield* body.read(Math.min(body.size, Detect.sniffBytes))
      const mediaType =
        head === undefined ? (body.declared ?? 'application/octet-stream') : detect.mediaTypeOf({ head, declared: body.declared, name: body.name })
      const { kind, language } = detect.kindOf({ mediaType, name: body.name })
      const textual = textKinds.has(kind)
      const include = input.include ?? 'auto'
      const wantsText = textual && (include === 'text' || include === 'auto')
      // A binary's head draws its hex view under `text` too: a client that fetches a stored file at `src` asks for `text`.
      const wantsBytes = include === 'base64' || (include === 'auto' && !textual) || (include === 'text' && kind === 'binary')

      let text: FilePreview['text'] = null
      if (wantsText) {
        const offset = input.offset ?? 0
        const maxChars = input.maxChars ?? limits.maxTextChars
        const readable = Math.min(body.size, limits.maxInlineBytes)
        const bytes = yield* body.read(readable)
        if (bytes !== undefined) {
          const whole = bytes.length >= body.size
          const decoded = decodeText(bytes, whole)
          const content = decoded.slice(offset, offset + maxChars)
          text = { content, offset, truncated: !whole || decoded.length > offset + maxChars, totalChars: decoded.length }
        } else if (body.textWindow !== undefined) {
          const window = yield* body.textWindow(offset, maxChars)
          // The whole text was not read here: its byte size bounds its character count from above.
          if (window !== undefined) text = { content: window.content, offset, truncated: window.truncated, totalChars: body.size }
        }
      }

      let base64: string | null = null
      let partial = false
      if (wantsBytes) {
        const count = bytesToCarry({ size: body.size, binary: kind === 'binary', include, limits })
        const bytes = count > 0 ? yield* body.read(count) : count === 0 && body.size === 0 ? new Uint8Array(0) : undefined
        if (bytes !== undefined) {
          base64 = Base64.encode(bytes)
          partial = bytes.length < body.size
        }
      }

      const pixels =
        kind === 'svg' && text !== null && text.offset === 0
          ? detect.pixelSizeOf({ head: new TextEncoder().encode(text.content.slice(0, 4096)), mediaType })
          : head === undefined
            ? undefined
            : detect.pixelSizeOf({ head, mediaType })
      yield* Effect.annotateCurrentSpan({ origin: body.origin, kind, size: body.size, partial })

      return {
        source: body.source,
        origin: body.origin,
        name: body.name,
        mediaType,
        kind,
        language,
        size: body.size,
        width: pixels?.width ?? null,
        height: pixels?.height ?? null,
        modifiedAt: body.modifiedAt,
        text,
        base64,
        partial,
        src: body.src,
      } satisfies FilePreview
    })

  return contribute(filesPreview).impl({
    name: 'file-viewer',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const source = input.source.trim()
        const body = source.startsWith(artifactScheme) ? yield* artifactBody(source) : yield* workspaceBody(source, input.thread)
        return yield* build(body, input)
      }).pipe(Effect.withSpan('files preview')),
  })
})
