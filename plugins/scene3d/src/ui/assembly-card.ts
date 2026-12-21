import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Schema } from 'effect'
import { Mesh } from 'notrecode-plugin-print3d/mesh'
import { type Scene, SceneCamera, type SceneView, scene3dMesh, scene3dParts, scene3dRead } from '../contracts.ts'
import { type PartGroup, kindOfObject, kindsOf, partGroups, resolveNames, subtreeOf } from '../parts.ts'
import { viewSceneCommand } from '../ui-metadata.ts'
import { downloadCuts, makePlates, planCuts, planPlates, sceneBaseName, shoppingText, slug } from './actions.ts'
import { createStage, type LoadedMesh } from './stage.ts'

/**
 * The card under an agent's `scene3d.show` or `scene3d.parts` row (`timeline.card:<tool>`): a still picture of what the
 * agent pointed at, its message, the parts concerned by kind, and what to do with them without opening the panel: open
 * the scene in 3D (where the same focus is replayed), put the printed ones on print plates, download the cut files, copy
 * the shopping list. Nothing is printed or sent to a laser. The picture is drawn once per call on a throwaway canvas (so
 * a long thread holds no WebGL context), from the scene as it is now.
 */

const Facts = Schema.Struct({
  path: Schema.String,
  project: Schema.NullOr(Schema.String),
  title: Schema.String,
  message: Schema.NullOr(Schema.String),
  /** What the actions act on, in words: “3 parts pointed at”, “the whole assembly”… */
  subject: Schema.String,
  kinds: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String, color: Schema.NullOr(Schema.String), qty: Schema.Number })),
  plates: Schema.Array(Schema.Struct({ name: Schema.String, items: Schema.Array(Schema.Struct({ path: Schema.String, copies: Schema.Int })) })),
  plateParts: Schema.Number,
  plateSkipped: Schema.Array(Schema.String),
  cutFiles: Schema.Array(Schema.String),
  cutSkipped: Schema.Array(Schema.String),
  shopping: Schema.NullOr(Schema.String),
  unknown: Schema.Array(Schema.String),
  failed: Schema.NullOr(Schema.String),
})
type Facts = typeof Facts.Type

const CardMessage = UiSchema.TaggedEnum({
  Read: { facts: Schema.NullOr(Facts), threadId: Schema.String, callId: Schema.String },
  Drawn: { image: Schema.NullOr(Schema.String) },
  Opened: {},
  PlateAsked: {},
  CutsAsked: {},
  ShoppingAsked: {},
  Done: { text: Schema.String, plate: Schema.NullOr(Schema.String) },
  Failed: { text: Schema.String },
})

const ToolCall = Schema.Struct({ _tag: Schema.Literal('ToolCall'), callId: Schema.String, tool: Schema.String, input: Schema.Json })
const ToolResult = Schema.Struct({ _tag: Schema.Literal('ToolResult'), callId: Schema.String, output: Schema.Json, isError: Schema.Boolean })
const Page = Schema.Struct({ messages: Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Unknown) })) })

const Label = Schema.Struct({ id: Schema.String, text: Schema.String })
const CallInput = Schema.Struct({
  path: Schema.String,
  project: Schema.optionalKey(Schema.String),
  focus: Schema.optionalKey(Schema.Array(Schema.String)),
  isolate: Schema.optionalKey(Schema.Boolean),
  kinds: Schema.optionalKey(Schema.Array(Schema.String)),
  explode: Schema.optionalKey(Schema.Union([Schema.Number, Schema.NumberFromString])),
  labels: Schema.optionalKey(Schema.Array(Label)),
  view: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  camera: Schema.optionalKey(SceneCamera),
  message: Schema.optionalKey(Schema.String),
  clear: Schema.optionalKey(Schema.Boolean),
})
type CallInput = typeof CallInput.Type
const ShowOutput = Schema.Struct({ path: Schema.String, ids: Schema.Array(Schema.String), unknown: Schema.Array(Schema.String) })
const PartsOutput = Schema.Struct({ path: Schema.String })

/** What the picture draws, kept between reading the call and drawing it (by call). */
interface Picture {
  readonly path: string
  readonly where: { readonly thread?: string; readonly project?: string }
  readonly scene: Scene
  readonly hidden: ReadonlyArray<string>
  readonly ghosted: ReadonlyArray<string>
  readonly pointed: ReadonlyArray<string>
  readonly labels: ReadonlyArray<{ readonly id: string; readonly text: string }>
  readonly explode: number
  readonly camera: SceneCamera | undefined
}
const pictures = new Map<string, Picture>()
/** The pictures drawn, by call: a card mounted again shows it at once. */
const drawn = new Map<string, string | null>()
/** One picture drawn at a time: a thread with many cards never holds many WebGL contexts. */
let drawing: Promise<void> = Promise.resolve()
const oneAtATime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => {
      const before = drawing
      let release = () => {}
      drawing = before.then(() => new Promise<void>(resolve => (release = resolve)))
      return before.then(() => release)
    }),
    () => effect,
    release => Effect.sync(release),
  )

const viewOf = (scene: Scene, wanted: string | number | undefined): SceneView | undefined => {
  if (wanted === undefined) return undefined
  const views = scene.views ?? []
  if (typeof wanted === 'number') return views[wanted]
  return views.find(view => view.label === wanted) ?? views.find(view => view.label?.toLowerCase().includes(wanted.toLowerCase()))
}

/** The call in the card's terms: what is drawn, and the parts the buttons act on. */
const factsOf = (
  tool: string,
  input: CallInput,
  pointedIds: ReadonlyArray<string>,
  unknown: ReadonlyArray<string>,
  scene: Scene,
  lines: typeof scene3dParts.output.Type['lines'],
  threadId: string,
): { readonly facts: Facts; readonly picture: Picture } => {
  const cleared = input.clear === true
  const view = cleared ? undefined : viewOf(scene, input.view)
  const kinds = kindsOf(scene)
  const shownKinds = cleared ? [] : (input.kinds ?? []).length > 0 ? (input.kinds ?? []) : (view?.kinds ?? [])
  const pointed = cleared ? [] : pointedIds.length > 0 ? pointedIds : resolveNames(scene, view?.highlight ?? []).ids
  let keep: Set<string> | undefined
  if (input.isolate === true && pointed.length > 0) {
    keep = new Set(pointed.flatMap(id => subtreeOf(scene, id)))
    for (const id of pointed)
      for (let at = scene.objects[id]?.parent, depth = 0; at !== undefined && depth < 64; at = scene.objects[at]?.parent, depth++) keep.add(at)
  }
  const viewHidden = new Set(resolveNames(scene, view?.hide ?? []).ids.flatMap(id => subtreeOf(scene, id)))
  const hidden: Array<string> = []
  const ghosted: Array<string> = []
  for (const [id, object] of Object.entries(scene.objects)) {
    if (object.type === 'light') continue
    const kind = kindOfObject(scene, id)
    if (viewHidden.has(id)) hidden.push(id)
    else if ((shownKinds.length > 0 && kind !== undefined && !shownKinds.includes(kind)) || (keep !== undefined && !keep.has(id))) ghosted.push(id)
  }
  const labels = cleared
    ? []
    : (input.labels ?? []).flatMap(label => {
        const [id] = resolveNames(scene, [label.id]).ids
        return id === undefined ? [] : [{ id, text: label.text }]
      })

  const groups = partGroups(scene)
  const chosen = new Set(pointed.flatMap(id => subtreeOf(scene, id)))
  const subjectGroups: ReadonlyArray<PartGroup> =
    pointed.length > 0
      ? groups.filter(group => group.objects.some(id => chosen.has(id)))
      : shownKinds.length > 0
        ? groups.filter(group => shownKinds.includes(group.kind))
        : groups
  const parts = subjectGroups.reduce((total, group) => total + group.qty, 0)
  const subject =
    pointed.length > 0
      ? `${parts} part${parts === 1 ? '' : 's'} pointed at`
      : shownKinds.length > 0
        ? `${parts} part${parts === 1 ? '' : 's'} (${shownKinds.map(key => kinds.find(kind => kind.key === key)?.label ?? key).join(', ')})`
        : `the whole assembly · ${parts} part${parts === 1 ? '' : 's'}`
  const actionOf = (key: string) => kinds.find(kind => kind.key === key)?.action ?? 'none'
  const printable = subjectGroups.filter(group => actionOf(group.kind) === 'print')
  const cuttable = subjectGroups.filter(group => actionOf(group.kind) === 'cut')
  const bought = subjectGroups.filter(group => actionOf(group.kind) === 'buy')
  const plates = planPlates(lines, printable, input.path)
  const cuts = planCuts(lines, cuttable)
  const title = scene.title ?? sceneBaseName(input.path)
  return {
    facts: {
      path: input.path,
      project: input.project ?? null,
      title,
      message: cleared ? 'Stopped pointing.' : (input.message ?? view?.note ?? (tool === 'scene3d.parts' ? 'Parts list' : null)),
      subject,
      kinds: kinds.flatMap(kind => {
        const qty = subjectGroups.filter(group => group.kind === kind.key).reduce((total, group) => total + group.qty, 0)
        return qty === 0 ? [] : [{ key: kind.key, label: kind.label, color: kind.color ?? null, qty }]
      }),
      plates: plates.groups.map(group => ({ name: group.name, items: [...group.items] })),
      plateParts: plates.groups.reduce((total, group) => total + group.items.reduce((sum, item) => sum + item.copies, 0), 0),
      plateSkipped: plates.skipped,
      cutFiles: cuts.files,
      cutSkipped: cuts.skipped,
      shopping: bought.length === 0 ? null : shoppingText(title, bought),
      unknown: [...unknown],
      failed: null,
    },
    picture: {
      path: input.path,
      where: input.project !== undefined ? { project: input.project } : threadId === '' ? {} : { thread: threadId },
      scene,
      hidden,
      ghosted,
      pointed,
      labels,
      explode: cleared ? 0 : (input.explode ?? view?.explode ?? 0),
      camera: cleared ? undefined : (input.camera ?? view?.camera),
    },
  }
}

class ReadCall extends Command.Service<ReadCall>()('scene3d-assembly-card/ReadCall', { args: {}, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      return () => {
        const thread = params['threadId'] ?? ''
        const callId = params['callId'] ?? ''
        const nothing = CardMessage.Read({ facts: null, threadId: thread, callId })
        return Effect.gen(function* () {
          if (thread === '' || callId === '') return nothing
          const page = yield* client.invokeById('messages.list', { thread, order: 'desc', limit: 200 })
          const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(Page)(page))
          let call: typeof ToolCall.Type | undefined
          let result: typeof ToolResult.Type | undefined
          for (const message of decoded?.messages ?? [])
            for (const part of message.parts) {
              const asCall = Option.getOrUndefined(Schema.decodeUnknownOption(ToolCall)(part))
              if (asCall?.callId === callId) call = asCall
              const asResult = Option.getOrUndefined(Schema.decodeUnknownOption(ToolResult)(part))
              if (asResult?.callId === callId) result = asResult
            }
          if (call === undefined || result === undefined || result.isError) return nothing
          const input = Option.getOrUndefined(Schema.decodeUnknownOption(CallInput)(call.input))
          if (input === undefined) return nothing
          const shown = Option.getOrUndefined(Schema.decodeUnknownOption(ShowOutput)(result.output))
          const listed = Option.getOrUndefined(Schema.decodeUnknownOption(PartsOutput)(result.output))
          const path = shown?.path ?? listed?.path ?? input.path
          const where = input.project !== undefined ? { project: input.project } : { thread }
          const [snapshot, parts] = yield* Effect.all([client.invoke(scene3dRead, { path, ...where }), client.invoke(scene3dParts, { path, ...where })], {
            concurrency: 2,
          })
          const { facts, picture } = factsOf(call.tool, { ...input, path: snapshot.path }, shown?.ids ?? [], shown?.unknown ?? [], snapshot.scene, parts.lines, thread)
          pictures.set(callId, picture)
          return CardMessage.Read({ facts, threadId: thread, callId })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              CardMessage.Read({
                facts: {
                  path: '',
                  project: null,
                  title: '3D scene',
                  message: null,
                  subject: '',
                  kinds: [],
                  plates: [],
                  plateParts: 0,
                  plateSkipped: [],
                  cutFiles: [],
                  cutSkipped: [],
                  shopping: null,
                  unknown: [],
                  failed: describeError(error),
                },
                threadId: thread,
                callId,
              }),
            ),
          ),
        )
      }
    }),
  )
}

/** The still picture: the meshes read, a throwaway stage drawn once and freed; null when WebGL is not there. */
class Draw extends Command.Service<Draw>()('scene3d-assembly-card/Draw', { args: { callId: Schema.String }, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ callId }: { readonly callId: string }) =>
        Effect.gen(function* () {
          const known = drawn.get(callId)
          if (known !== undefined) return CardMessage.Drawn({ image: known })
          const picture = pictures.get(callId)
          if (picture === undefined) return CardMessage.Drawn({ image: null })
          const hidden = new Set(picture.hidden)
          const srcs = new Set<string>()
          for (const [id, object] of Object.entries(picture.scene.objects))
            if (object.type === 'mesh' && object.src !== undefined && !hidden.has(id)) srcs.add(object.src)
          const meshes = new Map<string, LoadedMesh>()
          yield* Effect.forEach(
            srcs,
            src =>
              client.invoke(scene3dMesh, { path: picture.path, ...picture.where, src }).pipe(
                Effect.map(read => {
                  meshes.set(src, { parts: read.parts.map(part => ({ name: part.name, colour: part.colour, positions: Mesh.decode(part.positions) })) })
                }),
                Effect.ignore,
              ),
            { concurrency: 4, discard: true },
          )
          const image = yield* Effect.sync(() => {
            const canvas = document.createElement('canvas')
            const stage = (() => {
              try {
                return createStage(canvas, { selected: () => {}, transformed: () => {}, moved: () => {} })
              } catch {
                return undefined
              }
            })()
            if (stage === undefined) return null
            try {
              stage.show({
                scene: picture.scene,
                selected: [],
                mode: 'translate',
                gizmo: false,
                flash: [],
                hidden: picture.hidden,
                ghosted: picture.ghosted,
                pointed: picture.pointed,
                hovered: [],
                labels: picture.labels,
                explode: picture.explode,
                meshOf: src => meshes.get(src),
              })
              return stage.snapshot(640, 360, picture.camera, picture.pointed.length > 0 ? picture.pointed : undefined)
            } catch {
              return null
            } finally {
              stage.dispose()
            }
          })
          drawn.set(callId, image)
          pictures.delete(callId)
          return CardMessage.Drawn({ image })
        }).pipe(oneAtATime, Effect.orElseSucceed(() => CardMessage.Drawn({ image: null })))
    }),
  )
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** The printed parts onto print plates (never sliced or printed); the first opens beside the thread. */
class MakePlate extends Command.Service<MakePlate>()('scene3d-assembly-card/MakePlate', {
  args: { threadId: Schema.String, plates: Facts.fields.plates, skipped: Schema.Array(Schema.String) },
  success: CardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: { readonly threadId: string; readonly plates: Facts['plates']; readonly skipped: ReadonlyArray<string> }) =>
        makePlates(client, args.threadId, args.plates).pipe(
          Effect.map(({ plates, tooBig }) =>
            CardMessage.Done({
              text: [
                plates.length === 0 ? 'No plate made.' : `${plural(plates.length, 'plate')} ready to slice: ${plates.map(plate => plate.name).join(', ')}.`,
                tooBig.length === 0 ? '' : `Too big for the bed: ${tooBig.join(', ')}.`,
                args.skipped.length === 0 ? '' : `No print file: ${args.skipped.join(', ')}.`,
              ]
                .filter(line => line !== '')
                .join(' '),
              plate: plates[0]?.path ?? null,
            }),
          ),
          Effect.catch(error => Effect.succeed(CardMessage.Failed({ text: `No plate: ${describeError(error)}` }))),
        )
    }),
  )
}

class SaveCuts extends Command.Service<SaveCuts>()('scene3d-assembly-card/SaveCuts', {
  args: { path: Schema.String, threadId: Schema.String, project: Schema.NullOr(Schema.String), files: Schema.Array(Schema.String), zipName: Schema.String },
  success: CardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return (args: {
        readonly path: string
        readonly threadId: string
        readonly project: string | null
        readonly files: ReadonlyArray<string>
        readonly zipName: string
      }) =>
        downloadCuts(
          client,
          { path: args.path, ...(args.project !== null ? { project: args.project } : args.threadId === '' ? {} : { thread: args.threadId }) },
          args.files,
          args.zipName,
        ).pipe(
          Effect.map(count => CardMessage.Done({ text: `${plural(count, 'cut file')} downloaded. Nothing was sent to the laser.`, plate: null })),
          Effect.catch(error => Effect.succeed(CardMessage.Failed({ text: `No download: ${describeError(error)}` }))),
        )
    }),
  )
}

class CopyShopping extends Command.Service<CopyShopping>()('scene3d-assembly-card/CopyShopping', { args: { text: Schema.String }, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed((args: { readonly text: string }) =>
      copyText(args.text).pipe(
        Effect.map(copied =>
          copied ? CardMessage.Done({ text: 'Shopping list copied.', plate: null }) : CardMessage.Failed({ text: 'The clipboard refused it: the browser keeps it from this page.' }),
        ),
      ),
    ),
  )
}

const Model = Schema.Struct({
  facts: Schema.NullOr(Facts),
  threadId: Schema.String,
  callId: Schema.String,
  /** undefined: still drawing; null: no picture (no WebGL, or nothing to draw). */
  image: Schema.UndefinedOr(Schema.NullOr(Schema.String)),
  busy: Schema.Boolean,
  notice: Schema.NullOr(Schema.Struct({ tone: Schema.Literals(['info', 'error']), text: Schema.String })),
})
type Model = typeof Model.Type
const Def = Html.component({ name: 'Scene3dAssemblyCard', model: Model, message: CardMessage, events: IslandEvents })

const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    maxWidth: '640px',
    padding: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  picture: css.class({ display: 'block', width: '100%', aspectRatio: '16 / 9', borderRadius: 'sm', backgroundColor: 'bg-inverse', cursor: 'pointer', objectFit: 'cover' }),
  head: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  name: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  message: css.class({ fontSize: 'sm', color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  line: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '22px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'full',
    fontSize: 'xs',
    color: 'fg',
  }),
  dot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75 }),
  error: css.class({ fontSize: 'xs', color: 'danger', overflowWrap: 'anywhere' }),
}

const open = ($: { readonly model: Model }) =>
  $.model.facts === null || $.model.facts.path === ''
    ? undefined
    : IslandEvents.RunCommand({
        command: viewSceneCommand.id.replace(/^page\./u, ''),
        input: { path: $.model.facts.path, threadId: $.model.threadId, ...($.model.facts.project === null ? {} : { project: $.model.facts.project }) },
      })

export const Scene3dAssemblyCardNoDeps = Def.make({
  init: $ => $.set({ facts: null, threadId: '', callId: '', image: undefined, busy: false, notice: null }).run(ReadCall.make()),
  update: {
    Read: ($, { facts, threadId, callId }) => {
      const next = { ...$.model, facts, threadId, callId }
      return facts === null || facts.failed !== null ? $.set({ ...next, image: null }) : $.set(next).run(Draw.make({ callId }))
    },
    Drawn: ($, { image }) => $.set({ ...$.model, image }),
    Opened: $ => {
      const event = open($)
      return event === undefined ? $.set($.model) : $.set($.model).emit(event)
    },
    PlateAsked: $ => {
      const facts = $.model.facts
      if (facts === null || $.model.busy) return $.set($.model)
      if (facts.plates.length === 0)
        return $.set({ ...$.model, notice: { tone: 'error', text: `No print file for ${facts.plateSkipped.join(', ') || 'these parts'}: give each part \`files.print\`.` } })
      return $.set({ ...$.model, busy: true, notice: null }).run(MakePlate.make({ threadId: $.model.threadId, plates: facts.plates, skipped: facts.plateSkipped }))
    },
    CutsAsked: $ => {
      const facts = $.model.facts
      if (facts === null || $.model.busy) return $.set($.model)
      if (facts.cutFiles.length === 0)
        return $.set({ ...$.model, notice: { tone: 'error', text: `No cut file for ${facts.cutSkipped.join(', ') || 'these parts'}: give each part \`files.cut\`.` } })
      return $.set({ ...$.model, busy: true, notice: null }).run(
        SaveCuts.make({
          path: facts.path,
          threadId: $.model.threadId,
          project: facts.project,
          files: facts.cutFiles,
          zipName: `${slug(sceneBaseName(facts.path))}-cuts.zip`,
        }),
      )
    },
    ShoppingAsked: $ => ($.model.facts?.shopping == null ? $.set($.model) : $.set($.model).run(CopyShopping.make({ text: $.model.facts.shopping }))),
    Done: ($, { text, plate }) => {
      const next = $.set({ ...$.model, busy: false, notice: { tone: 'info', text } })
      return plate === null ? next : next.emit(IslandEvents.OpenPanel({ kind: 'print3d.viewer', params: { path: plate, threadId: $.model.threadId }, beside: true }))
    },
    Failed: ($, { text }) => $.set({ ...$.model, busy: false, notice: { tone: 'error', text } }),
  },
  view: (h, model) => {
    const facts = model.facts
    if (facts === null) return h.span.attr('hidden', '')
    if (facts.failed !== null)
      return h.div.class(styles.card).attr('data-scene3d-assembly-card', '').children(h.span.class(styles.error).children(`3D scene: ${facts.failed}`))
    const cutCount = facts.cutFiles.length
    return h.div
      .class(styles.card)
      .attr('data-scene3d-assembly-card', facts.path)
      .children(
        model.image === undefined
          ? h.div.class(styles.picture).attr('aria-busy', 'true')
          : model.image === null
            ? null
            : h.img
                .class(styles.picture)
                .attr('src', model.image)
                .attr('alt', `${facts.title}: ${facts.subject}`)
                .attr('title', 'Open in 3D')
                .on('click', CardMessage.Opened()),
        h.div.class(styles.head).children(
          h.span.class(styles.name).children(facts.title),
          facts.message === null ? null : h.span.class(styles.message).children(facts.message),
          h.span.class(styles.line).children(facts.subject),
          facts.unknown.length === 0 ? null : h.span.class(styles.line).children(`Not found: ${facts.unknown.join(', ')}`),
        ),
        facts.kinds.length === 0
          ? null
          : h.div.class(styles.chips).children(
              ...facts.kinds.map(kind =>
                h.span
                  .key(kind.key)
                  .class(styles.chip)
                  .children(h.span.class(styles.dot).attr('style', `background:${kind.color ?? '#888'}`), `${kind.label} · ${kind.qty}`),
              ),
            ),
        h.div.class(styles.actions).children(
          h.button
            .attr('type', 'button')
            .attr('data-scene3d-open', facts.path)
            .class(buttonClasses.secondarySm)
            .on('click', CardMessage.Opened())
            .children('Open in 3D'),
          facts.plateParts === 0 && facts.plateSkipped.length === 0
            ? null
            : h.button
                .attr('type', 'button')
                .attr('data-scene3d-card-plate', '')
                .attr('disabled', model.busy ? '' : undefined)
                .class(buttonClasses.secondarySm)
                .on('click', CardMessage.PlateAsked())
                .children(`Print plate (${facts.plateParts})`),
          cutCount === 0 && facts.cutSkipped.length === 0
            ? null
            : h.button
                .attr('type', 'button')
                .attr('data-scene3d-card-cuts', '')
                .attr('disabled', model.busy ? '' : undefined)
                .class(buttonClasses.secondarySm)
                .on('click', CardMessage.CutsAsked())
                .children(`Cut files (${cutCount})`),
          facts.shopping === null
            ? null
            : h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', CardMessage.ShoppingAsked()).children('Copy shopping list'),
        ),
        model.notice === null ? null : h.span.class(model.notice.tone === 'error' ? styles.error : styles.line).attr('role', 'status').children(model.notice.text),
      )
  },
})

export const Scene3dAssemblyCard = Scene3dAssemblyCardNoDeps.pipe(
  Component.provide([ReadCall.layer, Draw.layer, MakePlate.layer, SaveCuts.layer, CopyShopping.layer], { local: true }),
)

export default { component: Scene3dAssemblyCard, events: IslandEvents } satisfies IslandModule
