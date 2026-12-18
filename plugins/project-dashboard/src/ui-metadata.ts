import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The dashboard as data: an item of the thread's context column (`thread.context`) drawn above the shell's cards, so
 * the column reads as the project's dashboard first and the thread's context under it. An open thread only: the
 * new-thread page has no project yet.
 */
export const dashboardItem = {
  _tag: 'SlotItem',
  plugin: 'project-dashboard',
  slot: 'thread.context',
  id: 'project-dashboard.dashboard',
  title: 'Project dashboard',
  before: ['core:context'],
  when: [{ param: 'threadId', not: '' }],
  source: { _tag: 'Island', module: 'notrecode-plugin-project-dashboard/ui/dashboard', path: 'ui/dashboard.js', style: 'ui/dashboard.css' },
} satisfies UiContribution

/**
 * `page.projectdashboard.pin { kind }`: the palette's way to pin a view to the focused thread's project, one row per view
 * (`Pin Printer to this project`), as the dashboard's + does with a pointer.
 */
export const pinCommand = {
  _tag: 'PageCommand',
  plugin: 'project-dashboard',
  id: 'page.projectdashboard.pin',
  title: 'Pin to the project dashboard',
  description:
    "Pins a view as a quick link on the focused thread's project dashboard (`projectDashboard.addLink`), so it opens in one click beside any of the project's threads. Runs only when the user asked.",
  input: PageCommands.input(Schema.Struct({ kind: Schema.NonEmptyString })),
  authority: 'any',
  needsThread: true,
  run: { _tag: 'Operation', operation: 'projectDashboard.addLink', input: { thread: '{threadId}', kind: '{input.kind}' } },
  rows: {
    operation: 'projectDashboard.destinations',
    input: {},
    list: 'destinations',
    keywords: 'pin link dashboard project shortcut bookmark',
    label: ['Pin {title} to this project'],
    runWith: { kind: '{kind}' },
  },
} satisfies UiContribution
