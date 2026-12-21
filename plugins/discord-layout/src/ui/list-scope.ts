import { defineOperation } from '@notrecode/kernel/operation'
import { ThreadCounts } from '@notrecode/threads/facts'
import { Schema } from 'effect'

/**
 * What the layout reads of the thread list's scope and counts beyond what the page lends a prebuilt island
 * (`LentModules` lends `ListUrl`, `ThreadFilter`, `ThreadCounts` and `threadsCounts`, not `ListScope` nor
 * `threadsCountsWatch`): the list's `|`-separated address fields, and the counts watch's contract, declared again here
 * as a view declares its own (`defineOperation` is lent). Both follow `@notrecode/threads`; drop them for the
 * imports once the page lends those.
 */

/** Between the values of one list field that holds several (`p.threads.filter`, `p.threads.project`), as `ListScope` splits them. */
const listOf = (value: string): ReadonlyArray<string> => [...new Set(value.split('|').filter(each => each !== ''))]

/** The list's projects picked (`p.threads.project`); none is every project. */
export const pickedProjects = (project: string) => listOf(project)

/** The list's Show states ticked (`p.threads.filter`), sorted; none is every unarchived thread. */
export const tickedStates = (filter: string) => listOf(filter).toSorted()

/** Whether the list's Show is exactly `states` (`''`: none ticked, every unarchived thread). */
export const sameStates = (filter: string, states: string) => tickedStates(filter).join('|') === tickedStates(states).join('|')

/** `threads.countsWatch` (`@notrecode/threads/facts`): `threads.counts` for the caller, pushed again after each burst that moves it. */
export const threadsCountsWatch = defineOperation({
  id: 'threads.countsWatch',
  kind: 'subscription',
  exposure: ['ui'],
  description: '`threads.counts` for the caller, then again after each burst of changes that can move it, sent only when the counts moved. Read-only.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: ThreadCounts,
})
