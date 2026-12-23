import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Path, Schema } from 'effect'
import { InventoryScene } from './src/contracts.ts'
import { scene3dPlugin } from './src/plugin.ts'

/**
 * The scene3d plugin as notrecode loads it: from `plugins.directories` while developing (hot, with
 * `plugins.imports: 'closure'`), or installed (`notre plugins install`). It reads a scene only when someone opens it and
 * watches it only while a panel shows it.
 */
const plugin = scene3dPlugin()

const origin = Schema.String.check(Schema.makeFilter(value => {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && (value === url.origin || value === url.origin + '/')
  } catch { return false }
}))
export const configSchema = Schema.Struct({
  inventory: Schema.optionalKey(Schema.Struct({
    scene: Schema.optionalKey(InventoryScene),
    api: origin.annotate({ description: 'Inventory HTTP(S) origin reachable from the server.' }),
    web: origin.annotate({ description: 'Atelier HTTP(S) origin reachable from the browser.' }),
  })),
})

export default definePlugin({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.gen(function* () {
    const path = yield* Path.Path
    const uiRoot = yield* path.fromFileUrl(new URL('.', import.meta.url))
    const control = yield* Effect.serviceOption(PluginControl)
    const raw = Option.isSome(control) ? yield* control.value.settingsOf('scene3d') : undefined
    const { inventory } = yield* Schema.decodeUnknownEffect(configSchema)(raw ?? {})
    return yield* scene3dPlugin({ uiRoot, inventory }).setup
  }),
})
