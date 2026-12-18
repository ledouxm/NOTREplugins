import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageTurns } from '@notrecode/web-plugin/page-sources'
import { threadsWatch } from '@notrecode/threads/contracts'
import { ThreadCounts, threadsCounts } from '@notrecode/threads/facts'
import { ListUrl, ThreadFilter } from '@notrecode/threads/list-url'
import { ThreadRow } from '@notrecode/threads/thread-list-helpers'
import { Duration, Effect, Schema, Stream } from 'effect'

/**
 * What the channel head and the Archived row share: the picked project's counts (`threads.counts`), read again when a
 * thread changes or a turn starts or ends, and the list's preset, followed through `ListUrl` as the list follows it.
 */

/** A project picked in the list (`p.threads.project`): a path. Every project (`''`) and No project draw no channels. */
export const isChannelProject = (project: string) => project.startsWith('/')

export const ChannelMessage = UiSchema.TaggedEnum({
  Configured: { project: Schema.String },
  Changed: {},
  Counted: { counts: Schema.NullOr(ThreadCounts) },
  Followed: { filter: ThreadFilter },
  Chose: { filter: ThreadFilter },
  Cleared: {},
  StartedThread: {},
  /** What a part of the view (the project's pins) asks the page for: passed on. */
  Asked: { event: IslandEvents },
})
export type ChannelMessage = typeof ChannelMessage.Type

const ChannelModel = Schema.Struct({
  /** The slot's project, `null` until the island read its params. */
  project: Schema.NullOr(Schema.String),
  filter: ThreadFilter,
  counts: Schema.NullOr(ThreadCounts),
})

/** The slot's project, as the list handed it over (`IslandParams.project`). */
export class ConfigureChannel extends Command.Service<ConfigureChannel>()('discord-layout/channel/Configure', { args: {}, success: ChannelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      return () => Effect.succeed(ChannelMessage.Configured({ project: params.project ?? '' }))
    }),
  )
}

/** The project's counts; a project the server cannot count shows none, never a zero it did not read. */
export class CountChannel extends Command.Service<CountChannel>()('discord-layout/channel/Count', {
  args: { project: Schema.String },
  success: ChannelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ project }) =>
          client.invoke(threadsCounts, { project }).pipe(
            Effect.map(counts => ChannelMessage.Counted({ counts })),
            Effect.orElseSucceed(() => ChannelMessage.Counted({ counts: null })),
          ),
    ),
  )
}

/** A thread made, moved or archived anywhere, or a turn starting or ending: the counts may have changed. */
const countChanges = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, {})))).pipe(
  Stream.filter(event => event._tag !== 'Snapshot'),
  Stream.map(() => undefined),
  Stream.merge(
    pageTurns.steps.pipe(
      Stream.map(step => `${step.threadId}:${step.state ?? ''}`),
      Stream.changes,
      Stream.map(() => undefined),
    ),
  ),
  // A burst of steps (a turn's first ones, a batch archive) reads the counts once.
  Stream.debounce(Duration.millis(400)),
  Stream.map(() => ChannelMessage.Changed()),
  Stream.catchCause(() => Stream.empty),
)

/** The list's preset, picked here, in the list, or by Back and Forward. */
const filterChanges = ListUrl.changes.pipe(Stream.map(() => ChannelMessage.Followed({ filter: ListUrl.read().filter })))

const ChannelDef = Html.component({ name: 'DiscordChannel', model: ChannelModel, message: ChannelMessage, events: IslandEvents })

/**
 * One of the project's channel views (its head, its Archived row): the same state and messages, its own view. A pick
 * writes the list's address (`ListUrl.pick`), and the list and every other view follow it.
 */
/** A channel view's drawing: the project, its preset and its counts. */
export type ChannelView = Parameters<typeof ChannelDef.make>[0]['view']

export const makeChannelView = (
  view: ChannelView,
  options: {
    /**
     * The view names the list's tab after the project (the head, owner 2026-12-11): the Threads panel reads as the
     * project's own panel, and gets its own title back on every project.
     */
    readonly namesTab?: boolean
  } = {},
) => {
  const noDeps = ChannelDef.make({
    init: $ => $.set({ project: null, filter: ListUrl.read().filter, counts: null }).run(ConfigureChannel.make()),
    subscriptions: () => [Subscription.make('changes', countChanges), Subscription.make('url', filterChanges)],
    update: {
      Configured: ($, { project }) => {
        const evolved = $.evolve({ project })
        const title = isChannelProject(project) ? ThreadRow.projectLabel(project) : ''
        const next = options.namesTab === true ? evolved.emit(IslandEvents.TitleChanged({ title })) : evolved
        return isChannelProject(project) ? next.run(CountChannel.make({ project })) : next
      },
      Changed: $ => ($.model.project !== null && isChannelProject($.model.project) ? $.run(CountChannel.make({ project: $.model.project })) : $),
      Counted: ($, { counts }) => $.evolve({ counts }),
      Followed: ($, { filter }) => $.evolve({ filter }),
      Chose: ($, { filter }) => {
        ListUrl.pick({ filter })
        return $.evolve({ filter })
      },
      Cleared: $ => {
        ListUrl.pick({ project: '' })
        return $
      },
      StartedThread: $ => $.emit(IslandEvents.RunCommand({ command: 'thread.new', input: { project: $.model.project ?? '' } })),
      Asked: ($, { event }) => $.emit(event),
    },
    view,
  })
  return {
    noDeps,
    /** Each list keeps its own state (`local`): two thread lists never share a head. */
    component: noDeps.pipe(Component.provide([ConfigureChannel.layer, CountChannel.layer], { local: true })),
  }
}
