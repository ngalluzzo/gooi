import { expect, spyOn, test } from "bun:test";
import { Ajv2020 } from "ajv/dist/2020";
import { artifact } from "@gooi/kernel/evidence";
import type { Value } from "@gooi/kernel/types";
import * as values from "@gooi/kernel/value";
import { edge, invoke, path } from "./invoke.js";
import { checkInput } from "./schema.js";

const INPUT = { id: "urn:test:schema-input", version: 1 };
const CLAIM = { id: "urn:test:schema-claim", version: 1 };
const make = (inputSchema: Value, run = () => {}) =>
  edge(
    {
      operation: { input: INPUT, output: INPUT },
      inputSchema,
      claim: CLAIM,
      scope: "Preserved input",
    },
    (input) => {
      run();
      return input.value;
    },
  );

function churnCache(label: string) {
  for (let i = 0; i < 256; i++)
    make({ title: `${label}-${i}`, type: "integer" });
}

test("async schemas reject without running implementations in leaf, flat, and nested paths", async () => {
  const schemas: Value[] = [
    { $async: true, type: "integer" },
    {
      $async: true,
      $defs: { value: { type: "integer" } },
      $ref: "#/$defs/value",
    },
    {
      $defs: { value: { $async: true, type: "integer" } },
      $ref: "#/$defs/value",
    },
  ];
  for (const schema of schemas) {
    let runs = 0;
    const leaf = make(schema, () => runs++);
    for (const program of [
      leaf,
      { ...leaf, inputSchema: schema },
      path(leaf),
      path(path(leaf)),
    ]) {
      // Test valid input first: a broken synchronous gate would execute without
      // leaving a rejected async validation Promise behind in the test runner.
      for (const value of [1, "invalid"])
        await expect(invoke(program, artifact(INPUT, value))).rejects.toThrow(
          /async/iu,
        );
    }
    expect(runs).toBe(0);
  }
});

test("equivalent owned snapshots share one compilation across independent and nested paths", async () => {
  const id = "urn:test:shared-owned-schema";
  const schema = { $id: id, type: "integer" };
  const first = make(schema);
  const second = make({ type: "integer", $id: id });
  expect(first.inputSchema).not.toBe(second.inputSchema);
  let nested = second;
  for (let i = 0; i < 32; i++) nested = path(nested);

  const compile = spyOn(Ajv2020.prototype, "compile");
  try {
    const input = artifact(INPUT, 1);
    const expected = await invoke(path(first), input);
    expect(await invoke(nested, input)).toEqual(expected);
    expect(await invoke(path(second), input)).toEqual(expected);
    await expect(invoke(nested, artifact(INPUT, "invalid"))).rejects.toThrow(
      "Input must be integer",
    );
    expect(
      compile.mock.calls.filter(([s]) => typeof s === "object" && s.$id === id),
    ).toHaveLength(1);
  } finally {
    compile.mockRestore();
  }
});

test("immutable cache hits do not copy or serialize the schema", () => {
  const leaf = make({
    $id: "urn:test:immutable-schema-fast-path",
    type: "integer",
    description: "x".repeat(2_000_000),
  });
  const owned = path(path(leaf)).inputSchema!;
  checkInput(owned, 1);
  churnCache("immutable-fast-path");
  const snapshot = spyOn(values, "snapshot");
  const canonical = spyOn(values, "canonical");
  try {
    for (let i = 0; i < 50; i++) checkInput(owned, 1);
    expect(snapshot).not.toHaveBeenCalled();
    expect(canonical).not.toHaveBeenCalled();
  } finally {
    snapshot.mockRestore();
    canonical.mockRestore();
  }
  expect(() => checkInput(owned, "invalid")).toThrow("Input must be integer");
});

for (const pressure of ["entries", "characters"] as const) {
  test(`live owned snapshots share a validator after ${pressure} eviction`, async () => {
    const id = `urn:test:live-schema-after-${pressure}-eviction`;
    const schema = { $id: id, type: "integer" };
    const first = make(schema);
    const compile = spyOn(Ajv2020.prototype, "compile");
    try {
      await invoke(first, artifact(INPUT, 1));
      if (pressure === "entries") churnCache("live-schema");
      else
        for (let i = 0; i < 2; i++)
          make({
            title: `character-pressure-${i}`,
            type: "integer",
            description: "x".repeat(2_200_000),
          });
      // Create the equivalent owner before accessing the original again. A
      // recency refresh alone cannot recover this evicted prepared entry.
      const second = make({ ...schema });
      await invoke(second, artifact(INPUT, 1));
      expect(await invoke(path(path(second)), artifact(INPUT, 1))).toEqual(
        await invoke(path(first), artifact(INPUT, 1)),
      );
      await expect(
        invoke(path(path(first)), artifact(INPUT, "invalid")),
      ).rejects.toThrow("Input must be integer");
      expect(
        compile.mock.calls.filter(
          ([s]) => typeof s === "object" && s.$id === id,
        ),
      ).toHaveLength(1);
    } finally {
      compile.mockRestore();
    }
  });
}

test("immutable compilation failures are reused after eviction and keep their diagnostics", async () => {
  const schemas: ({ $id: string } & Record<string, Value>)[] = [
    { $id: "urn:test:cached-async-root", $async: true, type: "integer" },
    {
      $id: "urn:test:cached-async-ref",
      $defs: { value: { $async: true, type: "integer" } },
      $ref: "#/$defs/value",
    },
    {
      $id: "urn:test:cached-missing-ref",
      $ref: "https://schemas.test/cache/missing.json",
    },
  ];
  for (const schema of schemas) {
    let runs = 0;
    const leaf = make(schema, () => runs++);
    const compile = spyOn(Ajv2020.prototype, "compile");
    try {
      const failure: unknown = await invoke(leaf, artifact(INPUT, 1)).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error))
        throw new Error("Expected a compilation failure");
      // A caller must not be able to corrupt another owner's cached failure.
      failure.message = "Caller changed this error";
      if ("missingRef" in failure) failure.missingRef = "urn:test:changed-ref";
      for (let i = 0; i < 3; i++)
        await expect(invoke(leaf, artifact(INPUT, 1))).rejects.toThrow(
          /async|resolve/iu,
        );
      churnCache("failed-schema");
      const copy = make(structuredClone(schema), () => runs++);
      for (const program of [copy, path(leaf), path(path(copy))]) {
        for (const value of [1, "invalid"])
          await expect(invoke(program, artifact(INPUT, value))).rejects.toThrow(
            /async|resolve/iu,
          );
      }
      if (schema.$ref === "https://schemas.test/cache/missing.json") {
        await expect(invoke(copy, artifact(INPUT, 1))).rejects.toMatchObject({
          missingRef: "https://schemas.test/cache/missing.json",
          missingSchema: "https://schemas.test/cache/missing.json",
        });
      }
      const id = schema.$id;
      expect(
        compile.mock.calls.filter(
          ([s]) => typeof s === "object" && s.$id === id,
        ),
      ).toHaveLength(1);
      expect(runs).toBe(0);
    } finally {
      compile.mockRestore();
    }
  }
});

test("a mutable schema can recover from a cached referenced async failure", async () => {
  const id = "urn:test:recover-async-ref";
  const schema = {
    $id: id,
    $defs: { value: { $async: true, type: "integer" } },
    $ref: "#/$defs/value",
  };
  let runs = 0;
  const leaf = make(schema, () => runs++);
  const custom = { ...leaf, inputSchema: schema };
  const compile = spyOn(Ajv2020.prototype, "compile");
  try {
    for (let i = 0; i < 3; i++)
      await expect(invoke(custom, artifact(INPUT, 1))).rejects.toThrow(
        /async/iu,
      );
    churnCache("recover-async-ref");
    schema.$defs.value.$async = false;
    await invoke(custom, artifact(INPUT, 1));
    await expect(invoke(custom, artifact(INPUT, "invalid"))).rejects.toThrow(
      "Input must be integer",
    );
    await expect(invoke(path(path(leaf)), artifact(INPUT, 1))).rejects.toThrow(
      /async/iu,
    );
    schema.$defs.value.$async = true;
    await expect(invoke(custom, artifact(INPUT, 1))).rejects.toThrow(/async/iu);
    expect(
      compile.mock.calls.filter(([s]) => typeof s === "object" && s.$id === id),
    ).toHaveLength(2);
    expect(runs).toBe(1);
  } finally {
    compile.mockRestore();
  }
});

test("a repaired local reference recovers without resolving another document's cached failure", async () => {
  const id = "https://schemas.test/recover/root.json";
  const ref = "https://schemas.test/recover/value.json";
  const schema = {
    $id: id,
    $defs: {} as Record<string, Value>,
    $ref: "value.json",
  };
  const leaf = make(schema);
  const custom = { ...leaf, inputSchema: schema };
  const foreign = make({ $ref: ref });
  const compile = spyOn(Ajv2020.prototype, "compile");
  try {
    await expect(invoke(custom, artifact(INPUT, 1))).rejects.toMatchObject({
      missingRef: ref,
    });
    await expect(invoke(foreign, artifact(INPUT, 1))).rejects.toMatchObject({
      missingRef: ref,
    });
    churnCache("recover-local-ref");
    schema.$defs.value = { $id: "value.json", type: "integer" };
    await invoke(custom, artifact(INPUT, 1));
    await expect(invoke(custom, artifact(INPUT, "invalid"))).rejects.toThrow(
      "Input must be integer",
    );
    await expect(
      invoke(path(path(leaf)), artifact(INPUT, 1)),
    ).rejects.toMatchObject({ missingRef: ref });
    await expect(
      invoke(path(path(foreign)), artifact(INPUT, 1)),
    ).rejects.toMatchObject({ missingRef: ref });
    delete schema.$defs.value;
    await expect(invoke(custom, artifact(INPUT, 1))).rejects.toMatchObject({
      missingRef: ref,
    });
    expect(
      compile.mock.calls.filter(([s]) => typeof s === "object" && s.$id === id),
    ).toHaveLength(2);
    expect(
      compile.mock.calls.filter(
        ([s]) => typeof s === "object" && s.$ref === ref,
      ),
    ).toHaveLength(1);
  } finally {
    compile.mockRestore();
  }
});

test("shared validators isolate identical IDs and relative anchored references by full document", async () => {
  const root = "https://schemas.test/exchange/root.json";
  const schema = (type: string) => ({
    $id: root,
    $defs: { value: { $id: "child.json", $anchor: "value", type } },
    $ref: "child.json#value",
  });
  for (const [type, valid, invalid] of [
    ["integer", 1, "one"],
    ["string", "one", 1],
  ] as const) {
    const first = make(schema(type));
    const second = make(schema(type));
    const flat = path(first);
    const nested = path(path(second));
    expect(await invoke(nested, artifact(INPUT, valid))).toEqual(
      await invoke(flat, artifact(INPUT, valid)),
    );
    for (const program of [flat, nested])
      await expect(
        invoke(program, artifact(INPUT, invalid)),
      ).rejects.toMatchObject({ name: "InputError" });
  }
  let runs = 0;
  for (const ref of [root, "https://schemas.test/exchange/child.json#value"]) {
    const foreign = make({ $ref: ref }, () => runs++);
    for (const program of [foreign, path(foreign), path(path(foreign))])
      await expect(invoke(program, artifact(INPUT, 1))).rejects.toMatchObject({
        missingRef: ref,
      });
  }
  expect(runs).toBe(0);
});

test("mutating a referenced definition selects its own validator without changing owned snapshots", async () => {
  const id = "urn:test:mutable-referenced-schema";
  const schema = {
    $id: id,
    $defs: { value: { type: "integer" } },
    $ref: "#/$defs/value",
  };
  const leaf = make(schema);
  const custom = { ...leaf, inputSchema: schema };
  const compile = spyOn(Ajv2020.prototype, "compile");
  try {
    await invoke(custom, artifact(INPUT, 1));
    schema.$defs.value.type = "string";
    await invoke(custom, artifact(INPUT, "one"));
    await expect(invoke(custom, artifact(INPUT, 1))).rejects.toThrow(
      "Input must be string",
    );
    await invoke(leaf, artifact(INPUT, 1));
    await expect(
      invoke(path(path(leaf)), artifact(INPUT, "one")),
    ).rejects.toThrow("Input must be integer");
    schema.$defs.value.type = "integer";
    await invoke(custom, artifact(INPUT, 1));
    expect(
      compile.mock.calls.filter(([s]) => typeof s === "object" && s.$id === id),
    ).toHaveLength(2);
  } finally {
    compile.mockRestore();
  }
});
