import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { invoke } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import {
  createInterpreter,
  native,
  readUse,
  request,
  type ExactRef,
  type Receipt,
  type UseArtifact,
} from "@gooi/sequence";
import { buildRequest, createBuilder } from "../../builder";
import {
  BINDING,
  EQUALITY,
  ROWS,
  SCHEMA,
  SELECTION,
  makeStages,
} from "./stages";

type Relation = "returns" | "inspection_queue" | "summary";
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';

async function openProbe() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE returns (id INTEGER PRIMARY KEY, condition TEXT, depot TEXT);
    INSERT INTO returns VALUES (1, 'worn', 'north'), (2, 'ready', 'north'), (3, 'worn', 'archive'),
      (4, 'WORN', 'north'), (5, NULL, 'south'), (6, 'worn', 'south');
    CREATE VIEW inspection_queue AS SELECT id, condition, depot FROM returns WHERE depot <> 'archive';
    CREATE VIEW summary AS SELECT id AS condition FROM returns;
  `);
  const store = openSqliteArtifactStore(":memory:");
  const get = createGetArtifact(store.source),
    put = createPutArtifact(store.sink);
  const { compilers, runtime, adapter } = await makeStages(get, put);
  const manifests = await Promise.all(
    compilers.map((stage) =>
      put(native({ ...stage.ref, operation: stage.implementation.operation })),
    ),
  );
  const adapterRef = await put(
    native({ ...adapter.ref, operation: adapter.implementation.operation }),
  );
  const builder = createBuilder({
    get,
    put,
    resolve: createResolveExecutable(createInstalledCatalog(compilers)),
  });
  const resolveRuntime = createResolveExecutable(
    createInstalledCatalog([runtime]),
  );
  const interpreter = createInterpreter({
    artifact: get,
    native: async ({ value: { build, entry } }) =>
      (await resolveRuntime({ build, entry })).implementation,
  });

  async function schema(relation: Relation) {
    const columns = db
      .query("SELECT name, type FROM pragma_table_info(?) ORDER BY cid")
      .all(relation);
    return put(artifact(SCHEMA, { relation, columns }));
  }
  async function build(binding: ExactRef, available = manifests) {
    const result = await invoke(
      builder,
      buildRequest(binding, available, { input: ROWS, output: SELECTION }),
    );
    return readUse(result.artifact);
  }
  async function run(use: UseArtifact, relation: Relation) {
    const rows = db
      .query("SELECT * FROM " + identifier(relation) + " ORDER BY id")
      .all();
    const batch = artifact(ROWS, { schema: await schema(relation), rows });
    const result = await invoke(interpreter, request(use.value, batch));
    return result.artifact.value as unknown as Receipt;
  }
  return {
    db,
    manifests,
    adapterRef,
    build,
    run,
    expression: (field: string, literal: string) =>
      put(artifact(EQUALITY, { field, literal })),
    bind: async (relation: Relation, expression: ExactRef) =>
      put(artifact(BINDING, { schema: await schema(relation), expression })),
    close() {
      store.close();
      db.close();
    },
  };
}

let probe: Awaited<ReturnType<typeof openProbe>>;
beforeEach(async () => {
  probe = await openProbe();
});
afterEach(() => probe.close());

test("compiled row selections agree with SQLite for a table and a saved query", async () => {
  const cases = [
    ["condition", "worn"],
    ["condition", "WORN"],
    ["condition", "unseen"],
    ["depot", "south"],
    ["depot", "O'Brien"],
  ] as const;
  for (const [field, literal] of cases) {
    const expression = await probe.expression(field, literal);
    for (const relation of ["returns", "inspection_queue"] as const) {
      const use = await probe.build(await probe.bind(relation, expression));
      // The compiled filter must still work on data that arrives after the build.
      probe.db
        .query("INSERT INTO returns(condition, depot) VALUES (?, ?)")
        .run("worn", "O'Brien");
      const receipt = await probe.run(use, relation);
      const sql =
        "SELECT * FROM " +
        identifier(relation) +
        " WHERE " +
        identifier(field) +
        " = ? ORDER BY id";
      const expected = probe.db.query(sql).all(literal);
      expect(receipt.status).toBe("completed");
      expect(receipt.output).toEqual(artifact(SELECTION, expected));
    }
  }
});

test("a missing version adapter breaks the build and manifest order does not change it", async () => {
  const binding = await probe.bind(
    "returns",
    await probe.expression("depot", "north"),
  );
  const withoutAdapter = probe.manifests.filter(
    (ref) => ref.digest !== probe.adapterRef.digest,
  );
  await expect(probe.build(binding, withoutAdapter)).rejects.toThrow(
    "No runtime path",
  );
  const use = await probe.build(binding);
  expect(await probe.build(binding, [...probe.manifests].reverse())).toEqual(
    use,
  );
  const receipt = await probe.run(use, "returns");
  expect(receipt.output).toEqual(
    artifact(
      SELECTION,
      probe.db
        .query("SELECT * FROM returns WHERE depot = 'north' ORDER BY id")
        .all(),
    ),
  );
});

test("the checker rejects missing and non-text columns before execution", async () => {
  const missing = await probe.bind(
    "returns",
    await probe.expression("previous_condition", "worn"),
  );
  await expect(probe.build(missing)).rejects.toThrow(
    "Missing column: previous_condition",
  );
  const incompatible = await probe.bind(
    "summary",
    await probe.expression("condition", "worn"),
  );
  await expect(probe.build(incompatible)).rejects.toThrow(
    "Text equality requires a TEXT column: condition",
  );
});

test("a batch with a different schema pin stops even when its fields look identical", async () => {
  const use = await probe.build(
    await probe.bind("returns", await probe.expression("condition", "worn")),
  );
  const receipt = await probe.run(use, "inspection_queue");
  expect(receipt.status).toBe("stopped");
  expect(receipt.issue?.message).toBe(
    "Batch schema differs from checked schema",
  );
  expect(receipt.output).toBeNull();
});

test("counterexample: the schema pin omits collation, so a passing receipt can disagree with SQLite", async () => {
  const expression = await probe.expression("condition", "worn");
  const binding = await probe.bind("returns", expression);
  const use = await probe.build(binding);
  // Same relation, columns, types and data. Only equality semantics change.
  probe.db.exec(`
    ALTER TABLE returns RENAME TO original_returns;
    CREATE TABLE returns (id INTEGER PRIMARY KEY, condition TEXT COLLATE NOCASE, depot TEXT);
    INSERT INTO returns SELECT * FROM original_returns;
  `);
  expect(await probe.bind("returns", expression)).toEqual(binding);
  const receipt = await probe.run(use, "returns");
  const sqliteIds = probe.db
    .query<{ id: number }, []>(
      "SELECT id FROM returns WHERE condition = 'worn' ORDER BY id",
    )
    .all();
  expect(receipt.status).toBe("completed");
  expect(
    (receipt.output?.value as { id: number }[]).map((row) => row.id),
  ).toEqual([1, 3, 6]);
  expect(sqliteIds.map((row) => row.id)).toEqual([1, 3, 4, 6]);
});
