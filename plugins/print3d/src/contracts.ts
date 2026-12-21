import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PresetOption } from './presets.ts'

/** A box in millimetres, in the file's own coordinates. */
const Bounds = Schema.Struct({
  min: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
  max: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
})

/** A printer's bed: its printable rectangle in machine coordinates (millimetres) and its printable height. */
export const Bed = Schema.Struct({
  min: Schema.Tuple([Schema.Number, Schema.Number]),
  max: Schema.Tuple([Schema.Number, Schema.Number]),
  height: Schema.NullOr(Schema.Number),
})
export type Bed = typeof Bed.Type

/**
 * One printable part of a file: the triangles a viewer draws, the filament its own file names (1-based, a 3MF part's
 * `extruder`), and its box. Its corners are the base64 of a `Float32Array` of 9 numbers per triangle, because a mesh is
 * bytes, not JSON numbers: a 60 000-triangle part is 720 kB that way.
 */
export const MeshPart = Schema.Struct({
  name: Schema.String,
  filament: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** `#RRGGBB` when the file names a colour for it. */
  colour: Schema.NullOr(Schema.String),
  /** How many triangles the file holds, drawn ones and thinned ones alike. */
  triangles: Schema.Int,
  /** Nine numbers per drawn triangle (`x y z` three times), base64-encoded `Float32Array`. */
  positions: Schema.String,
  bounds: Bounds,
})
export type MeshPart = typeof MeshPart.Type

/** A model file as the viewer draws it: its parts, their box, and how many filaments it needs. */
export const Print3dModel = Schema.Struct({
  /** Absolute path of the file on the server. */
  path: Schema.String,
  name: Schema.String,
  format: Schema.Literals(['stl', '3mf', 'obj']),
  parts: Schema.Array(MeshPart),
  triangles: Schema.Int,
  bounds: Bounds,
  /** The highest filament the file names; 1 for a single-material file. */
  filaments: Schema.Int,
  sizeBytes: Schema.Int,
  /** What was left out of the drawing, and why (a thinned part says so). */
  notes: Schema.Array(Schema.String),
})
export type Print3dModel = typeof Print3dModel.Type

/** The file cannot be read: not there, outside the workspace, not a mesh (or not a slice), or too big to read here. */
export class Print3dFileRefused extends Schema.TaggedError<Print3dFileRefused>()('Print3dFileRefused', {
  reason: Schema.Literals(['not-found', 'outside-workspace', 'unsupported-format', 'unreadable', 'too-large']),
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Slicing cannot run: no OrcaSlicer, a preset that is not installed, or the CLI wrote nothing. */
export class Print3dSliceRefused extends Schema.TaggedError<Print3dSliceRefused>()('Print3dSliceRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A setup change was refused: an unknown preset or plate, a value the option does not take, nothing left to undo. */
export class Print3dConfigureRefused extends Schema.TaggedError<Print3dConfigureRefused>()('Print3dConfigureRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A preset a person picks: its vendor-scoped id, its name, and what a filament holds. */
export const PresetEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  vendor: Schema.String,
  /** Filaments only: `PLA`, `PETG`… */
  material: Schema.optionalKey(Schema.String),
  /** Filaments only: the `#RRGGBB` the preset names. */
  colour: Schema.optionalKey(Schema.String),
})
export type PresetEntry = typeof PresetEntry.Type

export const SliceFilament = Schema.Struct({
  /** The filament preset's id, as `print3d.setup` lists it. */
  preset: Schema.String,
  /** `#RRGGBB` this filament prints in; the AMS tray's own colour when it comes from one. */
  colour: Schema.String,
  /**
   * The AMS tray it comes from (`A4`, `B2`, `HT1`, `Ext`), when the printers plugin knows the printer: the print dialog
   * pre-selects it. Slicing itself does not care.
   */
  slot: Schema.optionalKey(Schema.String),
})
export type SliceFilament = typeof SliceFilament.Type

/** One recorded change of the setup: who made it, when, and in words. */
const SetupChange = Schema.Struct({
  seq: Schema.Int,
  at: Schema.Number,
  /** The participant id that asked for it (`local`, `agent:coder`…). */
  by: Schema.String,
  summary: Schema.String,
})

/** How the Slice tab is set up: the presets picked, the values overridden here, and every option they define. */
export const Print3dSetup = Schema.Struct({
  /** Whether this host can slice at all; `hint` is then the one step that installs OrcaSlicer. */
  available: Schema.Boolean,
  cli: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  hint: Schema.String,
  printers: Schema.Array(PresetEntry),
  processes: Schema.Array(PresetEntry),
  filaments: Schema.Array(PresetEntry),
  /** Build plates a slice can name (`curr_bed_type`). */
  plates: Schema.Array(Schema.String),
  /** The chosen printer's bed (`printable_area`, `printable_height`), what the 3D view draws the model on; null when unknown. */
  bed: Schema.NullOr(Bed),
  /** What the slice would use now, defaults included. */
  printer: Schema.NullOr(Schema.String),
  process: Schema.NullOr(Schema.String),
  plate: Schema.String,
  chosenFilaments: Schema.Array(SliceFilament),
  /** The values changed here, by OrcaSlicer key; `options` marks each one too. */
  overrides: Schema.Record(Schema.String, Schema.String),
  /** Every value the process and filament presets define, principal ones first, each with its preset value. */
  options: Schema.Array(PresetOption),
  /** What a slice with this setup would warn about before it runs (a filament not rated for the plate). */
  warnings: Schema.Array(Schema.String),
  /** The newest changes first, at most 20; `undoable` says whether `print3d.configure` with `undo` has one to undo. */
  history: Schema.Array(SetupChange),
  undoable: Schema.Boolean,
})
export type Print3dSetup = typeof Print3dSetup.Type

/** One filament of a slice, as the sliced file records it. */
export const SliceViewFilament = Schema.Struct({
  /** 1-based, as the file numbers it (`T0` is filament 1). */
  index: Schema.Int,
  preset: Schema.NullOr(Schema.String),
  material: Schema.NullOr(Schema.String),
  colour: Schema.NullOr(Schema.String),
  grams: Schema.NullOr(Schema.Number),
  metres: Schema.NullOr(Schema.Number),
})
export type SliceViewFilament = typeof SliceViewFilament.Type

/** What a slice produced, as the panel and the transcript card show it: the file, its numbers and what the CLI said. */
export const SliceOutcome = Schema.Struct({
  /** Absolute path of the `.gcode.3mf` written beside the model. */
  output: Schema.String,
  /** The model that was sliced. */
  model: Schema.String,
  /** The name the print dialog shows. */
  name: Schema.String,
  printer: Schema.String,
  process: Schema.String,
  plate: Schema.String,
  /** What each filament of the file is, with its grams. */
  filaments: Schema.Array(SliceViewFilament),
  grams: Schema.NullOr(Schema.Number),
  seconds: Schema.NullOr(Schema.Int),
  /** OrcaSlicer's own estimate, as it writes it (`1h 58m 48s`). */
  time: Schema.NullOr(Schema.String),
  layers: Schema.NullOr(Schema.Int),
  warnings: Schema.Array(Schema.String),
  /** The CLI's own last lines, so a failure is readable without a log file. */
  said: Schema.Array(Schema.String),
})
export type SliceOutcome = typeof SliceOutcome.Type

/** One feature's paths (Outer wall, Sparse infill…): segments quantized in the toolpaths' frame. */
const ToolpathFeature = Schema.Struct({
  name: Schema.String,
  /** OrcaSlicer's preview colour for it. */
  colour: Schema.String,
  segments: Schema.Int,
  extrudedMm: Schema.Number,
  /** Six Uint16 per segment (`x y z` twice) in the toolpaths' frame, base64. */
  positions: Schema.String,
  /** The layer of each segment, Uint16, base64. */
  layers: Schema.String,
  /** The 0-based filament of each segment, Uint8, base64. */
  filaments: Schema.String,
})

export const Toolpaths = Schema.Struct({
  /** Corner and step of the quantization frame: a coordinate is `origin + value × scale`, in millimetres. */
  origin: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
  scale: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
  /** The height of each layer, from 0. */
  layerZ: Schema.Array(Schema.Number),
  features: Schema.Array(ToolpathFeature),
  /** The colour each 0-based filament draws in: the file's own, else a distinct palette. */
  filamentColours: Schema.Array(Schema.String),
  /** Extrusion moves the G-code holds, before merging. */
  sourceSegments: Schema.Int,
  /** True when the paths were merged or cut to stay drawable: the counts above are the file's own. */
  thinned: Schema.Boolean,
})
export type Toolpaths = typeof Toolpaths.Type

/** A sliced `.gcode.3mf`, read back: what it will print, with which filaments, for how long, and its paths. */
export const SliceView = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  sizeBytes: Schema.Int,
  printer: Schema.NullOr(Schema.String),
  process: Schema.NullOr(Schema.String),
  plate: Schema.NullOr(Schema.String),
  /** The bed the file was sliced for, from its config block: the toolpaths are in its coordinates. */
  bed: Schema.NullOr(Bed),
  filaments: Schema.Array(SliceViewFilament),
  /** OrcaSlicer's total estimate as written in the G-code header, and in seconds. */
  totalTime: Schema.NullOr(Schema.String),
  seconds: Schema.NullOr(Schema.Int),
  layers: Schema.NullOr(Schema.Int),
  maxZ: Schema.NullOr(Schema.Number),
  grams: Schema.NullOr(Schema.Number),
  /** The key settings the file was sliced with, from its config block. */
  settings: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String, value: Schema.String })),
  warnings: Schema.Array(Schema.String),
  toolpaths: Schema.NullOr(Toolpaths),
})
export type SliceView = typeof SliceView.Type

const ModelPath = Schema.String.check(Schema.isPattern(/\.(stl|3mf|obj|STL|3MF|OBJ)$/u)).annotate({
  description:
    'A model file: `.stl`, `.3mf` or `.obj`, relative to the thread’s workspace, or absolute (any folder the machine lets notrecode read, `~` included).',
})

/** The thread a page names: its workspace resolves the paths of a call that carries no thread of its own. */
const ThreadField = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
    description: 'A thread whose workspace resolves the path, for a caller without a thread of its own (the web page); an agent keeps its own.',
  }),
)

const SlicedPath = Schema.String.check(Schema.isPattern(/\.gcode\.3mf$/iu)).annotate({
  description: 'A sliced `.gcode.3mf`, as print3d.slice wrote it: relative to the thread’s workspace, or absolute (any folder notrecode may read).',
})

/**
 * Reads a 3D file into what a viewer draws: its parts, their triangles (thinned past 60 000 per part), their box, and
 * the filament each part names. Read-only, and it never slices: a model shown to look at costs nothing else.
 */
export const print3dModels = defineOperation({
  id: 'print3d.models',
  kind: 'query',
  description:
    'Reads a 3D model file (`.stl`, `.3mf` or `.obj`), in the workspace or any folder notrecode may read, into parts and triangles, for the 3D view: each part’s name, its filament (a 3MF part’s extruder), its box and its triangles, thinned past 60 000 per part for drawing. Read-only; it never slices and sends nothing to a printer. The transcript shows it with an Open 3D view button.',
  input: Schema.Struct({ path: ModelPath, thread: ThreadField }),
  output: Print3dModel,
  error: Print3dFileRefused,
})

/** One model or sliced file `print3d.files` found: its path as the 3D view opens it, and its file name. */
export const ModelFile = Schema.Struct({ path: Schema.String, name: Schema.String })
export type ModelFile = typeof ModelFile.Type

/**
 * The model files of a workspace, for the palette's `Open <file> in 3D` rows and an agent looking for a part. Unlike
 * `fs.glob` it also looks in ignored folders (`.tmp/`, where slices and scratch parts land), but never in dependency or
 * build folders.
 */
export const print3dFiles = defineOperation({
  id: 'print3d.files',
  kind: 'query',
  description:
    'Lists the 3D model and sliced files (`.stl`, `.3mf`, `.obj`, `.gcode.3mf`) of the workspace, newest first, with their path and name; it also looks in ignored folders such as `.tmp/` but skips `node_modules`, `.git`, `.jj` and build output. `thread` lists that thread’s workspace when the call carries no thread of its own (the web page). Read-only.',
  input: Schema.Struct({
    thread: ThreadField,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({ files: Schema.Array(ModelFile), truncated: Schema.Boolean }),
  error: Print3dFileRefused,
})

/** A setup as the caller states it: every field optional, the stored setup and the defaults fill the rest. */
const SetupFields = {
  printer: Schema.optionalKey(
    Schema.String.annotate({
      description: 'A printer preset id as `print3d.setup` lists it; omitted, the stored setup’s (default: Bambu Lab X1 Carbon 0.4 nozzle).',
    }),
  ),
  process: Schema.optionalKey(
    Schema.String.annotate({
      description: 'A process preset id as `print3d.setup` lists it; omitted, the stored setup’s (default: 0.2 mm layers).',
    }),
  ),
  plate: Schema.optionalKey(
    Schema.String.annotate({ description: 'A build plate `print3d.setup` lists, e.g. Textured PEI Plate; omitted, the stored setup’s.' }),
  ),
  /** One entry per filament of the model, filament 1 first. */
  filaments: Schema.optionalKey(Schema.Array(SliceFilament)),
}

/**
 * Everything the Slice tab draws, in one read: whether OrcaSlicer is installed (and the one step that installs it), the
 * printer, process and filament presets it ships, the stored setup (presets, plate, overrides) with its history, and
 * every option the chosen presets define with its preset value. Read-only: the fields given preview a setup, they store
 * nothing (that is `print3d.configure`).
 */
export const print3dSetup = defineOperation({
  id: 'print3d.setup',
  kind: 'query',
  description:
    'Reads the slicing setup in one call: whether OrcaSlicer is installed (with the command that installs it), every printer, process and filament preset it ships, the build plates, the stored setup (presets, plate, filaments and the values overridden, with its change history), and every option the process and filament presets define (principal ones first, each with its preset value and whether it is overridden). Read-only; fields given preview another setup without storing it.',
  input: Schema.Struct({
    ...SetupFields,
    /** Previewed overrides, over the stored ones. */
    overrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  output: Print3dSetup,
})

/**
 * Changes the stored slicing setup the Slice tab and every later slice use: presets, plate, filaments, and option values
 * by OrcaSlicer key. Each call is recorded (who, when, what) and `undo` restores the setup before the last change as a
 * new change, so history is kept. A mutation the agent runs only when the user asked for these settings.
 */
export const print3dConfigure = defineOperation({
  id: 'print3d.configure',
  kind: 'mutation',
  description:
    'Changes the stored slicing setup that the 3D view’s Slice tab shows and every later print3d.slice uses: printer, process, plate and filament presets, and any OrcaSlicer option by key (`set: {"sparse_infill_density": "25%", "wall_loops": "3"}`; `reset: ["wall_loops"]` goes back to the preset value, `resetAll: true` drops every override). Each call is recorded with who made it; `undo: true` restores the setup before the last change. Answers the whole setup. Runs only when the user asked to change these slice settings; it slices nothing.',
  input: Schema.Struct({
    ...SetupFields,
    set: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    reset: Schema.optionalKey(Schema.Array(Schema.String)),
    resetAll: Schema.optionalKey(Schema.Literal(true)),
    undo: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: Print3dSetup,
  error: Print3dConfigureRefused,
})

/**
 * Slices a model with OrcaSlicer and writes `<name>.gcode.3mf` beside it. A mutation: it runs the CLI on the server and
 * writes a file, and it sends nothing to a printer (that is `printers.print`). The agent asks for this only when the
 * user asked for a slice.
 */
export const print3dSlice = defineOperation({
  id: 'print3d.slice',
  kind: 'mutation',
  description:
    'Slices a 3D model with OrcaSlicer and writes `<name>.gcode.3mf` beside it when that folder is in the thread’s workspace, else (a model read from another folder) in the workspace’s `.tmp/print3d/`; `output` says where. It uses the stored setup (print3d.configure; defaults: a Bambu Lab X1 Carbon, 0.2 mm layers, Bambu PLA Basic on a textured PEI plate); fields given here replace the stored ones for this slice only, and `overrides` add to the stored overrides. Answers the output path, time, layers, grams per filament and warnings, read from the sliced file. The transcript shows it with Open slice. Runs only when the user asked for a slice; it never uploads or prints.',
  input: Schema.Struct({
    path: ModelPath,
    thread: ThreadField,
    ...SetupFields,
    overrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  output: SliceOutcome,
  error: Print3dSliceRefused,
})

/** One model file to put on a plate, and how many copies of it. */
export const PlateItem = Schema.Struct({
  path: ModelPath,
  copies: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({ description: 'Default 1.' })),
})

export const PlatePlaced = Schema.Struct({
  name: Schema.String,
  /** The model file it comes from. */
  source: Schema.String,
  /** The centre of its footprint on the bed, in millimetres. */
  x: Schema.Number,
  y: Schema.Number,
  /** Turned a quarter around Z because only that way fits the bed. */
  turned: Schema.Boolean,
})

export const PlateOutcome = Schema.Struct({
  /** One 3MF per bed the parts need, in order. */
  plates: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String, parts: Schema.Array(PlatePlaced) })),
  /** The bed laid out on: the stored printer's, or 256 × 256 when OrcaSlicer is not installed. */
  bed: Schema.Struct({ min: Schema.Tuple([Schema.Number, Schema.Number]), max: Schema.Tuple([Schema.Number, Schema.Number]), printer: Schema.NullOr(Schema.String) }),
  /** Parts whose footprint fits the bed no way: left out. */
  tooBig: Schema.Array(Schema.Struct({ name: Schema.String, width: Schema.Number, depth: Schema.Number })),
})
export type PlateOutcome = typeof PlateOutcome.Type

/**
 * Lays several model files out on the print bed and writes the plate as a 3MF: what a person selecting parts of an
 * assembly sends to print. A mutation (it writes files); it slices and prints nothing.
 */
export const print3dPlate = defineOperation({
  id: 'print3d.plate',
  kind: 'mutation',
  description:
    'Lays several model files (each with a number of copies) out side by side on the stored printer’s bed and writes the plate as a 3MF, full resolution, every part standing where the layout put it, so a slice keeps that placement; parts that need more than one bed go on `<name>-2.3mf` and on. Written into `folder` when given, else beside the first model when the workspace holds it, else in the workspace’s `.tmp/print3d/`. Answers each plate’s path and what is on it; open one with `notre page print3d.view path=<path>`, slice it with print3d.slice. Runs only when the user asked for a plate; it never slices or prints.',
  input: Schema.Struct({
    items: Schema.NonEmptyArray(PlateItem),
    thread: ThreadField,
    name: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[^/\\]{1,80}$/u)).annotate({ description: 'The plate’s file name without extension. Default `plate`.' }),
    ),
    folder: Schema.optionalKey(Schema.String.annotate({ description: 'Where to write the plates, in the workspace.' })),
    gap: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 50 })).annotate({ description: 'Millimetres between parts. Default 6.' })),
  }),
  output: PlateOutcome,
  error: Print3dFileRefused,
})

/**
 * Reads a sliced `.gcode.3mf` back: its extrusion paths by feature and layer, its filaments with their grams, the time
 * and layers OrcaSlicer estimated, the key settings of its config block and its warnings. Read-only.
 */
export const print3dSliceView = defineOperation({
  id: 'print3d.sliceView',
  kind: 'query',
  description:
    'Reads a sliced `.gcode.3mf` back (in the workspace or any folder notrecode may read): the extrusion paths of plate 1 by feature (walls, infill, supports…) and layer, each filament with its material, colour and grams, OrcaSlicer’s time and layer estimates, the key settings of its config block and its warnings. `toolpaths: false` answers the numbers only. Read-only.',
  input: Schema.Struct({
    path: SlicedPath,
    thread: ThreadField,
    toolpaths: Schema.optionalKey(Schema.Boolean.annotate({ description: 'false answers the numbers only, without the extrusion paths (default: true).' })),
  }),
  output: SliceView,
  error: Print3dFileRefused,
})
