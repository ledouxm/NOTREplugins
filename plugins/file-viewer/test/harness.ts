import * as NodeServices from '@effect/platform-node/NodeServices'
import { createHash } from 'node:crypto'
import { contribute } from '@notrecode/kernel/contribution'
import type { Invocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsCoreFsPlugin } from '@notrecode/tools-core/fs'
import { Effect, FileSystem, Path } from 'effect'
import { Base64 } from 'effect/encoding'
import { ArtifactNotFound, artifactsGet } from '../src/artifacts-contract.ts'
import { fileViewerPlugin, type FileViewerPluginOptions } from '../src/plugin.ts'

/** A person calling (notrecode's `human('alice')` from its kernel test helpers, which a plugin outside it cannot import). */
export const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }

/** A PNG header that declares `width`×`height`: the viewer reads the size from IHDR without decoding the picture. */
export const pngHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  bytes.set([8, 6, 0, 0, 0], 24)
  return bytes
}

/** A scratch workspace holding `files`, removed with the test scope. */
const scratchWorkspace = (files: Readonly<Record<string, string | Uint8Array>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'file-viewer-' })
    const root = path.join(dir, 'workspace')
    yield* fs.makeDirectory(root, { recursive: true })
    yield* Effect.forEach(
      Object.entries(files),
      ([file, content]) =>
        Effect.andThen(
          fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
          typeof content === 'string' ? fs.writeFileString(path.join(root, file), content) : fs.writeFile(path.join(root, file), content),
        ),
      { discard: true },
    )

    return { dir, root, fs, path }
  })

/** A kernel with the file tools over a scratch workspace and the file viewer: no artifacts plugin, no mcp. */
export const workspaceKernel = (options: { readonly files?: Readonly<Record<string, string | Uint8Array>>; readonly viewer?: FileViewerPluginOptions } = {}) =>
  Effect.gen(function* () {
    const scratch = yield* scratchWorkspace(options.files ?? {})
    const kernel = yield* makeKernel([toolsCoreFsPlugin({ root: scratch.root }), fileViewerPlugin({ expose: false, ...options.viewer })])

    return { ...scratch, kernel }
  }).pipe(Effect.provide(NodeServices.layer))

/** One stored file of the stand-in artifacts plugin. */
interface Stored {
  readonly bytes: Uint8Array
  readonly name: string | null
  readonly mediaType: string
}

/**
 * The artifacts plugin's `artifacts.get`, stood in for: the real plugin lives in notrecode and a plugin outside it cannot
 * load it in a test. Stores what `store` is given under its sha256, and answers with the shape the viewer reads.
 */
export const artifactsStandIn = () => {
  const files = new Map<string, Stored>()
  const store = (content: Uint8Array | string, options: { readonly name?: string; readonly mediaType: string }) => {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
    const id = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    files.set(id, { bytes, name: options.name ?? null, mediaType: options.mediaType })
    return { id, uri: `artifact:${id}` }
  }
  const plugin = definePlugin({
    id: 'artifacts',
    version: '1.0.0',
    operations: [artifactsGet],
    setup: Effect.succeed([
      contribute(artifactsGet).impl({
        name: 'stand-in',
        strength: 'normal',
        run: input =>
          Effect.gen(function* () {
            const file = files.get(input.id)
            if (file === undefined) return yield* new ArtifactNotFound({ id: input.id, hint: 'notre artifacts list shows what is stored' })
            const text = new TextDecoder().decode(file.bytes)
            const offset = input.offset ?? 0
            const end = input.maxChars === undefined ? text.length : offset + input.maxChars
            return {
              artifact: { id: input.id, uri: `artifact:${input.id}`, mediaType: file.mediaType, size: file.bytes.length, name: file.name, createdAt: 1 },
              handle: { token: 'token-1', path: `/artifacts/${encodeURIComponent(input.id)}?token=token-1`, expiresAt: 2 },
              text: input.include === 'text' ? text.slice(offset, end) : null,
              truncated: input.include === 'text' && end < text.length,
              base64: input.include === 'base64' || input.include === 'thumbnail' ? Base64.encode(file.bytes) : null,
              thumbnail: null,
            }
          }),
      }),
    ]),
  })
  return { plugin, store }
}

/** The file tools over a scratch workspace, the stand-in artifacts plugin and the file viewer. */
export const artifactsKernel = (options: { readonly files?: Readonly<Record<string, string | Uint8Array>>; readonly viewer?: FileViewerPluginOptions } = {}) =>
  Effect.gen(function* () {
    const scratch = yield* scratchWorkspace(options.files ?? {})
    const artifacts = artifactsStandIn()
    const kernel = yield* makeKernel([toolsCoreFsPlugin({ root: scratch.root }), artifacts.plugin, fileViewerPlugin({ expose: false, ...options.viewer })])
    return { ...scratch, kernel, store: artifacts.store }
  }).pipe(Effect.provide(NodeServices.layer))
