/** What a press asks of the tabs. */
export type TabKey = 'new' | 'close' | 'next' | 'previous'

/** A key press, as a keyboard event carries it. */
export interface Press {
  readonly code: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
}

/**
 * The tab key a press is, as Chrome reads it: Ctrl+T (⌘T) and Ctrl+W (⌘W), Ctrl+Tab and Ctrl+Shift+Tab, Ctrl+PageDown and
 * Ctrl+PageUp. Read from the physical key, so an AZERTY keyboard's T and W stay where Chrome has them. Alt+Tab never
 * reaches a page (the window manager keeps it), and anything holding Alt is the layout's own (Ctrl+Alt+PageDown).
 */
export const tabKeyOf = (press: Press): TabKey | undefined => {
  if (press.altKey) return undefined
  const mod = press.ctrlKey || press.metaKey
  if (mod && !press.shiftKey && press.code === 'KeyT') return 'new'
  if (mod && !press.shiftKey && press.code === 'KeyW') return 'close'
  if (!press.ctrlKey || press.metaKey) return undefined
  if (press.code === 'Tab') return press.shiftKey ? 'previous' : 'next'
  if (press.shiftKey) return undefined
  if (press.code === 'PageDown') return 'next'
  if (press.code === 'PageUp') return 'previous'
  return undefined
}

/** A reload the person asks for (⌘R, Ctrl+R, F5): the page leaves without asking. */
export const isReload = (press: Press): boolean => press.code === 'F5' || ((press.ctrlKey || press.metaKey) && !press.altKey && press.code === 'KeyR')

/**
 * A terminal keeps Ctrl+T and Ctrl+W (the shell's transpose and delete-word). Never ⌘: a terminal reads no ⌘ key, so
 * ⌘W left to it would reach Chrome and close the app.
 */
export const terminalKeeps = (key: TabKey, press: Press): boolean => (key === 'new' || key === 'close') && press.ctrlKey && !press.metaKey

/**
 * The press the layout steps through a group's tabs on (docklayout's Next tab and Previous tab): it cycles the focused
 * group and focuses the tab shown, so Ctrl+Tab passes it on instead of keeping a copy of the layout.
 */
export const layoutStep = (key: 'next' | 'previous'): KeyboardEventInit => ({
  key: key === 'next' ? 'PageDown' : 'PageUp',
  code: key === 'next' ? 'PageDown' : 'PageUp',
  ctrlKey: true,
  altKey: true,
  bubbles: true,
  cancelable: true,
})
