import { assert, describe, it } from '@effect/vitest'
import { inventoryRefs } from '../src/inventory-refs.ts'

describe('inventory references in old answers', () => {
  const table = [
    '| ID | Matériel | Quantité prévue | Emplacement |',
    '|---|---|---|---|',
    '| #243 | Panier | 1 | Bureau |',
    '| #244 | Kit | 2 | K4-TG |',
  ].join('\n')
  it('recognises each ID in the material table and leaves explicit cards alone', () => {
    const expected = table.replaceAll('#', 'rangement:')
    assert.strictEqual(inventoryRefs(table), expected)
    assert.strictEqual(inventoryRefs(expected), expected)
  })
  it('keeps code, issue lists and unrelated tables intact', () => {
    for (const text of ['~~~md\n' + table + '\n~~~', '## Tickets\n- #412', table.replace('Matériel', 'Ticket'), '#42']) {
      assert.strictEqual(inventoryRefs(text), text)
    }
  })
  it('stops translating a list at the next heading', () => {
    const text = '## Matériel à sortir\n\n- #24 Câble\n- #88 Câble\n\n## Tickets\n- #87'
    assert.strictEqual(inventoryRefs(text), text.replace('#24', 'rangement:24').replace('#88', 'rangement:88'))
  })
})
