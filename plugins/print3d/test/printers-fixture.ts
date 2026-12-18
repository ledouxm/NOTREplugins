import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  type AmsTray,
  type PrintCheck,
  type PrinterStatus,
  type PrinterSummary,
  PrinterRefused,
  printersList,
  printersPrint,
  printersStatus,
} from 'notrecode-plugin-printers/contracts'
import { Effect } from 'effect'

/**
 * A provider of the `printers` contract for tests and screenshots: one Bambu Lab X1 Carbon on the LAN as the owner's
 * really is (AMS unit A: A1 PLA #161616, A2 PLA #F98C36, A3 PETG #161616, A4 PLA #FFFFFF), idle. It is a real
 * implementation of the three operations — `printers.print` builds the plan and runs its checks the way the contract
 * describes — whose printer is a record in memory: with `confirm: true` and every check passing it counts the job in
 * `sent` and nothing leaves the process. `fileMaterials` names the material of each filament of a file, which a real
 * provider reads from the archive.
 */

const printer: PrinterSummary = {
  id: 'x1c',
  name: 'Workshop X1C',
  provider: 'bambu',
  model: 'X1C',
  host: '192.168.1.50',
  machinePreset: 'Bambu Lab X1 Carbon 0.4 nozzle',
  camera: true,
  connection: 'connected',
}

const tray = (slot: string, index: number, material: string, colour: string, remaining: number, active = false): AmsTray => ({
  slot,
  mapping: index,
  empty: false,
  material,
  brand: 'Bambu Lab',
  colour,
  remaining,
  active,
  preset: material === 'PLA' ? 'Bambu PLA Basic @BBL X1C' : 'Bambu PETG HF @BBL X1C',
})

export const fixtureStatus: PrinterStatus = {
  printer,
  state: 'idle',
  job: null,
  temperatures: { nozzle: 28, nozzleTarget: 0, bed: 26, bedTarget: 0, chamber: 24 },
  error: null,
  ams: [
    {
      label: 'A',
      humidity: 2,
      temperature: 24.5,
      trays: [
        tray('A1', 0, 'PLA', '#161616', 82, true),
        tray('A2', 1, 'PLA', '#F98C36', 64),
        tray('A3', 2, 'PETG', '#161616', 37),
        tray('A4', 3, 'PLA', '#FFFFFF', 91),
      ],
    },
  ],
  external: { slot: 'Ext', mapping: null, empty: true, material: null, brand: null, colour: null, remaining: null, active: false, preset: null },
  reportedAt: 1_765_000_000_000,
}

export const testPrintersPlugin = (options: { readonly fileMaterials?: ReadonlyArray<string> } = {}) => {
  const sent: Array<string> = []
  const plugin = definePlugin({
    id: 'printers-fixture',
    version: '1.0.0',
    operations: [printersList, printersStatus, printersPrint],
    setup: Effect.succeed([
      // Exposed as a real provider exposes them, so a page and an agent reach them (the mcp plugin's `tools.exposed`).
      whenLoaded(
        exposeTools({
          name: 'printers-fixture',
          entries: [printersList, printersStatus, printersPrint].map(operation => ({
            _tag: 'Tool' as const,
            operation: operation.id,
            cli: { capabilities: [] },
          })),
        }),
      ),
      contribute(printersList).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ printers: [printer] }) }),
      contribute(printersStatus).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          input.printerId === printer.id
            ? Effect.succeed(fixtureStatus)
            : Effect.fail(
                new PrinterRefused({
                  reason: 'unknown-printer',
                  message: `no printer ${input.printerId}`,
                  hint: '`notre printers list` names the printers this installation knows.',
                }),
              ),
      }),
      contribute(printersPrint).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            if (input.printerId !== printer.id)
              return yield* new PrinterRefused({
                reason: 'unknown-printer',
                message: `no printer ${input.printerId}`,
                hint: '`notre printers list` names the printers this installation knows.',
              })
            const materials = options.fileMaterials ?? ['PLA', 'PLA']
            const trays = fixtureStatus.ams.flatMap(unit => unit.trays)
            const filaments = input.trays.map(choice => {
              const held = trays.find(each => each.slot === choice.slot)
              return {
                filament: choice.filament,
                slot: choice.slot,
                fileMaterial: materials[choice.filament - 1] ?? null,
                fileColour: null,
                trayMaterial: held?.material ?? null,
                trayColour: held?.colour ?? null,
                grams: null,
              }
            })
            const checks: Array<PrintCheck> = [
              { name: 'Printer online and idle', ok: true, detail: `${printer.name} is idle` },
              { name: 'File is a sliced .gcode.3mf', ok: input.file.endsWith('.gcode.3mf'), detail: input.file },
              ...filaments.map(filament => ({
                name: `Filament ${filament.filament} from ${filament.slot}`,
                ok: filament.trayMaterial !== null && filament.trayMaterial === filament.fileMaterial,
                detail:
                  filament.trayMaterial === filament.fileMaterial
                    ? `${filament.slot} holds ${filament.trayMaterial ?? '?'}`
                    : `the file prints ${filament.fileMaterial ?? '?'} and ${filament.slot} holds ${filament.trayMaterial ?? 'nothing'}: pick a ${filament.fileMaterial ?? 'matching'} tray`,
              })),
            ]
            const ready = checks.every(check => check.ok)
            const plan = {
              printer,
              file: input.file,
              plate: input.plate ?? 1,
              filaments,
              amsMapping: filaments.map(filament => trays.find(each => each.slot === filament.slot)?.mapping ?? -1),
              useAms: true,
              bedLeveling: input.bedLeveling ?? true,
              flowCalibration: input.flowCalibration ?? false,
              timelapse: input.timelapse ?? false,
              checks,
              ready,
            }
            const send = ready && input.confirm === true
            if (send) sent.push(input.file)
            return { sent: send, plan, remoteName: send ? (input.file.split('/').at(-1) ?? input.file) : null }
          }),
      }),
    ]),
  })
  return Object.assign(plugin, { sent })
}
