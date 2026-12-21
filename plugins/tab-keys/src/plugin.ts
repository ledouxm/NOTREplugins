import { definePlugin } from '@notrecode/kernel/plugin'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { tabKeysEntries } from './ui-metadata.ts'

/**
 * A browser's tab keys on notrecode's tabs in the installed app (owner 2026-12-21): no operation, one island that draws
 * nothing and listens to the keyboard. Disabled, the keys are the browser's again.
 */
export const tabKeysPlugin = (options: { readonly uiRoot?: string | undefined } = {}) =>
  definePlugin({
    id: 'tab-keys',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      // The plugin's folder, whose built `ui/` (its island) it serves through `ui.module`; tests leave it out.
      const ui = options.uiRoot === undefined ? [] : [yield* serveUiFolder({ plugin: 'tab-keys', root: options.uiRoot })]
      return [...ui, contributeUi({ plugin: 'tab-keys', entries: tabKeysEntries })]
    }),
  })
