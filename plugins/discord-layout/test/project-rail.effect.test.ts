import { Story } from '@effect/ui/testing'
import { IslandEvents } from '@maocode/web-plugin'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Configure, LoadProjects, MoveProject, movedProjects, openingProject, tileMarks, ProjectRailMessage, ProjectRailNoDeps } from '../src/ui/project-rail.ts'
import { ThreadRow } from '@maocode/threads/thread-list-helpers'
import { projectRail } from '../src/ui-metadata.ts'

/**
 * The project rail as data (`discord-layout`'s `ui/project-rail.ts`, owner 2026-12-07): Discord's server column under the left rail's +.
 * The scratch-instance captures in `apps/web/artifacts/project-rail-*.png` show it drawn.
 */

const maocode = { path: '/h/dev/maocode', name: 'maocode', position: null }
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
    const projects = [maocode, petitPort]
    assert.strictEqual(openingProject(null, projects), maocode.path, 'nothing picked yet: the first project')
    assert.strictEqual(openingProject(petitPort.path, projects), petitPort.path)
    assert.strictEqual(openingProject(rangement.path, projects), maocode.path, 'a project since removed: the first')
    assert.strictEqual(openingProject('', projects), '', 'Home picked last stays Home')
    assert.strictEqual(openingProject(null, []), '', 'no project: Home')
  })

  it.effect('draws nothing until the projects are read, then marks the running and unread ones', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      assert.isFalse(s.model.loaded, 'no tile before the first read: a tile never appears and then moves')
      s.resolve(
        LoadProjects,
        ProjectRailMessage.Loaded({
          projects: [maocode, petitPort],
          marks: { [maocode.path]: { working: 1, answered: 2 }, [petitPort.path]: { working: 0, answered: 0 } },
        }),
      )
      assert.isTrue(s.model.loaded)
      assert.deepStrictEqual(s.model.marks[maocode.path], { working: 1, answered: 2 })
      // A page whose address names no project opens on one (owner 2026-12-11): the first, nothing picked on this device yet.
      assert.strictEqual(s.model.current, maocode.path, "the first project's panel, not every thread")
      // A thread changed or a turn moved: the marks are read again.
      s.send(ProjectRailMessage.Changed())
        .expectExact(LoadProjects.make())
        .resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode, petitPort], marks: {} }))
    }),
  )

  it.effect('a pick narrows the list to that project and shows the list; Home shows every project again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode, petitPort], marks: {} }))
      s.send(ProjectRailMessage.Picked({ project: maocode.path })).emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      assert.strictEqual(s.model.current, maocode.path)
      s.send(ProjectRailMessage.Picked({ project: '' })).emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      assert.strictEqual(s.model.current, '')
    }),
  )

  it.effect('a folder added from the rail is read and picked at once, as Discord opens the server it made', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode], marks: {} }))
      s.send(ProjectRailMessage.Added({ path: petitPort.path }))
        .expectExact(LoadProjects.make())
        .emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      assert.strictEqual(s.model.current, petitPort.path)
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode, petitPort], marks: {} }))
      assert.strictEqual(s.model.projects.length, 2)
    }),
  )

  it.effect('follows a project the list picked; the list’s No project reads as Home here', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: false }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode, petitPort], marks: {} }))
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
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode, petitPort, rangement], marks: {} }))
      const order = () => s.model.projects.map(project => project.name)
      // The server wrote it: the rail reads the order again.
      const written = () => {
        s.resolve(MoveProject, ProjectRailMessage.Changed())
        s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: s.model.projects, marks: {} }))
      }

      s.send(ProjectRailMessage.Hovered({ onto: maocode.path, half: 'before' }))
      assert.deepStrictEqual(s.model.over, { onto: maocode.path, half: 'before' }, 'the insertion line')
      s.send(ProjectRailMessage.Dropped({ path: rangement.path, onto: maocode.path, half: 'before' })).expectExact(
        MoveProject.make({ path: rangement.path, before: maocode.path }),
      )
      assert.deepStrictEqual(order(), ['rangement', 'maocode', 'petit-port'])
      assert.isNull(s.model.over)
      written()

      s.send(ProjectRailMessage.Dropped({ path: rangement.path, onto: petitPort.path, half: 'after' })).expectExact(
        MoveProject.make({ path: rangement.path, before: null }),
      )
      assert.deepStrictEqual(order(), ['maocode', 'petit-port', 'rangement'], 'after the last one: last')
      written()

      // Dropped where it already is: nothing is written.
      s.send(ProjectRailMessage.Dropped({ path: maocode.path, onto: petitPort.path, half: 'before' }))
      assert.deepStrictEqual(order(), ['maocode', 'petit-port', 'rangement'])
    }),
  )

  it.effect('Alt+↑/↓ moves the focused tile one place, and stops at the ends', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectRailNoDeps, {})
      s.resolve(Configure, ProjectRailMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: [maocode, petitPort, rangement], marks: {} }))
      s.send(ProjectRailMessage.Nudged({ path: maocode.path, step: 1 })).expectExact(MoveProject.make({ path: maocode.path, before: rangement.path }))
      assert.deepStrictEqual(
        s.model.projects.map(project => project.name),
        ['petit-port', 'maocode', 'rangement'],
      )
      s.resolve(MoveProject, ProjectRailMessage.Changed())
      s.resolve(LoadProjects, ProjectRailMessage.Loaded({ projects: s.model.projects, marks: {} }))
      s.send(ProjectRailMessage.Nudged({ path: rangement.path, step: 1 }))
      assert.deepStrictEqual(
        s.model.projects.map(project => project.name),
        ['petit-port', 'maocode', 'rangement'],
        'the last one goes no further',
      )
    }),
  )

  it('movedProjects matches what projects.move writes', () => {
    const names = (path: string, before: string | null) => movedProjects([maocode, petitPort, rangement], path, before).map(project => project.name)
    assert.deepStrictEqual(names(rangement.path, maocode.path), ['rangement', 'maocode', 'petit-port'])
    assert.deepStrictEqual(names(maocode.path, null), ['petit-port', 'rangement', 'maocode'])
    assert.deepStrictEqual(names(maocode.path, maocode.path), ['maocode', 'petit-port', 'rangement'])
  })

  it('a tile wears the project’s initials and the same tone as its rows', () => {
    assert.strictEqual(ThreadRow.initialsOf('petit-port'), 'PP')
    assert.strictEqual(ThreadRow.initialsOf('maocode'), 'MA')
    assert.strictEqual(ThreadRow.initialsOf('ggwp.cards'), 'GC')
    assert.strictEqual(ThreadRow.initialsOf(''), '?')
    assert.strictEqual(ThreadRow.toneOf('maocode'), ThreadRow.toneOf('maocode'))
    assert.include([0, 1, 2], ThreadRow.toneOf('rangement'))
  })
})
