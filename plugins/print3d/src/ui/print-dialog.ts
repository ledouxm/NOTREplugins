import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { AmsTray, PrintPlan, PrinterStatus, PrinterSummary, printersList, printersPrint, printersStatus } from 'notrecode-plugin-printers/contracts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient, isNotExposed } from '@notrecode/web-plugin/client'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { explainError } from '@notrecode/web-plugin/errors'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Effect, Schema } from 'effect'
import { Trays } from '../trays.ts'

/**
 * Print… on a sliced file: the confirmation a person reads before anything leaves the machine. Ported from DSH's
 * `@dshfiles/orca-slicer` `src/print-dialog.tsx` (MIT) — recap, printer, one tray per filament with the recommended one
 * pre-selected, the three flags, the plan's problems, then one Print button — with what the owner asked on top: a
 * reminder of the AMS (every unit and tray with its colour, material, remaining and humidity) and tray pickers drawn as
 * colours, not words.
 *
 * It speaks to a printer only through the `printers` contract (`printers.list`, `printers.status`, `printers.print`),
 * never the plugin: without it the dialog says so and names the one step. `printers.print` runs without `confirm` on
 * every change, so the checks it answers are on screen before the person decides; only the person's Print press sends
 * it with `confirm: true`.
 */

export const PrintFilament = Schema.Struct({
  index: Schema.Int,
  material: Schema.NullOr(Schema.String),
  colour: Schema.NullOr(Schema.String),
  grams: Schema.NullOr(Schema.Number),
  /** The tray the slice was set up from in the 3D view, when one was. */
  slot: Schema.NullOr(Schema.String),
})
export type PrintFilament = typeof PrintFilament.Type

const PrintDialogProps = Schema.Struct({
  /** Absolute path of the `.gcode.3mf`. */
  file: Schema.String,
  name: Schema.String,
  /** `0.20mm Standard @BBL X1C · Textured PEI Plate`. */
  sliced: Schema.String,
  /** `1h 58m 48s · 20.99 g`. */
  estimate: Schema.String,
  filaments: Schema.Array(PrintFilament),
})

const Reach = Schema.Literals(['loading', 'absent', 'none', 'ready', 'failed'])

export const PrintDialogMessage = UiSchema.TaggedEnum({
  Listed: { printers: Schema.Array(PrinterSummary) },
  ListFailed: { message: Schema.String, absent: Schema.Boolean },
  PickedPrinter: { value: Schema.String },
  Status: { status: PrinterStatus },
  StatusFailed: { message: Schema.String },
  PickedTray: { filament: Schema.Int, slot: Schema.String },
  Toggled: { flag: Schema.Literals(['bedLeveling', 'flowCalibration', 'timelapse']) },
  Planned: { plan: PrintPlan },
  PlanFailed: { message: Schema.String },
  PressedPrint: {},
  Sent: { sent: Schema.Boolean, remoteName: Schema.NullOr(Schema.String), plan: PrintPlan },
  SendFailed: { message: Schema.String },
  PressedClose: {},
  Refresh: {},
})
type PrintDialogMessage = typeof PrintDialogMessage.Type

export const PrintDialogEvents = UiSchema.TaggedEnum({ Closed: {}, Printed: { printer: Schema.String, remoteName: Schema.String } })

const PrintInput = Schema.Struct({
  printerId: Schema.String,
  file: Schema.String,
  trays: Schema.Array(Schema.Struct({ filament: Schema.Int, slot: Schema.String })),
  bedLeveling: Schema.Boolean,
  flowCalibration: Schema.Boolean,
  timelapse: Schema.Boolean,
})
type PrintInput = typeof PrintInput.Type

/**
 * Whether a failure means the contract is not served to this page at all — no printers plugin, or one whose operations
 * this page's credential may not reach — rather than a printer's own refusal.
 */
export const notServed = (error: unknown): boolean => {
  if (isNotExposed(error)) return true
  const explained = explainError(error)
  return explained.tag === 'ResolutionError' || explained.tag === 'OperationNotFound' || /not registered/u.test(explained.text)
}

export class ListPrinters extends Command.Service<ListPrinters>()('print3d-print/ListPrinters', { args: {}, success: PrintDialogMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () =>
        client.invoke(printersList, {}).pipe(
          Effect.map(answer => PrintDialogMessage.Listed({ printers: [...answer.printers] })),
          Effect.catch(error => Effect.succeed(PrintDialogMessage.ListFailed({ message: explainError(error).text, absent: notServed(error) }))),
        )
    }),
  )
}

export class ReadStatus extends Command.Service<ReadStatus>()('print3d-print/ReadStatus', {
  args: { printerId: Schema.String },
  success: PrintDialogMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ printerId }: { readonly printerId: string }) =>
        client.invoke(printersStatus, { printerId, refresh: true }).pipe(
          Effect.map(status => PrintDialogMessage.Status({ status })),
          Effect.catch(error => Effect.succeed(PrintDialogMessage.StatusFailed({ message: explainError(error).text }))),
        )
    }),
  )
}

/** The plan only: `printers.print` without `confirm` sends nothing and answers every check. */
export class PreviewPrint extends Command.Service<PreviewPrint>()('print3d-print/PreviewPrint', {
  args: PrintInput.fields,
  success: PrintDialogMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (input: PrintInput) =>
        client.invoke(printersPrint, { ...input, trays: [...input.trays] }).pipe(
          Effect.map(outcome => PrintDialogMessage.Planned({ plan: outcome.plan })),
          Effect.catch(error => Effect.succeed(PrintDialogMessage.PlanFailed({ message: explainError(error).text }))),
        )
    }),
  )
}

/** The person's Print: the same call with `confirm: true`. Only the dialog's own button runs it. */
export class SendPrint extends Command.Service<SendPrint>()('print3d-print/SendPrint', {
  args: PrintInput.fields,
  success: PrintDialogMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (input: PrintInput) =>
        client.invoke(printersPrint, { ...input, trays: [...input.trays], confirm: true }).pipe(
          Effect.map(outcome => PrintDialogMessage.Sent({ sent: outcome.sent, remoteName: outcome.remoteName, plan: outcome.plan })),
          Effect.catch(error => Effect.succeed(PrintDialogMessage.SendFailed({ message: explainError(error).text }))),
        )
    }),
  )
}

const Model = Schema.Struct({
  reach: Reach,
  message: Schema.String,
  printers: Schema.Array(PrinterSummary),
  printerId: Schema.String,
  status: Schema.NullOr(PrinterStatus),
  statusError: Schema.String,
  /** Filament index (as text) → slot the person picked; the recommendation fills the rest. */
  picked: Schema.Record(Schema.String, Schema.String),
  bedLeveling: Schema.Boolean,
  flowCalibration: Schema.Boolean,
  timelapse: Schema.Boolean,
  plan: Schema.NullOr(PrintPlan),
  planError: Schema.String,
  planning: Schema.Boolean,
  sending: Schema.Boolean,
  result: Schema.String,
  sent: Schema.Boolean,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'Print3dPrintDialog', props: PrintDialogProps, model: Model, message: PrintDialogMessage, events: PrintDialogEvents })

const initial: Model = {
  reach: 'loading',
  message: '',
  printers: [],
  printerId: '',
  status: null,
  statusError: '',
  picked: {},
  bedLeveling: true,
  flowCalibration: false,
  timelapse: false,
  plan: null,
  planError: '',
  planning: false,
  sending: false,
  result: '',
  sent: false,
}

/** The slot each filament prints from: the person's pick while that tray is still loaded, else the recommendation. */
export const traysOf = (filaments: ReadonlyArray<PrintFilament>, status: PrinterStatus | null, picked: Readonly<Record<string, string>>) => {
  const loaded = status === null ? [] : Trays.loaded(status)
  const recommended = Trays.recommend(loaded, filaments)
  return filaments.flatMap(filament => {
    const own = picked[String(filament.index)]
    const slot = own !== undefined && loaded.some(tray => tray.slot === own) ? own : recommended.get(filament.index)
    return slot === undefined ? [] : [{ filament: filament.index, slot }]
  })
}

const inputOf = (props: typeof PrintDialogProps.Type, model: Model): PrintInput => ({
  printerId: model.printerId,
  file: props.file,
  trays: traysOf(props.filaments, model.status, model.picked),
  bedLeveling: model.bedLeveling,
  flowCalibration: model.flowCalibration,
  timelapse: model.timelapse,
})

const styles = {
  sheet: css.class({ maxWidth: '560px' }),
  lead: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', lineHeight: 'tight' }),
  recap: css.class({ display: 'grid', gridTemplateColumns: '7rem minmax(0, 1fr)', columnGap: 1.5, rowGap: 0.75, fontSize: 'sm' }),
  label: css.class({ color: 'fg-muted' }),
  value: css.class({ minWidth: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  heading: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  unit: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  unitHead: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 1,
    alignItems: 'baseline',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  unitName: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  trays: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: 0.75,
    phone: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
  }),
  tray: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    padding: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    '&[data-active="true"]': { borderColor: 'border-strong', backgroundColor: 'bg-muted' },
    '&[data-empty="true"]': { color: 'fg-subtle' },
  }),
  trayTop: css.class({ display: 'flex', alignItems: 'center', gap: 0.75 }),
  big: css.class({ width: '20px', height: '20px', flex: 'none', borderRadius: 'sm', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border-strong' }),
  emptySwatch: css.class({ borderStyle: 'dashed', backgroundColor: 'transparent' }),
  slot: css.class({ fontFamily: 'mono', fontWeight: 'medium', color: 'fg' }),
  meter: css.class({
    position: 'relative',
    display: 'block',
    marginBottom: 0.5,
    height: '4px',
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    overflow: 'hidden',
  }),
  meterFill: css.class({ position: 'absolute', insetBlock: 0, left: 0, backgroundColor: 'fg-muted' }),
  muted: css.class({ color: 'fg-muted' }),
  remaining: css.class({ display: 'flex', flexDirection: 'column' }),
  filament: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  filamentHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  swatch: css.class({
    width: '12px',
    height: '12px',
    flex: 'none',
    borderRadius: 'xs',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
  }),
  choices: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  choice: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { borderColor: 'accent', backgroundColor: 'bg-active' },
    '&:disabled': { color: 'fg-subtle', cursor: 'default', backgroundColor: 'transparent', textDecoration: 'line-through' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  flags: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  checks: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'xs' }),
  check: css.class({ display: 'grid', gridTemplateColumns: '16px minmax(0, 1fr)', gap: 0.75, alignItems: 'baseline' }),
  ok: css.class({ color: 'success' }),
  bad: css.class({ color: 'danger' }),
  detail: css.class({ color: 'fg-muted', overflowWrap: 'anywhere' }),
  notice: css.class({ margin: 0, padding: 1, borderRadius: 'md', backgroundColor: 'bg-muted', fontSize: 'sm', lineHeight: 'tight' }),
  error: css.class({ margin: 0, padding: 1, borderRadius: 'md', backgroundColor: 'danger-subtle', color: 'danger-ink', fontSize: 'sm', lineHeight: 'tight' }),
  code: css.class({ fontFamily: 'mono', fontSize: 'xs', paddingInline: 0.5, borderRadius: 'xs', backgroundColor: 'bg-code' }),
}

const swatchStyle = (colour: string | null) => (colour === null ? undefined : `background:${colour.slice(0, 7)}`)

const humidityWords = ['', 'dry', 'dry', 'fair', 'damp', 'wet']

const trayLabel = (tray: AmsTray) => `${tray.slot} · ${tray.material ?? 'unknown'}${tray.remaining === null ? '' : ` · ${Math.round(tray.remaining)} %`}`

/** The AMS as the printer reports it: one block per unit, one tile per tray, the external spool last. */
const amsReminder = Def.fragment((h, status: PrinterStatus) => {
  const tile = (tray: AmsTray) =>
    h.div
      .key(tray.slot)
      .class(styles.tray)
      .attr('data-print3d-tray', tray.slot)
      .attr('data-active', tray.active ? 'true' : 'false')
      .attr('data-empty', tray.empty ? 'true' : 'false')
      .children(
        h.span.class(styles.trayTop).children(
          h.span
            .class(tray.empty || tray.colour === null ? `${styles.big} ${styles.emptySwatch}` : styles.big)
            .attr('style', swatchStyle(tray.colour))
            .attr('aria-hidden', 'true'),
          h.span.class(styles.slot).children(tray.slot),
          tray.active ? h.span.class(styles.muted).children('feeding') : null,
        ),
        h.span.children(tray.empty ? 'Empty' : `${tray.material ?? 'Unknown'}${tray.colour === null ? '' : ` ${tray.colour.slice(0, 7).toUpperCase()}`}`),
        tray.empty || tray.remaining === null
          ? h.span.class(styles.muted).children(tray.empty ? '' : 'remaining unknown')
          : h.span.class(styles.remaining).children(
              h.span
                .class(styles.meter)
                .attr('role', 'meter')
                .attr('aria-label', `${tray.slot} remaining`)
                .attr('aria-valuenow', String(Math.round(tray.remaining)))
                .attr('aria-valuemin', '0')
                .attr('aria-valuemax', '100')
                .children(h.span.class(styles.meterFill).attr('style', `width:${Math.max(0, Math.min(100, tray.remaining))}%`)),
              h.span.class(styles.muted).children(`${Math.round(tray.remaining)} % left`),
            ),
      )
  return h.section
    .class(styles.section)
    .attr('aria-label', 'Loaded in the printer')
    .attr('data-print3d-ams', '')
    .children(
      h.h3.class(styles.heading).children('Loaded in the printer'),
      ...status.ams.map(unit =>
        h.div
          .key(unit.label)
          .class(styles.unit)
          .attr('data-print3d-ams-unit', unit.label)
          .children(
            h.span
              .class(styles.unitHead)
              .children(
                h.span.class(styles.unitName).children(unit.label.startsWith('HT') ? unit.label : `AMS ${unit.label}`),
                unit.humidity === null ? null : h.span.children(`humidity ${unit.humidity}/5, ${humidityWords[unit.humidity] ?? ''}`),
                unit.temperature === null ? null : h.span.children(`${unit.temperature} °C`),
              ),
            h.div.class(styles.trays).children(...unit.trays.map(tile)),
          ),
      ),
      status.external === null || status.external.empty
        ? null
        : h.div
            .class(styles.unit)
            .children(h.span.class(styles.unitName).children('External spool'), h.div.class(styles.trays).children(tile(status.external))),
      status.ams.length === 0 && (status.external === null || status.external.empty)
        ? h.p.class(styles.notice).children('This printer reports no AMS and no external spool: load a spool, then press Refresh.')
        : null,
    )
})

/** One file filament and its tray choices: the trays of its material as colour chips, the others shown but not offered. */
const filamentRow = Def.fragment((h, input: { readonly filament: PrintFilament; readonly status: PrinterStatus; readonly slot: string | undefined }) => {
  const { filament, status, slot } = input
  const trays = Trays.loaded(status)
  const matching = Trays.candidates(trays, filament)
  return h.div
    .key(String(filament.index))
    .class(styles.filament)
    .attr('data-print3d-print-filament', String(filament.index))
    .children(
      h.span
        .class(styles.filamentHead)
        .children(
          h.span.class(styles.swatch).attr('style', swatchStyle(filament.colour)).attr('aria-hidden', 'true'),
          h.span.children(
            `Filament ${filament.index} · ${filament.material ?? '?'}${filament.colour === null ? '' : ` ${filament.colour}`}${filament.grams === null ? '' : ` · ${filament.grams} g`}`,
          ),
        ),
      h.div
        .class(styles.choices)
        .attr('role', 'group')
        .attr('aria-label', `Tray for filament ${filament.index}`)
        .children(
          ...trays.map(tray => {
            const fits = matching.some(candidate => candidate.slot === tray.slot)
            return h.button
              .key(tray.slot)
              .attr('type', 'button')
              .class(styles.choice)
              .attr('aria-pressed', slot === tray.slot ? 'true' : 'false')
              .attr('disabled', fits ? undefined : '')
              .attr('data-print3d-pick-tray', `${filament.index}:${tray.slot}`)
              .attr(
                'data-tip',
                fits ? undefined : `${tray.slot} holds ${tray.material ?? 'an unknown material'}, not ${filament.material ?? 'the sliced material'}`,
              )
              .on('click', PrintDialogMessage.PickedTray({ filament: filament.index, slot: tray.slot }))
              .children(
                h.span.class(styles.swatch).attr('style', swatchStyle(tray.colour)).attr('aria-hidden', 'true'),
                trayLabel(tray),
                // The pick is a mark and a word, not the accent alone.
                slot === tray.slot ? h.span.attr('aria-hidden', 'true').children('✓') : null,
              )
          }),
        ),
      matching.length === 0
        ? h.span.class(styles.detail).children(`No ${filament.material ?? 'matching'} spool is loaded: load one, then press Refresh.`)
        : null,
    )
})

export const PrintDialogNoDeps = Def.make({
  init: $ => $.set(initial).run(ListPrinters.make()),
  update: {
    Listed: ($, { printers }) => {
      const first = printers[0]
      if (first === undefined) return $.evolve({ reach: 'none', printers: [] })
      return $.evolve({ reach: 'ready', printers: [...printers], printerId: first.id }).run(ReadStatus.make({ printerId: first.id }))
    },
    ListFailed: ($, { message, absent }) => $.evolve({ reach: absent ? 'absent' : 'failed', message }),
    PickedPrinter: ($, { value }) => $.evolve({ printerId: value, status: null, plan: null, picked: {} }).run(ReadStatus.make({ printerId: value })),
    Refresh: $ =>
      $.model.printerId === ''
        ? $.evolve({ reach: 'loading' }).run(ListPrinters.make())
        : $.evolve({ statusError: '' }).run(ReadStatus.make({ printerId: $.model.printerId })),
    Status: ($, { status }) => {
      const next = { ...$.model, status, statusError: '', planning: true }
      return $.set(next).run(PreviewPrint.make(inputOf($.props, next)))
    },
    StatusFailed: ($, { message }) => $.evolve({ statusError: message }),
    PickedTray: ($, { filament, slot }) => {
      const next = { ...$.model, picked: { ...$.model.picked, [String(filament)]: slot }, planning: true }
      return $.set(next).run(PreviewPrint.make(inputOf($.props, next)))
    },
    Toggled: ($, { flag }) => {
      const next = { ...$.model, [flag]: !$.model[flag], planning: true }
      return $.set(next).run(PreviewPrint.make(inputOf($.props, next)))
    },
    Planned: ($, { plan }) => $.evolve({ plan, planError: '', planning: false }),
    PlanFailed: ($, { message }) => $.evolve({ plan: null, planError: message, planning: false }),
    PressedPrint: $ =>
      $.model.plan?.ready === true && !$.model.sending
        ? $.evolve({ sending: true, result: '' }).run(SendPrint.make(inputOf($.props, $.model)))
        : $.set($.model),
    Sent: ($, { sent, remoteName, plan }) => {
      const printer = plan.printer.name
      if (!sent) return $.evolve({ sending: false, plan, result: 'The printer refused it: a check below failed, so nothing was sent.' })
      return $.evolve({ sending: false, plan, sent: true, result: `Sent to ${printer} as ${remoteName ?? 'the file'}: the print starts now.` }).emit(
        PrintDialogEvents.Printed({ printer, remoteName: remoteName ?? '' }),
      )
    },
    SendFailed: ($, { message }) => $.evolve({ sending: false, result: message }),
    PressedClose: $ => $.set($.model).emit(PrintDialogEvents.Closed()),
  },
  view: (h, model) => {
    const props = h.props
    const printer = model.printers.find(candidate => candidate.id === model.printerId)
    const trays = traysOf(props.filaments, model.status, model.picked)
    const slotOf = (index: number) => trays.find(choice => choice.filament === index)?.slot
    const status = model.status
    const body = (() => {
      switch (model.reach) {
        case 'loading':
          return [h.p.class(styles.notice).attr('aria-busy', 'true').children('Asking which printers this installation knows…')]
        case 'absent':
          return [
            h.p
              .class(styles.notice)
              .attr('data-print3d-print-state', 'absent')
              .children(
                'Printing goes through the printers plugin, which is off here. Turn it on with ',
                h.code.class(styles.code).children('notre plugins enable printers'),
                ', then add your printer.',
              ),
          ]
        case 'none':
          return [
            h.p
              .class(styles.notice)
              .attr('data-print3d-print-state', 'none')
              .children(
                'No printer is set up yet. ',
                h.code.class(styles.code).children('notre help printers'),
                ' names the command that adds one (a Bambu Lab printer on the LAN needs its IP, serial and access code).',
              ),
          ]
        case 'failed':
          return [
            h.p.class(styles.error).attr('role', 'alert').attr('data-print3d-print-state', 'failed').children(`Could not list the printers: ${model.message}`),
          ]
        case 'ready':
          return [
            model.printers.length > 1
              ? h.div.children(
                  SelectField(h, {
                    key: 'print3d-printer',
                    props: {
                      id: 'print3d-printer',
                      label: 'Printer to print on',
                      value: model.printerId,
                      options: model.printers.map(candidate => ({
                        value: candidate.id,
                        label: `${candidate.name} (${candidate.model}, ${candidate.connection})`,
                      })),
                      wide: true,
                    },
                    onEmit: ({ value }) => PrintDialogMessage.PickedPrinter({ value }),
                  }),
                )
              : null,
            model.statusError === ''
              ? null
              : h.p
                  .class(styles.error)
                  .attr('role', 'alert')
                  .children(`Could not read ${printer?.name ?? 'the printer'}: ${model.statusError}`),
            status === null
              ? model.statusError === ''
                ? h.p.class(styles.notice).attr('aria-busy', 'true').children('Reading the printer and its AMS…')
                : null
              : amsReminder(h, status),
            status === null
              ? null
              : h.section
                  .class(styles.section)
                  .attr('aria-label', 'Filaments')
                  .children(
                    h.h3.class(styles.heading).children(props.filaments.length > 1 ? 'Filaments: one tray each' : 'Filament from'),
                    ...props.filaments.map(filament => filamentRow(h, { filament, status, slot: slotOf(filament.index) })),
                  ),
            h.div.class(styles.flags).children(
              switchControl(h, {
                id: 'print3d-bed-leveling',
                label: 'Bed leveling',
                checked: model.bedLeveling,
                onToggle: PrintDialogMessage.Toggled({ flag: 'bedLeveling' }),
                showLabel: true,
              }),
              switchControl(h, {
                id: 'print3d-flow-calibration',
                label: 'Flow calibration',
                checked: model.flowCalibration,
                onToggle: PrintDialogMessage.Toggled({ flag: 'flowCalibration' }),
                showLabel: true,
              }),
              switchControl(h, {
                id: 'print3d-timelapse',
                label: 'Timelapse',
                checked: model.timelapse,
                onToggle: PrintDialogMessage.Toggled({ flag: 'timelapse' }),
                showLabel: true,
              }),
            ),
            model.planError === '' ? null : h.p.class(styles.error).attr('role', 'alert').children(model.planError),
            model.plan === null
              ? null
              : h.section
                  .class(styles.section)
                  .attr('aria-label', 'Checks before sending')
                  .children(
                    h.h3.class(styles.heading).children(model.plan.ready ? 'Every check passed' : 'Why it cannot print yet'),
                    h.ul
                      .class(styles.checks)
                      .attr('data-print3d-checks', model.plan.ready ? 'ready' : 'blocked')
                      .children(
                        ...model.plan.checks.map(check =>
                          h.li
                            .key(check.name)
                            .class(styles.check)
                            .attr('data-ok', check.ok ? 'true' : 'false')
                            .children(
                              h.span
                                .class(check.ok ? styles.ok : styles.bad)
                                .attr('aria-label', check.ok ? 'passed' : 'failed')
                                .children(check.ok ? '✓' : '✕'),
                              h.span.children(h.span.children(check.name), ' ', h.span.class(styles.detail).children(check.detail)),
                            ),
                        ),
                      ),
                  ),
          ]
      }
    })()
    // The kit dialog owns the modal part: focus moves to Cancel (never to Print) and stays inside, and Escape closes it
    // wherever focus is; a keydown on the sheet never fired while the Print… button behind it kept focus.
    return Dialog(h, {
      key: 'print3d-print',
      props: { open: true, id: `print3d-print-${props.file.replaceAll(/[^A-Za-z0-9_-]/gu, '-')}` },
      onEmit: { RequestedOpen: () => undefined, RequestedClose: () => PrintDialogMessage.PressedClose(), Settled: () => undefined },
      view: dialog =>
        h.div.attr('data-part', 'print3d-print').children(
          dialog.portal(h.dialog)?.children(
            dialog.viewport(h.div.class(dialogClasses.layer)).children(
              dialog.backdrop(h.div.class(dialogClasses.backdrop)),
              dialog
                .popup(h.div.class(`${dialogClasses.sheet} ${styles.sheet}`))
                .attr('data-print3d-print-dialog', model.reach)
                .children(
                  // Keyed: the plan and the trays arrive after the first frame and grow the list above the footer;
                  // unkeyed, the focused Cancel's node was redrawn as Bed leveling, then Flow calibration.
                  h.div
                    .key('head')
                    .class(dialogClasses.head)
                    .children(
                      dialog.title(h.h2.class(dialogClasses.title)).children(`Print ${props.name}?`),
                      closeButton(h, { onPress: PrintDialogMessage.PressedClose() }),
                    ),
                  h.p.key('lead').class(styles.lead).children('The file goes to the printer and the print starts at once. Check that the plate is clear.'),
                  h.div
                    .key('recap')
                    .class(styles.recap)
                    .attr('data-print3d-recap', '')
                    .children(
                      h.span.class(styles.label).children('File'),
                      h.span.class(styles.value).children(props.name),
                      h.span.class(styles.label).children('Sliced with'),
                      h.span.class(styles.value).children(props.sliced),
                      h.span.class(styles.label).children('Estimate'),
                      h.span.class(styles.value).children(props.estimate),
                      h.span.class(styles.label).children('Printer'),
                      h.span
                        .class(styles.value)
                        .children(
                          printer === undefined
                            ? model.reach === 'loading'
                              ? '…'
                              : 'none'
                            : `${printer.name} · ${printer.model} · ${model.status?.state ?? printer.connection}`,
                        ),
                    ),
                  ...body,
                  model.result === ''
                    ? null
                    : h.p
                        .key('result')
                        .class(model.sent ? styles.notice : styles.error)
                        .attr('role', 'status')
                        .attr('data-print3d-print-result', model.sent ? 'sent' : 'refused')
                        .children(model.result),
                  h.div
                    .key('actions')
                    .class(dialogClasses.actions)
                    .children(
                      model.reach === 'ready'
                        ? h.button
                            .key('refresh')
                            .attr('type', 'button')
                            .class(buttonClasses.ghost)
                            .on('click', PrintDialogMessage.Refresh())
                            .children('Refresh')
                        : null,
                      dialog
                        .initialFocus(h.button)
                        .key('cancel')
                        .attr('type', 'button')
                        .class(buttonClasses.ghost)
                        .on('click', PrintDialogMessage.PressedClose())
                        .children(model.sent ? 'Close' : 'Cancel'),
                      model.sent
                        ? null
                        : h.button
                            .attr('type', 'button')
                            .attr('data-print3d-print-send', '')
                            .attr('aria-busy', model.sending ? 'true' : undefined)
                            .attr('disabled', model.reach === 'ready' && model.plan?.ready === true && !model.sending && !model.planning ? undefined : '')
                            .class(buttonClasses.primary)
                            .on('click', PrintDialogMessage.PressedPrint())
                            .children(model.sending ? 'Sending…' : `Print${printer === undefined ? '' : ` on ${printer.name}`}`),
                    ),
                ),
            ),
          ),
        ),
    })
  },
})

export const PrintDialog = PrintDialogNoDeps.pipe(
  Component.provide([ListPrinters.layer, ReadStatus.layer, PreviewPrint.layer, SendPrint.layer], { local: true }),
)
