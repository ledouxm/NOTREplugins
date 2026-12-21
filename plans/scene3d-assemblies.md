# scene3d assemblies: a 3D bill of materials an agent can point at

Status: `DECIDED` 2026-12-20 (owner request). Slice 1 is built. It is verified through the live server and a
standalone render of the stage, but not yet in the logged-in app.

The owner's request: a project made of several parts (the X1C cart) came back as a text list. They want the whole
assembly in an interactive 3D view where the agent can show them things. The view should filter by printed, bought, cut
"and others, depending on the users' needs". Selecting one or several parts should send them to a print plate if they
are printed, or download their SVGs if they are cut. The rest was left to us.

## Decisions

| #   | Status    | Decision | Why |
| --- | --------- | -------- | --- |
| 1   | `DECIDED` | The assembly is a `.scene3d` scene with a `part` on its objects, not a new file type. | Scenes already merge concurrent edits, keep a history and open in a panel. A part is an object that also has a bill-of-materials line. |
| 2   | `DECIDED` | Kinds are data (`scene.kinds`), each with an `action` (`print`, `cut`, `buy`, `none`). | "and others, depending on the users' needs": a user adds `peint`, `soude` or `récupéré` without code. The action ties each kind to what a selection of it offers. |
| 3   | `DECIDED` | Lines group by `ref`, and `qty` lets one drawing stand for several items. | 12 rails, or 64 screws drawn once, make one line with the right count. |
| 4   | `DECIDED` | `scene3d.show` points at things without writing the file: focus, isolate, labels, a message, a saved view. | The agent shows things and the scene stays clean. Pointing is pushed live through `scene3d.watch`, and the answer says how many panels watch it (0: offer to open one). |
| 5   | `DECIDED` | "Print plate" calls `print3d.plate`, which packs the selection (one plate per material, spilling onto more plates) and opens it in the print3d viewer. It never prints. | Placement is already done when the person opens the slicer. Printing stays an explicit step in `printers`. |
| 6   | `DECIDED` | Cut files come through `scene3d.asset` and are downloaded: one SVG as is, several as a stored ZIP. Nothing is sent to the laser. | The laser is a device step that needs its own confirmation. |
| 7   | `DECIDED` | `views` are the assembly steps: camera, kinds, highlight, hide, spread, note. | One concept for "saved view" and "step 3 of the assembly". The panel walks them with ◀ ▶. |
| 8   | `DECIDED` | A filtered-out kind is ghosted by default, and hidden on request. | When ghosted, the person still sees where the printed parts sit. |
| 9   | `DECIDED` | `mesh` objects draw the real STL/3MF/OBJ through `scene3d.mesh` (which reads with print3d's reader), in mm, and Z-up by default. | Without them, an assembly of boxes shows nothing of the real parts. |
| 10  | `CANDIDATE` | Generating `mesh` objects from `.scad` sources (OpenSCAD export) when `files.print` is missing. | The cart's printed parts are only approximations until they are modelled. |
| 11  | `CANDIDATE` | Kind-specific bulk actions beyond the three: a purchase order by supplier, or laser nesting of several SVGs on one sheet. | Wait for real use. |
| 12  | `DECIDED` | The thread carries the assembly: a card under `scene3d.show` and `scene3d.parts` with a still picture, the message, the parts by kind and the plate, cut and shopping actions. | The server cannot open a panel, and running a CLI to see a scene is not acceptable (owner, 2026-12-21). The card is one click from everything and needs no open panel. |
| 13  | `DECIDED` | The panel follows the agent by default; **Freeze** holds its pointing in the banner until **Show**. | The person exploring is not yanked away by the agent's next explanation. |
| 14  | `DECIDED` | The person's selection reaches the agent of the panel's thread: a mention in each turn's context and `scene3d.selection`. It lives in memory for 30 minutes and is never written. | “Celle-ci” works without ids, and the composer has no plugin API to insert text into. |
| 15  | `CANDIDATE` | A link to the project's scenes on the project dashboard, a `/3d` command, and opening the panel on `scene3d.show` when none watches (a core change). | Next steps of the same integration. |

## Verification

- `npx vitest run plugins/scene3d plugins/print3d`: plate packing and its 3MF round trip, parts grouping, name
  resolution, merge.
- The live server answered `scene3d.parts` and `scene3d.show` on `~/projects/chariot-x1c/chariot.scene3d` (89 objects,
  21 lines, 5 kinds).
- A standalone render of the stage (headless Chromium, SwiftShader) checked the assembled view, the exploded view, a
  ghosted kind filter and an agent focus with its label.
- The selection's path through the kernel (the right thread sees it, another does not, an empty selection clears it) is
  in `plugin.test.ts`. The live server lists the new cards and answers `scene3d.selection`.
- The card's still picture (detached canvas, `Stage.snapshot`) was rendered headless on the cart: a focus with its
  label, and a kind filter with the rest ghosted.
- Debt: the panel's parts tab, the cards, Freeze and the selection reaching a turn have not yet been clicked in the
  logged-in app.
