import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { DashboardRefused } from './contracts.ts'

/** The pinned links, one row each, in this plugin's own SQLite table: keyed by the project's folder, ordered by `position`. */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-project-dashboard-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE project_dashboard_links (
            project TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            icon TEXT,
            command TEXT NOT NULL,
            input TEXT NOT NULL,
            position INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (project, id)
          )`,
        ]),
      ),
    ),
  },
]

const LinkRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.NullOr(Schema.String),
  command: Schema.String,
  input: Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
  created_at: Schema.Number,
})

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(LinkRow))

const failure = (cause: { readonly message: string }) =>
  new DashboardRefused({
    reason: 'storage',
    message: `the dashboard's links could not be read or written: ${cause.message}`,
    hint: 'Check that the database file is writable and not locked by another process, then retry; the links are unchanged.',
  })

export interface NewLink {
  readonly project: string
  readonly id: string
  readonly title: string
  readonly icon: string | null
  readonly command: string
  readonly input: Readonly<Record<string, Schema.Json>>
  readonly createdAt: number
}

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const links = (project: string) =>
    sql`SELECT id, title, icon, command, input, created_at FROM project_dashboard_links WHERE project = ${project} ORDER BY position, created_at, id`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map(rows =>
        rows.map(row => ({ id: row.id, title: row.title, icon: row.icon, command: row.command, input: row.input, createdAt: row.created_at })),
      ),
      Effect.mapError(failure),
    )
  const insert = (link: NewLink) =>
    sql`INSERT INTO project_dashboard_links (project, id, title, icon, command, input, position, created_at)
        SELECT ${link.project}, ${link.id}, ${link.title}, ${link.icon}, ${link.command}, ${JSON.stringify(link.input)},
          COALESCE(MAX(position), -1) + 1, ${link.createdAt}
        FROM project_dashboard_links WHERE project = ${link.project}`.pipe(Effect.asVoid, Effect.mapError(failure))
  const remove = (project: string, id: string) =>
    sql`DELETE FROM project_dashboard_links WHERE project = ${project} AND id = ${id} RETURNING id`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(failure),
    )
  return { links, insert, remove }
})
