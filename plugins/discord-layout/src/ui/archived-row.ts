import { css } from '@notrecode/design/css'
import { type IslandModule, IslandEvents } from '@notrecode/web-plugin'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { ChannelMessage, isChannelProject, makeChannelView } from './channel.ts'
import { sameStates } from './list-scope.ts'

/**
 * Discord's "Archived threads" at the foot of a forum (`threads.list-foot`, owner 2026-12-07): under a picked project's
 * rows, its archived threads behind one row with their count, and the way back from them. Every project draws nothing.
 */

const styles = {
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    width: '100%',
    minHeight: '32px',
    marginTop: 1,
    paddingInline: 1.25,
    borderWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderRadius: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
  }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  grow: css.class({ flex: 1, minWidth: 0 }),
  count: css.class({
    flex: 'none',
    minWidth: '18px',
    paddingInline: 0.75,
    borderRadius: 'full',
    backgroundColor: 'bg-hover',
    color: 'fg-muted',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
  }),
}

const archivedRow = makeChannelView((h, model) => {
  if (model.project === null || !isChannelProject(model.project)) return h.span.attr('hidden', '')
  const archived = sameStates(model.filter, 'archived')
  return h.button
    .attr('type', 'button')
    .attr('id', 'thread-archived-row')
    .class(styles.row)
    .on('click', ChannelMessage.Chose({ filter: archived ? '' : 'archived' }))
    .children(
      ...(archived
        ? [h.span.class(classes(iconMasks.arrowLeft, styles.icon)).attr('aria-hidden', 'true'), h.span.class(styles.grow).children('Back to threads')]
        : [
            h.span.class(classes(iconMasks.archive, styles.icon)).attr('aria-hidden', 'true'),
            h.span.class(styles.grow).children('Archived'),
            model.counts === null || model.counts.archived === 0 ? null : h.span.class(styles.count).children(String(model.counts.archived)),
            h.span.class(classes(iconMasks.chevron, styles.icon)).attr('aria-hidden', 'true'),
          ]),
    )
})

export const ArchivedRowNoDeps = archivedRow.noDeps
export const ArchivedRow = archivedRow.component

export default { component: ArchivedRow, events: IslandEvents } satisfies IslandModule
