import { assert, describe, it } from '@effect/vitest'
import { isReload, layoutStep, tabKeyOf, terminalKeeps } from '../src/keys.ts'
import { tabKeys } from '../src/ui-metadata.ts'

const press = (code: string, modifiers: { ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean } = {}) => ({
  code,
  ctrlKey: modifiers.ctrl ?? false,
  metaKey: modifiers.meta ?? false,
  altKey: modifiers.alt ?? false,
  shiftKey: modifiers.shift ?? false,
})

describe('tab keys', () => {
  it('listens from the page overlays, drawing nothing', () => {
    assert.strictEqual(tabKeys.slot, 'shell.overlays')
    assert.strictEqual(tabKeys.source.path, 'ui/tab-keys.js')
  })

  it("reads Chrome's tab keys", () => {
    assert.strictEqual(tabKeyOf(press('KeyT', { ctrl: true })), 'new')
    assert.strictEqual(tabKeyOf(press('KeyT', { meta: true })), 'new', '⌘T on a Mac')
    assert.strictEqual(tabKeyOf(press('KeyW', { ctrl: true })), 'close')
    assert.strictEqual(tabKeyOf(press('Tab', { ctrl: true })), 'next')
    assert.strictEqual(tabKeyOf(press('Tab', { ctrl: true, shift: true })), 'previous')
    assert.strictEqual(tabKeyOf(press('PageDown', { ctrl: true })), 'next')
    assert.strictEqual(tabKeyOf(press('PageUp', { ctrl: true })), 'previous')
  })

  it('leaves every other press alone', () => {
    assert.strictEqual(tabKeyOf(press('KeyT')), undefined, 'typing a t')
    assert.strictEqual(tabKeyOf(press('Tab')), undefined, 'Tab moves the focus')
    assert.strictEqual(tabKeyOf(press('Tab', { alt: true })), undefined, "Alt+Tab is the window manager's")
    assert.strictEqual(tabKeyOf(press('KeyW', { ctrl: true, alt: true })), undefined, "Ctrl+Alt+W is the layout's own")
    assert.strictEqual(tabKeyOf(press('PageDown', { ctrl: true, alt: true })), undefined, 'nor is the step it passes on read again')
    assert.strictEqual(tabKeyOf(press('KeyT', { ctrl: true, shift: true })), undefined, 'Ctrl+Shift+T reopens nothing here')
  })

  it("steps with the layout's own Next tab and Previous tab", () => {
    assert.deepInclude(layoutStep('next'), { code: 'PageDown', ctrlKey: true, altKey: true })
    assert.deepInclude(layoutStep('previous'), { code: 'PageUp', ctrlKey: true, altKey: true })
  })

  it('leaves Ctrl+T and Ctrl+W to a terminal, never ⌘T and ⌘W', () => {
    assert.isTrue(terminalKeeps('close', press('KeyW', { ctrl: true })), 'delete a word')
    assert.isFalse(terminalKeeps('close', press('KeyW', { meta: true })), '⌘W reaching Chrome would close the app')
    assert.isFalse(terminalKeeps('new', press('KeyT', { meta: true })))
    assert.isFalse(terminalKeeps('next', press('Tab', { ctrl: true })), 'Ctrl+Tab steps out of a terminal')
  })

  it('knows a reload the person asks for', () => {
    assert.isTrue(isReload(press('KeyR', { meta: true })))
    assert.isTrue(isReload(press('KeyR', { ctrl: true })))
    assert.isTrue(isReload(press('F5')))
    assert.isFalse(isReload(press('KeyR')), 'typing an r')
    assert.isFalse(isReload(press('KeyW', { meta: true })))
  })
})
