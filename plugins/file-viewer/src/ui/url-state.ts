import { Command } from '@effect/ui'
import { IslandInstance } from '@notrecode/web-plugin'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import type { Stream as StreamType } from 'effect'

/*
 * Copied from notrecode's `@notrecode/web-plugin/url-state` (and its `address-changes`), which the page does not lend to
 * plugin islands: only the effect members it lends (no Record, SchemaGetter, nor a suspended stream).
 */

/** Back, Forward, or the page restoring an address: each time the address bar changes under a view. */
const addressChanges: StreamType.Stream<void> = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof globalThis.window === 'undefined') return () => undefined
      const changed = () => {
        Queue.offerUnsafe(queue, undefined)
      }
      globalThis.window.addEventListener('popstate', changed)
      globalThis.window.addEventListener('notrecode:url-restored', changed)
      return () => {
        globalThis.window.removeEventListener('popstate', changed)
        globalThis.window.removeEventListener('notrecode:url-restored', changed)
      }
    }),
    stop => Effect.sync(stop),
  ).pipe(Effect.andThen(Effect.never)),
)

const where = (): Location | undefined => (typeof globalThis.location === 'undefined' ? undefined : globalThis.location)

/** One parameter's change: a value sets it, `null` removes it, an absent name keeps its place and its value. */
type UrlPatch = Readonly<Record<string, string | null>>

/** Each changed field as the address bar spells it, by field name: `null` for a default, which a link leaves out. */
type FieldTexts = Readonly<Record<string, string | null>>

/** A panel's URL fields: each one a Schema from the text the address bar carries to the value the view reads. */
type PanelUrlFields = Readonly<Record<string, Schema.Codec<unknown, string>>>

/** The values a panel's fields decode to, every one filled in. */
export type PanelUrlValues<Fields extends PanelUrlFields> = Schema.Struct<Fields>['Type']

/**
 * The layout panel this code runs in, as the layout names it (`p12`); `''` outside one. A slot item is drawn as an
 * instance too (`slot:settings.sections/triggers#settings`), but it is one per page, whose place the page's own URL
 * names (`settings=`), so its state is the panel-less names.
 */
const panelId = /^p\d+$/u

const panelOf = Effect.map(
  Effect.serviceOption(IslandInstance),
  Option.match({
    onNone: () => ({ id: '', live: (_panel: string) => true }),
    onSome: instance => ({ id: panelId.test(instance.id) ? instance.id : '', live: instance.live ?? ((_panel: string) => true) }),
  }),
)

const instanceId = Effect.map(panelOf, panel => panel.id)

/**
 * A plugin panel's shareable view state — its filter, sort and search — in the address bar, the plugin's side of the
 * page's `PageUrl`: one declaration names each field, its Schema and its default. Each panel instance writes under its
 * own names (`p.<plugin>.<panel>.<name>`, the layout's panel id), so two panels of one kind keep their own values
 * (rule 7); outside a panel (a slot item, the sidebar list) the names are `p.<plugin>.<name>`, and those are also what
 * every panel of the kind falls back to, so a hand-written link without a panel id still opens the view it names. A
 * value the URL cannot decode reads as its default, never an error; a default is never written, so a link carries only
 * what differs. Drafts, secrets and transient state (an open menu) stay out.
 */
export class PanelUrl<Fields extends PanelUrlFields> {
  readonly plugin: string
  readonly fields: Fields
  readonly defaults: PanelUrlValues<Fields>
  private readonly struct: Schema.Struct<Fields>
  /** Each default as the address bar spells it: what a missing or undecodable parameter reads as. */
  private readonly defaultTexts: Readonly<Record<string, string>>

  /** The Command definition `load` issues, for a scene to resolve with this panel's values. */
  readonly reading
  /** The Command definition `save` issues, for a scene to resolve (`Component.noop`). */
  readonly writing

  private constructor(plugin: string, fields: Fields, defaults: PanelUrlValues<Fields>) {
    this.plugin = plugin
    this.fields = fields
    this.defaults = defaults
    this.struct = Schema.Struct(fields)
    this.defaultTexts = Schema.encodeUnknownSync(this.struct)(defaults)
    this.reading = Command.make(`${plugin}/ReadUrl`, { args: {} }, () => this.open)
    this.writing = Command.make(
      `${plugin}/WriteUrl`,
      // Queued: a burst of keystrokes and a tab pick land in the order they were made, and none blocks the next one.
      { args: { texts: Schema.Record(Schema.String, Schema.NullOr(Schema.String)), mode: Schema.Literals(['push', 'replace']) }, mode: 'queue' },
      ({ texts, mode }) => Effect.map(instanceId, instance => this.commit({ instance, texts, mode })),
    )
  }

  static make<Fields extends PanelUrlFields>(options: {
    readonly plugin: string
    readonly fields: Fields
    readonly defaults: PanelUrlValues<Fields>
  }): PanelUrl<Fields> {
    return new PanelUrl(options.plugin, options.fields, options.defaults)
  }

  /** `search` with `patch` applied: `null` removes a parameter, a value sets it, the others keep their order. */
  static apply(options: { readonly search: string; readonly patch: UrlPatch }): string {
    const search = new URLSearchParams(options.search)
    for (const [name, value] of Object.entries(options.patch)) {
      if (value === null) search.delete(name)
      else search.set(name, value)
    }
    const query = search.toString()
    return query === '' ? '' : `?${query}`
  }

  /** The name one field is written under: `p.activity.p3.level`, or `p.activity.level` outside a panel. */
  nameOf(options: { readonly instance: string; readonly name: string }): string {
    return options.instance === '' ? `p.${this.plugin}.${options.name}` : `p.${this.plugin}.${options.instance}.${options.name}`
  }

  /** What one search string carries for one panel, decoded, every field filled in. */
  decode(options: { readonly instance: string; readonly search: string }): PanelUrlValues<Fields> {
    const search = new URLSearchParams(options.search)
    const read = (name: string) => search.get(this.nameOf({ instance: options.instance, name })) ?? search.get(this.nameOf({ instance: '', name }))
    const texts: { [name: string]: string } = {}
    for (const [name, schema] of Object.entries(this.fields)) {
      const carried = read(name)
      texts[name] = carried !== null && Option.isSome(Schema.decodeUnknownOption(schema)(carried)) ? carried : (this.defaultTexts[name] ?? '')
    }
    return Schema.decodeUnknownSync(this.struct)(texts)
  }

  /**
   * The patch writing one panel's changed fields: a default removes its name, an absent field keeps its value, and a
   * panel's write takes the field over from a panel-less link, whose name goes with it.
   */
  patch(options: { readonly instance: string; readonly values: Partial<PanelUrlValues<Fields>> }): UrlPatch {
    return this.named({ instance: options.instance, texts: this.texts(options.values) })
  }

  /**
   * The Command a view's `init` runs (and a Back or Forward, through `changes`) to read this panel's values into its
   * Model: `$.set(model).run(url.load(values => Message.ReadUrl(values)))`. A view's `init` cannot see which panel it is
   * drawn in; a Command can.
   */
  load<Message>(toMessage: (values: PanelUrlValues<Fields>) => Message) {
    return Command.map(this.reading.make({}), toMessage)
  }

  /**
   * The Command an `update` runs to write this panel's changed fields: `$.evolve({ query }).run(url.save({ q: query }))`.
   * Run it first, before the reads the same change asks for: an update's Commands start in order, and a read that waits
   * out the one it replaces would hold the address bar back until a redraw of the panel drops the write.
   */
  save(values: Partial<PanelUrlValues<Fields>>, mode: 'push' | 'replace' = 'replace') {
    return this.writing.make({ texts: this.texts(values), mode }).pipe(Command.asNoop)
  }

  /**
   * The panel-less values now (`p.<plugin>.<name>`), for state that is one per page and drawn from its first `init`
   * before any Command runs (the thread list): `writeShared` writes them back. A panel reads its own through `load`.
   */
  readShared(): PanelUrlValues<Fields> {
    return this.decode({ instance: '', search: where()?.search ?? '' })
  }

  /** Writes the panel-less values: see `readShared`. */
  writeShared(values: Partial<PanelUrlValues<Fields>>, mode: 'push' | 'replace' = 'replace'): void {
    this.commit({ instance: '', texts: this.texts(values), mode })
  }

  /** This panel's values as the address bar carries them now; the defaults outside a browser. */
  get read(): Effect.Effect<PanelUrlValues<Fields>> {
    return Effect.map(instanceId, instance => this.decode({ instance, search: where()?.search ?? '' }))
  }

  /**
   * This panel's values as it opens. What a link left for no panel of this layout is taken over, moved under this
   * panel's own names and replacing the history entry: the panel-less names (`p.activity.level`, written by hand or
   * outside a panel), and a panel id the layout no longer holds (a reload restored this panel under a new id, or the
   * link names another device's panels). The address bar then names each value once, under the panel that shows it.
   */
  get open(): Effect.Effect<PanelUrlValues<Fields>> {
    return Effect.map(panelOf, panel => {
      const search = where()?.search ?? ''
      if (panel.id === '') return this.decode({ instance: '', search })
      const carried = new URLSearchParams(search)
      const own = (name: string) => carried.has(this.nameOf({ instance: panel.id, name }))
      const orphan = [...carried.keys()]
        .map(key => (key.startsWith(`p.${this.plugin}.`) ? key.slice(this.plugin.length + 3).split('.')[0] : undefined))
        .find(id => id !== undefined && id !== panel.id && panelId.test(id) && !panel.live(id))
      const claimed: { [name: string]: string | null } = {}
      for (const from of ['', ...(orphan === undefined ? [] : [orphan])])
        for (const name of Object.keys(this.fields)) {
          const left = carried.get(this.nameOf({ instance: from, name }))
          if (left === null) continue
          claimed[this.nameOf({ instance: from, name })] = null
          if (!own(name) && claimed[this.nameOf({ instance: panel.id, name })] === undefined) claimed[this.nameOf({ instance: panel.id, name })] = left
        }
      if (Object.keys(claimed).length === 0) return this.decode({ instance: panel.id, search })
      const next = PanelUrl.apply({ search, patch: claimed })
      this.navigate(next, 'replace')
      return this.decode({ instance: panel.id, search: next })
    })
  }

  /**
   * Writes this panel's changed fields: `push` adds a history entry (a preset, a pick), `replace` refines the current
   * one (a keystroke in a search). An unchanged search touches nothing; a no-op outside a browser.
   */
  write(values: Partial<PanelUrlValues<Fields>>, mode: 'push' | 'replace' = 'replace'): Effect.Effect<void> {
    return Effect.map(instanceId, instance => this.commit({ instance, texts: this.texts(values), mode }))
  }

  /** This panel's values each time Back or Forward changes the address bar under the page. */
  get changes(): StreamType.Stream<PanelUrlValues<Fields>> {
    return addressChanges.pipe(Stream.mapEffect(() => this.read))
  }

  private texts(values: Partial<PanelUrlValues<Fields>>) {
    return Object.fromEntries(
      Object.entries(values).flatMap(([name, value]) => {
        const schema = this.fields[name]
        if (schema === undefined || value === undefined) return []
        const text = Option.getOrNull(Schema.encodeUnknownOption(schema)(value))
        return [[name, text === null || text === this.defaultTexts[name] ? null : text] as const]
      }),
    )
  }

  private named(options: { readonly instance: string; readonly texts: FieldTexts }): UrlPatch {
    return Object.fromEntries(
      Object.entries(options.texts).flatMap(([name, text]) => [
        ...(options.instance === '' ? [] : [[this.nameOf({ instance: '', name }), null] as const]),
        [this.nameOf({ instance: options.instance, name }), text] as const,
      ]),
    )
  }

  private commit(options: { readonly instance: string; readonly texts: FieldTexts; readonly mode: 'push' | 'replace' }): void {
    const search = where()?.search
    if (search === undefined) return
    this.navigate(PanelUrl.apply({ search, patch: this.named(options) }), options.mode)
  }

  /** Moves the address bar to `next`; an unchanged search touches nothing. */
  private navigate(next: string, mode: 'push' | 'replace'): void {
    const location = where()
    if (location === undefined || typeof globalThis.history === 'undefined' || next === location.search) return
    const url = `${location.pathname}${next}${location.hash}`
    if (mode === 'push') globalThis.history.pushState(null, '', url)
    else globalThis.history.replaceState(null, '', url)
  }
}
