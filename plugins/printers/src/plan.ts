import type { AmsTray, PrintCheck, PrinterStatus, PrintPlan, TrayChoice } from './contracts.ts'
import { Catalog } from './catalog.ts'
import type { SlicedFile } from './gcode3mf.ts'

/**
 * The checks `printers.print` runs before it sends anything, as data: each one says what it compared and, when it
 * fails, what to change. Pure: the file is already read and the printer's status already known.
 *
 * Provenance: DSH `@dshfiles/orca-slicer` `src/print-plan.ts` (MIT, read 2026-12-07): the busy states, the material
 * comparison, the external-spool rule for multi-filament files, the `ams_mapping` numbers and the SD-card name.
 */

const sameMaterial = (left: string | null, right: string | null) => left !== null && right !== null && left.trim().toUpperCase() === right.trim().toUpperCase()

/** A name the printer's storage accepts: letters, digits, `._-`, at most 60, always `.gcode.3mf`. */
const remoteName = (file: string) => {
  const base = (file.split('/').at(-1) ?? file).replace(/\.gcode\.3mf$/iu, '').replace(/\.3mf$/iu, '')
  const safe = base
    .replace(/[^A-Za-z0-9._-]+/gu, '_')
    .replace(/^[._]+/u, '')
    .slice(0, 60)
  return `${safe === '' ? 'notrecode-print' : safe}.gcode.3mf`
}

interface PlanInput {
  readonly status: PrinterStatus
  readonly file: string
  /** The file read, or why it could not be. */
  readonly sliced: { readonly ok: true; readonly file: SlicedFile } | { readonly ok: false; readonly reason: string }
  readonly plate: number
  readonly trays: ReadonlyArray<TrayChoice>
  readonly bedLeveling: boolean
  readonly flowCalibration: boolean
  readonly timelapse: boolean
}

const check = (name: string, ok: boolean, detail: string): PrintCheck => ({ name, ok, detail })

const plan = (input: PlanInput): PrintPlan => {
  const { status } = input
  const name = status.printer.name
  const checks: Array<PrintCheck> = []
  const online = status.printer.connection === 'connected'
  checks.push(
    check(
      'Printer online',
      online,
      online ? `${name} is connected` : `${name} is ${status.printer.connection}; check it is on and on the LAN, then refresh its status`,
    ),
  )
  const busy = status.state === 'printing' || status.state === 'paused' || status.state === 'preparing'
  checks.push(
    check(
      'Printer idle',
      online && !busy,
      busy
        ? `${name} is ${status.state}; wait until its job ends, or stop it first`
        : online
          ? `${name} is ${status.state}`
          : 'unknown while the printer is offline',
    ),
  )
  const isSliced = /\.gcode\.3mf$/iu.test(input.file)
  const sliced = input.sliced.ok ? input.sliced.file : undefined
  checks.push(
    check(
      'Sliced file',
      isSliced && sliced !== undefined,
      !isSliced
        ? `${input.file} is not a .gcode.3mf; slice the model first (print3d.slice) and print its output`
        : input.sliced.ok
          ? `${input.file}`
          : input.sliced.reason,
    ),
  )
  const wanted = Catalog.printerModel(status.printer.model)
  if (sliced !== undefined) {
    const matches = wanted !== null && sliced.printerModel === wanted
    checks.push(
      check(
        'Sliced for this printer',
        matches,
        matches
          ? `sliced for a ${wanted}`
          : `the file was sliced for ${sliced.printerModel ?? 'an unknown printer'}, but ${name} is a ${wanted ?? status.printer.model}; slice it again with the ${status.printer.machinePreset ?? wanted ?? 'printer’s'} preset`,
      ),
    )
  }
  const plate = sliced?.plates.find(each => each.index === input.plate)
  if (sliced !== undefined)
    checks.push(
      check(
        'Plate',
        plate !== undefined,
        plate === undefined
          ? `the file has no plate ${input.plate}; it has ${sliced.plates.map(each => each.index).join(', ') || 'none'}`
          : `plate ${input.plate}, ${plate.filaments.length} filament(s)`,
      ),
    )
  const loaded: ReadonlyArray<AmsTray> = [...status.ams.flatMap(unit => unit.trays), ...(status.external === null ? [] : [status.external])]
  const fileFilaments = plate?.filaments ?? []
  /** Every filament the file uses, else the ones the caller named (a file that could not be read). */
  const numbers = fileFilaments.length > 0 ? fileFilaments.map(each => each.id) : input.trays.map(each => each.filament)
  const rows = numbers.map(filament => {
    const fromFile = fileFilaments.find(each => each.id === filament)
    const slot = input.trays.find(each => each.filament === filament)?.slot ?? ''
    const tray = loaded.find(each => each.slot.toUpperCase() === slot.toUpperCase())
    return { filament, fromFile, slot, tray }
  })
  for (const row of rows) {
    const material = row.fromFile?.material ?? null
    const colour = row.fromFile?.colour ?? null
    const what = `Filament ${row.filament}${material === null ? '' : ` (${material}${colour === null ? '' : ` ${colour}`})`}`
    const options = loaded
      .filter(tray => !tray.empty && (row.fromFile === undefined || sameMaterial(tray.material, row.fromFile.material)))
      .map(tray => tray.slot)
    const pick = options.length === 0 ? 'load a spool of that material' : `pick ${options.join(' or ')}`
    if (row.slot === '') checks.push(check(what, false, `no tray chosen; ${pick}`))
    else if (row.tray === undefined) checks.push(check(what, false, `${row.slot} is not a tray of ${name}; ${pick}`))
    else if (row.tray.empty) checks.push(check(what, false, `${row.slot} is empty; ${pick}`))
    else if (row.fromFile !== undefined && !sameMaterial(row.tray.material, row.fromFile.material))
      checks.push(
        check(
          what,
          false,
          `${row.slot} holds ${row.tray.material ?? 'an unknown material'}, the file expects ${row.fromFile.material ?? 'another'}; ${pick}, or slice again`,
        ),
      )
    else if (rows.length > 1 && row.tray.mapping === null)
      checks.push(
        check(what, false, 'the external spool cannot feed a multi-filament print (only the AMS switches filaments); load it in an AMS tray and pick that'),
      )
    else
      checks.push(
        check(
          what,
          true,
          `from ${row.slot}${row.tray.material === null ? '' : ` (${row.tray.material}${row.tray.colour === null ? '' : ` ${row.tray.colour}`})`}`,
        ),
      )
  }
  if (sliced !== undefined && rows.length === 0) checks.push(check('Filaments', false, 'the plate uses no filament the file lists; slice it again'))
  const extras = input.trays.filter(each => !numbers.includes(each.filament))
  if (extras.length > 0)
    checks.push(
      check('Tray choices', false, `the file has no filament ${extras.map(each => each.filament).join(', ')}; choose one tray per filament the file uses`),
    )
  const external = rows.length === 1 && rows[0]?.tray?.mapping === null
  const length = Math.max(sliced?.projectFilaments ?? 0, ...rows.map(row => row.filament))
  const amsMapping = external ? [] : Array.from({ length }, (_, index) => rows.find(row => row.filament === index + 1)?.tray?.mapping ?? -1)
  const filaments = rows.map(row => ({
    filament: row.filament,
    slot: row.slot,
    fileMaterial: row.fromFile?.material ?? null,
    fileColour: row.fromFile?.colour ?? null,
    trayMaterial: row.tray?.material ?? null,
    trayColour: row.tray?.colour ?? null,
    grams: row.fromFile?.grams ?? null,
  }))
  return {
    printer: status.printer,
    file: input.file,
    plate: input.plate,
    filaments,
    amsMapping,
    useAms: !external,
    bedLeveling: input.bedLeveling,
    flowCalibration: input.flowCalibration,
    timelapse: input.timelapse,
    checks,
    ready: checks.every(each => each.ok),
  }
}

/** The `project_file` request Bambu Studio sends in LAN mode, which X1, P1 and A1 printers read from their storage. */
const projectFile = (input: { readonly plan: PrintPlan; readonly remoteName: string; readonly sequenceId: string }) =>
  JSON.stringify({
    print: {
      sequence_id: input.sequenceId,
      command: 'project_file',
      param: `Metadata/plate_${input.plan.plate}.gcode`,
      url: `file:///sdcard/${input.remoteName}`,
      bed_type: 'auto',
      timelapse: input.plan.timelapse,
      bed_leveling: input.plan.bedLeveling,
      flow_cali: input.plan.flowCalibration,
      vibration_cali: false,
      layer_inspect: true,
      use_ams: input.plan.useAms,
      ams_mapping: input.plan.useAms ? input.plan.amsMapping : [0],
      subtask_name: input.remoteName.replace(/\.gcode\.3mf$/u, ''),
      profile_id: '0',
      project_id: '0',
      subtask_id: '0',
      task_id: '0',
    },
  })

export const PrintPlanner = { plan, remoteName, projectFile } as const
