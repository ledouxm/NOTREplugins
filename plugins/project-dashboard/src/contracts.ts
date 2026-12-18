import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * A project's dashboard (owner 2026-12-07): the top of the context column beside any of the project's threads. Its
 * quick links are data, one row per link in this plugin's own table, keyed by the project's folder; anything richer is
 * a plugin's `ContextCard`, which the Customize thread may write.
 */

const JsonObject = Schema.Record(Schema.String, Schema.Json)

/** A page command id (`page.printers.open`, `page.panel.open`): what the shell runs when the link is pressed. */
const PageCommandId = Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/u)).annotate({
  description: 'A page command, as the palette runs it: `page.panel.open`, `page.printers.open`.',
})

const DashboardLink = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** An icon name the page knows (`monitor`, `kanban`); `null` draws the link glyph. */
  icon: Schema.NullOr(Schema.String),
  command: Schema.String,
  input: JsonObject,
  createdAt: Schema.Int,
})

export const Dashboard = Schema.Struct({
  /** The project's folder; `null` when the thread runs in none, so it has no dashboard. */
  project: Schema.NullOr(Schema.String),
  /** The folder's own name, what the dashboard is headed with. */
  name: Schema.String,
  links: Schema.Array(DashboardLink),
})
export type Dashboard = typeof Dashboard.Type

/** One thing a link may open: a view a plugin declares, opened as `page.panel.open { kind }` does. */
export const DashboardDestination = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  description: Schema.String,
  icon: Schema.NullOr(Schema.String),
  keywords: Schema.String,
})
export type DashboardDestination = typeof DashboardDestination.Type

export class DashboardRefused extends Schema.TaggedError<DashboardRefused>()('DashboardRefused', {
  reason: Schema.Literals(['no-project', 'unknown-link', 'unknown-destination', 'invalid', 'limit', 'storage']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Links one project keeps: a dashboard, not a bookmark manager. */
export const maxLinks = 24

const Where = {
  thread: Schema.optionalKey(
    Schema.String.annotate({ description: 'A thread of the project, as `notre threads list` prints it; its folder names the project.' }),
  ),
  project: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'The project folder, as `notre projects list` prints it.' })),
}

export const projectDashboardGet = defineOperation({
  id: 'projectDashboard.get',
  kind: 'query',
  description:
    "A project's dashboard, the block at the top of the context column beside its threads: its quick links in the order they were pinned. Name the project by `project` (its folder) or by one of its `thread`s; a thread with no folder has no dashboard (`project: null`). Read-only.",
  input: Schema.Struct(Where),
  output: Dashboard,
  error: DashboardRefused,
})

export const projectDashboardDestinations = defineOperation({
  id: 'projectDashboard.destinations',
  kind: 'query',
  description:
    'What a quick link can open: every view the enabled plugins declare that opens without a value of its own (the printers, the backlog, the activity…), with its words. `projectDashboard.addLink { kind }` pins one. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ destinations: Schema.Array(DashboardDestination) }),
  error: DashboardRefused,
})

export const projectDashboardAddLink = defineOperation({
  id: 'projectDashboard.addLink',
  kind: 'mutation',
  description:
    "Pin a quick link to a project's dashboard: a view by `kind` (from `projectDashboard.destinations`, with optional `params`), or any page command by `command` and `input`. `title` defaults to the view's. Runs only when the user asked.",
  input: Schema.Struct({
    ...Where,
    kind: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'A view to open, from `projectDashboard.destinations`.' })),
    params: Schema.optionalKey(JsonObject.annotate({ description: 'The params the view opens with (`{ "printerId": "x1c" }`).' })),
    command: Schema.optionalKey(PageCommandId),
    input: Schema.optionalKey(JsonObject.annotate({ description: "The page command's input." })),
    title: Schema.optionalKey(
      Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(60)).annotate({ description: "The words the link shows; default the view's title." }),
    ),
    icon: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(40)).annotate({ description: "An icon name the page knows (`monitor`, `kanban`); default the view's." }),
    ),
  }),
  output: DashboardLink,
  error: DashboardRefused,
})

export const projectDashboardRemoveLink = defineOperation({
  id: 'projectDashboard.removeLink',
  kind: 'mutation',
  description:
    "Unpin one quick link from a project's dashboard (its `link` id, from `projectDashboard.get`). What it opens is untouched; `projectDashboard.addLink` pins it again. Runs only when the user asked.",
  input: Schema.Struct({ ...Where, link: Schema.NonEmptyString.annotate({ description: 'The link id, as `notre dashboard show` prints it.' }) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: DashboardRefused,
})

export const projectDashboardCustomize = defineOperation({
  id: 'projectDashboard.customize',
  kind: 'mutation',
  description:
    "Start a thread in the project's folder that changes its dashboard as `request` asks: the thread gets the ask and how the dashboard is made (its links through `projectDashboard.*`, other blocks as a plugin's context card), and its agent starts at once. The thread on screen is untouched. Spends model tokens: runs only when the user asked.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'A thread of the project, as `notre threads list` prints it.' }),
    request: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000)).annotate({ description: 'What to change, in your words.' }),
  }),
  output: Schema.Struct({ threadId: Schema.String, title: Schema.String, runId: Schema.String }),
  error: DashboardRefused,
})
