import { Database } from "bun:sqlite";
import { createBeginAttempt, createAppendAttemptEvent } from "@gooi/attempts";
import { openSqliteAttemptStore } from "@gooi/attempts/sqlite";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { canonical } from "@gooi/kernel/value";
import {
  createAuthoring,
  emptyHeads,
  type Heads,
  type HeadStore,
} from "./index.js";

/** Open storage for operation drafts, reviewed artifacts and their attempt journal. */
export function openSqliteAuthoring(filename: string) {
  const artifacts = openSqliteArtifactStore(filename);
  let db: Database | undefined;
  let journal: ReturnType<typeof openSqliteAttemptStore> | undefined;
  try {
    db = new Database(filename, { create: true, strict: true });
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA synchronous = FULL");
    db.run(
      "CREATE TABLE IF NOT EXISTS gooi_authoring_heads_v1 (app TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT",
    );
    const lookup = db.query<{ state: string }, [string]>(
      "SELECT state FROM gooi_authoring_heads_v1 WHERE app = ?",
    );
    const insert = db.query(
      "INSERT INTO gooi_authoring_heads_v1 VALUES (?, ?) ON CONFLICT(app) DO NOTHING",
    );
    const update = db.query(
      "UPDATE gooi_authoring_heads_v1 SET state = ? WHERE app = ? AND state = ?",
    );
    const heads: HeadStore = {
      async read(app) {
        const row = lookup.get(app);
        return row ? (JSON.parse(row.state) as Heads) : emptyHeads;
      },
      async compareAndSwap(app, expected, next) {
        const before = canonical(expected),
          after = canonical(next);
        return before === canonical(emptyHeads)
          ? insert.run(app, after).changes === 1
          : update.run(after, app, before).changes === 1;
      },
    };
    const get = createGetArtifact(artifacts.source),
      put = createPutArtifact(artifacts.sink);
    journal = openSqliteAttemptStore(filename);
    const studio = createAuthoring({
      get,
      put,
      heads,
      beginAttempt: createBeginAttempt(journal.creator),
      appendAttemptEvent: createAppendAttemptEvent(journal.appender),
    });
    const connection = db;
    return {
      ...studio,
      get,
      put,
      close() {
        journal?.close();
        connection.close();
        artifacts.close();
      },
    };
  } catch (error) {
    journal?.close();
    db?.close();
    artifacts.close();
    throw error;
  }
}
