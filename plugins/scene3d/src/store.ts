import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Scene3dRefused, type SceneHistoryEntry } from './contracts.ts'

/**
 * Every version of a scene file this server read or wrote, by revision: the base a later save is merged against. A
 * writer names the revision it read; as long as that version is here the merge is a real three-way one, so edits made
 * meanwhile by others survive. The newest `keptVersions` per file are kept.
 */

export const keptVersions = 200

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-scene3d-versions',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.andThen(
          sql`CREATE TABLE scene3d_versions (
            seq INTEGER PRIMARY KEY,
            path TEXT NOT NULL,
            revision TEXT NOT NULL,
            time INTEGER NOT NULL,
            by TEXT NOT NULL,
            summary TEXT NOT NULL,
            text TEXT NOT NULL,
            UNIQUE (path, revision)
          )`,
          sql`CREATE INDEX scene3d_versions_path ON scene3d_versions (path, seq)`,
        ),
      ),
    ),
  },
]

const TextRow = Schema.Struct({ text: Schema.String })
const HistoryRow = Schema.Struct({ revision: Schema.String, time: Schema.Number, by: Schema.String, summary: Schema.String })

const failure = (path: string) => (cause: { readonly message: string }) =>
  new Scene3dRefused({
    reason: 'unreadable',
    path,
    message: `the scene’s history could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

export const makeVersionStore = (sql: SqlClient.SqlClient) => {
  /** The text a revision of `path` had, if this server saw it. */
  const text = (path: string, revision: string) =>
    sql`SELECT text FROM scene3d_versions WHERE path = ${path} AND revision = ${revision}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(TextRow))),
      Effect.map(rows => rows[0]?.text),
      Effect.mapError(failure(path)),
    )

  /** Records a version; one already known keeps its first record (who wrote it, and when). */
  const record = (version: { readonly path: string; readonly revision: string; readonly at: number; readonly by: string; readonly summary: string; readonly text: string }) =>
    sql`INSERT INTO scene3d_versions (path, revision, time, by, summary, text)
        VALUES (${version.path}, ${version.revision}, ${version.at}, ${version.by}, ${version.summary}, ${version.text})
        ON CONFLICT (path, revision) DO NOTHING`.pipe(
      Effect.andThen(
        sql`DELETE FROM scene3d_versions WHERE path = ${version.path} AND seq NOT IN (
              SELECT seq FROM scene3d_versions WHERE path = ${version.path} ORDER BY seq DESC LIMIT ${keptVersions})`,
      ),
      Effect.asVoid,
      Effect.mapError(failure(version.path)),
    )

  /** Who wrote a revision, when the server wrote it. */
  const writer = (path: string, revision: string) =>
    sql`SELECT revision, time, by, summary FROM scene3d_versions WHERE path = ${path} AND revision = ${revision}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(HistoryRow))),
      Effect.map(rows => rows[0]?.by),
      Effect.mapError(failure(path)),
    )

  const history = (path: string, limit: number) =>
    sql`SELECT revision, time, by, summary FROM scene3d_versions WHERE path = ${path} ORDER BY seq DESC LIMIT ${limit}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(HistoryRow))),
      Effect.map(rows => rows.map((row): SceneHistoryEntry => ({ revision: row.revision, at: row.time, by: row.by, summary: row.summary }))),
      Effect.mapError(failure(path)),
    )

  return { text, record, writer, history }
}
