import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Highlight } from '@notrecode/web-plugin/highlight'
import { toneClasses } from '@notrecode/web-plugin/highlight-tones'
import { markdownNodes } from './markdown-lite.ts'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { FileText } from './parse.ts'
import { ViewerData, ViewerMessage, type ViewerModel } from './model.ts'

/**
 * Text as an editor's read-only view (VS Code's, GitHub's blob view): line numbers in a sticky gutter that select a line
 * (its number goes in the panel's URL), the highlighter's colours once it has them, wrapping on demand, and "Load more"
 * while the file goes on past what was read. Markdown draws through the timeline's own renderer, as rendered, source or
 * both side by side.
 */

type H = Html.H<ViewerMessage>

/** Lines drawn at most: past this the note says how many more there are, as the Files panel does. */
const drawnLines = 5000

const styles = {
  code: css.class({
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflow: 'auto',
    paddingBlock: 1,
    fontFamily: 'mono',
    fontSize: 'code',
    lineHeight: 'code',
    backgroundColor: 'bg',
    color: 'fg',
    tabSize: 4,
  }),
  lines: css.class({ minWidth: 'max-content' }),
  linesWrapped: css.class({ minWidth: 0 }),
  line: css.class({ display: 'flex', alignItems: 'flex-start' }),
  lineSelected: css.class({ display: 'flex', alignItems: 'flex-start', backgroundColor: 'accent-subtle' }),
  gutter: css.class({
    position: 'sticky',
    insetInlineStart: 0,
    zIndex: 1,
    flex: 'none',
    width: '56px',
    paddingRight: 1.5,
    border: 0,
    backgroundColor: 'bg',
    color: 'fg-subtle',
    font: 'inherit',
    lineHeight: 'inherit',
    textAlign: 'end',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    userSelect: 'none',
    _hover: { color: 'fg' },
    '[data-viewer-line-selected="true"] > &': { backgroundColor: 'accent-subtle', color: 'fg' },
  }),
  text: css.class({ flex: 1, minWidth: 0, paddingRight: 2, whiteSpace: 'pre' }),
  textWrapped: css.class({ flex: 1, minWidth: 0, paddingRight: 2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, paddingBlock: 1, paddingInline: 2, color: 'fg-muted', fontFamily: 'sans', fontSize: 'sm' }),
  more: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingBlock: 1, paddingInline: 2, fontFamily: 'sans' }),
  rendered: css.class({
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflow: 'auto',
    boxSizing: 'border-box',
    paddingBlock: 2,
    paddingInline: 3,
    phone: { paddingInline: 1.5 },
  }),
  // The rendered page reads at a book's measure (GitHub's README column), centred in a wide pane.
  measure: css.class({ maxWidth: '760px', marginInline: 'auto', fontSize: 'base', lineHeight: 'base' }),
  split: css.class({ display: 'flex', flex: 1, minHeight: 0, phone: { flexDirection: 'column' } }),
  half: css.class({
    display: 'flex',
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    '& + &': { borderLeftWidth: '1px', borderLeftStyle: 'solid', borderLeftColor: 'border' },
    phone: { '& + &': { borderLeftWidth: 0, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } },
  }),
}

/** One line in the highlighter's colours when they match its text, else plain. */
const lineNodes = (
  h: H,
  text: string,
  tokens: ReadonlyArray<{ readonly text: string; readonly tone: (typeof Highlight.tones)[number] | null }> | undefined,
) => {
  if (text === '') return [' ']
  if (tokens === undefined || tokens.map(token => token.text).join('') !== text) return [text]
  return tokens.map(token =>
    token.tone === null ? token.text : h.span.attr('data-tone', token.tone).class(toneClasses[token.tone]).children(token.text),
  )
}

/** "Load more" while the file goes on past what was read, with how much was read. */
const moreRow = (h: H, model: ViewerModel) =>
  !model.truncated
    ? null
    : h.div
        .class(styles.more)
        .attr('data-viewer-more', String(model.totalChars - model.textEnd))
        .children(
          h.span.children(`Showing ${model.textEnd.toLocaleString()} of ${model.totalChars.toLocaleString()} characters.`),
          h.button
            .attr('type', 'button')
            .attr('disabled', model.loadingMore ? '' : undefined)
            .attr('aria-busy', String(model.loadingMore))
            .class(buttonClasses.secondarySm)
            .on('click', ViewerMessage.MoreAsked())
            .children(model.loadingMore ? 'Loading…' : 'Load more'),
        )

/**
 * Lines with their numbers. The highlighter's lines are used only when they were made for this very text
 * (`model.highlighted` is cleared whenever the text changes).
 */
export const codeLines = (h: H, model: ViewerModel, text: string) => {
  const lines = FileText.linesOf(text)
  const shown = lines.slice(0, drawnLines)
  const coloured = text === model.text ? model.highlighted : null
  return h.div
    .attr('data-viewer-code', '')
    .attr('data-viewer-wrap', String(model.wrap))
    .attr('tabindex', '0')
    .attr('aria-label', 'File text')
    .class(styles.code)
    .children(
      h.div.class(model.wrap ? styles.linesWrapped : styles.lines).children(
        ...shown.map((line, index) => {
          const number = index + 1
          const selected = number === model.line
          return h.div
            .key(String(number))
            .attr('data-viewer-line', String(number))
            .attr('data-viewer-line-selected', String(selected))
            .class(selected ? styles.lineSelected : styles.line)
            .children(
              h.button
                .attr('type', 'button')
                .attr('tabindex', '-1')
                .attr('aria-label', `Line ${number}`)
                .class(styles.gutter)
                .on('click', ViewerMessage.ClickedLine({ line: number }))
                .children(String(number)),
              h.span.class(model.wrap ? styles.textWrapped : styles.text).children(...lineNodes(h, line, coloured?.[index])),
            )
        }),
      ),
      lines.length > drawnLines &&
        h.p.class(styles.note).children(`${(lines.length - drawnLines).toLocaleString()} more lines are not drawn: open the file in your editor.`),
      moreRow(h, model),
    )
}

/** Markdown as the timeline draws it, at a reading measure. */
const renderedMarkdown = (h: H, model: ViewerModel) =>
  h.div
    .attr('data-viewer-rendered', 'markdown')
    .class(styles.rendered)
    .children(h.div.class(`${prose} ${styles.measure}`).children(...markdownNodes(h, model.text)), moreRow(h, model))

/** Markdown in its face: rendered, its source, or both side by side (stacked on a phone). */
export const markdownBody = (h: H, model: ViewerModel) => {
  const face = ViewerData.viewOf(model)
  if (face === 'source') return codeLines(h, model, model.text)
  if (face === 'split')
    return h.div
      .attr('data-viewer-split', '')
      .class(styles.split)
      .children(h.div.class(styles.half).children(codeLines(h, model, model.text)), h.div.class(styles.half).children(renderedMarkdown(h, model)))
  return renderedMarkdown(h, model)
}
