import { Database } from "bun:sqlite";
import { cursorOf, decodeRecord, sameCursor } from "./record.js";
import {
  AttemptJournalError,
  type AppendCommit,
  type AttemptAppender,
  type AttemptCreator,
  type AttemptCursor,
  type AttemptSource,
} from "./types.js";

export interface SqliteAttemptReader {
  readonly source: AttemptSource;
  close(): void;
}
export interface SqliteAttemptStore extends SqliteAttemptReader {
  readonly creator: AttemptCreator;
  readonly appender: AttemptAppender;
}
type Row = { position: number; content: string };

function checked(row: Row | null, attempt: string): string | null {
  if (!row) return null;
  const a = decodeRecord(row.content);
  if (a.value.attempt !== attempt || a.value.position !== row.position)
    throw new AttemptJournalError(
      "integrity",
      "Stored record differs from its journal index",
    );
  return row.content;
}
function sourceFor(db: Database): AttemptSource {
  const last = db.query<Row, [string]>(
    "SELECT position, content FROM gooi_attempts_v1 WHERE attempt = ? ORDER BY position DESC LIMIT 1",
  );
  const at = db.query<Row, [string, number]>(
    "SELECT position, content FROM gooi_attempts_v1 WHERE attempt = ? AND position = ?",
  );
  const range = db.query<Row, [string, number, number, number]>(
    "SELECT position, content FROM gooi_attempts_v1 WHERE attempt = ? AND position > ? AND position <= ? ORDER BY position LIMIT ?",
  );
  const page = db.transaction(
    (attempt: string, after: number, through: number | null, limit: number) => {
      const head =
        through === null ? last.get(attempt) : at.get(attempt, through);
      return {
        head: checked(head, attempt),
        anchor: after < 0 ? null : checked(at.get(attempt, after), attempt),
        records: head
          ? range
              .all(attempt, after, head.position, limit)
              .map((row) => checked(row, attempt)!)
          : [],
      };
    },
  );
  return Object.freeze({
    async read(
      attempt: string,
      after: number,
      through: number | null,
      limit: number,
    ) {
      return page.deferred(attempt, after, through, limit);
    },
  });
}

/** Bun-only adapter. The immediate transaction owns both slot inspection and
 * head comparison. Acknowledgements follow commit; no update/delete API exists. */
export function openSqliteAttemptStore(filename: string): SqliteAttemptStore {
  const db = new Database(filename, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = FULL");
    db.run(
      "CREATE TABLE IF NOT EXISTS gooi_attempts_v1 (attempt TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0), content TEXT NOT NULL, PRIMARY KEY(attempt, position)) STRICT",
    );
    const last = db.query<Row, [string]>(
      "SELECT position, content FROM gooi_attempts_v1 WHERE attempt = ? ORDER BY position DESC LIMIT 1",
    );
    const at = db.query<Row, [string, number]>(
      "SELECT position, content FROM gooi_attempts_v1 WHERE attempt = ? AND position = ?",
    );
    const insert = db.query(
      "INSERT INTO gooi_attempts_v1 (attempt, position, content) VALUES (?, ?, ?)",
    );
    const create = db.transaction(
      (attempt: string, text: string): string | null => {
        const a = decodeRecord(text);
        if (a.value.attempt !== attempt || a.value.position !== 0)
          throw new AttemptJournalError(
            "integrity",
            "Invalid opening record for this attempt",
          );
        const existing = checked(at.get(attempt, 0), attempt);
        if (existing !== null) return existing;
        if (last.get(attempt))
          throw new AttemptJournalError(
            "integrity",
            "Attempt is missing its opening record",
          );
        insert.run(attempt, 0, text);
        return null;
      },
    );
    const append = db.transaction(
      (after: AttemptCursor, text: string): AppendCommit => {
        const a = decodeRecord(text);
        if (
          a.value.attempt !== after.attempt ||
          a.value.position !== after.position + 1 ||
          a.value.previous !== after.digest
        )
          throw new AttemptJournalError(
            "integrity",
            "Invalid next record for this cursor",
          );
        const existing = checked(
          at.get(after.attempt, a.value.position),
          after.attempt,
        );
        if (existing !== null) return { kind: "existing", text: existing };
        const head = checked(last.get(after.attempt), after.attempt);
        if (head === null || !sameCursor(cursorOf(decodeRecord(head)), after))
          return { kind: "conflict" };
        insert.run(after.attempt, a.value.position, text);
        return { kind: "appended" };
      },
    );
    return Object.freeze({
      creator: Object.freeze({
        async createIfAbsent(attempt: string, text: string) {
          return create.immediate(attempt, text);
        },
      }),
      appender: Object.freeze({
        async appendIfHead(after: AttemptCursor, text: string) {
          return append.immediate(after, text);
        },
      }),
      source: sourceFor(db),
      close: () => db.close(),
    });
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openSqliteAttemptReader(filename: string): SqliteAttemptReader {
  const db = new Database(filename, { readonly: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return Object.freeze({ source: sourceFor(db), close: () => db.close() });
  } catch (error) {
    db.close();
    throw error;
  }
}
