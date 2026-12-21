import type { KernelClient } from '@notrecode/web-plugin/client'
import { Download } from '@notrecode/web-plugin/download'
import { Effect } from 'effect'
import { print3dPlate } from 'notrecode-plugin-print3d/contracts'
import { zipStored } from 'notrecode-plugin-print3d/plate'
import { type PartLine, scene3dAsset } from '../contracts.ts'
import type { PartGroup } from '../parts.ts'

/**
 * What a selection of parts is sent on to, shared by the 3D panel and the thread's cards: print plates (one set per
 * material, made by `print3d.plate`, never sliced or printed), the cut files downloaded (one as it is, several in one
 * zip, never sent to a laser), and a shopping list in plain text.
 */

type Client = KernelClient['Service']

/** Where a scene is: the thread whose workspace holds it, or a project. */
export interface SceneWhere {
  readonly path: string
  readonly thread?: string
  readonly project?: string
}

export const slug = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '') || 'plate'

export const sceneBaseName = (path: string) => (path.split('/').at(-1) ?? path).replace(/\.scene3d$/iu, '')

export interface PlateGroup {
  readonly name: string
  readonly items: ReadonlyArray<{ readonly path: string; readonly copies: number }>
}

/** The printed parts given, as plates to make: one set per material (a plate prints in one filament), and what has no print file. */
export const planPlates = (lines: ReadonlyArray<PartLine>, printable: ReadonlyArray<PartGroup>, scenePath: string) => {
  const known = new Map(lines.map(line => [line.ref, line]))
  const ready = printable.filter(group => known.get(group.ref)?.print?.exists === true)
  const skipped = printable.filter(group => !ready.includes(group)).map(group => group.name)
  const byMaterial = new Map<string, Array<PartGroup>>()
  for (const group of ready) byMaterial.set(group.material ?? '', [...(byMaterial.get(group.material ?? '') ?? []), group])
  const base = slug(sceneBaseName(scenePath))
  const groups: ReadonlyArray<PlateGroup> = [...byMaterial].map(([material, members]) => ({
    name: material === '' ? `${base}-plate` : `${base}-plate-${slug(material)}`,
    items: members.map(group => ({ path: known.get(group.ref)?.print?.path ?? '', copies: Math.max(1, Math.round(group.qty)) })),
  }))
  return { groups, skipped }
}

/** The plates made: their files, and the parts too big for the bed. */
export const makePlates = (client: Client, threadId: string, groups: ReadonlyArray<PlateGroup>) =>
  Effect.forEach(groups, group => {
    const [first, ...rest] = group.items
    return first === undefined
      ? Effect.succeed(undefined)
      : client.invoke(print3dPlate, { items: [first, ...rest], name: group.name, ...(threadId === '' ? {} : { thread: threadId }) })
  }).pipe(
    Effect.map(made => {
      const outcomes = made.filter(outcome => outcome !== undefined)
      return {
        plates: outcomes.flatMap(outcome => outcome.plates.map(plate => ({ path: plate.path, name: plate.name }))),
        tooBig: outcomes.flatMap(outcome => outcome.tooBig.map(part => part.name)),
      }
    }),
  )

/** The cut parts given, as the files to download (each once) and what has no cut file. */
export const planCuts = (lines: ReadonlyArray<PartLine>, cuttable: ReadonlyArray<PartGroup>) => {
  const known = new Map(lines.map(line => [line.ref, line]))
  const files = [...new Set(cuttable.flatMap(group => (known.get(group.ref)?.cut?.exists === true ? [known.get(group.ref)?.cut?.path ?? ''] : [])))]
  const skipped = cuttable.filter(group => known.get(group.ref)?.cut?.exists !== true).map(group => group.name)
  return { files, skipped }
}

const mediaTypeOf = (name: string) =>
  /\.svg$/iu.test(name) ? 'image/svg+xml' : /\.dxf$/iu.test(name) ? 'image/vnd.dxf' : /\.pdf$/iu.test(name) ? 'application/pdf' : 'application/octet-stream'

/** The cut files onto the person's disk: one as it is, several in one zip. Answers how many files went. */
export const downloadCuts = (client: Client, where: SceneWhere, files: ReadonlyArray<string>, zipName: string) =>
  Effect.forEach(files, file => client.invoke(scene3dAsset, { ...where, file })).pipe(
    Effect.flatMap(read => {
      const [only] = read
      if (read.length === 1 && only !== undefined) return Download.base64({ base64: only.base64, name: only.name, mediaType: mediaTypeOf(only.name) }).pipe(Effect.as(1))
      const taken = new Set<string>()
      const entries = read.map(asset => {
        let name = asset.name
        for (let copy = 2; taken.has(name); copy++) name = asset.name.replace(/(\.[^.]*)?$/u, `-${copy}$1`)
        taken.add(name)
        return { name, data: Uint8Array.from(atob(asset.base64), char => char.charCodeAt(0)) }
      })
      return Download.blob(new Blob([new Uint8Array(zipStored(entries))], { type: 'application/zip' }), zipName).pipe(Effect.as(read.length))
    }),
  )

export const money = (value: number) => `${value.toFixed(2).replace(/\.00$/u, '')} €`

/** A shopping list in plain text: what to buy, how many, where, and the total known. */
export const shoppingText = (title: string, groups: ReadonlyArray<PartGroup>) => {
  let total = 0
  let priced = true
  const rows = groups.map(group => {
    const part = group.part
    if (part.price === undefined) priced = false
    else total += part.price * group.qty
    const details = [part.material, part.dims, part.supplier, part.price === undefined ? undefined : `${money(part.price)} pièce`].filter(value => value !== undefined)
    return `- ${group.qty} × ${group.name}${details.length === 0 ? '' : ` (${details.join(', ')})`}${part.link === undefined ? '' : ` ${part.link}`}`
  })
  const sum = total === 0 ? '' : `\nTotal${priced ? '' : ' (connu)'} : ${money(total)}`
  return `${title} — à acheter\n${rows.join('\n')}${sum}\n`
}
