import { css } from '@notrecode/design/css'
import { type IslandModule, IslandEvents } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import { ThreadRow } from '@notrecode/threads/thread-list-helpers'
import { initialsOf } from './initials.ts'
import { ChannelMessage, type ChannelView, isChannelProject, makeChannelView } from './channel.ts'
import { sameStates } from './list-scope.ts'
import { ProjectPins } from './project-pins.ts'

/**
 * The project's head over the thread list (`threads.list-head`), as Discord heads a server's channels (owner
 * 2026-12-07): the project's avatar and name with the way back to every project, a Threads category with a new thread
 * in it, then the list's presets as chips with their counts. Every project (`''`) and No project draw nothing, and the
 * list keeps its own toolbar.
 */

const styles = {
  // Discord's server header over its channels.
  serverHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    minHeight: '40px',
    marginInline: -1,
    marginBottom: 1,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  serverAvatar: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '22px',
    height: '22px',
    borderRadius: 'md',
    fontSize: '2xs',
    fontWeight: 'semibold',
  }),
  toneAccent: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  toneSuccess: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  toneWarning: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  serverName: css.class({ flex: 1, minWidth: 0, margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  // Discord's category row: a small uppercase label, its action at the end.
  category: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, paddingLeft: 1.25 }),
  categoryLabel: css.class({
    flex: 1,
    minWidth: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'semibold',
    textTransform: 'uppercase',
  }),
  // The state presets as chips (DSH's Discord shell: All, running, waiting, done with their counts).
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, paddingInline: 0.5, marginBlock: 1 }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '22px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[aria-checked="true"]': { backgroundColor: 'bg-active', borderColor: 'border-strong', color: 'fg', fontWeight: 'medium' },
    touch: { height: '44px' },
  }),
  chipCount: css.class({ color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
}

const tones = [styles.toneAccent, styles.toneSuccess, styles.toneWarning] as const

const headView: ChannelView = (h, model) => {
  if (model.project === null || !isChannelProject(model.project)) return h.span.attr('hidden', '')
  const name = ThreadRow.projectLabel(model.project)
  // A chip is one Show state alone (`''`: every unarchived thread); several ticked in the list's View menu check none.
  const presets: ReadonlyArray<{ readonly value: '' | 'working' | 'unread' | 'done'; readonly label: string; readonly count: number | null }> = [
    { value: '', label: 'All', count: null },
    { value: 'working', label: 'Working', count: model.counts?.working ?? null },
    { value: 'unread', label: 'Unread', count: model.counts?.unread ?? null },
    { value: 'done', label: 'Done', count: model.counts?.done ?? null },
  ]
  return h.div.attr('data-project-channels', '').children(
    h.div
      .attr('id', 'thread-project-head')
      .class(styles.serverHead)
      .attr('data-tip', model.project)
      .children(
        h.span
          .class(classes(styles.serverAvatar, tones[ThreadRow.toneOf(name)]))
          .attr('aria-hidden', 'true')
          .children(initialsOf(name)),
        h.h2.class(classes(styles.serverName, truncate)).children(name),
        h.button
          .attr('type', 'button')
          .attr('id', 'thread-project-clear')
          .class(buttonClasses.iconSm)
          .attr('aria-label', 'Show every project')
          .attr('data-tip', 'Show every project')
          .on('click', ChannelMessage.Cleared())
          .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
      ),
    // What the project keeps at hand above its threads: Files, then the views pinned to it.
    ProjectPins(h, {
      key: `pins:${model.project}`,
      props: { project: model.project },
      onEmit: event => (event._tag === 'RunCommand' || event._tag === 'OpenPanel' ? ChannelMessage.Asked({ event }) : undefined),
    }),
    h.div
      .class(styles.category)
      .children(
        h.span.class(styles.categoryLabel).attr('id', 'thread-category').children('Threads'),
        viewer.guest()
          ? null
          : h.button
              .attr('type', 'button')
              .attr('id', 'thread-project-new')
              .class(buttonClasses.iconSm)
              .attr('aria-label', `New thread in ${name}`)
              .attr('data-tip', `New thread in ${name}`)
              .on('click', ChannelMessage.StartedThread())
              .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true')),
      ),
    h.div
      .class(styles.chips)
      .attr('role', 'radiogroup')
      .attr('aria-labelledby', 'thread-category')
      .children(
        ...presets.map(preset =>
          h.button
            .key(preset.value === '' ? 'all' : preset.value)
            .attr('type', 'button')
            .attr('role', 'radio')
            .attr('aria-checked', String(sameStates(model.filter, preset.value)))
            .attr('data-thread-chip', preset.value === '' ? 'all' : preset.value)
            .class(styles.chip)
            .on('click', ChannelMessage.Chose({ filter: preset.value }))
            .children(preset.label, preset.count === null || preset.count === 0 ? null : h.span.class(styles.chipCount).children(String(preset.count))),
        ),
      ),
  )
}

/** The head names the list's tab after the project: the Threads panel reads as the project's own. */
const channelHead = makeChannelView(headView, { namesTab: true })

export const ChannelHeadNoDeps = channelHead.noDeps
export const ChannelHead = channelHead.component

export default { component: ChannelHead, events: IslandEvents } satisfies IslandModule
