import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Path } from 'effect'
import { scene3dPlugin } from './src/plugin.ts'

/**
 * The scene3d plugin as notrecode loads it: from `plugins.directories` while developing (hot, with
 * `plugins.imports: 'closure'`), or installed (`notre plugins install`). It reads a scene only when someone opens it and
 * watches it only while a panel shows it.
 */
const plugin = scene3dPlugin()

export default definePlugin({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.gen(function* () {
    const path = yield* Path.Path
    const uiRoot = yield* path.fromFileUrl(new URL('.', import.meta.url))
    return yield* scene3dPlugin({ uiRoot }).setup
  }),
})
