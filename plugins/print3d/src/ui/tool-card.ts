import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Schema } from 'effect'
import { viewModelCommand } from '../ui-metadata.ts'

/**
 * The card under an agent's `print3d.models` or `print3d.slice` row (`timeline.card:<tool>`): what the call showed in
 * one line — a model's parts and triangles, or a slice's time, layers and grams per filament with their colours — and
 * the one button that opens the 3D view on that file in the right dock (**Open 3D view**, **Open slice**). It reads the
 * call from the thread (`messages.list`, newest first, by the slot's `callId`), so nothing is stored for it; with the
 * threads plugin off the card draws nothing and the row stays the generic one.
 *
 * DSH's transcript cards (`cards.tsx`: the model preview card, the slice card with Print…) are the reference; the 3D
 * view itself stays in its panel here rather than inside the transcript, so a thread scrolls without a WebGL context
 * per call.
 */

const CardFilament = Schema.Struct({
  index: Schema.Int,
  material: Schema.NullOr(Schema.String),
  colour: Schema.NullOr(Schema.String),
  grams: Schema.NullOr(Schema.Number),
})

/** The fields of the call the card draws, decoded leniently: an older answer missing one still draws the rest. */
const Facts = Schema.Struct({
  tool: Schema.String,
  /** The file the button opens: the model, or the sliced `.gcode.3mf`. */
  file: Schema.String,
  name: Schema.String,
  line: Schema.String,
  filaments: Schema.Array(CardFilament),
  failed: Schema.Boolean,
})
type Facts = typeof Facts.Type

const CardMessage = UiSchema.TaggedEnum({
  Read: { facts: Schema.NullOr(Facts), threadId: Schema.String },
  Opened: {},
})

const ToolCall = Schema.Struct({ _tag: Schema.Literal('ToolCall'), callId: Schema.String, tool: Schema.String, input: Schema.Json })
const ToolResult = Schema.Struct({ _tag: Schema.Literal('ToolResult'), callId: Schema.String, output: Schema.Json, isError: Schema.Boolean })
const PathInput = Schema.Struct({ path: Schema.String })

/** One finished call of a print3d tool, as the thread holds it. */
export interface FinishedCall {
  readonly tool: string
  readonly input: Schema.Json
  readonly output: Schema.Json
  readonly isError: boolean
}
const Page = Schema.Struct({ messages: Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Unknown) })) })

const ModelAnswer = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  triangles: Schema.Number,
  parts: Schema.Array(Schema.Unknown),
  format: Schema.String,
})
const SliceAnswer = Schema.Struct({
  output: Schema.String,
  name: Schema.String,
  printer: Schema.String,
  process: Schema.String,
  time: Schema.NullOr(Schema.String),
  layers: Schema.NullOr(Schema.Number),
  grams: Schema.NullOr(Schema.Number),
  filaments: Schema.Array(CardFilament),
})

/** What the slot's call answered, in the card's words; null when the call is not found or did not answer yet. */
export const factsOf = ({ tool, input, output, isError }: FinishedCall): Facts | null => {
  if (isError) {
    const path = Option.getOrUndefined(Schema.decodeUnknownOption(PathInput)(input))?.path ?? ''
    return { tool, file: path, name: path.split('/').at(-1) ?? path, line: 'The call failed; the row above says why.', filaments: [], failed: true }
  }
  if (tool === 'print3d.slice') {
    const slice = Option.getOrUndefined(Schema.decodeUnknownOption(SliceAnswer)(output))
    if (slice === undefined) return null
    const numbers = [slice.time, slice.layers === null ? null : `${slice.layers} layers`, slice.grams === null ? null : `${slice.grams} g`].filter(
      part => part !== null,
    )
    return { tool, file: slice.output, name: slice.name, line: [...numbers, slice.process].join(' · '), filaments: [...slice.filaments], failed: false }
  }
  const model = Option.getOrUndefined(Schema.decodeUnknownOption(ModelAnswer)(output))
  if (model === undefined) return null
  return {
    tool,
    file: model.path,
    name: model.name,
    line: `${model.format.toUpperCase()} · ${model.triangles.toLocaleString('en')} triangles · ${model.parts.length} part(s)`,
    filaments: [],
    failed: false,
  }
}

class ReadCall extends Command.Service<ReadCall>()('print3d-card/ReadCall', { args: {}, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      return () =>
        Effect.gen(function* () {
          const thread = params['threadId'] ?? ''
          const callId = params['callId'] ?? ''
          if (thread === '' || callId === '') return CardMessage.Read({ facts: null, threadId: thread })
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
          if (call === undefined || result === undefined) return CardMessage.Read({ facts: null, threadId: thread })
          return CardMessage.Read({ facts: factsOf({ tool: call.tool, input: call.input, output: result.output, isError: result.isError }), threadId: thread })
        }).pipe(Effect.orElseSucceed(() => CardMessage.Read({ facts: null, threadId: params['threadId'] ?? '' })))
    }),
  )
}

const Model = Schema.Struct({ facts: Schema.NullOr(Facts), threadId: Schema.String })
const Def = Html.component({ name: 'Print3dToolCard', model: Model, message: CardMessage, events: IslandEvents })

const styles = {
  card: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    flexWrap: 'wrap',
    minWidth: 0,
    padding: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 200px' }),
  name: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  line: css.class({ fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  swatches: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  swatchRow: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  swatch: css.class({
    display: 'inline-block',
    width: '10px',
    height: '10px',
    borderRadius: 'xs',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
  }),
}

export const Print3dToolCardNoDeps = Def.make({
  init: $ => $.set({ facts: null, threadId: '' }).run(ReadCall.make()),
  update: {
    Read: ($, { facts, threadId }) => $.set({ facts, threadId }),
    Opened: $ =>
      $.model.facts === null
        ? $.set($.model)
        : // The declared page command, so the panel opens where its kind says (the right dock), as from the palette.
          $.set($.model).emit(
            IslandEvents.RunCommand({ command: viewModelCommand.id.replace(/^page\./u, ''), input: { path: $.model.facts.file, threadId: $.model.threadId } }),
          ),
  },
  view: (h, model) => {
    const facts = model.facts
    if (facts === null) return h.span.attr('hidden', '')
    const slice = facts.tool === 'print3d.slice'
    return h.div
      .class(styles.card)
      .attr('data-print3d-card', facts.tool)
      .children(
        h.div.class(styles.text).children(
          h.span.class(styles.name).children(facts.name),
          h.span.class(styles.line).children(facts.line),
          facts.filaments.length === 0
            ? null
            : h.span.class(styles.swatches).children(
                ...facts.filaments.map(filament =>
                  h.span
                    .key(String(filament.index))
                    .class(styles.swatchRow)
                    .children(
                      h.span
                        .class(styles.swatch)
                        .attr('style', `background:${filament.colour ?? 'transparent'}`)
                        .attr('aria-hidden', 'true'),
                      `${filament.index} · ${filament.material ?? '?'}${filament.grams === null ? '' : ` · ${filament.grams} g`}`,
                    ),
                ),
              ),
        ),
        facts.failed || facts.file === ''
          ? null
          : h.button
              .attr('type', 'button')
              .attr('data-print3d-open', facts.file)
              .class(buttonClasses.secondarySm)
              .on('click', CardMessage.Opened())
              .children(slice ? 'Open slice' : 'Open 3D view'),
      )
  },
})

export const Print3dToolCard = Print3dToolCardNoDeps.pipe(Component.provide([ReadCall.layer], { local: true }))

export default { component: Print3dToolCard, events: IslandEvents } satisfies IslandModule
