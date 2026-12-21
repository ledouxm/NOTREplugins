import { assert, describe, it } from '@effect/vitest'
import { filesPreview } from '../src/contracts.ts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { Base64 } from 'effect/encoding'
import { alice, artifactsKernel, pngHeader, workspaceKernel } from './harness.ts'

/**
 * `files.preview` against the real file tools and a stand-in for the artifacts plugin's `artifacts.get`: what a file is and the bytes to draw it,
 * for a workspace path (confined to the thread's workspace, read bounded) and a stored file (through `artifacts.get`).
 */
describe('files.preview', () => {
  it.live('windows a workspace text file with offset and maxChars, and says what follows', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspaceKernel({ files: { 'docs/notes.md': '# Notes\n\nabcdefghij' } })
      const whole = yield* kernel.invoke(filesPreview, { source: 'docs/notes.md' })
      assert.strictEqual(whole.kind, 'markdown')
      assert.strictEqual(whole.origin, 'workspace')
      assert.strictEqual(whole.source, 'docs/notes.md')
      assert.strictEqual(whole.name, 'notes.md')
      assert.strictEqual(whole.size, 19)
      assert.isNotNull(whole.modifiedAt)
      assert.deepStrictEqual(whole.text, { content: '# Notes\n\nabcdefghij', offset: 0, truncated: false, totalChars: 19 })
      assert.isNull(whole.base64)

      const window = yield* kernel.invoke(filesPreview, { source: 'docs/notes.md', offset: 9, maxChars: 4 })
      assert.deepStrictEqual(window.text, { content: 'abcd', offset: 9, truncated: true, totalChars: 19 })
    }),
  )

  it.live('reads a PNG’s pixel size and carries its bytes as base64', () =>
    Effect.gen(function* () {
      const png = pngHeader(640, 480)
      const { kernel, root } = yield* workspaceKernel({ files: { 'shots/after.png': png } })
      const preview = yield* kernel.invoke(filesPreview, { source: `${root}/shots/after.png` })
      assert.strictEqual(preview.kind, 'image')
      assert.strictEqual(preview.mediaType, 'image/png')
      assert.strictEqual(preview.width, 640)
      assert.strictEqual(preview.height, 480)
      assert.strictEqual(preview.base64, Base64.encode(png))
      assert.isFalse(preview.partial)
      assert.isNull(preview.text)
      assert.isNull(preview.src)
    }),
  )

  it.live('carries only the first bytes of a binary, under auto and text, and only the metadata with include none', () =>
    Effect.gen(function* () {
      const blob = new Uint8Array(100).map((_, index) => (index === 0 ? 0 : index))
      const { kernel } = yield* workspaceKernel({ files: { 'out/blob.bin': blob, 'shot.png': pngHeader(2, 2) }, viewer: { binaryHeadBytes: 16 } })
      const binary = yield* kernel.invoke(filesPreview, { source: 'out/blob.bin' })
      assert.strictEqual(binary.kind, 'binary')
      assert.strictEqual(binary.size, 100)
      assert.strictEqual(binary.base64, Base64.encode(blob.subarray(0, 16)))
      assert.isTrue(binary.partial)
      // `text` (a page that fetches the file itself) still carries a binary's head, never a picture's bytes.
      const head = yield* kernel.invoke(filesPreview, { source: 'out/blob.bin', include: 'text' })
      assert.strictEqual(head.base64, Base64.encode(blob.subarray(0, 16)))
      const picture = yield* kernel.invoke(filesPreview, { source: 'shot.png', include: 'text' })
      assert.isNull(picture.base64)
      assert.strictEqual(picture.width, 2)

      const none = yield* kernel.invoke(filesPreview, { source: 'shot.png', include: 'none' })
      assert.strictEqual(none.kind, 'image')
      assert.strictEqual(none.width, 2)
      assert.isNull(none.base64)
      assert.isNull(none.text)
      assert.isFalse(none.partial)
    }),
  )

  it.live('reads a large text file only up to the inline limit', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspaceKernel({ files: { 'big.log': 'x'.repeat(5000) }, viewer: { maxInlineBytes: 2048 } })
      const preview = yield* kernel.invoke(filesPreview, { source: 'big.log' })
      assert.strictEqual(preview.size, 5000)
      assert.strictEqual(preview.text?.content.length, 2048)
      assert.isTrue(preview.text?.truncated)
    }),
  )

  it.live('refuses a path outside the workspace, a folder, and names a missing file with a way forward', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspaceKernel({ files: { 'docs/a.md': 'a' } })
      const outside = yield* Effect.flip(kernel.invoke(filesPreview, { source: '../elsewhere.md' }))
      assert.isTrue(outside._tag === 'PreviewRefused' && outside.reason === 'outside-workspace' && outside.hint.includes('notre artifacts put'))
      const absolute = yield* Effect.flip(kernel.invoke(filesPreview, { source: '/etc/hostname' }))
      assert.isTrue(absolute._tag === 'PreviewRefused' && absolute.reason === 'outside-workspace')
      const folder = yield* Effect.flip(kernel.invoke(filesPreview, { source: 'docs' }))
      assert.isTrue(folder._tag === 'PreviewRefused' && folder.reason === 'not-a-file')
      const missing = yield* Effect.flip(kernel.invoke(filesPreview, { source: 'docs/gone.png' }))
      assert.isTrue(missing._tag === 'PreviewNotFound' && missing.source === 'docs/gone.png' && missing.hint.includes('gone.png'))
    }),
  )

  it.live('refuses a stored file when no artifacts plugin is loaded', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspaceKernel()
      const error = yield* Effect.flip(kernel.invoke(filesPreview, { source: `artifact:sha256:${'a'.repeat(64)}` }))
      assert.isTrue(error._tag === 'PreviewRefused' && error.reason === 'no-artifacts' && error.hint.includes('notre plugins enable artifacts'))
    }),
  )

  it.live('round-trips a stored picture and a stored text through artifacts.get', () =>
    Effect.gen(function* () {
      const { kernel, store } = yield* artifactsKernel()
      const png = pngHeader(1280, 720)
      const stored = store(png, { name: 'screenshot.png', mediaType: 'image/png' })
      const picture = yield* kernel.invoke(filesPreview, { source: stored.uri }).pipe(withInvocation(alice))
      assert.strictEqual(picture.origin, 'artifact')
      assert.strictEqual(picture.source, `artifact:${stored.id}`)
      assert.strictEqual(picture.name, 'screenshot.png')
      assert.strictEqual(picture.kind, 'image')
      assert.deepStrictEqual([picture.width, picture.height], [1280, 720])
      assert.strictEqual(picture.base64, Base64.encode(png))
      assert.isTrue(picture.src?.startsWith(`/artifacts/${encodeURIComponent(stored.id)}?`) === true && picture.src.includes('token='))

      const note = store('a,b\n1,2\n3,4\n', { name: 'rows.csv', mediaType: 'text/csv' })
      const table = yield* kernel.invoke(filesPreview, { source: note.uri, offset: 4, maxChars: 3 }).pipe(withInvocation(alice))
      assert.strictEqual(table.kind, 'csv')
      assert.deepStrictEqual(table.text, { content: '1,2', offset: 4, truncated: true, totalChars: 12 })

      const missing = yield* Effect.flip(kernel.invoke(filesPreview, { source: `artifact:sha256:${'0'.repeat(64)}` }).pipe(withInvocation(alice)))
      assert.isTrue(missing._tag === 'PreviewNotFound' && missing.hint.includes('notre artifacts list'))
    }),
  )
})
