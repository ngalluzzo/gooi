import { expect, test } from "bun:test";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { edge, type Implementation } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import { canonical, digest, VALUE_LIMITS } from "@gooi/kernel/value";
import type { Result } from "@gooi/kernel/types";
import {
  configure,
  createInterpreter,
  native,
  readInput,
  request as sequenceRequest,
  sequence,
} from "@gooi/sequence";
import {
  createAppendAttemptEvent,
  createBeginAttempt,
  createReadAttempt,
} from "./index.js";
import {
  AttemptRecordingError,
  attemptEvent,
  attemptRequest,
  createRunAttempt,
  EVENT,
  readAttemptEvent,
  readAttemptRequest,
  readAttemptResult,
  RESULT,
  type AttemptEvent,
  type RunAttemptCapabilities,
} from "./run.js";
import { openSqliteAttemptStore } from "./sqlite.js";

const DATA = { id: "urn:test:attempt-data", version: 1 };
const operation = { input: DATA, output: DATA };
const executor = { build: digest("trusted attempt test build"), entry: "work" };
const source = artifact(DATA, "input");
const leaf = (value: unknown = "output") =>
  edge(
    {
      operation,
      claim: { id: "urn:test:attempt-claim", version: 1 },
      scope: "Produced output",
    },
    () => value,
  );

test("runner document readers admit exact versions and fields independently of the journal", () => {
  const ref = { contract: DATA, digest: digest("data") };
  const request = attemptRequest({ executor, input: ref });
  expect(readAttemptRequest(request)).toEqual({ executor, input: ref });
  expect(() =>
    readAttemptRequest({
      ...request,
      contract: { ...request.contract, version: 2 },
    }),
  ).toThrow();
  expect(() =>
    readAttemptRequest(
      artifact(request.contract, { ...(request.value as object), extra: true }),
    ),
  ).toThrow();
  const dispatch = attemptEvent({
    kind: "dispatch-intended",
    executor,
    operation,
  });
  expect(readAttemptEvent(dispatch)).toEqual({
    kind: "dispatch-intended",
    executor,
    operation,
  });
  for (const invalid of [
    { kind: "success" },
    { kind: "dispatch-intended", executor, operation, extra: true },
    { kind: "result-recorded", result: ref },
    {
      kind: "error-recorded",
      stage: "unknown",
      diagnostic: { name: "Error", message: "x" },
    },
    {
      kind: "error-recorded",
      stage: "invoke",
      diagnostic: { name: "Error", message: "x".repeat(2049) },
    },
  ])
    expect(() => readAttemptEvent(artifact(EVENT, invalid))).toThrow();
});

async function fixture(implementation: Implementation = leaf()) {
  const artifacts = openSqliteArtifactStore(":memory:");
  const journal = openSqliteAttemptStore(":memory:");
  const put = createPutArtifact(artifacts.sink),
    get = createGetArtifact(artifacts.source);
  const capabilities: RunAttemptCapabilities = {
    putArtifact: put,
    getArtifact: get,
    beginAttempt: createBeginAttempt(journal.creator),
    appendAttemptEvent: createAppendAttemptEvent(journal.appender),
    resolveExecutable: createResolveExecutable(
      createInstalledCatalog([{ ref: executor, implementation }]),
    ),
  };
  const request = await put(
    attemptRequest({ executor, input: await put(source) }),
  );
  const input = { attempt: "attempt-1", request };
  const read = createReadAttempt(journal.source);
  return {
    artifacts,
    journal,
    put,
    get,
    capabilities,
    input,
    read,
    run: createRunAttempt(capabilities),
    async events() {
      const page = await read({ attempt: input.attempt });
      return Promise.all(
        page.records.slice(1).map(async (record) => {
          if (record.value.entry.kind !== "event")
            throw new Error("Expected event");
          return (await get(record.value.entry.event))
            .value as unknown as AttemptEvent;
        }),
      );
    },
    close() {
      journal.close();
      artifacts.close();
    },
  };
}

test("the runner stores the whole result, including failed and unknown claims, without accepting it", async () => {
  const original = leaf();
  const impl: Implementation = {
    operation,
    async run(input) {
      const result = (await original.run(input)) as Result;
      return {
        ...result,
        claims: [
          result.claims[0],
          ...["failed", "unknown"].map((verdict) => ({
            ...result.claims[0],
            verdict,
            witness: { retained: verdict },
          })),
        ],
      };
    },
  };
  const f = await fixture(impl);
  try {
    const outcome = await f.run(f.input);
    expect(outcome.kind).toBe("result");
    if (outcome.kind !== "result") throw new Error("Expected result");
    const recovered = readAttemptResult(
      await f.get(outcome.resultRef),
      operation,
      source,
    );
    expect(recovered).toEqual(outcome.result);
    expect(recovered.claims.map((c) => c.verdict)).toEqual([
      "passed",
      "failed",
      "unknown",
    ]);
    expect(recovered.claims[2]!.witness).toEqual({ retained: "unknown" });
    expect((await f.events()).map((e) => e.kind)).toEqual([
      "dispatch-intended",
      "result-recorded",
    ]);
    expect(outcome.cursor.position).toBe(2);
  } finally {
    f.close();
  }
});

test("concurrent runners for one attempt produce one invocation; a new attempt is explicit", async () => {
  let effects = 0;
  const original = leaf();
  const f = await fixture({
    operation,
    async run(input) {
      effects++;
      return original.run(input);
    },
  });
  try {
    const outcomes = await Promise.all([f.run(f.input), f.run(f.input)]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(["existing", "result"]);
    expect(effects).toBe(1);
    expect((await f.run(f.input)).kind).toBe("existing");
    expect(effects).toBe(1);
    expect((await f.run({ ...f.input, attempt: "attempt-2" })).kind).toBe(
      "result",
    );
    expect(effects).toBe(2);
  } finally {
    f.close();
  }
});

test("preparation errors are recorded before any dispatch", async () => {
  const f = await fixture();
  const error = new Error("executable unavailable");
  try {
    const run = createRunAttempt({
      ...f.capabilities,
      async resolveExecutable() {
        throw error;
      },
    });
    const outcome = await run(f.input);
    expect(outcome).toMatchObject({ kind: "error", stage: "prepare", error });
    expect(await f.events()).toEqual([
      {
        kind: "error-recorded",
        stage: "prepare",
        diagnostic: { name: "Error", message: error.message },
      },
    ]);
  } finally {
    f.close();
  }
});

test("a thrown invocation may already have performed an effect", async () => {
  let effects = 0;
  const error = new Error("response lost after effect");
  const f = await fixture({
    operation,
    async run() {
      effects++;
      throw error;
    },
  });
  try {
    const outcome = await f.run(f.input);
    expect(outcome).toMatchObject({ kind: "error", stage: "invoke", error });
    expect(effects).toBe(1);
    expect((await f.events()).map((e) => e.kind)).toEqual([
      "dispatch-intended",
      "error-recorded",
    ]);
    expect((await f.run(f.input)).kind).toBe("existing");
    expect(effects).toBe(1);
  } finally {
    f.close();
  }
});

test("lost begin or dispatch acknowledgements never allow invocation or automatic resumption", async () => {
  for (const stage of ["begin", "dispatch"] as const) {
    let calls = 0;
    const original = leaf(),
      lost = new Error("lost acknowledgement");
    const f = await fixture({
      operation,
      async run(a) {
        calls++;
        return original.run(a);
      },
    });
    try {
      const override =
        stage === "begin"
          ? {
              beginAttempt: createBeginAttempt({
                async createIfAbsent(id, text) {
                  await f.journal.creator.createIfAbsent(id, text);
                  throw lost;
                },
              }),
            }
          : {
              appendAttemptEvent: createAppendAttemptEvent({
                async appendIfHead(after, text) {
                  await f.journal.appender.appendIfHead(after, text);
                  throw lost;
                },
              }),
            };
      const run = createRunAttempt({ ...f.capabilities, ...override });
      await expect(run(f.input)).rejects.toMatchObject({
        name: "AttemptRecordingError",
        stage,
        observation: { kind: "not-invoked" },
        cause: lost,
      });
      expect(calls).toBe(0);
      expect((await f.run(f.input)).kind).toBe("existing");
      expect(calls).toBe(0);
      expect((await f.read({ attempt: f.input.attempt })).records).toHaveLength(
        stage === "begin" ? 1 : 2,
      );
    } finally {
      f.close();
    }
  }
});

test("an already-present dispatch acknowledgement never authorizes code", async () => {
  let calls = 0;
  const original = leaf();
  const f = await fixture({
    operation,
    async run(a) {
      calls++;
      return original.run(a);
    },
  });
  try {
    const run = createRunAttempt({
      ...f.capabilities,
      async appendAttemptEvent(input) {
        await f.capabilities.appendAttemptEvent(input);
        return f.capabilities.appendAttemptEvent(input);
      },
    });
    expect((await run(f.input)).kind).toBe("existing");
    expect(calls).toBe(0);
  } finally {
    f.close();
  }
});

test("result storage failure preserves the actual result and permits recording repair without reinvocation", async () => {
  let effects = 0;
  const original = leaf();
  const f = await fixture({
    operation,
    async run(a) {
      effects++;
      return original.run(a);
    },
  });
  const failed = new Error("artifact store unavailable");
  try {
    const run = createRunAttempt({
      ...f.capabilities,
      async putArtifact(raw) {
        if ((raw as { contract: { id: string } }).contract.id === RESULT.id)
          throw failed;
        return f.put(raw);
      },
    });
    let observed: unknown;
    try {
      await run(f.input);
    } catch (error) {
      observed = error;
    }
    expect(observed).toBeInstanceOf(AttemptRecordingError);
    const error = observed as AttemptRecordingError;
    expect(error.stage).toBe("record-result");
    expect(error.cause).toBe(failed);
    expect(error.resultRef).toBeNull();
    expect(error.lastAcknowledged!.position).toBe(1);
    if (error.observation.kind !== "result") throw new Error("Result was lost");
    expect(error.observation.result.artifact.value).toBe("output");
    const result = await f.put(artifact(RESULT, error.observation.result));
    const event = await f.put(
      artifact(EVENT, { kind: "result-recorded", result }),
    );
    await f.capabilities.appendAttemptEvent({
      after: error.lastAcknowledged,
      event,
    });
    expect((await f.events()).at(-1)!.kind).toBe("result-recorded");
    expect((await f.run(f.input)).kind).toBe("existing");
    expect(effects).toBe(1);
  } finally {
    f.close();
  }
});

test("a lost terminal acknowledgement preserves the result while the durable journal may already be complete", async () => {
  const f = await fixture();
  const lost = new Error("terminal acknowledgement lost");
  try {
    const run = createRunAttempt({
      ...f.capabilities,
      appendAttemptEvent: createAppendAttemptEvent({
        async appendIfHead(after, text) {
          const outcome = await f.journal.appender.appendIfHead(after, text);
          if (after.position === 1) throw lost;
          return outcome;
        },
      }),
    });
    let observed: unknown;
    try {
      await run(f.input);
    } catch (error) {
      observed = error;
    }
    const error = observed as AttemptRecordingError;
    expect(error).toMatchObject({
      stage: "record-result",
      cause: lost,
      observation: { kind: "result" },
      lastAcknowledged: { position: 1 },
    });
    expect(error.resultRef).not.toBeNull();
    expect((await f.read({ attempt: f.input.attempt })).head.position).toBe(2);
    expect((await f.get(error.resultRef)).contract).toEqual(RESULT);
    expect((await f.run(f.input)).kind).toBe("existing");
  } finally {
    f.close();
  }
});

test("failure to record an invocation error keeps both the invocation error and storage failure", async () => {
  const original = new Error("effect reply unavailable"),
    storage = new Error("cannot record error");
  const f = await fixture({
    operation,
    async run() {
      throw original;
    },
  });
  try {
    const run = createRunAttempt({
      ...f.capabilities,
      async putArtifact(raw) {
        if (
          (raw as { value: { kind?: string } }).value.kind === "error-recorded"
        )
          throw storage;
        return f.put(raw);
      },
    });
    await expect(run(f.input)).rejects.toMatchObject({
      stage: "record-error",
      cause: storage,
      observation: { kind: "error", stage: "invoke", error: original },
    });
    expect((await f.events()).map((e) => e.kind)).toEqual([
      "dispatch-intended",
    ]);
  } finally {
    f.close();
  }
});

test("exchange rejects malformed evidence and input schemas without the journal inventing an effect verdict", async () => {
  let called = 0;
  for (const implementation of [
    {
      operation,
      async run() {
        called++;
        return { artifact: source, claims: [] };
      },
    },
    {
      operation,
      inputSchema: { type: "number" },
      async run() {
        called++;
        return {};
      },
    },
  ]) {
    const f = await fixture(implementation);
    try {
      const result = await f.run(f.input);
      expect(result).toMatchObject({ kind: "error", stage: "invoke" });
      expect((await f.events()).map((e) => e.kind)).toEqual([
        "dispatch-intended",
        "error-recorded",
      ]);
    } finally {
      f.close();
    }
  }
  expect(called).toBe(1);
});

test("hostile thrown values still produce bounded diagnostics without serializing their state", async () => {
  const thrown = new Error("private");
  Object.defineProperty(thrown, "name", {
    get() {
      throw new Error("getter");
    },
  });
  const f = await fixture({
    operation,
    async run() {
      throw thrown;
    },
  });
  try {
    const result = await f.run(f.input);
    if (result.kind !== "error") throw new Error("Expected error");
    expect(result.error).toBe(thrown);
    expect(result.diagnostic.message).toBe(
      "Invocation threw an uninspectable value",
    );
    expect(JSON.stringify(await f.events())).not.toContain("private");
  } finally {
    f.close();
  }
});

test("a valid result too large for its storage envelope remains available in the recording error", async () => {
  const baseline = (await leaf("").run(source)) as Result;
  const size = VALUE_LIMITS.bytes - canonical(baseline).length;
  const f = await fixture(leaf("x".repeat(size)));
  try {
    let observed: unknown;
    try {
      await f.run(f.input);
    } catch (error) {
      observed = error;
    }
    const error = observed as AttemptRecordingError;
    expect(error).toBeInstanceOf(AttemptRecordingError);
    expect(error.stage).toBe("record-result");
    if (error.observation.kind !== "result")
      throw new Error("Expected preserved result");
    expect((error.observation.result.artifact.value as string).length).toBe(
      size,
    );
    expect((await f.events()).map((e) => e.kind)).toEqual([
      "dispatch-intended",
    ]);
  } finally {
    f.close();
  }
});

test("a sequence's stopped receipt is preserved as a returned result through the same generic runner", async () => {
  const f = await fixture();
  try {
    const target = await f.put(native({ operation, ...executor }));
    const definition = await f.put(
      sequence({
        operation,
        settingsSchema: { type: "object" },
        requires: {},
        steps: [{ id: "work", target: { ref: target }, input: readInput() }],
      }),
    );
    const configured = configure({ definition, settings: {}, bindings: {} });
    const failing = {
      operation,
      async run() {
        throw new Error("step may have performed an effect");
      },
    };
    const resolveNative = createResolveExecutable(
      createInstalledCatalog([{ ref: executor, implementation: failing }]),
    );
    const interpreter = createInterpreter({
      artifact: f.get,
      async native({ value: { build, entry } }) {
        return (await resolveNative({ build, entry })).implementation;
      },
    });
    const root = { build: digest("sequence installation"), entry: "interpret" };
    const input = await f.put(sequenceRequest(configured.value, source));
    const request = await f.put(attemptRequest({ executor: root, input }));
    const run = createRunAttempt({
      ...f.capabilities,
      resolveExecutable: createResolveExecutable(
        createInstalledCatalog([{ ref: root, implementation: interpreter }]),
      ),
    });
    const result = await run({ ...f.input, request });
    if (result.kind !== "result") throw new Error("Expected sequence receipt");
    expect(result.result.artifact.value).toMatchObject({
      status: "stopped",
      issue: { phase: "invoke", verdict: "unknown" },
    });
    expect(result.result.claims[0]!.verdict).toBe("unknown");
    expect((await f.events()).at(-1)!.kind).toBe("result-recorded");
    expect(
      readAttemptResult(
        await f.get(result.resultRef),
        interpreter.operation,
        await f.get(input),
      ),
    ).toEqual(result.result);
  } finally {
    f.close();
  }
});
