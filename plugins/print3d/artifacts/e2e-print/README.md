# The owner's 3D print journey, end to end

Recorded 2026-12-07 on ONE scratch instance (`node verification/src/scratch/main.ts up`, scripted model, no tokens),
with the owner's real Bambu Lab X1C (192.168.1.55, AMS A with four trays) and the real OrcaSlicer 2.4.2 Flatpak. The
serial and access code went in through `secret-run … -- … up --pass-env secret:BAMBU_X1C,secret:BAMBU_X1C_SERIAL`
as `secret:` references; `FLATPAK_USER_DIR` was passed too, because the scratch seal moves `HOME` and so hides a
`--user` Flatpak. Only reads were sent to the printer (MQTT status, the camera stream, `printers.print` without
`confirm` from the dialog's preview). The final Print button was never pressed. The printer was running the owner's own
job (`4-in-1_PTFE_Adapter`) the whole time, so the "Printer idle" check failing is expected.

Every picture is a 1280×800 desktop or 390×844 touch phone capture, light scheme, in Playwright's Chromium, on the code
at revision `okspztuuszmz` (the five fixes below included), with the same ordered actions on both viewports. The agent
turns are [turns.json](turns.json) (`up --turns`); the project held a copy of
`discord-status/hardware/boitier-bureau/stl/boitier-bureau.stl` (original untouched) and
`plugins/print3d/test/fixtures/two-colour.3mf`.

| Step | Files (`-desktop.png`, `-phone.png`) | What it shows                                                                                                                                                                                                                                              |
| ---- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `01-pictures-inline`                 | An agent reply naming `/tmp/notrecode-e2e-printer-shot.png` and the project's `renders/preview.png` draws both pictures in place, fetched over HTTP from `/artifacts/sha256:…?token=…`                                                                       |
| 1    | `02-gallery`                         | Pressing a picture opens the gallery on it ("Image 1 of 2"), with the strip of both                                                                                                                                                                        |
| 2    | `03-model-cards`                     | The agent's turn: one `tools_search`, then two `print3d.models` calls, each drawn as a "3D model" row and a card with **Open 3D view**                                                                                                                     |
| 2    | `04-3d-view-stl`                     | **Open 3D view** on the desk enclosure: the 3D view in the right dock (full screen on the phone), its part, its filament with the real AMS trays as chips                                                                                                  |
| 2    | `05-3d-view-3mf`                     | The two-colour 3MF: two parts in their filament colours, two filaments                                                                                                                                                                                     |
| 3    | `06-slice-tab`                       | Slice tab: printer, build plate and process presets, both filaments with the AMS chips, the principal settings                                                                                                                                             |
| 3    | `07-setting-changed`                 | Walls changed from 2 to 3: marked with "Preset: 2", Undo, "All settings… (1 changed)"                                                                                                                                                                      |
| 3    | `08-all-settings`                    | All settings…: 256 settings, searchable, by group, each with its OrcaSlicer key                                                                                                                                                                            |
| 3    | `09-sliced`                          | After Slice (real OrcaSlicer): Sliced tab, 120 layers, 1 h 58 min 40 s, 21.05 g, toolpaths by feature, layer slider; `two-colour.gcode.3mf` written beside the model                                                                                       |
| 3    | `10-sliced-layer-60`                 | The layer slider at 60 of 120 (12 mm), coloured by filament                                                                                                                                                                                                |
| 4    | `11-print-dialog`                    | Print…: the recap, "Loaded in the printer" with the REAL AMS (A1 PLA #161616 feeding, A2 PLA #F98C36, A3 PETG #161616, A4 PLA #FFFFFF, humidity 2/5), the tray pickers by colour (filament 1 #F2F2F2 → A4, filament 2 #E8552D → A2; PETG trays struck out) |
| 4    | `12-print-dialog-checks`             | The `printers.print` preview checks: online ✓, idle ✕ (printing), file ✓, sliced for an X1 Carbon ✓, plate ✓, both filaments ✓; "Print on Atelier X1C" disabled                                                                                            |
| 5    | `13-printers-camera`                 | The printers panel: state, job and progress, temperatures, AMS A's four spools with the one feeding, the external holder, and the camera playing (`<video>` readyState 3, ~6.7 s played, not paused)                                                       |

[cli.txt](cli.txt) is the scratch CLI transcript (`printers add` with `secret:` references, `printers status`).

## Bugs found and fixed on the way (one revision each, failing test first)

1. `wupqsknmmmmm` fix(web): scratch turns with `match` go to their own thread, as in mao. The dev server dropped `match`.
2. `ptvxtwwzmmzl` fix(web): the scratch agent keeps the default catalog behind `tools_search`. Without it no scratch
   agent could call a plugin's tool (step 2 failed with "output that does not match the request").
3. `mlqrunrptypz` fix(printers): the camera's stop button says "Stop video" (it sat above the job line and read as
   stopping the print).
4. `znzxurpoopkl` fix(print3d): Escape closes All settings and Print, and focus moves into them (it closed neither).
5. `okspztuuszmz` fix(print3d): Print keeps its focus on Cancel while the plan arrives (it drifted to "Flow
   calibration"). Checked in this browser: Cancel at 0, 150 ms and 1 s; the automated check is plans/17 P3D4.

## Seen, not fixed here

- The gallery's backdrop is the 18 % dialog scrim: on a phone the enlarged picture sits over the same inline picture.
- The Sliced view frames the parts, not the prime tower, which is cut at the top edge (`09`, `10`).
- A 3D view's URL carries `view` and `thread` only, never the model's `path` (the shell writes no other panel param),
  so reloading or sharing it shows the thread without the model.
- All settings shows booleans (`enable_arc_fitting`, `adaptive_layer_height`) as text fields holding `1`/`0`.
- The "Sliced file" check prints the whole absolute path; the dialog's view tabs are buttons, not ARIA tabs.
- OrcaSlicer's own warning text is shown verbatim ("bed temperature too high than filament").
