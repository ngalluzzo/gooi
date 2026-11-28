import { describe, expect, test } from "bun:test";
import { compose } from "@gooi/kernel/compose";
import {
  artifact,
  artifactId,
  EVIDENCE_LIMITS,
  observe,
} from "@gooi/kernel/evidence";
import type { Artifact, Value } from "@gooi/kernel/types";
import { edge, invoke, path, type PathWitness } from "./invoke.js";
import { ownInputSchema } from "./schema.js";

const IN = { id: "urn:test:in", version: 1 };
const OUT = { id: "urn:test:out", version: 1 };
const CLAIM = { id: "urn:test:applied", version: 1 };

describe("edge", () => {
  test("two edges chain, and compose connects their claims", async () => {
    const inc = (from: typeof IN, to: typeof IN) =>
      edge(
        {
          operation: { input: from, output: to },
          claim: CLAIM,
          scope: "Added one",
        },
        (input) => ({ n: (input.value as { n: number }).n + 1 }),
      );
    const first = await invoke(inc(IN, OUT), artifact(IN, { n: 1 }));
    const second = await invoke(inc(OUT, IN), first.artifact);
    const [trace] = compose([first, second]);
    expect(trace).toMatchObject({
      verdict: "passed",
      firstIssueStage: null,
      missingStage: null,
    });
    expect(trace!.claims).toHaveLength(2);
  });

  test("returns one passed claim pinned to the exact input and output", async () => {
    const double = edge(
      {
        operation: { input: IN, output: OUT },
        claim: CLAIM,
        scope: "Doubled n",
      },
      async (input) => ({ n: (input.value as { n: number }).n * 2 }),
    );
    const input = artifact(IN, { n: 2 });
    const result = await invoke(double, input);
    expect(result.artifact).toEqual(artifact(OUT, { n: 4 }));
    expect(result.claims).toHaveLength(1);
    const [claim] = result.claims;
    expect(claim!.verdict).toBe("passed");
    expect(claim!.from[0]!.artifact).toBe(artifactId(input));
    expect(claim!.to[0]!.artifact).toBe(artifactId(result.artifact));
  });

  test("invoke checks a declared input schema before apply runs", async () => {
    let ran = 0;
    const greet = edge(
      {
        operation: { input: IN, output: OUT },
        inputSchema: {
          type: "object",
          properties: { name: { type: "string", maxLength: 5 } },
          required: ["name"],
          additionalProperties: false,
        },
        claim: CLAIM,
        scope: "Greeted",
      },
      (input) => {
        ran++;
        return { text: `hi ${(input.value as { name: string }).name}` };
      },
    );
    expect(greet.inputSchema).toMatchObject({ required: ["name"] });
    for (const [value, problem] of [
      [{}, "Missing field: name"],
      [{ name: "a", extra: "b" }, "Unexpected field: extra"],
      [{ name: 7 }, "name must be string"],
      [{ name: "toolong" }, "name must NOT have more than 5 characters"],
    ] as const)
      await expect(invoke(greet, artifact(IN, value))).rejects.toThrow(
        expect.objectContaining({ name: "InputError", message: problem }),
      );
    expect(ran).toBe(0);
    expect(
      (await invoke(greet, artifact(IN, { name: "ana" }))).artifact.value,
    ).toEqual({
      text: "hi ana",
    });
  });

  test("accepts schemas from other standards as JSON Schema 2020-12 specifies", async () => {
    // Unknown keywords are ignored and formats are annotations, so a published
    // schema with its own extensions (like ACP's x-side) can be used as is.
    const adopted = edge(
      {
        operation: { input: IN, output: OUT },
        inputSchema: {
          $defs: {
            id: { type: "integer", format: "uint64", "x-side": "agent" },
          },
          type: "object",
          properties: { n: { $ref: "#/$defs/id" } },
          required: ["n"],
        },
        claim: CLAIM,
        scope: "Adopted",
      },
      (input) => input.value,
    );
    expect(
      (await invoke(adopted, artifact(IN, { n: 3 }))).artifact.value,
    ).toEqual({ n: 3 });
    await expect(invoke(adopted, artifact(IN, { n: "3" }))).rejects.toThrow(
      "n must be integer",
    );
  });

  test("propagates errors from apply", async () => {
    const refuse = edge(
      { operation: { input: IN, output: OUT }, claim: CLAIM, scope: "Refuses" },
      () => {
        throw new Error("no");
      },
    );
    await expect(invoke(refuse, artifact(IN, {}))).rejects.toThrow("no");
  });
});

describe("path", () => {
  const MID = { id: "urn:test:mid", version: 1 };
  const step = (from: typeof IN, to: typeof IN, inputSchema?: object) =>
    edge(
      {
        operation: { input: from, output: to },
        ...(inputSchema ? { inputSchema: inputSchema as never } : {}),
        claim: CLAIM,
        scope: "Step",
      },
      (input) => ({ n: (input.value as { n: number }).n + 1 }),
    );
  const schema = {
    type: "object",
    properties: { n: { type: "integer" } },
    required: ["n"],
  };

  test("runs connected edges as one, carrying their composed trace", async () => {
    const both = path(step(IN, MID, schema), step(MID, OUT));
    expect(both.operation).toEqual({ input: IN, output: OUT });
    expect(both.inputSchema).toEqual(schema);
    const input = artifact(IN, { n: 1 });
    const result = await invoke(both, input);
    expect(result.artifact).toEqual(artifact(OUT, { n: 3 }));
    const [claim] = result.claims;
    expect(claim!.contract).toEqual({
      id: "urn:gooi:exchange:path",
      version: 1,
    });
    expect(claim!.verdict).toBe("passed");
    expect(claim!.from[0]!.artifact).toBe(artifactId(input));
    const { stages, traces, unconnected } = claim!
      .witness as unknown as PathWitness;
    expect(stages.map(({ claims }) => claims.length)).toEqual([1, 1]);
    expect(traces).toMatchObject([{ verdict: "passed", claimIndices: [0, 0] }]);
    expect(unconnected).toEqual([]);
    await expect(invoke(both, artifact(IN, { n: "x" }))).rejects.toThrow(
      "n must be integer",
    );
  });

  test("keeps later claims outside the connected traces available for inspection", async () => {
    const input = artifact(IN, { n: 1 });
    const first = step(IN, MID);
    const second = step(MID, OUT);
    const firstResult = await invoke(first, input);
    const secondResult = await invoke(second, firstResult.artifact);
    const [connected] = secondResult.claims;
    const unconnected = {
      ...connected!,
      from: [observe(firstResult.artifact, MID, "n", 2)],
      verdict: "failed" as const,
      witness: { reason: "Expected an even output" },
    };
    const completeTrace = (claimIndex: number) => ({
      claimIndices: [0, claimIndex],
      verdict: "passed" as const,
      firstIssueStage: null,
      missingStage: null,
    });
    for (const includeConnected of [true, false]) {
      const claims = includeConnected
        ? [unconnected, connected!, connected!]
        : [unconnected];
      const result = await invoke(
        path(first, {
          ...second,
          async run() {
            return { ...secondResult, claims };
          },
        }),
        input,
      );
      const [claim] = result.claims;
      expect(claim!.verdict).toBe(includeConnected ? "passed" : "unknown");
      expect(claim!.witness as unknown as PathWitness).toEqual({
        stages: [{ claims: firstResult.claims }, { claims }],
        traces: includeConnected
          ? [completeTrace(1), completeTrace(2)]
          : [
              {
                claimIndices: [0],
                verdict: "missing",
                firstIssueStage: 2,
                missingStage: 2,
              },
            ],
        unconnected: [{ stage: 2, claimIndex: 0 }],
      });
    }
  });

  test("refuses steps that don't connect", () => {
    expect(() => path()).toThrow("at least one edge");
    expect(() => path(step(IN, MID), step(IN, OUT))).toThrow(
      "Step 2 takes urn:test:in@1 but step 1 gives urn:test:mid@1",
    );
  });

  test("checks a nested path's captured output contract before running the next step", async () => {
    const firstOperation = { input: IN, output: MID };
    const nextOperation = { input: MID, output: OUT };
    let nextRuns = 0;
    const nested = path(
      path({
        operation: firstOperation,
        inputSchema: schema,
        run: (input) =>
          step(firstOperation.input, firstOperation.output).run(input),
      }),
      {
        operation: nextOperation,
        run: (input) => {
          nextRuns++;
          return step(nextOperation.input, nextOperation.output).run(input);
        },
      },
    );

    await invoke(nested, artifact(IN, { n: 1 }));
    expect(nextRuns).toBe(1);
    nextRuns = 0;

    for (let i = 0; i < 256; i++)
      ownInputSchema({
        title: `output-boundary-pressure-${i}`,
        type: "integer",
      });

    const changed = { id: "urn:test:changed", version: 1 };
    firstOperation.output = changed;
    nextOperation.input = changed;

    await expect(invoke(nested, artifact(IN, { n: 1 }))).rejects.toMatchObject({
      code: "contract-mismatch",
    });
    expect(nextRuns).toBe(0);
  });

  test("checks a nested path's captured input schema before running its leaves", async () => {
    let runs = 0;
    const leaf = {
      operation: { input: MID, output: OUT },
      inputSchema: schema as Value,
      run: (input: Artifact) => {
        runs++;
        return step(MID, OUT).run(input);
      },
    };
    const nested = path(leaf);
    await invoke(nested, artifact(MID, { n: 1 }));
    runs = 0;
    for (let i = 0; i < 256; i++)
      ownInputSchema({
        title: `input-boundary-pressure-${i}`,
        type: "integer",
      });
    // Changing the custom leaf's schema does not relax the path's captured schema.
    leaf.inputSchema = {};
    const first = edge(
      {
        operation: { input: IN, output: MID },
        claim: CLAIM,
        scope: "Produced a string",
      },
      () => ({ n: "invalid" }),
    );
    await expect(
      invoke(path(first, nested), artifact(IN, { n: 1 })),
    ).rejects.toThrow("n must be integer");
    expect(runs).toBe(0);
  });

  for (const compileFirst of [false, true]) {
    test(`owns a custom input schema mutated ${compileFirst ? "after" : "before"} compilation`, async () => {
      const original = {
        $id: `urn:test:path-schema-mutation-${compileFirst}`,
        type: "object",
        properties: { n: { type: "integer" } },
        required: ["n"],
      };
      const expected = structuredClone(original);
      let runs = 0;
      const leaf = {
        operation: { input: MID, output: OUT },
        inputSchema: original as Value,
        run: (input: Artifact) => {
          runs++;
          return step(MID, OUT).run(input);
        },
      };
      const captured = path(leaf);
      const program = path(
        edge(
          {
            operation: { input: IN, output: MID },
            claim: CLAIM,
            scope: "Forwarded input",
          },
          (input) => input.value,
        ),
        captured,
      );
      if (compileFirst) await invoke(program, artifact(IN, { n: 1 }));

      original.properties.n.type = "string";
      original.required.length = 0;
      // The custom leaf may change its schema; the path keeps its own declaration.
      leaf.inputSchema = {};
      const before = runs;
      await expect(
        invoke(program, artifact(IN, { n: "changed" })),
      ).rejects.toThrow("n must be integer");
      await expect(invoke(program, artifact(IN, {}))).rejects.toThrow(
        "Missing field: n",
      );
      expect(runs).toBe(before);
      expect(
        (await invoke(program, artifact(IN, { n: 1 }))).artifact.value,
      ).toEqual({ n: 2 });
      expect(captured.inputSchema).toEqual(expected);
      expect(captured.inputSchema).not.toBe(original);
      const owned = captured.inputSchema as typeof original;
      expect(Object.isFrozen(owned)).toBe(true);
      expect(Object.isFrozen(owned.properties.n)).toBe(true);
      expect(Object.isFrozen(owned.required)).toBe(true);
    });
  }

  test("independent schema snapshots with the same ID keep their own definitions", async () => {
    const schemaId = "urn:test:independent-input-schema";
    const make = (type: string) =>
      edge(
        {
          operation: { input: IN, output: OUT },
          inputSchema: {
            $id: schemaId,
            $defs: { value: { type } },
            $ref: `${schemaId}#/$defs/value`,
          },
          claim: CLAIM,
          scope: "Forwarded input",
        },
        (input) => input.value,
      );
    for (const [implementation, valid, invalid] of [
      [make("integer"), 1, "one"],
      [make("string"), "one", 1],
    ] as const) {
      const flat = path(implementation);
      const nested = path(path(implementation));
      expect(await invoke(nested, artifact(IN, valid))).toEqual(
        await invoke(flat, artifact(IN, valid)),
      );
      await expect(invoke(flat, artifact(IN, invalid))).rejects.toMatchObject({
        name: "InputError",
      });
      await expect(invoke(nested, artifact(IN, invalid))).rejects.toMatchObject(
        { name: "InputError" },
      );
    }
  });

  test("checks a nested path's captured input contract before running its leaves", async () => {
    const signature = { input: MID, output: OUT };
    let runs = 0;
    const nested = path({
      operation: signature,
      run: (input) => {
        runs++;
        return step(signature.input, signature.output).run(input);
      },
    });
    const firstOperation = { input: IN, output: MID };
    const both = path(
      {
        operation: firstOperation,
        run: (input) =>
          step(firstOperation.input, firstOperation.output).run(input),
      },
      nested,
    );
    const changed = { ...MID, version: 2 };
    firstOperation.output = changed;
    signature.input = changed;

    await expect(invoke(both, artifact(IN, { n: 1 }))).rejects.toMatchObject({
      code: "contract-mismatch",
    });
    expect(runs).toBe(0);
  });

  test("retains path-shaped evidence from arbitrary implementations as a leaf", async () => {
    const original = path(step(IN, MID), step(MID, OUT));
    const custom = { ...original };
    const input = artifact(IN, { n: 1 });
    const result = await invoke(path(custom), input);
    const witness = result.claims[0]!.witness as unknown as PathWitness;
    expect(witness.stages).toEqual([
      { claims: (await invoke(custom, input)).claims },
    ]);
    expect(witness.traces).toEqual([
      {
        claimIndices: [0],
        verdict: "passed",
        missingStage: null,
        firstIssueStage: null,
      },
    ]);
  });

  test("nested paths share the full sequence's stage limit", async () => {
    const self = step(IN, IN);
    const count = Math.floor(EVIDENCE_LIMITS.stages / 2);
    const first = path(...Array(count).fill(self));
    const second = path(...Array(EVIDENCE_LIMITS.stages - count).fill(self));
    const input = artifact(IN, { n: 1 });
    const result = await invoke(path(first, second), input);
    expect(
      (result.claims[0]!.witness as unknown as PathWitness).stages,
    ).toHaveLength(EVIDENCE_LIMITS.stages);
    await expect(
      invoke(path(first, second, self), input),
    ).rejects.toMatchObject({
      code: "limit-exceeded",
    });
  });
});

describe("observations", () => {
  const A = { id: "urn:test:a", version: 1 };
  const B = { id: "urn:test:b", version: 1 };
  const C = { id: "urn:test:c", version: 1 };
  const D = { id: "urn:test:d", version: 1 };
  const step = (from: typeof A, to: typeof A) =>
    edge(
      { operation: { input: from, output: to }, claim: CLAIM, scope: "Step" },
      (input) => input.value,
    );

  test("edges and paths observe artifacts by ID, so any chain composes", async () => {
    const input = artifact(A, { text: "x".repeat(10_000) });
    const single = await invoke(step(A, B), input);
    const [from] = single.claims[0]!.from;
    expect(from).toMatchObject({
      key: "artifact-id",
      value: artifactId(input),
      artifact: artifactId(input),
    });
    expect(JSON.stringify(single.claims).includes("x".repeat(100))).toBe(false);

    // A path nested inside a path, then a plain edge: every boundary matches.
    const nested = path(path(step(A, B), step(B, C)), step(C, D));
    const result = await invoke(nested, input);
    const [claim] = result.claims;
    expect(claim!.verdict).toBe("passed");
    const { stages, traces } = claim!.witness as unknown as PathWitness;
    expect(traces[0]).toMatchObject({ verdict: "passed", missingStage: null });
    expect(stages).toHaveLength(3);
    expect(traces[0]!.claimIndices).toEqual([0, 0, 0]);
  });

  test("regrouping a path preserves domain traces, gaps, and disconnected claims", async () => {
    const inputs = { id: "urn:test:required-inputs", version: 1 };
    const preservesInputs = {
      id: "urn:test:preserves-required-inputs",
      version: 1,
    };
    const input = artifact(A, { required: ["title"] });
    const domainStep = (
      from: typeof A,
      to: typeof A,
      disconnected = false,
    ) => ({
      operation: { input: from, output: to },
      async run(source: typeof input) {
        const target = artifact(to, source.value);
        return {
          artifact: target,
          claims: [
            {
              contract: preservesInputs,
              scope: "Preserves required input names",
              from: [
                observe(
                  source,
                  inputs,
                  disconnected ? "other-inputs" : "inputs",
                  source.value,
                ),
              ],
              to: [observe(target, inputs, "inputs", target.value)],
              verdict: disconnected ? "failed" : "passed",
              witness: { required: ["title"] },
            },
          ],
        };
      },
    });
    const first = domainStep(A, B);
    const second = domainStep(B, C);
    for (const disconnected of [false, true]) {
      const third = domainStep(C, D, disconnected);
      const flat = await invoke(path(first, second, third), input);
      const [claim] = flat.claims;
      const witness = claim!.witness as unknown as PathWitness;
      expect(claim!.verdict).toBe(disconnected ? "unknown" : "passed");
      expect(witness.traces).toEqual(
        disconnected
          ? [
              {
                verdict: "missing",
                claimIndices: [0, 0],
                missingStage: 3,
                firstIssueStage: 3,
              },
            ]
          : [
              {
                verdict: "passed",
                claimIndices: [0, 0, 0],
                missingStage: null,
                firstIssueStage: null,
              },
            ],
      );
      expect(witness.unconnected).toEqual(
        disconnected ? [{ stage: 3, claimIndex: 0 }] : [],
      );
      expect(witness.stages[2]!.claims[0]!.verdict).toBe(
        disconnected ? "failed" : "passed",
      );

      expect(await invoke(path(path(first, second), third), input)).toEqual(
        flat,
      );
      expect(await invoke(path(first, path(second, third)), input)).toEqual(
        flat,
      );
    }
  });

  test("inspects nested evidence only as part of the outer sequence", async () => {
    const fact = { id: "urn:test:domain-fact", version: 1 };
    const branch = (count: number) => ({
      operation: { input: B, output: B },
      async run(input: Artifact) {
        const claim = {
          contract: CLAIM,
          scope: "Domain fact",
          from: [observe(input, fact, "value", input.value)],
          to: [observe(input, fact, "value", input.value)],
          verdict: "passed",
          witness: null,
        };
        return { artifact: input, claims: Array(count).fill(claim) };
      },
    });
    const first = step(A, B);
    const second = branch(16);
    const third = branch(17);
    const suffix = path(second, third);
    const input = artifact(A, 1);
    // This suffix alone exceeds the trace budget. The prefix has a different
    // boundary, so none of those branches belongs to an outer trace.
    await expect(invoke(suffix, artifact(B, 1))).rejects.toMatchObject({
      code: "limit-exceeded",
    });
    const flat = await invoke(path(first, second, third), input);
    const nested = await invoke(path(first, suffix), input);
    expect(nested).toEqual(flat);
    const witness = nested.claims[0]!.witness as unknown as PathWitness;
    expect(witness.traces).toEqual([
      {
        claimIndices: [0],
        verdict: "missing",
        missingStage: 2,
        firstIssueStage: 2,
      },
    ]);
    expect(witness.unconnected).toHaveLength(33);
  });

  test("nested paths share the full sequence's trace expansion limit", async () => {
    const input = artifact(A, 1);
    const branch = (count: number) => ({
      operation: { input: A, output: A },
      async run(source: Artifact) {
        const result = await invoke(step(A, A), source);
        return { ...result, claims: Array(count).fill(result.claims[0]) };
      },
    });
    const first = branch(16);
    const second = branch(17);
    for (const implementation of [
      path(first, second),
      path(path(first), path(second)),
    ]) {
      await expect(invoke(implementation, input)).rejects.toMatchObject({
        code: "limit-exceeded",
      });
    }
  });
});
