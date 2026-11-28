import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifact, artifactId } from "@gooi/kernel/evidence";
import { canonical } from "@gooi/kernel/value";
import { readSequence } from "@gooi/sequence";
import { createGetArtifact, createPutArtifact } from "./index.js";
import { openSqliteArtifactReader, openSqliteArtifactStore } from "./sqlite.js";

const CONTRACT = { id: "urn:test:sqlite-artifact", version: 1 };
const directories: string[] = [];
async function databasePath() {
  const directory = await mkdtemp(join(tmpdir(), "gooi-artifacts-test-"));
  directories.push(directory);
  return join(directory, "artifacts.sqlite");
}
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

const workerPath = new URL("../examples/handoff.ts", import.meta.url).pathname;
async function worker(mode: string, filename: string, value: unknown) {
  const child = Bun.spawn([process.execPath, workerPath, mode, filename], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(JSON.stringify(value));
  child.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  return JSON.parse(stdout);
}

describe("SQLite artifact adapter", () => {
  test("stores a sequence in one process and retrieves it in an independent read-only process", async () => {
    const filename = await databasePath();
    const bundle = await Bun.file(
      new URL("../../sequence/examples/acknowledgement.json", import.meta.url),
    ).json();
    const definition = readSequence(
      bundle.artifacts.find(
        (a: { contract: { id: string } }) =>
          a.contract.id === "urn:gooi:sequence:definition",
      ),
    );
    const ref = await worker("put", filename, definition);
    const loaded = readSequence(await worker("get", filename, ref));
    expect(loaded).toEqual(definition);
    expect(artifactId(loaded)).toBe(ref.digest);
  });

  test("opening a reader exposes no write capability and does not create a missing store", async () => {
    const filename = await databasePath();
    expect(() => openSqliteArtifactReader(filename)).toThrow();
    expect(await Bun.file(filename).exists()).toBe(false);
    const store = openSqliteArtifactStore(filename);
    const a = artifact(CONTRACT, 42);
    const ref = await createPutArtifact(store.sink)(a);
    store.close();
    const reader = openSqliteArtifactReader(filename);
    try {
      expect("sink" in reader).toBe(false);
      expect(await createGetArtifact(reader.source)(ref)).toEqual(a);
    } finally {
      reader.close();
    }
  });

  test("concurrent independent producers converge on one immutable entry", async () => {
    const filename = await databasePath();
    openSqliteArtifactStore(filename).close();
    const a = artifact(CONTRACT, { text: "same content" });
    const refs = await Promise.all(
      Array.from({ length: 4 }, () => worker("put", filename, a)),
    );
    expect(refs.every((ref) => ref.digest === artifactId(a))).toBe(true);
    const inspection = new Database(filename, { readonly: true });
    try {
      expect(
        inspection
          .query("SELECT count(*) AS count FROM gooi_artifacts_v1")
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      inspection.close();
    }
  });

  test("insert-if-absent atomically preserves the first content across connections", async () => {
    const filename = await databasePath();
    const first = openSqliteArtifactStore(filename);
    const second = openSqliteArtifactStore(filename);
    const a = artifact(CONTRACT, "original");
    const digest = artifactId(a);
    const original = canonical(a);
    const conflicting = canonical(artifact(CONTRACT, "conflicting"));
    try {
      expect(await first.sink.putIfAbsent(digest, original)).toBeNull();
      expect(await second.sink.putIfAbsent(digest, conflicting)).toBe(original);
      expect(await first.source.read(digest)).toBe(original);
      expect(await second.source.read(digest)).toBe(original);
    } finally {
      first.close();
      second.close();
    }
  });

  test("corrupted stored content is refused on both get and repeat put without repair", async () => {
    const filename = await databasePath();
    const store = openSqliteArtifactStore(filename);
    const a = artifact(CONTRACT, { text: "original" });
    const ref = await createPutArtifact(store.sink)(a);
    const corruption = new Database(filename);
    try {
      for (const content of [
        "broken JSON",
        canonical(artifact(CONTRACT, "substituted")),
      ]) {
        corruption
          .query("UPDATE gooi_artifacts_v1 SET content = ? WHERE digest = ?")
          .run(content, ref.digest);
        expect(createGetArtifact(store.source)(ref)).rejects.toMatchObject({
          code: "integrity",
        });
        expect(createPutArtifact(store.sink)(a)).rejects.toMatchObject({
          code: "integrity",
        });
        expect(
          corruption
            .query("SELECT content FROM gooi_artifacts_v1 WHERE digest = ?")
            .get(ref.digest),
        ).toEqual({ content });
      }
    } finally {
      corruption.close();
      store.close();
    }
  });

  test("a committed write survives producer exit without explicitly closing SQLite", async () => {
    const filename = await databasePath();
    const a = artifact(CONTRACT, "committed");
    const code = `
      import { createPutArtifact } from ${JSON.stringify(new URL("./index.ts", import.meta.url).pathname)};
      import { openSqliteArtifactStore } from ${JSON.stringify(new URL("./sqlite.ts", import.meta.url).pathname)};
      const store = openSqliteArtifactStore(process.argv[1]);
      const ref = await createPutArtifact(store.sink)(await Bun.stdin.json());
      await Bun.write(Bun.stdout, JSON.stringify(ref));
      process.exit(0);
    `;
    const child = Bun.spawn([process.execPath, "--eval", code, filename], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(JSON.stringify(a));
    child.stdin.end();
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(await worker("get", filename, JSON.parse(stdout))).toEqual(a);
  });

  test("closed storage errors are not disguised as absence or success", async () => {
    const filename = await databasePath();
    const store = openSqliteArtifactStore(filename);
    const a = artifact(CONTRACT, null);
    const ref = await createPutArtifact(store.sink)(a);
    const get = createGetArtifact(store.source);
    const put = createPutArtifact(store.sink);
    store.close();
    expect(get(ref)).rejects.toThrow();
    expect(put(a)).rejects.toThrow();
  });
});
