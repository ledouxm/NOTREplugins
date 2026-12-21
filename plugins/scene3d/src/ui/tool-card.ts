import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Schema } from 'effect'
import { viewSceneCommand } from '../ui-metadata.ts'

/**
 * The card under an agent's `scene3d.create`, `patch`, `write` or `read` row (`timeline.card:<tool>`): the scene, what
 * the call changed, the conflicts it settled if any, and the one button that opens the scene live in the group in use. It
 * reads the call from the thread (`messages.list`, by the slot's `callId`), so nothing is stored for it.
 */

const Facts = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  line: Schema.String,
  conflicts: Schema.Array(Schema.String),
  failed: Schema.Boolean,
})
type Facts = typeof Facts.Type

const CardMessage = UiSchema.TaggedEnum({
  Read: { facts: Schema.NullOr(Facts), threadId: Schema.String },
  Opened: {},
})

const ToolCall = Schema.Struct({ _tag: Schema.Literal('ToolCall'), callId: Schema.String, tool: Schema.String, input: Schema.Json })
const ToolResult = Schema.Struct({ _tag: Schema.Literal('ToolResult'), callId: Schema.String, output: Schema.Json, isError: Schema.Boolean })
const Page = Schema.Struct({ messages: Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Unknown) })) })
const PathInput = Schema.Struct({ path: Schema.String })

const Answer = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  revision: Schema.String,
  scene: Schema.Struct({ title: Schema.optionalKey(Schema.String), objects: Schema.Record(Schema.String, Schema.Unknown) }),
  summary: Schema.optionalKey(Schema.String),
  merged: Schema.optionalKey(Schema.Boolean),
  conflicts: Schema.optionalKey(
    Schema.Array(Schema.Struct({ object: Schema.String, field: Schema.String, kept: Schema.String, by: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  ),
})

export interface FinishedCall {
  readonly tool: string
  readonly input: Schema.Json
  readonly output: Schema.Json
  readonly isError: boolean
}

/** What the slot's call answered, in the card's words; null when it is not found or did not answer yet. */
export const factsOf = ({ tool, input, output, isError }: FinishedCall): Facts | null => {
  if (isError) {
    const path = Option.getOrUndefined(Schema.decodeUnknownOption(PathInput)(input))?.path ?? ''
    return { path, name: path.split('/').at(-1) ?? path, line: 'The call failed; the row above says why.', conflicts: [], failed: true }
  }
  const answer = Option.getOrUndefined(Schema.decodeUnknownOption(Answer)(output))
  if (answer === undefined) return null
  const count = Object.keys(answer.scene.objects).length
  const objects = `${count} object${count === 1 ? '' : 's'}`
  const what = tool === 'scene3d.read' ? objects : `${answer.summary ?? 'saved'} · ${objects}${answer.merged === true ? ' · merged with others’ edits' : ''}`
  return {
    path: answer.path,
    name: answer.scene.title === undefined ? answer.name : `${answer.scene.title} (${answer.name})`,
    line: what,
    conflicts: (answer.conflicts ?? []).map(
      conflict => `${conflict.object}${conflict.field === '*' ? '' : `.${conflict.field}`}: kept ${conflict.kept}${conflict.by == null ? '' : ` (other: ${conflict.by})`}`,
    ),
    failed: false,
  }
}

class ReadCall extends Command.Service<ReadCall>()('scene3d-card/ReadCall', { args: {}, success: CardMessage }) {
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
const Def = Html.component({ name: 'Scene3dToolCard', model: Model, message: CardMessage, events: IslandEvents })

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
  line: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  conflict: css.class({ fontSize: 'xs', color: 'fg', overflowWrap: 'anywhere' }),
}

export const Scene3dToolCardNoDeps = Def.make({
  init: $ => $.set({ facts: null, threadId: '' }).run(ReadCall.make()),
  update: {
    Read: ($, { facts, threadId }) => $.set({ facts, threadId }),
    Opened: $ =>
      $.model.facts === null
        ? $.set($.model)
        : $.set($.model).emit(
            IslandEvents.RunCommand({ command: viewSceneCommand.id.replace(/^page\./u, ''), input: { path: $.model.facts.path, threadId: $.model.threadId } }),
          ),
  },
  view: (h, model) => {
    const facts = model.facts
    if (facts === null) return h.span.attr('hidden', '')
    return h.div
      .class(styles.card)
      .attr('data-scene3d-card', facts.path)
      .children(
        h.div.class(styles.text).children(
          h.span.class(styles.name).children(facts.name),
          h.span.class(styles.line).children(facts.line),
          ...facts.conflicts.slice(0, 4).map(conflict => h.span.key(conflict).class(styles.conflict).children(`Conflict · ${conflict}`)),
        ),
        facts.failed || facts.path === ''
          ? null
          : h.button
              .attr('type', 'button')
              .attr('data-scene3d-open', facts.path)
              .class(buttonClasses.secondarySm)
              .on('click', CardMessage.Opened())
              .children('Open the scene'),
      )
  },
})

export const Scene3dToolCard = Scene3dToolCardNoDeps.pipe(Component.provide([ReadCall.layer], { local: true }))

export default { component: Scene3dToolCard, events: IslandEvents } satisfies IslandModule
