import { Story } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Configure, LoadProjects, MoveProject, movedProjects, openingProject, tileMarks, ProjectRailMessage, ProjectRailNoDeps } from '../src/ui/project-rail.ts'
import { ThreadRow } from '@notrecode/threads/thread-list-helpers'
import { projectRail } from '../src/ui-metadata.ts'
import { initialsOf } from '../src/ui/initials.ts'

/**
 * The project rail as data (`discord-layout`'s `ui/project-rail.ts`, owner 2026-12-07): Discord's server column under the left rail's +.
 * The scratch-instance captures in `apps/web/artifacts/project-rail-*.png` show it drawn.
 */

const notrecode = { path: '/h/dev/notrecode', name: 'notrecode', position: null }
const petitPort = { path: '/h/dev/petit-port', name: 'petit-port', position: null }
const rangement = { path: '/h/dev/rangement', name: 'rangement', position: null }

describe('the project rail', () => {
  it('fills the shell slot under the rail’s +', () => {
    assert.strictEqual(projectRail.slot, 'shell.rail-projects')
    assert.strictEqual(projectRail.source.path, 'ui/project-rail.js')
  })

  it('wears the pill while a turn runs and the red badge for the replies not read yet', () => {
    assert.deepStrictEqual(tileMarks({ working: 2, answered: 0 }, false), { pill: 'working', badge: 0 })
    assert.deepStrictEqual(tileMarks({ working: 0, answered: 3 }, false), { pill: 'hover', badge: 3 }, 'a finished, unread thread: no pill, a badge')
    assert.deepStrictEqual(tileMarks({ working: 1, answered: 1 }, true), { pill: 'current', badge: 1 }, 'the chosen project keeps its tall pill')
    assert.deepStrictEqual(tileMarks(undefined, false), { pill: 'hover', badge: 0 }, 'a project not counted wears nothing')
  })

  it('opens on the project picked last on this device while it is known, else the first; Home when Home was picked last', () => {
    const projects = [notrecode, petitPort]
    assert.strictEqual(openingProject(null, projects), notrecode.path, 'nothing picked yet: the first project')
    assert.strictEqual(openingProject(petitPort.path, projects), petitPort.path)
    assert.strictEqual(openingProject(rangement.path, projects), notrecode.path, 'a project since removed: the first')
    assert.strictEqual(openingProject('', projects), '', 'Home picked last stays Home')
    assert.strictEqual(openingProject(null, []), '', 'no project: Home')
  })

  it.effect('draws nothing until the projects are read, then marks the running and unread ones', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      assert.isFalse(s.model.loaded, 'no tile before the first read: a tile never appears and then moves')
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort] }))
      assert.isTrue(s.model.loaded)
      // A page whose address names no project opens on one (owner 2026-12-11): the first, nothing picked on this device yet.
      assert.strictEqual(s.model.current, notrecode.path, "the first project's panel, not every thread")
      // Each tile's counts come as the server pushes them (`threads.countsWatch`), one watch per tile.
      s.send(ProjectRailMessage.Counted({ project: notrecode.path, marks: { working: 1, answered: 2 } }))
      s.send(ProjectRailMessage.Counted({ project: petitPort.path, marks: { working: 0, answered: 0 } }))
      assert.deepStrictEqual(s.model.marks[notrecode.path], { working: 1, answered: 2 })
      s.send(ProjectRailMessage.Counted({ project: notrecode.path, marks: { working: 0, answered: 3 } }))
      assert.deepStrictEqual(s.model.marks[notrecode.path], { working: 0, answered: 3 }, 'a newer push replaces the marks')
      // A project the server cannot count wears no mark, never a zero it did not read.
      s.send(ProjectRailMessage.Counted({ project: petitPort.path, marks: null }))
      assert.isUndefined(s.model.marks[petitPort.path])
      // A thread changed: the projects are read again (a new thread may name a new folder); the marks stay.
      s.send(ProjectRailMessage.Changed())
        .expectExact(LoadProjects.make())
        .resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort] }))
      assert.deepStrictEqual(s.model.marks[notrecode.path], { working: 0, answered: 3 })
    }),
  )

  it.effect('a pick narrows the list to that project and shows the list; Home shows every project again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort] }))
      s.send(ProjectRailMessage.Picked({ project: notrecode.path })).emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      assert.strictEqual(s.model.current, notrecode.path)
      s.send(ProjectRailMessage.Picked({ project: '' })).emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      assert.strictEqual(s.model.current, '')
    }),
  )

  it.effect('a folder added from the rail is read and picked at once, as Discord opens the server it made', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode] }))
      s.send(ProjectRailMessage.Added({ path: petitPort.path }))
        .expectExact(LoadProjects.make())
        .emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      assert.strictEqual(s.model.current, petitPort.path)
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort] }))
      assert.strictEqual(s.model.projects.length, 2)
    }),
  )

  it.effect('follows a project the list picked; the list’s No project reads as Home here', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: false }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort] }))
      s.send(ProjectRailMessage.Followed({ project: petitPort.path }))
      assert.strictEqual(s.model.current, petitPort.path)
      s.send(ProjectRailMessage.Followed({ project: 'none' }))
      assert.strictEqual(s.model.current, '')
    }),
  )

  it.effect('a tile dropped on another’s top half goes before it, on its bottom half after it; shown at once, then written', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort, rangement] }))
      const order = () => s.model.projects.map(project => project.name)
      // The server wrote it: the rail reads the order again.
      const written = () => {
        s.resolve(MoveProject, ProjectRailMessage.Changed())
        s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: s.model.projects }))
      }

      s.send(ProjectRailMessage.Hovered({ onto: notrecode.path, half: 'before' }))
      assert.deepStrictEqual(s.model.over, { onto: notrecode.path, half: 'before' }, 'the insertion line')
      s.send(ProjectRailMessage.Dropped({ path: rangement.path, onto: notrecode.path, half: 'before' })).expectExact(
        MoveProject.make({ path: rangement.path, before: notrecode.path }),
      )
      assert.deepStrictEqual(order(), ['rangement', 'notrecode', 'petit-port'])
      assert.isNull(s.model.over)
      written()

      s.send(ProjectRailMessage.Dropped({ path: rangement.path, onto: petitPort.path, half: 'after' })).expectExact(
        MoveProject.make({ path: rangement.path, before: null }),
      )
      assert.deepStrictEqual(order(), ['notrecode', 'petit-port', 'rangement'], 'after the last one: last')
      written()

      // Dropped where it already is: nothing is written.
      s.send(ProjectRailMessage.Dropped({ path: notrecode.path, onto: petitPort.path, half: 'before' }))
      assert.deepStrictEqual(order(), ['notrecode', 'petit-port', 'rangement'])
    }),
  )

  it.effect('Alt+↑/↓ moves the focused tile one place, and stops at the ends', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [notrecode, petitPort, rangement] }))
      s.send(ProjectRailMessage.Nudged({ path: notrecode.path, step: 1 })).expectExact(MoveProject.make({ path: notrecode.path, before: rangement.path }))
      assert.deepStrictEqual(
        s.model.projects.map(project => project.name),
        ['petit-port', 'notrecode', 'rangement'],
      )
      s.resolve(MoveProject, ProjectRailMessage.Changed())
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: s.model.projects }))
      s.send(ProjectRailMessage.Nudged({ path: rangement.path, step: 1 }))
      assert.deepStrictEqual(
        s.model.projects.map(project => project.name),
        ['petit-port', 'notrecode', 'rangement'],
        'the last one goes no further',
      )
    }),
  )

  it('movedProjects matches what projects.move writes', () => {
    const names = (path: string, before: string | null) => movedProjects([notrecode, petitPort, rangement], path, before).map(project => project.name)
    assert.deepStrictEqual(names(rangement.path, notrecode.path), ['rangement', 'notrecode', 'petit-port'])
    assert.deepStrictEqual(names(notrecode.path, null), ['petit-port', 'rangement', 'notrecode'])
    assert.deepStrictEqual(names(notrecode.path, notrecode.path), ['notrecode', 'petit-port', 'rangement'])
  })

  it('a tile wears the project’s initials and the same tone as its rows', () => {
    assert.strictEqual(initialsOf('petit-port'), 'PP')
    assert.strictEqual(initialsOf('notrecode'), 'NO')
    assert.strictEqual(initialsOf('ggwp.cards'), 'GC')
    assert.strictEqual(initialsOf(''), '?')
    assert.strictEqual(ThreadRow.toneOf('notrecode'), ThreadRow.toneOf('notrecode'))
    assert.include([0, 1, 2], ThreadRow.toneOf('rangement'))
  })
})
