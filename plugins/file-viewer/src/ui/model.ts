import { UiSchema } from '@effect/ui'
import { Highlight } from '@notrecode/web-plugin/highlight'
import { PanelUrl } from './url-state.ts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { ZoomGesture, ZoomStage, ZoomView } from './zoom-stage.ts'
import { Schema } from 'effect'
import { FilePreview, type FileKind } from '../contracts.ts'

/**
 * The Viewer panel's data: its messages, its Model, its per-panel URL state and the readings every renderer shares. The
 * renderers (`render-*.ts`) draw from it; the component (`viewer.ts`) folds the messages.
 */

/** How a kind with two faces is shown: `auto` is the kind's own default (rendered), `split` is Markdown's side by side. */
const ViewMode = Schema.Literals(['auto', 'rendered', 'source', 'split'])
export type ViewMode = typeof ViewMode.Type
const Switch = Schema.Literals(['off', 'on'])
/** How two pictures are compared: side by side with one zoom, a swipe over each other, or their pixel difference. */
const CompareMode = Schema.Literals(['side', 'swipe', 'diff'])

/**
 * The shareable state of one viewer, per panel (`p.file-viewer.<panel>.<name>`): the face shown, wrapping, the selected
 * line, the transparency grid, the compare mode and a table's sort. The zoom stays in the Model: it is a moment's view,
 * not something a link should reproduce.
 */
export const viewerUrl = PanelUrl.make({
  plugin: 'file-viewer',
  fields: { view: ViewMode, wrap: Switch, line: Schema.String, checker: Switch, compare: CompareMode, sort: Schema.String },
  defaults: { view: 'auto', wrap: 'off', line: '', checker: 'off', compare: 'side', sort: '' },
})

const UrlValues = Schema.Struct({ view: ViewMode, wrap: Switch, line: Schema.String, checker: Switch, compare: CompareMode, sort: Schema.String })

const TextWindow = Schema.Struct({ content: Schema.String, offset: Schema.Int, truncated: Schema.Boolean, totalChars: Schema.Int })

const HighlightedLines = Schema.Array(Schema.Array(Schema.Struct({ text: Schema.String, tone: Schema.NullOr(Schema.Literals(Highlight.tones)) })))

const Diff = Schema.Struct({ url: Schema.String, changed: Schema.Int, total: Schema.Int, width: Schema.Int, height: Schema.Int })

export const ViewerMessage = UiSchema.TaggedEnum({
  Loaded: { instance: Schema.String, source: Schema.String, thread: Schema.String, compare: Schema.String, preview: FilePreview },
  Failed: { instance: Schema.String, source: Schema.String, thread: Schema.String, message: Schema.String },
  /** The panel names no file: its params were lost, or it was opened bare. */
  NoSource: { instance: Schema.String },
  Retried: {},
  ReadUrl: { values: UrlValues },
  MoreAsked: {},
  MoreLoaded: { text: TextWindow },
  MoreFailed: { message: Schema.String },
  CompareLoaded: { preview: FilePreview },
  CompareFailed: { message: Schema.String },
  Gestured: { gesture: ZoomGesture },
  PickedView: { value: Schema.String },
  PickedCompare: { value: Schema.String },
  ToggledWrap: {},
  ToggledChecker: {},
  Swiped: { value: Schema.Finite },
  Diffed: { diff: Diff },
  DiffFailed: { message: Schema.String },
  TypedLine: { value: Schema.String },
  WentToLine: { value: Schema.String },
  ClickedLine: { line: Schema.Int },
  Highlighted: { text: Schema.String, lines: Schema.NullOr(HighlightedLines) },
  SortedBy: { column: Schema.Int },
  ToggledNode: { path: Schema.String },
  OpenedAll: { open: Schema.Literals(['all', 'none']) },
  Copied: { what: Schema.Literals(['content', 'path']) },
  Downloaded: {},
  Noticed: { notice: Schema.String },
  RanCommand: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  Settled: {},
})
export type ViewerMessage = typeof ViewerMessage.Type

export const ViewerModel = Schema.Struct({
  /** The layout's panel id, for this panel's own anchors. */
  instance: Schema.String,
  source: Schema.String,
  thread: Schema.String,
  /** A second picture to compare with; `''` for none. */
  compare: Schema.String,
  status: Schema.Literals(['loading', 'ready', 'failed', 'none']),
  preview: Schema.NullOr(FilePreview),
  error: Schema.String,
  /** The text read so far (every window "Load more" added), where the next window starts and whether one follows. */
  text: Schema.String,
  textEnd: Schema.Int,
  truncated: Schema.Boolean,
  totalChars: Schema.Int,
  loadingMore: Schema.Boolean,
  compared: Schema.NullOr(FilePreview),
  compareError: Schema.String,
  zoom: ZoomView,
  sample: Schema.NullOr(Schema.Struct({ x: Schema.Int, y: Schema.Int, color: Schema.String })),
  view: ViewMode,
  wrap: Schema.Boolean,
  line: Schema.Int,
  lineDraft: Schema.String,
  checker: Schema.Boolean,
  compareMode: CompareMode,
  swipe: Schema.Finite,
  diff: Schema.NullOr(Diff),
  diffError: Schema.String,
  highlighted: Schema.NullOr(HighlightedLines),
  /** The highlighter was asked for the text read so far: its answer may be `null` (plain), which is not "not yet". */
  highlightAsked: Schema.Boolean,
  sort: Schema.String,
  jsonOpen: Schema.Literals(['default', 'all', 'none']),
  jsonFlipped: Schema.Array(Schema.String),
  notice: Schema.String,
})
export type ViewerModel = typeof ViewerModel.Type

const initialModel: ViewerModel = {
  instance: 'viewer',
  source: '',
  thread: '',
  compare: '',
  status: 'loading',
  preview: null,
  error: '',
  text: '',
  textEnd: 0,
  truncated: false,
  totalChars: 0,
  loadingMore: false,
  compared: null,
  compareError: '',
  zoom: ZoomStage.initial({ width: 0, height: 0 }),
  sample: null,
  view: 'auto',
  wrap: false,
  line: 0,
  lineDraft: '',
  checker: false,
  compareMode: 'side',
  swipe: 50,
  diff: null,
  diffError: '',
  highlighted: null,
  highlightAsked: false,
  sort: '',
  jsonOpen: 'default',
  jsonFlipped: [],
  notice: '',
}

/** The kinds a person reads as a picture: the zoom stage draws them. */
const pictureKinds: ReadonlySet<FileKind> = new Set(['image', 'svg'])

/**
 * Where a browser reads a file's bytes: its served read path on a page that reaches the server over HTTP
 * (`viewer.artifactBase`), else its bytes inlined when the answer carried all of them; `''` when neither.
 */
const urlOf = (preview: FilePreview): string => {
  if (viewer.artifactBase !== null && preview.src !== null) return `${viewer.artifactBase}${preview.src}`
  if (preview.base64 !== null && !preview.partial) return `data:${preview.mediaType};base64,${preview.base64}`
  return ''
}

/** A picture's URL: an SVG from its text (an `<img>` never runs its scripts), any other picture from its bytes. */
const pictureUrlOf = (preview: FilePreview, text: string): string =>
  preview.kind === 'svg' && preview.base64 === null && text !== '' ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}` : urlOf(preview)

/** The face a kind shows for `auto`. */
const viewOf = (model: ViewerModel): Exclude<ViewMode, 'auto'> => (model.view === 'auto' ? 'rendered' : model.view)

const kindWords = {
  image: 'Image',
  svg: 'SVG',
  markdown: 'Markdown',
  code: 'Code',
  text: 'Text',
  json: 'JSON',
  csv: 'Table',
  pdf: 'PDF',
  video: 'Video',
  audio: 'Audio',
  html: 'Web page',
  mermaid: 'Diagram',
  binary: 'File',
} satisfies Record<FileKind, string>

const kindLabel = (kind: FileKind) => kindWords[kind]

/** The ZoomView a loaded picture starts from: its header's size, fitted. */
const zoomFor = (preview: FilePreview) => ZoomStage.initial({ width: preview.width ?? 0, height: preview.height ?? 0 })

/** The readings every renderer shares, one export as `Highlight` is. */
export class ViewerData {
  static readonly initial = initialModel
  static readonly pictureKinds = pictureKinds
  static readonly urlOf = urlOf
  static readonly pictureUrlOf = pictureUrlOf
  static readonly viewOf = viewOf
  static readonly kindLabel = kindLabel
  static readonly zoomFor = zoomFor
}
