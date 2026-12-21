/**
 * What `files.preview` offers each channel, as data: the built-in entry turns it into a contribution when the mcp plugin
 * is active, so this package never imports the CLI. One declaration makes it an agent tool, an MCP tool, the palette's
 * View file action and `notre files preview <source>`.
 */

/** One exposure entry: a tool every channel gets, with its CLI spelling and the human rendering. */
export type FileViewerExposureEntry = {
  readonly _tag: 'Tool'
  readonly operation: string
  readonly title: string
  readonly readOnly: boolean
  readonly cli: { readonly path: ReadonlyArray<string>; readonly positional?: ReadonlyArray<string>; readonly capabilities?: ReadonlyArray<string> }
  readonly render: { readonly _tag: 'Text'; readonly lines: ReadonlyArray<unknown> }
}

/**
 * `notre files preview <source>`: what the file is (name, kind, type, size, pixels) on status lines, then the text of a
 * text file on stdout, so `notre files preview notes.md > copy.md` keeps only the file. A clipped text says how to read on;
 * a picture or a binary names `--json` for its bytes.
 */
export const fileViewerExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'files.preview',
    title: 'Preview a file',
    readOnly: true,
    cli: { path: ['files', 'preview'], positional: ['source'], capabilities: ['tools', 'workspace'] },
    render: {
      _tag: 'Text',
      lines: [
        { status: '{name}  {kind}[[ ({language})]]  {mediaType}  {size|bytes}[[  {width}×{height} px]]' },
        { status: '[[{source}]]' },
        '[[{text.content|chomp}]]',
        { status: '{text.truncated|yes:clipped: pass --offset to read on, or --max-chars for more}' },
        { when: '{text|missing:1}', lines: [{ status: '{partial|yes:first bytes only: }notre files preview {source} --json carries the bytes' }] },
      ],
    },
  },
] as const satisfies ReadonlyArray<FileViewerExposureEntry>
