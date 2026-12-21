import { assert, describe, it } from '@effect/vitest'
import type { PathOpener } from '@notrecode/runtime-contracts/ui'
import { pathOpening } from '@notrecode/web-plugin/path-openers'
import { uiEntries } from '../src/ui-metadata.ts'

/** A linked file opens where it reads best: PDF, tables, SVG and media in the viewer; code, Markdown and PNG in Files. */
/** tools-core's Files opener as upstream declares it (`@notrecode/tools-core` does not export its ui-metadata). */
const filesPathOpener: PathOpener = {
  _tag: 'PathOpener',
  plugin: 'tools-core',
  id: 'files',
  title: 'Open in Files',
  command: 'page.toolscore.files.open',
  input: { thread: '{threadId}', path: '{path}', line: '{line}', revision: '{revision}' },
  priority: 1,
}
const viewerOpener = uiEntries.find((entry): entry is Extract<(typeof uiEntries)[number], { _tag: 'PathOpener' }> => entry._tag === 'PathOpener')
const openers: ReadonlyArray<PathOpener> = [filesPathOpener, ...(viewerOpener === undefined ? [] : [viewerOpener])]
const open = (path: string) => pathOpening({ openers, facts: { path, line: undefined, threadId: 't1' } })

describe('the viewer’s path opener', () => {
  it('claims a PDF, a table, an SVG and a video above the Files panel', () => {
    // Declared above it, not won on the plugin names' order (a tie sorts by name).
    assert.isAbove(viewerOpener?.priority ?? 0, filesPathOpener.priority ?? 0)
    for (const path of ['docs/spec.pdf', 'data/orders.csv', 'logo.svg', 'demo.mp4'])
      assert.deepStrictEqual(open(path), { title: 'Open in viewer', command: 'page.fileviewer.open', input: { source: path, threadId: 't1' } }, path)
  })

  it('leaves code, Markdown and the pictures Files draws to the Files panel', () => {
    for (const path of ['src/main.ts', 'README.md', 'shots/home.png']) assert.strictEqual(open(path)?.command, filesPathOpener.command, path)
  })
})
