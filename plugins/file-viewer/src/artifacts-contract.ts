import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The artifacts plugin's `artifacts.get`, restated: the host lends a plugin outside notrecode no module of that plugin, and
 * the kernel and the page resolve an operation by its id, so the same shape reaches the same implementation. Only what
 * the viewer reads is spelled out; the rest of the answer is kept as it comes (`Schema.Unknown`). Keep in step with
 * notrecode's `plugins/artifacts/src/contracts.ts`.
 */

/** The URI scheme message parts use for a stored file: `artifact:sha256:<hex>`. */
export const artifactScheme = 'artifact:'

const ArtifactId = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/))

/** The artifact id inside an `artifact:` URI, or `undefined` for any other URI. */
export const artifactIdOf = (uri: string): string | undefined => {
  if (!uri.startsWith(artifactScheme)) return undefined
  const id = uri.slice(artifactScheme.length)
  return Schema.is(ArtifactId)(id) ? id : undefined
}

const Artifact = Schema.Struct({
  id: Schema.String,
  uri: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int,
  name: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
})

const ReadHandle = Schema.Struct({ token: Schema.String, path: Schema.String, expiresAt: Schema.Int })

export class ArtifactNotFound extends Schema.TaggedError<ArtifactNotFound>()('ArtifactNotFound', {
  id: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactIdInvalid extends Schema.TaggedError<ArtifactIdInvalid>()('ArtifactIdInvalid', {
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactStorageFailure extends Schema.TaggedError<ArtifactStorageFailure>()('ArtifactStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const artifactsGet = defineOperation({
  id: 'artifacts.get',
  kind: 'query',
  description: 'Metadata of one artifact and a short-lived read handle, with its bytes when asked (the artifacts plugin owns it).',
  input: Schema.Struct({
    id: Schema.String,
    include: Schema.optionalKey(Schema.Literals(['none', 'text', 'base64', 'thumbnail'])),
    maxChars: Schema.optionalKey(Schema.Int),
    offset: Schema.optionalKey(Schema.Int),
  }),
  output: Schema.Struct({
    artifact: Artifact,
    handle: ReadHandle,
    text: Schema.NullOr(Schema.String),
    truncated: Schema.Boolean,
    base64: Schema.NullOr(Schema.String),
    thumbnail: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ mediaType: Schema.String, width: Schema.NullOr(Schema.Int), height: Schema.NullOr(Schema.Int), hint: Schema.NullOr(Schema.String) })),
    ),
  }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactStorageFailure]),
})
