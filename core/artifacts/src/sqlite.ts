import { Database } from "bun:sqlite";
import type { Digest } from "@gooi/kernel/types";
import type { ArtifactSink, ArtifactSource } from "./types.js";

export interface SqliteArtifactReader {
  readonly source: ArtifactSource;
  close(): void;
}
export interface SqliteArtifactStore extends SqliteArtifactReader {
  readonly sink: ArtifactSink;
}

function sourceFor(db: Database): ArtifactSource {
  const select = db.query<{ content: string }, [string]>(
    "SELECT content FROM gooi_artifacts_v1 WHERE digest = ?",
  );
  return Object.freeze({
    async read(digest: Digest) {
      return select.get(digest)?.content ?? null;
    },
  });
}

/** Bun-only adapter. Owns one SQLite connection; callers choose its location.
 * Writes commit with synchronous=FULL before resolving. */
export function openSqliteArtifactStore(filename: string): SqliteArtifactStore {
  const db = new Database(filename, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = FULL");
    db.run(
      "CREATE TABLE IF NOT EXISTS gooi_artifacts_v1 (digest TEXT PRIMARY KEY, content TEXT NOT NULL) STRICT",
    );
    const insert = db.query(
      "INSERT INTO gooi_artifacts_v1 (digest, content) VALUES (?, ?) ON CONFLICT(digest) DO NOTHING",
    );
    const select = db.query<{ content: string }, [string]>(
      "SELECT content FROM gooi_artifacts_v1 WHERE digest = ?",
    );
    const insertOnce = db.transaction(
      (digest: Digest, text: string): string | null => {
        if (insert.run(digest, text).changes === 1) return null;
        return select.get(digest)!.content;
      },
    );
    return Object.freeze({
      source: sourceFor(db),
      sink: Object.freeze({
        async putIfAbsent(digest: Digest, text: string) {
          return insertOnce.immediate(digest, text);
        },
      }),
      close: () => db.close(),
    });
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Opens an existing database without write or creation authority. */
export function openSqliteArtifactReader(
  filename: string,
): SqliteArtifactReader {
  const db = new Database(filename, { readonly: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return Object.freeze({ source: sourceFor(db), close: () => db.close() });
  } catch (error) {
    db.close();
    throw error;
  }
}
