import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Clock, Effect, Option, Schema } from 'effect'
import {
  type Dashboard,
  type DashboardDestination,
  DashboardRefused,
  maxLinks,
  projectDashboardAddLink,
  projectDashboardCustomize,
  projectDashboardDestinations,
  projectDashboardGet,
  projectDashboardRemoveLink,
} from './contracts.ts'
import { exposures } from './exposures.ts'
import { makeStore, migrations } from './store.ts'
import { dashboardItem, pinCommand } from './ui-metadata.ts'

export interface ProjectDashboardPluginOptions {
  /** Mark the operations exposed with `exposeTools` (needs the mcp plugin). Default true. */
  readonly expose?: boolean
  /** The plugin's folder, whose built `ui/` (the dashboard island) it serves through `ui.module`; tests leave it out. */
  readonly uiRoot?: string | undefined
}

const ThreadProject = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const CreatedThread = Schema.Struct({ id: Schema.String })
const StartedRun = Schema.Struct({ runId: Schema.String })
const decodeContribution = Schema.decodeUnknownOption(UiContribution)

const refused = (reason: DashboardRefused['reason'], message: string, hint: string) => new DashboardRefused({ reason, message, hint })

/** The folder's own name, as the thread list heads the project. */
const nameOf = (project: string) =>
  project
    .replace(/[\\/]+$/u, '')
    .split(/[\\/]/u)
    .pop() ?? project

/** The ask the Customize thread starts with: the person's words, then what the dashboard is made of and where to change it. */
const customizePrompt = (input: { readonly project: string; readonly request: string; readonly links: ReadonlyArray<{ readonly title: string }> }) =>
  [
    `Customize the dashboard of the project ${input.project}: the block at the top of the right-hand context column beside each of its threads in the notrecode web app.`,
    '',
    `What I want: ${input.request}`,
    '',
    `It has ${input.links.length === 0 ? 'no quick link yet' : `these quick links: ${input.links.map(link => link.title).join(', ')}`}.`,
    'Quick links are data: read them with `projectDashboard.get`, list what a link can open with `projectDashboard.destinations`, pin one with `projectDashboard.addLink` (a view by `kind`, or a page command by `command` and `input`) and unpin one with `projectDashboard.removeLink`.',
    'Anything else the column should show is a `ContextCard` a plugin contributes (`packages/runtime-contracts/src/context-cards.ts`): a query, its summary, rows and actions, as data. Change the code only when links cannot do it, and say what you changed.',
  ].join('\n')

/**
 * A project's dashboard (owner 2026-12-07): quick links pinned per project folder, drawn at the top of the thread's
 * context column by `ui/dashboard.ts`, and the Customize thread that changes it. It reads threads, views and runs only
 * through operations by id, so it depends on none of their plugins.
 */
export const projectDashboardPlugin = (options: ProjectDashboardPluginOptions = {}) =>
  definePlugin({
    id: 'project-dashboard',
    version: '0.1.0',
    operations: [projectDashboardGet, projectDashboardDestinations, projectDashboardAddLink, projectDashboardRemoveLink, projectDashboardCustomize],
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'project-dashboard', migrations })
      const store = yield* makeStore

      /** The folder of a thread; `null` for one that runs in none. */
      const projectOfThread = (thread: string) =>
        Effect.flatMap(Kernel, kernel => kernel.invokeEncoded('threads.get', { thread })).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ThreadProject)),
          Effect.map(found => found.project),
          Effect.mapError(() =>
            refused('no-project', `no thread ${thread} could be read`, 'List the threads with `notre threads list` and pass one of their ids.'),
          ),
        )

      const projectOf = (where: { readonly thread?: string | undefined; readonly project?: string | undefined }) => {
        if (where.project !== undefined) return Effect.succeed<string | null>(where.project)
        if (where.thread !== undefined && where.thread !== '') return projectOfThread(where.thread)
        return Effect.fail(refused('invalid', 'no project named', 'Pass `project` (a folder from `notre projects list`) or `thread` (one of its threads).'))
      }

      const requiredProject = (where: { readonly thread?: string | undefined; readonly project?: string | undefined }) =>
        Effect.flatMap(projectOf(where), project =>
          project === null
            ? Effect.fail(
                refused(
                  'no-project',
                  'this thread runs in no folder, so it belongs to no project',
                  'Give the thread a folder (`notre threads set-project`), or name the project with `project`.',
                ),
              )
            : Effect.succeed(project),
        )

      const destinations = Effect.flatMap(Kernel, kernel => kernel.invokeEncoded('ui.contributions', {})).pipe(
        Effect.map((entries): ReadonlyArray<DashboardDestination> => {
          const listed = Array.isArray(entries) ? entries : []
          return listed
            .flatMap(entry => Option.toArray(decodeContribution(entry)))
            .flatMap(entry =>
              entry._tag === 'PanelKind' && (entry.needs ?? []).length === 0
                ? [
                    {
                      kind: entry.id,
                      title: entry.title,
                      description: entry.description ?? '',
                      icon: entry.icon ?? null,
                      keywords: [entry.title, entry.keywords ?? '', entry.plugin].join(' ').toLowerCase(),
                    },
                  ]
                : [],
            )
            .toSorted((left, right) => left.title.localeCompare(right.title))
        }),
        Effect.mapError(() =>
          refused('storage', 'the views the plugins declare could not be read', 'Run `notre doctor` to check the layout plugin, then retry.'),
        ),
      )

      const get = (where: { readonly thread?: string | undefined; readonly project?: string | undefined }) =>
        Effect.flatMap(projectOf(where), (project): Effect.Effect<Dashboard, DashboardRefused> =>
          project === null
            ? Effect.succeed({ project: null, name: '', links: [] })
            : Effect.map(store.links(project), links => ({ project, name: nameOf(project), links })),
        )

      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'project-dashboard', root: options.uiRoot })]
      return [
        ...ui,
        contribute(projectDashboardGet).impl({ name: 'sqlite', strength: 'default', run: get }),
        contribute(projectDashboardDestinations).impl({
          name: 'contributions',
          strength: 'default',
          run: () => Effect.map(destinations, listed => ({ destinations: listed })),
        }),
        contribute(projectDashboardAddLink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const project = yield* requiredProject(input)
              const target = yield* Effect.gen(function* () {
                if (input.kind !== undefined) {
                  const kind = input.kind
                  const known = (yield* destinations).find(destination => destination.kind === kind)
                  if (known === undefined)
                    return yield* refused(
                      'unknown-destination',
                      `no enabled plugin declares a view ${kind} that opens on its own`,
                      'List what a link can open with `notre dashboard destinations`, or turn the plugin on in Settings › Plugins.',
                    )
                  return {
                    title: input.title ?? known.title,
                    icon: input.icon ?? known.icon,
                    command: 'page.panel.open',
                    input: input.params === undefined ? { kind } : { kind, params: input.params },
                  }
                }
                if (input.command !== undefined) {
                  if (input.title === undefined)
                    return yield* refused('invalid', 'a link to a page command needs a title', 'Pass `title`: the words the link shows.')
                  return { title: input.title, icon: input.icon ?? null, command: input.command, input: input.input ?? {} }
                }
                return yield* refused(
                  'invalid',
                  'the link names nothing to open',
                  'Pass `kind` (a view from `notre dashboard destinations`) or `command` with its `input`.',
                )
              })
              const links = yield* store.links(project)
              // Pinning what is already pinned keeps the one there: two clicks on a picker row never make two links.
              const same = links.find(link => link.command === target.command && JSON.stringify(link.input) === JSON.stringify(target.input))
              if (same !== undefined) return same
              if (links.length >= maxLinks)
                return yield* refused(
                  'limit',
                  `this project already has ${maxLinks} links`,
                  'Unpin one first (`notre dashboard unpin`, or its × on the dashboard).',
                )
              const createdAt = yield* Clock.currentTimeMillis
              const id = globalThis.crypto.randomUUID().slice(0, 8)
              yield* store.insert({ project, id, ...target, createdAt })
              return { id, ...target, createdAt }
            }),
        }),
        contribute(projectDashboardRemoveLink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Effect.flatMap(requiredProject(input), project => Effect.map(store.remove(project, input.link), removed => ({ removed }))),
        }),
        contribute(projectDashboardCustomize).impl({
          name: 'thread',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const project = yield* requiredProject({ thread: input.thread })
              const links = yield* store.links(project)
              const kernel = yield* Kernel
              const words = input.request.replace(/\s+/gu, ' ')
              const title = `Dashboard: ${words.length > 48 ? `${words.slice(0, 47)}…` : words}`
              const failed = (step: string) => () =>
                refused(
                  'storage',
                  `the Customize thread could not ${step}`,
                  'Open the thread list to see what was created, then retry; `notre doctor` checks the agent.',
                )
              const created = yield* kernel
                .invokeEncoded('threads.create', { title, project })
                .pipe(Effect.flatMap(Schema.decodeUnknownEffect(CreatedThread)), Effect.mapError(failed('be created')))
              yield* kernel
                .invokeEncoded('messages.send', {
                  thread: created.id,
                  parts: [{ _tag: 'Text', text: customizePrompt({ project, request: input.request, links }) }],
                })
                .pipe(Effect.mapError(failed('take the ask')))
              const run = yield* kernel
                .invokeEncoded('agent.run', { threadId: created.id })
                .pipe(Effect.flatMap(Schema.decodeUnknownEffect(StartedRun)), Effect.mapError(failed('start its agent')))
              return { threadId: created.id, title, runId: run.runId }
            }),
        }),
        contributeUi({ plugin: 'project-dashboard', entries: [dashboardItem, pinCommand] }),
        ...(options.expose === false ? [] : [whenLoaded(exposeTools({ name: 'project-dashboard', entries: exposures }))]),
      ]
    }),
  })
