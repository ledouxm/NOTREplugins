import { assert, describe, it } from '@effect/vitest'
import type { AmsTray, PrinterStatus } from 'notrecode-plugin-printers/contracts'
import { Trays } from '../src/trays.ts'

/**
 * The filament → tray matcher (`src/trays.ts`) the Print… dialog pre-selects with, on the owner's real AMS: unit A holds
 * A1 PLA #161616, A2 PLA #F98C36, A3 PETG #161616 and A4 PLA #FFFFFF.
 */

const tray = (slot: string, material: string | null, colour: string | null, extra: Partial<AmsTray> = {}): AmsTray => ({
  slot,
  mapping: Number(slot.slice(1)) - 1,
  empty: material === null,
  material,
  brand: material === null ? null : 'Bambu Lab',
  colour,
  remaining: 80,
  active: false,
  preset: material === 'PLA' ? 'Bambu PLA Basic @BBL X1C' : material === 'PETG' ? 'Bambu PETG HF @BBL X1C' : null,
  ...extra,
})

const owners: Pick<PrinterStatus, 'ams' | 'external'> = {
  ams: [
    {
      label: 'A',
      humidity: 2,
      temperature: 24,
      trays: [tray('A1', 'PLA', '#161616FF'), tray('A2', 'PLA', '#F98C36FF'), tray('A3', 'PETG', '#161616FF'), tray('A4', 'PLA', '#FFFFFFFF')],
    },
  ],
  external: tray('Ext', null, null, { mapping: null }),
}

describe('which tray feeds which filament', () => {
  it('pre-selects the owner’s black and orange PLA trays for a black and orange PLA slice', () => {
    const loaded = Trays.loaded(owners)
    assert.deepStrictEqual(
      loaded.map(each => each.slot),
      ['A1', 'A2', 'A3', 'A4'],
      'the empty external spool is not a choice',
    )
    const picked = Trays.recommend(loaded, [
      { index: 1, material: 'PLA', colour: '#161616' },
      { index: 2, material: 'PLA', colour: '#F98C36' },
    ])
    assert.deepStrictEqual(
      [...picked.entries()],
      [
        [1, 'A1'],
        [2, 'A2'],
      ],
    )
  })

  it('never offers a tray of another material: black PETG goes to A3, not to the black PLA in A1', () => {
    const loaded = Trays.loaded(owners)
    assert.deepStrictEqual([...Trays.recommend(loaded, [{ index: 1, material: 'PETG', colour: '#161616' }]).entries()], [[1, 'A3']])
    assert.deepStrictEqual(
      Trays.candidates(loaded, { index: 1, material: 'PETG', colour: '#161616' }).map(each => each.slot),
      ['A3'],
    )
    assert.deepStrictEqual(
      [...Trays.recommend(loaded, [{ index: 1, material: 'ABS', colour: '#161616' }]).entries()],
      [],
      'no ABS loaded: nothing to pre-select',
    )
  })

  it('ranks by nearest colour, gives each filament its own tray while one is free, and keeps the slot the slice was set up with', () => {
    const loaded = Trays.loaded(owners)
    // A near-white and a near-black PLA: nearest colour wins.
    assert.deepStrictEqual(
      [
        ...Trays.recommend(loaded, [
          { index: 1, material: 'PLA', colour: '#F0F0F0' },
          { index: 2, material: 'pla', colour: '#202020' },
        ]).entries(),
      ],
      [
        [1, 'A4'],
        [2, 'A1'],
      ],
    )
    // Two black PLA filaments: the second takes the next best free tray rather than sharing A1.
    const twice = Trays.recommend(loaded, [
      { index: 1, material: 'PLA', colour: '#161616' },
      { index: 2, material: 'PLA', colour: '#161616' },
    ])
    assert.notStrictEqual(twice.get(1), twice.get(2))
    // Filament 2 was set up from A4 in the 3D view: it keeps A4 even though its colour is orange.
    assert.strictEqual(Trays.recommend(loaded, [{ index: 2, material: 'PLA', colour: '#F98C36', slot: 'A4' }]).get(2), 'A4')
  })

  it('measures colours as RGB distance, unknown last, and drops the alpha the AMS reports', () => {
    assert.strictEqual(Trays.colourDistance('#000000', '#000000'), 0)
    assert.approximately(Trays.colourDistance('#000000', '#FFFFFF'), 441.67, 0.01)
    assert.strictEqual(Trays.colourDistance(null, '#FFFFFF'), 500)
    assert.strictEqual(Trays.normaliseColour('f98c36ff'), '#F98C36')
    assert.isNull(Trays.normaliseColour('orange'))
  })
})
