// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { LoadDestinations, LoadPins, offered, PinsMessage, PinView, ProjectPinsNoDeps, Unpin } from '../src/ui/project-pins.ts'

/**
 * The project panel's pinned views (owner 2026-12-11): Files on every project, the links pinned to it (the project
 * dashboard's, by id), and a + that pins any view the plugins declare.
 */

const project = '/h/dev/notrecode'
const printers = { id: 'p1', title: 'Printers', icon: 'monitor', command: 'page.panel.open', input: { kind: 'printers.panel' } }
const destinations = [
  { kind: 'printers.panel', title: 'Printers', description: 'The printers on the LAN', icon: 'monitor', keywords: 'printers printers.panel' },
  { kind: 'backlog', title: 'Backlog', description: 'The work to do', icon: 'kanban', keywords: 'backlog kanban tasks' },
]

describe("the project panel's pins", () => {
  it.effect("reads the project's pins; Files browses the project's folder and a pin runs its page command", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPinsNoDeps, { project })
      s.resolve(LoadPins, PinsMessage.Loaded({ pins: [printers] }))
      assert.isTrue(s.model.pinnable)
      s.send(PinsMessage.PressedFiles()).emitted(IslandEvents.RunCommand({ command: 'toolscore.files.browse', input: { path: project } }))
      s.send(PinsMessage.Pressed({ command: printers.command, input: printers.input })).emitted(
        IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'printers.panel' } }),
      )
    }),
  )

  it.effect('without the project dashboard keeps Files and offers no pin', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPinsNoDeps, { project })
      s.resolve(LoadPins, PinsMessage.Unavailable())
      assert.isFalse(s.model.pinnable)
      assert.deepStrictEqual(s.model.pins, [])
      s.send(PinsMessage.PressedFiles()).emitted(IslandEvents.RunCommand({ command: 'toolscore.files.browse', input: { path: project } }))
    }),
  )

  it.effect('the + lists the views not pinned yet, and a pick pins it to this project and reads the pins again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPinsNoDeps, { project })
      s.resolve(LoadPins, PinsMessage.Loaded({ pins: [printers] }))
      // The filter field takes the focus as the picker opens.
      s.send(PinsMessage.OpenedPicker({ open: true })).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDestinations, PinsMessage.LoadedDestinations({ destinations }))
      assert.deepStrictEqual(
        offered(s.model).map(destination => destination.kind),
        ['backlog'],
        'a pinned view is not offered twice',
      )
      s.send(PinsMessage.TypedQuery({ value: 'nothing like it' }))
      assert.deepStrictEqual(offered(s.model), [])
      s.send(PinsMessage.Picked({ kind: 'backlog' })).expectExact(PinView.make({ project, kind: 'backlog' }))
      assert.isFalse(s.model.picker)
      s.resolve(PinView, PinsMessage.Changed()).expectExact(LoadPins.make({ project }))
      s.resolve(LoadPins, PinsMessage.Loaded({ pins: [printers, { ...printers, id: 'b1', title: 'Backlog', input: { kind: 'backlog' } }] }))
      assert.strictEqual(s.model.pins?.length, 2)
    }),
  )

  it.effect('an unpin names the project and the link, and a refusal says so under the pins', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPinsNoDeps, { project })
      s.resolve(LoadPins, PinsMessage.Loaded({ pins: [printers] }))
      s.send(PinsMessage.PressedUnpin({ link: 'p1' })).expectExact(Unpin.make({ project, link: 'p1' }))
      s.resolve(Unpin, PinsMessage.ChangeFailed({ message: 'The link was not unpinned (offline). Retry.' }))
      assert.strictEqual(s.model.notice, 'The link was not unpinned (offline). Retry.')
    }),
  )
})
