import type { Implementation } from "@gooi/exchange";
import { artifactId, readArtifact, readOperation } from "@gooi/kernel/evidence";
import type { Artifact, Operation } from "@gooi/kernel/types";
import { snapshot } from "@gooi/kernel/value";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  configure,
  ensure,
  readNative,
  readSequence,
  readUse,
  same,
} from "./read.js";
import {
  NATIVE,
  SEQUENCE_LIMITS,
  type ExactRef,
  type Resolver,
  type SequenceUse,
  type Step,
} from "./types.js";

export interface Plan {
  readonly use: SequenceUse;
  readonly operation: Operation;
  readonly steps: readonly { step: Step; ref: ExactRef; target: Callable }[];
}
export type Callable =
  | { kind: "native"; operation: Operation; implementation: Implementation }
  | { kind: "sequence"; operation: Operation; plan: Plan };

const sameOperation = (a: Operation, b: Operation) =>
  same(a.input, b.input) && same(a.output, b.output);

/** Resolve the entire dependency tree before running any implementation. */
export async function prepare(
  use: SequenceUse,
  resolver: Resolver,
  resolved: Map<string, Artifact>,
): Promise<Plan> {
  // Keep compiler caches local to this preparation. No remote loading,
  // defaults, coercion, formats, or shared $id registry.
  const ajv = new Ajv2020({
    strictSchema: false,
    validateFormats: false,
    addUsedSchema: false,
  });
  const targets = new Map<string, Callable>();
  const active = new Set<string>();
  let preparedSteps = 0;

  async function load(ref: ExactRef): Promise<Artifact> {
    const cached = resolved.get(ref.digest);
    if (cached) {
      ensure(
        same(cached.contract, ref.contract),
        "identity-mismatch",
        "Cached reference contract differs",
      );
      return cached;
    }
    const value = readArtifact(await resolver.artifact(ref));
    ensure(
      same(value.contract, ref.contract) && artifactId(value) === ref.digest,
      "identity-mismatch",
      `Resolved artifact differs from ${ref.digest}`,
    );
    resolved.set(ref.digest, value);
    return value;
  }

  async function target(ref: ExactRef, depth: number): Promise<Callable> {
    const cached = targets.get(ref.digest);
    if (cached) return cached;
    const a = await load(ref);
    let callable: Callable;
    if (same(a.contract, NATIVE)) {
      const definition = readNative(a);
      const implementation = await resolver.native(definition);
      const operation = readOperation(implementation.operation);
      ensure(
        sameOperation(operation, definition.value.operation),
        "signature-mismatch",
        `Installed entry ${definition.value.entry} has a different signature`,
      );
      ensure(
        typeof implementation.run === "function",
        "invalid-native",
        "Installed entry must be callable",
      );
      const inputSchema =
        implementation.inputSchema === undefined
          ? undefined
          : snapshot(implementation.inputSchema);
      if (inputSchema !== undefined) {
        ensure(
          inputSchema !== null &&
            typeof inputSchema === "object" &&
            !Array.isArray(inputSchema),
          "invalid-input-schema",
          "Native input schemas must be objects",
        );
        ajv.compile(inputSchema);
      }
      // Capture the signature, schema, and method before the first awaited call.
      // Code and anything it closes over remain the trusted host's responsibility.
      const captured: Implementation = Object.freeze({
        operation,
        ...(inputSchema === undefined ? {} : { inputSchema }),
        run: implementation.run.bind(implementation),
      });
      callable = { kind: "native", operation, implementation: captured };
    } else {
      const plan = await assemble(readUse(a).value, depth);
      callable = { kind: "sequence", operation: plan.operation, plan };
    }
    targets.set(ref.digest, callable);
    return callable;
  }

  async function assemble(use: SequenceUse, depth: number): Promise<Plan> {
    ensure(
      depth <= SEQUENCE_LIMITS.depth,
      "limit-exceeded",
      "Sequence nesting limit exceeded",
    );
    const id = artifactId(configure(use));
    ensure(
      !active.has(id),
      "cyclic-use",
      "A configured sequence depends on itself",
    );
    active.add(id);
    const definition = readSequence(await load(use.definition)).value;
    preparedSteps += definition.steps.length;
    ensure(
      preparedSteps <= SEQUENCE_LIMITS.steps,
      "limit-exceeded",
      "Sequence preparation step limit exceeded",
    );
    const validate = ajv.compile(definition.settingsSchema as object | boolean);
    ensure(
      validate(use.settings),
      "invalid-settings",
      `Settings ${ajv.errorsText(validate.errors)}`,
    );
    const names = Object.keys(definition.requires);
    ensure(
      Object.keys(use.bindings).length === names.length &&
        names.every((key) => Object.hasOwn(use.bindings, key)),
      "invalid-bindings",
      "Bindings must match the declared requirements exactly",
    );
    const bound = new Map<string, Callable>();
    for (const key of names) {
      const selected = await target(use.bindings[key]!, depth + 1);
      ensure(
        sameOperation(selected.operation, definition.requires[key]!),
        "signature-mismatch",
        `Binding ${key} has a different signature`,
      );
      bound.set(key, selected);
    }
    const steps: Plan["steps"][number][] = [];
    for (const step of definition.steps) {
      const fixed = "ref" in step.target;
      const ref = fixed
        ? step.target.ref
        : use.bindings[step.target.requirement]!;
      const selected = fixed
        ? await target(ref, depth + 1)
        : bound.get(step.target.requirement)!;
      steps.push({ step, ref, target: selected });
    }
    ensure(
      same(steps.at(-1)!.target.operation.output, definition.operation.output),
      "signature-mismatch",
      "The last step must produce the sequence's declared output contract",
    );
    active.delete(id);
    return { use, operation: definition.operation, steps };
  }

  const plan = await assemble(use, 1);
  let calls = 0;
  // Count occurrences, including repeated uses of a shared prepared target.
  function budget(plan: Plan, depth: number): void {
    ensure(
      depth <= SEQUENCE_LIMITS.depth,
      "limit-exceeded",
      "Sequence nesting limit exceeded",
    );
    for (const { target } of plan.steps) {
      ensure(
        ++calls <= SEQUENCE_LIMITS.steps,
        "limit-exceeded",
        "Expanded sequence step limit exceeded",
      );
      if (target.kind === "sequence") budget(target.plan, depth + 1);
    }
  }
  budget(plan, 1);
  return plan;
}
