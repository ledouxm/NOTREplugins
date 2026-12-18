import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The 3D view's own kind, as data: the panel draws its prebuilt island (`ui/viewer.js`, built from `src/ui/viewer.ts`) when it first draws, keeps its own tab
 * and place in the layout, and opens **in the right dock** unless someone drags it elsewhere (`opensIn`, the same
 * declaration the Inspect and side-chat panels use). A person can have several open — one per model, or two views of the
 * same one — and each keeps its own tab, hidden parts and camera.
 */
export const viewerPanel = {
  _tag: 'PanelKind',
  plugin: 'print3d',
  id: 'print3d.viewer',
  title: '3D view',
  description: 'A 3D model file: its parts on the plate, and its slice settings beside them.',
  icon: 'package',
  multiple: true,
  opensIn: 'right',
  params: ['threadId', 'path'],
  instanceKey: 'path',
  keywords: '3d stl 3mf obj model mesh print slice orca orcaslicer bambu',
  source: { _tag: 'Island', module: 'notrecode-plugin-print3d/ui/viewer', path: 'ui/viewer.js', style: 'ui/viewer.css' },
} satisfies UiContribution

/** The panel's path param: the model file it shows, in the thread whose workspace holds it. */
export const viewerPathParam = 'path'

/** 3D view of a model, from the palette, a link or another panel: one press opens the panel, in the right dock. */
export const viewModelCommand = {
  _tag: 'PageCommand',
  plugin: 'print3d',
  id: 'page.print3d.view',
  title: '3D view…',
  description:
    'Opens a 3D model file (.stl, .3mf or .obj) in the 3D view: its parts on the plate with the 3D view and Slice tabs. It only reads the file until Slice is pressed.',
  input: PageCommands.input(Schema.Struct({ path: Schema.NonEmptyString, threadId: Schema.optionalKey(Schema.String) })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'print3d.viewer', params: { threadId: '{input.threadId}', path: '{input.path}' } },
  // One row per model file of the focused thread's workspace (`print3d.files`), for a query that names a 3D word: a row
  // with no path had nothing to open.
  rows: {
    operation: 'print3d.files',
    input: { thread: '{threadId}' },
    list: 'files',
    keywords: 'open 3d model view stl 3mf obj mesh print slice gcode',
    label: ['Open {name} in 3D'],
    runWith: { path: '{path}' },
  },
  needsThread: true,
} satisfies UiContribution

/**
 * A linked `.stl`, `.3mf` or `.obj` path in an answer opens here instead of staying code (the `PathOpener` the Files and
 * Problems panels read): the model is what the person wants to see, and the panel offers the file's own path back.
 */
export const modelPathOpener = {
  _tag: 'PathOpener',
  plugin: 'print3d',
  id: 'model',
  title: '3D view',
  command: 'page.print3d.view',
  input: { path: '{path}', threadId: '{threadId}' },
  extensions: ['stl', '3mf', 'obj'],
  priority: 5,
} satisfies UiContribution

/**
 * How the timeline draws print3d's tool rows (data, no chunk): the file a call names and the numbers its answer holds,
 * so an agent's "here is the part" or "sliced it" reads as such before anything opens.
 */
export const print3dToolViews = [
  {
    _tag: 'ToolView',
    plugin: 'print3d',
    id: 'print3d.view.print3d.models',
    tool: 'print3d.models',
    label: '3D model',
    icon: 'package',
    summary: ['{input.path}'],
    result: ['{output.triangles} triangles, {output.parts.length} part(s)'],
  },
  {
    _tag: 'ToolView',
    plugin: 'print3d',
    id: 'print3d.view.print3d.slice',
    tool: 'print3d.slice',
    label: 'Slice',
    icon: 'package',
    summary: ['{input.path}'],
    result: ['{output.time} · {output.grams} g', '{output.name}'],
  },
  {
    _tag: 'ToolView',
    plugin: 'print3d',
    id: 'print3d.view.print3d.configure',
    tool: 'print3d.configure',
    label: 'Slice settings',
    summary: ['{input.process}', '{input.printer}', '{input.plate}'],
    result: ['plate {output.plate}'],
  },
  {
    _tag: 'ToolView',
    plugin: 'print3d',
    id: 'print3d.view.print3d.sliceView',
    tool: 'print3d.sliceView',
    label: 'Sliced file',
    summary: ['{input.path}'],
    result: ['{output.totalTime} · {output.grams} g'],
  },
] as const satisfies ReadonlyArray<UiContribution>

/**
 * The card under a `print3d.models` or `print3d.slice` row: the model's numbers (or the slice's time, layers and grams
 * per filament) and the one button that opens the 3D view on that file in the right dock. An island, loaded the first
 * time such a row draws; it reads the call through `messages.list` by the slot's `threadId` and `callId`.
 */
export const print3dToolCards = ['print3d.models', 'print3d.slice'].map(
  tool =>
    ({
      _tag: 'SlotItem',
      plugin: 'print3d',
      slot: `timeline.card:${tool}`,
      id: `print3d.card.${tool}`,
      title: tool === 'print3d.slice' ? 'Slice' : '3D model',
      source: { _tag: 'Island', module: 'notrecode-plugin-print3d/ui/tool-card', path: 'ui/tool-card.js', style: 'ui/tool-card.css' },
    }) satisfies UiContribution,
)
