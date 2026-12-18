import { definePlugin } from '@notrecode/kernel/plugin'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { discordLayoutEntries } from './ui-metadata.ts'

/**
 * Discord's layout over notrecode's own (owner 2026-12-07, after DSH's Discord shell): it adds no operation, only views in
 * the places the shell and the thread list leave for them. Disabled, the rail and the list read as notrecode's.
 */
export const discordLayoutPlugin = (options: { readonly uiRoot?: string | undefined } = {}) =>
  definePlugin({
    id: 'discord-layout',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      // The plugin's folder, whose built `ui/` (its islands) it serves through `ui.module`; tests leave it out.
      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'discord-layout', root: options.uiRoot })]
      return [...ui, contributeUi({ plugin: 'discord-layout', entries: discordLayoutEntries })]
    }),
  })
