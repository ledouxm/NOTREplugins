import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { InventoryItem, scene3dInventory } from '../contracts.ts'

const fields = { value: Schema.String, item: Schema.NullOr(InventoryItem), notice: Schema.String }
export const Message = UiSchema.TaggedEnum({ Loaded: fields, Retry: {} })

export class Load extends Command.Service<Load>()('inventory/Load', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const params = yield* IslandParams
    const client = yield* KernelClient
    const value = params['value'] ?? ''
    return () => {
      if (!/^[1-9]\d{0,8}$/.test(value)) return Effect.succeed(Message.Loaded({ value, item: null, notice: '' }))
      return client.invoke(scene3dInventory, { id: Number(value) }).pipe(
        Effect.map(({ state, item }) => Message.Loaded({ value, item, notice: state === 'missing' ? 'Objet introuvable' : 'Inventaire indisponible' })),
        Effect.orElseSucceed(() => Message.Loaded({ value, item: null, notice: 'Inventaire indisponible' })),
      )
    }
  }))
}

const styles = {
  card: css.class({ display: 'inline-flex', verticalAlign: 'middle', alignItems: 'center', gap: 1.5, maxWidth: '100%', width: '360px',
    boxSizing: 'border-box', padding: 1.5, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', backgroundColor: 'bg-raised', fontSize: 'sm' }),
  photo: css.class({ width: '76px', height: '76px', objectFit: 'cover', borderRadius: 'md', flex: 'none' }),
  info: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 0.5, overflowWrap: 'anywhere' }),
  meta: css.class({ color: 'fg-muted' }),
  open: css.class({ alignSelf: 'flex-start', borderRadius: 'md', paddingInline: 1, paddingBlock: 0.5, backgroundColor: 'fg', color: 'bg', textDecoration: 'none' }),
}

const Def = Html.component({ name: 'InventoryCard', model: Schema.Struct(fields), message: Message, events: IslandEvents })
export const InventoryCardNoDeps = Def.make({
  init: $ => $.set({ value: '', item: null, notice: '' }).run(Load.make()),
  update: {
    Loaded: ($, { value, item, notice }) => $.evolve({ value, item, notice }),
    Retry: $ => $.run(Load.make()),
  },
  view: (h, { value, item, notice }) => {
    if (!item) return notice === '' ? h.span.children(value ? 'rangement:' + value : 'Chargement…')
      : h.button.attr('type', 'button').on('click', Message.Retry()).children('#' + value + ' · ' + notice + ' · Réessayer')
    const link = (url: string) => h.a.attr('href', item.web + '/' + url).attr('target', '_blank').attr('rel', 'noopener noreferrer')
    return h.span.class(styles.card).children(
      item.photo ? h.img.class(styles.photo).attr('src', item.photo).attr('alt', item.name) : null,
      h.span.class(styles.info).children(
        link('#objet/' + value).children(h.strong.children('#' + value + ' · ' + item.name)),
        h.span.class(styles.meta).children((item.quantity === null ? '' : '×' + item.quantity + ' · ') + item.status),
        h.span.children(item.location),
        item.destination ? h.span.class(styles.meta).children('Destination · ' + item.destination) : null,
        item.code ? link('atelier.html#adresse/' + encodeURIComponent(item.code)).class(styles.open).children('Voir ' + item.code + ' en 3D ↗') : null,
      ),
    )
  },
})

export const InventoryCard = InventoryCardNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: InventoryCard, events: IslandEvents } satisfies IslandModule
