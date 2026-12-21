import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** The keyboard listener in `shell.overlays`, as host-open's links: it draws nothing and loads only while the plugin is on. */
export const tabKeys = {
  _tag: 'SlotItem',
  plugin: 'tab-keys',
  slot: 'shell.overlays',
  id: 'tab-keys.listener',
  title: 'Tab keys',
  rank: 900,
  source: { _tag: 'Island', module: 'notrecode-plugin-tab-keys/ui/tab-keys', path: 'ui/tab-keys.js' },
} satisfies UiContribution

export const tabKeysEntries: ReadonlyArray<UiContribution> = [tabKeys]
