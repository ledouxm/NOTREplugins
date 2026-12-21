import { assert, describe, it } from '@effect/vitest'
import { filesPreview } from '../src/contracts.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Exposure } from '@notrecode/runtime-contracts/exposure'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { toolsCoreFsPlugin } from '@notrecode/tools-core/fs'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { fileViewerPlugin } from '../src/plugin.ts'
import { configSchema } from '../file-viewer.plugin.ts'
import manifest from '../notrecode.plugin.json' with { type: 'json' }
import { defaultThumbnailTools } from '../src/settings.ts'
import { openCommandName, toolThumbsCards } from '../src/ui-metadata.ts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fileViewerExposureEntries } from '../src/exposures.ts'
import { alice } from './harness.ts'

const agentIn = (thread: string) => ({
  participant: { id: 'claude', kind: 'agent' as const, onBehalfOf: { id: 'alice', kind: 'human' as const } },
  scope: { thread },
  correlationId: `run-${thread}`,
})

describe('file-viewer plugin', () => {
  it('is an installable plugin whose settings have defaults', () => {
    assert.strictEqual(manifest.id, 'file-viewer')
    assert.strictEqual(manifest.entry, 'file-viewer.plugin.ts')
    assert.deepStrictEqual(Schema.decodeUnknownSync(configSchema)({}), {})
    assert.throws(() => Schema.decodeUnknownSync(configSchema)({ maxTextChars: 0 }))
    assert.deepStrictEqual(Schema.decodeUnknownSync(configSchema)({ thumbnailTools: ['Read'] }), { thumbnailTools: ['Read'] })
  })

  it('draws a pictures card under each tool that reads or captures one, opening through fileviewer.open', () => {
    const cards = toolThumbsCards(defaultThumbnailTools)
    assert.deepStrictEqual(
      cards.map(card => card.slot),
      defaultThumbnailTools.map(tool => `timeline.card:${tool}`),
    )
    assert.isTrue(cards.every(card => card.source._tag === 'Island' && card.source.path === 'ui/tool-thumbs.js'))
    assert.strictEqual(openCommandName, 'fileviewer.open')
  })

  it('exposes files.preview on every channel as `notre files preview <source>`, printing what the file is and its text', () => {
    const [entry] = fileViewerExposureEntries.map(each => Schema.decodeUnknownSync(Exposure)(each))
    assert.isTrue(entry?._tag === 'Tool' && entry.operation === 'files.preview' && entry.cli?.path?.join(' ') === 'files preview')
    const spec = fileViewerExposureEntries[0].render
    const text = renderOutput({
      spec,
      output: {
        source: 'docs/a.ts',
        origin: 'workspace',
        name: 'a.ts',
        mediaType: 'text/x-typescript',
        kind: 'code',
        language: 'typescript',
        size: 2048,
        width: null,
        height: null,
        modifiedAt: 1,
        text: { content: 'export const a = 1\n', offset: 0, truncated: false, totalChars: 19 },
        base64: null,
        partial: false,
        src: null,
      },
    })
    assert.deepStrictEqual(
      text?.lines.map(line => `${line.status ? '! ' : ''}${line.text}`),
      ['! a.ts  code (typescript)  text/x-typescript  2.0 KiB', '! docs/a.ts', 'export const a = 1'],
    )
    const picture = renderOutput({
      spec,
      output: {
        source: 'shot.png',
        origin: 'workspace',
        name: 'shot.png',
        mediaType: 'image/png',
        kind: 'image',
        language: null,
        size: 10,
        width: 4,
        height: 3,
        modifiedAt: 1,
        text: null,
        base64: 'AA==',
        partial: false,
        src: null,
      },
    })
    assert.deepStrictEqual(
      picture?.lines.map(line => line.text),
      ['shot.png  image  image/png  10 B  4×3 px', 'shot.png', 'notre files preview shot.png --json carries the bytes'],
    )
  })

  it.live('reads a path in the named thread’s workspace for a page call, never for an agent in another thread', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const other = yield* fs.makeTempDirectoryScoped({ prefix: 'file-viewer-b-' })
      const main = yield* fs.makeTempDirectoryScoped({ prefix: 'file-viewer-a-' })
      yield* fs.writeFileString(path.join(other, 'b.md'), '# B')
      const perThread = definePlugin({
        id: 'per-thread-root',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(workspaceRoot).impl({
            name: 'per-thread',
            strength: 'normal',
            run: () => Effect.map(CurrentInvocation, invocation => ({ root: invocation.scope.thread === 'thread-b' ? other : main })),
          }),
        ]),
      })
      const kernel = yield* makeKernel([toolsCoreFsPlugin({ root: main }), perThread, fileViewerPlugin({ expose: false })])
      const page = yield* kernel.invoke(filesPreview, { source: 'b.md', thread: 'thread-b' }).pipe(withInvocation(alice))
      assert.strictEqual(page.text?.content, '# B')
      const agent = yield* Effect.flip(kernel.invoke(filesPreview, { source: 'b.md', thread: 'thread-b' }).pipe(withInvocation(agentIn('thread-a'))))
      assert.strictEqual(agent._tag, 'PreviewNotFound')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
