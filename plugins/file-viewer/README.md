# file-viewer

See the files and pictures agents look at, drawn for what they are. One query, `files.preview`, says what a file is
and carries enough of it to draw it; the Viewer panel (`viewer`, a prebuilt island in `ui/`), the palette (`View file`,
`page.fileviewer.open`), a link an answer holds (a `PathOpener`, priority 2, for what the Files panel does not draw: PDF,
CSV/TSV, SVG, AVIF/BMP/ICO, video, sound, HTML and Mermaid; Markdown, PNG/JPEG/GIF/WebP and code stay in Files), the
pictures under a tool's row, a changed file's menu (`View`), MCP clients, agents and `notre files preview <source>` all
read the same answer.

It reads nothing and spends nothing until someone opens a file.

## Operations

| Operation       | Kind  | What it answers                                                                                                           |
| --------------- | ----- | ------------------------------------------------------------------------------------------------------------------------- |
| `files.preview` | query | one file's kind, media type, language, size, pixel size and modification time, with its text window or its bytes (base64) |

The source is either:

- a stored file, `artifact:sha256:<hex>` (any unique prefix `notre artifacts list` prints): read through `artifacts.get`,
  so the artifacts plugin stays the owner of stored bytes; the answer carries its short-lived read path (`src`) for a
  browser to fetch instead of base64;
- a path of the thread's workspace, relative or absolute inside it: resolved by the file tools' resolver
  (`@notrecode/tools-core/workspace`) with read access, so the same confinement applies as for `fs.read` (the workspace,
  plus the read roots `tools.readRoots` names; a hidden folder at a read root's top and `.env` files stay closed). A call
  without a thread of its own (the web page) reads in the `thread` it names; an agent's own thread always wins, as in
  `fs.readImage`.

`include` picks what is carried: `auto` (default) is the text of a text kind (SVG, Markdown, code, text, JSON, CSV,
HTML, Mermaid) and the bytes of anything else under the inline limit; `text`, `base64` and `none` (metadata only) force
one. A binary carries only its first `binaryHeadBytes` (`partial: true`) for a hex view.

Errors carry a hint in the user's words: `PreviewNotFound` (nothing there, or no such stored file), `PreviewRefused`
(`outside-workspace`, `not-a-file`, `no-workspace`, `no-artifacts`) and `PreviewFailure` (unreadable).

## The pictures under a tool's row

A tool that reads or captures a picture (`Read` of a PNG, `fs.readImage`, `browser.screenshot`, the Playwright and
Chrome DevTools screenshot tools) answered with pixels the owner never saw: the row sat folded away. The plugin
contributes a card to `timeline.card:<tool>` for each tool in `thumbnailTools` (the `tool-thumbs` island): up to four
thumbnails of equal height, sized from the stored pixel size so the column never jumps, and a "+k" for the rest. Stored
pictures (`{ type: 'image', uri: 'artifact:…' }`) are read as `artifacts.get` thumbnails (at most 256 px), never their
whole bytes; inline ones (MCP `{ data, mimeType }`, Anthropic `{ source: { type: 'base64' } }`, a screenshot's own
`{ base64 }`) draw from the answer. A press opens a stored picture in the Viewer (`fileviewer.open`) and an inline one in
the thread's Media panel, its gallery. A failed call shows nothing.

The cost: the timeline never groups or folds a row that has a card, so a card on `Read` keeps every Read on its own row
(not "Read 4 files"). Drop `Read` from `thumbnailTools` to get the grouping back.

## Settings

`plugins.installed.file-viewer.config`:

| Setting           | Default             | What it bounds                                                                    |
| ----------------- | ------------------- | --------------------------------------------------------------------------------- |
| `maxTextChars`    | 200 000             | characters of text one answer carries when the caller names no `maxChars`         |
| `maxInlineBytes`  | 26 214 400 (25 MiB) | the largest file whose bytes are carried, and how much of a text file is read     |
| `binaryHeadBytes` | 4096                | leading bytes of a binary the hex view gets                                       |
| `thumbnailTools`  | see below           | the tools whose rows draw the pictures they answered with (`timeline.card:<tool>`) |

`thumbnailTools` defaults to `browser.screenshot`, `fs.readImage`, `Read`, `mcp__notrecode__browser_screenshot`,
`mcp__playwright__browser_take_screenshot` and `mcp__chrome-devtools__take_screenshot`.

## Design decisions

- **Detection** (`src/detect.ts`) reuses the artifacts sniffer (`@notrecode/artifacts/sniff`, `/image-size`): a known
  signature beats the declared type and the name, so a `.png` that is an executable is `binary`. It adds what a viewer
  needs and a model does not: BMP, ICO, WAV, MP3, Ogg, FLAC, M4A and QuickTime signatures, AVIF/HEIF pixel size from
  `ispe`, an SVG's size from its root `width`/`height` or `viewBox`. Text is told apart by name: `.tsv` is `csv`,
  `.mmd` is `mermaid`, a known language is `code` with its language name. YAML and TOML are `code` (a highlighted view,
  not a tree); `.json` is `json`, while `.jsonc`/`.json5` are `code` because comments do not parse as JSON.
- **Bounded reads**: a workspace file is streamed (`FileSystem.stream` with `bytesToRead`): 64 KiB for detection, at
  most `maxInlineBytes` for text or bytes, `binaryHeadBytes` for a binary. A text file larger than the limit reports
  `truncated` and the characters of its first `maxInlineBytes` as `totalChars`. A stored file is fetched once through
  `artifacts.get` when it is under the limit; above it, the answer uses the stored media type and a text window from
  `artifacts.get { include: "text" }`, with the byte size as `totalChars` (an upper bound).
- **One span per call**, `files preview`, annotated with the origin, kind, size and `partial`: no path, no content.
- **Terminal pictures**: `notre files preview` prints the text of a text file and describes the rest. Drawing a picture in
  the terminal (kitty or iTerm2 graphics) is deferred: the CLI's rendering is declarative text (`render` specs), shared
  with the TUI and the palette, and has no image line; adding one belongs to the render system, not to this plugin.

## Outside notrecode

The plugin lives outside notrecode, so it uses only what the host lends:

- On the server: the kernel, `@notrecode/runtime-contracts/*` and `@notrecode/tools-core/workspace`. The artifacts
  plugin is not lent: its media sniffing and image-size readers are copied (`src/sniff.ts`, `src/image-size.ts`), and
  `artifacts.get` is restated (`src/artifacts-contract.ts`), resolved by id like any operation.
- In the page: the effect members, `@effect/ui` and the `@notrecode/web-plugin` modules `shared-modules.ts` lends. The
  zoom stage (`src/ui/zoom-stage.ts`), the download helper (`src/ui/download.ts`) and the panel URL state
  (`src/ui/url-state.ts`) are copies rewritten to the lent members; Markdown draws through `src/ui/markdown-lite.ts`,
  blocks from the shared parse and a plain inline subset (code, bold, italics, http(s) links).
- A plugin island cannot read the page's registries, so the Viewer does not host the `file-viewer.render:<kind>` slot,
  does not draw Mermaid through the diagrams plugin (it shows the source), and lists no other plugin's file actions
  (only Show in folder).

Build the islands with `node --run build` at the repository root; `ui/` is committed.

## Tests

`npx vitest run plugins/file-viewer`: detection (sniffing, sizes, kinds), `files.preview` over a scratch workspace and a
stand-in `artifacts.get`, the plugin's contributions and exposure, the path opener against the Files one, the zoom stage,
the Viewer island and the pictures card (Effect UI scenes).
