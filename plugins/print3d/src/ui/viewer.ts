import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { AmsTray, printersList, printersStatus } from 'notrecode-plugin-printers/contracts'
import { IslandEvents, type IslandModule, IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Duration, Effect, Option, Schema, Stream } from 'effect'
import {
  type Bed,
  Bed as BedSchema,
  type Print3dModel,
  Print3dSetup,
  type SliceFilament,
  SliceViewFilament,
  type Toolpaths,
  print3dConfigure,
  print3dModels,
  print3dSetup,
  print3dSlice,
  print3dSliceView,
} from '../contracts.ts'
import { Mesh } from '../mesh.ts'
import { type PresetOption, Presets } from '../presets.ts'
import { Trays } from '../trays.ts'
import { viewerPathParam } from '../ui-metadata.ts'
import { PrintDialog, notServed } from './print-dialog.ts'
import { Stage, type StagePart } from './stage.ts'
import { ToolpathStage, type ToolpathView } from './toolpath-stage.ts'

/**
 * The 3D view panel: one model file (or one sliced file), in the right dock by default, with three tabs as a slicer has
 * them — **3D view** (the parts on the plate, each with its filament's colour, the filaments with their presets and AMS
 * trays, and the one Slice button at the bottom), **Slice** (printer, plate, process, the twelve principal settings drawn
 * and every other one behind **All settings…**) and **Sliced** (the toolpaths by feature or filament with a layer slider,
 * the time, the grams per filament, the key settings, the warnings, and **Print…**).
 *
 * Everything shown is an operation's answer (`print3d.models`, `print3d.setup`, `print3d.sliceView`, `printers.status`)
 * and every change is one (`print3d.configure`, `print3d.slice`, `printers.print` in the dialog); the setup is the one
 * the agent reads and writes too. Presentation state (tab, hidden parts, layer, colouring, the settings sheet's search)
 * is this panel's own, so two panels never share it. DSH's `@dshfiles/orca-slicer` (`panel.tsx`, `viewer/*`, MIT) is
 * the reference for the layout and the words.
 */

const Tab = Schema.Literals(['view', 'slice', 'sliced'])
type Tab = typeof Tab.Type
const ColourBy = Schema.Literals(['feature', 'filament'])
const Reading = Schema.Literals(['loading', 'ready', 'failed'])

const PartSummary = Schema.Struct({ name: Schema.String, filament: Schema.Int, colour: Schema.NullOr(Schema.String), triangles: Schema.Int })

/** A sliced file as the panel draws it: the view's numbers, the features' names and colours; the paths stay beside it. */
const SlicedSummary = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  printer: Schema.NullOr(Schema.String),
  process: Schema.NullOr(Schema.String),
  plate: Schema.NullOr(Schema.String),
  filaments: Schema.Array(SliceViewFilament),
  totalTime: Schema.NullOr(Schema.String),
  layers: Schema.NullOr(Schema.Int),
  grams: Schema.NullOr(Schema.Number),
  settings: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String, value: Schema.String })),
  warnings: Schema.Array(Schema.String),
  features: Schema.Array(Schema.Struct({ name: Schema.String, colour: Schema.String, segments: Schema.Int })),
  layerZ: Schema.Array(Schema.Number),
  thinned: Schema.Boolean,
  /** Bumped per read, so the stage rebuilds for a new slice of the same file. */
  version: Schema.Int,
})
type SlicedSummary = typeof SlicedSummary.Type

const ConfigureArgs = print3dConfigure.input

export const ViewerMessage = UiSchema.TaggedEnum({
  Loaded: {
    instance: Schema.String,
    path: Schema.String,
    name: Schema.String,
    format: Schema.String,
    triangles: Schema.Int,
    sizeBytes: Schema.Int,
    filaments: Schema.Int,
    notes: Schema.Array(Schema.String),
    parts: Schema.Array(PartSummary),
  },
  Failed: { message: Schema.String },
  Tabbed: { tab: Schema.String },
  ToggledPart: { name: Schema.String },
  SetupRead: { setup: Print3dSetup },
  SetupFailed: { message: Schema.String },
  Configured: { change: ConfigureArgs },
  SaveFailed: { message: Schema.String },
  SetOption: { key: Schema.String, value: Schema.String },
  ResetOption: { key: Schema.String },
  PickedPrinter: { value: Schema.String },
  PickedProcess: { value: Schema.String },
  PickedPlate: { value: Schema.String },
  PickedFilamentPreset: { index: Schema.Int, value: Schema.String },
  PickedFilamentColour: { index: Schema.Int, value: Schema.String },
  PickedFilamentTray: { index: Schema.Int, slot: Schema.String },
  Undo: {},
  OpenedSettings: {},
  ClosedSettings: {},
  TypedSettingsQuery: { value: Schema.String },
  Sliced: {},
  Ticked: {},
  CancelledSlice: {},
  SlicedDone: { output: Schema.String },
  SliceFailed: { message: Schema.String, said: Schema.Array(Schema.String) },
  SliceRead: { summary: SlicedSummary },
  SliceReadFailed: { message: Schema.String },
  NoSliceYet: {},
  MovedLayer: { value: Schema.String },
  PickedColourBy: { value: Schema.String },
  ToggledFeature: { name: Schema.String },
  TraysRead: { printer: Schema.String, trays: Schema.Array(AmsTray) },
  TraysUnavailable: { reason: Schema.String },
  OpenedPrint: {},
  ClosedPrint: {},
  Printed: { printer: Schema.String, remoteName: Schema.String },
  Retry: {},
})
type ViewerMessage = typeof ViewerMessage.Type

/** The geometry the canvases draw, kept beside the panel by instance: a mount sees its args and its node, never the model. */
const stages = new Map<string, ReadonlyArray<StagePart> & { readonly filaments: number; readonly format: string }>()
const toolpathsOf = new Map<string, Toolpaths>()
/** The bed each instance's slice was made for, beside its paths. */
const bedsOf = new Map<string, Bed | null>()

export const rememberStage = (instance: string, model: Print3dModel): void => {
  const parts = model.parts.map(part => ({ name: part.name, filament: part.filament, colour: part.colour, positions: Mesh.decode(part.positions) }))
  stages.set(instance, Object.assign(parts, { filaments: model.filaments, format: model.format }))
}

/** Draws the model, and draws it again when the hidden parts or the filament colours change. */
export const DrawStage = Mount.make(
  'Print3dStage',
  { args: { instance: Schema.String, hidden: Schema.Array(Schema.String), colours: Schema.Array(Schema.String), bed: Schema.NullOr(BedSchema) } },
  (
    canvas: HTMLCanvasElement,
    args: { readonly instance: string; readonly hidden: ReadonlyArray<string>; readonly colours: ReadonlyArray<string>; readonly bed: Bed | null },
    changes,
  ) =>
    Effect.gen(function* () {
      let dispose = (): void => {}
      const rebuild = (next: {
        readonly instance: string
        readonly hidden: ReadonlyArray<string>
        readonly colours: ReadonlyArray<string>
        readonly bed: Bed | null
      }) => {
        dispose()
        const parts = stages.get(next.instance)
        if (parts === undefined) return
        dispose = Stage.draw(canvas, {
          parts,
          hidden: next.hidden,
          bed: next.bed,
          arrange: parts.format === '3mf' ? 'keep' : 'centre',
          filaments: parts.filaments,
          filamentColours: next.colours,
        })
      }
      rebuild(args)
      yield* Stream.runForEach(changes, next => Effect.sync(() => rebuild(next)))
      yield* Effect.addFinalizer(() => Effect.sync(() => dispose()))
      return Component.noop
    }),
)

const ToolpathArgs = Schema.Struct({
  instance: Schema.String,
  version: Schema.Int,
  layer: Schema.Int,
  colourBy: ColourBy,
  hidden: Schema.Array(Schema.String),
})
type ToolpathArgs = typeof ToolpathArgs.Type

/** Draws the slice's paths; a new layer or colouring only updates the drawn range, a new slice rebuilds. */
export const DrawToolpaths = Mount.make('Print3dToolpaths', { args: ToolpathArgs.fields }, (canvas: HTMLCanvasElement, args: ToolpathArgs, changes) =>
  Effect.gen(function* () {
    let view: ToolpathView | undefined
    let built = ''
    const apply = (next: ToolpathArgs) => {
      const key = `${next.instance}:${next.version}`
      if (key !== built) {
        view?.dispose()
        view = undefined
        built = key
        const toolpaths = toolpathsOf.get(next.instance)
        if (toolpaths === undefined) return
        view = ToolpathStage.draw(canvas, {
          toolpaths,
          layer: next.layer,
          colourBy: next.colourBy,
          hidden: next.hidden,
          bed: bedsOf.get(next.instance) ?? null,
        })
        return
      }
      view?.update({ layer: next.layer, colourBy: next.colourBy, hidden: next.hidden })
    }
    apply(args)
    yield* Stream.runForEach(changes, next => Effect.sync(() => apply(next)))
    yield* Effect.addFinalizer(() => Effect.sync(() => view?.dispose()))
    return Component.noop
  }),
)

const instanceOf = Effect.map(Effect.serviceOption(IslandInstance), found =>
  Option.match(found, { onNone: () => 'print3d', onSome: value => value.id.replace(/[^\w-]/gu, '-') }),
)

const isSlicePath = (path: string) => /\.gcode\.3mf$/iu.test(path)

/** The panel's thread, for calls that resolve its paths: the page carries no thread of its own (`threadId` param). */
const threadOf = (params: Readonly<Record<string, string | undefined>>) => {
  const thread = params['threadId'] ?? ''
  return thread === '' ? {} : { thread }
}

/** The panel's first read: the model (or the sliced file) it was opened on. */
export class LoadModel extends Command.Service<LoadModel>()('print3d-island/LoadModel', { args: {}, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const instance = yield* instanceOf
      return () =>
        Effect.gen(function* () {
          const path = params[viewerPathParam] ?? ''
          if (path === '')
            return ViewerMessage.Failed({
              message: 'No model file: open a .stl, .3mf or .obj from a link in the thread, or type 3d in ⌘K to list the workspace’s models.',
            })
          // A sliced file is read by the Sliced tab (`print3d.sliceView`), not as a model.
          if (isSlicePath(path))
            return ViewerMessage.Loaded({
              instance,
              path,
              name: path.split('/').at(-1) ?? path,
              format: 'gcode.3mf',
              triangles: 0,
              sizeBytes: 0,
              filaments: 0,
              notes: [],
              parts: [],
            })
          const model = yield* client.invoke(print3dModels, { path, ...threadOf(params) })
          rememberStage(instance, model)
          return ViewerMessage.Loaded({
            instance,
            path,
            name: model.name,
            format: model.format,
            triangles: model.triangles,
            sizeBytes: model.sizeBytes,
            filaments: model.filaments,
            notes: [...model.notes],
            parts: model.parts.map(part => ({ name: part.name, filament: part.filament, colour: part.colour, triangles: part.triangles })),
          })
        }).pipe(Effect.catch(error => Effect.succeed(ViewerMessage.Failed({ message: describeError(error) }))))
    }),
  )
}

/** The stored slicing setup, with every option of its presets. */
export class LoadSetup extends Command.Service<LoadSetup>()('print3d-island/LoadSetup', { args: {}, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () =>
        client.invoke(print3dSetup, {}).pipe(
          Effect.map(setup => ViewerMessage.SetupRead({ setup })),
          Effect.catch(error => Effect.succeed(ViewerMessage.SetupFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** One setup change, as the agent would make it: `print3d.configure`. */
export class Configure extends Command.Service<Configure>()('print3d-island/Configure', {
  args: { change: ConfigureArgs },
  success: ViewerMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ change }: { readonly change: typeof ConfigureArgs.Type }) =>
        client.invoke(print3dConfigure, change).pipe(
          Effect.map(setup => ViewerMessage.SetupRead({ setup })),
          Effect.catch(error => Effect.succeed(ViewerMessage.SaveFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * One second of a running slice: the panel counts its elapsed time with it (OrcaSlicer's CLI reports no progress a
 * person can read, so the honest progress is "still slicing, for this long"). It ends with the slice.
 */
export class Tick extends Command.Service<Tick>()('print3d-island/Tick', { args: {}, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.as(Effect.sleep(Duration.seconds(1)), ViewerMessage.Ticked())))
}

/** The CLI's last lines a refused slice may carry. */
const SaidLines = Schema.Struct({ said: Schema.Array(Schema.String) })

/** One slice of the model with the stored setup. */
export class SliceModel extends Command.Service<SliceModel>()('print3d-island/SliceModel', {
  args: { path: Schema.String },
  success: ViewerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      return ({ path }: { readonly path: string }) =>
        client.invoke(print3dSlice, { path, ...threadOf(params) }).pipe(
          Effect.map(outcome => ViewerMessage.SlicedDone({ output: outcome.output })),
          Effect.catch(error => {
            const said = Option.getOrUndefined(Schema.decodeUnknownOption(SaidLines)(error))?.said ?? []
            return Effect.succeed(ViewerMessage.SliceFailed({ message: describeError(error), said: [...said] }))
          }),
        )
    }),
  )
}

let reads = 0

/** A sliced file read back: its paths go beside the panel, its numbers into the model. `quiet`: a missing file is no error. */
export class LoadSlice extends Command.Service<LoadSlice>()('print3d-island/LoadSlice', {
  args: { path: Schema.String, quiet: Schema.optionalKey(Schema.Boolean) },
  success: ViewerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const instance = yield* instanceOf
      return ({ path, quiet }: { readonly path: string; readonly quiet?: boolean | undefined }) =>
        client.invoke(print3dSliceView, { path, ...threadOf(params) }).pipe(
          Effect.map(view => {
            if (view.toolpaths !== null) toolpathsOf.set(instance, view.toolpaths)
            bedsOf.set(instance, view.bed)
            reads += 1
            return ViewerMessage.SliceRead({
              summary: {
                path: view.path,
                name: view.name,
                printer: view.printer,
                process: view.process,
                plate: view.plate,
                filaments: [...view.filaments],
                totalTime: view.totalTime,
                layers: view.layers,
                grams: view.grams,
                settings: [...view.settings],
                warnings: [...view.warnings],
                features: (view.toolpaths?.features ?? []).map(feature => ({ name: feature.name, colour: feature.colour, segments: feature.segments })),
                layerZ: [...(view.toolpaths?.layerZ ?? [])],
                thinned: view.toolpaths?.thinned ?? false,
                version: reads,
              },
            })
          }),
          Effect.catch(error => Effect.succeed(quiet === true ? ViewerMessage.NoSliceYet() : ViewerMessage.SliceReadFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Where a slice of this model lands: `<name>.gcode.3mf` beside it, as `print3d.slice` writes it. */
const slicePathOf = (model: string) => model.replace(/\.(stl|3mf|obj)$/iu, '.gcode.3mf')

/**
 * The trays of the first printer the printers plugin knows, for the filaments' "from the AMS" choice: their colours are
 * the colours a slice should show. Without the plugin, or without a printer, the filaments keep their presets' colours.
 */
export class LoadTrays extends Command.Service<LoadTrays>()('print3d-island/LoadTrays', { args: {}, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () =>
        Effect.gen(function* () {
          const listed = yield* client.invoke(printersList, {})
          const printer = listed.printers[0]
          if (printer === undefined) return ViewerMessage.TraysUnavailable({ reason: 'none' })
          const status = yield* client.invoke(printersStatus, { printerId: printer.id })
          return ViewerMessage.TraysRead({ printer: printer.name, trays: [...Trays.loaded(status)] })
        }).pipe(Effect.catch(error => Effect.succeed(ViewerMessage.TraysUnavailable({ reason: notServed(error) ? 'absent' : 'failed' }))))
    }),
  )
}

const Model = Schema.Struct({
  instance: Schema.String,
  path: Schema.String,
  /** `slice` when the panel was opened on a `.gcode.3mf`: only the Sliced tab then. */
  kind: Schema.Literals(['model', 'slice']),
  loaded: Schema.Boolean,
  name: Schema.String,
  format: Schema.String,
  triangles: Schema.Int,
  sizeBytes: Schema.Int,
  parts: Schema.Array(PartSummary),
  notes: Schema.Array(Schema.String),
  hidden: Schema.Array(Schema.String),
  tab: Tab,
  error: Schema.String,
  setup: Schema.NullOr(Print3dSetup),
  setupState: Reading,
  setupError: Schema.String,
  saving: Schema.Int,
  saveError: Schema.String,
  settingsOpen: Schema.Boolean,
  settingsQuery: Schema.String,
  slicing: Schema.Boolean,
  /** Seconds the running slice has taken, counted by `Tick`. */
  elapsed: Schema.Int,
  sliceError: Schema.String,
  said: Schema.Array(Schema.String),
  sliced: Schema.NullOr(SlicedSummary),
  slicedState: Schema.Literals(['none', 'loading', 'ready', 'failed']),
  slicedError: Schema.String,
  layer: Schema.Int,
  colourBy: ColourBy,
  hiddenFeatures: Schema.Array(Schema.String),
  trayPrinter: Schema.String,
  trays: Schema.Array(AmsTray),
  traysState: Schema.Literals(['unknown', 'absent', 'none', 'failed', 'ready']),
  printOpen: Schema.Boolean,
  notice: Schema.String,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'Print3dViewer', model: Model, message: ViewerMessage, events: IslandEvents })

const styles = {
  page: css.class({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, boxSizing: 'border-box' }),
  head: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', paddingInline: 1.5, paddingBlock: 1 }),
  title: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 160px' }),
  name: css.class({ fontWeight: 'medium', fontSize: 'sm', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  tabBody: css.class({ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }),
  body: css.class({ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 1.5, paddingInline: 1.5, paddingBottom: 1.5, overflowY: 'auto' }),
  stage: css.class({ position: 'relative', flex: '1 0 260px', minHeight: '260px', backgroundColor: 'bg-inverse', borderRadius: 'md', overflow: 'hidden' }),
  canvas: css.class({ display: 'block', width: '100%', height: '100%', touchAction: 'none' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  sectionHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, minHeight: '28px' }),
  heading: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '36px',
    paddingInline: 1,
    fontSize: 'sm',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { minHeight: '44px' },
  }),
  rowName: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  off: css.class({ color: 'fg-subtle', textDecoration: 'line-through' }),
  eye: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    flex: 'none',
    borderRadius: 'sm',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  swatch: css.class({
    display: 'inline-block',
    width: '12px',
    height: '12px',
    flex: 'none',
    borderRadius: 'xs',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
  }),
  colour: css.class({
    width: '28px',
    height: '28px',
    flex: 'none',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    cursor: 'pointer',
    phone: { width: '44px', height: '44px' },
  }),
  meta: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', flex: 'none' }),
  filament: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    padding: 1,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  filamentHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  grow: css.class({ flex: '1 1 160px', minWidth: 0 }),
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 0.75,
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
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  featureChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 0.75,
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
    '&[aria-pressed="false"]': { color: 'fg-subtle', textDecoration: 'line-through', backgroundColor: 'transparent' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  grid: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 13rem)',
    columnGap: 1.5,
    rowGap: 1,
    alignItems: 'center',
    paneTight: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  fieldLabel: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  option: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 10rem) 28px',
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 7rem) 28px' },
    columnGap: 1,
    alignItems: 'center',
    minHeight: '36px',
    paddingInline: 1,
    paddingBlock: 0.5,
    fontSize: 'sm',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 9rem) 44px', minHeight: '44px' },
  }),
  optionLabel: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  optionName: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', '&[data-overridden="true"]': { color: 'accent-ink' } }),
  optionKey: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  optionPreset: css.class({ fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  control: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    height: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: '44px', fontSize: 'base' },
  }),
  unit: css.class({ fontSize: 'xs', color: 'fg-muted', flex: 'none' }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    paddingInline: 1.5,
    paddingBlock: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  barText: css.class({ color: 'fg-muted', fontSize: 'xs', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 1, flex: 'none' }),
  muted: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  error: css.class({ margin: 0, padding: 1, borderRadius: 'md', backgroundColor: 'danger-subtle', color: 'danger-ink', fontSize: 'sm', lineHeight: 'tight' }),
  warning: css.class({
    margin: 0,
    padding: 1,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'xs',
    lineHeight: 'tight',
  }),
  notice: css.class({ margin: 0, padding: 1, borderRadius: 'md', backgroundColor: 'bg-muted', fontSize: 'sm', lineHeight: 'tight' }),
  said: css.class({
    margin: 0,
    padding: 1,
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: '160px',
    overflowY: 'auto',
  }),
  progress: css.class({ position: 'relative', height: '3px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  progressFill: css.class({ position: 'absolute', insetBlock: 0, left: 0, width: '100%', backgroundColor: 'accent', opacity: 0.6 }),
  stats: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: 1,
    paneTight: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
  }),
  stat: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    minWidth: 0,
  }),
  statValue: css.class({ fontSize: 'md', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  slider: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  range: css.class({ width: '100%', minHeight: '28px', $raw: { accentColor: 'var(--mao-color-accent)' }, phone: { minHeight: '44px' } }),
  settings: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', columnGap: 1.5, rowGap: 0.5, margin: 0, fontSize: 'xs' }),
  settingKey: css.class({ color: 'fg-muted' }),
  settingValue: css.class({ margin: 0, fontVariantNumeric: 'tabular-nums', textAlign: 'right' }),
  sheet: css.class({ maxWidth: '640px', height: 'min(86dvh, 760px)' }),
  search: css.class({ position: 'sticky', top: 0 }),
  groupHead: css.class({ margin: 0, paddingTop: 1, fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted' }),
}

const initial: Model = {
  instance: 'print3d',
  path: '',
  kind: 'model',
  loaded: false,
  name: '',
  format: '',
  triangles: 0,
  sizeBytes: 0,
  parts: [],
  notes: [],
  hidden: [],
  tab: 'view',
  error: '',
  setup: null,
  setupState: 'loading',
  setupError: '',
  saving: 0,
  saveError: '',
  settingsOpen: false,
  settingsQuery: '',
  slicing: false,
  elapsed: 0,
  sliceError: '',
  said: [],
  sliced: null,
  slicedState: 'none',
  slicedError: '',
  layer: 0,
  colourBy: 'feature',
  hiddenFeatures: [],
  trayPrinter: '',
  trays: [],
  traysState: 'unknown',
  printOpen: false,
  notice: '',
}

const palette = ['#F2F2F2', '#E8552D', '#F7C948', '#4A9DE0', '#7BC86C', '#B07BE0']

/**
 * How many filaments the panel lists: as many as the model names. The shared setup may hold more (another file's
 * filaments), which a slice of this model does not load; before the model is read, the setup's own count.
 */
const shownFilaments = (model: Model): number =>
  model.parts.length === 0 ? Math.max(1, model.setup?.chosenFilaments.length ?? 1) : Math.max(1, ...model.parts.map(part => part.filament))

/** The colour each filament prints in: the setup's, else the slicer's own first colours. */
const filamentColours = (model: Model): ReadonlyArray<string> => {
  const chosen = model.setup?.chosenFilaments ?? []
  const count = shownFilaments(model)
  return Array.from({ length: count }, (_, index) => chosen[index]?.colour ?? palette[index % palette.length] ?? '#F2F2F2')
}

const nameOf = (entries: ReadonlyArray<{ readonly id: string; readonly name: string }>, id: string | null) =>
  entries.find(entry => entry.id === id)?.name ?? id ?? '—'

/**
 * The filaments a slice of this model loads: the setup's, one per filament the model names at least (a two-colour 3MF
 * with a one-filament setup gets its second from the first preset in the slicer's second colour, as the slice does).
 */
const filamentsOf = (model: Model, count = shownFilaments(model)): ReadonlyArray<SliceFilament> => {
  const current = model.setup?.chosenFilaments ?? []
  return Array.from(
    { length: count },
    (_, position) => current[position] ?? { preset: current[0]?.preset ?? '', colour: palette[position % palette.length] ?? '#F2F2F2' },
  )
}

/** A change of the filament list: every filament the setup holds (the ones this model does not show kept), with `index` replaced. */
const withFilament = (model: Model, index: number, patch: (filament: SliceFilament) => SliceFilament): ReadonlyArray<SliceFilament> =>
  filamentsOf(model, Math.max(shownFilaments(model), model.setup?.chosenFilaments.length ?? 0)).map((filament, position) =>
    position === index ? patch(filament) : filament,
  )

const filamentRows = Def.fragment((h, model: Model) => {
  const setup = model.setup
  if (setup === null) return null
  const filaments = filamentsOf(model)
  const colours = filaments.map(filament => filament.colour)
  return h.section
    .class(styles.section)
    .attr('aria-label', 'Filaments')
    .attr('data-print3d-filaments', String(filaments.length))
    .children(
      h.div
        .class(styles.sectionHead)
        .children(
          h.h3.class(styles.heading).children(filaments.length > 1 ? `Filaments (${filaments.length})` : 'Filament'),
          model.traysState === 'ready' ? h.span.class(styles.muted).children(`AMS of ${model.trayPrinter}`) : null,
        ),
      h.div.class(styles.list).children(
        ...filaments.map((filament, index) =>
          h.div
            .key(String(index))
            .class(styles.filament)
            .attr('data-print3d-filament', String(index + 1))
            .children(
              h.div.class(styles.filamentHead).children(
                h.input
                  .attr('type', 'color')
                  .attr('aria-label', `Colour of filament ${index + 1}`)
                  .attr('value', (colours[index] ?? '#F2F2F2').slice(0, 7).toLowerCase())
                  .class(styles.colour)
                  .value((colours[index] ?? '#F2F2F2').slice(0, 7).toLowerCase())
                  .on('change', ({ value }) => ViewerMessage.PickedFilamentColour({ index, value })),
                h.span.class(styles.meta).children(`${index + 1}`),
                h.span.class(styles.grow).children(
                  SelectField(h, {
                    key: `filament-${index}`,
                    props: {
                      id: `print3d-filament-${index + 1}`,
                      label: `Filament ${index + 1} preset`,
                      value: filament.preset,
                      options: setup.filaments.map(entry => ({ value: entry.id, label: entry.name })),
                      wide: true,
                    },
                    onEmit: ({ value }) => ViewerMessage.PickedFilamentPreset({ index, value }),
                  }),
                ),
              ),
              model.traysState === 'ready' && model.trays.length > 0
                ? h.div
                    .class(styles.chips)
                    .attr('role', 'group')
                    .attr('aria-label', `AMS tray for filament ${index + 1}`)
                    .children(
                      ...model.trays.map(tray =>
                        h.button
                          .key(tray.slot)
                          .attr('type', 'button')
                          .class(styles.chip)
                          .attr('aria-pressed', filament.slot === tray.slot ? 'true' : 'false')
                          .attr('data-print3d-filament-tray', `${index + 1}:${tray.slot}`)
                          .on('click', ViewerMessage.PickedFilamentTray({ index, slot: tray.slot }))
                          .children(
                            h.span
                              .class(styles.swatch)
                              .attr('style', `background:${(tray.colour ?? '#000000').slice(0, 7)}`)
                              .attr('aria-hidden', 'true'),
                            `${tray.slot} ${tray.material ?? ''}`,
                          ),
                      ),
                    )
                : null,
            ),
        ),
      ),
      model.traysState === 'absent'
        ? h.span.class(styles.muted).children('Turn on the printers plugin to take colours from your AMS.')
        : model.traysState === 'none'
          ? h.span.class(styles.muted).children('Add a printer (notre help printers) to take colours from its AMS.')
          : null,
    )
})

/** One option: its label (in the accent when overridden, with the preset value under it), its control, its reset. */
const optionRow = Def.fragment((h, input: { readonly option: PresetOption; readonly where: 'tab' | 'sheet' }) => {
  const option = input.option
  const id = input.where === 'tab' ? `print3d-option-${option.key}` : `print3d-all-option-${option.key}`
  const control = (() => {
    switch (option.control) {
      case 'toggle':
        return switchControl(h, {
          id,
          label: option.label,
          checked: option.value === '1' || option.value === 'true',
          onToggle: ViewerMessage.SetOption({ key: option.key, value: option.value === '1' || option.value === 'true' ? '0' : '1' }),
          showLabel: false,
        })
      case 'choice': {
        const known = option.choices.some(choice => choice.value === option.value)
        return SelectField(h, {
          key: id,
          props: {
            id,
            label: option.label,
            value: option.value,
            options: [...(known ? [] : [{ value: option.value, label: option.value }]), ...option.choices],
            wide: true,
          },
          onEmit: ({ value }) => ViewerMessage.SetOption({ key: option.key, value }),
        })
      }
      default:
        return h.input
          .attr('type', 'text')
          .attr('id', id)
          .attr('inputmode', option.control === 'text' ? undefined : 'decimal')
          .attr('aria-label', option.label)
          .attr('spellcheck', 'false')
          .class(styles.input)
          .value(option.value)
          .on('change', ({ value }) => ViewerMessage.SetOption({ key: option.key, value }))
    }
  })()
  const presetWords = option.control === 'choice' ? (option.choices.find(choice => choice.value === option.preset)?.label ?? option.preset) : option.preset
  return h.div
    .key(option.key)
    .class(styles.option)
    .attr('data-print3d-option', option.key)
    .attr('data-overridden', option.overridden ? 'true' : 'false')
    .children(
      h.span.class(styles.optionLabel).children(
        h.label
          .class(styles.optionName)
          .attr('for', id)
          .attr('data-overridden', option.overridden ? 'true' : 'false')
          .children(option.label),
        option.overridden
          ? h.span
              .class(styles.optionPreset)
              .children(`Preset: ${presetWords === '' ? 'not set' : presetWords}${option.unit === '' || option.control === 'percent' ? '' : ` ${option.unit}`}`)
          : null,
        // In All settings the OrcaSlicer key stays readable under the label: it is what the agent and the CLI name.
        input.where === 'sheet' && !option.overridden ? h.span.class(styles.optionKey).children(option.key) : null,
      ),
      h.span
        .class(styles.control)
        .children(
          control,
          option.unit === '' || option.control === 'percent' || option.control === 'choice' || option.control === 'toggle'
            ? null
            : h.span.class(styles.unit).children(option.unit),
        ),
      option.overridden
        ? h.button
            .attr('type', 'button')
            .attr('aria-label', `Reset ${option.label} to the preset`)
            .attr('data-tip', 'Reset to the preset value')
            .attr('data-print3d-reset', option.key)
            .class(buttonClasses.iconSm)
            .on('click', ViewerMessage.ResetOption({ key: option.key }))
            .children('↺')
        : h.span,
    )
})

/** Printer, plate, process: the three choices a slice starts from. */
const setupPickers = Def.fragment((h, setup: Print3dSetup) =>
  h.div.class(styles.grid).children(
    h.span.class(styles.fieldLabel).children('Printer'),
    SelectField(h, {
      key: 'print3d-printer',
      props: {
        id: 'print3d-printer',
        label: 'Printer',
        value: setup.printer ?? '',
        options: setup.printers.map(entry => ({ value: entry.id, label: entry.name })),
        wide: true,
      },
      onEmit: ({ value }) => ViewerMessage.PickedPrinter({ value }),
    }),
    h.span.class(styles.fieldLabel).children('Build plate'),
    SelectField(h, {
      key: 'print3d-plate',
      props: {
        id: 'print3d-plate',
        label: 'Build plate',
        value: setup.plate,
        options: setup.plates.map(plate => ({ value: plate, label: plate })),
        wide: true,
      },
      onEmit: ({ value }) => ViewerMessage.PickedPlate({ value }),
    }),
    h.span.class(styles.fieldLabel).children('Process'),
    SelectField(h, {
      key: 'print3d-process',
      props: {
        id: 'print3d-process',
        label: 'Process',
        value: setup.process ?? '',
        options: setup.processes.map(entry => ({ value: entry.id, label: entry.name })),
        wide: true,
      },
      onEmit: ({ value }) => ViewerMessage.PickedProcess({ value }),
    }),
  ),
)

const sliceTab = Def.fragment((h, model: Model) => {
  if (model.setupState === 'loading' || model.setup === null)
    return model.setupState === 'failed'
      ? PanelParts.error(h, {
          message: `Could not read the slicing setup: ${model.setupError}`,
          recovery: 'Check the server is running, then retry.',
          action: { label: 'Retry', onPress: ViewerMessage.Retry() },
        })
      : PanelParts.loading(h, { label: 'Reading OrcaSlicer’s presets…', rows: 6, marker: 'data-print3d-setup-loading' })
  const setup = model.setup
  if (!setup.available) return h.p.class(styles.notice).attr('data-print3d-setup', 'missing').children(setup.hint)
  const principal = setup.options.filter(option => option.principal)
  const overridden = setup.options.filter(option => option.overridden).length
  return h.div
    .class(styles.section)
    .attr('data-print3d-setup', 'ready')
    .children(
      setupPickers(h, setup),
      filamentRows(h, model),
      h.section
        .class(styles.section)
        .attr('aria-label', 'Principal settings')
        .children(
          h.div.class(styles.sectionHead).children(
            h.h3.class(styles.heading).children('Settings'),
            h.span.class(styles.actions).children(
              setup.undoable
                ? h.button
                    .attr('type', 'button')
                    .attr('data-print3d-undo', '')
                    .attr('data-tip', setup.history[0] === undefined ? undefined : `Undo: ${setup.history[0].summary}`)
                    .class(buttonClasses.ghostSm)
                    .on('click', ViewerMessage.Undo())
                    .children('Undo')
                : null,
              h.button
                .attr('type', 'button')
                .attr('data-print3d-all-settings', '')
                .class(buttonClasses.secondarySm)
                .on('click', ViewerMessage.OpenedSettings())
                .children(`All settings…${overridden === 0 ? '' : ` (${overridden} changed)`}`),
            ),
          ),
          h.div.class(styles.list).children(...principal.map(option => optionRow(h, { option, where: 'tab' }))),
        ),
      ...setup.warnings.map(warning => h.p.key(warning).class(styles.warning).children(warning)),
      setup.history[0] === undefined
        ? null
        : h.span.class(styles.muted).attr('data-print3d-last-change', '').children(`Last change by ${setup.history[0].by}: ${setup.history[0].summary}`),
    )
})

/**
 * All settings…: every option the presets define, searchable, by group, each with its preset value and reset. The kit
 * dialog owns the modal part: focus moves to the search when it opens, stays inside, and Escape closes it wherever focus
 * is (a keydown on the sheet never fired while the button that opened it kept focus).
 */
const settingsSheet = Def.fragment((h, model: Model) => {
  const setup = model.setup
  const query = model.settingsQuery.trim().toLowerCase()
  const options = setup?.options ?? []
  const matching = options.filter(option => query === '' || option.key.toLowerCase().includes(query) || option.label.toLowerCase().includes(query))
  const groups = Presets.groups.map(group => ({ group, options: matching.filter(option => option.group === group) })).filter(entry => entry.options.length > 0)
  return Dialog(h, {
    key: 'print3d-settings',
    // One per panel: two 3D views each keep their own sheet.
    props: { open: model.settingsOpen && setup !== null, id: `print3d-settings-${model.instance.replaceAll(/[^A-Za-z0-9_-]/gu, '-')}` },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => ViewerMessage.ClosedSettings(), Settled: () => undefined },
    view: dialog =>
      h.div.attr('data-part', 'print3d-settings').children(
        dialog.portal(h.dialog)?.children(
          dialog.viewport(h.div.class(dialogClasses.layer)).children(
            dialog.backdrop(h.div.class(dialogClasses.backdrop)),
            dialog
              .popup(h.div.class(`${dialogClasses.sheet} ${styles.sheet}`))
              .attr('data-print3d-settings-sheet', '')
              .children(
                h.div
                  .class(dialogClasses.head)
                  .children(
                    dialog.title(h.h2.class(dialogClasses.title)).children('All settings'),
                    closeButton(h, { onPress: ViewerMessage.ClosedSettings() }),
                  ),
                dialog
                  .initialFocus(h.input)
                  .attr('type', 'search')
                  .attr('aria-label', 'Search the settings')
                  .attr('placeholder', `Search ${options.length} settings…`)
                  .attr('data-print3d-settings-search', '')
                  .class(`${styles.input} ${styles.search}`)
                  .value(model.settingsQuery)
                  .on('input', ({ value }) => ViewerMessage.TypedSettingsQuery({ value })),
                groups.length === 0
                  ? h.p.class(styles.notice).children(`No setting matches “${model.settingsQuery}”.`)
                  : h.div.class(styles.section).children(
                      ...groups.map(entry =>
                        h.section
                          .key(entry.group)
                          .class(styles.section)
                          .attr('data-print3d-group', entry.group)
                          .children(
                            h.h3.class(styles.groupHead).children(`${entry.group} · ${entry.options.length}`),
                            h.div.class(styles.list).children(...entry.options.map(option => optionRow(h, { option, where: 'sheet' }))),
                          ),
                      ),
                    ),
                h.div
                  .class(dialogClasses.actions)
                  .children(
                    setup?.undoable === true
                      ? h.button.attr('type', 'button').class(buttonClasses.ghost).on('click', ViewerMessage.Undo()).children('Undo')
                      : null,
                    h.button.attr('type', 'button').class(buttonClasses.primary).on('click', ViewerMessage.ClosedSettings()).children('Done'),
                  ),
              ),
          ),
        ),
      ),
  })
})

const viewTab = Def.fragment((h, model: Model) => {
  const colours = filamentColours(model)
  return h.div.class(styles.body).children(
    h.div
      .class(styles.stage)
      .attr('data-print3d-stage', model.instance)
      .children(
        h.canvas
          .class(styles.canvas)
          .attr('data-print3d-canvas', model.instance)
          .attr('aria-label', `${model.name} in 3D`)
          .onMount(DrawStage({ instance: model.instance, hidden: model.hidden, colours: [...colours], bed: model.setup?.bed ?? null })),
      ),
    h.section
      .class(styles.section)
      .attr('aria-label', 'Parts')
      .children(
        h.div
          .class(styles.sectionHead)
          .children(
            h.h3.class(styles.heading).children(`Parts (${model.parts.length})`),
            model.hidden.length === 0 ? null : h.span.class(styles.muted).children(`${model.hidden.length} hidden`),
          ),
        h.div.class(styles.list).children(
          ...model.parts.map(part => {
            const hidden = model.hidden.includes(part.name)
            return h.div
              .key(part.name)
              .class(styles.row)
              .attr('data-print3d-part', part.name)
              .children(
                h.button
                  .attr('type', 'button')
                  .attr('aria-pressed', hidden ? 'false' : 'true')
                  .attr('aria-label', `${hidden ? 'Show' : 'Hide'} ${part.name}`)
                  .attr('data-print3d-toggle-part', part.name)
                  .class(styles.eye)
                  .on('click', ViewerMessage.ToggledPart({ name: part.name }))
                  .children(hidden ? '○' : '●'),
                h.span
                  .class(styles.swatch)
                  .attr('style', `background:${colours[part.filament - 1] ?? part.colour ?? '#F2F2F2'}`)
                  .attr('aria-hidden', 'true'),
                h.span.class(hidden ? `${styles.rowName} ${styles.off}` : styles.rowName).children(part.name),
                h.span.class(styles.meta).children(`filament ${part.filament} · ${part.triangles.toLocaleString('en')} △`),
              )
          }),
        ),
      ),
    model.setupState === 'ready' && model.setup?.available === true ? filamentRows(h, model) : null,
    ...model.notes.map(note => h.p.key(note).class(styles.muted).children(note)),
  )
})

const slicedTab = Def.fragment((h, model: Model) => {
  if (model.slicedState === 'loading')
    return h.div.class(styles.body).children(PanelParts.loading(h, { label: 'Reading the sliced file…', rows: 4, marker: 'data-print3d-sliced-loading' }))
  if (model.slicedState === 'failed')
    return h.div.class(styles.body).children(h.p.class(styles.error).attr('role', 'alert').children(`Could not read the sliced file: ${model.slicedError}`))
  const sliced = model.sliced
  if (sliced === null)
    return h.div.class(styles.body).children(
      PanelParts.empty(h, {
        title: 'Not sliced yet',
        text: 'Slice the model to see its paths layer by layer, its time and its filament.',
        action: model.kind === 'model' ? { label: 'Slice', onPress: ViewerMessage.Sliced() } : undefined,
        marker: 'data-print3d-sliced-empty',
      }),
    )
  const layers = Math.max(1, sliced.layerZ.length)
  const layer = Math.min(model.layer, layers - 1)
  const z = sliced.layerZ[layer]
  return h.div
    .class(styles.body)
    .attr('data-print3d-sliced', sliced.name)
    .children(
      h.div
        .class(styles.stage)
        .attr('data-print3d-toolpaths', model.instance)
        .children(
          h.canvas
            .class(styles.canvas)
            .attr('aria-label', `${sliced.name}: toolpaths up to layer ${layer + 1}`)
            .onMount(DrawToolpaths({ instance: model.instance, version: sliced.version, layer, colourBy: model.colourBy, hidden: [...model.hiddenFeatures] })),
        ),
      h.div.class(styles.slider).children(
        h.div.class(styles.sectionHead).children(
          h.label
            .class(styles.fieldLabel)
            .attr('for', `print3d-layer-${model.instance}`)
            .attr('data-print3d-layer', String(layer + 1))
            .children(`Layer ${layer + 1} of ${layers}${z === undefined ? '' : ` · ${z} mm`}`),
          PanelParts.segmented(h, {
            label: 'Colour by',
            value: model.colourBy,
            options: [
              { value: 'feature', label: 'Feature' },
              { value: 'filament', label: 'Filament' },
            ],
            onPick: value => ViewerMessage.PickedColourBy({ value }),
            marker: 'data-print3d-colour-by',
          }),
        ),
        h.input
          .attr('type', 'range')
          .attr('id', `print3d-layer-${model.instance}`)
          .attr('min', '1')
          .attr('max', String(layers))
          .attr('step', '1')
          .attr('aria-valuetext', `Layer ${layer + 1} of ${layers}`)
          .attr('data-print3d-layer-slider', '')
          .class(styles.range)
          .value(String(layer + 1))
          .on('input', ({ value }) => ViewerMessage.MovedLayer({ value })),
      ),
      h.div
        .class(styles.stats)
        .attr('data-print3d-stats', '')
        .children(
          h.div.class(styles.stat).children(h.span.class(styles.muted).children('Time'), h.span.class(styles.statValue).children(sliced.totalTime ?? '?')),
          h.div
            .class(styles.stat)
            .children(
              h.span.class(styles.muted).children('Layers'),
              h.span.class(styles.statValue).children(sliced.layers === null ? '?' : String(sliced.layers)),
            ),
          h.div
            .class(styles.stat)
            .children(
              h.span.class(styles.muted).children('Filament'),
              h.span.class(styles.statValue).children(sliced.grams === null ? '?' : `${sliced.grams} g`),
            ),
        ),
      model.colourBy === 'feature'
        ? h.div
            .class(styles.chips)
            .attr('role', 'group')
            .attr('aria-label', 'Features')
            .children(
              ...sliced.features.map(feature =>
                h.button
                  .key(feature.name)
                  .attr('type', 'button')
                  .class(styles.featureChip)
                  .attr('data-feature', feature.name)
                  .attr('aria-pressed', model.hiddenFeatures.includes(feature.name) ? 'false' : 'true')
                  .on('click', ViewerMessage.ToggledFeature({ name: feature.name }))
                  .children(h.span.class(styles.swatch).attr('style', `background:${feature.colour}`).attr('aria-hidden', 'true'), feature.name),
              ),
            )
        : null,
      h.section
        .class(styles.section)
        .attr('aria-label', 'Filaments used')
        .children(
          h.h3.class(styles.heading).children('Filaments'),
          h.div.class(styles.list).children(
            ...sliced.filaments.map(filament =>
              h.div
                .key(String(filament.index))
                .class(styles.row)
                .attr('data-print3d-sliced-filament', String(filament.index))
                .children(
                  h.span
                    .class(styles.swatch)
                    .attr('style', `background:${filament.colour ?? 'transparent'}`)
                    .attr('aria-hidden', 'true'),
                  h.span
                    .class(styles.rowName)
                    .children(`${filament.index} · ${filament.material ?? '?'}${filament.preset === null ? '' : ` · ${filament.preset}`}`),
                  h.span
                    .class(styles.meta)
                    .children(`${filament.grams === null ? '?' : `${filament.grams} g`}${filament.metres === null ? '' : ` · ${filament.metres} m`}`),
                ),
            ),
          ),
        ),
      ...sliced.warnings.map(warning => h.p.key(warning).class(styles.warning).children(`OrcaSlicer: ${warning}`)),
      h.section
        .class(styles.section)
        .attr('aria-label', 'Sliced with')
        .children(
          h.h3.class(styles.heading).children('Sliced with'),
          h.span.class(styles.muted).children([sliced.printer, sliced.process, sliced.plate].filter(part => part !== null).join(' · ')),
          h.dl
            .class(styles.settings)
            .children(
              ...sliced.settings.flatMap(setting => [
                h.dt.key(`k-${setting.key}`).class(styles.settingKey).children(setting.label),
                h.dd.key(`v-${setting.key}`).class(styles.settingValue).children(setting.value),
              ]),
            ),
        ),
      sliced.thinned ? h.p.class(styles.muted).children('The paths are simplified to stay fast to draw; the numbers are the file’s own.') : null,
    )
})

/** `7 s`, `1 min 05 s`: how long a slice has run. */
export const formatElapsed = (seconds: number): string =>
  seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`

const setupLine = (model: Model): string => {
  const setup = model.setup
  if (model.setupState === 'loading') return 'Reading the setup…'
  if (setup === null || !setup.available) return setup?.hint ?? model.setupError
  const filaments = setup.chosenFilaments.length
  return `${nameOf(setup.printers, setup.printer)} · ${nameOf(setup.processes, setup.process)} · ${setup.plate}${filaments > 1 ? ` · ${filaments} filaments` : ''}`
}

const view = Def.fragment((h, model: Model) => {
  const sliced = model.sliced
  const canSlice = model.kind === 'model' && model.path !== '' && model.loaded && model.error === '' && model.setup?.available === true && !model.slicing
  const facts =
    model.kind === 'slice'
      ? sliced === null
        ? ''
        : `Sliced · ${sliced.totalTime ?? '?'} · ${sliced.grams === null ? '?' : `${sliced.grams} g`}`
      : model.name === ''
        ? ''
        : `${model.format.toUpperCase()} · ${model.triangles.toLocaleString('en')} triangles · ${model.parts.length} part(s)`
  const tabs =
    model.kind === 'slice'
      ? null
      : PanelParts.segmented(h, {
          label: 'Tab',
          value: model.tab,
          options: [
            { value: 'view', label: '3D view' },
            { value: 'slice', label: 'Slice' },
            { value: 'sliced', label: 'Sliced' },
          ],
          onPick: value => ViewerMessage.Tabbed({ tab: value }),
          marker: 'data-print3d-tab',
        })
  const body = (() => {
    if (model.error !== '') return h.div.class(styles.body).children(h.p.class(styles.error).attr('role', 'alert').children(model.error))
    if (model.kind === 'model' && !model.loaded)
      return h.div.class(styles.body).children(PanelParts.loading(h, { label: 'Reading the model…', rows: 3, marker: 'data-print3d-loading' }))
    switch (model.tab) {
      case 'slice':
        return h.div.class(styles.body).children(sliceTab(h, model))
      case 'sliced':
        return slicedTab(h, model)
      case 'view':
        return viewTab(h, model)
    }
  })()
  const bar =
    model.tab === 'sliced' || model.kind === 'slice'
      ? h.div.class(styles.bar).children(
          h.span.class(styles.barText).children(model.notice !== '' ? model.notice : sliced === null ? '' : sliced.name),
          h.span.class(styles.actions).children(
            model.kind === 'model' && sliced !== null
              ? h.button
                  .attr('type', 'button')
                  .class(buttonClasses.secondary)
                  .attr('disabled', canSlice ? undefined : '')
                  .on('click', ViewerMessage.Sliced())
                  .children(model.slicing ? 'Slicing…' : 'Slice again')
              : null,
            sliced === null
              ? model.kind === 'model'
                ? h.button
                    .attr('type', 'button')
                    .attr('data-print3d-slice', '')
                    .class(buttonClasses.primary)
                    .attr('disabled', canSlice ? undefined : '')
                    .on('click', ViewerMessage.Sliced())
                    .children(model.slicing ? 'Slicing…' : 'Slice')
                : null
              : h.button
                  .attr('type', 'button')
                  .attr('data-print3d-print', '')
                  .class(buttonClasses.primary)
                  .on('click', ViewerMessage.OpenedPrint())
                  .children('Print…'),
          ),
        )
      : h.div.class(styles.bar).children(
          h.span
            .class(styles.barText)
            .attr('data-print3d-setup-line', '')
            .children(model.saving > 0 ? 'Saving the setup…' : setupLine(model)),
          h.button
            .attr('type', 'button')
            .attr('data-print3d-slice', '')
            .attr('aria-busy', model.slicing ? 'true' : undefined)
            .attr('disabled', canSlice ? undefined : '')
            .class(buttonClasses.primary)
            .on('click', ViewerMessage.Sliced())
            .children(model.slicing ? 'Slicing…' : 'Slice'),
        )
  return h.div
    .class(styles.page)
    .attr('data-print3d-viewer', model.instance)
    .attr('data-print3d-tab-shown', model.tab)
    .children(
      h.div
        .key('head')
        .class(styles.head)
        .children(
          h.div
            .class(styles.title)
            .children(h.span.class(styles.name).children(model.name === '' ? '3D view' : model.name), h.span.class(styles.facts).children(facts)),
          tabs,
        ),
      model.slicing
        ? h.div
            .key('slicing')
            .class(styles.body)
            .attr('data-print3d-slicing', '')
            .attr('aria-live', 'polite')
            .children(
              h.div.class(styles.progress).attr('aria-hidden', 'true').children(h.div.class(styles.progressFill)),
              h.div.class(styles.sectionHead).children(
                h.span
                  .class(styles.muted)
                  .attr('data-print3d-elapsed', String(model.elapsed))
                  .children(`OrcaSlicer is slicing ${model.name} · ${formatElapsed(model.elapsed)}`),
                h.button
                  .attr('type', 'button')
                  .attr('data-print3d-cancel-slice', '')
                  .class(buttonClasses.secondarySm)
                  .on('click', ViewerMessage.CancelledSlice())
                  .children('Cancel'),
              ),
              h.span.class(styles.muted).children(setupLine(model)),
            )
        : null,
      model.sliceError === ''
        ? null
        : h.div
            .key('slice-error')
            .class(styles.body)
            .children(
              h.p.class(styles.error).attr('role', 'alert').attr('data-print3d-slice-error', '').children(model.sliceError),
              model.said.length === 0 ? null : h.pre.class(styles.said).children(model.said.join('\n')),
            ),
      model.saveError === ''
        ? null
        : h.div.key('save-error').class(styles.body).children(h.p.class(styles.error).attr('role', 'alert').children(model.saveError)),
      h.div.key(`tab-${model.tab}`).class(styles.tabBody).children(body),
      h.div.key('bar').children(bar),
      settingsSheet(h, model),
      model.printOpen && sliced !== null
        ? PrintDialog(h, {
            key: `print-${sliced.version}`,
            props: {
              file: sliced.path,
              name: sliced.name,
              sliced: [sliced.process, sliced.plate].filter(part => part !== null).join(' · '),
              estimate: `${sliced.totalTime ?? '?'} · ${sliced.grams === null ? '?' : `${sliced.grams} g`}`,
              filaments: sliced.filaments.map(filament => ({
                index: filament.index,
                material: filament.material,
                colour: filament.colour,
                grams: filament.grams,
                slot: model.setup?.chosenFilaments[filament.index - 1]?.slot ?? null,
              })),
            },
            onEmit: event =>
              event._tag === 'Closed' ? ViewerMessage.ClosedPrint() : ViewerMessage.Printed({ printer: event.printer, remoteName: event.remoteName }),
          })
        : null,
    )
})

/** One configure change: the model counts it as in flight (the bar says "Saving…") and the command runs it. */
const run = (model: Model, change: typeof ConfigureArgs.Type) => ({
  next: { ...model, saving: model.saving + 1, saveError: '' } satisfies Model,
  command: Configure.make({ change }),
})

export const Print3dViewerNoDeps = Def.make({
  init: $ => {
    // The panel can open before the server answers: the kind comes from the file's name, the rest from the reads.
    const opened = $.set(initial)
    return opened.run(LoadModel.make()).run(LoadSetup.make()).run(LoadTrays.make())
  },
  update: {
    Loaded: ($, loaded) => {
      const slice = isSlicePath(loaded.path)
      const next: Model = {
        ...$.model,
        instance: loaded.instance,
        path: loaded.path,
        kind: slice ? 'slice' : 'model',
        tab: slice ? 'sliced' : $.model.tab,
        name: loaded.name,
        format: loaded.format,
        triangles: loaded.triangles,
        sizeBytes: loaded.sizeBytes,
        parts: [...loaded.parts],
        notes: [...loaded.notes],
        loaded: true,
        error: '',
      }
      // A model sliced before (its `.gcode.3mf` beside it) opens with that slice in the Sliced tab, as a slicer reopens a project.
      return slice
        ? $.set({ ...next, slicedState: 'loading' }).run(LoadSlice.make({ path: loaded.path }))
        : $.set(next).run(LoadSlice.make({ path: slicePathOf(loaded.path), quiet: true }))
    },
    Failed: ($, { message }) => $.set({ ...$.model, loaded: true, error: message }),
    Tabbed: ($, { tab }) => $.set({ ...$.model, tab: Schema.is(Tab)(tab) ? tab : 'view' }),
    ToggledPart: ($, { name }) =>
      $.set({ ...$.model, hidden: $.model.hidden.includes(name) ? $.model.hidden.filter(each => each !== name) : [...$.model.hidden, name] }),
    SetupRead: ($, { setup }) => $.set({ ...$.model, setup, setupState: 'ready', setupError: '', saving: Math.max(0, $.model.saving - 1) }),
    SetupFailed: ($, { message }) => $.set({ ...$.model, setupState: 'failed', setupError: message }),
    Configured: ($, { change }) => {
      const step = run($.model, change)
      return $.set(step.next).run(step.command)
    },
    SaveFailed: ($, { message }) => $.set({ ...$.model, saving: Math.max(0, $.model.saving - 1), saveError: message }).run(LoadSetup.make()),
    SetOption: ($, { key, value }) => {
      const step = run($.model, { set: { [key]: value } })
      return $.set(step.next).run(step.command)
    },
    ResetOption: ($, { key }) => {
      const step = run($.model, { reset: [key] })
      return $.set(step.next).run(step.command)
    },
    PickedPrinter: ($, { value }) => {
      const step = run($.model, { printer: value })
      return $.set(step.next).run(step.command)
    },
    PickedProcess: ($, { value }) => {
      const step = run($.model, { process: value })
      return $.set(step.next).run(step.command)
    },
    PickedPlate: ($, { value }) => {
      const step = run($.model, { plate: value })
      return $.set(step.next).run(step.command)
    },
    PickedFilamentPreset: ($, { index, value }) => {
      const entry = $.model.setup?.filaments.find(candidate => candidate.id === value)
      const filaments = withFilament($.model, index, filament => ({ preset: value, colour: entry?.colour ?? filament.colour }))
      const step = run($.model, { filaments: [...filaments] })
      return $.set(step.next).run(step.command)
    },
    PickedFilamentColour: ($, { index, value }) => {
      const filaments = withFilament($.model, index, filament => ({ preset: filament.preset, colour: value.toUpperCase() }))
      const step = run($.model, { filaments: [...filaments] })
      return $.set(step.next).run(step.command)
    },
    PickedFilamentTray: ($, { index, slot }) => {
      const tray = $.model.trays.find(candidate => candidate.slot === slot)
      if (tray === undefined) return $.set($.model)
      const preset = $.model.setup?.filaments.find(entry => entry.name === tray.preset)
      const filaments = withFilament($.model, index, filament => ({
        preset: preset?.id ?? filament.preset,
        colour: Trays.normaliseColour(tray.colour) ?? filament.colour,
        slot,
      }))
      const step = run($.model, { filaments: [...filaments] })
      return $.set(step.next).run(step.command)
    },
    Undo: $ => {
      const step = run($.model, { undo: true })
      return $.set(step.next).run(step.command)
    },
    OpenedSettings: $ => $.set({ ...$.model, settingsOpen: true }),
    ClosedSettings: $ => $.set({ ...$.model, settingsOpen: false }),
    TypedSettingsQuery: ($, { value }) => $.set({ ...$.model, settingsQuery: value }),
    Sliced: $ =>
      $.set({ ...$.model, slicing: true, elapsed: 0, sliceError: '', said: [], notice: '' })
        .run(SliceModel.make({ path: $.model.path }))
        .run(Tick.make()),
    Ticked: $ => ($.model.slicing ? $.set({ ...$.model, elapsed: $.model.elapsed + 1 }).run(Tick.make()) : $.set($.model)),
    // The person's Cancel interrupts the call: the transport cancels it on the server, whose scope stops OrcaSlicer and
    // removes its job folder (`test/slice-cancel.system.test.ts`).
    CancelledSlice: $ =>
      $.model.slicing
        ? $.set({ ...$.model, slicing: false, notice: `Slice cancelled after ${$.model.elapsed} s: nothing was written.` })
            .run(Command.interrupt(SliceModel))
            .run(Command.interrupt(Tick))
        : $.set($.model),
    SlicedDone: ($, { output }) =>
      $.set({ ...$.model, slicing: false, tab: 'sliced', slicedState: 'loading', notice: '' }).run(LoadSlice.make({ path: output })),
    SliceFailed: ($, { message, said }) => $.set({ ...$.model, slicing: false, sliceError: message, said: [...said] }),
    // The start and end sequences (`Custom`) start hidden, as a slicer's preview leaves them out of the part.
    SliceRead: ($, { summary }) =>
      $.set({ ...$.model, sliced: summary, slicedState: 'ready', slicedError: '', layer: Math.max(0, summary.layerZ.length - 1), hiddenFeatures: ['Custom'] }),
    SliceReadFailed: ($, { message }) => $.set({ ...$.model, slicedState: 'failed', slicedError: message }),
    NoSliceYet: $ => $.set($.model),
    MovedLayer: ($, { value }) => $.set({ ...$.model, layer: Math.max(0, Math.round(Number(value) || 1) - 1) }),
    PickedColourBy: ($, { value }) => $.set({ ...$.model, colourBy: value === 'filament' ? 'filament' : 'feature' }),
    ToggledFeature: ($, { name }) =>
      $.set({
        ...$.model,
        hiddenFeatures: $.model.hiddenFeatures.includes(name) ? $.model.hiddenFeatures.filter(each => each !== name) : [...$.model.hiddenFeatures, name],
      }),
    TraysRead: ($, { printer, trays }) => $.set({ ...$.model, trayPrinter: printer, trays: [...trays], traysState: 'ready' }),
    TraysUnavailable: ($, { reason }) => $.set({ ...$.model, traysState: reason === 'none' || reason === 'failed' ? reason : 'absent' }),
    OpenedPrint: $ => $.set({ ...$.model, printOpen: true }),
    ClosedPrint: $ => $.set({ ...$.model, printOpen: false }),
    Printed: ($, { printer, remoteName }) => $.set({ ...$.model, notice: `Printing on ${printer}: ${remoteName}` }),
    Retry: $ => $.set({ ...$.model, setupState: 'loading', setupError: '' }).run(LoadSetup.make()),
  },
  view: (h, model) => view(h, model),
})

export const Print3dViewer = Print3dViewerNoDeps.pipe(
  Component.provide([LoadModel.layer, LoadSetup.layer, Configure.layer, SliceModel.layer, LoadSlice.layer, LoadTrays.layer, Tick.layer], { local: true }),
)

export default { component: Print3dViewer, events: IslandEvents } satisfies IslandModule
