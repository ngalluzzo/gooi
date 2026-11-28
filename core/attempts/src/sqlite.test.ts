import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifact, artifactId } from "@gooi/kernel/evidence";
import { createBeginAttempt, createReadAttempt } from "./index.js";
import { openSqliteAttemptReader, openSqliteAttemptStore } from "./sqlite.js";

const ref = (value: unknown) => {
  const a = artifact({ id: "urn:test:sqlite-attempt", version: 1 }, value);
  return { contract: a.contract, digest: artifactId(a) };
};
const request = ref("request");
const worker = String.raw`
import { openSqliteAttemptStore, openSqliteAttemptReader } from "@gooi/attempts/sqlite";
import { createBeginAttempt, createAppendAttemptEvent, createReadAttempt } from "@gooi/attempts";
const args = await Bun.stdin.json();
try {
  const store = args.mode === "read" ? openSqliteAttemptReader(args.database) : openSqliteAttemptStore(args.database);
  let result;
  if (args.mode === "begin") result = await createBeginAttempt(store.creator)(args.input);
  else if (args.mode === "append") result = await createAppendAttemptEvent(store.appender)(args.input);
  else result = await createReadAttempt(store.source)(args.input);
  // Deliberately exit naturally without closing the SQLite connection.
  console.log(JSON.stringify({ ok: true, result }));
} catch (error) { console.log(JSON.stringify({ ok: false, code: error.code, message: error.message })); }
`;
const runner = String.raw`
import { appendFileSync } from "node:fs";
import { openSqliteAttemptStore } from "@gooi/attempts/sqlite";
import { createBeginAttempt, createAppendAttemptEvent } from "@gooi/attempts";
import { createRunAttempt, attemptRequest, attemptEvent } from "@gooi/attempts/run";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { createPutArtifact, createGetArtifact } from "@gooi/artifacts";
import { createInstalledCatalog, createResolveExecutable } from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import { edge } from "@gooi/exchange";
const args = await Bun.stdin.json();
const storage = openSqliteArtifactStore(args.database);
const journal = openSqliteAttemptStore(args.database);
const put = createPutArtifact(storage.sink);
const data = { id: "urn:test:process-effect", version: 1 };
const operation = { input: data, output: data };
const executor = { build: digest("trusted process test installation"), entry: "effect" };
const implementation = edge({ operation, claim: { id: "urn:test:effect", version: 1 }, scope: "Appended one line" }, () => {
  appendFileSync(args.effects, "effect\n");
  return "done";
});
const request = await put(attemptRequest({ executor, input: await put(artifact(data, null)) }));
const beginAttempt = createBeginAttempt(journal.creator);
const appendAttemptEvent = createAppendAttemptEvent(journal.appender);
if (args.mode === "mark") {
  const opening = await beginAttempt({ attempt: args.attempt, request });
  await appendAttemptEvent({ after: opening.cursor, event: await put(attemptEvent({ kind: "dispatch-intended", executor, operation })) });
  console.log(JSON.stringify({ kind: "marked" }));
} else {
  const run = createRunAttempt({ beginAttempt, appendAttemptEvent, putArtifact: put,
    getArtifact: createGetArtifact(storage.source),
    resolveExecutable: createResolveExecutable(createInstalledCatalog([{ ref: executor, implementation }])),
  });
  const result = await run({ attempt: args.attempt, request });
  console.log(JSON.stringify({ kind: result.kind }));
}
`;
async function child(code: string, args: unknown) {
  const process = Bun.spawn([Bun.which("bun")!, "-e", code], {
    cwd: new URL("../", import.meta.url).pathname,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  process.stdin.write(JSON.stringify(args));
  process.stdin.end();
  const [out, error, exit] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exit !== 0) throw new Error(error);
  return JSON.parse(out);
}

test("independent processes commit one opening and deduplicate concurrent identical appends", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-attempt-processes-"));
  const database = join(dir, "journal.sqlite");
  try {
    openSqliteAttemptStore(database).close();
    const openings = await Promise.all(
      Array.from({ length: 6 }, () =>
        child(worker, {
          database,
          mode: "begin",
          input: { attempt: "shared", request },
        }),
      ),
    );
    expect(openings.every((o) => o.ok)).toBe(true);
    expect(openings.filter((o) => o.result.created)).toHaveLength(1);
    const after = openings[0].result.cursor;
    const appends = await Promise.all(
      Array.from({ length: 6 }, () =>
        child(worker, {
          database,
          mode: "append",
          input: { after, event: ref("one") },
        }),
      ),
    );
    expect(appends.every((o) => o.ok)).toBe(true);
    expect(appends.filter((o) => o.result.appended)).toHaveLength(1);
    const read = await child(worker, {
      database,
      mode: "read",
      input: { attempt: "shared" },
    });
    expect(read.result.records).toHaveLength(2);
    expect(read.result.head).toEqual(appends[0].result.cursor);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("competing processes cannot overwrite or silently rebase a stale append", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-attempt-conflict-"));
  const database = join(dir, "journal.sqlite");
  try {
    const opening = await child(worker, {
      database,
      mode: "begin",
      input: { attempt: "shared", request },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, (_, n) =>
        child(worker, {
          database,
          mode: "append",
          input: { after: opening.result.cursor, event: ref(n) },
        }),
      ),
    );
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok).map((o) => o.code)).toEqual(
      Array(5).fill("conflict"),
    );
    expect(
      (
        await child(worker, {
          database,
          mode: "read",
          input: { attempt: "shared" },
        })
      ).result.records,
    ).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two runner processes invoke once, and a fresh process never resumes a dispatch marker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-attempt-runners-"));
  const database = join(dir, "journal.sqlite"),
    effects = join(dir, "effects.txt");
  try {
    openSqliteAttemptStore(database).close();
    const args = { database, effects, attempt: "shared", mode: "run" };
    const outcomes = await Promise.all([
      child(runner, args),
      child(runner, args),
    ]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(["existing", "result"]);
    expect(await readFile(effects, "utf8")).toBe("effect\n");
    await child(runner, { ...args, attempt: "interrupted", mode: "mark" });
    expect(
      (await child(runner, { ...args, attempt: "interrupted" })).kind,
    ).toBe("existing");
    expect(await readFile(effects, "utf8")).toBe("effect\n");
    const page = await child(worker, {
      database,
      mode: "read",
      input: { attempt: "interrupted" },
    });
    expect(page.result.records).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("read-only connections retrieve durable history and cannot create absent stores", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-attempt-reader-"));
  const database = join(dir, "journal.sqlite"),
    missing = join(dir, "missing.sqlite");
  try {
    const store = openSqliteAttemptStore(database);
    const opening = await createBeginAttempt(store.creator)({
      attempt: "one",
      request,
    });
    store.close();
    const reader = openSqliteAttemptReader(database);
    try {
      expect(Object.keys(reader)).toEqual(["source", "close"]);
      expect(
        (await createReadAttempt(reader.source)({ attempt: "one" })).head,
      ).toEqual(opening.cursor);
    } finally {
      reader.close();
    }
    expect(() => openSqliteAttemptReader(missing)).toThrow();
    expect(existsSync(missing)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the adapter detects content moved under another attempt's database index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-attempt-corrupt-"));
  const database = join(dir, "journal.sqlite");
  try {
    const store = openSqliteAttemptStore(database);
    await createBeginAttempt(store.creator)({ attempt: "one", request });
    store.close();
    const db = new Database(database);
    db.run("UPDATE gooi_attempts_v1 SET attempt = 'other'");
    db.close();
    const reader = openSqliteAttemptReader(database);
    try {
      await expect(
        createReadAttempt(reader.source)({ attempt: "other" }),
      ).rejects.toMatchObject({ code: "integrity" });
    } finally {
      reader.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
