import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The projects as Discord's servers: tiles under the left rail's + after a hairline, rows of a phone's menu. A pick
 * narrows the thread list to the project; Organize rail or `web.regions` hides it.
 */
export const projectRail = {
  _tag: 'SlotItem',
  plugin: 'discord-layout',
  slot: 'shell.rail-projects',
  id: 'discord-layout:projects',
  title: 'Projects',
  rank: 100,
  source: { _tag: 'Island', module: 'notrecode-plugin-discord-layout/ui/project-rail', path: 'ui/project-rail.js', style: 'ui/project-rail.css' },
} satisfies UiContribution

/** A picked project's head over the thread list: its name, the way back, a Threads category and the state chips. */
export const channelHead = {
  _tag: 'SlotItem',
  plugin: 'discord-layout',
  slot: 'threads.list-head',
  id: 'discord-layout:channel-head',
  title: 'Project channels',
  rank: 100,
  source: { _tag: 'Island', module: 'notrecode-plugin-discord-layout/ui/channel-head', path: 'ui/channel-head.js', style: 'ui/channel-head.css' },
} satisfies UiContribution

/** A picked project's archived threads behind one row under its channels. */
export const archivedRow = {
  _tag: 'SlotItem',
  plugin: 'discord-layout',
  slot: 'threads.list-foot',
  id: 'discord-layout:archived',
  title: 'Archived threads',
  rank: 100,
  source: { _tag: 'Island', module: 'notrecode-plugin-discord-layout/ui/archived-row', path: 'ui/archived-row.js', style: 'ui/archived-row.css' },
} satisfies UiContribution

export const discordLayoutEntries: ReadonlyArray<UiContribution> = [projectRail, channelHead, archivedRow]
