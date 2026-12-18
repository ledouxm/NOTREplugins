// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { Dashboard } from '../src/contracts.ts'
import { AddLink, Customize, DashboardMessage, LoadDashboard, LoadDestinations, ProjectDashboardNoDeps, RemoveLink } from '../src/ui/dashboard.ts'

/**
 * The dashboard drawn from data: a thread in no folder draws nothing, a pinned link opens its view through the page's
 * command, + lists the views not pinned yet and a press pins one (two clicks), × unpins, and Customize's dialog starts
 * a thread with the words typed, then offers to open it.
 */

const project = '/home/me/dev/atelier'
const printer = { id: 'l1', title: 'Printer', icon: 'monitor', command: 'page.panel.open', input: { kind: 'printers.panel' }, createdAt: 1 }
const withLinks = (links: Dashboard['links']): Dashboard => ({ project, name: 'atelier', links })
const destinations = [
  { kind: 'backlog.board', title: 'Backlog', description: 'The board.', icon: 'kanban', keywords: 'backlog board kanban' },
  { kind: 'printers.panel', title: 'Printer', description: 'A 3D printer.', icon: 'monitor', keywords: 'printer 3d bambu' },
]

describe('the project dashboard', () => {
  it.effect('draws nothing for a thread in no folder', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectDashboardNoDeps, {})
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: { project: null, name: '', links: [] } }))
      s.expect(Locator.attr('data-dashboard', 'none')).toExist()
      s.expect(Locator.attr('data-dashboard', 'block')).toBeAbsent()
    }),
  )

  it.effect('opens a pinned link through its page command, and unpins it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectDashboardNoDeps, {})
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([printer]) }))
      s.expect(Locator.attr('data-dashboard-link', 'l1')).toHaveText(/Printer/u)
      s.click(Locator.text('Printer'))
      s.emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'printers.panel' } }))
      s.click(Locator.attr('aria-label', 'Unpin Printer'))
      s.expectHas(RemoveLink.make({ link: 'l1' }))
      s.resolve(RemoveLink, DashboardMessage.Changed())
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([]) }))
      s.expect(Locator.attr('data-dashboard-link', 'l1')).toBeAbsent()
    }),
  )

  it.effect('pins a view in two clicks: + lists the views not pinned yet, a press pins one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectDashboardNoDeps, {})
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([printer]) }))
      s.click(Locator.attr('data-dashboard', 'add'))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expectHas(LoadDestinations.make())
      s.resolve(LoadDestinations, DashboardMessage.LoadedDestinations({ destinations }))
      s.expect(Locator.attr('data-dashboard-destination', 'printers.panel')).toBeAbsent()
      s.click(Locator.attr('data-dashboard-destination', 'backlog.board'))
      s.expectHas(AddLink.make({ kind: 'backlog.board' }))
      s.expect(Locator.attr('data-dashboard', 'picker')).toBeAbsent()
      s.resolve(AddLink, DashboardMessage.Changed())
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([printer, { ...printer, id: 'l2', title: 'Backlog' }]) }))
      s.expect(Locator.attr('data-dashboard-link', 'l2')).toHaveText(/Backlog/u)
    }),
  )

  it.effect('filters the views by the words typed, and says when none matches', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectDashboardNoDeps, {})
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([]) }))
      s.click(Locator.attr('data-dashboard', 'add'))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDestinations, DashboardMessage.LoadedDestinations({ destinations }))
      s.type(Locator.attr('data-dashboard', 'picker-field'), 'bambu')
      s.expect(Locator.attr('data-dashboard-destination', 'printers.panel')).toExist()
      s.expect(Locator.attr('data-dashboard-destination', 'backlog.board')).toBeAbsent()
      s.type(Locator.attr('data-dashboard', 'picker-field'), 'zzz')
      s.expect(Locator.text('No view matches. Try another word.')).toExist()
    }),
  )

  it.effect('Customize starts a thread with the words typed in its dialog, then offers to open it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectDashboardNoDeps, {})
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([]) }))
      s.click(Locator.attr('data-dashboard', 'customize-open'))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-dashboard', 'customize')).toExist()
      s.type(Locator.attr('data-dashboard', 'request'), 'Show the printers’ progress')
      s.click(Locator.attr('data-dashboard', 'start'))
      s.expectHas(Customize.make({ request: 'Show the printers’ progress' }))
      s.resolve(Customize, DashboardMessage.Started({ threadId: 't-9', title: 'Dashboard: Show the printers’ progress' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-dashboard', 'customize')).toBeAbsent()
      s.click(Locator.attr('data-dashboard', 'started'))
      s.emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't-9', newTab: true } }))
    }),
  )

  it.effect('keeps the words when the thread does not start, and says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectDashboardNoDeps, {})
      s.resolve(LoadDashboard, DashboardMessage.Loaded({ dashboard: withLinks([]) }))
      s.click(Locator.attr('data-dashboard', 'customize-open'))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.type(Locator.attr('data-dashboard', 'request'), 'Link the backlog')
      s.click(Locator.attr('data-dashboard', 'start'))
      s.resolve(Customize, DashboardMessage.StartFailed({ message: 'The thread did not start (offline). Your words are kept: retry.' }))
      s.expect(Locator.attr('data-dashboard', 'customize')).toExist()
      s.expect(Locator.attr('data-dashboard', 'request')).toHaveValue('Link the backlog')
      s.expect(Locator.text('The thread did not start (offline). Your words are kept: retry.')).toExist()
    }),
  )
})
