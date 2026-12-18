import { defineOperation } from '@notrecode/kernel/operation'
import { RedactedString } from '@notrecode/runtime-contracts/redacted-string'
import { Schema } from 'effect'

/**
 * The `printers` plugin's public contract: what any other plugin (print3d's Print… dialog first) may ask a printer
 * through, by operation, without importing the plugin. A provider (Bambu Lab LAN today; Moonraker or OctoPrint later)
 * answers the same shapes. Shapes only here: no Node, no socket, so a browser island can decode them too.
 */

export const ConnectionState = Schema.Literals(['connecting', 'connected', 'offline', 'error'])

const PrinterId = Schema.String.annotate({ description: 'The printer, by the id `printers.list` answers (`p-…`).' })
export type ConnectionState = typeof ConnectionState.Type

/** One printer as the list shows it. Never carries its access code: that is a `secret:` reference on the server. */
export const PrinterSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The provider that speaks to it: `bambu` today. */
  provider: Schema.String,
  /** `X1C`, `P1S`, `A1`…: what the slicer's machine preset must match. */
  model: Schema.String,
  host: Schema.String,
  /** The OrcaSlicer machine preset this printer prints with (`Bambu Lab X1 Carbon 0.4 nozzle`), or null when unknown. */
  machinePreset: Schema.NullOr(Schema.String),
  /** Whether the printer streams its camera (X1 family over RTSP); false means no camera route. */
  camera: Schema.Boolean,
  connection: ConnectionState,
})
export type PrinterSummary = typeof PrinterSummary.Type

/** One filament spool position: an AMS tray (`A1`…`D4`), an AMS HT (`HT1`…) or the external spool (`Ext`). */
export const AmsTray = Schema.Struct({
  slot: Schema.String,
  /** The number the printer expects in `ams_mapping` (AMS n tray t → n×4+t, HT units from 128), or null for `Ext`. */
  mapping: Schema.NullOr(Schema.Int),
  empty: Schema.Boolean,
  /** `PLA`, `PETG`…, or null when the tray has no tag and nobody set it. */
  material: Schema.NullOr(Schema.String),
  brand: Schema.NullOr(Schema.String),
  /** `#RRGGBB`, or null when unknown. */
  colour: Schema.NullOr(Schema.String),
  /** Remaining filament in percent, or null when the AMS cannot estimate it. */
  remaining: Schema.NullOr(Schema.Number),
  /** The tray the printer is feeding from right now. */
  active: Schema.Boolean,
  /** The OrcaSlicer filament preset name matching this tray's filament for this printer, when known. */
  preset: Schema.NullOr(Schema.String),
})
export type AmsTray = typeof AmsTray.Type

export const AmsUnit = Schema.Struct({
  /** `A`, `B`… or `HT1`. */
  label: Schema.String,
  /** Bambu's humidity level 1 (dry) to 5 (wet), or null. */
  humidity: Schema.NullOr(Schema.Int),
  temperature: Schema.NullOr(Schema.Number),
  trays: Schema.Array(AmsTray),
})
export type AmsUnit = typeof AmsUnit.Type

export const PrintState = Schema.Literals(['idle', 'preparing', 'printing', 'paused', 'finished', 'failed', 'offline', 'unknown'])
export type PrintState = typeof PrintState.Type

export const PrintJob = Schema.Struct({
  name: Schema.String,
  /** 0–100. */
  progress: Schema.Number,
  layer: Schema.NullOr(Schema.Int),
  layers: Schema.NullOr(Schema.Int),
  remainingMinutes: Schema.NullOr(Schema.Int),
})
export type PrintJob = typeof PrintJob.Type

export const Temperatures = Schema.Struct({
  nozzle: Schema.NullOr(Schema.Number),
  nozzleTarget: Schema.NullOr(Schema.Number),
  bed: Schema.NullOr(Schema.Number),
  bedTarget: Schema.NullOr(Schema.Number),
  chamber: Schema.NullOr(Schema.Number),
})
export type Temperatures = typeof Temperatures.Type

/** A printer's live state: what it does, its temperatures, its last error and every spool it holds. */
export const PrinterStatus = Schema.Struct({
  printer: PrinterSummary,
  state: PrintState,
  job: Schema.NullOr(PrintJob),
  temperatures: Temperatures,
  /** The printer's own error, in words, with its code; null when none. */
  error: Schema.NullOr(Schema.String),
  ams: Schema.Array(AmsUnit),
  /** The external spool holder, when the printer has one. */
  external: Schema.NullOr(AmsTray),
  /** When the printer last reported, ms since epoch; null before the first report. */
  reportedAt: Schema.NullOr(Schema.Number),
})
export type PrinterStatus = typeof PrinterStatus.Type

/** The printer cannot do what was asked: unknown, offline, busy, a check failed. `hint` is the one next step. */
export class PrinterRefused extends Schema.TaggedError<PrinterRefused>()('PrinterRefused', {
  reason: Schema.Literals(['unknown-printer', 'offline', 'busy', 'check-failed', 'upload-failed', 'unsupported']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Which tray prints filament N of the sliced file. */
export const TrayChoice = Schema.Struct({
  /** 1-based filament of the `.gcode.3mf`. */
  filament: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** `A1`…, `HT1`, or `Ext`. */
  slot: Schema.String,
})
export type TrayChoice = typeof TrayChoice.Type

/** One check `printers.print` ran before sending, as the Print… dialog lists it. */
export const PrintCheck = Schema.Struct({
  name: Schema.String,
  ok: Schema.Boolean,
  /** What was compared, or what to change when it failed. */
  detail: Schema.String,
})
export type PrintCheck = typeof PrintCheck.Type

export const PrintPlan = Schema.Struct({
  printer: PrinterSummary,
  file: Schema.String,
  plate: Schema.Int,
  /** Per filament of the file: the tray chosen, its material and colour, and the file's own material and colour. */
  filaments: Schema.Array(
    Schema.Struct({
      filament: Schema.Int,
      slot: Schema.String,
      fileMaterial: Schema.NullOr(Schema.String),
      fileColour: Schema.NullOr(Schema.String),
      trayMaterial: Schema.NullOr(Schema.String),
      trayColour: Schema.NullOr(Schema.String),
      grams: Schema.NullOr(Schema.Number),
    }),
  ),
  amsMapping: Schema.Array(Schema.Int),
  useAms: Schema.Boolean,
  bedLeveling: Schema.Boolean,
  flowCalibration: Schema.Boolean,
  timelapse: Schema.Boolean,
  checks: Schema.Array(PrintCheck),
  /** True only when every check passed: `confirm: true` would send it. */
  ready: Schema.Boolean,
})
export type PrintPlan = typeof PrintPlan.Type

export const PrintOutcome = Schema.Struct({
  /** False for a preview (no `confirm`, or a failed check): nothing was uploaded or sent. */
  sent: Schema.Boolean,
  plan: PrintPlan,
  /** The name the file has on the printer's storage, once uploaded. */
  remoteName: Schema.NullOr(Schema.String),
})
export type PrintOutcome = typeof PrintOutcome.Type

/** Every printer this installation knows, with its connection. Read-only. */
export const printersList = defineOperation({
  id: 'printers.list',
  kind: 'query',
  description:
    'Lists the 3D printers this installation knows (name, provider, model, LAN address, the OrcaSlicer machine preset it prints with, whether it streams a camera) and whether each is connected. Never returns an access code. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ printers: Schema.Array(PrinterSummary) }),
})

/** One printer's live state, AMS included. Read-only: `refresh` only asks the printer to resend its full report. */
export const printersStatus = defineOperation({
  id: 'printers.status',
  kind: 'query',
  description:
    'Live state of one printer: connection, print state, job progress and layers, temperatures, its error, and every AMS tray (slot, material, colour, remaining %, matching OrcaSlicer preset) with humidity. Read-only; `refresh` only asks the printer to resend its full report.',
  input: Schema.Struct({
    printerId: PrinterId,
    refresh: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Ask the printer to resend its whole state first (at most every 10 s).' }),
  }),
  output: PrinterStatus,
  error: PrinterRefused,
})

/**
 * Sends a sliced `.gcode.3mf` to a printer. Without `confirm: true` it only answers the plan (every check, the tray
 * mapping, the flags) and sends nothing; with it, and every check passing, it uploads the file and starts the print.
 */
export const printersPrint = defineOperation({
  id: 'printers.print',
  kind: 'mutation',
  description:
    'Prints a sliced `.gcode.3mf` on a printer, each filament of the file fed from the AMS tray chosen for it. Without `confirm: true` it answers the plan only (checks: printer online and idle, the file sliced for this printer, each tray holding the material the file expects) and sends nothing; `confirm: true` prints the file now. Runs only when the user asked.',
  input: Schema.Struct({
    printerId: PrinterId,
    /** Absolute path of the `.gcode.3mf`, as `print3d.slice` answered it. */
    file: Schema.String.annotate({ description: 'The sliced `.gcode.3mf` to print, as print3d.slice answered it.' }),
    plate: Schema.optionalKey(Schema.Int).annotate({ description: 'The plate of the file to print. Default 1.' }),
    trays: Schema.Array(TrayChoice).annotate({ description: 'Which tray feeds each filament of the file: `[{"filament":1,"slot":"A3"}]`.' }),
    bedLeveling: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Level the bed before printing. Default true.' }),
    flowCalibration: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Calibrate the flow before printing. Default false.' }),
    timelapse: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Record a timelapse. Default false.' }),
    /** No default: without it the answer is a preview and nothing is sent. */
    confirm: Schema.optionalKey(Schema.Literal(true)).annotate({ description: 'Send it now. Without it the answer is the plan and nothing is sent.' }),
  }),
  output: PrintOutcome,
  error: PrinterRefused,
})

// ---------------------------------------------------------------- configuration, control, camera (added by the plugin)

/** A printer cannot be added, changed or removed as asked. `hint` is the one next step. */
export class PrinterConfigRefused extends Schema.TaggedError<PrinterConfigRefused>()('PrinterConfigRefused', {
  reason: Schema.Literals(['unknown-printer', 'duplicate', 'invalid', 'secret-store']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const AccessCode = RedactedString(
  "The printer's LAN access code (its screen: Settings › Network), or a `secret:ALIAS` reference to one already stored. A pasted code is stored in the secret store and only its reference is kept; it is never returned, logged or shown.",
)
const Serial = Schema.String.annotate({
  description: "The printer's serial number (its screen: Settings › Device), or a `secret:ALIAS` reference to it. Never returned.",
})
const Host = Schema.String.annotate({ description: 'The printer’s LAN address, as its screen shows it (Settings › Network), e.g. 192.168.1.50.' })
const Model = Schema.String.annotate({ description: 'The model: X1C, X1, X1E, P1S, P1P, A1 or A1M.' })
const PrinterName = Schema.NonEmptyString.annotate({ description: 'What to call the printer here, e.g. Atelier X1C.' })

export const printersAdd = defineOperation({
  id: 'printers.add',
  kind: 'mutation',
  description:
    'Adds a 3D printer on the LAN (Bambu Lab today): its name, model, address, serial and access code. The access code is kept in the secret store and only its `secret:` reference is saved; nothing is sent to the printer except a read-only connection. Runs only when the user asked.',
  input: Schema.Struct({ name: PrinterName, model: Model, host: Host, serial: Serial, accessCode: AccessCode }),
  output: PrinterSummary,
  error: PrinterConfigRefused,
})

export const printersUpdate = defineOperation({
  id: 'printers.update',
  kind: 'mutation',
  description:
    'Changes a configured printer: its name, model, address, serial or access code (only the fields given). A new address, serial or code reconnects it. Runs only when the user asked.',
  input: Schema.Struct({
    printerId: PrinterId,
    name: Schema.optionalKey(PrinterName),
    model: Schema.optionalKey(Model),
    host: Schema.optionalKey(Host),
    serial: Schema.optionalKey(Serial),
    accessCode: Schema.optionalKey(AccessCode),
  }),
  output: PrinterSummary,
  error: PrinterConfigRefused,
})

export const printersRemove = defineOperation({
  id: 'printers.remove',
  kind: 'mutation',
  description:
    'Forgets a configured printer and closes its connection. Without `confirm: true` it only says what it would remove. The stored access code stays in the secret store (the answer names the command that deletes it). Runs only when the user asked.',
  input: Schema.Struct({
    printerId: PrinterId,
    /** No default: without it the answer is a preview and nothing changes. */
    confirm: Schema.optionalKey(Schema.Literal(true)).annotate({ description: 'Forget it now. Without it the answer says what would be removed.' }),
  }),
  output: Schema.Struct({ removed: Schema.Boolean, printer: PrinterSummary, hint: Schema.String }),
  error: PrinterConfigRefused,
})

const PrinterAction = Schema.Literals(['pause', 'resume', 'stop'])

export const printersControl = defineOperation({
  id: 'printers.control',
  kind: 'mutation',
  description:
    'Pauses, resumes or stops the job a printer runs. Without `confirm: true` it answers what it would do and sends nothing; `stop` cancels the print for good. Runs only when the user asked.',
  input: Schema.Struct({
    printerId: PrinterId,
    action: PrinterAction.annotate({ description: '`pause`, `resume` or `stop` (stop cancels the print for good).' }),
    /** No default: without it the answer is a preview and nothing is sent. */
    confirm: Schema.optionalKey(Schema.Literal(true)).annotate({ description: 'Send it now. Without it the answer says what would happen.' }),
  }),
  output: Schema.Struct({
    sent: Schema.Boolean,
    action: PrinterAction,
    /** The printer's state after the answer (before it, for a preview). */
    state: PrintState,
    message: Schema.String,
  }),
  error: PrinterRefused,
})

export const CameraFormat = Schema.Literals(['mp4', 'mjpeg'])
export type CameraFormat = typeof CameraFormat.Type

/** The `Content-Type` the camera route answers per format; the MJPEG boundary is the one the transcoder writes. */
export const cameraContentType = {
  mp4: 'video/mp4',
  mjpeg: 'multipart/x-mixed-replace;boundary=notrecodeframe',
} as const satisfies Record<CameraFormat, string>

const CameraOptions = Schema.Struct({
  /** Frames per second, 1–30. Default 15. */
  fps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))).annotate({ description: 'Frames per second, 1–30. Default 15.' }),
  /** Video bitrate in kbit/s, 100–8000. Default 1500. */
  bitrate: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 8000 }))).annotate({
    description: 'Video bitrate in kbit/s, 100–8000. Default 1500.',
  }),
  /** Picture width in pixels (the height follows), 320–1920. Default 1280. */
  width: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 1920 }))).annotate({
    description: 'Picture width in pixels, 320–1920. Default 1280.',
  }),
  /** `mp4` (fragmented MP4 for a `<video>`, default) or `mjpeg` (multipart JPEG for an `<img>`). */
  format: Schema.optionalKey(CameraFormat).annotate({ description: '`mp4` (default, for a video element) or `mjpeg` (for an image element).' }),
})

const CameraStream = Schema.Struct({
  /** The server path that streams the picture (`/plugins/printers/camera/<id>?token=…`), on the same origin as the web app. */
  url: Schema.String,
  format: CameraFormat,
  fps: Schema.Int,
  bitrate: Schema.Int,
  width: Schema.Int,
  /** The handle expires then (ms since epoch); a stream opened before keeps running. */
  expiresAt: Schema.Number,
})

export const printersCamera = defineOperation({
  id: 'printers.camera',
  kind: 'query',
  description:
    "A short-lived link to a printer's live camera (X1 family), transcoded on this server at the fps, bitrate and width asked. Nothing runs until the link is opened, and the transcoder stops when the viewer closes it. Read-only.",
  input: Schema.Struct({ printerId: PrinterId, ...CameraOptions.fields }),
  output: CameraStream,
  error: PrinterRefused,
})

/** What the camera route redeems: one handle `printers.camera` minted, as the picture's bytes. Callers use `printers.camera`. */
export const printersCameraStream = defineOperation({
  id: 'printers.cameraStream',
  kind: 'stream',
  description: 'Redeems a camera handle from printers.camera into the picture’s bytes: what the HTTP route calls. Read-only.',
  input: Schema.Struct({ printerId: Schema.String, token: Schema.String }),
  output: Schema.Uint8Array,
  error: PrinterRefused,
})

/** A printer's status each time it changes (at most a few times a second): what the printers panel draws. */
export const printersWatch = defineOperation({
  id: 'printers.watch',
  kind: 'subscription',
  description: 'Streams one printer’s live status (the shape printers.status answers) each time the printer reports a change. Read-only.',
  input: Schema.Struct({ printerId: PrinterId }),
  output: PrinterStatus,
  error: PrinterRefused,
})
