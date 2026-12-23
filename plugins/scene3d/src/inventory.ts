import { Effect, Schema } from 'effect'
import { type InventoryItem } from './contracts.ts'

const rawItem = Schema.Struct({
  id: Schema.Int, nom: Schema.String, quantite: Schema.NullOr(Schema.Number), statut: Schema.String,
  lieu_code: Schema.NullOr(Schema.String), lieu_nom: Schema.NullOr(Schema.String),
  actuel_code: Schema.NullOr(Schema.String), actuel_nom: Schema.NullOr(Schema.String),
  lieu_a_confirmer: Schema.Int, image: Schema.NullOr(Schema.String),
})

const status: Record<string, string> = {
  present: 'Présent', a_verifier: 'À vérifier', absent: 'Absent', jete: 'Jeté', donne: 'Donné', epuise: 'Épuisé',
}

// Only a numeric identifier crosses the boundary. Never relay order details or arbitrary image paths.
export const readItem = (id: number, inventory: { readonly api: string; readonly web: string; readonly scene?: InventoryItem['scene'] }, request: typeof fetch = fetch) => Effect.tryPromise(async signal => {
  const get = (path: string) => request(new URL(path, inventory.api).href, { signal, redirect: 'error' })
  const response = await get('api/objets/' + id)
  if (response.status === 404) return { state: 'missing' as const, item: null }
  if (!response.ok) throw Error()
  const row = Schema.decodeUnknownSync(rawItem)(await response.json())
  if (row.id !== id) throw Error()
  const current = row.actuel_nom !== null || row.actuel_code !== null
  const code = current ? row.actuel_code : row.lieu_code
  const address = row.lieu_nom ?? row.lieu_code
  const location = current ? 'Actuellement · ' + (row.actuel_nom ?? row.actuel_code)
    : address === null ? 'Sans adresse' : (row.lieu_a_confirmer ? 'Prévu · ' : 'Adresse · ') + address
  let photo: string | null = null
  if (row.image === id + '.jpg') {
    try {
      const image = await get('images/' + row.image)
      if (image.ok && image.headers.get('content-type')?.startsWith('image/jpeg')) {
        const bytes = await image.arrayBuffer()
        if (bytes.byteLength <= 2_000_000) photo = 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64')
      }
    } catch { /* The item still has a useful address without a photo. */ }
  }
  const item: InventoryItem = {
    ...(inventory.scene ? { scene: inventory.scene } : {}),
    web: new URL(inventory.web).origin, name: row.nom, quantity: row.quantite, status: status[row.statut] ?? row.statut,
    location, code, photo, destination: current ? address : null,
  }
  return { state: 'ok' as const, item }
}).pipe(Effect.timeout('5 seconds'), Effect.orElseSucceed(() => ({ state: 'offline' as const, item: null })))
