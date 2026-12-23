// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { inventoryFocus } from '../src/inventory-focus.ts'
import { readItem } from '../src/inventory.ts'
import { InventoryCardNoDeps, Load, Locate, Message } from '../src/ui/inventory-card.ts'
import { inventoryCard } from '../src/ui-metadata.ts'

const settings = { api: 'https://api.example.org/', web: 'https://atelier.example.org/' }
const row = {
  id: 412, nom: 'Diodes', quantite: 22, statut: 'a_verifier', lieu_code: 'T-B1', lieu_nom: 'T-B1 · semis',
  lieu_a_confirmer: 1, actuel_nom: null, actuel_code: null, image: '412.jpg', notes: 'privé',
}

describe('rangement:412', () => {
  it.effect('shows the picture, status and deep link to the planned drawer', () => Effect.gen(function* () {
    assert.strictEqual(inventoryCard.slot, 'markdown.inline:rangement')
    const { item } = yield* readItem(412, settings, async url => String(url).endsWith('/images/412.jpg')
      ? new Response('abc', { headers: { 'content-type': 'image/jpeg' } }) : Response.json(row))
    assert.isNotNull(item)
    assert.strictEqual(item?.location, 'Prévu · T-B1 · semis')
    assert.notInclude(JSON.stringify(item), 'privé')
    const card = yield* HtmlScene.make(InventoryCardNoDeps, {})
    card.resolve(Load, Message.Loaded({ value: '412', item, notice: '' }))
    card.expect(Locator.attr('src', 'data:image/jpeg;base64,YWJj')).toHaveAttribute('alt', 'Diodes')
    card.expect(Locator.tag('strong')).toHaveText('#412 · Diodes')
    card.expect(Locator.attr('href', 'https://atelier.example.org/atelier.html#adresse/T-B1')).toHaveText('Voir T-B1 en 3D ↗')
  }))

  it.effect('points to temporary storage first and keeps the destination', () => Effect.gen(function* () {
    const { item } = yield* readItem(412, settings, async () => Response.json({
      ...row, actuel_nom: 'Carton', actuel_code: 'PROV-1', image: null,
    }))
    assert.strictEqual(item?.code, 'PROV-1')
    assert.strictEqual(item?.destination, row.lieu_nom)
    assert.isNull(item?.photo)
  }))

  it.effect('opens the configured scene after pointing, and reports a missing address', () => Effect.gen(function* () {
    const scene = { project: '/atelier', path: 'atelier.scene3d' }
    const { item } = yield* readItem(412, { ...settings, scene }, async () => Response.json({ ...row, image: null }))
    assert.deepStrictEqual(item?.scene, scene)
    const card = yield* HtmlScene.make(InventoryCardNoDeps, {})
    card.resolve(Load, Message.Loaded({ value: '412', item, notice: '' }))
    card.click(Locator.tag('button')).resolve(Locate, Message.Failed({ notice: 'Hors plan' }))
    card.expect(Locator.attr('role', 'status')).toHaveText('Hors plan')
    const input = { path: '/atelier/atelier.scene3d', project: scene.project, threadId: 't1' }
    card.click(Locator.tag('button')).resolve(Locate, Message.Open(input))
      .emitted(IslandEvents.RunCommand({ command: 'scene3d.view', input }))
  }))

  it('prefers an individual model, then exact addresses and tagged containers with their view', () => {
    const scene = {
      format: 'scene3d', version: 1, views: [{ label: 'Face' }],
      objects: {
        model: { type: 'box', data: { inventoryId: 1 } },
        cabinet: { type: 'group', data: { inventoryView: 'Face' } },
        'T-B1': { type: 'box', parent: 'cabinet' },
        bin: { type: 'box', data: { code: 'PROV-1' } },
      },
    } as const
    assert.deepStrictEqual(inventoryFocus(scene, 1, 'T-B1'), { id: 'model' })
    assert.deepStrictEqual(inventoryFocus(scene, 412, 'T-B1'), { id: 'T-B1', view: 'Face' })
    assert.deepStrictEqual(inventoryFocus(scene, 412, 'PROV-1'), { id: 'bin' })
    assert.isUndefined(inventoryFocus(scene, 412, 'unknown'))
    assert.isUndefined(inventoryFocus(scene, 412, null))
  })

  it.effect('distinguishes an unknown object from a failed read', () => Effect.gen(function* () {
    assert.strictEqual((yield* readItem(412, settings, async () => new Response(null, { status: 404 }))).state, 'missing')
    assert.strictEqual((yield* readItem(412, settings, async () => Response.json({ ...row, id: 1 }))).state, 'offline')
  }))
})

it('keeps the standalone mesh parser in sync with Print3D', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = (path: string) => readFile(new URL(path, import.meta.url), 'utf8')
  assert.strictEqual(await source('../src/mesh.ts'), await source('../../print3d/src/mesh.ts'))
})
