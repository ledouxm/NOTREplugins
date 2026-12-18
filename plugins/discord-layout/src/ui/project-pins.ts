import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'

/**
 * The project panel's pinned views (owner 2026-12-11), between the project's head and its Threads: Discord's channels a
 * server keeps above its chat, Slack's channel bookmarks. Files comes first on every project (the project's folder in
 * the Files panel); under it, the links pinned to the project, the same ones the project dashboard beside a thread
 * shows (`projectDashboard.*`, one store), and the category's + lists every view the plugins declare under a filter
 * field: a press pins one. The dashboard's operations are called by id, so without the project-dashboard plugin the
 * section keeps Files and has no +.
 */

const JsonObject = Schema.Record(Schema.String, Schema.Json)

const Pin = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.NullOr(Schema.String),
  command: Schema.String,
  input: JsonObject,
})
export type Pin = typeof Pin.Type

const Destination = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  description: Schema.String,
  icon: Schema.NullOr(Schema.String),
  keywords: Schema.String,
})
export type Destination = typeof Destination.Type

const decodePins = Schema.decodeUnknownEffect(Schema.Struct({ links: Schema.Array(Pin) }))
const decodeDestinations = Schema.decodeUnknownEffect(Schema.Struct({ destinations: Schema.Array(Destination) }))

/** Files on the project's folder: what every project keeps at hand, pinned or not. */
export const filesPin = (project: string) => IslandEvents.RunCommand({ command: 'toolscore.files.browse', input: { path: project } })

export const PinsMessage = UiSchema.TaggedEnum({
  Loaded: { pins: Schema.Array(Pin) },
  /** The project dashboard is off or failed: Files only, no +. */
  Unavailable: {},
  PressedFiles: {},
  Pressed: { command: Schema.String, input: JsonObject },
  PressedUnpin: { link: Schema.String },
  OpenedPicker: { open: Schema.Boolean },
  LoadedDestinations: { destinations: Schema.Array(Destination) },
  TypedQuery: { value: Schema.String },
  Picked: { kind: Schema.String },
  Changed: {},
  ChangeFailed: { message: Schema.String },
  Focused: {},
})
export type PinsMessage = typeof PinsMessage.Type

export class LoadPins extends Command.Service<LoadPins>()('discord-layout/pins/Load', {
  args: { project: Schema.String },
  success: PinsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ project }) =>
          client.invokeById('projectDashboard.get', { project }).pipe(
            Effect.flatMap(decodePins),
            Effect.map(answer => PinsMessage.Loaded({ pins: answer.links })),
            Effect.orElseSucceed(() => PinsMessage.Unavailable()),
          ),
    ),
  )
}

export class LoadDestinations extends Command.Service<LoadDestinations>()('discord-layout/pins/Destinations', {
  args: {},
  success: PinsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => () =>
        client.invokeById('projectDashboard.destinations', {}).pipe(
          Effect.flatMap(decodeDestinations),
          Effect.match({
            onSuccess: answer => PinsMessage.LoadedDestinations({ destinations: answer.destinations }),
            onFailure: error =>
              PinsMessage.ChangeFailed({
                message: `The views could not be listed (${describeError(error)}).`,
              }),
          }),
        ),
    ),
  )
}

export class PinView extends Command.Service<PinView>()('discord-layout/pins/Pin', {
  args: { project: Schema.String, kind: Schema.String },
  success: PinsMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ project, kind }) =>
          client.invokeById('projectDashboard.addLink', { project, kind }).pipe(
            Effect.match({
              onSuccess: () => PinsMessage.Changed(),
              onFailure: error =>
                PinsMessage.ChangeFailed({
                  message: `The view was not pinned (${describeError(error)}).`,
                }),
            }),
          ),
    ),
  )
}

export class Unpin extends Command.Service<Unpin>()('discord-layout/pins/Unpin', {
  args: { project: Schema.String, link: Schema.String },
  success: PinsMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ project, link }) =>
          client.invokeById('projectDashboard.removeLink', { project, link }).pipe(
            Effect.match({
              onSuccess: () => PinsMessage.Changed(),
              onFailure: error =>
                PinsMessage.ChangeFailed({
                  message: `The link was not unpinned (${describeError(error)}). Retry.`,
                }),
            }),
          ),
    ),
  )
}

const Model = Schema.Struct({
  /** `null` while the first read runs. */
  pins: Schema.NullOr(Schema.Array(Pin)),
  /** The project dashboard answered: pins can be added and removed. */
  pinnable: Schema.Boolean,
  picker: Schema.Boolean,
  destinations: Schema.NullOr(Schema.Array(Destination)),
  query: Schema.String,
  notice: Schema.String,
})
type Model = typeof Model.Type

const PickerField = Html.ref('DiscordPinsPickerField', 'input')

/** The views the picker offers: not pinned yet, every typed word in their words. */
export const offered = (model: Pick<Model, 'pins' | 'destinations' | 'query'>): ReadonlyArray<Destination> => {
  const words = model.query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  const pinned = new Set(
    (model.pins ?? []).flatMap(pin => (pin.command === 'page.panel.open' && typeof pin.input['kind'] === 'string' ? [pin.input['kind']] : [])),
  )
  return (model.destinations ?? []).filter(destination => !pinned.has(destination.kind) && words.every(word => destination.keywords.includes(word)))
}

/** A pin's glyph by the icon name its view declares; the link glyph when the page knows none. */
const iconOf = (name: string | null): string =>
  name === null ? iconMasks.link : (Object.entries(iconMasks).find(([key]) => key === name)?.[1] ?? iconMasks.link)

// Discord's channel row: the glyph, the name, muted until hovered.
const row = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '30px',
  paddingInline: 1.25,
  border: 'none',
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'sm',
  textAlign: 'left',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  _focusVisible: {
    outlineWidth: '2px',
    outlineStyle: 'solid',
    outlineColor: 'focus',
    outlineOffset: '-2px',
  },
} as const

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, marginBottom: 1 }),
  category: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, paddingLeft: 1.25 }),
  categoryLabel: css.class({
    flex: 1,
    minWidth: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'semibold',
    textTransform: 'uppercase',
  }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
  }),
  item: css.class({ position: 'relative', display: 'flex', alignItems: 'center' }),
  pin: css.class(row, { paddingRight: 4 }),
  icon: css.class({ flex: 'none', width: '16px', height: '16px' }),
  title: css.class({ flex: 1, minWidth: 0 }),
  // Linear's hover-only row action: always reachable by keyboard (focus shows it) and on a touch screen.
  unpin: css.class({
    position: 'absolute',
    right: '2px',
    opacity: 0,
    _groupHover: { opacity: 1 },
    _focusVisible: { opacity: 1 },
    touch: { opacity: 1 },
  }),
  picker: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    marginInline: 0.5,
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  field: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'xs',
    _focusVisible: {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: 'focus',
      outlineOffset: '-1px',
    },
    touch: { minHeight: '44px' },
  }),
  options: css.class({
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '240px',
    overflowY: 'auto',
    margin: 0,
    padding: 0,
    listStyle: 'none',
  }),
  option: css.class(row, { fontSize: 'xs', color: 'fg' }),
  optionText: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }),
  optionDetail: css.class({ color: 'fg-subtle' }),
  note: css.class({ margin: 0, paddingInline: 1.25, color: 'fg-muted', fontSize: 'xs' }),
  error: css.class({ margin: 0, paddingInline: 1.25, color: 'danger-ink', fontSize: 'xs' }),
}

type H = Html.H<PinsMessage>

const pickerView = (h: H, model: Model) => {
  const options = offered(model)
  return h.div
    .class(styles.picker)
    .attr('data-project-pins', 'picker')
    .on('keydown', ({ key }) => (key === 'Escape' ? PinsMessage.OpenedPicker({ open: false }) : undefined))
    .children(
      h.input
        .class(styles.field)
        .attr('type', 'search')
        .attr('placeholder', 'Find a view to pin…')
        .attr('aria-label', 'Find a view to pin')
        .attr('data-project-pins', 'picker-field')
        .ref(PickerField)
        .value(model.query)
        .on('input', ({ value }) => PinsMessage.TypedQuery({ value }))
        .on('keydown', ({ key }) => {
          const first = options[0]
          return key === 'Enter' && first !== undefined ? PinsMessage.Picked({ kind: first.kind }) : undefined
        }),
      model.destinations === null
        ? h.p.class(styles.note).attr('aria-busy', 'true').children('Listing the views…')
        : options.length === 0
          ? h.p.class(styles.note).children(model.query.trim() === '' ? 'Every view is already pinned.' : 'No view matches. Try another word.')
          : h.ul
              .class(styles.options)
              .attr('aria-label', 'Views to pin')
              .children(
                ...options.map(destination =>
                  h.li.key(destination.kind).children(
                    h.button
                      .attr('type', 'button')
                      .class(classes(styles.option, phoneTargets))
                      .attr('data-project-pins-destination', destination.kind)
                      .on('click', PinsMessage.Picked({ kind: destination.kind }))
                      .children(
                        h.span.class(classes(styles.icon, iconOf(destination.icon))).attr('aria-hidden', 'true'),
                        h.span
                          .class(styles.optionText)
                          .children(
                            h.span.class(truncate).children(destination.title),
                            destination.description === '' ? null : h.span.class(classes(styles.optionDetail, truncate)).children(destination.description),
                          ),
                      ),
                  ),
                ),
              ),
    )
}

const Def = Html.component({
  name: 'DiscordProjectPins',
  props: Schema.Struct({ project: Schema.String }),
  model: Model,
  message: PinsMessage,
  events: IslandEvents,
})

/** The project's pinned views, keyed by the project by its head: a pick of another project reads its own. */
export const ProjectPinsNoDeps = Def.make({
  init: $ =>
    $.set({
      pins: null,
      pinnable: false,
      picker: false,
      destinations: null,
      query: '',
      notice: '',
    }).run(LoadPins.make({ project: $.props.project })),
  update: {
    Loaded: ($, { pins }) => $.evolve({ pins, pinnable: true }),
    Unavailable: $ => $.evolve({ pins: [], pinnable: false, picker: false }),
    PressedFiles: $ => $.emit(filesPin($.props.project)),
    // A pin runs its page command like a palette row: the shell's names leave out `page.`.
    Pressed: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command: command.replace(/^page\./u, ''), input })),
    PressedUnpin: ($, { link }) => $.evolve({ notice: '' }).run(Unpin.make({ project: $.props.project, link })),
    OpenedPicker: ($, { open }) => {
      if (!open) return $.evolve({ picker: false, query: '' })
      const opened = $.evolve({ picker: true, query: '', notice: '' }).run(HtmlCommand.focus(PickerField, () => PinsMessage.Focused()))
      return $.model.destinations === null ? opened.run(LoadDestinations.make()) : opened
    },
    LoadedDestinations: ($, { destinations }) => $.evolve({ destinations }),
    TypedQuery: ($, { value }) => $.evolve({ query: value }),
    Picked: ($, { kind }) => $.evolve({ picker: false, query: '' }).run(PinView.make({ project: $.props.project, kind })),
    Changed: $ => $.run(LoadPins.make({ project: $.props.project })),
    ChangeFailed: ($, { message }) => $.evolve({ notice: message }),
    Focused: $ => $,
  },
  view: (h, model) => {
    const editable = model.pinnable && !viewer.guest()
    return h.section
      .class(styles.section)
      .attr('data-project-pins', '')
      .attr('aria-labelledby', 'project-pins-category')
      .children(
        h.div.class(styles.category).children(
          h.span.class(styles.categoryLabel).attr('id', 'project-pins-category').children('Pinned'),
          editable
            ? h.button
                .attr('type', 'button')
                .attr('id', 'project-pins-add')
                .class(buttonClasses.iconSm)
                .attr('aria-label', 'Pin a view to this project')
                .attr('data-tip', 'Pin a view to this project')
                .attr('aria-expanded', String(model.picker))
                .on('click', PinsMessage.OpenedPicker({ open: !model.picker }))
                .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true'))
            : null,
        ),
        model.picker ? pickerView(h, model) : null,
        h.ul
          .class(styles.list)
          .attr('aria-label', 'Pinned views')
          .children(
            h.li
              .key('files')
              .class(styles.item)
              .children(
                h.button
                  .attr('type', 'button')
                  .class(classes(styles.pin, phoneTargets))
                  .attr('data-project-pin', 'files')
                  .on('click', PinsMessage.PressedFiles())
                  .children(
                    h.span.class(classes(styles.icon, iconMasks.folder)).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.title, truncate)).children('Files'),
                  ),
              ),
            ...(model.pins ?? []).map(pin =>
              h.li
                .key(pin.id)
                .class(classes('group', styles.item))
                .children(
                  h.button
                    .attr('type', 'button')
                    .class(classes(styles.pin, phoneTargets))
                    .attr('data-project-pin', pin.id)
                    .on('click', PinsMessage.Pressed({ command: pin.command, input: pin.input }))
                    .children(
                      h.span.class(classes(styles.icon, iconOf(pin.icon))).attr('aria-hidden', 'true'),
                      h.span.class(classes(styles.title, truncate)).children(pin.title),
                    ),
                  editable
                    ? h.button
                        .attr('type', 'button')
                        .class(classes(buttonClasses.iconSm, styles.unpin))
                        .attr('aria-label', `Unpin ${pin.title}`)
                        .attr('data-tip', 'Unpin')
                        .attr('data-project-pins', 'unpin')
                        .on('click', PinsMessage.PressedUnpin({ link: pin.id }))
                        .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true'))
                    : null,
                ),
            ),
          ),
        model.notice === '' ? null : h.p.class(styles.error).attr('role', 'alert').children(model.notice),
      )
  },
})

/** Each project panel keeps its own pins (`local`): two lists never share a picker. */
export const ProjectPins = ProjectPinsNoDeps.pipe(
  Component.provide([LoadPins.layer, LoadDestinations.layer, PinView.layer, Unpin.layer], {
    local: true,
  }),
)
