import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { PrinterConfigRefused } from './contracts.ts'

/**
 * The configured printers, in this plugin's own SQLite table. A row holds the access code only as a `secret:ALIAS`
 * reference and the serial as given (a value or a reference); the secret store holds the values.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-printers',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE printers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          host TEXT NOT NULL,
          serial TEXT NOT NULL,
          access_code TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      ),
    ),
  },
]

export const PrinterRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  host: Schema.String,
  /** The serial, or a `secret:ALIAS` reference to it. */
  serial: Schema.String,
  /** Always a `secret:ALIAS` reference. */
  access_code: Schema.String,
  created_at: Schema.Number,
  updated_at: Schema.Number,
})
export type PrinterRow = typeof PrinterRow.Type

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(PrinterRow))

const failure = (cause: { readonly message: string }) =>
  new PrinterConfigRefused({
    reason: 'invalid',
    message: `the printer list could not be read or written: ${cause.message}`,
    hint: 'Check that the database file is writable and not locked by another process, then retry; the printers are unchanged.',
  })

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const all = sql`SELECT * FROM printers ORDER BY created_at, id`.pipe(Effect.flatMap(decodeRows), Effect.mapError(failure))
  return {
    all,
    insert: (row: PrinterRow) => sql`INSERT INTO printers ${sql.insert({ ...row })}`.pipe(Effect.asVoid, Effect.mapError(failure)),
    update: (row: PrinterRow) =>
      sql`UPDATE printers SET name = ${row.name}, model = ${row.model}, host = ${row.host}, serial = ${row.serial}, access_code = ${row.access_code}, updated_at = ${row.updated_at} WHERE id = ${row.id}`.pipe(
        Effect.asVoid,
        Effect.mapError(failure),
      ),
    remove: (id: string) => sql`DELETE FROM printers WHERE id = ${id}`.pipe(Effect.asVoid, Effect.mapError(failure)),
  } as const
})
