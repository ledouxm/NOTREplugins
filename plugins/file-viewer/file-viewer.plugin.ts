import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Path, Schema } from 'effect'
import { fileViewerPlugin } from './src/plugin.ts'
import { FileViewerOptions } from './src/settings.ts'

/** `plugins.installed.file-viewer.config` (`notre plugins configure file-viewer '{…}'`): validated, and drawn as a form. */
export const configSchema = FileViewerOptions

/** The installation's settings when notrecode runs the plugin; the defaults anywhere else (a bare kernel, a test). */
const settings = Effect.gen(function* () {
  const control = yield* Effect.serviceOption(PluginControl)
  const raw = Option.isSome(control) ? yield* control.value.settingsOf('file-viewer') : undefined
  return yield* Schema.decodeUnknownEffect(configSchema)(raw ?? {})
})

/**
 * The file viewer as notrecode loads it: from `plugins.directories` while developing (hot, with
 * `plugins.imports: 'closure'`), or installed (`notre plugins install`). It reads nothing until a person or an agent opens
 * a file; its views are the prebuilt islands under `ui/` (`node --run build`).
 */
const plugin = fileViewerPlugin()

export default definePlugin({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.gen(function* () {
    const config = yield* settings
    const path = yield* Path.Path
    const uiRoot = yield* path.fromFileUrl(new URL('.', import.meta.url))
    return yield* fileViewerPlugin({ ...config, uiRoot }).setup
  }),
})
