import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { FileText, type JsonRow } from './parse.ts'
import { codeLines } from './render-text.ts'
import { ViewerData, ViewerMessage, type ViewerModel } from './model.ts'

/**
 * Data files as data: JSON as Firefox's JSON viewer draws it (a collapsible tree, expand all and collapse all, the raw
 * text a toggle away; a file that is not JSON shows as text), and CSV or TSV as a spreadsheet's grid (a sticky header,
 * columns that sort on a press, the row count).
 */

type H = Html.H<ViewerMessage>

/** Rows drawn at most: a larger tree or table says how many more there are. */
const rowLimit = 2000

const styles = {
  scroller: css.class({ flex: 1, minHeight: 0, minWidth: 0, overflow: 'auto', backgroundColor: 'bg' }),
  tree: css.class({ margin: 0, paddingBlock: 1, paddingInline: 0, listStyle: 'none', fontFamily: 'mono', fontSize: 'code', lineHeight: 'code' }),
  node: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 0.5,
    minHeight: '24px',
    paddingRight: 2,
    whiteSpace: 'nowrap',
    touch: { minHeight: '36px' },
  }),
  toggle: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    flex: 'none',
    width: '20px',
    height: '20px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { width: '36px', height: '36px' },
  }),
  spacer: css.class({ display: 'inline-block', flex: 'none', width: '20px', touch: { width: '36px' } }),
  caret: css.class({
    display: 'inline-block',
    width: 0,
    height: 0,
    borderTopWidth: '4px',
    borderBottomWidth: '4px',
    borderLeftWidth: '6px',
    borderTopStyle: 'solid',
    borderBottomStyle: 'solid',
    borderLeftStyle: 'solid',
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: 'fg-muted',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
  }),
  caretOpen: css.class({ transform: 'rotate(90deg)' }),
  key: css.class({ color: 'accent-ink' }),
  string: css.class({ color: 'success-ink', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  number: css.class({ color: 'agent-1' }),
  literal: css.class({ color: 'danger-ink' }),
  summary: css.class({ color: 'fg-subtle' }),
  note: css.class({ margin: 0, paddingBlock: 1, paddingInline: 2, color: 'fg-muted', fontSize: 'sm' }),
  table: css.class({ borderCollapse: 'separate', borderSpacing: 0, fontSize: 'sm', fontVariantNumeric: 'tabular-nums', minWidth: '100%' }),
  head: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    padding: 0,
    backgroundColor: 'bg-sidebar',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border-strong',
    textAlign: 'left',
  }),
  sort: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontWeight: 'semibold',
    textAlign: 'left',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { minHeight: '44px' },
  }),
  arrow: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  rowNumber: css.class({ color: 'fg-subtle', textAlign: 'right', userSelect: 'none' }),
  cell: css.class({
    maxWidth: '360px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    verticalAlign: 'top',
  }),
}

let lastJson: { readonly text: string; readonly parsed: ReturnType<typeof FileText.parseJson> } | undefined

/** The JSON value of the text read, parsed once per text. */
const jsonOf = (text: string) => {
  if (lastJson?.text !== text) lastJson = { text, parsed: FileText.parseJson(text) }
  return lastJson.parsed
}

let lastTable: { readonly key: string; readonly table: ReturnType<typeof FileText.tableOf> } | undefined

/** The table of the text read, parsed once per text. */
const tableOf = (options: { readonly name: string; readonly mediaType: string; readonly text: string }) => {
  const key = `${options.name}\u0000${options.mediaType}\u0000${options.text}`
  if (lastTable?.key !== key) lastTable = { key, table: FileText.tableOf(options) }
  return lastTable.table
}

/** Whether the text is JSON: a file that is not falls back to text. */
const isJson = (text: string) => jsonOf(text) !== undefined

const valueClasses = {
  string: styles.string,
  number: styles.number,
  boolean: styles.literal,
  null: styles.literal,
  object: styles.summary,
  array: styles.summary,
} satisfies Record<JsonRow['kind'], string>

const valueClass = (row: JsonRow) => valueClasses[row.kind]

const nodeView = (h: H, row: JsonRow) =>
  h.li
    .key(row.path)
    .attr('data-viewer-node', row.path)
    .attr('data-viewer-node-open', row.size === 0 && row.kind !== 'array' && row.kind !== 'object' ? undefined : String(row.open))
    .attr('style', `padding-left:${(row.depth * 16 + 8).toFixed(0)}px`)
    .class(styles.node)
    .children(
      row.kind === 'array' || row.kind === 'object'
        ? h.button
            .attr('type', 'button')
            .attr('aria-expanded', String(row.open))
            .attr('aria-label', `${row.open ? 'Collapse' : 'Expand'} ${row.path}`)
            .class(styles.toggle)
            .on('click', ViewerMessage.ToggledNode({ path: row.path }))
            .children(h.span.attr('aria-hidden', 'true').class(row.open ? `${styles.caret} ${styles.caretOpen}` : styles.caret))
        : h.span.class(styles.spacer).attr('aria-hidden', 'true'),
      row.key !== '' && h.span.class(styles.key).children(`${row.key}:`),
      h.span.class(valueClass(row)).children(row.text),
    )

/** JSON as a tree, or its raw text; text that is not JSON shows as text. */
const jsonBody = (h: H, model: ViewerModel) => {
  const parsed = jsonOf(model.text)
  if (parsed === undefined || ViewerData.viewOf(model) === 'source') return codeLines(h, model, model.text)
  const { rows, clipped } = FileText.jsonRows(parsed.value, { open: model.jsonOpen, flipped: model.jsonFlipped, limit: rowLimit })
  return h.div
    .attr('data-viewer-json', String(rows.length))
    .class(styles.scroller)
    .children(
      h.ul
        .attr('role', 'tree')
        .attr('aria-label', 'JSON')
        .class(styles.tree)
        .children(...rows.map(row => nodeView(h, row))),
      clipped && h.p.class(styles.note).children(`Only the first ${rowLimit.toLocaleString()} rows are drawn: collapse a branch, or switch to Raw.`),
      model.truncated && h.p.class(styles.note).children('The file goes on past what was read: switch to Raw and load more to see the rest.'),
    )
}

/** How many rows a table has, for the toolbar's count. */
const tableRows = (model: ViewerModel) => {
  const preview = model.preview
  return preview === null ? 0 : tableOf({ name: preview.name, mediaType: preview.mediaType, text: model.text }).rows.length
}

/** CSV or TSV as a grid with a sticky header whose cells sort the rows, or its text. */
const csvBody = (h: H, model: ViewerModel) => {
  const preview = model.preview
  if (preview === null || ViewerData.viewOf(model) === 'source') return codeLines(h, model, model.text)
  const table = tableOf({ name: preview.name, mediaType: preview.mediaType, text: model.text })
  const sort = FileText.readSort(model.sort, table.header.length)
  const rows = FileText.sortRows(table.rows, sort)
  const shown = rows.slice(0, rowLimit)
  return h.div
    .attr('data-viewer-table', String(table.rows.length))
    .class(styles.scroller)
    .children(
      h.table.class(styles.table).children(
        h.thead.children(
          h.tr.children(
            h.th
              .class(styles.head)
              .attr('scope', 'col')
              .children(h.span.class(`${styles.sort} ${styles.rowNumber}`).children('#')),
            ...table.header.map((name, column) => {
              const sorted = sort?.column === column ? (sort.descending ? 'descending' : 'ascending') : 'none'
              return h.th
                .key(String(column))
                .class(styles.head)
                .attr('scope', 'col')
                .attr('aria-sort', sorted)
                .children(
                  h.button
                    .attr('type', 'button')
                    .attr('data-viewer-sort', String(column))
                    .class(styles.sort)
                    .on('click', ViewerMessage.SortedBy({ column }))
                    .children(
                      name === '' ? `Column ${column + 1}` : name,
                      sorted !== 'none' &&
                        h.span
                          .class(styles.arrow)
                          .attr('aria-hidden', 'true')
                          .children(sorted === 'ascending' ? '▲' : '▼'),
                    ),
                )
            }),
          ),
        ),
        h.tbody.children(
          ...shown.map((row, index) =>
            h.tr
              .key(String(index))
              .attr('data-viewer-row', String(index))
              .children(
                h.td.class(`${styles.cell} ${styles.rowNumber}`).children(String(index + 1)),
                ...row.map((value, column) =>
                  h.td
                    .key(String(column))
                    .class(styles.cell)
                    .attr('data-tip', value.length > 40 ? value : undefined)
                    .children(value),
                ),
              ),
          ),
        ),
      ),
      rows.length > rowLimit &&
        h.p.class(styles.note).children(`${(rows.length - rowLimit).toLocaleString()} more rows are not drawn: download the file to see them all.`),
      model.truncated && h.p.class(styles.note).children('The file goes on past what was read: switch to Source and load more to see the rest.'),
    )
}

/** The data views, one export as `Highlight` is. */
export class DataViews {
  static readonly isJson = isJson
  static readonly json = jsonBody
  static readonly tableRows = tableRows
  static readonly csv = csvBody
}
