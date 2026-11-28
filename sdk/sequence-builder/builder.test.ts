import { expect, test } from "bun:test";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { edge, invoke, type Implementation } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import type { Contract } from "@gooi/kernel/types";
import { digest } from "@gooi/kernel/value";
import {
  NATIVE,
  USE,
  configure,
  createInterpreter,
  native,
  readInput,
  readSequence,
  readUse,
  reference,
  request,
  sequence,
  type Receipt,
} from "@gooi/sequence";
import { buildRequest, createBuilder } from "./builder";
import { compilerManifest } from "./manifest";
import { describedContract } from "./schema";

const type = (name: string) => ({ id: "urn:test:builder:" + name, version: 1 });
function install(entry: string, implementation: Implementation) {
  const ref = { build: digest(entry), entry };
  return {
    ref,
    implementation,
    manifest: native({ ...ref, operation: implementation.operation }),
  };
}
function operation(
  input: Contract,
  output: Contract,
  apply: Parameters<typeof edge>[1],
) {
  return edge(
    {
      operation: { input, output },
      claim: type("observed"),
      scope: "Test transformation.",
    },
    apply,
  );
}

test("builds a two-edge runtime path independently of compiler order; unresolved and ambiguous paths fail", async () => {
  const store = openSqliteArtifactStore(":memory:");
  try {
    const get = createGetArtifact(store.source),
      put = createPutArtifact(store.sink);
    const plan = type("plan"),
      middle = type("middle"),
      other = type("unused");
    const source = type("input"),
      part = type("partial"),
      target = type("output");
    const calls: string[] = [];
    const first = install(
      "one",
      operation(source, part, ({ value }) => {
        calls.push("runtime");
        return String(value) + "1";
      }),
    );
    const second = install(
      "two",
      operation(part, target, ({ value }) => String(value) + "2"),
    );
    const alternate = install(
      "also-two",
      operation(part, target, () => "alternative"),
    );
    const prepare = install(
      "prepare",
      operation(plan, middle, ({ value }) => {
        calls.push("prepare");
        return value;
      }),
    );
    const emitOne = install(
      "emit-one",
      operation(middle, NATIVE, () => first.manifest.value),
    );
    const emitTwo = install(
      "emit-two",
      operation(plan, NATIVE, () => second.manifest.value),
    );
    const emitAlternative = install(
      "emit-alternative",
      operation(plan, NATIVE, () => alternate.manifest.value),
    );
    const unused = install(
      "unused",
      operation(plan, other, () => {
        throw new Error("Unreachable output");
      }),
    );
    const wrongVersion = install(
      "v2",
      operation({ ...plan, version: 2 }, NATIVE, () => {
        throw new Error("Wrong version");
      }),
    );
    const loop = install(
      "cycle",
      operation(middle, plan, ({ value }) => value),
    );
    const available = [
      unused,
      emitOne,
      wrongVersion,
      emitTwo,
      loop,
      prepare,
      emitAlternative,
    ];
    const resolve = createResolveExecutable(createInstalledCatalog(available));
    const builder = createBuilder({ get, put, resolve });
    // emit-two must run before the builder can learn it needs emit-one's runtime output.
    const refs = await Promise.all(
      available.map((c) => {
        if (c === emitOne) return put(compilerManifest(c.manifest, part));
        if (c === emitTwo) return put(compilerManifest(c.manifest, target));
        return put(c.manifest);
      }),
    );
    const seed = await put(artifact(plan, "example"));
    const runtime = { input: source, output: target };
    const required = refs.slice(0, -1);
    const build = async (compilers: typeof refs) =>
      readUse(
        (await invoke(builder, buildRequest(seed, compilers, runtime)))
          .artifact,
      );
    const use = await build([...required, required[1]]);
    expect(calls).toEqual(["prepare"]);
    expect(await build([...required].reverse())).toEqual(use);
    const definition = readSequence(await get(use.value.definition));
    expect(definition.value.steps.map((s) => s.target)).toEqual([
      { ref: reference(first.manifest) },
      { ref: reference(second.manifest) },
    ]);
    await expect(build([refs[0], refs[2], refs[3]])).rejects.toThrow(
      "No runtime path",
    );
    await expect(build(refs)).rejects.toThrow(
      "Ambiguous shortest runtime path",
    );

    const runtimeResolve = createResolveExecutable(
      createInstalledCatalog([first, second]),
    );
    const interpreter = createInterpreter({
      artifact: get,
      native: async ({ value }) =>
        (await runtimeResolve({ build: value.build, entry: value.entry }))
          .implementation,
    });
    const result = await invoke(
      interpreter,
      request(use.value, artifact(source, "value")),
    );
    expect((result.artifact.value as unknown as Receipt).output).toEqual(
      artifact(target, "value12"),
    );
  } finally {
    store.close();
  }
});

test("does not publish a route through a compiler with a substituted signature or non-passing claim", async () => {
  const store = openSqliteArtifactStore(":memory:");
  try {
    const get = createGetArtifact(store.source),
      put = createPutArtifact(store.sink);
    const plan = type("plan");
    const stage = install(
      "stage",
      operation(type("record"), type("view"), () => "done"),
    );
    const compiler = install(
      "compile",
      operation(plan, NATIVE, () => stage.manifest.value),
    );
    const input = buildRequest(
      await put(artifact(plan, {})),
      [await put(compiler.manifest)],
      stage.implementation.operation,
    );
    const buildWith = (implementation: Implementation) => {
      const resolve = createResolveExecutable(
        createInstalledCatalog([{ ref: compiler.ref, implementation }]),
      );
      return invoke(createBuilder({ get, put, resolve }), input);
    };
    await expect(buildWith(stage.implementation)).rejects.toThrow(
      "signature differs",
    );
    await expect(
      buildWith({
        operation: compiler.implementation.operation,
        async run(input) {
          const result = await invoke(compiler.implementation, input);
          return {
            ...result,
            claims: result.claims.map((claim) => ({
              ...claim,
              verdict: "unknown",
            })),
          };
        },
      }),
    ).rejects.toThrow("non-passing claim");
  } finally {
    store.close();
  }
});

test("schema IDs map to exact positive contract versions", () => {
  expect(describedContract("urn:test:return:v12")).toEqual({
    id: "urn:test:return",
    version: 12,
  });
  for (const id of [
    "return:v1",
    "urn:test:return",
    "urn:test:return:v01",
    "urn:test:return:v0",
    "urn:test:return#v1",
    "urn:test:return:v9007199254740992",
  ])
    expect(() => describedContract(id)).toThrow();
});

test("checks the advertised output against the emitted sequence's pinned definition", async () => {
  const store = openSqliteArtifactStore(":memory:");
  try {
    const get = createGetArtifact(store.source),
      put = createPutArtifact(store.sink);
    const plan = type("plan"),
      input = type("record"),
      actual = type("view");
    const advertised = { ...actual, version: 2 };
    const stage = install(
      "render",
      operation(input, actual, () => "rendered"),
    );
    const definition = sequence({
      operation: stage.implementation.operation,
      settingsSchema: true,
      requires: {},
      steps: [
        {
          id: "render",
          target: { ref: await put(stage.manifest) },
          input: readInput(),
        },
      ],
    });
    const use = configure({
      definition: await put(definition),
      bindings: {},
      settings: {},
    });
    const compiler = install(
      "compile",
      operation(plan, USE, () => use.value),
    );
    const resolve = createResolveExecutable(createInstalledCatalog([compiler]));
    const builder = createBuilder({ put, get, resolve });
    // The same use is already available. Deduplication must still verify the compiler's promise.
    const refs = [
      await put(use),
      await put(compilerManifest(compiler.manifest, advertised)),
    ];
    const request = buildRequest(await put(artifact(plan, {})), refs, {
      input,
      output: advertised,
    });
    await expect(invoke(builder, request)).rejects.toThrow(
      "Emitted runtime output differs",
    );
  } finally {
    store.close();
  }
});
