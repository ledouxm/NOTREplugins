import { Command, Component, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Download } from './download.ts'
import { describeError } from '@notrecode/web-plugin/errors'
import { Highlight } from '@notrecode/web-plugin/highlight'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts, panelIcons } from '@notrecode/web-plugin/panel'
import { viewer } from '@notrecode/web-plugin/viewer'
import { ZoomGesture, ZoomStage } from './zoom-stage.ts'
import { Effect, Option, Schema, Stream } from 'effect'
import { type FilePreview, filesPreview, textKinds } from '../contracts.ts'
import { viewerParams } from '../ui-metadata.ts'
import { PictureDiff, PictureUnavailable } from './compare.ts'
import { ViewerData, ViewerMessage, ViewerModel, viewerUrl, type ViewMode } from './model.ts'
import { FileText } from './parse.ts'
import { DataViews } from './render-data.ts'
import { MediaViews } from './render-media.ts'
import { compareBody, pictureBody } from './render-picture.ts'
import { codeLines, markdownBody } from './render-text.ts'

/**
 * The two zoom-stage glyphs `@notrecode/web-plugin/icons` does not ship upstream (lucide's flip-horizontal-2 and
 * grid-2x2), drawn as the page's own masks are.
 */
const iconMask = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const
const viewerIcons = {
  flip: css.class(iconMask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m3 7 5 5-5 5V7'/%3E%3Cpath d='m21 7-5 5 5 5V7'/%3E%3Cpath d='M12 20v2'/%3E%3Cpath d='M12 14v2'/%3E%3Cpath d='M12 8v2'/%3E%3Cpath d='M12 2v2'/%3E%3C/svg%3E")`,
  }),
  grid: css.class(iconMask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M3 12h18'/%3E%3Cpath d='M12 3v18'/%3E%3C/svg%3E")`,
  }),
}

/**
 * The Viewer panel: one file drawn for what it is (`files.preview` decides its kind on the server). A picture sits on the
 * shared zoom stage with its zoom, turn, flips, transparency grid and the pixel under the pointer; two pictures compare
 * side by side, by swipe or by pixel difference; Markdown renders beside its source; code and text get line numbers and
 * colours; JSON is a tree, CSV a sortable grid; PDF, video and sound use the browser's own viewers; a page draws in a
 * sandboxed frame; anything else is a hex dump. Above it: the name, what it is, Download, Copy, Copy path and the
 * actions other plugins add to a file (Open in editor). A plugin that draws a kind better declares a
 * `file-viewer.render:<kind>` slot item, and the viewer draws that instead.
 *
 * What it shows comes from the panel's params (`source`, `threadId`, `compare`); the face, wrapping, the line, the grid,
 * the compare mode and a table's sort live in the URL per panel (`viewerUrl`), so two viewers keep their own.
 */

const inputOf = (source: string, thread: string) => (thread === '' ? { source } : { source, thread })

/**
 * What the first read carries: a page served from the server's own origin fetches a stored file at its `src`, so the
 * answer brings its text alone and never a picture's bytes a second time; any other page takes the bytes inline (a
 * relay carries no HTTP, and a picture from another origin cannot be read back for Copy or the colour readout).
 */
const firstInclude = (source: string) => (source.startsWith('artifact:') && viewer.artifactBase === '' ? 'text' : 'auto')

/** The panel's first read: which panel it is, what it names, and that file's preview. */
export class LoadPreview extends Command.Service<LoadPreview>()('viewer-island/LoadPreview', { args: {}, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const source = (params[viewerParams.source] ?? '').trim()
      const thread = params[viewerParams.thread] ?? ''
      const compare = (params[viewerParams.compare] ?? '').trim()
      const instance = Option.match(yield* Effect.serviceOption(IslandInstance), { onNone: () => 'viewer', onSome: found => found.id }).replace(/[^\w-]/gu, '-')

      return () =>
        source === ''
          ? Effect.succeed(ViewerMessage.NoSource({ instance }))
          : client.invoke(filesPreview, { ...inputOf(source, thread), include: firstInclude(source) }).pipe(
              Effect.match({
                onSuccess: preview => ViewerMessage.Loaded({ instance, source, thread, compare, preview }),
                onFailure: error => ViewerMessage.Failed({ instance, source, thread, message: describeError(error) }),
              }),
            )
    }),
  )
}

/** The next window of a text the first answer clipped. */
export class LoadMore extends Command.Service<LoadMore>()('viewer-island/LoadMore', {
  args: { source: Schema.String, thread: Schema.String, offset: Schema.Int },
  success: ViewerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source, thread, offset }: { readonly source: string; readonly thread: string; readonly offset: number }) =>
        client.invoke(filesPreview, { ...inputOf(source, thread), include: 'text', offset }).pipe(
          Effect.match({
            onSuccess: preview =>
              preview.text === null
                ? ViewerMessage.MoreFailed({ message: 'The file has no more text to read.' })
                : ViewerMessage.MoreLoaded({ text: preview.text }),
            onFailure: error => ViewerMessage.MoreFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The second picture of a compare. */
export class LoadCompare extends Command.Service<LoadCompare>()('viewer-island/LoadCompare', {
  args: { source: Schema.String, thread: Schema.String },
  success: ViewerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source, thread }: { readonly source: string; readonly thread: string }) =>
        client.invoke(filesPreview, { ...inputOf(source, thread), include: 'auto' }).pipe(
          Effect.match({
            onSuccess: preview =>
              ViewerData.pictureKinds.has(preview.kind)
                ? ViewerMessage.CompareLoaded({ preview })
                : ViewerMessage.CompareFailed({ message: `${preview.name} is not a picture (${preview.mediaType}): only two pictures compare.` }),
            onFailure: error => ViewerMessage.CompareFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * The file's bytes onto the person's disk: from the URL the browser already reads, else the text read when it is all of
 * it, else the bytes asked for now. A file larger than the viewer reads says so instead of saving a part.
 */
export class DownloadFile extends Command.Service<DownloadFile>()('viewer-island/DownloadFile', {
  args: { source: Schema.String, thread: Schema.String, name: Schema.String, mediaType: Schema.String, url: Schema.String, text: Schema.NullOr(Schema.String) },
  success: ViewerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: {
        readonly source: string
        readonly thread: string
        readonly name: string
        readonly mediaType: string
        readonly url: string
        readonly text: string | null
      }) => {
        if (args.url !== '') return Download.href(args.url, args.name).pipe(Effect.as(ViewerMessage.Noticed({ notice: '' })))
        if (args.text !== null)
          return Download.blob(new Blob([args.text], { type: args.mediaType }), args.name).pipe(Effect.as(ViewerMessage.Noticed({ notice: '' })))
        return client.invoke(filesPreview, { ...inputOf(args.source, args.thread), include: 'base64' }).pipe(
          Effect.flatMap(preview =>
            preview.base64 === null || preview.partial
              ? Effect.succeed(
                  ViewerMessage.Noticed({
                    notice: `${args.name} is larger than the viewer downloads (${FileText.sizeText(preview.size)}): copy its path and open it on the machine.`,
                  }),
                )
              : Download.base64({ base64: preview.base64, mediaType: preview.mediaType, name: args.name }).pipe(
                  Effect.as(ViewerMessage.Noticed({ notice: '' })),
                ),
          ),
          Effect.catch(error => Effect.succeed(ViewerMessage.Noticed({ notice: describeError(error) }))),
        )
      }
    }),
  )
}

/** The text shown, or a path, onto the clipboard. */
export const CopyText = Command.make('viewer-island/CopyText', { args: { text: Schema.String, what: Schema.String } }, ({ text, what }) =>
  Effect.map(copyText(text), copied =>
    ViewerMessage.Noticed({ notice: copied ? `Copied ${what}.` : `This browser did not allow copying: select the ${what} and copy it by hand.` }),
  ),
)

/** A picture onto the clipboard as PNG, the one image type every browser's clipboard takes. */
export const CopyPicture = Command.make('viewer-island/CopyPicture', { args: { src: Schema.String } }, ({ src }) =>
  PictureDiff.pngOf(src).pipe(
    Effect.flatMap(png =>
      Effect.tryPromise({
        // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page without a secure context rejects here and the catch names Download
        try: () => navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]),
        catch: cause =>
          new PictureUnavailable({
            message: `The clipboard refused the picture (${cause instanceof Error ? cause.message : String(cause)}).`,
            hint: 'Use Download instead.',
          }),
      }),
    ),
    Effect.match({
      onSuccess: () => ViewerMessage.Noticed({ notice: 'Copied the picture.' }),
      onFailure: () => ViewerMessage.Noticed({ notice: 'This browser did not allow copying the picture: use Download.' }),
    }),
  ),
)

/** The text coloured by the one highlighter the timeline's code blocks use, from the file's language or its name. */
export const HighlightText = Command.make(
  'viewer-island/HighlightText',
  { args: { text: Schema.String, language: Schema.String }, mode: 'switch' },
  ({ text, language }) => Effect.map(Highlight.lines({ code: text, language }), lines => ViewerMessage.Highlighted({ text, lines })),
)

/** Two pictures' pixel difference. */
export const ComputeDiff = Command.make('viewer-island/ComputeDiff', { args: { left: Schema.String, right: Schema.String }, mode: 'switch' }, args =>
  PictureDiff.diffPictures(args).pipe(
    Effect.match({
      onSuccess: diff => ViewerMessage.Diffed({ diff }),
      onFailure: error => ViewerMessage.DiffFailed({ message: `${error.message} ${error.hint}` }),
    }),
  ),
)

/** The selected line scrolled to the middle of its panel. */
export const ScrollToLine = Command.make('viewer-island/ScrollToLine', { args: { instance: Schema.String, line: Schema.Int } }, ({ instance, line }) =>
  Effect.sync(() => {
    globalThis.document?.querySelector(`[data-viewer-instance="${CSS.escape(instance)}"] [data-viewer-line="${line}"]`)?.scrollIntoView({ block: 'center' })
    return ViewerMessage.Settled()
  }),
)

const Def = Html.component({ name: 'Viewer', model: ViewerModel, message: ViewerMessage, events: IslandEvents })
type Model = ViewerModel
type H = Html.H<ViewerMessage>

/** The kinds whose text is code or a source face: what the highlighter colours. */
const sourceShown = (model: Model) => {
  const kind = model.preview?.kind
  if (kind === undefined || model.text === '') return false
  if (kind === 'code' || kind === 'text') return true
  if (kind === 'json') return ViewerData.viewOf(model) === 'source' || !DataViews.isJson(model.text)
  return textKinds.has(kind) && (ViewerData.viewOf(model) === 'source' || (kind === 'markdown' && ViewerData.viewOf(model) === 'split'))
}

/** The highlighter's hint: the file's language, else its name (`a.ts`, `Dockerfile`). */
const languageOf = (preview: FilePreview) => preview.language ?? preview.name

/**
 * The Model with the highlight of the text shown asked for, when it is shown as source, the highlighter knows its
 * language and nobody asked for this text yet; the Command to run with it.
 */
const withHighlight = (model: Model) => {
  const preview = model.preview
  const nothing: ReadonlyArray<ReturnType<typeof HighlightText.make>> = []
  const none = { next: model, run: nothing }
  if (preview === null || model.highlightAsked || !sourceShown(model)) return none
  const language = languageOf(preview)
  if (Highlight.languageOf(language) === undefined) return none
  return { next: { ...model, highlightAsked: true }, run: [HighlightText.make({ text: model.text, language })] }
}

/** The pixel difference, once both pictures are read and that mode is picked. */
const diffOf = (model: Model) => {
  if (model.compareMode !== 'diff' || model.diff !== null || model.diffError !== '' || model.preview === null || model.compared === null) return []
  const left = ViewerData.pictureUrlOf(model.preview, model.text)
  const right = ViewerData.pictureUrlOf(model.compared, '')
  return left === '' || right === '' ? [] : [ComputeDiff.make({ left, right })]
}

const lineCount = (model: Model) => FileText.linesOf(model.text).length

export const ViewerNoDeps = Def.make({
  init: $ =>
    $.set(ViewerData.initial).run(
      viewerUrl.load(values => ViewerMessage.ReadUrl({ values })),
      LoadPreview.make(),
    ),
  update: {
    Loaded: ($, { instance, source, thread, compare, preview }) => {
      const text = preview.text
      const zoom = ZoomStage.step(ViewerData.zoomFor(preview), ZoomGesture.Measured({ width: $.model.zoom.frameWidth, height: $.model.zoom.frameHeight }))
      const next: Model = {
        ...$.model,
        instance,
        source,
        thread,
        compare,
        status: 'ready',
        preview,
        error: '',
        text: text?.content ?? '',
        textEnd: text === null ? 0 : text.offset + text.content.length,
        truncated: text?.truncated ?? false,
        totalChars: text?.totalChars ?? 0,
        loadingMore: false,
        zoom,
        sample: null,
        highlighted: null,
        highlightAsked: false,
        compared: null,
        compareError: '',
        diff: null,
        diffError: '',
      }
      const coloured = withHighlight(next)
      return $.set(coloured.next)
        .run(
          ...coloured.run,
          ...(compare !== '' && ViewerData.pictureKinds.has(preview.kind) ? [LoadCompare.make({ source: compare, thread })] : []),
          ...(next.line > 0 ? [ScrollToLine.make({ instance, line: next.line })] : []),
        )
        .emit(IslandEvents.TitleChanged({ title: preview.name }))
    },
    Failed: ($, { instance, source, thread, message }) => $.evolve({ instance, source, thread, status: 'failed', error: message }),
    NoSource: ($, { instance }) => $.evolve({ instance, status: 'none' }),
    Retried: $ => $.evolve({ status: 'loading', error: '' }).run(LoadPreview.make()),
    ReadUrl: ($, { values }) => {
      const line = Number.parseInt(values.line, 10)
      const next: Model = {
        ...$.model,
        view: values.view,
        wrap: values.wrap === 'on',
        line: Number.isFinite(line) && line > 0 ? line : 0,
        checker: values.checker === 'on',
        compareMode: values.compare,
        sort: values.sort,
      }
      const coloured = withHighlight(next)
      return $.set(coloured.next).run(...coloured.run, ...diffOf(next))
    },
    MoreAsked: $ =>
      $.model.loadingMore || !$.model.truncated
        ? $
        : $.evolve({ loadingMore: true }).run(LoadMore.make({ source: $.model.source, thread: $.model.thread, offset: $.model.textEnd })),
    MoreLoaded: ($, { text }) => {
      const next: Model = {
        ...$.model,
        text: $.model.text + text.content,
        textEnd: text.offset + text.content.length,
        truncated: text.truncated,
        totalChars: text.totalChars,
        loadingMore: false,
        highlighted: null,
        highlightAsked: false,
      }
      const coloured = withHighlight(next)
      return $.set(coloured.next).run(...coloured.run)
    },
    MoreFailed: ($, { message }) => $.evolve({ loadingMore: false, notice: message }),
    CompareLoaded: ($, { preview }) => {
      const next: Model = { ...$.model, compared: preview, compareError: '' }
      return $.set(next).run(...diffOf(next))
    },
    CompareFailed: ($, { message }) => $.evolve({ compareError: message }),
    Gestured: ($, { gesture }) => {
      if (gesture._tag === 'Sampled') return $.evolve({ sample: { x: gesture.x, y: gesture.y, color: gesture.color } })
      if (gesture._tag === 'Left') return $.model.sample === null ? $ : $.evolve({ sample: null })
      // Side by side, the second stage loads its own picture: the shared zoom keeps the first one's size.
      if (gesture._tag === 'Natural' && $.model.compared !== null && $.model.zoom.naturalWidth > 0) return $
      return $.evolve({ zoom: ZoomStage.step($.model.zoom, gesture) })
    },
    PickedView: ($, { value }) => {
      const view: ViewMode = value === 'rendered' || value === 'source' || value === 'split' ? value : 'auto'
      const coloured = withHighlight({ ...$.model, view })
      return $.set(coloured.next).run(viewerUrl.save({ view }, 'push'), ...coloured.run)
    },
    PickedCompare: ($, { value }) => {
      const compareMode = value === 'swipe' || value === 'diff' ? value : 'side'
      const zoom =
        compareMode === 'side' && $.model.preview !== null
          ? ZoomStage.step(
              {
                ...$.model.zoom,
                naturalWidth: $.model.preview.width ?? $.model.zoom.naturalWidth,
                naturalHeight: $.model.preview.height ?? $.model.zoom.naturalHeight,
              },
              ZoomGesture.Fit(),
            )
          : $.model.zoom
      const next: Model = { ...$.model, compareMode, zoom }
      return $.set(next).run(viewerUrl.save({ compare: compareMode }, 'push'), ...diffOf(next))
    },
    ToggledWrap: $ => $.evolve({ wrap: !$.model.wrap }).run(viewerUrl.save({ wrap: $.model.wrap ? 'off' : 'on' })),
    ToggledChecker: $ => $.evolve({ checker: !$.model.checker }).run(viewerUrl.save({ checker: $.model.checker ? 'off' : 'on' })),
    Swiped: ($, { value }) => $.evolve({ swipe: Math.min(100, Math.max(0, value)) }),
    Diffed: ($, { diff }) =>
      $.evolve({ diff, diffError: '', zoom: ZoomStage.step({ ...$.model.zoom, naturalWidth: diff.width, naturalHeight: diff.height }, ZoomGesture.Fit()) }),
    DiffFailed: ($, { message }) => $.evolve({ diffError: message }),
    TypedLine: ($, { value }) => $.evolve({ lineDraft: value }),
    WentToLine: ($, { value }) => {
      const asked = Number.parseInt(value.trim(), 10)
      if (!Number.isFinite(asked) || asked < 1) return $.evolve({ notice: 'Type a line number, 1 or more.' })
      const line = Math.min(asked, lineCount($.model))
      return $.evolve({ line, lineDraft: '', notice: '' }).run(viewerUrl.save({ line: String(line) }), ScrollToLine.make({ instance: $.model.instance, line }))
    },
    ClickedLine: ($, { line }) => {
      const next = $.model.line === line ? 0 : line
      return $.evolve({ line: next }).run(viewerUrl.save({ line: next === 0 ? '' : String(next) }))
    },
    Highlighted: ($, { text, lines }) => (text === $.model.text ? $.evolve({ highlighted: lines }) : $),
    SortedBy: ($, { column }) => {
      const sort = FileText.nextSort($.model.sort, column)
      return $.evolve({ sort }).run(viewerUrl.save({ sort }))
    },
    ToggledNode: ($, { path }) =>
      $.evolve({ jsonFlipped: $.model.jsonFlipped.includes(path) ? $.model.jsonFlipped.filter(each => each !== path) : [...$.model.jsonFlipped, path] }),
    OpenedAll: ($, { open }) => $.evolve({ jsonOpen: open, jsonFlipped: [] }),
    Copied: ($, { what }) => {
      const preview = $.model.preview
      if (preview === null) return $
      if (what === 'path') return $.run(CopyText.make({ text: $.model.source, what: 'path' }))
      if (ViewerData.pictureKinds.has(preview.kind) && ViewerData.viewOf($.model) !== 'source') {
        const src = ViewerData.pictureUrlOf(preview, $.model.text)
        return src === '' ? $.evolve({ notice: 'The picture is not read yet: use Download.' }) : $.run(CopyPicture.make({ src }))
      }
      return $.run(CopyText.make({ text: $.model.text, what: 'text' }))
    },
    Downloaded: $ => {
      const preview = $.model.preview
      if (preview === null) return $
      const url = ViewerData.urlOf(preview)
      const wholeText = textKinds.has(preview.kind) && !$.model.truncated && preview.base64 === null ? $.model.text : null
      return $.evolve({ notice: '' }).run(
        DownloadFile.make({
          source: $.model.source,
          thread: $.model.thread,
          name: preview.name,
          mediaType: preview.mediaType,
          url,
          text: url === '' ? wholeText : null,
        }),
      )
    },
    Noticed: ($, { notice }) => $.evolve({ notice }),
    RanCommand: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    Settled: $ => $,
  },
  subscriptions: () => [Subscription.make('viewerUrl', viewerUrl.changes.pipe(Stream.map(values => ViewerMessage.ReadUrl({ values }))))],
  view: (h, model) => view(h, model),
})

const styles = {
  root: css.class({
    containerType: 'inline-size',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minHeight: 0,
    backgroundColor: 'bg',
    color: 'fg',
  }),
  // The file's line (VS Code's editor title, GitHub's blob header): the name and its facts, then the actions.
  top: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    minHeight: '48px',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { flexWrap: 'wrap', paddingInline: 1 },
  }),
  heading: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }),
  name: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  facts: css.class({
    margin: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, flex: 'none', phone: { overflowX: 'auto', maxWidth: '100%' } }),
  tools: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    flex: 'none',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    fontSize: 'sm',
    phone: { flexWrap: 'nowrap', overflowX: 'auto', paddingInline: 1, '& > *': { flexShrink: 0 } },
  }),
  group: css.class({ display: 'flex', alignItems: 'center', gap: 0.25 }),
  readout: css.class({ minWidth: '56px', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', textAlign: 'center' }),
  sample: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    fontFamily: 'mono',
    fontVariantNumeric: 'tabular-nums',
  }),
  swatch: css.class({
    display: 'inline-block',
    width: '12px',
    height: '12px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'xs',
  }),
  spacer: css.class({ flex: 1 }),
  goto: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  gotoInput: css.class({
    width: '72px',
    minHeight: '28px',
    boxSizing: 'border-box',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    touch: { minHeight: '44px' },
  }),
  notice: css.class({ color: 'fg-muted', fontSize: 'xs', maxWidth: '320px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  body: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }),
  state: css.class({ padding: 2 }),
  label: css.class({ phone: { display: 'none' } }),
  error: css.class({ margin: 0, paddingBlock: 0.5, paddingInline: 1.5, color: 'danger-ink', fontSize: 'sm' }),
}

/** A labelled tool button: the word on a wide pane, the icon (or the short word) alone on a phone. */
const tool = (
  h: H,
  options: {
    readonly label: string
    readonly message: ViewerMessage
    readonly icon?: string
    readonly marker: string
    readonly pressed?: boolean
    readonly short?: string
  },
) =>
  h.button
    .attr('type', 'button')
    .attr('aria-label', options.label)
    .attr('aria-pressed', options.pressed === undefined ? undefined : String(options.pressed))
    .attr(options.marker, '')
    .attr('data-tip', options.label)
    .class(buttonClasses.ghostSm)
    .on('click', options.message)
    .children(
      options.icon !== undefined && h.span.class(options.icon).attr('aria-hidden', 'true'),
      options.short === undefined ? h.span.class(styles.label).children(options.label) : h.span.attr('aria-hidden', 'true').children(options.short),
    )

/** What the file is, in one line: `Image · image/png · 14.2 KB · 1280 × 800 px`. */
const factsOf = (preview: FilePreview) =>
  [
    ViewerData.kindLabel(preview.kind),
    preview.language ?? preview.mediaType,
    FileText.sizeText(preview.size),
    preview.width !== null && preview.height !== null ? `${preview.width} × ${preview.height} px` : null,
  ]
    .filter(part => part !== null)
    .join(' · ')

/**
 * The machine's file manager for a workspace path, when the page runs on it. Other plugins' file actions (`MenuItem` on
 * `file`) live in the page's menu registry, which a plugin island cannot read: they stay on the file's own menu.
 */
const fileActions = (h: H, model: Model, preview: FilePreview) => {
  if (preview.origin !== 'workspace' || viewer.remote) return []
  return [
    tool(h, {
      label: 'Show in folder',
      icon: iconMasks.folder,
      marker: 'data-viewer-reveal',
      message: ViewerMessage.RanCommand({ command: 'toolscore.reveal', input: { path: model.source } }),
    }),
  ]
}

const topBar = (h: H, model: Model, preview: FilePreview) =>
  h.header
    .attr('data-viewer-top', '')
    .class(styles.top)
    .children(
      h.div
        .class(styles.heading)
        .children(
          h.h2.class(styles.name).attr('data-viewer-name', '').attr('data-tip', model.source).children(preview.name),
          h.p.class(styles.facts).attr('data-viewer-facts', '').children(factsOf(preview)),
        ),
      h.div.class(styles.actions).children(
        model.notice !== '' &&
          h.span.attr('role', 'status').attr('data-viewer-notice', '').attr('data-tip', model.notice).class(styles.notice).children(model.notice),
        tool(h, { label: 'Download', icon: iconMasks.download, marker: 'data-viewer-download', message: ViewerMessage.Downloaded() }),
        !(preview.kind === 'binary' || preview.kind === 'pdf' || preview.kind === 'video' || preview.kind === 'audio') &&
          tool(h, {
            label: ViewerData.pictureKinds.has(preview.kind) && ViewerData.viewOf(model) !== 'source' ? 'Copy picture' : 'Copy text',
            icon: iconMasks.copy,
            marker: 'data-viewer-copy',
            message: ViewerMessage.Copied({ what: 'content' }),
          }),
        tool(h, { label: 'Copy path', icon: iconMasks.link, marker: 'data-viewer-copy-path', message: ViewerMessage.Copied({ what: 'path' }) }),
        ...fileActions(h, model, preview),
      ),
    )

/** The faces a kind can show, as a segmented control. */
const facesOf = (h: H, model: Model, faces: ReadonlyArray<{ readonly value: Exclude<ViewMode, 'auto'>; readonly label: string }>) =>
  PanelParts.segmented(h, {
    label: 'Show',
    value: ViewerData.viewOf(model),
    options: faces,
    onPick: value => ViewerMessage.PickedView({ value }),
    marker: 'data-viewer-face',
  })

const zoomTools = (h: H, model: Model) => [
  h.div
    .class(styles.group)
    .attr('role', 'group')
    .attr('aria-label', 'Zoom')
    .children(
      tool(h, {
        label: 'Zoom out',
        short: '−',
        marker: 'data-viewer-zoom-out',
        message: ViewerMessage.Gestured({ gesture: ZoomGesture.ZoomedAt({ factor: 0.8, x: 0, y: 0 }) }),
      }),
      h.button
        .attr('type', 'button')
        .attr('aria-label', model.zoom.fitted ? 'Actual size' : 'Fit to the panel')
        .attr('data-viewer-zoom', String(Math.round(model.zoom.scale * 100)))
        .class(`${buttonClasses.ghostSm} ${styles.readout}`)
        .on('click', ViewerMessage.Gestured({ gesture: model.zoom.fitted ? ZoomGesture.Actual() : ZoomGesture.Fit() }))
        .children(ZoomStage.percent(model.zoom)),
      tool(h, {
        label: 'Zoom in',
        short: '+',
        marker: 'data-viewer-zoom-in',
        message: ViewerMessage.Gestured({ gesture: ZoomGesture.ZoomedAt({ factor: 1.25, x: 0, y: 0 }) }),
      }),
    ),
  h.div.class(styles.group).children(
    tool(h, { label: 'Fit', marker: 'data-viewer-fit', pressed: model.zoom.fitted, message: ViewerMessage.Gestured({ gesture: ZoomGesture.Fit() }) }),
    tool(h, {
      label: 'Rotate',
      icon: iconMasks.refresh,
      marker: 'data-viewer-rotate',
      message: ViewerMessage.Gestured({ gesture: ZoomGesture.Rotated({ turns: 1 }) }),
    }),
    tool(h, {
      label: 'Flip',
      icon: viewerIcons.flip,
      marker: 'data-viewer-flip',
      pressed: model.zoom.flipX,
      message: ViewerMessage.Gestured({ gesture: ZoomGesture.Flipped({ axis: 'x' }) }),
    }),
    tool(h, {
      label: 'Transparency grid',
      icon: viewerIcons.grid,
      marker: 'data-viewer-checker',
      pressed: model.checker,
      message: ViewerMessage.ToggledChecker(),
    }),
  ),
  model.sample === null
    ? null
    : h.span
        .class(styles.sample)
        .attr('data-viewer-sample', model.sample.color)
        .children(
          model.sample.color !== '' && h.span.class(styles.swatch).attr('style', `background-color:${model.sample.color}`).attr('aria-hidden', 'true'),
          `${model.sample.x}, ${model.sample.y}${model.sample.color === '' ? '' : ` ${model.sample.color}`}`,
        ),
]

const textTools = (h: H, model: Model) => [
  tool(h, { label: 'Wrap lines', marker: 'data-viewer-wrap', pressed: model.wrap, message: ViewerMessage.ToggledWrap() }),
  h.form
    .class(styles.goto)
    .attr('data-viewer-goto', '')
    .on('submit', ({ fields }) => ViewerMessage.WentToLine({ value: fields['line'] ?? model.lineDraft }))
    .children(
      h.input
        .attr('name', 'line')
        .attr('inputmode', 'numeric')
        .attr('aria-label', 'Go to line')
        .attr('placeholder', 'Line')
        .attr('enterkeyhint', 'go')
        .value(model.lineDraft)
        .class(styles.gotoInput)
        .on('input', ({ value }) => ViewerMessage.TypedLine({ value })),
      h.button.attr('type', 'submit').class(buttonClasses.ghostSm).children('Go'),
    ),
]

/** The tools of the face shown: zoom for a picture, faces for a kind with two, wrap and go-to-line for text. */
const toolsOf = (h: H, model: Model, preview: FilePreview) => {
  const textShown = sourceShown(model)
  switch (preview.kind) {
    case 'image':
      if (model.compare !== '' && model.compared !== null)
        return [
          PanelParts.segmented(h, {
            label: 'Compare',
            value: model.compareMode,
            options: [
              { value: 'side', label: 'Side by side' },
              { value: 'swipe', label: 'Swipe' },
              { value: 'diff', label: 'Difference' },
            ],
            onPick: value => ViewerMessage.PickedCompare({ value }),
            marker: 'data-viewer-compare-mode',
          }),
          ...(model.compareMode === 'swipe' ? [] : zoomTools(h, model)),
          model.diff === null || model.compareMode !== 'diff'
            ? null
            : h.span
                .class(styles.readout)
                .attr('data-viewer-diff-count', String(model.diff.changed))
                .children(`${model.diff.changed.toLocaleString()} pixels differ`),
        ]
      return zoomTools(h, model)
    case 'svg':
      return [
        facesOf(h, model, [
          { value: 'rendered', label: 'Picture' },
          { value: 'source', label: 'Source' },
        ]),
        ...(ViewerData.viewOf(model) === 'source' ? textTools(h, model) : zoomTools(h, model)),
      ]
    case 'markdown':
      return [
        facesOf(h, model, [
          { value: 'rendered', label: 'Rendered' },
          { value: 'source', label: 'Source' },
          { value: 'split', label: 'Split' },
        ]),
        ...(textShown ? textTools(h, model) : []),
      ]
    case 'html':
    case 'mermaid':
      return [
        facesOf(h, model, [
          { value: 'rendered', label: preview.kind === 'html' ? 'Page' : 'Diagram' },
          { value: 'source', label: 'Source' },
        ]),
        ...(textShown ? textTools(h, model) : []),
      ]
    case 'json':
      if (!DataViews.isJson(model.text)) return textTools(h, model)
      return [
        facesOf(h, model, [
          { value: 'rendered', label: 'Tree' },
          { value: 'source', label: 'Raw' },
        ]),
        ...(textShown
          ? textTools(h, model)
          : [
              tool(h, { label: 'Expand all', marker: 'data-viewer-expand-all', message: ViewerMessage.OpenedAll({ open: 'all' }) }),
              tool(h, { label: 'Collapse all', marker: 'data-viewer-collapse-all', message: ViewerMessage.OpenedAll({ open: 'none' }) }),
            ]),
      ]
    case 'csv':
      return [
        facesOf(h, model, [
          { value: 'rendered', label: 'Table' },
          { value: 'source', label: 'Source' },
        ]),
        ...(textShown
          ? textTools(h, model)
          : [
              h.span
                .class(styles.readout)
                .attr('data-viewer-row-count', String(DataViews.tableRows(model)))
                .children(`${DataViews.tableRows(model).toLocaleString()} rows`),
            ]),
      ]
    case 'code':
    case 'text':
      return textTools(h, model)
    default:
      return []
  }
}

/** The body for the file's kind. */
const bodyOf = (h: H, model: Model, preview: FilePreview) => {
  if (textKinds.has(preview.kind) && preview.kind !== 'svg' && model.text === '' && !model.truncated)
    return h.div
      .class(styles.state)
      .attr('data-viewer-empty', '')
      .children(PanelParts.empty(h, { icon: panelIcons.box, title: 'This file is empty', text: `${preview.name} has no text.` }))
  switch (preview.kind) {
    case 'image':
      if (model.compare !== '' && model.compareError !== '')
        return h.div
          .class(styles.body)
          .children(
            h.p.class(styles.error).attr('role', 'alert').attr('data-viewer-compare-error', '').children(model.compareError),
            pictureBody(h, model, preview),
          )
      if (model.compare !== '' && model.compared !== null) return compareBody(h, model, preview, model.compared)
      return pictureBody(h, model, preview)
    case 'svg':
      return pictureBody(h, model, preview)
    case 'markdown':
      return markdownBody(h, model)
    case 'json':
      return DataViews.json(h, model)
    case 'csv':
      return DataViews.csv(h, model)
    case 'pdf':
      return MediaViews.pdf(h, preview)
    case 'video':
    case 'audio':
      return MediaViews.player(h, preview)
    case 'html':
      return MediaViews.html(h, model, preview)
    case 'mermaid':
      return MediaViews.mermaid(h, model)
    case 'binary':
      return MediaViews.binary(h, preview)
    case 'code':
    case 'text':
      return codeLines(h, model, model.text)
  }
}

const view = (h: H, model: Model) => {
  const root = h.section
    .attr('data-viewer-panel', '')
    .attr('data-viewer-instance', model.instance)
    .attr('data-viewer-status', model.status)
    .attr('aria-busy', String(model.status === 'loading'))
    .class(styles.root)
  const preview = model.preview
  if (model.status === 'loading' || (model.status === 'ready' && preview === null))
    return root.children(h.div.class(styles.state).children(PanelParts.loading(h, { label: 'Reading the file', rows: 4 })))
  if (model.status === 'none')
    return root.children(
      h.div
        .class(styles.state)
        .attr('data-viewer-none', '')
        .children(
          PanelParts.empty(h, {
            icon: panelIcons.search,
            title: 'No file to show',
            text: 'Open a picture or a file from a message, the Media or Files panel, or ⌘K › View file.',
          }),
        ),
    )
  if (model.status === 'failed' || preview === null)
    return root.children(
      h.div
        .class(styles.state)
        .attr('data-viewer-error', '')
        .children(
          PanelParts.error(h, {
            message: model.error,
            recovery: `The viewer asked for ${model.source}.`,
            action: { label: 'Retry', onPress: ViewerMessage.Retried() },
          }),
        ),
    )
  const tools = toolsOf(h, model, preview).filter(each => each !== null)
  return root.attr('data-viewer-kind', preview.kind).children(
    topBar(h, model, preview),
    tools.length !== 0 &&
      h.div
        .class(styles.tools)
        .attr('data-viewer-tools', preview.kind)
        .children(...tools),
    h.div
      .class(styles.body)
      .attr('data-viewer-body', preview.kind)
      .children(bodyOf(h, model, preview)),
  )
}

export const ViewerEvents = IslandEvents

export const Viewer = ViewerNoDeps.pipe(Component.provide([LoadPreview.layer, LoadMore.layer, LoadCompare.layer, DownloadFile.layer], { local: true }))

export default { component: Viewer, events: ViewerEvents } satisfies IslandModule
