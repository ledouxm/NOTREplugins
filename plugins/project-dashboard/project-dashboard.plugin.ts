import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Path } from 'effect'
import { projectDashboardPlugin } from './src/plugin.ts'

/** The project-dashboard plugin as notrecode loads it: from `plugins.directories` while developing (hot, with closure imports), or installed. */
const plugin = projectDashboardPlugin()

export default definePlugin({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.gen(function* () {
    const path = yield* Path.Path
    const uiRoot = yield* path.fromFileUrl(new URL('.', import.meta.url))
    return yield* projectDashboardPlugin({ uiRoot }).setup
  }),
})
