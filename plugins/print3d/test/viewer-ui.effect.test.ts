import { HtmlScene } from '@effect/ui/html/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Print3dSetup } from '../src/contracts.ts'
import { Presets } from '../src/presets.ts'
import {
  ListPrinters,
  PreviewPrint,
  PrintDialog,
  PrintDialogEvents,
  PrintDialogMessage,
  PrintDialogNoDeps,
  ReadStatus,
  SendPrint,
  traysOf,
} from '../src/ui/print-dialog.ts'
import {
  Configure,
  DrawStage,
  DrawToolpaths,
  LoadModel,
  LoadSetup,
  LoadSlice,
  LoadTrays,
  Print3dViewerNoDeps,
  SliceModel,
  Tick,
  ViewerMessage,
  formatElapsed,
} from '../src/ui/viewer.ts'
import { factsOf } from '../src/ui/tool-card.ts'
import { fixtureStatus } from './printers-fixture.ts'

/**
 * The 3D view panel and its Print… dialog as scenes (no browser, no server): every read is resolved here with the
 * answer the operation gives, and every action is checked as the command it sends. What the operations do is
 * `plugin.test.ts`; how the canvas draws is the scratch instance's screenshots.
 */

const options = Presets.optionsOf({
  process: {
    layer_height: '0.2',
    initial_layer_print_height: '0.2',
    wall_loops: '2',
    sparse_infill_density: '15%',
    sparse_infill_pattern: 'grid',
    enable_support: '0',
    brim_type: 'auto_brim',
    seam_position: 'aligned',
    ironing_type: 'no ironing',
    outer_wall_speed: '200',
    bridge_speed: '50',
    top_shell_layers: '5',
  },
  filament: { nozzle_temperature: ['220'], textured_plate_temp: ['55'], fan_max_speed: ['100'] },
  overrides: { wall_loops: '3' },
  plate: 'Textured PEI Plate',
})

const setup: Print3dSetup = {
  available: true,
  cli: 'flatpak run com.orcaslicer.OrcaSlicer',
  version: '2.4.2',
  hint: '',
  printers: [{ id: 'BBL/Bambu Lab X1 Carbon 0.4 nozzle', name: 'Bambu Lab X1 Carbon 0.4 nozzle', vendor: 'BBL' }],
  processes: [{ id: 'BBL/0.20mm Standard @BBL X1C', name: '0.20mm Standard @BBL X1C', vendor: 'BBL' }],
  filaments: [{ id: 'BBL/Bambu PLA Basic @BBL X1C', name: 'Bambu PLA Basic @BBL X1C', vendor: 'BBL', material: 'PLA', colour: '#FFFFFF' }],
  plates: Presets.plates.map(plate => plate.name),
  printer: 'BBL/Bambu Lab X1 Carbon 0.4 nozzle',
  process: 'BBL/0.20mm Standard @BBL X1C',
  plate: 'Textured PEI Plate',
  bed: { min: [0, 0], max: [256, 256], height: 250 },
  chosenFilaments: [
    { preset: 'BBL/Bambu PLA Basic @BBL X1C', colour: '#161616', slot: 'A1' },
    { preset: 'BBL/Bambu PLA Basic @BBL X1C', colour: '#F98C36', slot: 'A2' },
  ],
  overrides: { wall_loops: '3' },
  options: [...options],
  warnings: [],
  history: [{ seq: 1, at: 1, by: 'agent:coder', summary: 'Walls preset → 3' }],
  undoable: true,
}

const loaded = ViewerMessage.Loaded({
  instance: 'one',
  path: '/work/two-colour.3mf',
  name: 'two-colour.3mf',
  format: '3mf',
  triangles: 24,
  sizeBytes: 1421,
  filaments: 2,
  notes: [],
  parts: [
    { name: 'base', filament: 1, colour: null, triangles: 12 },
    { name: 'tower', filament: 2, colour: null, triangles: 12 },
  ],
})

const sliced = ViewerMessage.SliceRead({
  summary: {
    path: '/work/two-colour.gcode.3mf',
    name: 'two-colour.gcode.3mf',
    printer: 'Bambu Lab X1 Carbon 0.4 nozzle',
    process: 'notrecode · 0.20mm Standard @BBL X1C',
    plate: 'Textured PEI Plate',
    filaments: [
      { index: 1, preset: 'notrecode 1 · Bambu PLA Basic @BBL X1C', material: 'PLA', colour: '#161616', grams: 10.31, metres: 3.4 },
      { index: 2, preset: 'notrecode 2 · Bambu PLA Basic @BBL X1C', material: 'PLA', colour: '#F98C36', grams: 10.68, metres: 3.52 },
    ],
    totalTime: '1h 58m 48s',
    layers: 120,
    grams: 20.99,
    settings: [{ key: 'layer_height', label: 'Layer height (mm)', value: '0.2' }],
    warnings: ['bed temperature too high than filament'],
    features: [
      { name: 'Outer wall', colour: '#ff7d38', segments: 4000 },
      { name: 'Prime tower', colour: '#9e9e9e', segments: 900 },
    ],
    layerZ: Array.from({ length: 120 }, (_, index) => Math.round((index + 1) * 20) / 100),
    thinned: false,
    version: 1,
  },
})

/** A panel opened on the two-colour 3MF, with its model, setup and the AMS read. */
const opened = Effect.gen(function* () {
  const s = yield* HtmlScene.make(Print3dViewerNoDeps, {})
  return s
    .resolve(LoadModel, loaded)
    .mounted(DrawStage)
    .expectHas(LoadSlice.make({ path: '/work/two-colour.gcode.3mf', quiet: true }))
    .resolve(LoadSlice, ViewerMessage.NoSliceYet())
    .resolve(LoadSetup, ViewerMessage.SetupRead({ setup }))
    .resolve(LoadTrays, ViewerMessage.TraysRead({ printer: 'Workshop X1C', trays: fixtureStatus.ams.flatMap(unit => unit.trays) }))
})

describe('the 3D view panel', () => {
  it.effect('3D view: each part shows its filament’s colour, the filaments their AMS trays, and Slice runs print3d.slice', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-print3d-part', 'tower'))
        .toHaveText(/tower.*filament 2/u)
        .expect(Locator.attr('data-print3d-filaments', '2'))
        .toExist()
        .expect(Locator.attr('data-print3d-filament-tray', '2:A2'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-print3d-setup-line'))
        .toHaveText('Bambu Lab X1 Carbon 0.4 nozzle · 0.20mm Standard @BBL X1C · Textured PEI Plate · 2 filaments')
        // A tray press sets that filament from the tray: its preset, its colour and its slot.
        .click(Locator.attr('data-print3d-filament-tray', '1:A4'))
        .expectExact(
          Configure.make({
            change: {
              filaments: [
                { preset: 'BBL/Bambu PLA Basic @BBL X1C', colour: '#FFFFFF', slot: 'A4' },
                { preset: 'BBL/Bambu PLA Basic @BBL X1C', colour: '#F98C36', slot: 'A2' },
              ],
            },
          }),
        )
        .resolve(Configure, ViewerMessage.SetupRead({ setup }))
        .click(Locator.attr('data-print3d-toggle-part', 'base'))
        .expect(Locator.attr('data-print3d-toggle-part', 'base'))
        .toHaveAttribute('aria-pressed', 'false')
        .click(Locator.attr('data-print3d-slice', ''))
        .expectExact(SliceModel.make({ path: '/work/two-colour.3mf' }), Tick.make())
        .resolve(SliceModel, ViewerMessage.SlicedDone({ output: '/work/two-colour.gcode.3mf' }))
        .resolve(Tick, ViewerMessage.Ticked())
        .expectExact(LoadSlice.make({ path: '/work/two-colour.gcode.3mf' }))
        .resolve(LoadSlice, sliced)
        .mounted(DrawToolpaths)
        .expect(Locator.attr('data-print3d-tab-shown', 'sliced'))
        .toExist()
    }),
  )

  it.effect('Slice tab: the twelve principal settings, an override marked with its preset value, a change and a reset as print3d.configure', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.attr('data-print3d-tab', 'slice'))
        .expect(Locator.attr('data-print3d-option'))
        .toHaveCount(12)
        .expect(Locator.attr('data-print3d-option', 'wall_loops'))
        .toHaveAttribute('data-overridden', 'true')
        .expect(Locator.attr('data-print3d-option', 'wall_loops'))
        .toHaveText(/Walls.*Preset: 2/u)
        .change(Locator.attr('id', 'print3d-option-sparse_infill_density'), '25')
        .expectExact(Configure.make({ change: { set: { sparse_infill_density: '25' } } }))
        .resolve(Configure, ViewerMessage.SetupRead({ setup }))
        .click(Locator.attr('data-print3d-reset', 'wall_loops'))
        .expectExact(Configure.make({ change: { reset: ['wall_loops'] } }))
        .resolve(Configure, ViewerMessage.SetupRead({ setup }))
        .click(Locator.attr('data-print3d-undo', ''))
        .expectExact(Configure.make({ change: { undo: true } }))
        .resolve(Configure, ViewerMessage.SetupRead({ setup }))
        .expect(Locator.attr('data-print3d-last-change'))
        .toHaveText('Last change by agent:coder: Walls preset → 3')
    }),
  )

  it.effect('All settings…: one click opens every option by group, and the search narrows it', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.attr('data-print3d-tab', 'slice'))
        .click(Locator.attr('data-print3d-all-settings', ''))
        .expect(Locator.attr('data-print3d-settings-sheet', ''))
        .toExist()
        .expect(Locator.attr('data-print3d-group'))
        .toHaveCount(6)
        .expect(Locator.attr('data-print3d-group', 'Speed'))
        .toHaveText(/bridge_speed/u)
        .type(Locator.attr('data-print3d-settings-search', ''), 'speed')
        // Outer wall speed, bridge_speed and the part-cooling fan's max speed: key or label, either matches.
        .expect(Locator.inside(Locator.attr('data-print3d-settings-sheet', ''), Locator.attr('data-print3d-option')))
        .toHaveCount(3)
      // Escape closes it wherever focus is: the kit dialog hears it, not a keydown on the sheet that focus never reached
      // (the button that opened it kept focus, so a person pressing Escape on the owner's journey closed nothing).
      s.childEmit(Dialog, 'print3d-settings', DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-print3d-settings-sheet', '')).toBeAbsent()
    }),
  )

  it.effect('Sliced tab: the layer slider moves the drawn layer, the numbers are the file’s, and Print… opens the dialog', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.attr('data-print3d-tab', 'sliced'))
        .expect(Locator.attr('data-print3d-sliced-empty'))
        .toExist()
        .click(Locator.attr('data-print3d-tab', 'view'))
        .mounted(DrawStage)
        .click(Locator.attr('data-print3d-slice', ''))
        .resolve(SliceModel, ViewerMessage.SlicedDone({ output: '/work/two-colour.gcode.3mf' }))
        .resolve(Tick, ViewerMessage.Ticked())
        .resolve(LoadSlice, sliced)
        .mounted(DrawToolpaths)
        .expect(Locator.attr('data-print3d-layer'))
        .toHaveText('Layer 120 of 120 · 24 mm')
        .type(Locator.attr('data-print3d-layer-slider', ''), '10')
        .expect(Locator.attr('data-print3d-layer'))
        .toHaveText('Layer 10 of 120 · 2 mm')
        .expect(Locator.attr('data-print3d-stats', ''))
        .toHaveText(/1h 58m 48s.*120.*20\.99 g/u)
        .expect(Locator.attr('data-print3d-sliced-filament', '2'))
        .toHaveText(/PLA.*10\.68 g/u)
        .click(Locator.attr('data-print3d-print', ''))
        // The dialog is its own component: it is there when it can speak, and closing it leaves the panel as it was.
        .childEmit(PrintDialog, 'print-1', PrintDialogEvents.Closed())
        .expect(Locator.attr('data-print3d-print', ''))
        .toExist()
    }),
  )

  it.effect('a running slice counts its seconds and Cancel interrupts it, writing nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.attr('data-print3d-slice', ''))
        .expectExact(SliceModel.make({ path: '/work/two-colour.3mf' }), Tick.make())
        .expect(Locator.attr('data-print3d-elapsed', '0'))
        .toHaveText('OrcaSlicer is slicing two-colour.3mf · 0 s')
        .resolve(Tick, ViewerMessage.Ticked())
        .expectHas(Tick.make())
        .resolve(Tick, ViewerMessage.Ticked())
        .expect(Locator.attr('data-print3d-elapsed', '2'))
        .toHaveText('OrcaSlicer is slicing two-colour.3mf · 2 s')
        .click(Locator.attr('data-print3d-cancel-slice', ''))
        .expect(Locator.attr('data-print3d-slicing', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-print3d-slice', ''))
        .toBeDisabled(false)
      assert.strictEqual(formatElapsed(65), '1 min 05 s')
    }),
  )

  it.effect('two panels keep their own tab, hidden parts and layer (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened
      const two = yield* opened
      one.click(Locator.attr('data-print3d-tab', 'slice'))
      one.expect(Locator.attr('data-print3d-tab-shown', 'slice')).toExist()
      two.expect(Locator.attr('data-print3d-tab-shown', 'view')).toExist()
      two.click(Locator.attr('data-print3d-toggle-part', 'tower'))
      two.expect(Locator.attr('data-print3d-toggle-part', 'tower')).toHaveAttribute('aria-pressed', 'false')
      one.click(Locator.attr('data-print3d-tab', 'view')).mounted(DrawStage)
      one.expect(Locator.attr('data-print3d-toggle-part', 'tower')).toHaveAttribute('aria-pressed', 'true')
      two.expectNone()
    }),
  )

  it.effect('a one-part model lists one filament even when the shared setup holds two', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Print3dViewerNoDeps, {})
      s.resolve(
        LoadModel,
        ViewerMessage.Loaded({
          instance: 'one',
          path: '/work/boitier-bureau.stl',
          name: 'boitier-bureau.stl',
          format: 'stl',
          triangles: 88,
          sizeBytes: 19942,
          filaments: 1,
          notes: [],
          parts: [{ name: 'boitier-bureau', filament: 1, colour: null, triangles: 88 }],
        }),
      )
        .mounted(DrawStage)
        .resolve(LoadSlice, ViewerMessage.NoSliceYet())
        .resolve(LoadSetup, ViewerMessage.SetupRead({ setup }))
        .resolve(LoadTrays, ViewerMessage.TraysUnavailable({ reason: 'absent' }))
        .expect(Locator.attr('data-print3d-filaments', '1'))
        .toExist()
    }),
  )

  it.effect('a panel opened on a .gcode.3mf shows the Sliced view alone and a failed read says why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Print3dViewerNoDeps, {})
      s.resolve(
        LoadModel,
        ViewerMessage.Loaded({
          instance: 'x',
          path: '/work/two-colour.gcode.3mf',
          name: 'two-colour.gcode.3mf',
          format: 'gcode.3mf',
          triangles: 0,
          sizeBytes: 0,
          filaments: 0,
          notes: [],
          parts: [],
        }),
      )
        .expectExact(LoadSetup.make(), LoadTrays.make(), LoadSlice.make({ path: '/work/two-colour.gcode.3mf' }))
        .resolve(LoadSetup, ViewerMessage.SetupRead({ setup }))
        .resolve(LoadTrays, ViewerMessage.TraysUnavailable({ reason: 'absent' }))
        .resolve(LoadSlice, ViewerMessage.SliceReadFailed({ message: 'the file is gone' }))
        .expect(Locator.attr('data-print3d-tab'))
        .toBeAbsent()
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('Could not read the sliced file: the file is gone')
    }),
  )
})

const dialogProps = {
  file: '/work/two-colour.gcode.3mf',
  name: 'two-colour.gcode.3mf',
  sliced: '0.20mm Standard @BBL X1C · Textured PEI Plate',
  estimate: '1h 58m 48s · 20.99 g',
  filaments: [
    { index: 1, material: 'PLA', colour: '#161616', grams: 10.31, slot: null },
    { index: 2, material: 'PLA', colour: '#F98C36', grams: 10.68, slot: null },
  ],
}

const printer = fixtureStatus.printer

describe('the Print… dialog', () => {
  it.effect('reminds the AMS, pre-selects A1 and A2, shows the plan’s checks, and prints only on the person’s press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PrintDialogNoDeps, dialogProps)
      const input = { printerId: 'x1c', file: dialogProps.file, bedLeveling: true, flowCalibration: false, timelapse: false }
      const plan = (ready: boolean) => ({
        printer,
        file: dialogProps.file,
        plate: 1,
        filaments: [],
        amsMapping: [0, 1],
        useAms: true,
        bedLeveling: true,
        flowCalibration: false,
        timelapse: false,
        checks: [{ name: 'Filament 2 from A2', ok: ready, detail: ready ? 'A2 holds PLA' : 'A3 holds PETG' }],
        ready,
      })
      s.expectExact(ListPrinters.make())
        .resolve(ListPrinters, PrintDialogMessage.Listed({ printers: [printer] }))
        .expectExact(ReadStatus.make({ printerId: 'x1c' }))
        .resolve(ReadStatus, PrintDialogMessage.Status({ status: fixtureStatus }))
        .expectExact(
          PreviewPrint.make({
            ...input,
            trays: [
              { filament: 1, slot: 'A1' },
              { filament: 2, slot: 'A2' },
            ],
          }),
        )
        .expect(Locator.attr('data-print3d-ams-unit', 'A'))
        .toHaveText(/AMS A.*humidity 2\/5.*A1.*PLA #161616.*82 % left.*A3.*PETG #161616.*37 % left/u)
        // A tray of another material is shown, not offered.
        .expect(Locator.attr('data-print3d-pick-tray', '2:A3'))
        .toBeDisabled()
        .expect(Locator.attr('data-print3d-print-send', ''))
        .toBeDisabled()
        .resolve(PreviewPrint, PrintDialogMessage.Planned({ plan: plan(true) }))
        .expect(Locator.attr('data-print3d-checks', 'ready'))
        .toExist()
        .click(Locator.attr('data-print3d-pick-tray', '2:A4'))
        .expectExact(
          PreviewPrint.make({
            ...input,
            trays: [
              { filament: 1, slot: 'A1' },
              { filament: 2, slot: 'A4' },
            ],
          }),
        )
        .resolve(PreviewPrint, PrintDialogMessage.Planned({ plan: plan(true) }))
        .click(Locator.attr('data-print3d-print-send', ''))
        .expectExact(
          SendPrint.make({
            ...input,
            trays: [
              { filament: 1, slot: 'A1' },
              { filament: 2, slot: 'A4' },
            ],
          }),
        )
        .resolve(SendPrint, PrintDialogMessage.Sent({ sent: true, remoteName: 'two-colour.gcode.3mf', plan: plan(true) }))
        .emitted({ _tag: 'Printed', printer: 'Workshop X1C', remoteName: 'two-colour.gcode.3mf' })
        .expect(Locator.attr('data-print3d-print-result', 'sent'))
        .toHaveText('Sent to Workshop X1C as two-colour.gcode.3mf: the print starts now.')
    }),
  )

  it.effect('Escape closes it wherever focus is', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PrintDialogNoDeps, dialogProps)
      s.resolve(ListPrinters, PrintDialogMessage.Listed({ printers: [printer] }))
      s.resolve(ReadStatus, PrintDialogMessage.Status({ status: fixtureStatus }))
      s.resolve(PreviewPrint, PrintDialogMessage.PlanFailed({ message: 'not checked in this test' }))
      s.childEmit(Dialog, 'print3d-print', DialogEvents.RequestedClose({ reason: 'escape-key' }))
      s.emitted(PrintDialogEvents.Closed())
    }),
  )

  it.effect('without the printers plugin it names the one step, and with no printer it says how to add one', () =>
    Effect.gen(function* () {
      const absent = yield* HtmlScene.make(PrintDialogNoDeps, dialogProps)
      absent
        .resolve(ListPrinters, PrintDialogMessage.ListFailed({ message: 'printers.list is not registered in this generation', absent: true }))
        .expect(Locator.attr('data-print3d-print-state', 'absent'))
        .toHaveText(/notre plugins enable printers/u)
        .expect(Locator.attr('data-print3d-print-send', ''))
        .toBeDisabled()
      const none = yield* HtmlScene.make(PrintDialogNoDeps, dialogProps)
      none
        .resolve(ListPrinters, PrintDialogMessage.Listed({ printers: [] }))
        .expect(Locator.attr('data-print3d-print-state', 'none'))
        .toHaveText(/notre help printers/u)
    }),
  )

  it('keeps a person’s tray pick while the tray is loaded, and falls back to the recommendation when it is not', () => {
    assert.deepStrictEqual(traysOf(dialogProps.filaments, fixtureStatus, { '2': 'A4' }), [
      { filament: 1, slot: 'A1' },
      { filament: 2, slot: 'A4' },
    ])
    assert.deepStrictEqual(traysOf(dialogProps.filaments, fixtureStatus, { '2': 'B3' }), [
      { filament: 1, slot: 'A1' },
      { filament: 2, slot: 'A2' },
    ])
    assert.deepStrictEqual(traysOf(dialogProps.filaments, null, {}), [])
  })
})

describe('the transcript card', () => {
  it('reads a model call and a slice call into one line and the file its button opens', () => {
    assert.deepInclude(
      factsOf({
        tool: 'print3d.models',
        input: { path: 'a.stl' },
        output: { path: '/w/a.stl', name: 'a.stl', triangles: 1200, parts: [{}, {}], format: 'stl' },
        isError: false,
      }),
      { file: '/w/a.stl', line: 'STL · 1,200 triangles · 2 part(s)', failed: false },
    )
    const slice = factsOf({
      tool: 'print3d.slice',
      input: { path: 'a.stl' },
      output: {
        output: '/w/a.gcode.3mf',
        name: 'a.gcode.3mf',
        printer: 'Bambu Lab X1 Carbon 0.4 nozzle',
        process: '0.20mm Standard @BBL X1C',
        time: '34m 5s',
        layers: 100,
        grams: 12.5,
        filaments: [{ index: 1, material: 'PLA', colour: '#161616', grams: 12.5 }],
      },
      isError: false,
    })
    assert.deepInclude(slice, { file: '/w/a.gcode.3mf', line: '34m 5s · 100 layers · 12.5 g · 0.20mm Standard @BBL X1C' })
    assert.deepInclude(factsOf({ tool: 'print3d.slice', input: { path: 'a.stl' }, output: { _tag: 'Print3dSliceRefused' }, isError: true }), {
      failed: true,
      file: 'a.stl',
    })
  })
})
