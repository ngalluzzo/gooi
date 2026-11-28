import { describe, expect, test } from "bun:test";
import { edge, invoke, type Implementation } from "@gooi/exchange";
import {
  artifact,
  artifactId,
  observe,
  readResult,
} from "@gooi/kernel/evidence";
import type { Artifact, Operation, Value } from "@gooi/kernel/types";
import { digest } from "@gooi/kernel/value";
import {
  SEQUENCE,
  USE,
  SEQUENCE_LIMITS,
  ReceiptError,
  configure,
  createInterpreter,
  literal,
  native,
  object,
  readInput,
  readSequence,
  readSetting,
  readStep,
  readUse,
  reference,
  request,
  sequence,
  type Binding,
  type ExactRef,
  type Receipt,
  type SequenceUse,
} from "./index.js";

const IN = { id: "urn:test:sequence:in", version: 1 };
const OUT = { id: "urn:test:sequence:out", version: 1 };
const CLAIM = { id: "urn:test:sequence:claim", version: 1 };
const signature = { input: IN, output: OUT };
const BUILD = digest("installed test build");
const settingsSchema = {
  type: "object",
  properties: { recipient: { type: "string" } },
  required: ["recipient"],
  additionalProperties: false,
};
function host() {
  const artifacts = new Map<string, Artifact>();
  const implementations = new Map<string, Implementation>();
  const calls: string[] = [];
  const add = (a: Artifact) => {
    artifacts.set(artifactId(a), a);
    return reference(a);
  };
  const install = (entry: string, implementation: Implementation) => {
    const a = native({
      operation: implementation.operation,
      build: BUILD,
      entry,
    });
    implementations.set(entry, implementation);
    return add(a);
  };
  const transform = (
    entry: string,
    apply: (input: Artifact) => unknown,
    operation: Operation = signature,
  ) =>
    install(
      entry,
      edge(
        {
          operation,
          claim: CLAIM,
          scope: entry,
        },
        (input) => {
          calls.push(entry);
          return apply(input);
        },
      ),
    );
  const resolver = {
    artifact: (ref: ExactRef) => artifacts.get(ref.digest),
    native: (a: ReturnType<typeof native>) =>
      implementations.get(a.value.entry)!,
  };
  const interpreter = createInterpreter(resolver);
  const execute = async (
    use: SequenceUse,
    input = artifact(IN, { description: " hello " }),
  ) => {
    const source = request(use, input);
    const result = await invoke(interpreter, source);
    return {
      receipt: result.artifact.value as unknown as Receipt,
      result,
      source,
    };
  };
  return {
    artifacts,
    implementations,
    calls,
    add,
    install,
    transform,
    resolver,
    execute,
    interpreter,
  };
}
function fixture() {
  const h = host();
  const normalize = h.transform(
    "normalize",
    (input) => ({
      description: (input.value as { description: string }).description.trim(),
    }),
    { input: IN, output: IN },
  );
  const formatter = h.transform("formatter", (input) => input.value);
  const definition = sequence({
    operation: signature,
    settingsSchema,
    requires: { formatter: signature },
    steps: [
      { id: "normalize", target: { ref: normalize }, input: readInput() },
      {
        id: "format",
        target: { requirement: "formatter" },
        input: object({
          description: readStep("normalize", "description"),
          recipient: readSetting("recipient"),
        }),
      },
    ],
  });
  const use = configure({
    definition: h.add(definition),
    settings: { recipient: "dispatch" },
    bindings: { formatter },
  }).value;
  return { ...h, definition, use, normalize, formatter };
}

describe("ownership and reuse", () => {
  test("two independently configured uses keep the shared definition unchanged", async () => {
    const h = fixture();
    const id = artifactId(h.definition);
    const second = configure({
      ...h.use,
      settings: { recipient: "maintenance" },
    });
    const firstRun = await h.execute(h.use);
    const secondRun = await h.execute(second.value);
    expect(firstRun.receipt.output?.value).toEqual({
      description: "hello",
      recipient: "dispatch",
    });
    expect(secondRun.receipt.output?.value).toEqual({
      description: "hello",
      recipient: "maintenance",
    });
    expect(artifactId(h.definition)).toBe(id);
    expect(artifactId(firstRun.source)).not.toBe(artifactId(secondRun.source));
    expect(reference(configure(h.use))).not.toEqual(reference(second));
    expect(firstRun.receipt.resolved.map(artifactId)).toContain(id);
    expect(Object.isFrozen(firstRun.receipt.steps[0]!.result!.claims)).toBe(
      true,
    );
    expect(firstRun.result.claims[0]!.from[0]!.artifact).toBe(
      artifactId(firstRun.source),
    );
    expect(firstRun.result.claims[0]!.to[0]!.artifact).toBe(
      artifactId(firstRun.result.artifact),
    );
  });

  test("a requirement can select an independently installed formatter", async () => {
    const h = fixture();
    const replacement = h.transform("friendly", (input) => ({
      message: "Thanks!",
      ...(input.value as object),
    }));
    const changed = configure({
      ...h.use,
      bindings: { formatter: replacement },
    });
    const { receipt } = await h.execute(changed.value);
    expect(receipt.output?.value).toEqual({
      message: "Thanks!",
      description: "hello",
      recipient: "dispatch",
    });
    expect(h.calls).toEqual(["normalize", "friendly"]);
    expect(receipt.steps[1]!.target).toEqual(replacement);
  });

  test("a configured sequence substitutes for a native requirement with the same signature", async () => {
    const h = fixture();
    const wrapper = sequence({
      operation: signature,
      settingsSchema: {},
      requires: { action: signature },
      steps: [
        { id: "nested", target: { requirement: "action" }, input: readInput() },
      ],
    });
    const inner = h.add(configure(h.use));
    const { receipt } = await h.execute({
      definition: h.add(wrapper),
      settings: {},
      bindings: { action: inner },
    });
    expect(receipt.status).toBe("completed");
    expect(receipt.output?.value).toEqual({
      description: "hello",
      recipient: "dispatch",
    });
    expect(receipt.steps[0]!.execution!.steps.map((s) => s.id)).toEqual([
      "normalize",
      "format",
    ]);
    expect(receipt.resolved.map(artifactId)).toContain(
      artifactId(h.definition),
    );
  });

  test("a definition update preserves explicit settings and bindings", async () => {
    const h = fixture();
    const updated = sequence({
      ...h.definition.value,
      settingsSchema: { ...settingsSchema, title: "Delivery team" },
    });
    const { receipt } = await h.execute({
      ...h.use,
      definition: h.add(updated),
    });
    expect(receipt.use.settings).toEqual(h.use.settings);
    expect(receipt.use.bindings).toEqual(h.use.bindings);
    expect(receipt.output?.value).toEqual({
      description: "hello",
      recipient: "dispatch",
    });
  });

  test("saved JSON runs in a fresh process using only the installed native module", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        new URL("../examples/acknowledgement.ts", import.meta.url).pathname,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const output = JSON.parse(stdout);
    expect(output.dispatch.output.recipient).toBe("dispatch");
    expect(output.maintenance.output.recipient).toBe("maintenance");
    expect(output.friendly.output.message).toStartWith("Thanks!");
    expect(output.nested).toEqual(output.maintenance);
  });
});

describe("admission and preparation", () => {
  test("readers own decoded definitions and reject ambiguous or unsupported syntax", () => {
    const h = fixture();
    const decoded = JSON.parse(JSON.stringify(h.definition));
    const owned = readSequence(decoded);
    decoded.value.steps[0].id = "changed";
    expect(owned.value.steps[0]!.id).toBe("normalize");
    expect(Object.isFrozen(owned.value.steps[0]!.input)).toBe(true);
    for (const changes of [
      { extra: true },
      { steps: [] },
      { steps: [h.definition.value.steps[0], h.definition.value.steps[0]] },
      {
        steps: [
          { ...h.definition.value.steps[0], input: readStep("normalize") },
        ],
      },
      {
        steps: [{ ...h.definition.value.steps[0], input: readStep("format") }],
      },
      {
        steps: [
          {
            ...h.definition.value.steps[0],
            input: { kind: "eval", source: "1+1" },
          },
        ],
      },
      {
        steps: [
          {
            ...h.definition.value.steps[0],
            target: { requirement: "unknown" },
          },
        ],
      },
      { requires: { formatter: { ...signature, extra: true } } },
    ])
      expect(() =>
        readSequence(artifact(SEQUENCE, { ...h.definition.value, ...changes })),
      ).toThrow();
    expect(() =>
      readSequence({ ...h.definition, contract: { ...SEQUENCE, version: 2 } }),
    ).toThrow();
    expect(() =>
      readUse(
        artifact(USE, {
          ...h.use,
          definition: { ...h.use.definition, digest: "latest" },
        }),
      ),
    ).toThrow();
  });

  test("invalid settings, schemas, and bindings fail before any step", async () => {
    const h = fixture();
    const invalidUses: SequenceUse[] = [
      { ...h.use, settings: {} },
      { ...h.use, settings: { recipient: 9 } },
      { ...h.use, bindings: {} },
      { ...h.use, bindings: { ...h.use.bindings, extra: h.formatter } },
    ];
    for (const use of invalidUses) {
      const { receipt } = await h.execute(use);
      expect(receipt).toMatchObject({
        status: "stopped",
        steps: [],
        issue: { phase: "prepare" },
      });
    }
    const invalidSchemas: Value[] = [
      { type: "not-a-type" },
      { $ref: "https://unavailable.invalid/schema" },
    ];
    for (const settingsSchema of invalidSchemas) {
      const bad = sequence({ ...h.definition.value, settingsSchema });
      expect(
        (await h.execute({ ...h.use, definition: h.add(bad) })).receipt.issue
          ?.phase,
      ).toBe("prepare");
    }
    expect(h.calls).toEqual([]);
  });

  test("defaults are never injected and schemas with the same $id are independent", async () => {
    const h = fixture();
    for (const recipient of ["dispatch", "maintenance"]) {
      const definition = sequence({
        ...h.definition.value,
        settingsSchema: {
          $id: "urn:test:settings",
          type: "object",
          required: ["recipient"],
          properties: { recipient: { const: recipient, default: recipient } },
        },
      });
      const use = { ...h.use, definition: h.add(definition) };
      expect(
        (await h.execute({ ...use, settings: {} })).receipt.issue?.code,
      ).toBe("invalid-settings");
      expect(
        (await h.execute({ ...use, settings: { recipient } })).receipt.status,
      ).toBe("completed");
    }
  });

  test("mismatched references, installed signatures, final outputs, and domain inputs reject", async () => {
    const h = fixture();
    h.artifacts.set(h.normalize.digest, artifact(IN, "substituted"));
    expect((await h.execute(h.use)).receipt.issue?.code).toBe(
      "identity-mismatch",
    );
    const other = fixture();
    other.implementations.set(
      "formatter",
      edge(
        {
          operation: { input: OUT, output: OUT },
          claim: CLAIM,
          scope: "wrong",
        },
        (a) => a.value,
      ),
    );
    expect((await other.execute(other.use)).receipt.issue?.code).toBe(
      "signature-mismatch",
    );
    const wrong = fixture();
    const definition = sequence({
      ...wrong.definition.value,
      operation: { input: IN, output: IN },
    });
    expect(
      (await wrong.execute({ ...wrong.use, definition: wrong.add(definition) }))
        .receipt.issue?.code,
    ).toBe("signature-mismatch");
    expect(
      (await wrong.execute(wrong.use, artifact(OUT, {}))).receipt.issue?.code,
    ).toBe("contract-mismatch");
    expect([...h.calls, ...other.calls, ...wrong.calls]).toEqual([]);
  });

  test("nested settings are validated before an earlier outer native step runs", async () => {
    const h = fixture();
    const badUse = h.add(configure({ ...h.use, settings: {} }));
    const outer = sequence({
      operation: signature,
      settingsSchema: {},
      requires: {},
      steps: [
        { id: "first", target: { ref: h.normalize }, input: readInput() },
        { id: "nested", target: { ref: badUse }, input: readStep("first") },
      ],
    });
    expect(
      (
        await h.execute({
          definition: h.add(outer),
          settings: {},
          bindings: {},
        })
      ).receipt.issue?.code,
    ).toBe("invalid-settings");
    expect(h.calls).toEqual([]);
  });

  test("limits count repeated nested calls before execution", async () => {
    const h = fixture();
    const inner = h.add(configure(h.use));
    const outer = sequence({
      operation: signature,
      settingsSchema: {},
      requires: {},
      steps: Array.from({ length: SEQUENCE_LIMITS.steps }, (_, i) => ({
        id: `s${i}`,
        target: { ref: inner },
        input: readInput(),
      })),
    });
    expect(
      (
        await h.execute({
          definition: h.add(outer),
          settings: {},
          bindings: {},
        })
      ).receipt.issue?.code,
    ).toBe("limit-exceeded");
    expect(h.calls).toEqual([]);
  });
});

describe("execution and retained evidence", () => {
  test("failed or unknown disconnected claims stop later calls and remain intact", async () => {
    for (const verdict of ["failed", "unknown"] as const) {
      const h = fixture();
      const formatter = h.implementations.get("formatter")!;
      h.implementations.set("formatter", {
        ...formatter,
        async run(input) {
          const result = readResult(
            await formatter.run(input),
            formatter.operation,
            input,
          );
          return {
            ...result,
            claims: [
              ...result.claims,
              {
                ...result.claims[0]!,
                verdict,
                scope: "An independent requirement",
                from: [observe(input, CLAIM, "independent", 1)],
                witness: { reason: "attention required" },
              },
            ],
          };
        },
      });
      const later = h.transform("later", (input) => input.value, {
        input: OUT,
        output: OUT,
      });
      const changed = sequence({
        ...h.definition.value,
        steps: [
          ...h.definition.value.steps,
          { id: "later", target: { ref: later }, input: readStep("format") },
        ],
      });
      const { receipt, result } = await h.execute({
        ...h.use,
        definition: h.add(changed),
      });
      expect(h.calls).toEqual(["normalize", "formatter"]);
      expect(receipt).toMatchObject({
        status: "stopped",
        output: null,
        issue: { phase: "claims", verdict },
      });
      expect(receipt.steps).toHaveLength(2);
      expect(receipt.steps[0]!.result!.artifact.value).toEqual({
        description: "hello",
      });
      expect(receipt.steps[1]!.result!.claims.map((c) => c.verdict)).toEqual([
        "passed",
        verdict,
      ]);
      expect(receipt.steps[1]!.result!.claims[1]!.witness).toEqual({
        reason: "attention required",
      });
      expect(result.claims[0]!.verdict).toBe(verdict);
    }
  });

  test("throws and malformed evidence retain the attempted input and earlier results", async () => {
    for (const run of [
      async () => {
        throw new Error("service unavailable");
      },
      async () => ({ artifact: artifact(OUT, {}), claims: [] }),
    ]) {
      const h = fixture();
      h.implementations.set("formatter", { operation: signature, run });
      const { receipt, result } = await h.execute(h.use);
      expect(receipt.issue).toMatchObject({
        phase: "invoke",
        step: "format",
        verdict: "unknown",
      });
      expect(receipt.steps[0]!.result).not.toBeNull();
      expect(receipt.steps[1]!.input?.value).toEqual({
        description: "hello",
        recipient: "dispatch",
      });
      expect(receipt.steps[1]!.result).toBeNull();
      expect(result.claims[0]!.verdict).toBe("unknown");
    }
  });

  test("target input schemas are checked before their code runs", async () => {
    const h = fixture();
    const original = h.implementations.get("formatter")!;
    h.implementations.set("formatter", {
      ...original,
      inputSchema: { type: "object", required: ["missing"] },
    });
    const { receipt } = await h.execute(h.use);
    expect(h.calls).toEqual(["normalize"]);
    expect(receipt.issue?.phase).toBe("invoke");
    expect(receipt.steps[0]!.result).not.toBeNull();
  });

  test("native input schemas with the same $id stay independent across builds and runs", async () => {
    const h = fixture();
    const original = h.implementations.get("formatter")!;
    for (const recipient of ["dispatch", "maintenance", "dispatch"]) {
      h.implementations.set("formatter", {
        ...original,
        inputSchema: {
          $id: "urn:test:native-input",
          type: "object",
          required: ["recipient"],
          properties: { recipient: { const: recipient } },
        },
      });
      const { receipt } = await h.execute({
        ...h.use,
        settings: { recipient },
      });
      expect(receipt.status).toBe("completed");
      expect(
        (await h.execute({ ...h.use, settings: { recipient: "other" } }))
          .receipt.issue?.phase,
      ).toBe("invoke");
    }
  });

  test("binding errors preserve earlier results without invoking the failing step", async () => {
    const h = fixture();
    const definition = sequence({
      ...h.definition.value,
      steps: [
        h.definition.value.steps[0]!,
        {
          ...h.definition.value.steps[1]!,
          input: readStep("normalize", "absent"),
        },
      ],
    });
    const { receipt } = await h.execute({
      ...h.use,
      definition: h.add(definition),
    });
    expect(h.calls).toEqual(["normalize"]);
    expect(receipt.issue).toMatchObject({
      phase: "binding",
      code: "missing-value",
    });
    expect(receipt.steps[0]!.result).not.toBeNull();
    expect(receipt.steps[1]!.input).toBeNull();
  });

  test("nested failures retain their earlier results and stop the outer sequence", async () => {
    const h = fixture();
    h.implementations.set("formatter", {
      operation: signature,
      async run() {
        throw new Error("offline");
      },
    });
    const inner = h.add(configure(h.use));
    const later = h.transform("later", (input) => input.value, {
      input: OUT,
      output: OUT,
    });
    const outer = sequence({
      operation: signature,
      settingsSchema: {},
      requires: {},
      steps: [
        { id: "nested", target: { ref: inner }, input: readInput() },
        { id: "later", target: { ref: later }, input: readStep("nested") },
      ],
    });
    const { receipt } = await h.execute({
      definition: h.add(outer),
      settings: {},
      bindings: {},
    });
    expect(h.calls).toEqual(["normalize"]);
    expect(receipt.steps).toHaveLength(1);
    expect(receipt.issue).toMatchObject({
      phase: "sequence",
      verdict: "unknown",
    });
    expect(
      receipt.steps[0]!.execution!.steps[0]!.result!.artifact.value,
    ).toEqual({ description: "hello" });
  });

  test("in-flight execution owns settings, native methods, signatures and schemas", async () => {
    const h = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = h.implementations.get("normalize")!;
    h.implementations.set("normalize", {
      ...first,
      async run(input) {
        started();
        await gate;
        return first.run(input);
      },
    });
    const original = h.implementations.get("formatter")!;
    const mutable = {
      ...original,
      operation: { ...signature },
      inputSchema: { type: "object" },
    };
    h.implementations.set("formatter", mutable);
    const use = JSON.parse(JSON.stringify(h.use));
    const pending = h.execute(use);
    await running;
    use.settings.recipient = "changed";
    mutable.run = async () => {
      throw new Error("replaced");
    };
    mutable.operation.output = IN;
    mutable.inputSchema.type = "string";
    release();
    const { receipt } = await pending;
    expect(receipt.status).toBe("completed");
    expect(receipt.output?.value).toEqual({
      description: "hello",
      recipient: "dispatch",
    });
  });

  test("literal keys, nulls and array indices work without inherited property reads", async () => {
    const h = host();
    const identity = h.transform("identity", (input) => input.value);
    const run = (input: Binding, value: Value) => {
      const definition = sequence({
        operation: signature,
        settingsSchema: {},
        requires: {},
        steps: [{ id: "copy", target: { ref: identity }, input }],
      });
      return h.execute(
        { definition: h.add(definition), settings: {}, bindings: {} },
        artifact(IN, value),
      );
    };
    const value = JSON.parse(
      '{"__proto__":{"safe":true},"items":[null],"a/b":2}',
    );
    const fields = Object.fromEntries([
      ["__proto__", readInput("__proto__")],
      ["value", readInput("items", "0")],
      ["literal", literal([1, false])],
      ["slash", readInput("a/b")],
    ]);
    expect((await run(object(fields), value)).receipt.output?.value).toEqual(
      JSON.parse(
        '{"__proto__":{"safe":true},"value":null,"literal":[1,false],"slash":2}',
      ),
    );
    for (const path of [["toString"], ["items", "length"], ["items", "01"]])
      expect((await run(readInput(...path), value)).receipt.issue?.code).toBe(
        "missing-value",
      );
  });

  test("an oversized receipt exposes the frozen execution record without rerunning effects", async () => {
    const h = host();
    const large = h.transform("large", () => "x".repeat(900_000));
    const definition = sequence({
      operation: signature,
      settingsSchema: {},
      requires: {},
      steps: Array.from({ length: 4 }, (_, i) => ({
        id: `s${i}`,
        target: { ref: large },
        input: literal(null),
      })),
    });
    try {
      await h.execute({
        definition: h.add(definition),
        settings: {},
        bindings: {},
      });
      throw new Error("Expected receipt admission to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ReceiptError);
      const receipt = (error as ReceiptError).receipt;
      expect(receipt.status).toBe("completed");
      expect(receipt.steps).toHaveLength(4);
      expect(Object.isFrozen(receipt.steps[0])).toBe(true);
      expect(receipt.steps[3]!.result!.artifact.value).toHaveLength(900_000);
      expect(h.calls).toHaveLength(4);
    }
  });
});
