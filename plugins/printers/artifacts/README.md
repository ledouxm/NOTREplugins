# printers: evidence

Recorded 2026-12-07 against the owner's Bambu Lab X1C (192.168.1.55, AMS A with four trays) from one scratch instance
(`node verification/src/scratch/main.ts up --pass-env secret:BAMBU_X1C,secret:BAMBU_X1C_SERIAL --config
printers.ffmpeg=…`), the access code and serial handed in by `secret-run` as `secret:` references. Only reads were sent
to the printer (MQTT subscribe + `pushall`, the camera stream). No secret value appears in these files (checked with
`grep -c -F` through `secret-run`: 0 matches in each).

## Files

| File                                                     | Viewport, scheme     | Fixture and actions                                                                                        | Wait (`--expect`) |
| -------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------- |
| [panel-printing-desktop.png](panel-printing-desktop.png) | 1280×800, light      | default scripted replies; printer added by CLI; `--at '/?view=printers.panel' --click 'Watch live'`        | `Live`            |
| [panel-printing-phone.png](panel-printing-phone.png)     | 390×844 touch, light | same instance and actions                                                                                  | `Live`            |
| [panel-desktop.png](panel-desktop.png)                   | 1280×800, light      | same actions, ten minutes later: the printer had paused itself with its own error 0700_8006                | `Live`            |
| [panel-phone.png](panel-phone.png)                       | 390×844 touch, light | same                                                                                                       | `Live`            |
| [cli-status.txt](cli-status.txt)                         | —                    | `notre printers list/add/status/print` on the scratch home (`$S notre --pass-env …`), paths and ports scrubbed | —                 |

The printing pair shows the job (`plateau-cartes-1`, 12 %, layer 1/6), nozzle 220/220 °C, bed 55/55 °C, chamber 32 °C,
AMS A (humidity 2/5, 22 °C) with A1 PLA #161616 feeding, A2 PLA #F98C36, A3 PETG #161616, A4 PLA #FFFFFF, the external
holder empty, and the camera playing H.264 in Playwright's Chromium. `cli-status.txt` also holds two `printers.print`
previews of a real OrcaSlicer 2.4.2 `.gcode.3mf` (no `confirm`: nothing uploaded or sent): online ✓, idle ✗ (printing,
then paused), the tray mapping, and the file check refused because the CLI process has no `workspace.root` (its
message names the fix).

## Camera: fragmented MP4 against MJPEG

The plugin's own transcoder arguments, 20 s each on the X1C's RTSPS stream, i7-9700KF (8 cores), ffmpeg 7.0.2 static:

| Output                      | Bytes in 20 s | Throughput   | CPU (user + sys)          | Note                                   |
| --------------------------- | ------------- | ------------ | ------------------------- | -------------------------------------- |
| fMP4 H.264, 1280 px, 15 fps | 3 538 017     | ≈ 1.4 Mbit/s | 4.74 s (≈ 24 % of a core) |                                        |
| MJPEG, 1280 px, 15 fps      | 4 606 874     | ≈ 1.8 Mbit/s | 1.56 s (≈ 8 % of a core)  | the printer dropped the RTSP read once |

fMP4 stays the default (less bandwidth for a phone on a remote link); a browser without an H.264 decoder, or a
`<video>` that fails, gets MJPEG. Safari was not measured.
