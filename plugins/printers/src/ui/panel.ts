import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Effect, Option, Queue, Redacted, Schema, Stream } from 'effect'
import {
  type AmsTray,
  type ConnectionState,
  type PrintState,
  CameraFormat,
  PrinterStatus,
  PrinterSummary,
  printersAdd,
  printersCamera,
  printersList,
  printersRemove,
  printersStatus,
  printersUpdate,
  printersWatch,
} from '../contracts.ts'
import { panelPrinterParam } from '../ui-metadata.ts'

/**
 * The printers panel: one printer's live state beside the thread, as Bambu Handy and Bambu Studio's device tab show
 * it (the camera on top, the job, the temperatures, then the AMS as coloured spools), in DSH's quiet chrome. Everything
 * shown is `printers.watch`'s answer and everything done is an operation (`printers.camera`, `printers.add`…); two
 * panels keep their own printer, camera and form. The camera starts on a press: a transcoder on the server per viewer
 * costs CPU, so nothing runs until someone watches, and it stops when the panel or the camera closes.
 */

const Quality = Schema.Literals(['low', 'medium', 'high'])
type Quality = typeof Quality.Type

/** What each quality asks the server's transcoder: frames per second, kbit/s and picture width. */
const qualities = {
  low: { fps: 5, bitrate: 400, width: 640, label: 'Low' },
  medium: { fps: 15, bitrate: 1500, width: 1280, label: 'Medium' },
  high: { fps: 30, bitrate: 4000, width: 1920, label: 'High' },
} as const satisfies Record<Quality, { readonly fps: number; readonly bitrate: number; readonly width: number; readonly label: string }>

const Form = Schema.Struct({
  mode: Schema.Literals(['add', 'edit']),
  name: Schema.String,
  model: Schema.String,
  host: Schema.String,
  serial: Schema.String,
  accessCode: Schema.String,
  saving: Schema.Boolean,
  confirmRemove: Schema.Boolean,
  error: Schema.String,
})
type Form = typeof Form.Type

const FormField = Schema.Literals(['name', 'model', 'host', 'serial', 'accessCode'])

export const PrintersMessage = UiSchema.TaggedEnum({
  ListRead: { instance: Schema.String, printers: Schema.Array(PrinterSummary), wanted: Schema.String },
  ListFailed: { message: Schema.String },
  Picked: { printerId: Schema.String },
  Watched: { status: PrinterStatus },
  WatchFailed: { message: Schema.String },
  Refreshed: {},
  CameraStarted: {},
  CameraStopped: {},
  CameraLinked: { url: Schema.String, format: CameraFormat },
  CameraFailed: { message: Schema.String },
  CameraPlaying: {},
  VideoFailed: {},
  QualityPicked: { quality: Schema.String },
  FormOpened: { mode: Schema.Literals(['add', 'edit']) },
  FormTyped: { field: FormField, value: Schema.String },
  FormSaved: {},
  FormCancelled: {},
  Saved: { printerId: Schema.String },
  SaveFailed: { message: Schema.String },
  RemoveAsked: {},
  Removed: {},
  Settled: {},
})
export type PrintersMessage = typeof PrintersMessage.Type

const Model = Schema.Struct({
  instance: Schema.String,
  printerId: Schema.String,
  /** `null` until `printers.list` answered: unknown, never "no printers". */
  printers: Schema.NullOr(Schema.Array(PrinterSummary)),
  status: Schema.NullOr(PrinterStatus),
  error: Schema.String,
  camera: Schema.Struct({ on: Schema.Boolean, url: Schema.String, format: CameraFormat, quality: Quality, error: Schema.String, playing: Schema.Boolean }),
  form: Schema.NullOr(Form),
})
type Model = typeof Model.Type

const instanceOf = Effect.map(Effect.serviceOption(IslandInstance), found =>
  Option.match(found, { onNone: () => 'printers', onSome: value => value.id.replace(/[^\w-]/gu, '-') }),
)

/** The panel's first read: every printer, and the one this panel was opened on. */
export class ReadPrinters extends Command.Service<ReadPrinters>()('printers-panel/ReadPrinters', { args: {}, success: PrintersMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const instance = yield* instanceOf
      return () =>
        client.invoke(printersList, {}).pipe(
          Effect.map(list => PrintersMessage.ListRead({ instance, printers: list.printers, wanted: params[panelPrinterParam] ?? '' })),
          Effect.catch(error => Effect.succeed(PrintersMessage.ListFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Asks the printer to resend its whole state; the answer arrives through the watch. */
export class RefreshPrinter extends Command.Service<RefreshPrinter>()('printers-panel/RefreshPrinter', {
  args: { printerId: Schema.String },
  success: PrintersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ printerId }: { readonly printerId: string }) =>
        client.invoke(printersStatus, { printerId, refresh: true }).pipe(
          Effect.map(status => PrintersMessage.Watched({ status })),
          Effect.catch(error => Effect.succeed(PrintersMessage.WatchFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * Where the server answers HTTP: the page's own origin when the server serves it (the owner's HTTPS address included,
 * a relative link), else the transport's, which a dev page names in its `notrecode-ws` tag.
 */
/** Whether this browser decodes the H.264 the MP4 stream carries (x264's High profile, level 4.0). */
const playsH264 = () => document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028"') !== ''

const originOf = (ws: string) => {
  const match = /^wss?:\/\/[^/]+/u.exec(ws)
  return match === null ? '' : match[0].replace(/^ws/u, 'http')
}

/** A fresh camera link at the panel's quality: the server starts its transcoder only when the picture is opened. */
export class LinkCamera extends Command.Service<LinkCamera>()('printers-panel/LinkCamera', {
  args: { printerId: Schema.String, quality: Quality, format: CameraFormat },
  success: PrintersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (input: { readonly printerId: string; readonly quality: Quality; readonly format: CameraFormat }) => {
        const quality = qualities[input.quality]
        // A browser without an H.264 decoder (Chromium builds without proprietary codecs) gets the JPEG stream at once.
        const format = input.format === 'mp4' && !playsH264() ? 'mjpeg' : input.format
        return client.invoke(printersCamera, { printerId: input.printerId, fps: quality.fps, bitrate: quality.bitrate, width: quality.width, format }).pipe(
          Effect.map(link => {
            const ws = document.querySelector('meta[name="notrecode-ws"]')?.getAttribute('content') ?? ''
            const base = ws === '' ? '' : originOf(ws)
            return PrintersMessage.CameraLinked({ url: `${base}${link.url}&format=${link.format}`, format: link.format })
          }),
          Effect.catch(error => Effect.succeed(PrintersMessage.CameraFailed({ message: describeError(error) }))),
        )
      }
    }),
  )
}

/** The fields an edit changes: a serial or a code left blank keeps the stored one. */
const updateOf = (printerId: string, form: Form) => {
  const base = { printerId, name: form.name, model: form.model, host: form.host }
  const withSerial = form.serial === '' ? base : { ...base, serial: form.serial }
  return form.accessCode === '' ? withSerial : { ...withSerial, accessCode: Redacted.make(form.accessCode) }
}

/** Adds, changes or forgets a printer; the form's answer, then the list again. */
export class SavePrinter extends Command.Service<SavePrinter>()('printers-panel/SavePrinter', {
  args: { printerId: Schema.String, form: Form, remove: Schema.Boolean },
  success: PrintersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (input: { readonly printerId: string; readonly form: Form; readonly remove: boolean }) => {
        const { form } = input
        const call: Effect.Effect<typeof PrintersMessage.Type, unknown> = input.remove
          ? Effect.as(client.invoke(printersRemove, { printerId: input.printerId, confirm: true }), PrintersMessage.Removed())
          : form.mode === 'add'
            ? Effect.map(
                client.invoke(printersAdd, {
                  name: form.name,
                  model: form.model,
                  host: form.host,
                  serial: form.serial,
                  accessCode: Redacted.make(form.accessCode),
                }),
                added => PrintersMessage.Saved({ printerId: added.id }),
              )
            : Effect.map(client.invoke(printersUpdate, updateOf(input.printerId, form)), updated => PrintersMessage.Saved({ printerId: updated.id }))
        return call.pipe(Effect.catch(error => Effect.succeed(PrintersMessage.SaveFailed({ message: describeError(error) }))))
      }
    }),
  )
}

/** The printer's status as it changes, for the panel's printer only; nothing while none is chosen. */
const watchOf = (printerId: string) =>
  printerId === ''
    ? Stream.empty
    : Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(printersWatch, { printerId })))).pipe(
        Stream.map(status => PrintersMessage.Watched({ status })),
        Stream.catchCause(cause => Stream.make(PrintersMessage.WatchFailed({ message: `The printer's status could not be read (${String(cause)}).` }))),
      )

/**
 * Plays the camera link in the `<video>` or `<img>` it is mounted on (a muted video, so the browser lets it start by
 * itself), says when the first frame is drawn, and lets go of the link when the camera stops or the panel closes:
 * clearing the source ends the request, and the server's transcoder with it.
 */
export const PlayCamera = Mount.makeStream('PrintersCamera', { args: { url: Schema.String } }, (element: HTMLVideoElement | HTMLImageElement, args) =>
  Stream.callback<typeof PrintersMessage.Type>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const playing = () => Queue.offerUnsafe(queue, PrintersMessage.CameraPlaying())
        const event = element instanceof HTMLVideoElement ? 'playing' : 'load'
        element.addEventListener(event, playing, { once: true })
        if (element instanceof HTMLVideoElement) {
          element.muted = true
          element.playsInline = true
          element.src = args.url
          void element.play().catch(() => undefined)
        } else element.src = args.url
        return () => {
          element.removeEventListener(event, playing)
          element.removeAttribute('src')
          if (element instanceof HTMLVideoElement) element.load()
        }
      }),
      release => Effect.sync(release),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

const styles = {
  page: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    boxSizing: 'border-box',
    minHeight: '100%',
    paddingInline: 3,
    paddingBlock: 2,
    paneNarrow: { paddingInline: 1.5, gap: 1.5 },
  }),
  bar: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }),
  name: css.class({
    margin: 0,
    fontSize: 'md',
    fontWeight: 'semibold',
    color: 'fg',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  grow: css.class({ flex: '1 1 auto' }),
  end: css.class({ marginInlineStart: 'auto' }),
  mark: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, color: 'fg-muted', fontSize: 'sm', whiteSpace: 'nowrap' }),
  dot: css.class({ display: 'inline-block', width: '8px', height: '8px', borderRadius: 'round', flex: 'none' }),
  camera: css.class({
    position: 'relative',
    width: '100%',
    aspectRatio: '16 / 9',
    borderRadius: 'md',
    overflow: 'hidden',
    backgroundColor: 'bg-inverse',
    display: 'grid',
    placeItems: 'center',
  }),
  live: css.class({
    position: 'absolute',
    top: '8px',
    left: '8px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    paddingInline: 0.75,
    height: '20px',
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  liveDot: css.class({ width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'danger' }),
  picture: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'contain', backgroundColor: 'bg-inverse' }),
  cameraIdle: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    color: 'fg-inverse',
    fontSize: 'sm',
    textAlign: 'center',
    padding: 2,
  }),
  cameraBar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  /** Bambu Studio's device tab: the camera and the job on the left, the readouts and the AMS on the right; one column in a narrow pane. */
  columns: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 3fr) minmax(300px, 2fr)',
    gap: 3,
    alignItems: 'start',
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 2 },
  }),
  label: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  strong: css.class({ color: 'fg', fontWeight: 'medium' }),
  track: css.class({ position: 'relative', height: '6px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  fill: css.class({ position: 'absolute', insetBlock: 0, left: 0, backgroundColor: 'fg' }),
  numbers: css.class({
    display: 'flex',
    justifyContent: 'space-between',
    gap: 1,
    flexWrap: 'wrap',
    fontSize: 'sm',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  temps: css.class({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 1 }),
  temp: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    minWidth: 0,
  }),
  tempValue: css.class({ fontFamily: 'mono', fontSize: 'md', color: 'fg', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  tempTarget: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  unitHead: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, flexWrap: 'wrap', fontSize: 'sm', color: 'fg-muted' }),
  trays: css.class({ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  tray: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 1.25,
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    textAlign: 'center',
  }),
  trayActive: css.class({ borderColor: 'accent', outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' }),
  slot: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle' }),
  spool: css.class({
    position: 'relative',
    width: '40px',
    height: '40px',
    borderRadius: 'round',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    boxSizing: 'border-box',
    display: 'grid',
    placeItems: 'center',
  }),
  spoolEmpty: css.class({ borderStyle: 'dashed', backgroundColor: 'transparent' }),
  hub: css.class({
    width: '12px',
    height: '12px',
    borderRadius: 'round',
    backgroundColor: 'bg-raised',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
  }),
  material: css.class({ fontSize: 'sm', color: 'fg', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  remain: css.class({ width: '100%', display: 'flex', flexDirection: 'column', gap: 0.5, alignItems: 'center' }),
  remainTrack: css.class({ width: '70%', height: '3px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden', position: 'relative' }),
  remainFill: css.class({ position: 'absolute', insetBlock: 0, left: 0, backgroundColor: 'fg-muted' }),
  meta: css.class({ fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  feeding: css.class({ fontSize: 'xs', color: 'accent-ink' }),
  foot: css.class({
    display: 'flex',
    justifyContent: 'space-between',
    gap: 1,
    flexWrap: 'wrap',
    fontSize: 'xs',
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
  }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: '520px' }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }),
  divider: css.class({ borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', paddingTop: 1.5 }),
  icon: css.class({ display: 'inline-flex' }),
}

const stateWords = {
  idle: 'Idle',
  preparing: 'Preparing',
  printing: 'Printing',
  paused: 'Paused',
  finished: 'Finished',
  failed: 'Failed',
  offline: 'Offline',
  unknown: 'Unknown',
} as const

const dotTones = {
  danger: css.class({ backgroundColor: 'danger' }),
  warning: css.class({ backgroundColor: 'warning' }),
  accent: css.class({ backgroundColor: 'accent' }),
  success: css.class({ backgroundColor: 'success' }),
  quiet: css.class({ backgroundColor: 'fg-subtle' }),
}

/** What the mark says and how it is tinted, by print state, or by connection while the printer is not connected. */
const marks = {
  idle: { word: 'Idle', tone: 'success' },
  preparing: { word: 'Preparing', tone: 'accent' },
  printing: { word: 'Printing', tone: 'accent' },
  paused: { word: 'Paused', tone: 'warning' },
  finished: { word: 'Finished', tone: 'success' },
  failed: { word: 'Failed', tone: 'danger' },
  offline: { word: 'Offline', tone: 'warning' },
  unknown: { word: 'Unknown', tone: 'quiet' },
  connecting: { word: 'Connecting…', tone: 'quiet' },
  error: { word: 'Cannot connect', tone: 'danger' },
} satisfies Record<PrintState | Exclude<ConnectionState, 'connected'>, { readonly word: string; readonly tone: keyof typeof dotTones }>

/** A state is a glyph and a word (DESIGN.md): the dot's colour only reinforces the word. */
const stateMark = (h: Html.H<PrintersMessage>, status: PrinterStatus) => {
  const key = status.printer.connection === 'connected' ? status.state : status.printer.connection
  const mark = marks[key]
  return h.span
    .class(styles.mark)
    .attr('data-printer-state', key)
    .children(h.span.class(`${styles.dot} ${dotTones[mark.tone]}`).attr('aria-hidden', 'true'), mark.word)
}

const degrees = (value: number | null) => (value === null ? '—' : `${Math.round(value)} °C`)

/** A readout and its target; the chamber has no target (`undefined`), so its line stays blank rather than saying off. */
const temperature = (h: Html.H<PrintersMessage>, label: string, value: number | null, target: number | null | undefined) =>
  h.div
    .class(styles.temp)
    .attr('data-printer-temp', label.toLowerCase())
    .children(
      h.span.class(styles.label).children(label),
      h.span.class(styles.tempValue).children(degrees(value)),
      h.span.class(styles.tempTarget).children(target === undefined ? '\u00a0' : target === null || target === 0 ? 'heater off' : `→ ${degrees(target)}`),
    )

const trayView = (h: Html.H<PrintersMessage>, tray: AmsTray) =>
  h.li
    .key(tray.slot)
    .class(tray.active ? `${styles.tray} ${styles.trayActive}` : styles.tray)
    .attr('data-printer-tray', tray.slot)
    .attr(
      'aria-label',
      tray.empty
        ? `${tray.slot}: empty`
        : `${tray.slot}: ${tray.brand ?? tray.material ?? 'unknown'}${tray.colour === null ? '' : ` ${tray.colour}`}${tray.active ? ', feeding now' : ''}`,
    )
    .children(
      h.span.class(styles.slot).children(tray.slot),
      h.span
        .class(tray.empty ? `${styles.spool} ${styles.spoolEmpty}` : styles.spool)
        .attr('aria-hidden', 'true')
        .attr('style', tray.empty || tray.colour === null ? undefined : `background:${tray.colour}`)
        .children(tray.empty ? null : h.span.class(styles.hub)),
      // One name (the brand's, else the material), then what is left when the AMS knows, else the material under a brand.
      h.span
        .class(styles.material)
        .attr('data-tip', tray.preset ?? undefined)
        .children(tray.empty ? 'Empty' : (tray.brand ?? tray.material ?? 'Unknown')),
      tray.empty || tray.remaining === null
        ? tray.empty || tray.brand === null
          ? null
          : h.span.class(styles.meta).children(tray.material ?? '')
        : h.span
            .class(styles.remain)
            .attr('aria-label', `${tray.remaining} % left`)
            .children(
              h.span.class(styles.remainTrack).children(h.span.class(styles.remainFill).attr('style', `width:${Math.max(0, Math.min(100, tray.remaining))}%`)),
              h.span.class(styles.meta).children(`${tray.remaining} %`),
            ),
      tray.active ? h.span.class(styles.feeding).children('Feeding') : null,
    )

const cameraView = (h: Html.H<PrintersMessage>, model: Model, status: PrinterStatus) => {
  if (!status.printer.camera) return null
  const { camera } = model
  const picture =
    camera.on && camera.url !== ''
      ? camera.format === 'mp4'
        ? h.video
            .key(camera.url)
            .class(styles.picture)
            .attr('data-printer-camera', 'video')
            .attr('aria-label', `${status.printer.name} live camera`)
            .attr('muted', '')
            .attr('playsinline', '')
            .attr('autoplay', '')
            .onMount(PlayCamera({ url: camera.url }))
            .on('error', PrintersMessage.VideoFailed())
        : h.img
            .key(camera.url)
            .class(styles.picture)
            .attr('data-printer-camera', 'mjpeg')
            .attr('alt', `${status.printer.name} live camera`)
            .onMount(PlayCamera({ url: camera.url }))
            .on('error', PrintersMessage.CameraFailed({ message: 'The camera stopped. Check "LAN Only Liveview" is on, then press Watch live again.' }))
      : h.div
          .class(styles.cameraIdle)
          .children(
            camera.on ? 'Starting the camera…' : null,
            camera.on
              ? null
              : h.button
                  .attr('type', 'button')
                  .attr('data-printer-camera-start', '')
                  .class(buttonClasses.secondary)
                  .on('click', PrintersMessage.CameraStarted())
                  .children(h.span.class(iconMasks.play).attr('aria-hidden', 'true'), 'Watch live'),
          )
  return h.section
    .class(styles.section)
    .attr('aria-label', 'Camera')
    .children(
      h.div
        .class(styles.camera)
        .children(
          picture,
          camera.playing
            ? h.span.class(styles.live).attr('data-printer-live', '').children(h.span.class(styles.liveDot).attr('aria-hidden', 'true'), 'Live')
            : null,
        ),
      h.div.class(styles.cameraBar).children(
        PanelParts.segmented(h, {
          label: 'Camera quality',
          value: camera.quality,
          options: (['low', 'medium', 'high'] as const).map(value => ({ value, label: qualities[value].label })),
          onPick: value => PrintersMessage.QualityPicked({ quality: value }),
          marker: 'data-printer-quality',
        }),
        camera.on
          ? h.button
              .attr('type', 'button')
              .class(buttonClasses.ghostSm)
              .attr('data-printer-camera-stop', '')
              .on('click', PrintersMessage.CameraStopped())
              .children('Stop video')
          : null,
        h.span
          .class(`${styles.meta} ${styles.end}`)
          .children(
            `${qualities[camera.quality].fps} fps · ${(qualities[camera.quality].bitrate / 1000).toFixed(1)} Mbit/s${camera.on ? ` · ${camera.format === 'mp4' ? 'H.264' : 'MJPEG'}` : ''}`,
          ),
      ),
      camera.error === '' ? null : PanelParts.error(h, { message: camera.error }),
    )
}

const jobView = (h: Html.H<PrintersMessage>, status: PrinterStatus) => {
  const job = status.job
  if (job === null)
    return h.p
      .class(styles.label)
      .attr('data-printer-job', 'none')
      .children(status.state === 'idle' ? 'No job: the printer is ready.' : stateWords[status.state])
  const left =
    job.remainingMinutes === null
      ? ''
      : job.remainingMinutes >= 60
        ? `${Math.floor(job.remainingMinutes / 60)} h ${job.remainingMinutes % 60} min left`
        : `${job.remainingMinutes} min left`
  return h.section
    .class(styles.section)
    .attr('data-printer-job', job.name)
    .attr('aria-label', 'Job')
    .children(
      h.p.class(styles.label).children(h.span.class(styles.strong).children(stateWords[status.state]), ` · ${job.name}`),
      h.div
        .class(styles.track)
        .attr('role', 'progressbar')
        .attr('aria-valuenow', String(Math.round(job.progress)))
        .attr('aria-valuemin', '0')
        .attr('aria-valuemax', '100')
        .children(h.span.class(styles.fill).attr('style', `width:${Math.max(0, Math.min(100, job.progress))}%`)),
      h.div
        .class(styles.numbers)
        .children(
          h.span.children(`${Math.round(job.progress)} %${job.layer === null || job.layers === null ? '' : ` · layer ${job.layer}/${job.layers}`}`),
          h.span.children(left),
        ),
    )
}

const amsView = (h: Html.H<PrintersMessage>, status: PrinterStatus) =>
  h.section
    .class(styles.section)
    .attr('aria-label', 'Filament')
    .children(
      status.ams.length === 0 && status.external === null
        ? h.p.class(styles.label).children(status.reportedAt === null ? 'The AMS is not reported yet.' : 'No AMS and no external spool reported.')
        : null,
      ...status.ams.map(unit =>
        h.div
          .key(unit.label)
          .class(styles.section)
          .attr('data-printer-ams', unit.label)
          .children(
            h.p
              .class(styles.unitHead)
              .children(
                h.span.class(styles.strong).children(`AMS ${unit.label}`),
                unit.humidity === null ? null : h.span.children(`humidity ${unit.humidity}/5`),
                unit.temperature === null ? null : h.span.children(degrees(unit.temperature)),
              ),
            h.ul.class(styles.trays).children(...unit.trays.map(tray => trayView(h, tray))),
          ),
      ),
      status.external === null
        ? null
        : h.div
            .class(styles.section)
            .attr('data-printer-ams', 'Ext')
            .children(
              h.p.class(styles.unitHead).children(h.span.class(styles.strong).children('External spool')),
              h.ul.class(styles.trays).children(trayView(h, status.external)),
            ),
    )

const field = (
  h: Html.H<PrintersMessage>,
  input: {
    readonly label: string
    readonly name: typeof FormField.Type
    readonly value: string
    readonly type?: string
    readonly placeholder?: string
    readonly hint?: string
  },
) =>
  h.label.class(panelClasses.field).children(
    input.label,
    h.input
      .class(panelClasses.input)
      .attr('name', input.name)
      .attr('data-printer-field', input.name)
      .attr('type', input.type ?? 'text')
      .attr('autocomplete', 'off')
      .attr('spellcheck', 'false')
      .attr('placeholder', input.placeholder)
      .value(input.value)
      .on('input', ({ value }) => PrintersMessage.FormTyped({ field: input.name, value })),
    input.hint === undefined ? null : h.span.class(styles.meta).children(input.hint),
  )

const models = ['X1C', 'X1', 'X1E', 'P1S', 'P1P', 'A1', 'A1M'] as const

const formView = (h: Html.H<PrintersMessage>, form: Form, instance: string) =>
  h.section
    .class(styles.form)
    .attr('data-printer-form', form.mode)
    .attr('aria-label', form.mode === 'add' ? 'Add a printer' : 'Change the printer')
    .children(
      h.h2.class(panelClasses.sectionTitle).children(form.mode === 'add' ? 'Add a printer' : 'Change the printer'),
      h.p
        .class(panelClasses.note)
        .children(
          'On the printer: Settings › Network shows its address and access code (LAN mode), Settings › Device its serial. The code is kept in the secret store, never here.',
        ),
      field(h, { label: 'Name', name: 'name', value: form.name, placeholder: 'Atelier X1C' }),
      h.div.class(panelClasses.field).children(
        h.span.children('Model'),
        SelectField(h, {
          key: 'printer-model',
          props: {
            id: `printer-model-${instance}`,
            label: 'Model',
            value: form.model,
            options: models.map(model => ({ value: model, label: model })),
            wide: true,
          },
          onEmit: ({ value }) => PrintersMessage.FormTyped({ field: 'model', value }),
        }),
      ),
      field(h, { label: 'Address', name: 'host', value: form.host, placeholder: '192.168.1.50' }),
      field(h, { label: 'Serial', name: 'serial', value: form.serial, placeholder: form.mode === 'edit' ? 'Unchanged' : '00M09A…' }),
      field(h, {
        label: 'Access code',
        name: 'accessCode',
        value: form.accessCode,
        type: 'password',
        placeholder: form.mode === 'edit' ? 'Unchanged' : '8 characters',
        hint: 'Or secret:ALIAS for a code already stored.',
      }),
      form.error === '' ? null : PanelParts.error(h, { message: form.error }),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('data-printer-save', '')
          .attr('aria-busy', form.saving ? 'true' : undefined)
          .attr('disabled', form.saving ? '' : undefined)
          .class(buttonClasses.primary)
          .on('click', PrintersMessage.FormSaved())
          .children(form.mode === 'add' ? 'Add printer' : 'Save'),
        h.button.attr('type', 'button').class(buttonClasses.ghost).on('click', PrintersMessage.FormCancelled()).children('Cancel'),
      ),
      form.mode === 'edit'
        ? h.div.class(`${styles.actions} ${styles.divider}`).children(
            h.button
              .attr('type', 'button')
              .attr('data-printer-remove', '')
              .class(form.confirmRemove ? buttonClasses.danger : buttonClasses.dangerGhost)
              .on('click', PrintersMessage.RemoveAsked())
              .children(form.confirmRemove ? 'Forget it for good' : 'Forget this printer'),
            form.confirmRemove ? h.span.class(styles.meta).children('Its access code stays in the secret store.') : null,
          )
        : null,
    )

const view = (h: Html.H<PrintersMessage>, model: Model) => {
  const page = h.div.class(styles.page).attr('data-printers-panel', model.instance)
  if (model.form !== null) return page.children(formView(h, model.form, model.instance))
  if (model.printers === null)
    return page.children(
      model.error === ''
        ? PanelParts.loading(h, { label: 'Reading the printers' })
        : PanelParts.error(h, {
            message: model.error,
            recovery: 'Check the printers plugin is on (`notre plugins enable printers`), then retry.',
            action: { label: 'Retry', onPress: PrintersMessage.Settled() },
          }),
    )
  if (model.printers.length === 0)
    return page.children(
      PanelParts.empty(h, {
        title: 'No printer yet',
        text: 'Add a Bambu Lab printer on this network to see its state, its AMS spools and its live camera here.',
        action: { label: 'Add a printer', onPress: PrintersMessage.FormOpened({ mode: 'add' }) },
        marker: 'data-printers-empty',
      }),
    )
  const status = model.status
  const printers = model.printers
  const current = printers.find(printer => printer.id === model.printerId)
  return page.children(
    h.div.class(styles.bar).children(
      printers.length > 1
        ? SelectField(h, {
            key: 'printer-pick',
            props: {
              id: `printer-pick-${model.instance}`,
              label: 'Printer',
              value: model.printerId,
              options: printers.map(printer => ({ value: printer.id, label: printer.name })),
            },
            onEmit: ({ value }) => PrintersMessage.Picked({ printerId: value }),
          })
        : h.h1.class(styles.name).children(current?.name ?? 'Printer'),
      h.span.class(panelClasses.chip).children(current?.model ?? ''),
      status === null ? null : stateMark(h, status),
      h.span.class(styles.grow),
      h.button
        .attr('type', 'button')
        .attr('aria-label', 'Ask the printer for its whole state')
        .attr('data-tip', 'Refresh')
        .class(buttonClasses.iconSm)
        .on('click', PrintersMessage.Refreshed())
        .children(h.span.class(iconMasks.refresh).attr('aria-hidden', 'true')),
      h.button
        .attr('type', 'button')
        .attr('aria-label', 'Change this printer')
        .attr('data-tip', 'Change')
        .attr('data-printer-edit', '')
        .class(buttonClasses.iconSm)
        .on('click', PrintersMessage.FormOpened({ mode: 'edit' }))
        .children(h.span.class(iconMasks.pencil).attr('aria-hidden', 'true')),
      h.button
        .attr('type', 'button')
        .attr('aria-label', 'Add a printer')
        .attr('data-tip', 'Add a printer')
        .class(buttonClasses.iconSm)
        .on('click', PrintersMessage.FormOpened({ mode: 'add' }))
        .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true')),
    ),
    model.error === '' ? null : PanelParts.error(h, { message: model.error }),
    status === null
      ? PanelParts.loading(h, { label: 'Reading the printer', rows: 4 })
      : h.div.class(styles.columns).children(
          h.div
            .class(styles.section)
            .children(status.error === null ? null : PanelParts.error(h, { message: status.error }), cameraView(h, model, status), jobView(h, status)),
          h.div.class(styles.section).children(
            h.div
              .class(styles.temps)
              .attr('aria-label', 'Temperatures')
              .children(
                temperature(h, 'Nozzle', status.temperatures.nozzle, status.temperatures.nozzleTarget),
                temperature(h, 'Bed', status.temperatures.bed, status.temperatures.bedTarget),
                temperature(h, 'Chamber', status.temperatures.chamber, undefined),
              ),
            amsView(h, status),
            h.p
              .class(styles.foot)
              .children(
                h.span.children(status.printer.host),
                h.span.children(status.reportedAt === null ? 'No report yet' : `Reported ${new Date(status.reportedAt).toLocaleTimeString()}`),
              ),
          ),
        ),
  )
}

const Def = Html.component({ name: 'PrintersPanel', model: Model, message: PrintersMessage, events: IslandEvents })

const emptyForm = (mode: 'add' | 'edit'): Form => ({
  mode,
  name: '',
  model: 'X1C',
  host: '',
  serial: '',
  accessCode: '',
  saving: false,
  confirmRemove: false,
  error: '',
})

const initial: Model = {
  instance: 'printers',
  printerId: '',
  printers: null,
  status: null,
  error: '',
  camera: { on: false, url: '', format: 'mp4', quality: 'medium', error: '', playing: false },
  form: null,
}

const stoppedCamera = (camera: Model['camera']): Model['camera'] => ({ ...camera, on: false, url: '', error: '', playing: false })

export const PrintersPanelNoDeps = Def.make({
  init: $ => $.set(initial).run(ReadPrinters.make()),
  subscriptions: ({ model }) => [Subscription.make('watch', model.printerId, watchOf)],
  update: {
    ListRead: ($, { instance, printers, wanted }) => {
      const chosen = printers.find(printer => printer.id === wanted) ?? printers.find(printer => printer.id === $.model.printerId) ?? printers[0]
      const next = $.set({
        ...$.model,
        instance,
        printers: [...printers],
        printerId: chosen?.id ?? '',
        error: '',
        status: chosen?.id === $.model.printerId ? $.model.status : null,
      })
      return chosen === undefined ? next : next.emit(IslandEvents.TitleChanged({ title: chosen.name }))
    },
    ListFailed: ($, { message }) => $.set({ ...$.model, error: message }),
    Picked: ($, { printerId }) =>
      $.set({ ...$.model, printerId, status: null, camera: stoppedCamera($.model.camera) }).emit(
        IslandEvents.ParamsChanged({ params: { [panelPrinterParam]: printerId } }),
      ),
    Watched: ($, { status }) => ($.model.printerId === status.printer.id ? $.set({ ...$.model, status, error: '' }) : $.set($.model)),
    WatchFailed: ($, { message }) => $.set({ ...$.model, error: message }),
    Refreshed: $ => ($.model.printerId === '' ? $.set($.model) : $.set($.model).run(RefreshPrinter.make({ printerId: $.model.printerId }))),
    CameraStarted: $ =>
      $.set({ ...$.model, camera: { ...$.model.camera, on: true, url: '', error: '' } }).run(
        LinkCamera.make({ printerId: $.model.printerId, quality: $.model.camera.quality, format: $.model.camera.format }),
      ),
    CameraStopped: $ => $.set({ ...$.model, camera: stoppedCamera($.model.camera) }),
    CameraLinked: ($, { url, format }) =>
      $.model.camera.on ? $.set({ ...$.model, camera: { ...$.model.camera, url, format, error: '', playing: false } }) : $.set($.model),
    CameraPlaying: $ => ($.model.camera.on ? $.set({ ...$.model, camera: { ...$.model.camera, playing: true } }) : $.set($.model)),
    CameraFailed: ($, { message }) => $.set({ ...$.model, camera: { ...stoppedCamera($.model.camera), error: message } }),
    // A browser that cannot play the fragmented MP4 (Safari without Range) gets the multipart JPEG instead.
    VideoFailed: $ =>
      $.model.camera.format === 'mp4' && $.model.camera.on
        ? $.set({ ...$.model, camera: { ...$.model.camera, url: '', format: 'mjpeg' } }).run(
            LinkCamera.make({ printerId: $.model.printerId, quality: $.model.camera.quality, format: 'mjpeg' }),
          )
        : $.set({ ...$.model, camera: { ...stoppedCamera($.model.camera), error: 'The camera stopped. Press Watch live to start it again.' } }),
    QualityPicked: ($, { quality }) => {
      const picked = Schema.is(Quality)(quality) ? quality : 'medium'
      const camera = { ...$.model.camera, quality: picked }
      return camera.on
        ? $.set({ ...$.model, camera: { ...camera, url: '' } }).run(LinkCamera.make({ printerId: $.model.printerId, quality: picked, format: camera.format }))
        : $.set({ ...$.model, camera })
    },
    FormOpened: ($, { mode }) => {
      const current = $.model.printers?.find(printer => printer.id === $.model.printerId)
      const form = emptyForm(mode)
      return $.set({
        ...$.model,
        camera: stoppedCamera($.model.camera),
        form: mode === 'edit' && current !== undefined ? { ...form, name: current.name, model: current.model, host: current.host } : form,
      })
    },
    FormTyped: ($, { field: name, value }) =>
      $.model.form === null ? $.set($.model) : $.set({ ...$.model, form: { ...$.model.form, [name]: value, error: '' } }),
    FormSaved: $ => {
      const form = $.model.form
      if (form === null || form.saving) return $.set($.model)
      const missing = [
        form.name === '' ? 'a name' : '',
        form.host === '' ? 'the address' : '',
        form.mode === 'add' && form.serial === '' ? 'the serial' : '',
        form.mode === 'add' && form.accessCode === '' ? 'the access code' : '',
      ].filter(each => each !== '')
      if (missing.length > 0) return $.set({ ...$.model, form: { ...form, error: `Enter ${missing.join(', ')}.` } })
      return $.set({ ...$.model, form: { ...form, saving: true, error: '' } }).run(SavePrinter.make({ printerId: $.model.printerId, form, remove: false }))
    },
    FormCancelled: $ => $.set({ ...$.model, form: null }),
    RemoveAsked: $ => {
      const form = $.model.form
      if (form === null) return $.set($.model)
      if (!form.confirmRemove) return $.set({ ...$.model, form: { ...form, confirmRemove: true } })
      return $.set({ ...$.model, form: { ...form, saving: true } }).run(SavePrinter.make({ printerId: $.model.printerId, form, remove: true }))
    },
    Saved: ($, { printerId }) =>
      $.set({ ...$.model, form: null, printerId, status: null })
        .run(ReadPrinters.make())
        .emit(IslandEvents.ParamsChanged({ params: { [panelPrinterParam]: printerId } })),
    SaveFailed: ($, { message }) => ($.model.form === null ? $.set($.model) : $.set({ ...$.model, form: { ...$.model.form, saving: false, error: message } })),
    Removed: $ => $.set({ ...$.model, form: null, printerId: '', status: null, printers: null }).run(ReadPrinters.make()),
    Settled: $ => $.set({ ...$.model, error: '' }).run(ReadPrinters.make()),
  },
  view,
})

export const PrintersPanel = PrintersPanelNoDeps.pipe(
  Component.provide([ReadPrinters.layer, RefreshPrinter.layer, LinkCamera.layer, SavePrinter.layer], { local: true }),
)

export default { component: PrintersPanel, events: IslandEvents } satisfies IslandModule
