import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { artifactsGet } from '../artifacts-contract.ts'
import { openCommandName } from '../ui-metadata.ts'

/**
 * The pictures a tool read or captured, under its row even while the row is closed (`timeline.card:<tool>`): an agent's
 * Read of a PNG or a screenshot sat folded away, and the owner never saw what the agent looked at. Up to four thumbnails
 * of equal height (DSH's attachment tiles, GitHub's inline image strips), each holding its box from the stored pixel size
 * so the column never jumps, and a "+k" for the rest. A press opens a stored picture in the Viewer; a picture the
 * artifacts plugin did not store (it arrived as inline bytes) opens the thread's Media panel, its gallery.
 *
 * The card reads the call's `output` from the slot's params (the page hands it over) and asks `artifacts.get` for a
 * thumbnail (at most 256 px a side) of each stored one, never its whole bytes.
 */

/** The most thumbnails a row shows before a "+k" for the rest. */
export const thumbsShown = 4

/** A picture a tool answered with: stored (`artifact:…`) or carried inline (a data URL). */
export const Picture = Schema.Struct({
  uri: Schema.NullOr(Schema.String),
  inline: Schema.NullOr(Schema.String),
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
})
export type Picture = typeof Picture.Type

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)
const size = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null)
const dataUrl = (mediaType: string, base64: string) => `data:${mediaType};base64,${base64.replace(/\s+/gu, '')}`

const pictureOf = (value: Readonly<Record<string, unknown>>): Picture | undefined => {
  if (value['type'] !== 'image') return undefined
  // What the artifacts plugin leaves of a tool's inline image: `{ type: 'image', uri: 'artifact:…', width?, height? }`.
  if (typeof value['uri'] === 'string' && value['uri'].startsWith('artifact:'))
    return { uri: value['uri'], inline: null, width: size(value['width']), height: size(value['height']) }
  // MCP's `{ type: 'image', data, mimeType }`, kept inline when it was not stored.
  if (typeof value['data'] === 'string' && typeof value['mimeType'] === 'string' && value['mimeType'].startsWith('image/'))
    return { uri: null, inline: dataUrl(value['mimeType'], value['data']), width: null, height: null }
  // Anthropic's `{ type: 'image', source: { type: 'base64', media_type, data } }`.
  const source = value['source']
  if (isRecord(source) && source['type'] === 'base64' && typeof source['data'] === 'string' && typeof source['media_type'] === 'string')
    return { uri: null, inline: dataUrl(source['media_type'], source['data']), width: null, height: null }
  return undefined
}

const walk = (value: unknown, depth: number): ReadonlyArray<Picture> => {
  if (depth > 6 || typeof value !== 'object' || value === null) return []
  if (Array.isArray(value)) return value.flatMap(item => walk(item, depth + 1))
  if (!isRecord(value)) return []
  const picture = pictureOf(value)
  if (picture !== undefined) return [picture]
  return Object.values(value).flatMap(item => walk(item, depth + 1))
}

/**
 * The pictures one tool output holds, in order, once each: the image blocks anywhere in it, or a capture's own answer
 * (`browser.screenshot`'s `{ base64 }`, a PNG).
 */
export const picturesOf = (output: unknown): ReadonlyArray<Picture> => {
  if (isRecord(output) && typeof output['base64'] === 'string' && output['base64'] !== '' && Object.keys(output).length === 1)
    return [{ uri: null, inline: dataUrl('image/png', output['base64']), width: null, height: null }]
  const found = walk(output, 0)
  return found.filter((picture, index) => found.findIndex(other => (other.uri ?? other.inline) === (picture.uri ?? picture.inline)) === index)
}

export const ThumbsMessage = UiSchema.TaggedEnum({
  /** The call's pictures, read from the slot's params; stored ones wait for their thumbnail. */
  Found: { threadId: Schema.String, pictures: Schema.Array(Picture) },
  /** The thumbnails read, by artifact URI; one that could not be read keeps its empty box. */
  Thumbed: { srcs: Schema.Record(Schema.String, Schema.String) },
  Pressed: { index: Schema.Int },
})

const parsed = (text: string | undefined): unknown => {
  if (text === undefined || text === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/** The pictures of the slot's call; none for a failed one. */
export class ReadPictures extends Command.Service<ReadPictures>()('file-viewer-thumbs/ReadPictures', { args: {}, success: ThumbsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      return () =>
        Effect.sync(() =>
          ThumbsMessage.Found({
            threadId: params['threadId'] ?? '',
            pictures: params['isError'] === 'true' ? [] : picturesOf(parsed(params['output'])),
          }),
        )
    }),
  )
}

/** A thumbnail of each stored picture shown, four at a time: `artifacts.get`'s `thumbnail`, at most 256 px a side. */
export class ReadThumbs extends Command.Service<ReadThumbs>()('file-viewer-thumbs/ReadThumbs', {
  args: { uris: Schema.Array(Schema.String) },
  success: ThumbsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ uris }: { readonly uris: ReadonlyArray<string> }) =>
        Effect.forEach(
          uris,
          uri =>
            client.invoke(artifactsGet, { id: uri.slice('artifact:'.length), include: 'thumbnail' }).pipe(
              Effect.map(answer =>
                answer.base64 === null ? [] : [[uri, dataUrl(answer.thumbnail?.mediaType ?? answer.artifact.mediaType, answer.base64)] as const],
              ),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map(found => ThumbsMessage.Thumbed({ srcs: Object.fromEntries(found.flat()) })))
    }),
  )
}

const Model = Schema.Struct({ threadId: Schema.String, pictures: Schema.Array(Picture), srcs: Schema.Record(Schema.String, Schema.String) })
type Model = typeof Model.Type

const Def = Html.component({ name: 'FileViewerToolThumbs', model: Model, message: ThumbsMessage, events: IslandEvents })

const tile = {
  flex: 'none',
  boxSizing: 'border-box',
  height: '96px',
  minWidth: '44px',
  padding: 0,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'sm',
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
} as const

const styles = {
  strip: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, marginTop: 0.25, marginBottom: 0.5, overflow: 'hidden' }),
  thumb: css.class({
    ...tile,
    display: 'block',
    maxWidth: '240px',
    overflow: 'hidden',
    backgroundColor: 'bg-raised',
    cursor: 'zoom-in',
    _hover: { borderColor: 'border-strong' },
    phone: { height: '72px', maxWidth: '160px' },
  }),
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }),
  more: css.class({
    ...tile,
    paddingInline: 1,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { height: '72px' },
  }),
}

/** What a press on picture `index` asks the page: the Viewer on a stored picture, the thread's Media panel otherwise. */
export const openingOf = (model: Model, index: number): IslandEvents | undefined => {
  const picture = model.pictures[index]
  if (picture === undefined) return undefined
  if (picture.uri !== null) return IslandEvents.RunCommand({ command: openCommandName, input: { source: picture.uri, threadId: model.threadId } })
  return model.threadId === '' ? undefined : IslandEvents.OpenPanel({ kind: 'media', params: { threadId: model.threadId } })
}

export const ToolThumbsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', pictures: [], srcs: {} }).run(ReadPictures.make()),
  update: {
    Found: ($, { threadId, pictures }) => {
      const next = $.set({ threadId, pictures, srcs: {} })
      const uris = pictures.slice(0, thumbsShown).flatMap(picture => (picture.uri === null ? [] : [picture.uri]))
      return uris.length === 0 ? next : next.run(ReadThumbs.make({ uris }))
    },
    Thumbed: ($, { srcs }) => $.set({ ...$.model, srcs: { ...$.model.srcs, ...srcs } }),
    Pressed: ($, { index }) => {
      const event = openingOf($.model, index)
      return event === undefined ? $.set($.model) : $.set($.model).emit(event)
    },
  },
  view: (h, model) => {
    if (model.pictures.length === 0) return h.span.attr('hidden', '')
    const count = model.pictures.length
    const shown = model.pictures.slice(0, thumbsShown)
    return h.div
      .class(styles.strip)
      .attr('data-part', 'tool-thumbs')
      .children(
        ...shown.map((picture, index) => {
          const src = picture.inline ?? (picture.uri === null ? '' : (model.srcs[picture.uri] ?? ''))
          const sized = picture.width !== null && picture.height !== null
          const label = count === 1 ? 'Open the picture' : `Open picture ${index + 1} of ${count}`
          return h.button
            .key(picture.uri ?? `inline-${index}`)
            .attr('type', 'button')
            .class(styles.thumb)
            .attr('data-part', 'tool-thumb')
            .attr('data-image', picture.uri ?? 'inline')
            .attr('style', sized ? `aspect-ratio: ${picture.width} / ${picture.height}` : 'aspect-ratio: 1 / 1')
            .attr('aria-label', label)
            .attr('aria-busy', src === '' ? 'true' : undefined)
            .attr('data-tip', label)
            .on('click', ThumbsMessage.Pressed({ index }))
            .children(
              ...(src === ''
                ? []
                : [
                    h.img
                      .class(styles.image)
                      .attr('src', src)
                      .attr('alt', '')
                      .attr('loading', 'lazy')
                      .attr('decoding', 'async')
                      .attr('width', sized ? String(picture.width) : undefined)
                      .attr('height', sized ? String(picture.height) : undefined),
                  ]),
            )
        }),
        ...(count <= thumbsShown
          ? []
          : [
              h.button
                .attr('type', 'button')
                .class(styles.more)
                .attr('data-part', 'tool-thumbs-more')
                .attr('aria-label', `Open picture ${thumbsShown + 1} of ${count}`)
                .on('click', ThumbsMessage.Pressed({ index: thumbsShown }))
                .children(`+${count - thumbsShown}`),
            ]),
      )
  },
})

export const ToolThumbs = ToolThumbsNoDeps.pipe(Component.provide([ReadPictures.layer, ReadThumbs.layer], { local: true }))

export default { component: ToolThumbs, events: IslandEvents } satisfies IslandModule
