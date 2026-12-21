# print3d

3D models beside the thread and OrcaSlicer slicing of them: a model file of the workspace (`.stl`, `.3mf`, `.obj`) opens
in a 3D view in the right dock, the Slice tab sets the printer, process, plate and filaments, a slice runs the installed
OrcaSlicer and writes `<name>.gcode.3mf` beside the model, and the Sliced tab draws its toolpaths layer by layer. The
public contract is [src/contracts.ts](src/contracts.ts); the decisions and progress are in
[plans/33](../../plans/33-3d-print.md).

## Use cases

1. **Looking at a part before printing it**: an agent that wrote an STL or a 3MF calls `print3d.models`, and its card's Open 3D view shows the parts in their filament colours, each one hideable, on a phone too.
2. **Slicing without opening a desktop slicer**: `notre print3d slice part.3mf` (or the panel's Slice button) runs OrcaSlicer with the stored setup and answers the print time, the layers and the grams per filament; `notre print3d slice-view part.gcode.3mf` reads them back later.
3. **Changing infill or walls by asking**: "make it 25% infill with three walls" becomes one `print3d.configure` call the Slice tab shows at once, recorded with who made it, and Undo puts the previous setup back.
4. **Checking a slice layer by layer**: the Sliced tab's layer slider shows where supports, bridges and the first layers go, coloured by feature or by filament, before anything is sent to the printer.
5. **Printing on the right spools**: Print… lists the printer's AMS trays with their colour and material, pre-selects the best tray per filament and sends the job only when the person presses Print.

## Operations

| Operation           | Kind     | What                                                                                                     |
| ------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `print3d.models`    | query    | A model file read into parts: name, filament, box and triangles (thinned past 60 000 per part).          |
| `print3d.setup`     | query    | OrcaSlicer's install state, its presets and plates, the stored setup with its history, every option.     |
| `print3d.configure` | mutation | Changes the stored setup (presets, plate, filaments, options by key); every call recorded, `undo` keeps. |
| `print3d.slice`     | mutation | Runs OrcaSlicer on a model and writes `<name>.gcode.3mf` beside it; never uploads or prints.             |
| `print3d.sliceView` | query    | A sliced file read back: toolpaths by feature and layer, filaments with grams, time, settings, warnings. |

Every one is a `notre print3d …` command, an agent tool, an MCP tool and a palette action.

## How it works

1. **Reading a model** ([src/mesh.ts](src/mesh.ts)): a binary STL is told from an ASCII one by its length, a 3MF's
   parts and per-part filaments come from `Metadata/model_settings.config`, an OBJ's materials are its parts.
2. **Slicing** ([src/orca.ts](src/orca.ts), [src/presets.ts](src/presets.ts)): the plugin finds OrcaSlicer (Flatpak
   or native), resolves the shipped presets' `inherits` chains, writes the printer, process and filament presets flat
   into a job folder beside the model and runs `--slice 0 --export-3mf`. A host without OrcaSlicer is answered with
   the one command that installs it.
3. **The stored setup** ([src/store.ts](src/store.ts)): one row per change, so the Slice tab and the agent share the
   same setup and an undo is a new recorded change.
4. **The views** ([src/ui](src/ui)): three.js loads with the first 3D panel, never with the page. Print… speaks to a
   printer only through the `printers` plugin's operations; without it, the dialog names the step that turns it on.

## Evidence

Screenshots (desktop and phone) are in [artifacts/](artifacts); the CLI recording is
[apps/cli/artifacts/print3d.txt](../../apps/cli/artifacts/print3d.txt).
