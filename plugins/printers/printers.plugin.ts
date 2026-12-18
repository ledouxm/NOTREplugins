import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Path, Schema } from 'effect'
import { bambuLink } from './src/node.ts'
import { printersPlugin } from './src/plugin.ts'

/** `plugins.installed.printers.config` (`notre plugins configure printers '{…}'`): validated, and drawn as a form. */
export const configSchema = Schema.Struct({
  ffmpeg: Schema.optionalKey(Schema.String).annotate({
    description: 'The ffmpeg the live camera runs (an absolute path, or a name on the server’s PATH). Default `ffmpeg`.',
  }),
  curl: Schema.optionalKey(Schema.String).annotate({
    description: 'The curl a print uploads with (an absolute path, or a name on the server’s PATH). Default `curl`.',
  }),
})

/** The installation's settings when notrecode runs the plugin; the defaults anywhere else (a bare kernel, a test). */
const settings = Effect.gen(function* () {
  const control = yield* Effect.serviceOption(PluginControl)
  const raw = Option.isSome(control) ? yield* control.value.settingsOf('printers') : undefined
  return yield* Schema.decodeUnknownEffect(configSchema)(raw ?? {})
})

/**
 * The printers plugin as notrecode loads it: from `plugins.directories` while developing (hot, with
 * `plugins.imports: 'closure'`), or installed (`notre plugins install`). With no printer configured it opens no socket and
 * runs no process; the first `printers.add` is the person's own step.
 */
const plugin = printersPlugin({ link: bambuLink })

export default definePlugin({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.gen(function* () {
    const config = yield* settings
    const path = yield* Path.Path
    const uiRoot = yield* path.fromFileUrl(new URL('.', import.meta.url))
    return yield* printersPlugin({ link: bambuLink, ffmpeg: config.ffmpeg, curl: config.curl, uiRoot }).setup
  }),
})
