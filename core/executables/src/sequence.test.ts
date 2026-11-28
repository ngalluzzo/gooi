import { expect, test } from "bun:test";
import { edge, invoke } from "@gooi/exchange";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { artifact } from "@gooi/kernel/evidence";
import type { Digest } from "@gooi/kernel/types";
import { digest } from "@gooi/kernel/value";
import {
  configure,
  createInterpreter,
  native,
  readInput,
  request,
  sequence,
  type Receipt,
} from "@gooi/sequence";
import { createInstalledCatalog, createResolveExecutable } from "./index.js";

async function fixture() {
  const DATA = { id: "urn:test:resolved-sequence-data", version: 1 };
  const operation = { input: DATA, output: DATA };
  const build = digest("trusted integration build");
  const nativeRef = { build, entry: "normalize" };
  const text = new Map<Digest, string>();
  const putArtifact = createPutArtifact({
    async putIfAbsent(key, value) {
      if (text.has(key)) return text.get(key)!;
      text.set(key, value);
      return null;
    },
  });
  const getArtifact = createGetArtifact({
    async read(key) {
      return text.get(key) ?? null;
    },
  });
  let calls = 0;
  const implementation = edge(
    {
      operation,
      inputSchema: { type: "string" },
      claim: { id: "urn:test:normalized", version: 1 },
      scope: "Trimmed whitespace",
    },
    ({ value }) => {
      calls++;
      return (value as string).trim();
    },
  );
  const manifest = await putArtifact(native({ operation, ...nativeRef }));
  const definition = await putArtifact(
    sequence({
      operation,
      settingsSchema: { type: "object", additionalProperties: false },
      requires: { normalizer: operation },
      steps: [
        {
          id: "normalize",
          target: { requirement: "normalizer" },
          input: readInput(),
        },
      ],
    }),
  );
  const use = configure({
    definition,
    settings: {},
    bindings: { normalizer: manifest },
  }).value;
  return {
    DATA,
    nativeRef,
    implementation,
    getArtifact,
    use,
    calls: () => calls,
  };
}

test("stored definitions resolve installed native code through a sequence-specific adapter", async () => {
  const f = await fixture();
  const resolveExecutable = createResolveExecutable(
    createInstalledCatalog([
      { ref: f.nativeRef, implementation: f.implementation },
    ]),
  );
  const interpreter = createInterpreter({
    artifact: f.getArtifact,
    async native({ value: { build, entry } }) {
      return (await resolveExecutable({ build, entry })).implementation;
    },
  });
  const source = artifact(f.DATA, "  hello  ");
  const direct = await invoke(
    (await resolveExecutable(f.nativeRef)).implementation,
    source,
  );
  const result = await invoke(interpreter, request(f.use, source));
  const receipt = result.artifact.value as unknown as Receipt;
  expect(receipt.status).toBe("completed");
  expect(receipt.output).toEqual(direct.artifact);
  expect(receipt.steps[0]!.result!.claims).toHaveLength(1);
  expect(f.calls()).toBe(2);
});

test("the interpreter itself can be resolved and invoked without teaching the resolver its language", async () => {
  const f = await fixture();
  const nativeResolve = createResolveExecutable(
    createInstalledCatalog([
      { ref: f.nativeRef, implementation: f.implementation },
    ]),
  );
  const interpreter = createInterpreter({
    artifact: f.getArtifact,
    async native({ value: { build, entry } }) {
      return (await nativeResolve({ build, entry })).implementation;
    },
  });
  const interpreterRef = {
    build: digest("trusted sequence interpreter installation"),
    entry: "interpret",
  };
  const rootResolve = createResolveExecutable(
    createInstalledCatalog([
      { ref: interpreterRef, implementation: interpreter },
    ]),
  );
  const resolved = await rootResolve(interpreterRef);
  const result = await invoke(
    resolved.implementation,
    request(f.use, artifact(f.DATA, "  nested  ")),
  );
  expect(resolved.ref).toEqual(interpreterRef);
  expect((result.artifact.value as unknown as Receipt).output?.value).toBe(
    "nested",
  );
  await expect(rootResolve(f.nativeRef)).rejects.toMatchObject({
    code: "unavailable",
  });
  await expect(nativeResolve(interpreterRef)).rejects.toMatchObject({
    code: "unavailable",
  });
});

test("sequence owns signature compatibility while resolution selects exact code", async () => {
  const f = await fixture();
  const wrong = {
    ...f.implementation,
    operation: { input: f.DATA, output: { id: "urn:test:other", version: 1 } },
  };
  const resolve = createResolveExecutable(
    createInstalledCatalog([{ ref: f.nativeRef, implementation: wrong }]),
  );
  expect((await resolve(f.nativeRef)).implementation.operation).toEqual(
    wrong.operation,
  );
  const interpreter = createInterpreter({
    artifact: f.getArtifact,
    async native({ value: { build, entry } }) {
      return (await resolve({ build, entry })).implementation;
    },
  });
  const result = await invoke(
    interpreter,
    request(f.use, artifact(f.DATA, "hello")),
  );
  expect(result.artifact.value as unknown as Receipt).toMatchObject({
    status: "stopped",
    steps: [],
    issue: { code: "signature-mismatch" },
  });
  expect(f.calls()).toBe(0);
});

test("a missing native build stops preparation without executing any step", async () => {
  const f = await fixture();
  const resolve = createResolveExecutable(createInstalledCatalog([]));
  const interpreter = createInterpreter({
    artifact: f.getArtifact,
    async native({ value: { build, entry } }) {
      return (await resolve({ build, entry })).implementation;
    },
  });
  const result = await invoke(
    interpreter,
    request(f.use, artifact(f.DATA, "hello")),
  );
  expect(result.artifact.value as unknown as Receipt).toMatchObject({
    status: "stopped",
    steps: [],
    issue: { phase: "prepare" },
  });
  expect(f.calls()).toBe(0);
});
