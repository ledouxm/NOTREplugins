import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { type Block, type List, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { cell, codeBlock, codeFrame, codeSpan, headerCell, headingStyle, linkStyle, linkTarget, tableFrame, tableScroll, tableStyle, topHeadingStyle } from '@notrecode/web-plugin/markdown-blocks'

/**
 * A Markdown file's blocks for the Viewer island, from the one parse every surface shares (`parseBlocks`). The page's own
 * renderer (`@notrecode/web-plugin/markdown`) is not lent to plugin islands and reaches page registries an island cannot
 * see (code-block actions, inline references), so this draws the blocks and a plain inline subset: code spans, bold,
 * italics and http(s) links. A relative link is drawn as code, as the page draws one nobody opens.
 */

type H<Msg> = Html.H<Msg>

const inline = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\n]+\*|_[^_\n]+_)|(\[[^\]\n]+\]\([^)\s]+\))/gu

/** One line of prose: its code spans, emphasis and links, as elements (never `innerHTML`). */
export const inlineNodes = <Msg>(h: H<Msg>, text: string): View.Children<Msg> => {
  const nodes: Array<View.Children<Msg>[number]> = []
  let last = 0
  for (const match of text.matchAll(inline)) {
    const at = match.index
    if (at > last) nodes.push(text.slice(last, at))
    const [whole, code, strong, em, link] = match
    if (code !== undefined) nodes.push(h.code.class(codeSpan).children(code.slice(1, -1)))
    else if (strong !== undefined) nodes.push(h.strong.children(...inlineNodes(h, strong.slice(2, -2))))
    else if (em !== undefined) nodes.push(h.em.children(...inlineNodes(h, em.slice(1, -1))))
    else if (link !== undefined) {
      const close = link.indexOf('](')
      const label = link.slice(1, close)
      const target = linkTarget(link.slice(close + 2, -1))
      nodes.push(
        target._tag === 'External'
          ? h.a.class(linkStyle).attr('href', target.href).attr('target', '_blank').attr('rel', 'noopener noreferrer').children(...inlineNodes(h, label))
          : target._tag === 'Path'
            ? h.code.class(codeSpan).children(label)
            : label,
      )
    }
    last = at + whole.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

/** A paragraph's lines, joined by the line breaks the source kept. */
const lines = <Msg>(h: H<Msg>, text: string) => text.split('\n').flatMap((line, index) => (index === 0 ? inlineNodes(h, line) : [h.br, ...inlineNodes(h, line)]))

const listNode = <Msg>(h: H<Msg>, list: List): View.Children<Msg>[number] =>
  (list.ordered ? h.ol : h.ul)
    .attr('start', list.ordered && list.start !== undefined ? String(list.start) : undefined)
    .children(
      ...list.items.map(item =>
        h.li.children(...(item.blocks === undefined ? lines(h, item.text) : item.blocks.map(block => blockNode(h, block))), ...item.nested.map(nested => listNode(h, nested))),
      ),
    )

const blockNode = <Msg>(h: H<Msg>, block: Block): View.Children<Msg>[number] => {
  switch (block._tag) {
    case 'Paragraph':
      return h.p.children(...lines(h, block.text))
    case 'Heading': {
      const tag = (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[Math.min(Math.max(block.level, 1), 6) - 1] ?? 'h6'
      return h[tag]
        .class(block.level <= 2 ? topHeadingStyle : headingStyle)
        .attr('data-markdown-heading', '')
        .children(...inlineNodes(h, block.text))
    }
    case 'List':
      return listNode(h, block)
    case 'Code':
      return h.div
        .class(codeFrame)
        .attr('data-markdown-code', block.language)
        .children(h.pre.class(codeBlock).children(h.code.children(block.text)))
    case 'Quote':
      return h.blockquote.children(...parseBlocks(block.text).map(inner => blockNode(h, inner)))
    case 'Table':
      return h.div
        .class(tableFrame)
        .children(
          h.div
            .class(tableScroll)
            .children(
              h.table
                .class(tableStyle)
                .children(
                  h.thead.children(h.tr.children(...block.header.map((text, index) => h.th.class(headerCell[block.align[index] ?? 'left']).children(...inlineNodes(h, text))))),
                  h.tbody.children(
                    ...block.rows.map(row => h.tr.children(...row.map((text, index) => h.td.class(cell[block.align[index] ?? 'left']).children(...inlineNodes(h, text))))),
                  ),
                ),
            ),
        )
  }
}

/** The file's blocks, in order. */
export const markdownNodes = <Msg>(h: H<Msg>, source: string): View.Children<Msg> => parseBlocks(source).map(block => blockNode(h, block))
