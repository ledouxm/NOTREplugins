import { definePlugin } from '@maocode/kernel'
import { Effect, Path } from 'effect'
import { print3dPlugin } from './src/plugin.ts'

/**
 * The print3d plugin as maocode loads it: from `plugins.directories` while developing (hot, with
 * `plugins.imports: 'closure'`), or installed (`mao plugins install`). It reads a model file only when someone opens it,
 * and finds OrcaSlicer (the Flatpak, then `orca-slicer` on the PATH) the first time a slice asks.
 */
const plugin = print3dPlugin()

export default definePlugin({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.gen(function* () {
    const path = yield* Path.Path
    const uiRoot = yield* path.fromFileUrl(new URL('.', import.meta.url))
    return yield* print3dPlugin({ uiRoot }).setup
  }),
})
