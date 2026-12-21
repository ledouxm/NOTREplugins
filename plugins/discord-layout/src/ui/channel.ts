import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ThreadCounts } from '@notrecode/threads/facts'
import { ListUrl } from '@notrecode/threads/list-url'
import { ThreadRow } from '@notrecode/threads/thread-list-helpers'
import { Effect, Schema, Stream } from 'effect'
import { threadsCountsWatch } from './list-scope.ts'

/**
 * What the channel head and the Archived row share: the picked project's counts, pushed by the server after each burst
 * of changes that moves them (`threads.countsWatch`), and the list's preset, followed through `ListUrl` as the list
 * follows it.
 */

/** A project picked in the list (`p.threads.project`): a path. Every project (`''`) and No project draw no channels. */
export const isChannelProject = (project: string) => project.startsWith('/')

export const ChannelMessage = UiSchema.TaggedEnum({
  Configured: { project: Schema.String },
  Counted: { counts: Schema.NullOr(ThreadCounts) },
  /** The list's Show states as its address holds them (`p.threads.filter`, `|`-separated, `''` for every unarchived thread). */
  Followed: { filter: Schema.String },
  Chose: { filter: Schema.String },
  Cleared: {},
  StartedThread: {},
  /** What a part of the view (the project's pins) asks the page for: passed on. */
  Asked: { event: IslandEvents },
})
export type ChannelMessage = typeof ChannelMessage.Type

const ChannelModel = Schema.Struct({
  /** The slot's project, `null` until the island read its params. */
  project: Schema.NullOr(Schema.String),
  filter: Schema.String,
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

/**
 * The project's counts as the server pushes them (`threads.countsWatch`, shared with the list and the rail when they
 * ask the same); a project the server cannot count shows none, never a zero it did not read.
 */
export const watchChannelCounts = (project: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsCountsWatch, { project })))).pipe(
    Stream.map(counts => ChannelMessage.Counted({ counts })),
    Stream.catchCause(() => Stream.make(ChannelMessage.Counted({ counts: null }))),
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
    subscriptions: $ => [
      Subscription.make('url', filterChanges),
      // Every project (`''`) and No project draw no channels: nothing to count.
      ...($.model.project !== null && isChannelProject($.model.project) ? [Subscription.make('counts', $.model.project, watchChannelCounts)] : []),
    ],
    update: {
      Configured: ($, { project }) => {
        // Another project's counts are not this one's: none until its watch answers.
        const evolved = $.evolve({ project, counts: project === $.model.project ? $.model.counts : null })
        const title = isChannelProject(project) ? ThreadRow.projectLabel(project) : ''
        return options.namesTab === true ? evolved.emit(IslandEvents.TitleChanged({ title })) : evolved
      },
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
    component: noDeps.pipe(Component.provide([ConfigureChannel.layer], { local: true })),
  }
}
