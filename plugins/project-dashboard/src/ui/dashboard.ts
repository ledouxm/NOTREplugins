import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema } from 'effect'
import {
  Dashboard,
  DashboardDestination,
  projectDashboardAddLink,
  projectDashboardCustomize,
  projectDashboardDestinations,
  projectDashboardGet,
  projectDashboardRemoveLink,
} from '../contracts.ts'

/**
 * The project's dashboard at the top of the thread's context column (owner 2026-12-07). Slack's channel bookmarks and
 * Linear's project resources: the links a person pinned, one row each, opened in one press; `+ Add link` lists the views
 * the plugins declare under a filter field, and a press pins one (two clicks, no prompt). Customize opens a composer in a
 * dialog whose Start begins a thread in the same folder that changes the dashboard, while this thread stays on screen.
 *
 * It reads the dashboard once at mount and after each change it makes; a thread in no folder draws nothing.
 */

const Destinations = Schema.Array(DashboardDestination)

export const DashboardMessage = UiSchema.TaggedEnum({
  Loaded: { dashboard: Dashboard },
  Failed: { message: Schema.String },
  Retried: {},
  PressedLink: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  PressedRemove: { link: Schema.String },
  OpenedPicker: { open: Schema.Boolean },
  LoadedDestinations: { destinations: Destinations },
  TypedQuery: { value: Schema.String },
  PickedDestination: { kind: Schema.String },
  Changed: {},
  ChangeFailed: { message: Schema.String },
  OpenedCustomize: { open: Schema.Boolean },
  TypedRequest: { value: Schema.String },
  Submitted: {},
  Started: { threadId: Schema.String, title: Schema.String },
  StartFailed: { message: Schema.String },
  PressedStarted: {},
  Focused: {},
})
type DashboardMessage = typeof DashboardMessage.Type

export class LoadDashboard extends Command.Service<LoadDashboard>()('project-dashboard/Load', { args: {}, success: DashboardMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''
      return () =>
        thread === ''
          ? Effect.succeed(DashboardMessage.Loaded({ dashboard: { project: null, name: '', links: [] } }))
          : client.invoke(projectDashboardGet, { thread }).pipe(
              Effect.match({
                onSuccess: dashboard => DashboardMessage.Loaded({ dashboard }),
                onFailure: error => DashboardMessage.Failed({ message: `The dashboard could not be read (${describeError(error)}).` }),
              }),
            )
    }),
  )
}

export class LoadDestinations extends Command.Service<LoadDestinations>()('project-dashboard/Destinations', {
  args: {},
  success: DashboardMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () =>
        client.invoke(projectDashboardDestinations, {}).pipe(
          Effect.match({
            onSuccess: answer => DashboardMessage.LoadedDestinations({ destinations: answer.destinations }),
            onFailure: error => DashboardMessage.ChangeFailed({ message: `The views could not be listed (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

export class AddLink extends Command.Service<AddLink>()('project-dashboard/Add', { args: { kind: Schema.String }, success: DashboardMessage, mode: 'queue' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''
      return ({ kind }) =>
        client.invoke(projectDashboardAddLink, { thread, kind }).pipe(
          Effect.match({
            onSuccess: () => DashboardMessage.Changed(),
            onFailure: error => DashboardMessage.ChangeFailed({ message: `The link was not pinned (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

export class RemoveLink extends Command.Service<RemoveLink>()('project-dashboard/Remove', {
  args: { link: Schema.String },
  success: DashboardMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''
      return ({ link }) =>
        client.invoke(projectDashboardRemoveLink, { thread, link }).pipe(
          Effect.match({
            onSuccess: () => DashboardMessage.Changed(),
            onFailure: error => DashboardMessage.ChangeFailed({ message: `The link was not unpinned (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

export class Customize extends Command.Service<Customize>()('project-dashboard/Customize', {
  args: { request: Schema.String },
  success: DashboardMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''
      return ({ request }) =>
        client.invoke(projectDashboardCustomize, { thread, request }).pipe(
          Effect.match({
            onSuccess: started => DashboardMessage.Started({ threadId: started.threadId, title: started.title }),
            onFailure: error => DashboardMessage.StartFailed({ message: `The thread did not start (${describeError(error)}). Your words are kept: retry.` }),
          }),
        )
    }),
  )
}

const Model = Schema.Struct({
  dashboard: Schema.NullOr(Dashboard),
  error: Schema.String,
  picker: Schema.Boolean,
  destinations: Schema.NullOr(Destinations),
  query: Schema.String,
  notice: Schema.String,
  customizing: Schema.Boolean,
  request: Schema.String,
  busy: Schema.Boolean,
  started: Schema.NullOr(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
})
type Model = typeof Model.Type

/** The filter field takes the focus as the picker opens, the composer's field as the dialog opens. */
const PickerField = Html.ref('ProjectDashboardPickerField', 'input')
const RequestField = Html.ref('ProjectDashboardRequest', 'textarea')
const CustomizeButton = Html.ref('ProjectDashboardCustomize', 'button')

const row = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '28px',
  paddingInline: 1,
  border: 'none',
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  fontSize: 'xs',
  textAlign: 'left',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
} as const

const styles = {
  block: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    paddingTop: 1,
    paddingBottom: 1,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  head: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '28px' }),
  name: css.class({
    flex: 1,
    minWidth: 0,
    color: 'fg',
    fontSize: 'sm',
    fontWeight: 'semibold',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({ position: 'relative', display: 'flex', alignItems: 'center' }),
  link: css.class(row, { paddingRight: 4 }),
  linkTitle: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // Linear's hover-only row action: always reachable by keyboard (focus shows it) and on a touch screen.
  remove: css.class({
    position: 'absolute',
    right: '2px',
    opacity: 0,
    _groupHover: { opacity: 1 },
    _focusVisible: { opacity: 1 },
    touch: { opacity: 1 },
  }),
  add: css.class(row, { color: 'fg-muted' }),
  picker: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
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
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-1px' },
  }),
  options: css.class({ display: 'flex', flexDirection: 'column', maxHeight: '240px', overflowY: 'auto', margin: 0, padding: 0, listStyle: 'none' }),
  option: css.class(row),
  optionText: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }),
  optionDetail: css.class({ color: 'fg-subtle', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  note: css.class({ margin: 0, paddingInline: 1, color: 'fg-muted', fontSize: 'xs' }),
  textarea: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '120px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    resize: 'vertical',
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-1px' },
  }),
  lead: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  error: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs' }),
}

/** A link's glyph by the icon name its view declares; the link glyph when the page knows none. */
const iconOf = (name: string | null): string =>
  name === null ? iconMasks.link : (Object.entries(iconMasks).find(([key]) => key === name)?.[1] ?? iconMasks.link)

const shown = (model: Model): ReadonlyArray<typeof DashboardDestination.Type> => {
  const words = model.query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  const pinned = new Set(
    (model.dashboard?.links ?? []).flatMap(link => (link.command === 'page.panel.open' && typeof link.input['kind'] === 'string' ? [link.input['kind']] : [])),
  )
  return (model.destinations ?? []).filter(destination => !pinned.has(destination.kind) && words.every(word => destination.keywords.includes(word)))
}

type H = Html.H<DashboardMessage>

const pickerView = (h: H, model: Model) => {
  const options = shown(model)
  return h.div
    .class(styles.picker)
    .attr('data-dashboard', 'picker')
    .on('keydown', ({ key }) => (key === 'Escape' ? DashboardMessage.OpenedPicker({ open: false }) : undefined))
    .children(
      h.input
        .class(styles.field)
        .attr('type', 'search')
        .attr('placeholder', 'Find a view to pin…')
        .attr('aria-label', 'Find a view to pin')
        .attr('data-dashboard', 'picker-field')
        .ref(PickerField)
        .value(model.query)
        .on('input', ({ value }) => DashboardMessage.TypedQuery({ value }))
        .on('keydown', ({ key }) => {
          const first = options[0]
          return key === 'Enter' && first !== undefined ? DashboardMessage.PickedDestination({ kind: first.kind }) : undefined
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
                      .attr('data-dashboard-destination', destination.kind)
                      .on('click', DashboardMessage.PickedDestination({ kind: destination.kind }))
                      .children(
                        h.span.class(classes(styles.icon, iconOf(destination.icon))).attr('aria-hidden', 'true'),
                        h.span
                          .class(styles.optionText)
                          .children(
                            h.span.children(destination.title),
                            destination.description === '' ? null : h.span.class(styles.optionDetail).children(destination.description),
                          ),
                      ),
                  ),
                ),
              ),
    )
}

const customizeView = (h: H, model: Model, name: string) =>
  h.div
    .class(dialogClasses.layer)
    .attr('role', 'dialog')
    .attr('aria-modal', 'true')
    .attr('aria-labelledby', 'project-dashboard-customize-title')
    .attr('data-dashboard', 'customize')
    .on('keydown', ({ key }) => (key === 'Escape' ? DashboardMessage.OpenedCustomize({ open: false }) : undefined))
    .children(
      h.div.class(dialogClasses.backdrop).on('click', DashboardMessage.OpenedCustomize({ open: false })),
      h.form
        .class(classes(dialogClasses.sheet, phoneTargets))
        .on('submit', DashboardMessage.Submitted())
        .children(
          h.div
            .class(dialogClasses.head)
            .children(
              h.h2.class(dialogClasses.title).attr('id', 'project-dashboard-customize-title').children(`Customize ${name}'s dashboard`),
              closeButton(h, { onPress: DashboardMessage.OpenedCustomize({ open: false }) }),
            ),
          h.p.class(styles.lead).children('Say what this column should show. A new thread in this project makes the change; this thread stays where it is.'),
          h.textarea
            .class(styles.textarea)
            .attr('aria-label', 'What to change')
            .attr('placeholder', 'Add a card with the printers’ progress, link the backlog…')
            .attr('maxlength', '4000')
            .attr('data-dashboard', 'request')
            .ref(RequestField)
            .value(model.request)
            .on('input', ({ value }) => DashboardMessage.TypedRequest({ value }))
            .on('keydown', ({ key, meta, ctrl }) => (key === 'Enter' && (meta || ctrl) ? DashboardMessage.Submitted() : undefined)),
          model.error === '' ? null : h.p.class(styles.error).attr('role', 'alert').children(model.error),
          h.div.class(dialogClasses.actions).children(
            h.button
              .attr('type', 'button')
              .class(buttonClasses.ghostSm)
              .on('click', DashboardMessage.OpenedCustomize({ open: false }))
              .children('Cancel'),
            h.button
              .attr('type', 'submit')
              .class(buttonClasses.primarySm)
              .attr('data-dashboard', 'start')
              .attr('aria-busy', model.busy ? 'true' : undefined)
              .disabled(model.busy || model.request.trim() === '')
              .children(model.busy ? 'Starting…' : 'Start thread'),
          ),
        ),
    )

const Def = Html.component({ name: 'ProjectDashboard', model: Model, message: DashboardMessage, events: IslandEvents })

const empty: Model = {
  dashboard: null,
  error: '',
  picker: false,
  destinations: null,
  query: '',
  notice: '',
  customizing: false,
  request: '',
  busy: false,
  started: null,
}

export const ProjectDashboardNoDeps = Def.make({
  init: $ => $.set(empty).run(LoadDashboard.make()),
  update: {
    Loaded: ($, { dashboard }) => $.evolve({ dashboard, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Retried: $ => $.run(LoadDashboard.make()),
    PressedLink: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command: command.replace(/^page\./u, ''), input })),
    PressedRemove: ($, { link }) => $.evolve({ notice: '' }).run(RemoveLink.make({ link })),
    OpenedPicker: ($, { open }) => {
      if (!open) return $.evolve({ picker: false, query: '' })
      const opened = $.evolve({ picker: true, query: '', notice: '' }).run(HtmlCommand.focus(PickerField, () => DashboardMessage.Focused()))
      return $.model.destinations === null ? opened.run(LoadDestinations.make()) : opened
    },
    LoadedDestinations: ($, { destinations }) => $.evolve({ destinations }),
    TypedQuery: ($, { value }) => $.evolve({ query: value }),
    PickedDestination: ($, { kind }) => $.evolve({ picker: false, query: '' }).run(AddLink.make({ kind })),
    Changed: $ => $.run(LoadDashboard.make()),
    ChangeFailed: ($, { message }) => $.evolve({ notice: message }),
    OpenedCustomize: ($, { open }) =>
      open
        ? $.evolve({ customizing: true, error: '' }).run(HtmlCommand.focus(RequestField, () => DashboardMessage.Focused()))
        : $.evolve({ customizing: false, busy: false }).run(HtmlCommand.focus(CustomizeButton, () => DashboardMessage.Focused())),
    TypedRequest: ($, { value }) => $.evolve({ request: value }),
    Submitted: $ =>
      $.model.busy || $.model.request.trim() === '' ? $ : $.evolve({ busy: true, error: '' }).run(Customize.make({ request: $.model.request.trim() })),
    Started: ($, started) =>
      $.evolve({ busy: false, customizing: false, request: '', started }).run(HtmlCommand.focus(CustomizeButton, () => DashboardMessage.Focused())),
    StartFailed: ($, { message }) => $.evolve({ busy: false, error: message }),
    PressedStarted: $ => {
      const started = $.model.started
      if (started === null) return $
      return $.evolve({ started: null }).emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: started.threadId, newTab: true } }))
    },
    Focused: $ => $,
  },
  view: (h, model: Model) => {
    const dashboard = model.dashboard
    if (dashboard === null) {
      if (model.error === '') return h.div.attr('data-dashboard', 'loading')
      return h.section
        .class(styles.block)
        .attr('data-dashboard', 'failed')
        .children(
          h.p.class(styles.error).attr('role', 'alert').children(model.error),
          h.button.attr('type', 'button').class(buttonClasses.ghostXs).on('click', DashboardMessage.Retried()).children('Retry'),
        )
    }
    if (dashboard.project === null) return h.div.attr('data-dashboard', 'none')
    return h.section
      .class(styles.block)
      .attr('data-dashboard', 'block')
      .attr('aria-label', `${dashboard.name} dashboard`)
      .children(
        h.div.class(styles.head).children(
          h.span.class(classes(styles.icon, iconMasks.folder)).attr('aria-hidden', 'true'),
          h.span.class(styles.name).attr('data-tip', dashboard.project).attr('data-tip-side', 'left').children(dashboard.name),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.ghostXs, phoneTargets))
            .attr('data-dashboard', 'customize-open')
            .attr('aria-haspopup', 'dialog')
            .attr('data-tip', 'Ask an agent to change this dashboard')
            .attr('data-tip-side', 'left')
            .ref(CustomizeButton)
            .on('click', DashboardMessage.OpenedCustomize({ open: true }))
            .children(h.span.class(classes(styles.icon, iconMasks.pencil)).attr('aria-hidden', 'true'), 'Customize'),
        ),
        dashboard.links.length === 0
          ? null
          : h.ul
              .class(styles.list)
              .attr('aria-label', 'Quick links')
              .children(
                ...dashboard.links.map(link =>
                  h.li
                    .key(link.id)
                    .class(classes('group', styles.item))
                    .attr('data-dashboard-link', link.id)
                    .children(
                      h.button
                        .attr('type', 'button')
                        .class(classes(styles.link, phoneTargets))
                        .on('click', DashboardMessage.PressedLink({ command: link.command, input: link.input }))
                        .children(
                          h.span.class(classes(styles.icon, iconOf(link.icon))).attr('aria-hidden', 'true'),
                          h.span.class(styles.linkTitle).children(link.title),
                        ),
                      h.button
                        .attr('type', 'button')
                        .class(classes(buttonClasses.iconSm, styles.remove))
                        .attr('aria-label', `Unpin ${link.title}`)
                        .attr('data-tip', 'Unpin')
                        .attr('data-dashboard', 'unpin')
                        .on('click', DashboardMessage.PressedRemove({ link: link.id }))
                        .children(h.span.class(classes(styles.icon, iconMasks.close)).attr('aria-hidden', 'true')),
                    ),
                ),
              ),
        model.picker
          ? pickerView(h, model)
          : h.button
              .attr('type', 'button')
              .class(classes(styles.add, phoneTargets))
              .attr('data-dashboard', 'add')
              .attr('aria-expanded', 'false')
              .on('click', DashboardMessage.OpenedPicker({ open: true }))
              .children(h.span.class(classes(styles.icon, iconMasks.plus)).attr('aria-hidden', 'true'), 'Add link'),
        model.notice === '' ? null : h.p.class(styles.error).attr('role', 'alert').children(model.notice),
        model.started === null
          ? null
          : h.button
              .attr('type', 'button')
              .class(classes(styles.add, phoneTargets))
              .attr('data-dashboard', 'started')
              .attr('role', 'status')
              .on('click', DashboardMessage.PressedStarted())
              .children(h.span.class(classes(styles.icon, iconMasks.chat)).attr('aria-hidden', 'true'), `Started “${model.started.title}” · Open`),
        model.customizing ? customizeView(h, model, dashboard.name) : null,
      )
  },
})

export const ProjectDashboard = ProjectDashboardNoDeps.pipe(
  Component.provide([LoadDashboard.layer, LoadDestinations.layer, AddLink.layer, RemoveLink.layer, Customize.layer]),
)

export default { component: ProjectDashboard, events: IslandEvents } satisfies IslandModule
