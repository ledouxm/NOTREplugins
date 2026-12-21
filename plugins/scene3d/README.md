# scene3d

Collaborative 3D scenes in `.scene3d` files (JSON). People and agents edit them together, and they open in a 3D panel
beside the thread. A scene can also be an **assembly**: its objects carry a `part` (printed, cut, bought…). The panel
then gives the parts list, filters by kind, an exploded view and the assembly steps. From a selection it makes a print
plate, downloads the cut files or copies a shopping list. Agents point at parts while they explain. The public contract
is [src/contracts.ts](src/contracts.ts), and the design is in [plans/scene3d-assemblies.md](../../plans/scene3d-assemblies.md).

## Operations

| Operation         | Kind     | What                                                                                                             |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `scene3d.files`   | query    | The `.scene3d` files of a folder.                                                                                |
| `scene3d.read`    | query    | A scene and its revision.                                                                                        |
| `scene3d.create`  | mutation | A new scene file.                                                                                                |
| `scene3d.patch`   | mutation | Object-level changes (`set`, `merge`, `remove`, `meta`) merged with concurrent edits.                            |
| `scene3d.write`   | mutation | Replaces a whole scene (guarded by its revision).                                                                |
| `scene3d.history` | query    | Who changed what, revision by revision.                                                                          |
| `scene3d.parts`   | query    | The parts list: lines by `ref`, by kind, with quantities, materials, status, and whether each file exists.       |
| `scene3d.show`    | mutation | Points at things for the people watching: focus, isolate, kinds, explode, labels, a saved view, a message.       |
| `scene3d.watch`   | view     | The panel's live feed of the scene and of what agents point at.                                                  |
| `scene3d.asset`   | view     | A part's cut file, for the panel's download.                                                                     |
| `scene3d.mesh`    | view     | A `mesh` object's model, read through `print3d`, for the panel to draw.                                          |
| `scene3d.select`  | view     | The panel says what the person selected (kept in memory, never written).                                         |
| `scene3d.selection` | query  | What the person has selected in the panel of this thread, in the last 30 minutes: what “this one” means.         |

Open a scene by clicking a link to its path in a thread, from a tab strip's `+` (“3D scenes”), from the palette
(“3D scene…”), or from the card under an agent's `scene3d.show` or `scene3d.parts` call.

## In the thread

Under each `scene3d.show` and `scene3d.parts` call, the timeline shows a card with:

- a still picture of what the agent pointed at, drawn once on a throwaway canvas from the scene as it is now;
- the agent's message, and the parts concerned by kind;
- buttons: **Open in 3D** (the panel replays the same pointing), **Print plate**, **Cut files** and **Copy shopping
  list**. They do the same as the panel's selection bar, without opening it. Nothing is printed or sent to a laser.

What the person selects in the panel reaches the thread's agent: each of its turns is told (as a mention in its context)
and `scene3d.selection` reads it, so “this one” needs no ids.

## Assemblies

```jsonc
{
  "units": "mm",
  "kinds": {
    "imprime": { "label": "Imprimé", "color": "#e8742a", "action": "print", "order": 1 },
    "decoupe": { "label": "Découpé", "action": "cut", "order": 2 },
    "achete": { "label": "Acheté", "action": "buy", "order": 3 },
  },
  "objects": {
    "platine-1": {
      "type": "mesh",
      "src": "stl/platine-angle.stl",
      "position": [0, 0, 0],
      "part": { "kind": "imprime", "ref": "platine-angle", "material": "PETG", "files": { "print": "stl/platine-angle.stl", "source": "scad/platine-angle.scad" } },
      "explode": [0, -80, 0],
    },
  },
  "views": [{ "label": "1 · Platines", "highlight": ["platine-angle"], "kinds": ["imprime"], "note": "Visser les platines sous le Lack." }],
}
```

- **`kinds`** defines what the list filters by. Each kind's `action` is what a selection of its parts offers:
  - `print` makes a print plate;
  - `cut` downloads the cut files;
  - `buy` gives a shopping list;
  - `none` offers nothing.

  Without `kinds`, a scene has the default kinds: printed, cut, bought, hardware and host.
- **`part`** turns an object into a line of the list:
  - `ref` groups copies;
  - `qty` lets one drawing count for 4 screws;
  - `status` is `todo`, `doing` or `done`;
  - `files.print`, `files.cut` and `files.source` are paths relative to the scene;
  - `link`, `price` and `dims` are also available.

  A `group` with a `part` stands for everything under it.
- **`explode`** is where an object goes at full spread. By default it moves away from the assembly's centre.
- **`views`** are both saved views and the assembly steps. Each has a camera, kinds, the parts to highlight or hide, a
  spread and a note.

## The panel

The **Parts** tab:

- **Kind chips.** Click one to toggle it, or double-click to show only that kind. A kind filtered out is either
  ghosted or hidden.
- **List controls.** The exploded-view slider and "hide what's done".
- **Steps.** ◀ ▶ step through the saved views.
- **The list.** Grouped by kind, with checkboxes and a status pill you click to change the status.

Clicking the stage selects the whole part. The selection bar acts on what is selected:

- **Print plate.** One plate per material is made with `print3d.plate`, and the first opens in the print3d viewer
  beside the panel, ready to slice. Nothing is sent to a printer.
- **Cut files.** One SVG is downloaded as is, and several are downloaded as a ZIP.
- **Shopping list.** Copied to the clipboard.
- **View actions.** Frame, isolate.

"Export CSV" downloads the whole list. When an agent calls `scene3d.show`, its message appears above the scene with a
"Show everything" button. **Freeze** keeps the view where the person put it: the agent's next pointing waits in the
banner, with **Show** and **Follow the agent**.
**Hide labels** in the toolbar hides the labels the agent pins. They stay hidden through its next pointings and
other files, until **Show labels (n)** is clicked.
