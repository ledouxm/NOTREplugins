import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Catalog } from '../src/catalog.ts'
import type { PrinterStatus } from '../src/contracts.ts'
import { SlicedFiles } from '../src/gcode3mf.ts'
import { FrameReader, Mqtt } from '../src/mqtt.ts'
import { PrintPlanner } from '../src/plan.ts'
import { BambuReport } from '../src/report.ts'
import { x1cReport } from './fake-printer.ts'
import { slicedFile, zipOf } from './sliced-file.ts'

/**
 * The plugin's pure core: the MQTT codec, report merging into the contract's status, a sliced file's metadata and the
 * print plan's checks. No socket, no process.
 */

describe('MQTT codec', () => {
  it('encodes CONNECT, SUBSCRIBE and PUBLISH that decode back to what was sent', () => {
    const reader = new FrameReader()
    const bytes = [
      Mqtt.encode.connect({ clientId: 'notrecode-1', username: 'bblp', password: 'code1234', keepAliveSeconds: 60 }),
      Mqtt.encode.subscribe(7, 'device/SERIAL/report'),
      Mqtt.encode.publish('device/SERIAL/request', '{"pushing":{"command":"pushall"}}'),
    ]
    const all = new Uint8Array(bytes.reduce((total, part) => total + part.length, 0))
    let at = 0
    for (const part of bytes) {
      all.set(part, at)
      at += part.length
    }
    // Split mid-frame: the reader keeps the tail until the next chunk completes it.
    const frames = [...reader.push(all.subarray(0, 25)), ...reader.push(all.subarray(25))]
    assert.deepStrictEqual(
      frames.map(frame => frame.type),
      [Mqtt.type.connect, Mqtt.type.subscribe, Mqtt.type.publish],
    )
    const [connect, subscribe, publish] = frames
    if (connect === undefined || subscribe === undefined || publish === undefined) return assert.fail('three frames')
    assert.deepInclude(Mqtt.decodeConnect(connect), { protocol: 'MQTT', clientId: 'notrecode-1', username: 'bblp', password: 'code1234', keepAlive: 60 })
    assert.deepStrictEqual(Mqtt.decodeSubscribe(subscribe), { packetId: 7, topic: 'device/SERIAL/report' })
    const message = Mqtt.decodePublish(publish)
    assert.strictEqual(message.topic, 'device/SERIAL/request')
    assert.strictEqual(new TextDecoder().decode(message.payload), '{"pushing":{"command":"pushall"}}')
  })

  it('encodes a remaining length past 127 bytes in two bytes, as a full report needs', () => {
    const payload = 'x'.repeat(20_000)
    const frame = new FrameReader().push(Mqtt.encode.publish('t', payload))[0]
    if (frame === undefined) return assert.fail('one frame')
    assert.strictEqual(new TextDecoder().decode(Mqtt.decodePublish(frame).payload).length, 20_000)
  })

  it('refuses a frame that declares more than the reader allows, instead of buffering it', () => {
    assert.throws(() => new FrameReader(1024).push(Mqtt.encode.publish('t', 'x'.repeat(4096))), /larger than/u)
  })

  it('names the CONNACK refusals a person can act on', () => {
    assert.match(Mqtt.refusal(4), /access code is wrong/u)
    assert.match(Mqtt.refusal(99), /code 99/u)
  })
})

const presetFor = (filamentId: string | null) => Catalog.presetFor({ filamentId, model: 'X1C', known: undefined })

describe('Bambu reports', () => {
  it('summarises a full report as the contract: state, temperatures, four trays with colour, remaining and the active one', () => {
    const summary = BambuReport.summarize(x1cReport, presetFor)
    assert.strictEqual(summary.state, 'idle')
    assert.deepStrictEqual(summary.temperatures, { nozzle: 24.5, nozzleTarget: 0, bed: 23.9, bedTarget: 0, chamber: 22 })
    assert.strictEqual(summary.error, null)
    const unit = summary.ams[0]
    if (unit === undefined) return assert.fail('one AMS unit')
    assert.strictEqual(unit.label, 'A')
    assert.strictEqual(unit.humidity, 4)
    assert.deepStrictEqual(
      unit.trays.map(tray => [tray.slot, tray.mapping, tray.material, tray.colour, tray.remaining, tray.active, tray.empty, tray.preset]),
      [
        ['A1', 0, 'PLA', '#F2754E', 80, true, false, 'Bambu PLA Basic @BBL X1C'],
        ['A2', 1, 'PETG', '#000000', null, false, false, 'Bambu PETG HF @BBL X1C'],
        ['A3', 2, 'PLA', '#FFFFFF', 35, false, false, 'Bambu PLA Matte @BBL X1C'],
        ['A4', 3, null, null, null, false, true, null],
      ],
    )
    assert.deepInclude(summary.external, { slot: 'Ext', mapping: null, material: 'TPU', colour: '#00AE42' })
  })

  it('merges a partial report into the last one: a tray by id, a temperature by field, the rest kept', () => {
    const base = BambuReport.parse(JSON.stringify({ print: x1cReport }))
    if (base === undefined) return assert.fail('a report')
    const delta = BambuReport.parse(
      JSON.stringify({
        print: {
          nozzle_temper: 215,
          gcode_state: 'RUNNING',
          subtask_name: 'cube',
          mc_percent: 42,
          layer_num: 12,
          total_layer_num: 100,
          mc_remaining_time: 33,
          ams: { tray_now: '2', ams: [{ id: '0', tray: [{ id: '2', remain: 30 }] }] },
        },
      }),
    )
    if (delta === undefined) return assert.fail('a delta')
    const summary = BambuReport.summarize(BambuReport.merge(base, delta), presetFor)
    assert.strictEqual(summary.state, 'printing')
    assert.strictEqual(summary.temperatures.nozzle, 215)
    assert.strictEqual(summary.temperatures.bed, 23.9, 'a field the delta does not name is kept')
    assert.deepStrictEqual(summary.job, { name: 'cube', progress: 42, layer: 12, layers: 100, remainingMinutes: 33 })
    const trays = summary.ams[0]?.trays ?? []
    assert.lengthOf(trays, 4, 'a tray delta merges into its tray, it does not replace the list')
    assert.deepInclude(trays[2], { slot: 'A3', remaining: 30, material: 'PLA', active: true })
    assert.isFalse(trays[0]?.active, 'the active tray moved')
  })

  it('reads a printer error as its code and where to look, and ignores a payload that is not a report', () => {
    const summary = BambuReport.summarize({ print_error: 50348044 }, presetFor)
    assert.match(summary.error ?? '', /0300_400C/u)
    assert.isUndefined(BambuReport.parse('{"system":{"command":"ledctrl"}}'))
    assert.isUndefined(BambuReport.parse('not json'))
  })

  it('maps a filament id to the preset installed for this printer, and unknown when the slicer does not ship it', () => {
    assert.strictEqual(Catalog.presetFor({ filamentId: 'GFA00', model: 'P1S', known: new Set(['Bambu PLA Basic @BBL X1C']) }), 'Bambu PLA Basic @BBL X1C')
    assert.strictEqual(Catalog.presetFor({ filamentId: 'GFA00', model: 'A1', known: undefined }), 'Bambu PLA Basic @BBL A1')
    assert.isNull(Catalog.presetFor({ filamentId: 'GFA00', model: 'X1C', known: new Set(['Something else']) }))
    assert.isNull(Catalog.presetFor({ filamentId: 'NOPE', model: 'X1C', known: undefined }))
  })
})

const printer = (overrides: Partial<PrinterStatus> = {}): PrinterStatus => {
  const summary = BambuReport.summarize(x1cReport, presetFor)
  return {
    printer: {
      id: 'p-1',
      name: 'Atelier',
      provider: 'bambu',
      model: 'X1C',
      host: '127.0.0.1',
      machinePreset: 'Bambu Lab X1 Carbon 0.4 nozzle',
      camera: true,
      connection: 'connected',
    },
    state: 'idle',
    job: null,
    temperatures: summary.temperatures,
    error: null,
    ams: summary.ams,
    external: summary.external,
    reportedAt: 1,
    ...overrides,
  }
}

const planOf = (input: {
  readonly file: Uint8Array
  readonly status?: PrinterStatus
  readonly trays: ReadonlyArray<{ readonly filament: number; readonly slot: string }>
}) =>
  Effect.gen(function* () {
    const read = yield* SlicedFiles.read(input.file).pipe(
      Effect.map(file => ({ ok: true as const, file })),
      Effect.catch(error => Effect.succeed({ ok: false as const, reason: error.message })),
    )
    return PrintPlanner.plan({
      status: input.status ?? printer(),
      file: '/work/cube.gcode.3mf',
      sliced: read,
      plate: 1,
      trays: input.trays,
      bedLeveling: true,
      flowCalibration: false,
      timelapse: false,
    })
  })

const failed = (plan: { readonly checks: ReadonlyArray<{ readonly name: string; readonly ok: boolean; readonly detail: string }> }) =>
  plan.checks.filter(check => !check.ok).map(check => `${check.name}: ${check.detail}`)

describe('print plan', () => {
  const pla = slicedFile({ printerModel: 'Bambu Lab X1 Carbon', filaments: [{ id: 1, type: 'PLA', color: '#F2754E', idx: 'GFA00', grams: 12.5 }] })

  it.effect('reads a sliced file’s printer, plate and filaments from its metadata, without inflating the G-code', () =>
    Effect.gen(function* () {
      const file = yield* SlicedFiles.read(pla)
      assert.strictEqual(file.printerModel, 'Bambu Lab X1 Carbon')
      assert.deepStrictEqual(file.plates[0]?.filaments, [{ id: 1, filamentId: 'GFA00', material: 'PLA', colour: '#F2754E', grams: 12.5 }])
      assert.strictEqual(file.plates[0]?.seconds, 1800)
      const plain = yield* Effect.flip(SlicedFiles.read(zipOf({ '3D/3dmodel.model': '<model/>' })))
      assert.match(plain.message, /not sliced/u)
    }),
  )

  it.effect('is ready for a PLA file on a PLA tray of an idle, connected X1C, mapping filament 1 to that tray', () =>
    Effect.gen(function* () {
      const plan = yield* planOf({ file: pla, trays: [{ filament: 1, slot: 'A3' }] })
      assert.deepStrictEqual(failed(plan), [])
      assert.isTrue(plan.ready)
      assert.deepStrictEqual(plan.amsMapping, [2])
      assert.isTrue(plan.useAms)
      assert.deepInclude(plan.filaments[0], { filament: 1, slot: 'A3', fileMaterial: 'PLA', trayMaterial: 'PLA', grams: 12.5 })
    }),
  )

  it.effect('refuses, naming the fix, a tray of another material, an empty tray, a busy or offline printer and a file for another printer', () =>
    Effect.gen(function* () {
      const petg = yield* planOf({ file: pla, trays: [{ filament: 1, slot: 'A2' }] })
      assert.isFalse(petg.ready)
      assert.match(failed(petg).join('\n'), /A2 holds PETG, the file expects PLA; pick A1 or A3/u)
      const empty = yield* planOf({ file: pla, trays: [{ filament: 1, slot: 'A4' }] })
      assert.match(failed(empty).join('\n'), /A4 is empty/u)
      const busy = yield* planOf({ file: pla, status: printer({ state: 'printing' }), trays: [{ filament: 1, slot: 'A1' }] })
      assert.match(failed(busy).join('\n'), /Printer idle: Atelier is printing; wait/u)
      const offline = yield* planOf({
        file: pla,
        status: printer({ printer: { ...printer().printer, connection: 'offline' } }),
        trays: [{ filament: 1, slot: 'A1' }],
      })
      assert.match(failed(offline).join('\n'), /Printer online: Atelier is offline/u)
      const a1 = slicedFile({ printerModel: 'Bambu Lab A1', filaments: [{ id: 1, type: 'PLA', color: '#FFFFFF', idx: 'GFA00', grams: 3 }] })
      assert.match(
        failed(yield* planOf({ file: a1, trays: [{ filament: 1, slot: 'A1' }] })).join('\n'),
        /sliced for Bambu Lab A1, but Atelier is a Bambu Lab X1 Carbon/u,
      )
      const notSliced = yield* planOf({ file: zipOf({ '3D/3dmodel.model': '' }), trays: [{ filament: 1, slot: 'A1' }] })
      assert.match(failed(notSliced).join('\n'), /Sliced file: .*not sliced/u)
    }),
  )

  it.effect('maps two filaments to two trays across the project’s filament list, and refuses the external spool for them', () =>
    Effect.gen(function* () {
      const two = slicedFile({
        printerModel: 'Bambu Lab X1 Carbon',
        projectFilaments: 4,
        filaments: [
          { id: 1, type: 'PLA', color: '#F2754E', idx: 'GFA00', grams: 5 },
          { id: 3, type: 'PLA', color: '#FFFFFF', idx: 'GFA01', grams: 2 },
        ],
      })
      const plan = yield* planOf({
        file: two,
        trays: [
          { filament: 1, slot: 'A1' },
          { filament: 3, slot: 'A3' },
        ],
      })
      assert.isTrue(plan.ready, failed(plan).join('\n'))
      assert.deepStrictEqual(plan.amsMapping, [0, -1, 2, -1], 'one entry per project filament, -1 where unused')
      const tpu = slicedFile({ printerModel: 'Bambu Lab X1 Carbon', filaments: [{ id: 1, type: 'TPU', color: '#00AE42', idx: 'GFU01', grams: 5 }] })
      const external = yield* planOf({ file: tpu, trays: [{ filament: 1, slot: 'Ext' }] })
      assert.isTrue(external.ready, failed(external).join('\n'))
      assert.isFalse(external.useAms, 'one filament from the external spool prints without the AMS')
      assert.deepStrictEqual(external.amsMapping, [])
      const missing = yield* planOf({ file: two, trays: [{ filament: 1, slot: 'A1' }] })
      assert.match(failed(missing).join('\n'), /Filament 3 \(PLA #FFFFFF\): no tray chosen; pick A1 or A3/u)
    }),
  )

  it('writes the project_file request Bambu Studio sends, with the mapping and the flags', () => {
    const request = JSON.parse(
      PrintPlanner.projectFile({
        plan: {
          ...PrintPlanner.plan({
            status: printer(),
            file: '/w/a.gcode.3mf',
            sliced: { ok: false, reason: 'x' },
            plate: 1,
            trays: [],
            bedLeveling: false,
            flowCalibration: true,
            timelapse: true,
          }),
          amsMapping: [3],
          useAms: true,
        },
        remoteName: 'a.gcode.3mf',
        sequenceId: '9',
      }),
    )
    assert.deepInclude(request.print, {
      command: 'project_file',
      param: 'Metadata/plate_1.gcode',
      url: 'file:///sdcard/a.gcode.3mf',
      ams_mapping: [3],
      use_ams: true,
      bed_leveling: false,
      flow_cali: true,
      timelapse: true,
      sequence_id: '9',
    })
    assert.strictEqual(PrintPlanner.remoteName('/x/My Part (v2)!.gcode.3mf'), 'My_Part_v2_.gcode.3mf')
  })
})
