import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { buildIslands } from '@notrecode/web/island-build'
import { Console, Effect, FileSystem, Path, Schema, Stdio } from 'effect'

/** What a plugin's `package.json` says about its web views: each island's source and the name of its files in `ui/`. */
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    islands: Schema.optionalKey(Schema.Array(Schema.Struct({ entry: Schema.String, name: Schema.String }))),
  }),
)

/**
 * Builds every plugin's islands into its `ui/` folder (`node --run build`), or keeps rebuilding them on save
 * (`node --run dev`): with notrecode's `plugins.imports: 'closure'`, a rebuilt `ui/` file reloads the open panel.
 */
const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const watch = (yield* (yield* Stdio.Stdio).args).includes('--watch')
  const root = path.resolve(import.meta.dirname, '..')
  const plugins = yield* fs.readDirectory(path.join(root, 'plugins'))
  yield* Effect.forEach(plugins, plugin =>
    Effect.gen(function* () {
      const directory = path.join(root, 'plugins', plugin)
      const manifest = yield* fs.readFileString(path.join(directory, 'package.json')).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)))
      if (manifest.islands === undefined || manifest.islands.length === 0) return
      const built = yield* buildIslands({ root: directory, islands: manifest.islands, watch })
      yield* Console.log(`${manifest.name}: ${built.map(file => path.relative(root, file.js)).join(', ')}${watch ? ' (watching)' : ''}`)
    }),
  )
  if (watch) yield* Effect.never
})

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain)
