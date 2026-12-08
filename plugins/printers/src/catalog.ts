import { Schema } from 'effect'
import { filamentPresets } from './filament-ids.ts'

/**
 * The Bambu Lab printers this provider knows, as data: the name OrcaSlicer writes into a sliced file
 * (`printer_model` in `Metadata/project_settings.config`), the machine preset for a 0.4 mm nozzle, whether the printer
 * streams its camera over RTSPS (the X1 family; the P1 and A1 use a proprietary JPEG stream, deferred).
 */
export const BambuModel = Schema.Literals(['X1C', 'X1', 'X1E', 'P1S', 'P1P', 'A1', 'A1M'])
export type BambuModel = typeof BambuModel.Type

interface ModelRow {
  readonly label: string
  readonly printerModel: string
  readonly camera: boolean
}

const models = {
  X1C: { label: 'X1 Carbon', printerModel: 'Bambu Lab X1 Carbon', camera: true },
  X1: { label: 'X1', printerModel: 'Bambu Lab X1', camera: true },
  X1E: { label: 'X1E', printerModel: 'Bambu Lab X1E', camera: true },
  P1S: { label: 'P1S', printerModel: 'Bambu Lab P1S', camera: false },
  P1P: { label: 'P1P', printerModel: 'Bambu Lab P1P', camera: false },
  A1: { label: 'A1', printerModel: 'Bambu Lab A1', camera: false },
  A1M: { label: 'A1 mini', printerModel: 'Bambu Lab A1 mini', camera: false },
} satisfies Record<BambuModel, ModelRow>

const rowOf = (model: string): ModelRow | undefined => (Schema.is(BambuModel)(model) ? models[model] : undefined)

/**
 * The OrcaSlicer filament preset for a tray's Bambu filament id on this printer model, from OrcaSlicer's own presets.
 * With `known` (the filament presets the installed slicer ships) a name it does not hold answers null.
 */
const presetFor = (input: { readonly filamentId: string | null; readonly model: string; readonly known: ReadonlySet<string> | undefined }): string | null => {
  if (input.filamentId === null || !Schema.is(BambuModel)(input.model)) return null
  const name = filamentPresets.get(input.filamentId)?.[input.model]
  if (name === undefined) return null
  return input.known === undefined || input.known.has(name) ? name : null
}

export const Catalog = {
  models: BambuModel.literals,
  label: (model: string) => rowOf(model)?.label ?? model,
  /** `Bambu Lab X1 Carbon`, as a sliced file's `printer_model` names it; null for a model this provider does not know. */
  printerModel: (model: string) => rowOf(model)?.printerModel ?? null,
  machinePreset: (model: string) => {
    const row = rowOf(model)
    return row === undefined ? null : `${row.printerModel} 0.4 nozzle`
  },
  camera: (model: string) => rowOf(model)?.camera ?? false,
  presetFor,
} as const
