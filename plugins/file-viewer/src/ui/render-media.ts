import { Component, Mount } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Effect, Schema } from 'effect'
import type { FilePreview } from '../contracts.ts'
import { FileText } from './parse.ts'
import { codeLines } from './render-text.ts'
import { ViewerData, ViewerMessage, type ViewerModel } from './model.ts'

/**
 * What the browser draws itself: a PDF in its own viewer, video and sound in their native players, an HTML page in a
 * sandboxed frame under the page cards' CSP, a Mermaid diagram through the diagrams plugin's block, and anything else as
 * a hex dump of its first bytes. Bytes that came inline become a blob URL for as long as the element lives.
 */

type H = Html.H<ViewerMessage>

/** Bytes a hex dump shows at most: the head a binary's answer carries is usually shorter. */
const dumpLimit = 4096

/**
 * The page cards' frame rules (`plugins/artifacts/ui/render-card.js`): an opaque origin (`sandbox="allow-scripts"`, no
 * same-origin), and a CSP that lets the page run its own inline script and style and load nothing from anywhere.
 */
const htmlDocument = (source: string) =>
  `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:">${source}`

/**
 * Bytes the answer carried inline as a blob URL on `attribute` of the element, revoked when the element goes: a PDF
 * viewer and a video player stream from it instead of a data URL the size of the file.
 */
const BlobSource = Mount.make(
  'BlobSource',
  { args: { base64: Schema.String, mediaType: Schema.String, attribute: Schema.Literals(['src', 'data']) } },
  (node: Element, args) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const url = URL.createObjectURL(new Blob([FileText.bytesOf(args.base64)], { type: args.mediaType }))
        node.setAttribute(args.attribute, url)
        return url
      }),
      url => Effect.sync(() => URL.revokeObjectURL(url)),
    ).pipe(Effect.as(Component.noop)),
)

const styles = {
  frame: css.class({ display: 'block', flex: 1, width: '100%', minHeight: 0, border: 0, backgroundColor: 'bg' }),
  column: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }),
  player: css.class({ display: 'flex', flex: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', padding: 2, backgroundColor: 'bg-code' }),
  video: css.class({ display: 'block', maxWidth: '100%', maxHeight: '100%', borderRadius: 'sm' }),
  audio: css.class({ width: 'min(560px, 100%)' }),
  fallback: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  note: css.class({ margin: 0, padding: 2, color: 'fg-muted', fontSize: 'sm' }),
  dump: css.class({
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    margin: 0,
    paddingBlock: 1,
    paddingInline: 2,
    fontFamily: 'mono',
    fontSize: 'code',
    lineHeight: 'code',
    backgroundColor: 'bg',
    whiteSpace: 'pre',
  }),
  offset: css.class({ color: 'fg-subtle', userSelect: 'none' }),
  ascii: css.class({ color: 'fg-muted' }),
  diagram: css.class({ flex: 1, minHeight: 0, overflow: 'auto', padding: 2 }),
}

/** An element showing the file's bytes: the served URL, else a blob URL made from the inline bytes. */
const sourced = <E extends { attr: (name: string, value: string | undefined) => E; onMount: (mount: ReturnType<typeof BlobSource>) => E }>(
  element: E,
  preview: FilePreview,
  attribute: 'src' | 'data',
) => {
  const url = ViewerData.urlOf(preview)
  if (url !== '' && !url.startsWith('data:')) return element.attr(attribute, url)
  if (preview.base64 === null || preview.partial) return element
  return element.onMount(BlobSource({ base64: preview.base64, mediaType: preview.mediaType, attribute }))
}

/** Whether the bytes reach the browser at all: a served path, or every byte inline. */
const reachable = (preview: FilePreview) => ViewerData.urlOf(preview) !== ''

const tooLarge = (h: H, preview: FilePreview) =>
  h.p
    .class(styles.note)
    .attr('data-viewer-unshown', '')
    .children(`This file is larger than the viewer reads (${FileText.sizeText(preview.size)}): download it to open it.`)

/**
 * A PDF in the browser's own viewer. A phone browser has none for a frame (iOS draws the first page, Android nothing), so
 * Download stays under it everywhere, as GitHub's PDF view keeps its raw link.
 */
const pdfBody = (h: H, preview: FilePreview) => {
  if (!reachable(preview)) return tooLarge(h, preview)
  return h.div
    .class(styles.column)
    .children(
      sourced(h.iframe.attr('aria-label', preview.name).attr('data-viewer-pdf', '').class(styles.frame), preview, 'src'),
      h.div
        .class(styles.fallback)
        .children(
          h.span.children('No PDF viewer here? '),
          h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', ViewerMessage.Downloaded()).children('Download the PDF'),
        ),
    )
}

/** Video or sound in the browser's own player. */
const playerBody = (h: H, preview: FilePreview) => {
  if (!reachable(preview)) return tooLarge(h, preview)
  const element =
    preview.kind === 'video'
      ? h.video.attr('controls', '').attr('preload', 'metadata').attr('playsinline', '').attr('data-viewer-player', 'video').class(styles.video)
      : h.audio.attr('controls', '').attr('preload', 'metadata').attr('data-viewer-player', 'audio').class(styles.audio)
  return h.div.class(styles.player).children(sourced(element, preview, 'src'))
}

/** An HTML page in a sandboxed frame, or its source. */
const htmlBody = (h: H, model: ViewerModel, preview: FilePreview) =>
  ViewerData.viewOf(model) === 'source'
    ? codeLines(h, model, model.text)
    : h.iframe
        .attr('aria-label', preview.name)
        .attr('sandbox', 'allow-scripts')
        .attr('referrerpolicy', 'no-referrer')
        .attr('data-viewer-html', '')
        .attr('srcdoc', htmlDocument(model.text))
        .class(styles.frame)

/**
 * A Mermaid diagram's source: what draws a closed `mermaid` fence (the diagrams plugin) is a page slot, which a plugin
 * island cannot host.
 */
const mermaidBody = (h: H, model: ViewerModel) => codeLines(h, model, model.text)

/** A file nobody draws: a hex and ASCII dump of the bytes the answer carried. */
const binaryBody = (h: H, preview: FilePreview) => {
  if (preview.base64 === null || preview.base64 === '')
    return h.p
      .class(styles.note)
      .attr('data-viewer-hex', '0')
      .children(`${FileText.sizeText(preview.size)} of ${preview.mediaType}: download it to open it in an app that reads it.`)
  const bytes = FileText.bytesOf(preview.base64)
  const rows = FileText.hexRows(bytes, dumpLimit)
  const shown = Math.min(bytes.length, dumpLimit)
  return h.div.class(styles.column).children(
    h.pre
      .attr('data-viewer-hex', String(rows.length))
      .attr('aria-label', `The first ${shown} bytes, in hex`)
      .class(styles.dump)
      .children(
        ...rows.map(row =>
          h.div
            .key(row.offset)
            .children(h.span.class(styles.offset).children(row.offset), `  ${row.hex.padEnd(49)}  `, h.span.class(styles.ascii).children(row.ascii)),
        ),
      ),
    shown < preview.size &&
      h.p.class(styles.note).children(`The first ${shown.toLocaleString()} of ${preview.size.toLocaleString()} bytes. Download the file for the rest.`),
  )
}

/** The views the browser draws itself, one export as `Highlight` is. */
export class MediaViews {
  static readonly pdf = pdfBody
  static readonly player = playerBody
  static readonly html = htmlBody
  static readonly mermaid = mermaidBody
  static readonly binary = binaryBody
}
