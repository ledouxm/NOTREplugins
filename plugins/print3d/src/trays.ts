import type { AmsTray, AmsUnit, PrinterStatus } from 'notrecode-plugin-printers/contracts'

/**
 * Which AMS tray feeds which filament of a sliced file: the Print… dialog's pre-selection and the 3D view's "use this
 * tray" both read it. Pure and browser-safe (types only from the printers contract), so the page and a test run the same
 * code. Ported from DSH's `@dshfiles/orca-slicer` `src/print-plan.ts` (`fit`, `recommend`, MIT): only a tray holding the
 * file's material is ranked, then the slot it was sliced for, the same colour, the same preset, the nearest colour, and
 * the tray feeding now; a tray goes to a second filament only when no other matching tray is free.
 */

/** One filament of the file as the matcher reads it. */
interface FileFilament {
  /** 1-based, as the `.gcode.3mf` numbers it. */
  readonly index: number
  readonly material: string | null
  readonly colour: string | null
  readonly preset?: string | null | undefined
  /** The tray the slice was set up with, when the 3D view picked one. */
  readonly slot?: string | null | undefined
}

const sameMaterial = (tray: string | null, file: string | null): boolean =>
  tray !== null && file !== null && tray.trim().toUpperCase() === file.trim().toUpperCase()

const sameColour = (left: string | null, right: string | null): boolean =>
  left !== null && right !== null && left.slice(0, 7).toUpperCase() === right.slice(0, 7).toUpperCase()

const rgb = (colour: string | null): readonly [number, number, number] | null => {
  const match = colour === null ? null : /^#?([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})/u.exec(colour)
  return match === null ? null : [Number.parseInt(match[1] ?? '0', 16), Number.parseInt(match[2] ?? '0', 16), Number.parseInt(match[3] ?? '0', 16)]
}

/** Euclidean RGB distance, 0..442; an unknown colour ranks after every known one. */
const colourDistance = (left: string | null, right: string | null): number => {
  const a = rgb(left)
  const b = rgb(right)
  if (a === null || b === null) return 500
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** How well a loaded tray fits one filament; lower is better. */
const fit = (tray: AmsTray, filament: FileFilament): number =>
  (filament.slot !== undefined && filament.slot !== null && tray.slot === filament.slot ? 0 : 1) * 1e6 +
  (sameColour(tray.colour, filament.colour) ? 0 : 1) * 1e5 +
  (filament.preset !== undefined && filament.preset !== null && tray.preset !== null && tray.preset === filament.preset ? 0 : 1) * 1e4 +
  colourDistance(tray.colour, filament.colour) * 10 +
  (tray.active ? 0 : 1)

/** Every tray a printer holds with a spool in it: each AMS unit's, then the external spool. */
const loaded = (status: Pick<PrinterStatus, 'ams' | 'external'>): ReadonlyArray<AmsTray> => [
  ...status.ams.flatMap((unit: AmsUnit) => unit.trays.filter(tray => !tray.empty)),
  ...(status.external === null || status.external.empty ? [] : [status.external]),
]

/** The trays that hold the filament's material, best first. */
const candidates = (trays: ReadonlyArray<AmsTray>, filament: FileFilament): ReadonlyArray<AmsTray> =>
  trays.filter(tray => sameMaterial(tray.material, filament.material)).toSorted((left, right) => fit(left, filament) - fit(right, filament))

/**
 * The recommended tray per filament index. Filaments sliced for a still-valid slot pick first; then each takes its best
 * free candidate, or its best one when none is free (two filaments from one spool: the dialog says so).
 */
const recommend = (trays: ReadonlyArray<AmsTray>, filaments: ReadonlyArray<FileFilament>): ReadonlyMap<number, string> => {
  const picked = new Map<number, string>()
  const used = new Set<string>()
  const pinned = (filament: FileFilament) => (trays.some(tray => tray.slot === filament.slot && sameMaterial(tray.material, filament.material)) ? 0 : 1)
  for (const filament of filaments.toSorted((left, right) => pinned(left) - pinned(right) || left.index - right.index)) {
    const ranked = candidates(trays, filament)
    const best = ranked.find(tray => !used.has(tray.slot)) ?? ranked[0]
    if (best === undefined) continue
    picked.set(filament.index, best.slot)
    used.add(best.slot)
  }
  return picked
}

/** `#RRGGBB` (alpha dropped), or null. */
const normaliseColour = (colour: string | null | undefined): string | null => {
  const match = /^#?([0-9A-Fa-f]{6})/u.exec(colour ?? '')
  return match?.[1] === undefined ? null : `#${match[1].toUpperCase()}`
}

/** The matcher as one namespace. */
export class Trays {
  static readonly loaded = loaded
  static readonly candidates = candidates
  static readonly recommend = recommend
  static readonly sameMaterial = sameMaterial
  static readonly colourDistance = colourDistance
  static readonly normaliseColour = normaliseColour
}
