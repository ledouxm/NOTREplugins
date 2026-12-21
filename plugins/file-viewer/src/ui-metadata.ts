import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The panel parameters the viewer reads: what to show, the thread whose workspace a path belongs to, and a second picture
 * to compare the first with (side by side, a swipe, or their pixel difference).
 */
export const viewerParams = { source: 'source', thread: 'threadId', compare: 'compare' } as const

/**
 * The Viewer panel: one file drawn for what it is — a picture with zoom, pan, rotation and a pixel compare, Markdown
 * rendered beside its source, a table for CSV, a tree for JSON, a PDF, a video, a sound, a sandboxed page, a hex view
 * for anything else — with Download, Copy and Open in editor. Opened from a picture in the conversation, a file an
 * answer links to, the Media and Files panels and the palette. `multiple`: two viewers keep their own zoom and place.
 */
export const viewerPanel = {
  _tag: 'PanelKind',
  plugin: 'file-viewer',
  id: 'viewer',
  title: 'Viewer',
  description: 'One file drawn for what it is: pictures with zoom, Markdown, tables, PDF, video, sound.',
  icon: 'image',
  multiple: true,
  params: [viewerParams.source, viewerParams.thread, viewerParams.compare],
  keywords: 'view preview open image picture photo pdf markdown csv json video audio zoom file viewer',
  source: { _tag: 'Island', module: 'notrecode-plugin-file-viewer/ui/viewer', path: 'ui/viewer.js', style: 'ui/viewer.css' },
} satisfies UiContribution

/**
 * `page.fileviewer.open { source, threadId?, compare? }`: the palette, a link, a menu and WebMCP all open a file through
 * it; `compare` names a second picture to set beside the first.
 */
export const openCommand = {
  _tag: 'PageCommand',
  plugin: 'file-viewer',
  id: 'page.fileviewer.open',
  title: 'View file',
  description:
    'Open the Viewer panel on one file: a stored file (`artifact:sha256:…`) or a path in the thread’s workspace, drawn for what it is (picture, Markdown, table, PDF, video…).',
  input: PageCommands.input(
    Schema.Struct({
      source: Schema.NonEmptyString,
      threadId: Schema.optionalKey(Schema.String),
      compare: Schema.optionalKey(Schema.String),
    }),
  ),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'viewer', params: { source: '{input.source}', threadId: '{input.threadId}', compare: '{input.compare}' } },
} satisfies UiContribution

/**
 * The extensions only the viewer draws: the Files panel (priority 1) already draws Markdown as a document and PNG, JPEG,
 * GIF and WebP on the same zoom stage, with the workspace tree beside them, so those stay its own and its "Open in
 * viewer" reaches this panel; code stays with Files and the editor.
 */
const viewedExtensions: ReadonlyArray<string> = [
  'avif',
  'bmp',
  'ico',
  'svg',
  'pdf',
  'csv',
  'tsv',
  'mp4',
  'webm',
  'mov',
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'flac',
  'html',
  'htm',
  'mmd',
]

/** A PDF, a table, a sound or a video an answer links to opens in the viewer, above the Files panel (priority 1) and the editor (0). */
const viewerPathOpener = {
  _tag: 'PathOpener',
  plugin: 'file-viewer',
  id: 'viewer',
  title: 'Open in viewer',
  command: 'page.fileviewer.open',
  input: { source: '{path}', threadId: '{threadId}' },
  extensions: [...viewedExtensions],
  priority: 2,
} satisfies UiContribution

/** View on a changed file's menu (Review, the Files panel). */
const viewFileMenuItem = {
  _tag: 'MenuItem',
  plugin: 'file-viewer',
  id: 'viewer',
  menu: 'file',
  title: 'View',
  icon: 'image',
  group: 'open',
  command: 'page.fileviewer.open',
  input: { source: '{path}', threadId: '{threadId}' },
} satisfies UiContribution

/** The page command a thumbnail's press runs, as an island's `RunCommand` names it (without `page.`). */
export const openCommandName = openCommand.id.replace(/^page\./u, '')

/**
 * The strip of pictures under a tool's row (`timeline.card:<tool>`), drawn even while the row is closed: up to four
 * thumbnails a press opens in the Viewer, or the thread's Media panel for a picture that was never stored. One card per
 * tool the settings name (`thumbnailTools`).
 */
export const toolThumbsCards = (tools: ReadonlyArray<string>) =>
  [...new Set(tools)].map(
    tool =>
      ({
        _tag: 'SlotItem',
        plugin: 'file-viewer',
        slot: `timeline.card:${tool}`,
        id: `file-viewer.thumbs.${tool}`,
        title: 'Pictures',
        source: { _tag: 'Island', module: 'notrecode-plugin-file-viewer/ui/tool-thumbs', path: 'ui/tool-thumbs.js', style: 'ui/tool-thumbs.css' },
      }) satisfies UiContribution,
  )

export const uiEntries = [viewerPanel, openCommand, viewerPathOpener, viewFileMenuItem] as const
