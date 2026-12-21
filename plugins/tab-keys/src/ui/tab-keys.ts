import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { Effect, Queue, Schema, Stream } from 'effect'
import { isReload, layoutStep, tabKeyOf, terminalKeeps } from '../keys.ts'

/**
 * A browser's tab keys on notrecode's tabs (`shell.overlays`, drawing nothing). In a browser tab Chrome keeps Ctrl+T,
 * Ctrl+W and Ctrl+Tab for its own tabs and the page never sees them; in the installed app's window it hands them to the
 * page, where they would otherwise open a browser window or close the app. There:
 *
 * - Ctrl+T opens a new tab in the focused tab's group (`page.tab.new`, as its strip's `+`);
 * - Ctrl+W closes the focused tab (`page.tab.close`); with none, it does nothing rather than close the window;
 * - Ctrl+Tab and Ctrl+Shift+Tab (Ctrl+PageDown and Ctrl+PageUp) step through the focused group's tabs.
 *
 * A terminal keeps Ctrl+T and Ctrl+W (the shell's transpose and delete-word), never ⌘T and ⌘W.
 *
 * And the window never closes unasked (owner 2026-12-21, after ⌘T then ⌘W closed the app): a press the page cannot see
 * (its focus in a panel's frame) or a ⌘Q still reaches Chrome, so the app asks before it leaves (`beforeunload`). A
 * reload the person asks for (⌘R, F5, the connection bar's Reload) leaves without asking.
 */

const TabKeysMessage = UiSchema.TaggedEnum({
  Listening: {},
  /** A page command to run: `tab.new` or `tab.close`. */
  Asked: { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) },
})
type TabKeysMessage = typeof TabKeysMessage.Type

/**
 * Read at each press, not once: Chrome moves an open tab into the app's window without a reload. Anything but `browser`
 * is the app (a full-screen window says `fullscreen`).
 */
const inInstalledApp = () => !globalThis.matchMedia('(display-mode: browser)').matches

const inTerminal = (target: EventTarget | null) => target instanceof Element && target.closest('.xterm') !== null

/** The focused tab's group, else the first strip's: where Ctrl+T opens its tab. */
const focusedGroup = (): string | undefined => {
  const strip = document.querySelector('[data-wb-tab][data-focused="true"]')?.closest('[data-wb-tabs]') ?? document.querySelector('[data-wb-tabs]')
  return strip?.getAttribute('data-wb-tabs') ?? undefined
}

/** How long a reload the person asked for lets the page leave without asking. */
const reloadGrace = 3_000

/** On the window and while capturing, so a field (the composer, an editor) cannot answer Ctrl+W before the tabs do. */
const presses = Stream.callback<TabKeysMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let reloadAskedAt = Number.NEGATIVE_INFINITY
      const onKey = (event: KeyboardEvent) => {
        if (!event.isTrusted || event.defaultPrevented || !inInstalledApp()) return
        if (isReload(event)) reloadAskedAt = Date.now()
        const key = tabKeyOf(event)
        if (key === undefined) return
        if (terminalKeeps(key, event) && inTerminal(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        if (key === 'next' || key === 'previous') {
          document.dispatchEvent(new KeyboardEvent('keydown', layoutStep(key)))
          return
        }
        if (key === 'close') {
          Queue.offerUnsafe(queue, TabKeysMessage.Asked({ command: 'tab.close', input: {} }))
          return
        }
        const group = focusedGroup()
        if (group !== undefined) Queue.offerUnsafe(queue, TabKeysMessage.Asked({ command: 'tab.new', input: { group } }))
      }
      const onClick = (event: MouseEvent) => {
        if (event.target instanceof Element && event.target.closest('[data-connection-retry]') !== null) reloadAskedAt = Date.now()
      }
      const onLeave = (event: BeforeUnloadEvent) => {
        if (!inInstalledApp() || Date.now() - reloadAskedAt < reloadGrace) return
        event.preventDefault()
        event.returnValue = ''
      }
      globalThis.addEventListener('keydown', onKey, true)
      globalThis.addEventListener('click', onClick, true)
      globalThis.addEventListener('beforeunload', onLeave)
      Queue.offerUnsafe(queue, TabKeysMessage.Listening())
      return () => {
        globalThis.removeEventListener('keydown', onKey, true)
        globalThis.removeEventListener('click', onClick, true)
        globalThis.removeEventListener('beforeunload', onLeave)
      }
    }),
    remove => Effect.sync(remove),
  ).pipe(Effect.andThen(Effect.never)),
)

const TabKeysDef = Html.component({ name: 'TabKeys', model: Schema.Struct({ listening: Schema.Boolean }), message: TabKeysMessage, events: IslandEvents })

export const TabKeys = TabKeysDef.make({
  init: $ => $.set({ listening: false }),
  subscriptions: () => [Subscription.make('presses', presses)],
  update: {
    Listening: $ => $.evolve({ listening: true }),
    Asked: ($, { command, input }) => $.evolve({}).emit(IslandEvents.RunCommand({ command, input })),
  },
  view: (h, model) => h.span.attr('hidden', '').attr('data-part', 'tab-keys').attr('data-listening', model.listening ? 'true' : 'false'),
})

export default { component: TabKeys, events: IslandEvents } satisfies IslandModule
