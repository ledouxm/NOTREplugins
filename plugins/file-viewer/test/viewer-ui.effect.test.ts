import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { ZoomGesture, ZoomGestures } from '../src/ui/zoom-stage.ts'
import { Effect } from 'effect'
import type { FilePreview } from '../src/contracts.ts'
import { openCommand, viewerPanel } from '../src/ui-metadata.ts'
import { FileText } from '../src/ui/parse.ts'
import { ViewerMessage, viewerUrl } from '../src/ui/model.ts'
import viewerIsland, { HighlightText, LoadMore, LoadPreview, ScrollToLine, Viewer, ViewerEvents, ViewerNoDeps } from '../src/ui/viewer.ts'

/**
 * The Viewer panel (`plugins/file-viewer/src/ui/viewer.ts`): each kind draws its own body from one `files.preview`
 * answer, the zoom, faces, line and sort are the panel's own (writing-plugins rule 7: two viewers never share them), a
 * failure says what to do next, and a panel that names nothing says how to open a file.
 */

const preview = (over: Partial<FilePreview> & Pick<FilePreview, 'name' | 'kind' | 'mediaType'>): FilePreview => ({
  source: over.name,
  origin: 'workspace',
  language: null,
  size: 1024,
  width: null,
  height: null,
  modifiedAt: 1_796_490_000_000,
  text: null,
  base64: null,
  partial: false,
  src: null,
  ...over,
})

const text = (content: string, more?: { readonly truncated: boolean; readonly totalChars: number }) => ({
  content,
  offset: 0,
  truncated: more?.truncated ?? false,
  totalChars: more?.totalChars ?? content.length,
})

const png = preview({ name: 'shot.png', kind: 'image', mediaType: 'image/png', width: 1600, height: 1000, base64: 'iVBORw0KGgo=', size: 14_540 })

const loaded = (file: FilePreview, instance = 'p1', compare = '') =>
  ViewerMessage.Loaded({ instance, source: file.source, thread: 't1', compare, preview: file })

const open = (file: FilePreview, instance = 'p1') =>
  Effect.map(HtmlScene.make(ViewerNoDeps, {}), s =>
    s
      .resolve(viewerUrl.reading, viewerUrl.defaults)
      .resolve(LoadPreview, loaded(file, instance))
      .emitted(IslandEvents.TitleChanged({ title: file.name })),
  )

describe('the Viewer panel', () => {
  it.effect('declares a multiple panel with a compare param, opened by one command, as the island the page loads', () =>
    Effect.sync(() => {
      assert.deepInclude(viewerPanel, { _tag: 'PanelKind', id: 'viewer', multiple: true, params: ['source', 'threadId', 'compare'] })
      assert.deepStrictEqual(openCommand.run, {
        _tag: 'OpenPanel',
        kind: 'viewer',
        params: { source: '{input.source}', threadId: '{input.threadId}', compare: '{input.compare}' },
      })
      assert.strictEqual(viewerIsland.component, Viewer)
      assert.strictEqual(ViewerEvents, IslandEvents)
    }),
  )

  it.effect('a picture: its facts, the zoom stage fitted to the panel, zoom and turn from the toolbar and the keys', () =>
    Effect.gen(function* () {
      const s = yield* open(png)
      s.expect(Locator.attr('data-viewer-name'))
        .toHaveText('shot.png')
        .expect(Locator.attr('data-viewer-facts'))
        .toHaveText('Image · image/png · 14 KB · 1600 × 1000 px')
        .mounted(ZoomGestures, ZoomGesture.Measured({ width: 800, height: 600 }))
        .expect(Locator.attr('data-zoom-stage', 'main'))
        .toHaveAttribute('data-zoom-scale', '50')
        .expect(Locator.attr('data-viewer-zoom'))
        .toHaveText('50 %')
        .click(Locator.attr('data-viewer-zoom-in'))
        .expect(Locator.attr('data-viewer-zoom'))
        .toHaveAttribute('data-viewer-zoom', '63')
        // Zoomed past fit, the picture overflows and the minimap shows where the stage is.
        .expect(Locator.attr('data-zoom-minimap'))
        .toExist()
        .keydown(Locator.attr('data-zoom-stage', 'main'), '0')
        .expect(Locator.attr('data-zoom-stage', 'main'))
        .toHaveAttribute('data-zoom-fitted', 'true')
        .click(Locator.attr('data-viewer-rotate'))
        // Turned, 1000 wide and 1600 high: 600 / 1600.
        .expect(Locator.attr('data-viewer-zoom'))
        .toHaveAttribute('data-viewer-zoom', '38')
        .mounted(ZoomGestures, ZoomGesture.Sampled({ x: 12, y: 40, color: '#ff8800' }))
        .expect(Locator.attr('data-viewer-sample'))
        .toHaveText('12, 40 #ff8800')
        .click(Locator.attr('data-viewer-checker'))
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-viewer-checker'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('Markdown: rendered at first, then its source and the two side by side', () =>
    Effect.gen(function* () {
      const readme = preview({ name: 'README.md', kind: 'markdown', mediaType: 'text/markdown', text: text('# Title\n\nSome **bold** words.\n') })
      const s = yield* open(readme)
      s.expect(Locator.attr('data-viewer-rendered', 'markdown'))
        .toHaveText(/Title\s*Some bold words\./u)
        .expect(Locator.attr('data-viewer-line'))
        .toHaveCount(0)
        .click(Locator.attr('data-viewer-face', 'split'))
        .resolve(viewerUrl.writing, undefined)
        .resolve(HighlightText, ViewerMessage.Highlighted({ text: readme.text?.content ?? '', lines: null }))
        .expect(Locator.attr('data-viewer-split'))
        .toExist()
        .expect(Locator.attr('data-viewer-line'))
        .toHaveCount(3)
        .click(Locator.attr('data-viewer-face', 'source'))
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-viewer-rendered'))
        .toBeAbsent()
        .expect(Locator.attr('data-viewer-face', 'source'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('code: line numbers, a selected line in the URL, go to line, and Load more past the clipped text', () =>
    Effect.gen(function* () {
      const code = preview({
        name: 'a.ts',
        kind: 'code',
        mediaType: 'text/typescript',
        language: 'typescript',
        text: text('const a = 1\nconst b = 2\n', { truncated: true, totalChars: 40 }),
      })
      const s = yield* open(code)
      s.resolve(
        HighlightText,
        ViewerMessage.Highlighted({
          text: 'const a = 1\nconst b = 2\n',
          lines: [
            [
              { text: 'const', tone: 'keyword' },
              { text: ' a = 1', tone: null },
            ],
            [{ text: 'const b = 2', tone: null }],
          ],
        }),
      )
        .expect(Locator.attr('data-viewer-line'))
        .toHaveCount(2)
        .expect(Locator.attr('data-tone', 'keyword'))
        .toHaveText('const')
        .click(Locator.inside(Locator.attr('data-viewer-line', '2'), Locator.tag('button')))
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-viewer-line', '2'))
        .toHaveAttribute('data-viewer-line-selected', 'true')
        .click(Locator.inside(Locator.attr('data-viewer-more'), Locator.tag('button')))
        .expectExact(LoadMore.make({ source: 'a.ts', thread: 't1', offset: 24 }))
        .resolve(LoadMore, ViewerMessage.MoreLoaded({ text: { content: 'const c = 3\n', offset: 24, truncated: false, totalChars: 36 } }))
        .resolve(HighlightText, ViewerMessage.Highlighted({ text: 'const a = 1\nconst b = 2\nconst c = 3\n', lines: null }))
        .expect(Locator.attr('data-viewer-line'))
        .toHaveCount(3)
        .expect(Locator.attr('data-viewer-more'))
        .toBeAbsent()
        .type(Locator.inside(Locator.attr('data-viewer-goto'), Locator.attr('name', 'line')), '3')
        .submit(Locator.attr('data-viewer-goto'))
        .resolve(viewerUrl.writing, undefined)
        .resolve(ScrollToLine, ViewerMessage.Settled())
        .expect(Locator.attr('data-viewer-line', '3'))
        .toHaveAttribute('data-viewer-line-selected', 'true')
    }),
  )

  it.effect('CSV: a grid with a quoted cell, its row count, and a column that sorts on a press', () =>
    Effect.gen(function* () {
      const csv = preview({ name: 'sales.csv', kind: 'csv', mediaType: 'text/csv', text: text('name,total\n"Lyon, FR",12\nParis,3\nNantes,40\n') })
      const s = yield* open(csv)
      s.expect(Locator.attr('data-viewer-table'))
        .toHaveAttribute('data-viewer-table', '3')
        .expect(Locator.attr('data-viewer-row-count'))
        .toHaveText('3 rows')
        .expect(Locator.attr('data-viewer-row', '0'))
        .toHaveText(/Lyon, FR/u)
        .click(Locator.attr('data-viewer-sort', '1'))
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-viewer-row', '0'))
        .toHaveText(/Paris/u)
        .click(Locator.attr('data-viewer-sort', '1'))
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-viewer-row', '0'))
        .toHaveText(/Nantes/u)
    }),
  )

  it.effect('JSON: a tree two levels open, collapse and expand all, and text that is not JSON as text', () =>
    Effect.gen(function* () {
      const json = preview({ name: 'data.json', kind: 'json', mediaType: 'application/json', text: text('{"a":{"b":{"c":1}},"list":[true,null]}') })
      const s = yield* open(json)
      s.expect(Locator.attr('data-viewer-node', '$.a.b'))
        .toHaveAttribute('data-viewer-node-open', 'false')
        .expect(Locator.attr('data-viewer-node', '$.list[1]'))
        .toHaveText('1:null')
        .click(Locator.attr('data-viewer-expand-all'))
        .expect(Locator.attr('data-viewer-node', '$.a.b.c'))
        .toHaveText('c:1')
        // Collapsed, the top level's keys stay listed (Firefox's JSON viewer); the root closes on its own press.
        .click(Locator.attr('data-viewer-collapse-all'))
        .expect(Locator.attr('data-viewer-node'))
        .toHaveCount(3)
        .click(Locator.inside(Locator.attr('data-viewer-node', '$'), Locator.tag('button')))
        .expect(Locator.attr('data-viewer-node'))
        .toHaveCount(1)
      const broken = preview({ name: 'broken.json', kind: 'json', mediaType: 'application/json', text: text('{"a": ') })
      const t = yield* open(broken)
      t.resolve(HighlightText, ViewerMessage.Highlighted({ text: '{"a": ', lines: null }))
        .expect(Locator.attr('data-viewer-json'))
        .toBeAbsent()
        .expect(Locator.attr('data-viewer-line'))
        .toHaveCount(1)
    }),
  )

  it.effect('a binary file: its first bytes as hex and ASCII, and an empty text file says it is empty', () =>
    Effect.gen(function* () {
      const binary = preview({
        name: 'blob.bin',
        kind: 'binary',
        mediaType: 'application/octet-stream',
        base64: btoa('MZ\u0000\u0001hello, world!!'),
        partial: true,
        size: 90_000,
      })
      const s = yield* open(binary)
      s.expect(Locator.attr('data-viewer-hex'))
        .toHaveAttribute('data-viewer-hex', '2')
        .expect(Locator.attr('data-viewer-hex'))
        .toHaveText(/00000000 4d 5a 00 01 68 65 6c 6c 6f 2c 20 77 6f 72 6c 64 MZ\.\.hello, world/u)
        .expect(Locator.attr('data-viewer-copy'))
        .toBeAbsent()
      const empty = preview({ name: 'empty.txt', kind: 'text', mediaType: 'text/plain', text: text('') })
      const t = yield* open(empty)
      t.expect(Locator.attr('data-viewer-empty')).toHaveText(/This file is empty/u)
    }),
  )

  it.effect('a failed read says what failed and what to do, and Retry reads again; a bare panel says how to open a file', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewerNoDeps, {})
      s.resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(
          LoadPreview,
          ViewerMessage.Failed({ instance: 'p1', source: '../secret', thread: 't1', message: 'The path is outside the workspace — pick a file inside it' }),
        )
        .expect(Locator.attr('data-panel-error-message'))
        .toHaveText('The path is outside the workspace — pick a file inside it')
        .click(Locator.inside(Locator.attr('data-viewer-error'), Locator.tag('button')))
        .resolve(LoadPreview, loaded(png))
        .emitted(IslandEvents.TitleChanged({ title: 'shot.png' }))
        .mounted(ZoomGestures, ZoomGesture.Measured({ width: 400, height: 300 }))
        .expect(Locator.attr('data-viewer-kind', 'image'))
        .toExist()
      const bare = yield* HtmlScene.make(ViewerNoDeps, {})
      bare
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(LoadPreview, ViewerMessage.NoSource({ instance: 'p2' }))
        .expect(Locator.attr('data-viewer-none'))
        .toHaveText(/No file to show/u)
    }),
  )

  it.effect('two viewers keep their own zoom and face: a change in one leaves the other as it was', () =>
    Effect.gen(function* () {
      const one = yield* open(png, 'p1')
      const readme = preview({ name: 'README.md', kind: 'markdown', mediaType: 'text/markdown', text: text('Hello\n') })
      const two = yield* open(png, 'p2')
      const three = yield* open(readme, 'p3')
      const four = yield* open(readme, 'p4')
      one.mounted(ZoomGestures, ZoomGesture.Measured({ width: 800, height: 600 }))
      two.mounted(ZoomGestures, ZoomGesture.Measured({ width: 800, height: 600 }))
      one.click(Locator.attr('data-viewer-zoom-in')).click(Locator.attr('data-viewer-zoom-in'))
      one.expect(Locator.attr('data-viewer-zoom')).toHaveAttribute('data-viewer-zoom', '78')
      two.expect(Locator.attr('data-viewer-zoom')).toHaveAttribute('data-viewer-zoom', '50')
      three
        .click(Locator.attr('data-viewer-face', 'source'))
        .resolve(viewerUrl.writing, undefined)
        .resolve(HighlightText, ViewerMessage.Highlighted({ text: 'Hello\n', lines: null }))
        .expect(Locator.attr('data-viewer-rendered'))
        .toBeAbsent()
      four.expect(Locator.attr('data-viewer-rendered', 'markdown')).toExist()
      // The URL state is per panel: each one writes under its own id.
      assert.notStrictEqual(viewerUrl.nameOf({ instance: 'p3', name: 'view' }), viewerUrl.nameOf({ instance: 'p4', name: 'view' }))
    }),
  )
})

describe('the viewer readings', () => {
  it('reads quoted CSV, TSV, sorts numbers as numbers, and dumps bytes', () => {
    assert.deepStrictEqual(FileText.parseDelimited('a,"b ""c"", d"\r\n1,2\n', ','), [
      ['a', 'b "c", d'],
      ['1', '2'],
    ])
    assert.strictEqual(FileText.delimiterOf({ name: 'x.tsv', mediaType: 'text/plain', text: 'a,b' }), '\t')
    assert.strictEqual(FileText.delimiterOf({ name: 'x.txt', mediaType: 'text/plain', text: 'a\tb\tc,d\n' }), '\t')
    assert.deepStrictEqual(
      FileText.sortRows([['10'], ['9'], [''], ['100']], { column: 0, descending: false }).map(row => row[0]),
      ['9', '10', '100', ''],
    )
    assert.strictEqual(FileText.nextSort('', 2), '2:asc')
    assert.strictEqual(FileText.nextSort('2:asc', 2), '2:desc')
    assert.strictEqual(FileText.nextSort('2:desc', 2), '')
    assert.deepStrictEqual(FileText.hexRows(new Uint8Array([0x41, 0x00, 0x7f]), 4096), [{ offset: '00000000', hex: '41 00 7f', ascii: 'A..' }])
    assert.strictEqual(FileText.sizeText(14_540), '14 KB')
    assert.strictEqual(FileText.sizeText(812), '812 B')
  })
})
