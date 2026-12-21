import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The file viewer's one operation: what a file is and enough of its bytes to draw it. The source is a stored file
 * (`artifact:sha256:…`, what an agent's Read of a picture or a screenshot leaves in the thread) or a path of the calling
 * thread's workspace. Every channel draws from the same answer: the web viewer panel, `notre files preview`, an MCP tool
 * and an agent tool.
 */

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * How the viewer draws a file, decided on the server from its bytes, its declared type and its name: the web viewer
 * picks a renderer per kind, the CLI prints the text kinds and describes the others, and a kind nobody draws falls
 * back to `binary` (size, type and a hex view of its first bytes).
 */
export const FileKind = Schema.Literals(['image', 'svg', 'markdown', 'code', 'text', 'json', 'csv', 'pdf', 'video', 'audio', 'html', 'mermaid', 'binary'])
export type FileKind = typeof FileKind.Type

/** The kinds whose content is text the answer carries in `text`. */
export const textKinds: ReadonlySet<FileKind> = new Set(['svg', 'markdown', 'code', 'text', 'json', 'csv', 'html', 'mermaid'])

/** What to carry besides the metadata. `auto`: text for text kinds, the bytes for the others while under the limit. */
const PreviewInclude = Schema.Literals(['auto', 'none', 'text', 'base64'])

export const PreviewInput = Schema.Struct({
  source: Schema.NonEmptyString.annotate({
    description:
      'What to show: a stored file (`artifact:sha256:…`, as a thread or `notre artifacts list` names it) or a path in the thread’s workspace (relative, or absolute inside it).',
  }),
  thread: Schema.optionalKey(Schema.String).annotate({
    description: 'The thread whose workspace a path is read in, as `notre threads list` prints it; defaults to the calling thread.',
  }),
  include: Schema.optionalKey(PreviewInclude).annotate({
    description:
      '`auto` (default): the text of a text file, the bytes of a picture, PDF, video or audio file under the limit; `text`: the text of a text file and a binary file’s first bytes, never a whole picture (for a client that fetches a stored file at `src`); `base64`: the bytes; `none`: metadata only.',
  }),
  offset: Schema.optionalKey(Count).annotate({ description: 'With text: the character to start at, to read on past a clipped text. Default 0.' }),
  maxChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000 }))).annotate({
    description: 'With text: how many characters to carry at most. Default from the plugin settings (200 000).',
  }),
})
export type PreviewInput = typeof PreviewInput.Type

export const FilePreview = Schema.Struct({
  /** The source as asked, normalized: `artifact:sha256:<hex>` or the workspace-relative path. */
  source: Schema.String,
  /** Where the source lives. */
  origin: Schema.Literals(['artifact', 'workspace']),
  name: Schema.String,
  /** The sniffed media type (`image/png`, `text/markdown`, `application/pdf`). */
  mediaType: Schema.String,
  kind: FileKind,
  /** The language a `code` file is highlighted as (`typescript`, `python`), from its name; `null` otherwise. */
  language: Schema.NullOr(Schema.String),
  size: Count,
  /** Pixel size, read from a picture's header; `null` for anything else or a header that says none. */
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  /** Last modified (Unix ms) for a workspace file, stored time for an artifact. */
  modifiedAt: Schema.NullOr(Schema.Int),
  /** The text window carried (`include` text or auto on a text kind), with where it starts and whether more follows. */
  text: Schema.NullOr(Schema.Struct({ content: Schema.String, offset: Count, truncated: Schema.Boolean, totalChars: Count })),
  /** The bytes, base64 (`include` base64, or auto on a non-text kind under the limit); a `binary` file carries its first bytes only. */
  base64: Schema.NullOr(Schema.String),
  /** Whether `base64` holds only the first bytes (a binary's head, or a file over the limit). */
  partial: Schema.Boolean,
  /** A short-lived read path for a stored file (`/artifacts/<id>?token=…`), which a browser fetches instead of base64. */
  src: Schema.NullOr(Schema.String),
})
export type FilePreview = typeof FilePreview.Type

export class PreviewNotFound extends Schema.TaggedError<PreviewNotFound>()('PreviewNotFound', {
  source: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PreviewRefused extends Schema.TaggedError<PreviewRefused>()('PreviewRefused', {
  source: Schema.String,
  reason: Schema.Literals(['outside-workspace', 'not-a-file', 'no-workspace', 'no-artifacts']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PreviewFailure extends Schema.TaggedError<PreviewFailure>()('PreviewFailure', {
  source: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const filesPreview = defineOperation({
  id: 'files.preview',
  kind: 'query',
  description:
    'What one file is and enough of it to show it: its kind (image, Markdown, code, JSON, CSV, PDF, video, audio, HTML, binary…), media type, size, pixel size, and its text or bytes. The source is a stored file (`artifact:sha256:…`) or a path in the thread’s workspace; a path outside it is refused. Read-only.',
  input: PreviewInput,
  output: FilePreview,
  error: Schema.Union([PreviewNotFound, PreviewRefused, PreviewFailure]),
})

export const operations = [filesPreview] as const
