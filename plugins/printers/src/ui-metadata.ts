import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The printers panel's own kind, as data: it opens **beside the thread** (the right dock, like the 3D view) unless
 * someone drags it elsewhere, draws its prebuilt island (`ui/panel.js`, built from `src/ui/panel.ts`) when it first draws, and keeps its own tab. Several can
 * be open — one per printer, or two views of the same one — and each keeps its own camera settings.
 */
export const printersPanel = {
  _tag: 'PanelKind',
  plugin: 'printers',
  id: 'printers.panel',
  title: 'Printer',
  description: 'A 3D printer on the LAN: its state and job, temperatures, the AMS spools and the live camera.',
  icon: 'monitor',
  multiple: true,
  opensIn: 'right',
  params: ['printerId'],
  instanceKey: 'printerId',
  keywords: 'printer 3d print bambu x1c ams camera filament spool',
  source: { _tag: 'Island', module: 'notrecode-plugin-printers/ui/panel', path: 'ui/panel.js', style: 'ui/panel.css' },
} satisfies UiContribution

export const panelPrinterParam = 'printerId'

/** Opens the printers panel (on one printer, or the first one), from the palette or another panel. */
export const openPrintersCommand = {
  _tag: 'PageCommand',
  plugin: 'printers',
  id: 'page.printers.open',
  title: 'Printers',
  description: 'Opens a 3D printer’s panel beside the thread: its state, temperatures, AMS spools and live camera, or the form that adds the first printer.',
  input: PageCommands.input(Schema.Struct({ printerId: Schema.optionalKey(Schema.String) })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'printers.panel', params: { printerId: '{input.printerId}' } },
  palette: [{ label: 'Open the printers panel', keywords: 'printer 3d bambu ams camera', input: {} }],
} satisfies UiContribution
