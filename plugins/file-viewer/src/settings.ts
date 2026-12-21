import { Schema } from 'effect'

const MiB = 1024 * 1024

/** `file-viewer`'s settings (`plugins.installed.file-viewer.config`): how much of a file one preview carries, and which tool rows show thumbnails. */
export const FileViewerOptions = Schema.Struct({
  maxTextChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000 }))).annotate({
    description: 'How many characters of a text file one preview carries when the caller names no `maxChars`. Default 200000.',
  }),
  maxInlineBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 512 * MiB }))).annotate({
    description:
      'The largest file whose bytes a preview carries (a picture, a PDF, a video) and how much of a text file is read. Larger pictures show their size and type only. Default 26214400 (25 MiB).',
  }),
  binaryHeadBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1024 * 1024 }))).annotate({
    description: 'How many leading bytes of a file nothing draws (a binary) the hex view gets. Default 4096.',
  }),
  thumbnailTools: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description:
      'The tools whose timeline rows show the pictures they read or captured as thumbnails, by the name the timeline records (`browser.screenshot`, Claude Code’s `Read`, an MCP tool’s `mcp__<server>__<tool>`). A tool with a card is never folded into a "Read 3 files" group, so a tool that mostly reads text (`Read`) costs its grouping. Default: the picture tools listed in the README.',
  }),
})
export type FileViewerOptions = typeof FileViewerOptions.Type

export const fileViewerDefaults = { maxTextChars: 200_000, maxInlineBytes: 25 * MiB, binaryHeadBytes: 4096 } as const

/**
 * The tools that read or capture a picture, as the timeline names their rows: the kernel's own (an agent's
 * `browser.screenshot`, `fs.readImage`), Claude Code's `Read` (a PNG it read comes back as an image block the artifacts
 * plugin stores), and the screenshot tools a CLI agent reaches over MCP. A Codex call through notrecode's MCP server
 * (`notrecode/browser.screenshot`) is drawn under the kernel's name already.
 */
export const defaultThumbnailTools: ReadonlyArray<string> = [
  'browser.screenshot',
  'fs.readImage',
  'Read',
  'mcp__notrecode__browser_screenshot',
  'mcp__playwright__browser_take_screenshot',
  'mcp__chrome-devtools__take_screenshot',
]
