# printers

3D printers on the LAN, Bambu Lab first: their live state, the AMS spools, the camera, and printing a sliced file
after checks the caller sees first. The public contract is [src/contracts.ts](src/contracts.ts); print3d's Print…
dialog reaches the plugin only through those operations ([plans/33](../../plans/33-3d-print.md)).

## Use cases

1. **Checking a print from the couch**: `notre printers status <id>` (or the panel on a phone) says how far the job is, how long is left and the nozzle and bed temperatures, and the panel's Watch live shows the camera.
2. **Knowing what is loaded before slicing**: the AMS trays come with colour, material, remaining filament and the matching OrcaSlicer preset, so print3d's Slice tab and an agent pick a filament the printer actually holds.
3. **Sending a slice to the printer**: `printers.print` answers the plan first (online, idle, sliced for this model, each tray holding the right material) and starts the job with the tray mapping only when the person confirms.
4. **Stopping a print that went wrong**: `notre printers control <id> stop` previews, and `--confirm` cancels the job.

## Operations

| Operation               | Kind         | What                                                                                                    |
| ----------------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| `printers.list`         | query        | Every configured printer and its connection. Never an access code or a serial.                          |
| `printers.status`       | query        | One printer's live state: state, job, temperatures, error, every AMS tray with its OrcaSlicer preset.   |
| `printers.watch`        | subscription | The same status each time the printer reports a change (the panel's feed; not a tool).                  |
| `printers.add`          | mutation     | Name, model, address, serial and access code; a pasted code goes to the secret store as `secret:ALIAS`. |
| `printers.update`       | mutation     | Only the fields given; a new address, serial or code reconnects.                                        |
| `printers.remove`       | mutation     | Preview without `confirm: true`; the stored code stays (the answer names the command that deletes it).  |
| `printers.print`        | mutation     | The plan without `confirm`; with it and every check passing: FTPS upload, then `project_file`.          |
| `printers.control`      | mutation     | Pause, resume or stop the job; preview without `confirm`.                                               |
| `printers.camera`       | query        | A 60 s link on the web app's origin: `/plugins/printers/camera/<id>?token=…`.                                   |
| `printers.cameraStream` | stream       | What the declared HTTP stream (`contributeHttpStream`) redeems a link into; not a tool. |

Every exposed one is a `notre printers …` command, an agent tool, an MCP tool and a palette action
([src/exposures.ts](src/exposures.ts)).

## How it works

1. **One MQTT session per printer** ([src/mqtt.ts](src/mqtt.ts), [src/fleet.ts](src/fleet.ts)): MQTT 3.1.1 written on
   `effect/socket`, TLS on 8883 from the plugin's one Node adapter ([src/node.ts](src/node.ts), `NodeSocket.makeTls`
   with the printer's self-signed certificate accepted for that configured address only), user `bblp`, the access code
   as the password. It subscribes to `device/<serial>/report`, asks `pushall`, merges every partial report
   ([src/report.ts](src/report.ts)), pings every half keep-alive and declares the printer gone after 1.5 keep-alives of
   silence. A dropped connection reconnects with a doubling backoff (5 s → 2 min); a refused login stays in `error`
   until the printer is changed. No printer configured, no socket.
2. **Status** follows the contract: AMS unit n tray t is slot `A1`… with `mapping` n×4+t, an AMS HT its own id from 128,
   the external spool `Ext`. A tray's Bambu filament id becomes its OrcaSlicer preset through
   [src/filament-ids.ts](src/filament-ids.ts) (the ids OrcaSlicer 2.4.2's own Bambu presets carry) and the printer's
   preset suffix, confirmed against the presets `print3d.setup` lists when print3d is on.
3. **Camera** ([src/camera.ts](src/camera.ts)): one `ffmpeg` per viewer reads `rtsps://bblp:<code>@<ip>:322/streaming/live/1`
   and writes fragmented MP4 (H.264, `<video>`) or multipart JPEG (`<img>`) to the route. The process lives in the
   response stream's scope: a viewer that leaves interrupts it and the process gets SIGTERM, then SIGKILL after 2 s.
4. **Print** ([src/plan.ts](src/plan.ts), [src/gcode3mf.ts](src/gcode3mf.ts), [src/ftps.ts](src/ftps.ts)): the plan
   reads `Metadata/slice_info.config` and `project_settings.config` from the file (never the G-code), checks the
   printer is online and idle, the file was sliced for its model, the plate exists, each chosen tray holds the file's
   material, and a multi-filament file does not feed from the external spool. With `confirm: true` it uploads with
   `curl` over implicit FTPS on 990 (the code in a 0600 netrc inside a temporary folder the upload deletes), then sends
   `project_file` with `ams_mapping` and waits up to 20 s for the printer's answer.

## Settings

`printers.ffmpeg` and `printers.curl` name the programs when they are not on the server's `PATH`.

## Provenance

Ported from DSH `@dshfiles/orca-slicer` (MIT, `~/dev/dshfiles`, read 2026-12-07): `src/mqtt.ts` (packet layout),
`src/bambu-report.ts` (merge rule, slot names, mapping numbers), `src/printers.ts` (session lifecycle, `project_file`,
control acknowledgements), `src/print-plan.ts` (checks, remote name), `src/ftps.ts` (curl flags, exit-code hints),
`src/camera.ts` (RTSPS address). Reimplemented on Effect and the notrecode contracts; no file copied. Deltas: a stream
camera instead of stills, a per-printer plan the caller previews instead of a recorded-slice lookup, the access code
as a `secret:` reference instead of a host credential slot, and Effect scopes owning every socket and process.

## Tests

`plugins/printers/test/core.test.ts` (codec, report merge, `.gcode.3mf` reading, the plan's checks),
`printers.test.ts` (a test printer speaking MQTT and FTP over loopback sockets: live status, refused login, reconnect,
print with and without `confirm`, control), `panel.effect.test.ts` (the panel's states and two independent instances),
`packages/runtime/test/printers-camera.system.test.ts` (the camera route over real HTTP with ffmpeg's test pattern: the
process ends with its viewer).

## Not done here

The P1/A1 camera (Bambu's proprietary JPEG stream on 6000), Moonraker and OctoPrint providers, multi-plate printing
beyond the plate number, cloud printing, and pinning the printer's certificate: [plans/31](../../plans/31-deferred.md).
