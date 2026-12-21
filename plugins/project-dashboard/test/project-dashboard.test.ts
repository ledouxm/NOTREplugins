import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { UiContribution, uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Layer, Schema } from 'effect'
import {
  projectDashboardAddLink,
  projectDashboardCustomize,
  projectDashboardDestinations,
  projectDashboardGet,
  projectDashboardRemoveLink,
} from '../src/contracts.ts'
import { projectDashboardPlugin } from '../src/plugin.ts'
import { dashboardItem, pinCommand } from '../src/ui-metadata.ts'

/**
 * The dashboard end to end on a kernel over SQLite: a thread's folder names its project, a view is pinned by kind and
 * read back beside every thread of that folder, pinning it twice keeps one link, a thread in no folder has none, and
 * Customize starts a thread in the same folder with the ask and runs its agent. The threads and the agent loop are
 * the smallest real implementations of their operations, by id, as the plugin reaches them.
 */

const project = '/home/me/dev/atelier'

const threadsGet = defineOperation({
  id: 'threads.get',
  kind: 'query',
  description: 'test',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) }),
})
const threadsCreate = defineOperation({
  id: 'threads.create',
  kind: 'mutation',
  description: 'test',
  input: Schema.Struct({ title: Schema.String, project: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
})
const messagesSend = defineOperation({
  id: 'messages.send',
  kind: 'mutation',
  description: 'test',
  input: Schema.Struct({ thread: Schema.String, parts: Schema.Array(Schema.Struct({ _tag: Schema.Literal('Text'), text: Schema.String })) }),
  output: Schema.Struct({}),
})
const agentRun = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  description: 'test',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({ runId: Schema.String }),
})

const printersPanel = {
  _tag: 'PanelKind',
  plugin: 'printers',
  id: 'printers.panel',
  title: 'Printer',
  description: 'A 3D printer on the LAN.',
  icon: 'monitor',
  params: ['printerId'],
  keywords: 'printer 3d bambu',
  source: { _tag: 'Island', module: '@notrecode/printers/ui/panel' },
} satisfies UiContribution
const pluginPage = {
  _tag: 'PanelKind',
  plugin: 'plugin-manager',
  id: 'plugin-manager.page',
  title: 'Plugin',
  params: ['plugin'],
  needs: ['plugin'],
  source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/page' },
} satisfies UiContribution

interface Sent {
  readonly created: Array<typeof threadsCreate.input.Type>
  readonly messages: Array<typeof messagesSend.input.Type>
  readonly runs: Array<string>
}

const fixtures = (sent: Sent) =>
  definePlugin({
    id: 'fixtures',
    version: '1',
    operations: [threadsGet, threadsCreate, messagesSend, agentRun, uiContributions],
    setup: Effect.succeed([
      contribute(threadsGet).impl({
        name: 'test',
        run: ({ thread }) => Effect.succeed({ id: thread, project: thread === 'chat' ? null : thread === 'other' ? '/home/me/dev/other' : project }),
      }),
      contribute(threadsCreate).impl({
        name: 'test',
        run: input => Effect.sync(() => (sent.created.push(input), { id: `t-${sent.created.length}` })),
      }),
      contribute(messagesSend).impl({ name: 'test', run: input => Effect.sync(() => (sent.messages.push(input), {})) }),
      contribute(agentRun).impl({ name: 'test', run: ({ threadId }) => Effect.sync(() => (sent.runs.push(threadId), { runId: `run-${threadId}` })) }),
      contribute(uiContributions).impl({ name: 'test', run: () => Effect.succeed([printersPanel, pluginPage]) }),
    ]),
  })

const setup = Effect.gen(function* () {
  const sent: Sent = { created: [], messages: [], runs: [] }
  const kernel = yield* makeKernel([fixtures(sent), projectDashboardPlugin({ expose: false })])
  return { kernel, sent }
})

const environment = Layer.mergeAll(NodeServices.layer, SqliteClient.layer({ filename: ':memory:' }))
const live = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.scoped, Effect.provide(environment))

describe('project dashboard', () => {
  it.effect('pins a view by kind for the thread’s folder, and every thread of that folder reads it', () =>
    live(
      Effect.gen(function* () {
        const { kernel } = yield* setup
        assert.deepStrictEqual(yield* kernel.invoke(projectDashboardGet, { thread: 'a' }), { project, name: 'atelier', links: [] })
        const pinned = yield* kernel.invoke(projectDashboardAddLink, { thread: 'a', kind: 'printers.panel' })
        assert.deepInclude(pinned, { title: 'Printer', icon: 'monitor', command: 'page.panel.open', input: { kind: 'printers.panel' } })
        const again = yield* kernel.invoke(projectDashboardAddLink, { thread: 'b', kind: 'printers.panel' })
        assert.strictEqual(again.id, pinned.id, 'pinning what is pinned keeps the one link')
        const read = yield* kernel.invoke(projectDashboardGet, { project })
        assert.deepStrictEqual(
          read.links.map(link => link.title),
          ['Printer'],
        )
        assert.deepStrictEqual((yield* kernel.invoke(projectDashboardGet, { thread: 'other' })).links, [], 'another folder has its own dashboard')
        const removed = yield* kernel.invoke(projectDashboardRemoveLink, { thread: 'a', link: pinned.id })
        assert.isTrue(removed.removed)
        assert.isFalse((yield* kernel.invoke(projectDashboardRemoveLink, { thread: 'a', link: pinned.id })).removed)
        assert.deepStrictEqual((yield* kernel.invoke(projectDashboardGet, { project })).links, [])
      }),
    ),
  )

  it.effect('pins any page command with a title, in the order pinned', () =>
    live(
      Effect.gen(function* () {
        const { kernel } = yield* setup
        yield* kernel.invoke(projectDashboardAddLink, { project, command: 'page.printers.open', input: { printerId: 'x1c' }, title: 'X1C' })
        yield* kernel.invoke(projectDashboardAddLink, { project, kind: 'printers.panel', title: 'All printers' })
        const read = yield* kernel.invoke(projectDashboardGet, { project })
        assert.deepStrictEqual(
          read.links.map(link => [link.title, link.command, link.input]),
          [
            ['X1C', 'page.printers.open', { printerId: 'x1c' }],
            ['All printers', 'page.panel.open', { kind: 'printers.panel' }],
          ],
        )
        const untitled = yield* Effect.flip(kernel.invoke(projectDashboardAddLink, { project, command: 'page.printers.open' }))
        assert.include(JSON.stringify(untitled), 'needs a title')
      }),
    ),
  )

  it.effect('lists the views that open on their own, and refuses one no plugin declares with the command that lists them', () =>
    live(
      Effect.gen(function* () {
        const { kernel } = yield* setup
        const { destinations } = yield* kernel.invoke(projectDashboardDestinations, {})
        assert.deepStrictEqual(
          destinations.map(destination => destination.kind),
          ['printers.panel'],
          'a view that needs a value of its own is no link',
        )
        const unknown = yield* Effect.flip(kernel.invoke(projectDashboardAddLink, { project, kind: 'nope.panel' }))
        assert.include(JSON.stringify(unknown), 'notre dashboard destinations')
      }),
    ),
  )

  it.effect('a thread in no folder has no dashboard and pins nothing, saying how to give it one', () =>
    live(
      Effect.gen(function* () {
        const { kernel } = yield* setup
        assert.deepStrictEqual(yield* kernel.invoke(projectDashboardGet, { thread: 'chat' }), { project: null, name: '', links: [] })
        const refused = yield* Effect.flip(kernel.invoke(projectDashboardAddLink, { thread: 'chat', kind: 'printers.panel' }))
        assert.include(JSON.stringify(refused), 'no-project')
      }),
    ),
  )

  it.effect('Customize starts a thread in the same folder with the ask and the dashboard’s contract, and runs its agent', () =>
    live(
      Effect.gen(function* () {
        const { kernel, sent } = yield* setup
        yield* kernel.invoke(projectDashboardAddLink, { thread: 'a', kind: 'printers.panel' })
        const started = yield* kernel.invoke(projectDashboardCustomize, { thread: 'a', request: 'Show the printers’ progress' })
        assert.deepStrictEqual(started, { threadId: 't-1', title: 'Dashboard: Show the printers’ progress', runId: 'run-t-1' })
        assert.deepStrictEqual(sent.created, [{ title: 'Dashboard: Show the printers’ progress', project }])
        const text = sent.messages[0]?.parts[0]?.text ?? ''
        assert.include(text, 'What I want: Show the printers’ progress')
        assert.include(text, 'these quick links: Printer')
        assert.include(text, 'projectDashboard.addLink')
        assert.deepStrictEqual(sent.runs, ['t-1'])
      }),
    ),
  )

  it('declares its column item above the shell’s cards, and the palette’s pin rows from the views', () => {
    assert.deepInclude(dashboardItem, { slot: 'thread.context', before: ['core:context'] })
    assert.deepStrictEqual(pinCommand.rows.operation, 'projectDashboard.destinations')
    assert.deepStrictEqual(pinCommand.run, { _tag: 'Operation', operation: 'projectDashboard.addLink', input: { thread: '{threadId}', kind: '{input.kind}' } })
    assert.isTrue(Schema.is(UiContribution)(dashboardItem), 'the column item decodes as a contribution')
    assert.isTrue(Schema.is(UiContribution)(pinCommand), 'the pin command decodes as a contribution')
  })
})
