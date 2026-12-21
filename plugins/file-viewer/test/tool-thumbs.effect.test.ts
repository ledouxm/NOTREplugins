import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { ReadPictures, ReadThumbs, ThumbsMessage, ToolThumbsNoDeps, openingOf, picturesOf } from '../src/ui/tool-thumbs.ts'

/**
 * The pictures card under a tool's row (`timeline.card:<tool>`): the pictures a Read, an image read or a screenshot
 * answered with, as thumbnails that open the Viewer, or the thread's Media panel for one that was never stored.
 */

const stored = (n: number) => `artifact:sha256:${String(n).repeat(64).slice(0, 64)}`

describe('picturesOf', () => {
  it('finds stored images, MCP and Anthropic inline images, and a screenshot’s own base64, once each', () => {
    const output = {
      content: [
        { type: 'text', text: 'two shots' },
        { type: 'image', uri: stored(1), mediaType: 'image/png', size: 10, width: 1600, height: 1000 },
        { type: 'image', uri: stored(1), mediaType: 'image/png', size: 10 },
        { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' },
        { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'BB BB' } },
      ],
    }
    assert.deepStrictEqual(picturesOf(output), [
      { uri: stored(1), inline: null, width: 1600, height: 1000 },
      { uri: null, inline: 'data:image/jpeg;base64,AAAA', width: null, height: null },
      { uri: null, inline: 'data:image/webp;base64,BBBB', width: null, height: null },
    ])
    assert.deepStrictEqual(picturesOf({ base64: 'CCCC' }), [{ uri: null, inline: 'data:image/png;base64,CCCC', width: null, height: null }])
  })

  it('finds nothing in a text answer, a non-image media part, or nothing at all', () => {
    assert.deepStrictEqual(picturesOf({ content: 'const a = 1' }), [])
    assert.deepStrictEqual(picturesOf([{ type: 'image', data: 'AAAA', mimeType: 'application/pdf' }]), [])
    assert.deepStrictEqual(picturesOf(null), [])
  })
})

describe('openingOf', () => {
  const model = {
    threadId: 't1',
    srcs: {},
    pictures: [
      { uri: stored(2), inline: null, width: null, height: null },
      { uri: null, inline: 'data:image/png;base64,AAAA', width: null, height: null },
    ],
  }
  it('opens a stored picture in the Viewer, and an inline one in the thread’s Media panel', () => {
    assert.deepStrictEqual(openingOf(model, 0), IslandEvents.RunCommand({ command: 'fileviewer.open', input: { source: stored(2), threadId: 't1' } }))
    assert.deepStrictEqual(openingOf(model, 1), IslandEvents.OpenPanel({ kind: 'media', params: { threadId: 't1' } }))
    assert.strictEqual(openingOf(model, 5), undefined)
  })
})

describe('the pictures card', () => {
  it.effect('draws nothing for a call without pictures', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolThumbsNoDeps, {})
      s.resolve(ReadPictures, ThumbsMessage.Found({ threadId: 't1', pictures: [] })).expect(Locator.attr('data-part', 'tool-thumbs')).toBeAbsent()
    }),
  )

  it.effect('draws a stored picture from its thumbnail, sized from its pixels, and opens it in the Viewer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolThumbsNoDeps, {})
      s.resolve(ReadPictures, ThumbsMessage.Found({ threadId: 't1', pictures: [{ uri: stored(3), inline: null, width: 1600, height: 1000 }] }))
        .expect(Locator.attr('data-part', 'tool-thumb'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(ReadThumbs, ThumbsMessage.Thumbed({ srcs: { [stored(3)]: 'data:image/webp;base64,AAAA' } }))
        .expect(Locator.attr('data-part', 'tool-thumb'))
        .toHaveAttribute('style', 'aspect-ratio: 1600 / 1000')
        .click(Locator.attr('data-part', 'tool-thumb'))
        .emitted(IslandEvents.RunCommand({ command: 'fileviewer.open', input: { source: stored(3), threadId: 't1' } }))
    }),
  )

  it.effect('shows four and a “+k” for the rest, which opens the fifth', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolThumbsNoDeps, {})
      const pictures = [1, 2, 3, 4, 5, 6].map(n => ({ uri: null, inline: `data:image/png;base64,${'A'.repeat(n * 4)}`, width: null, height: null }))
      s.resolve(ReadPictures, ThumbsMessage.Found({ threadId: 't1', pictures }))
        .expect(Locator.attr('data-part', 'tool-thumbs-more'))
        .toHaveText('+2')
        .click(Locator.attr('data-part', 'tool-thumbs-more'))
        .emitted(IslandEvents.OpenPanel({ kind: 'media', params: { threadId: 't1' } }))
    }),
  )
})
