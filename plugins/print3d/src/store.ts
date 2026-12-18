import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Print3dConfigureRefused, SliceFilament } from './contracts.ts'

/**
 * The stored slicing setup and its history. Every `print3d.configure` is one row holding the whole setup it produced,
 * who asked and what changed in words; the current setup is the newest row. Undo appends a row too (the setup before the
 * change it undoes), and `base` keeps the chain a further Undo walks back along: history is kept, never rewritten.
 *
 * One setup per installation, as DSH's print settings page was ("shared with the agent: what you change here, it sees"):
 * the panel and the agent read and write the same one.
 */

export const StoredSetup = Schema.Struct({
  printer: Schema.optionalKey(Schema.String),
  process: Schema.optionalKey(Schema.String),
  plate: Schema.optionalKey(Schema.String),
  filaments: Schema.optionalKey(Schema.Array(SliceFilament)),
  overrides: Schema.Record(Schema.String, Schema.String),
})
export type StoredSetup = typeof StoredSetup.Type

export const emptySetup: StoredSetup = { overrides: {} }

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-print3d-setup-changes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE print3d_setup_changes (
          seq INTEGER PRIMARY KEY,
          time INTEGER NOT NULL,
          by TEXT NOT NULL,
          summary TEXT NOT NULL,
          setup TEXT NOT NULL,
          base INTEGER NOT NULL
        )`,
      ),
    ),
  },
]

const Row = Schema.Struct({ seq: Schema.Number, time: Schema.Number, by: Schema.String, summary: Schema.String, setup: Schema.String, base: Schema.Number })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeSetup = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredSetup))
const encodeSetup = Schema.encodeEffect(Schema.fromJsonString(StoredSetup))

const failure = (cause: { readonly message: string }) =>
  new Print3dConfigureRefused({
    message: `the slicing setup could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

export interface SetupRow {
  readonly seq: number
  readonly at: number
  readonly by: string
  readonly summary: string
  readonly setup: StoredSetup
  /** The row whose setup this one changed; 0 for the defaults, -1 for an undo that landed back on the defaults. */
  readonly base: number
}

export const makeSetupStore = (sql: SqlClient.SqlClient) => {
  const rowsOf = (rows: ReadonlyArray<typeof Row.Type>) =>
    Effect.forEach(rows, row =>
      Effect.map(decodeSetup(row.setup), (setup): SetupRow => ({ seq: row.seq, at: row.time, by: row.by, summary: row.summary, setup, base: row.base })),
    )
  /** The newest `limit` changes, newest first. */
  const recent = (limit: number) =>
    sql`SELECT seq, time, by, summary, setup, base FROM print3d_setup_changes ORDER BY seq DESC LIMIT ${limit}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(rowsOf),
      Effect.mapError(failure),
    )
  const bySeq = (seq: number) =>
    sql`SELECT seq, time, by, summary, setup, base FROM print3d_setup_changes WHERE seq = ${seq}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(rowsOf),
      Effect.map(rows => rows[0]),
      Effect.mapError(failure),
    )
  const append = (change: { readonly at: number; readonly by: string; readonly summary: string; readonly setup: StoredSetup; readonly base: number }) =>
    Effect.flatMap(
      encodeSetup(change.setup),
      setup =>
        sql`INSERT INTO print3d_setup_changes (time, by, summary, setup, base) VALUES (${change.at}, ${change.by}, ${change.summary}, ${setup}, ${change.base})`,
    ).pipe(Effect.asVoid, Effect.mapError(failure))
  return { recent, bySeq, append }
}
