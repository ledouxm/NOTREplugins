// @vitest-environment happy-dom
import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { ListUrl } from '@notrecode/threads/list-url'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { ChannelMessage, ConfigureChannel, CountChannel } from '../src/ui/channel.ts'
import { ArchivedRowNoDeps } from '../src/ui/archived-row.ts'
import { ChannelHeadNoDeps } from '../src/ui/channel-head.ts'
import { archivedRow, channelHead, discordLayoutEntries } from '../src/ui-metadata.ts'

/**
 * A picked project's thread list read as Discord's channels (owner 2026-12-07): the head over the list
 * (`threads.list-head`) and the Archived row under it (`threads.list-foot`), both from this plugin, both off with it.
 */

const notrecode = '/h/dev/notrecode'
const counts = { all: 5, archived: 2, pinned: 0, done: 1, unread: 3, answered: 0, working: 1, attention: 0, sections: { 'needs-you': 0, pinned: 0, active: 1, failed: 0, idle: 3, done: 1 } }

describe('the Discord layout', () => {
  it('fills the rail, the head and the foot the shell and the list leave for it, from its prebuilt islands', () => {
    assert.deepStrictEqual(
      discordLayoutEntries.map(entry => (entry._tag === 'SlotItem' ? entry.slot : '')),
      ['shell.rail-projects', 'threads.list-head', 'threads.list-foot'],
    )
    assert.strictEqual(channelHead.source.path, 'ui/channel-head.js')
    assert.strictEqual(archivedRow.source.path, 'ui/archived-row.js')
  })

  it.effect('every project draws no head and reads no counts', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ChannelHeadNoDeps, {})
      // The list's tab keeps its own title on every project.
      s.resolve(ConfigureChannel, ChannelMessage.Configured({ project: '' })).emitted(IslandEvents.TitleChanged({ title: '' }))
      assert.strictEqual(s.model.project, '')
      assert.isNull(s.model.counts)
      // A change anywhere reads nothing either: there is no project to count.
      s.send(ChannelMessage.Changed())
      assert.isNull(s.model.counts)
    }),
  )

  it.effect("a picked project's head counts its threads, and a chip picks the list's preset", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ChannelHeadNoDeps, {})
      // The list's tab reads the project's name: the Threads panel is the project's own (owner 2026-12-11).
      s.resolve(ConfigureChannel, ChannelMessage.Configured({ project: notrecode }))
        .emitted(IslandEvents.TitleChanged({ title: 'notrecode' }))
        .expectExact(CountChannel.make({ project: notrecode }))
      s.resolve(CountChannel, ChannelMessage.Counted({ counts }))
      assert.deepStrictEqual(s.model.counts, counts)
      s.send(ChannelMessage.Chose({ filter: 'unread' }))
      assert.strictEqual(s.model.filter, 'unread')
      assert.strictEqual(ListUrl.read().filter, 'unread', 'the list reads the same address')
      // The list's own popover, or Back, moves the chip.
      s.send(ChannelMessage.Followed({ filter: 'done' }))
      assert.strictEqual(s.model.filter, 'done')
    }),
  )

  it.effect("the head's × shows every project again, and its + starts a thread in the project", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ChannelHeadNoDeps, {})
      // The list's tab reads the project's name: the Threads panel is the project's own (owner 2026-12-11).
      s.resolve(ConfigureChannel, ChannelMessage.Configured({ project: notrecode }))
        .emitted(IslandEvents.TitleChanged({ title: 'notrecode' }))
        .expectExact(CountChannel.make({ project: notrecode }))
      s.resolve(CountChannel, ChannelMessage.Counted({ counts }))
      ListUrl.pick({ project: notrecode })
      s.send(ChannelMessage.Cleared())
      assert.strictEqual(ListUrl.read().project, '')
      s.send(ChannelMessage.StartedThread()).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { project: notrecode } }))
    }),
  )

  it.effect('the Archived row opens the archived threads and leads back from them', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ArchivedRowNoDeps, {})
      s.resolve(ConfigureChannel, ChannelMessage.Configured({ project: notrecode })).expectExact(CountChannel.make({ project: notrecode }))
      s.resolve(CountChannel, ChannelMessage.Counted({ counts }))
      s.send(ChannelMessage.Chose({ filter: 'archived' }))
      assert.strictEqual(ListUrl.read().filter, 'archived')
      s.send(ChannelMessage.Chose({ filter: 'all' }))
      assert.strictEqual(ListUrl.read().filter, 'all')
    }),
  )
})
