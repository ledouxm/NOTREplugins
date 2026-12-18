// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { Catalog } from '../src/catalog.ts'
import type { PrinterStatus, PrinterSummary } from '../src/contracts.ts'
import { BambuReport } from '../src/report.ts'
import { LinkCamera, PlayCamera, PrintersMessage, PrintersPanelNoDeps, ReadPrinters, SavePrinter } from '../src/ui/panel.ts'
import { openPrintersCommand, printersPanel } from '../src/ui-metadata.ts'
import { x1cReport } from './fake-printer.ts'

/**
 * The printers panel drawn from data: the first read, the empty state that names its one step, a live status (state,
 * job, temperatures, the AMS spools), the camera started on a press with its MP4 → MJPEG fallback, and two panels that
 * keep their own printer, camera and form.
 */

const summary: PrinterSummary = {
  id: 'p-1',
  name: 'Atelier',
  provider: 'bambu',
  model: 'X1C',
  host: '192.168.1.55',
  machinePreset: 'Bambu Lab X1 Carbon 0.4 nozzle',
  camera: true,
  connection: 'connected',
}

const statusOf = (over: Partial<PrinterStatus> = {}): PrinterStatus => {
  const report = BambuReport.summarize(x1cReport, filamentId => Catalog.presetFor({ filamentId, model: 'X1C', known: undefined }))
  return {
    printer: summary,
    state: 'idle',
    job: null,
    temperatures: report.temperatures,
    error: null,
    ams: report.ams,
    external: report.external,
    reportedAt: 1,
    ...over,
  }
}

const listed = (printers: ReadonlyArray<PrinterSummary>, wanted = '') => PrintersMessage.ListRead({ instance: 'p', printers, wanted })

describe('the printers panel', () => {
  it('opens beside the thread, one tab per printer, from the palette', () => {
    assert.deepInclude(printersPanel, { id: 'printers.panel', opensIn: 'right', multiple: true, instanceKey: 'printerId' })
    // Prebuilt in the plugin's own ui/ folder (node --run build), so a page that does not bundle printers draws it.
    assert.deepStrictEqual(printersPanel.source, { _tag: 'Island', module: 'notrecode-plugin-printers/ui/panel', path: 'ui/panel.js', style: 'ui/panel.css' })
    assert.strictEqual(openPrintersCommand.run.kind, 'printers.panel')
  })

  it.effect('reads before it claims, and with no printer names the one step: the form that adds it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PrintersPanelNoDeps, {})
      s.expectHas(ReadPrinters.make())
      s.expect(Locator.attr('data-panel-loading', '')).toExist()
      s.resolve(ReadPrinters, listed([]))
      s.expect(Locator.attr('data-printers-empty', '')).toExist()
      s.click(Locator.text('Add a printer'))
      s.expect(Locator.attr('data-printer-form', 'add')).toExist()
      s.click(Locator.attr('data-printer-save', ''))
      s.expect(Locator.text('Enter a name, the address, the serial, the access code.')).toExist()
      s.type(Locator.attr('data-printer-field', 'name'), 'Atelier')
      s.type(Locator.attr('data-printer-field', 'host'), '192.168.1.55')
      s.type(Locator.attr('data-printer-field', 'serial'), 'secret:BAMBU_X1C_SERIAL')
      s.type(Locator.attr('data-printer-field', 'accessCode'), 'secret:BAMBU_X1C')
      s.click(Locator.attr('data-printer-save', ''))
      s.expectHas(
        SavePrinter.make({
          printerId: '',
          remove: false,
          form: {
            mode: 'add',
            name: 'Atelier',
            model: 'X1C',
            host: '192.168.1.55',
            serial: 'secret:BAMBU_X1C_SERIAL',
            accessCode: 'secret:BAMBU_X1C',
            saving: false,
            confirmRemove: false,
            error: '',
          },
        }),
      )
      s.resolve(SavePrinter, PrintersMessage.Saved({ printerId: 'p-1' }))
      s.emitted(IslandEvents.ParamsChanged({ params: { printerId: 'p-1' } }))
      s.resolve(ReadPrinters, listed([summary], 'p-1'))
      s.emitted(IslandEvents.TitleChanged({ title: 'Atelier' }))
      s.expect(Locator.attr('data-printer-form', 'add')).toBeAbsent()
    }),
  )

  it.effect('draws the live status: state, job, temperatures and the four AMS spools with the one feeding', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PrintersPanelNoDeps, {})
      s.resolve(ReadPrinters, listed([summary]))
      s.emitted(IslandEvents.TitleChanged({ title: 'Atelier' }))
      s.subscription(
        'watch:"p-1"',
        PrintersMessage.Watched({ status: statusOf({ state: 'printing', job: { name: 'cube', progress: 42, layer: 30, layers: 100, remainingMinutes: 75 } }) }),
      )
      s.expect(Locator.attr('data-printer-state', 'printing')).toHaveText('Printing')
      s.expect(Locator.attr('data-printer-job', 'cube')).toHaveText(/42 % · layer 30\/100/u)
      s.expect(Locator.attr('data-printer-job', 'cube')).toHaveText(/1 h 15 min left/u)
      s.expect(Locator.attr('data-printer-temp', 'nozzle')).toHaveText(/25 °C/u)
      s.expect(Locator.attr('data-printer-tray', 'A1')).toHaveText(/PLA Basic/u)
      s.expect(Locator.attr('data-printer-tray', 'A1')).toHaveText(/Feeding/u)
      s.expect(Locator.attr('data-printer-tray', 'A4')).toHaveText(/Empty/u)
      s.expect(Locator.attr('data-printer-ams', 'A')).toHaveText(/humidity 4\/5/u)
      s.expect(Locator.attr('data-printer-ams', 'Ext')).toHaveText(/TPU/u)
      s.subscription(
        'watch:"p-1"',
        PrintersMessage.Watched({ status: statusOf({ printer: { ...summary, connection: 'error' }, error: 'Atelier refused the login' }) }),
      )
      s.expect(Locator.attr('data-printer-state', 'error')).toHaveText('Cannot connect')
      s.expect(Locator.text('Atelier refused the login')).toExist()
    }),
  )

  it.effect('starts the camera on a press, falls back to MJPEG when the video cannot play, and stops it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PrintersPanelNoDeps, {})
      s.resolve(ReadPrinters, listed([summary]))
      s.emitted(IslandEvents.TitleChanged({ title: 'Atelier' }))
      s.subscription('watch:"p-1"', PrintersMessage.Watched({ status: statusOf() }))
      s.expect(Locator.attr('data-printer-camera', 'video')).toBeAbsent()
      s.click(Locator.attr('data-printer-camera-start', ''))
      s.expectHas(LinkCamera.make({ printerId: 'p-1', quality: 'medium', format: 'mp4' }))
      s.resolve(LinkCamera, PrintersMessage.CameraLinked({ url: '/plugins/printers/camera/p-1?token=t&format=mp4', format: 'mp4' }))
      s.expectMount(PlayCamera({ url: '/plugins/printers/camera/p-1?token=t&format=mp4' }))
      s.expect(Locator.attr('data-printer-camera', 'video')).toExist()
      s.fire(Locator.attr('data-printer-camera', 'video'), 'error')
      s.expectHas(LinkCamera.make({ printerId: 'p-1', quality: 'medium', format: 'mjpeg' }))
      s.resolve(LinkCamera, PrintersMessage.CameraLinked({ url: '/plugins/printers/camera/p-1?token=u&format=mjpeg', format: 'mjpeg' }))
      s.expectMount(PlayCamera({ url: '/plugins/printers/camera/p-1?token=u&format=mjpeg' }))
      s.expect(Locator.attr('data-printer-camera', 'mjpeg')).toExist()
      // Right above the job line, a bare "Stop" read as stopping the print (owner journey, 2026-12-07).
      s.expect(Locator.attr('data-printer-camera-stop', '')).toHaveText('Stop video')
      s.click(Locator.attr('data-printer-camera-stop', ''))
      s.expect(Locator.attr('data-printer-camera', 'mjpeg')).toBeAbsent()
    }),
  )

  it.effect('two panels keep their own camera, quality and form', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(PrintersPanelNoDeps, {})
      const second = yield* HtmlScene.make(PrintersPanelNoDeps, {})
      for (const scene of [first, second]) {
        scene.resolve(ReadPrinters, listed([summary]))
        scene.emitted(IslandEvents.TitleChanged({ title: 'Atelier' }))
        scene.subscription('watch:"p-1"', PrintersMessage.Watched({ status: statusOf() }))
      }
      first.click(Locator.attr('data-printer-quality', 'high'))
      first.click(Locator.attr('data-printer-camera-start', ''))
      first.expectHas(LinkCamera.make({ printerId: 'p-1', quality: 'high', format: 'mp4' }))
      first.resolve(LinkCamera, PrintersMessage.CameraLinked({ url: '/plugins/printers/camera/p-1?token=t&format=mp4', format: 'mp4' }))
      first.expectMount(PlayCamera({ url: '/plugins/printers/camera/p-1?token=t&format=mp4' }))
      first.expect(Locator.attr('data-printer-camera', 'video')).toExist()
      second.expect(Locator.attr('data-printer-camera', 'video')).toBeAbsent()
      second.expect(Locator.attr('data-printer-quality', 'medium')).toHaveAttribute('aria-pressed', 'true')
      second.expect(Locator.attr('data-printer-camera-start', '')).toExist()
      second.click(Locator.attr('data-printer-edit', ''))
      second.expect(Locator.attr('data-printer-form', 'edit')).toExist()
      first.expect(Locator.attr('data-printer-form', 'edit')).toBeAbsent()
      second.expect(Locator.attr('data-printer-field', 'host')).toHaveValue('192.168.1.55')
    }),
  )
})
