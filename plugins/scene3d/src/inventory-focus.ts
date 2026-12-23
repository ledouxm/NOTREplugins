import type { Scene } from './contracts.ts'

/** Prefer an individual model, then the current drawer, bin or other address. */
export function inventoryFocus(scene: Scene, itemId: number, code: string | null) {
  const entries = Object.entries(scene.objects)
  const id = entries.find(([, object]) => object.data?.['inventoryId'] === itemId)?.[0]
    ?? (code && Object.hasOwn(scene.objects, code) ? code
      : code ? entries.find(([, object]) => object.data?.['code'] === code)?.[0] : undefined)
  if (!id) return
  // Inherit the front view of the containing cabinet. A frame from the last
  // orbit direction can land behind the drawer, or inside another cabinet.
  const visited = new Set<string>()
  let key: string | undefined = id
  while (key && !visited.has(key)) {
    visited.add(key)
    const object: Scene['objects'][string] | undefined = scene.objects[key]
    const view = object?.data?.['inventoryView']
    if (typeof view === 'string' && scene.views?.some(v => v.label === view)) return { id, view }
    key = object?.parent
  }
  return { id }
}
