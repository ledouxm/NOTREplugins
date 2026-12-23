import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The 3D scene panel, as data: one scene drawn live and navigable, with its objects, the selected object's fields, and a
 * Scenes tab that picks a project and lists its `.scene3d` files. Keyed by the file it shows (opened bare, it shows the
 * Scenes tab). It opens **in the right dock**, like print3d's 3D view (owner, 2026-12-21), unless someone drags it
 * elsewhere. No `rail`: a rail tab sits in the left sidebar and would make every scene open there.
 */
export const studioPanel = {
  _tag: 'PanelKind',
  plugin: 'scene3d',
  id: 'scene3d.studio',
  title: '3D scenes',
  description: 'Collaborative 3D scenes: watch one live, move around in it, and edit it with your agents.',
  icon: 'box',
  multiple: true,
  opensIn: 'right',
  params: ['threadId', 'path', 'project'],
  instanceKey: 'path',
  keywords: '3d scene scene3d collaborative live viewer objects layout room model',
  pageColumn: false,
  source: { _tag: 'Island', module: 'notrecode-plugin-scene3d/ui/studio', path: 'ui/studio.js', style: 'ui/studio.css' },
} satisfies UiContribution

/** A scene opened from the palette, a link, a tool card or a WebMCP call (`page.scene3d.view`). */
export const viewSceneCommand = {
  _tag: 'PageCommand',
  plugin: 'scene3d',
  id: 'page.scene3d.view',
  title: '3D scene…',
  description: 'Opens a .scene3d file in the 3D scene panel, in the right dock: live, navigable, editable with the agents.',
  input: PageCommands.input(
    Schema.Struct({ path: Schema.NonEmptyString, threadId: Schema.optionalKey(Schema.String), project: Schema.optionalKey(Schema.String) }),
  ),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'scene3d.studio', params: { threadId: '{input.threadId}', path: '{input.path}', project: '{input.project}' } },
  // One row per scene of the focused thread's workspace, for a query that names a scene word.
  rows: {
    operation: 'scene3d.files',
    input: { thread: '{threadId}' },
    list: 'files',
    keywords: 'open 3d scene scene3d view live',
    label: ['Open {name} in 3D'],
    runWith: { path: '{path}' },
  },
  needsThread: true,
} satisfies UiContribution

/** A linked `.scene3d` path in an answer opens the scene instead of the JSON: that is how an agent offers it. */
export const scenePathOpener = {
  _tag: 'PathOpener',
  plugin: 'scene3d',
  id: 'scene',
  title: '3D scene',
  command: 'page.scene3d.view',
  input: { path: '{path}', threadId: '{threadId}' },
  extensions: ['scene3d'],
  priority: 5,
} satisfies UiContribution

const sceneTools = ['scene3d.create', 'scene3d.patch', 'scene3d.write', 'scene3d.read'] as const

const toolLabels: Record<(typeof sceneTools)[number], string> = {
  'scene3d.create': 'New 3D scene',
  'scene3d.patch': 'Edit 3D scene',
  'scene3d.write': 'Save 3D scene',
  'scene3d.read': 'Read 3D scene',
}

/** How the timeline draws the scene tools' rows: the file, and what the save changed or how many objects it holds. */
export const scene3dToolViews = sceneTools.map(
  tool =>
    ({
      _tag: 'ToolView',
      plugin: 'scene3d',
      id: `scene3d.view.${tool}`,
      tool,
      label: toolLabels[tool],
      icon: 'box',
      summary: ['{input.path}'],
      result: tool === 'scene3d.read' ? ['{output.name}'] : ['{output.summary}'],
    }) satisfies UiContribution,
)

/** The card under a scene tool's row: what changed, the conflicts if any, and the button that opens the scene. */
export const scene3dToolCards = sceneTools.map(
  tool =>
    ({
      _tag: 'SlotItem',
      plugin: 'scene3d',
      slot: `timeline.card:${tool}`,
      id: `scene3d.card.${tool}`,
      title: toolLabels[tool],
      source: { _tag: 'Island', module: 'notrecode-plugin-scene3d/ui/tool-card', path: 'ui/tool-card.js', style: 'ui/tool-card.css' },
    }) satisfies UiContribution,
)

const assemblyTools = ['scene3d.show', 'scene3d.parts'] as const

const assemblyLabels: Record<(typeof assemblyTools)[number], string> = {
  'scene3d.show': 'Show in 3D',
  'scene3d.parts': '3D parts list',
}

/** How the timeline draws the assembly tools' rows: the scene, and what was pointed at. */
export const scene3dAssemblyViews = assemblyTools.map(
  tool =>
    ({
      _tag: 'ToolView',
      plugin: 'scene3d',
      id: `scene3d.view.${tool}`,
      tool,
      label: assemblyLabels[tool],
      icon: 'box',
      summary: tool === 'scene3d.show' ? ['{input.message}', '{input.path}'] : ['{input.path}'],
      result: tool === 'scene3d.show' ? ['{output.ids.length} objects pointed at'] : ['{output.lines.length} lines'],
    }) satisfies UiContribution,
)

/**
 * The card under `scene3d.show` and `scene3d.parts`: a still picture of what the agent pointed at, its message, the parts
 * by kind, and one click to open the scene in 3D, make the print plates, download the cut files or copy the shopping list.
 */
export const scene3dAssemblyCards = assemblyTools.map(
  tool =>
    ({
      _tag: 'SlotItem',
      plugin: 'scene3d',
      slot: `timeline.card:${tool}`,
      id: `scene3d.card.${tool}`,
      title: assemblyLabels[tool],
      source: { _tag: 'Island', module: 'notrecode-plugin-scene3d/ui/assembly-card', path: 'ui/assembly-card.js', style: 'ui/assembly-card.css' },
    }) satisfies UiContribution,
)

export const inventoryCard = {
  _tag: 'SlotItem',
  plugin: 'scene3d',
  slot: 'markdown.inline:rangement',
  id: 'scene3d.inventory',
  title: 'Rangement',
  source: { _tag: 'Island', module: 'notrecode-plugin-scene3d/ui/inventory-card', path: 'ui/inventory-card.js', style: 'ui/inventory-card.css' },
} satisfies UiContribution
