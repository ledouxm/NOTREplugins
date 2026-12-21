import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { makeResolver } from '@notrecode/tools-core/workspace'
import { Effect } from 'effect'
import { operations } from './contracts.ts'
import { fileViewerExposureEntries } from './exposures.ts'
import { previewContribution } from './preview.ts'
import { defaultThumbnailTools, type FileViewerOptions } from './settings.ts'
import { toolThumbsCards, uiEntries } from './ui-metadata.ts'

export interface FileViewerPluginOptions extends FileViewerOptions {
  /** Mark `files.preview` exposed on every channel (agent tool, MCP, CLI, palette); needs the mcp plugin. Default true. */
  readonly expose?: boolean | undefined
  /** The plugin's folder, whose built `ui/` the page loads the islands from; none in a bare kernel or a test. */
  readonly uiRoot?: string | undefined
}

/**
 * The file viewer, server side: `files.preview` says what one file is (picture, Markdown, code, table, PDF, video…) and
 * carries enough of it to draw it, for a stored file (through `artifacts.get`) or a path of the thread's workspace
 * (through the tools' workspace resolver, so the same confinement applies). The Viewer panel, its palette command, the
 * path opener, the file menu item and the tool rows' thumbnail cards are declared as data (`ui-metadata.ts`).
 */
export const fileViewerPlugin = (options: FileViewerPluginOptions = {}) =>
  definePlugin({
    id: 'file-viewer',
    version: '0.1.0',
    operations: [...operations],
    setup: Effect.gen(function* () {
      const resolve = yield* makeResolver
      const preview = yield* previewContribution({ resolve, settings: options })
      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'file-viewer', root: options.uiRoot })]

      return [
        preview,
        ...ui,
        contributeUi({ plugin: 'file-viewer', entries: [...uiEntries, ...toolThumbsCards(options.thumbnailTools ?? defaultThumbnailTools)] }),
        ...(options.expose === false ? [] : [whenLoaded(exposeTools({ name: 'file-viewer', entries: fileViewerExposureEntries }))]),
      ]
    }),
  })
