import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Duration, Effect, Schema, Stream } from 'effect'
import { threadsWatch } from '@notrecode/threads/contracts'
import { byPlacement, projectsList, projectsMove } from '@notrecode/threads/projects'
import { ListUrl } from '@notrecode/threads/list-url'
import { pickedProjects, threadsCountsWatch } from './list-scope.ts'
import { ThreadRow } from '@notrecode/threads/thread-list-helpers'
import { initialsOf } from './initials.ts'

/**
 * The project rail (owner 2026-12-07, after DSH's Discord shell): under the left rail's tools and its +, one tile per
 * project as Discord draws its servers. A tile wears the project's initials in its tone, Discord's white pill at the
 * rail's edge while a turn runs there (the chosen project's pill is tall) and Discord's red badge counting the threads
 * whose turn ended with a reply the person has not read (owner 2026-12-10). Home (every project) comes first, its pill
 * and badge over every project, and Add project last. A tile dragged onto another, or
 * moved with Alt+↑/↓, changes the order for every device (`projects.move`). A pick narrows the thread list to that project
 * (`ListUrl.pick`, the list's own `p.threads.project`) and shows the list, which then reads as the project's
 * channels (`channel-head.ts`, `archived-row.ts`). On a phone the same projects are rows of the menu (`compact: 'false'`).
 *
 * Reads `projects.list` (again when a thread changes, which can name a new folder) and one `threads.countsWatch` per
 * tile (Home's over every project): the server pushes a project's counts after each burst that moves them, never on a
 * timer, and the rail never counts anything itself.
 */

const ProjectPicker = Component.lazy('ProjectPicker', () => import('@notrecode/threads/project-picker').then(module => module.ProjectPicker))

const Project = Schema.Struct({ path: Schema.String, name: Schema.String, position: Schema.NullOr(Schema.Number) })
const Marks = Schema.Struct({ working: Schema.Number, answered: Schema.Number })
const Half = Schema.Literals(['before', 'after'])

/**
 * What a tile wears (owner 2026-12-10): the white pill tall when the project is chosen, short while a turn runs there,
 * hidden otherwise; the red badge counts the threads whose turn ended with a reply the person has not read.
 */
export const tileMarks = (marks: typeof Marks.Type | undefined, current: boolean) => ({
  pill: current ? ('current' as const) : (marks?.working ?? 0) > 0 ? ('working' as const) : ('hover' as const),
  badge: marks?.answered ?? 0,
})

/** Where this device keeps the project picked last (`''` for Home), so the next load opens on it (owner 2026-12-11). */
const lastPickKey = 'notrecode.discord-layout.project'

const lastPick = (): string | null => {
  try {
    return globalThis.localStorage.getItem(lastPickKey)
  } catch {
    return null
  }
}

const rememberPick = (project: string) => {
  try {
    globalThis.localStorage.setItem(lastPickKey, project)
  } catch {
    // No storage: the next load opens on the first project.
  }
}

/**
 * The project a page opens on when its address names none (owner 2026-12-11: a project's panel, not every thread): the
 * one picked last on this device while it is still known, else the first; Home when Home was picked last or no project
 * is known.
 */
export const openingProject = (remembered: string | null, projects: ReadonlyArray<{ readonly path: string }>): string =>
  remembered === '' ? '' : (projects.find(project => project.path === remembered)?.path ?? projects[0]?.path ?? '')

/** The page opened on a project once: a rail mounted again (the phone's menu, a hot reload) leaves the list where it is. */
let opened = false

/** The drag's payload type: a project tile's path. */
const dragType = 'application/x-notrecode-project'

/** The projects with `path` moved before `before` (last when `null`): what `projects.move` writes, shown at once. */
export const movedProjects = <P extends { readonly path: string }>(projects: ReadonlyArray<P>, path: string, before: string | null): ReadonlyArray<P> => {
  const moving = projects.find(project => project.path === path)
  if (moving === undefined || before === path) return projects
  const rest = projects.filter(project => project.path !== path)
  const at = before === null ? rest.length : rest.findIndex(project => project.path === before)
  return at < 0 ? projects : [...rest.slice(0, at), moving, ...rest.slice(at)]
}

export const ProjectRailMessage = UiSchema.TaggedEnum({
  Configured: { compact: Schema.Boolean },
  Changed: {},
  Loaded: { projects: Schema.Array(Project) },
  /** A tile's counts as the server pushed them (`threads.countsWatch`); `null` when it cannot count that project. */
  Counted: { project: Schema.String, marks: Schema.NullOr(Marks) },
  Failed: { message: Schema.String },
  /** The list's project changed elsewhere (its picker, Back): the pill follows. */
  Followed: { project: Schema.String },
  Picked: { project: Schema.String },
  Added: { path: Schema.String },
  /** A tile is dragged over another: where it would land, for the insertion line. */
  Hovered: { onto: Schema.String, half: Half },
  /** The drag left the tiles or ended without a drop. */
  Settled: {},
  Dropped: { path: Schema.String, onto: Schema.String, half: Half },
  /** Alt+↑/↓ on a focused tile. */
  Nudged: { path: Schema.String, step: Schema.Literals([-1, 1]) },
})
type ProjectRailMessage = typeof ProjectRailMessage.Type

/** Where the rail sits: the left rail (`compact`), or rows of the phone's menu. */
export class Configure extends Command.Service<Configure>()('discord-layout/rail/Configure', { args: {}, success: ProjectRailMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      return () => Effect.succeed(ProjectRailMessage.Configured({ compact: params.compact !== 'false' }))
    }),
  )
}

/** The known projects, in the rail's order. A newer read cancels an older one; the marks come from `watchMarks`. */
export class LoadProjects extends Command.Service<LoadProjects>()('discord-layout/rail/Load', { args: {}, success: ProjectRailMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => () =>
        client.invoke(projectsList, {}).pipe(
          // A stable order (Discord keeps a server where it was): where the person dragged it, else by name, never by
          // last use, so a tile never jumps.
          Effect.map(({ projects }) =>
            ProjectRailMessage.Loaded({
              projects: projects.map(project => ({ path: project.path, name: project.name, position: project.position })).toSorted(byPlacement),
            }),
          ),
          Effect.catch(error => Effect.succeed(ProjectRailMessage.Failed({ message: String(error) }))),
        ),
    ),
  )
}

/**
 * One tile's running and answered threads (`''` is Home: every thread), pushed by the server after each burst of
 * changes that moves them (`threads.countsWatch`, shared by every viewer with the same input). A project the server
 * cannot count wears no mark, never a zero it did not read.
 */
export const watchMarks = (project: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsCountsWatch, project === '' ? {} : { project })))).pipe(
    Stream.map(counts => ProjectRailMessage.Counted({ project, marks: { working: counts.working, answered: counts.answered } })),
    Stream.catchCause(() => Stream.make(ProjectRailMessage.Counted({ project, marks: null }))),
  )

/** A dragged tile's new place, for every device; the rail reads the order again either way. */
export class MoveProject extends Command.Service<MoveProject>()('project-rail/Move', {
  args: { path: Schema.String, before: Schema.NullOr(Schema.String) },
  success: ProjectRailMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ path, before }) =>
          client.invoke(projectsMove, before === null ? { path } : { path, before }).pipe(
            Effect.as(ProjectRailMessage.Changed()),
            Effect.catch(error => Effect.succeed(ProjectRailMessage.Failed({ message: String(error) }))),
          ),
    ),
  )
}

/** A thread made or moved anywhere may name a folder the rail does not know yet: the projects are read again. */
const changes = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, {})))).pipe(
  Stream.filter(event => event._tag !== 'Snapshot'),
  // A burst (a batch archive, a handful of new threads) reads the projects once.
  Stream.debounce(Duration.millis(400)),
  Stream.map(() => ProjectRailMessage.Changed()),
  Stream.catchCause(() => Stream.empty),
)

const tileSize = '40px'

const styles = {
  column: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.75, width: '100%' }),
  tileHost: css.class({
    position: 'relative',
    display: 'flex',
    justifyContent: 'center',
    width: '100%',
    // Only where a pointer hovers (plans/17 WB6): a tap would leave the pill grown on a phone.
    _hover: { '& > [data-pill="hover"]': { height: '20px' }, '& > [data-pill="working"]': { height: '20px' } },
  }),
  // Discord's server icon: a square with soft corners (DSH's small radii), the project's initials in its tone.
  tile: css.class({
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: tileSize,
    height: tileSize,
    padding: 0,
    borderWidth: 0,
    borderRadius: 'lg',
    backgroundColor: 'bg-hover',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'semibold',
    letterSpacing: 'normal',
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: 'fast',
    _hover: { backgroundColor: 'bg-active', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '&[aria-current="true"]': { backgroundColor: 'accent', color: 'accent-fg' },
    '& > [data-glyph]': { width: '20px', height: '20px' },
    touch: { width: '44px', height: '44px' },
  }),
  toneAccent: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  toneSuccess: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  toneWarning: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  // Discord's pill at the rail's edge: short while a turn runs, taller under the pointer, tall for the chosen project.
  pill: css.class({
    position: 'absolute',
    top: '50%',
    left: '-4px',
    width: '4px',
    height: '8px',
    borderTopRightRadius: 'sm',
    borderBottomRightRadius: 'sm',
    backgroundColor: 'fg',
    transform: 'translateY(-50%)',
    transitionProperty: 'height',
    transitionDuration: 'fast',
    '&[data-pill="hover"]': { height: '0px' },
    '&[data-pill="current"]': { height: '32px' },
  }),
  // Discord's line between two servers: where the dragged tile lands.
  dropLine: css.class({
    position: 'absolute',
    left: '8px',
    right: '8px',
    height: '2px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    pointerEvents: 'none',
    '&[data-drop-line="before"]': { top: '-4px' },
    '&[data-drop-line="after"]': { bottom: '-4px' },
  }),
  // Discord's red badge: the answered threads, at the tile's foot, cut out of the rail's fill.
  badge: css.class({ position: 'absolute', right: '-5px', bottom: '-5px', outlineWidth: '3px', outlineStyle: 'solid', outlineColor: 'bg-sidebar' }),
  addTile: css.class({
    display: 'grid',
    placeItems: 'center',
    width: tileSize,
    height: tileSize,
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { color: 'success-ink', borderColor: 'success', backgroundColor: 'success-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '& span': { width: '18px', height: '18px' },
    touch: { width: '44px', height: '44px' },
  }),
  // The phone's menu: one row per project, as its other rows.
  rows: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    paddingBlock: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  heading: css.class({ paddingInline: 1.5, paddingBlock: 0.5, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'semibold', textTransform: 'uppercase' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  }),
  rowAvatar: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    fontSize: '2xs',
    fontWeight: 'semibold',
    '& > [data-glyph]': { width: '14px', height: '14px' },
  }),
  rowName: css.class({ flex: 1, minWidth: 0 }),
  rowDot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full', backgroundColor: 'success' }),
}

const tones = [styles.toneAccent, styles.toneSuccess, styles.toneWarning] as const

const Model = Schema.Struct({
  compact: Schema.NullOr(Schema.Boolean),
  projects: Schema.Array(Project),
  marks: Schema.Record(Schema.String, Marks),
  /** The list's project, `''` for every project (Home). */
  current: Schema.String,
  /** The first read answered: until then no tile is drawn, so a tile never appears and then moves. */
  loaded: Schema.Boolean,
  /** Where a dragged tile would land: the insertion line. */
  over: Schema.NullOr(Schema.Struct({ onto: Schema.String, half: Half })),
  error: Schema.String,
})

const Def = Html.component({ name: 'ProjectRail', model: Model, message: ProjectRailMessage, events: IslandEvents })

/**
 * The list's project: its one picked project path, or `''` for Home (every project, several picked in the list's View
 * menu, or the picker's No project).
 */
export const followed = (project: string) => {
  const projects = pickedProjects(project)
  return projects.length === 1 && projects[0]?.startsWith('/') === true ? projects[0] : ''
}

export const ProjectRailNoDeps = Def.make({
  init: $ =>
    $.set({ compact: null, projects: [], marks: {}, current: followed(ListUrl.read().project), loaded: false, over: null, error: '' })
      .run(Configure.make())
      .run(LoadProjects.make()),
  subscriptions: $ => [
    Subscription.make('changes', changes),
    Subscription.make('url', ListUrl.changes.pipe(Stream.map(() => ProjectRailMessage.Followed({ project: ListUrl.read().project })))),
    // One watch per tile, Home first; a project removed from the list closes its own.
    ...($.model.loaded ? ['', ...$.model.projects.map(project => project.path)] : []).map(project =>
      Subscription.make(`marks:${project}`, project, watchMarks),
    ),
  ],
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    Changed: $ => $.run(LoadProjects.make()),
    Loaded: ($, { projects }) => {
      const next = $.evolve({ projects, loaded: true, error: '' })
      if (opened || $.model.loaded) return next
      opened = true
      if (ListUrl.read().project !== '') return next
      const project = openingProject(lastPick(), projects)
      if (project === '') return next
      ListUrl.pick({ project })
      return next.evolve({ current: project })
    },
    Counted: ($, { project, marks }) => {
      const { [project]: _, ...others } = $.model.marks
      return $.evolve({ marks: marks === null ? others : { ...others, [project]: marks } })
    },
    Failed: ($, { message }) => $.evolve({ loaded: true, error: message }),
    Followed: ($, { project }) => {
      rememberPick(followed(project))
      return $.evolve({ current: followed(project) })
    },
    // Discord shows the server's channels: the thread list, narrowed to the project (a second press on it keeps it).
    Picked: ($, { project }) => {
      rememberPick(project)
      if (project !== $.model.current) ListUrl.pick({ project })
      return $.evolve({ current: project }).emit(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
    },
    // A folder just added is picked at once: Discord opens the server it just made.
    Added: ($, { path }) => {
      rememberPick(path)
      ListUrl.pick({ project: path })
      return $.evolve({ current: path })
        .run(LoadProjects.make())
        .emit(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
    },
    Hovered: ($, { onto, half }) => $.evolve({ over: { onto, half } }),
    Settled: $ => $.evolve({ over: null }),
    // Dropped on a tile's top half: before it; on its bottom half: before the next one, or last. Shown at once.
    Dropped: ($, { path, onto, half }) => {
      const index = $.model.projects.findIndex(project => project.path === onto)
      const before = half === 'before' ? onto : ($.model.projects[index + 1]?.path ?? null)
      const projects = movedProjects($.model.projects, path, before)
      if (index < 0 || projects === $.model.projects || projects.every((project, at) => project.path === $.model.projects[at]?.path))
        return $.evolve({ over: null })
      return $.evolve({ projects, over: null }).run(MoveProject.make({ path, before }))
    },
    Nudged: ($, { path, step }) => {
      const index = $.model.projects.findIndex(project => project.path === path)
      const target = index + step
      if (index < 0 || target < 0 || target >= $.model.projects.length) return $
      // Up: before the one above. Down: before the one two below (last when there is none).
      const before = step < 0 ? ($.model.projects[target]?.path ?? null) : ($.model.projects[target + 1]?.path ?? null)
      return $.evolve({ projects: movedProjects($.model.projects, path, before) }).run(MoveProject.make({ path, before }))
    },
  },
  view: (h, model) => {
    if (model.compact === null || !model.loaded) return h.span.attr('hidden', '')
    const label = (project: (typeof model.projects)[number]) => {
      const marks = model.marks[project.path]
      const notes = [
        ...(marks !== undefined && marks.working > 0 ? [`${marks.working} running`] : []),
        ...(marks !== undefined && marks.answered > 0 ? [`${marks.answered} new ${marks.answered === 1 ? 'reply' : 'replies'}`] : []),
      ]
      return notes.length === 0 ? project.name : `${project.name}, ${notes.join(', ')}`
    }

    if (!model.compact)
      return h.div
        .class(styles.rows)
        .attr('aria-label', 'Projects')
        .attr('data-project-rail', 'menu')
        .children(
          h.div.class(styles.heading).attr('aria-hidden', 'true').children('Projects'),
          h.button
            .key('home')
            .attr('type', 'button')
            .class(styles.row)
            .attr('data-project-row', '')
            .attr('aria-current', String(model.current === ''))
            .on('click', ProjectRailMessage.Picked({ project: '' }))
            .children(
              h.span.class(styles.rowAvatar).attr('aria-hidden', 'true').children(h.span.class(iconMasks.home).attr('data-glyph', '')),
              h.span.class(classes(styles.rowName, truncate)).children('All projects'),
            ),
          ...model.projects.map(project => {
            const marks = model.marks[project.path]
            return h.button
              .key(project.path)
              .attr('type', 'button')
              .class(styles.row)
              .attr('data-project-row', project.path)
              .attr('aria-current', String(model.current === project.path))
              .attr('aria-label', label(project))
              .on('click', ProjectRailMessage.Picked({ project: project.path }))
              .children(
                h.span
                  .class(classes(styles.rowAvatar, tones[ThreadRow.toneOf(project.name)]))
                  .attr('aria-hidden', 'true')
                  .children(initialsOf(project.name)),
                h.span.class(classes(styles.rowName, truncate)).children(project.name),
                marks !== undefined && marks.answered > 0
                  ? h.span.class(CountBadge.pill).attr('data-tone', 'danger').attr('data-project-answered', '').children(CountBadge.text(marks.answered))
                  : null,
                marks !== undefined && marks.working > 0 ? h.span.class(styles.rowDot).attr('aria-hidden', 'true') : null,
              )
          }),
        )

    const tile = (options: {
      readonly key: string
      readonly label: string
      readonly tip: string
      readonly current: boolean
      readonly marks: typeof Marks.Type | undefined
      /** A project tile: it drags and takes drops. */
      readonly movable: boolean
      readonly tone: string | false
      readonly face: View.Content<ProjectRailMessage, KernelClient>
      readonly onPick: ProjectRailMessage
    }) => {
      const worn = tileMarks(options.marks, options.current)
      const over = model.over !== null && model.over.onto === options.key ? model.over.half : null
      const host = h.div.key(options.key).class(styles.tileHost)
      const movable = options.movable
        ? host
            .draggable({ [dragType]: options.key }, { effectAllowed: 'move' })
            .dropTarget({ accepts: [dragType], dropEffect: 'move' })
            .on('dragover', ({ y, height }) => ProjectRailMessage.Hovered({ onto: options.key, half: y < height / 2 ? 'before' : 'after' }))
            .on('dragleave', ProjectRailMessage.Settled())
            .on('dragend', ProjectRailMessage.Settled())
            .on('drop', ({ data, y, height }) => {
              const path = data[dragType]
              return path === undefined ? undefined : ProjectRailMessage.Dropped({ path, onto: options.key, half: y < height / 2 ? 'before' : 'after' })
            })
        : host
      return movable.children(
        h.button
          .attr('type', 'button')
          .class(classes(styles.tile, options.current ? false : options.tone))
          .attr('data-project-tile', options.key)
          .attr('aria-current', String(options.current))
          .attr('aria-label', options.label)
          .attr('aria-keyshortcuts', options.movable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined)
          .attr('data-tip', options.tip)
          .attr('data-tip-side', 'right')
          .on('click', options.onPick)
          .on(
            'keydown',
            key => {
              if (!options.movable || !key.alt) return undefined
              if (key.key === 'ArrowUp') return ProjectRailMessage.Nudged({ path: options.key, step: -1 })
              if (key.key === 'ArrowDown') return ProjectRailMessage.Nudged({ path: options.key, step: 1 })
              return undefined
            },
            { preventDefault: false },
          )
          .children(
            options.face,
            worn.badge > 0
              ? h.span
                  .class(classes(CountBadge.pill, styles.badge))
                  .attr('data-tone', 'danger')
                  .attr('data-project-answered', '')
                  .attr('aria-hidden', 'true')
                  .children(CountBadge.text(worn.badge))
              : null,
          ),
        h.span.class(styles.pill).attr('aria-hidden', 'true').attr('data-pill', worn.pill),
        over === null ? null : h.span.class(styles.dropLine).attr('data-drop-line', over).attr('aria-hidden', 'true'),
      )
    }

    return h.div
      .class(styles.column)
      .attr('role', 'navigation')
      .attr('aria-label', 'Projects')
      .attr('data-project-rail', 'rail')
      .children(
        tile({
          key: 'home',
          label: label({ path: '', name: 'All projects', position: null }),
          tip: 'All projects',
          current: model.current === '',
          marks: model.marks[''],
          movable: false,
          tone: false,
          face: h.span.class(iconMasks.home).attr('data-glyph', '').attr('aria-hidden', 'true'),
          onPick: ProjectRailMessage.Picked({ project: '' }),
        }),
        ...model.projects.map(project => {
          const marks = model.marks[project.path]
          return tile({
            key: project.path,
            label: label(project),
            tip: label(project),
            current: model.current === project.path,
            marks,
            movable: true,
            tone: tones[ThreadRow.toneOf(project.name)],
            face: h.span.attr('aria-hidden', 'true').children(initialsOf(project.name)),
            onPick: ProjectRailMessage.Picked({ project: project.path }),
          })
        }),
        // Discord's Add a server: the folder picker, opening to the rail's right. A guest adds nothing.
        viewer.guest()
          ? null
          : h.div
              .key('add-project')
              .class(styles.tileHost)
              .attr('data-project-rail-add', '')
              .children(
                ProjectPicker(h, {
                  key: 'rail-add-project',
                  props: { id: 'rail-add-project', mode: 'add', project: '', threadId: '', railTrigger: styles.addTile },
                  onEmit: event => (event._tag === 'Added' ? ProjectRailMessage.Added({ path: event.path }) : undefined),
                }),
              ),
      )
  },
})

/** Each placement (rail, phone menu) reads its own params and keeps its own state (`local`). */
export const ProjectRail = ProjectRailNoDeps.pipe(Component.provide([Configure.layer, LoadProjects.layer, MoveProject.layer], { local: true }))

export default { component: ProjectRail, events: IslandEvents } satisfies IslandModule
