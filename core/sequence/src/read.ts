import {
  artifact,
  artifactId,
  readArtifact,
  readOperation,
} from "@gooi/kernel/evidence";
import type { Artifact, Contract, Value } from "@gooi/kernel/types";
import { snapshot } from "@gooi/kernel/value";
import {
  NATIVE,
  REQUEST,
  SEQUENCE,
  SEQUENCE_LIMITS,
  USE,
  SequenceError,
  type Binding,
  type DefinitionArtifact,
  type ExactRef,
  type NativeArtifact,
  type NativeDefinition,
  type SequenceDefinition,
  type SequenceUse,
  type UseArtifact,
} from "./types.js";

export function ensure(
  condition: unknown,
  code: string,
  message: string,
): asserts condition {
  if (!condition) throw new SequenceError(code, message);
}
export const same = (a: Contract, b: Contract) =>
  a.id === b.id && a.version === b.version;
export function record(value: Value | undefined): Record<string, Value> {
  ensure(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "invalid-definition",
    "Expected an object",
  );
  return value as Record<string, Value>;
}
export function fields(
  value: Value | undefined,
  keys: readonly string[],
): Record<string, Value> {
  const v = record(value);
  ensure(
    Object.keys(v).length === keys.length &&
      keys.every((key) => Object.hasOwn(v, key)),
    "invalid-definition",
    `Expected exactly: ${keys.join(", ")}`,
  );
  return v;
}
function name(value: Value | undefined): asserts value is string {
  ensure(
    typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= 1024,
    "invalid-definition",
    "Expected a nonempty name of at most 1024 characters",
  );
}
function pin(value: Value | undefined): void {
  ensure(
    typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value),
    "invalid-reference",
    "Expected a SHA-256 digest",
  );
}
function ref(
  value: Value | undefined,
  contracts: readonly Contract[],
): ExactRef {
  const v = fields(value, ["contract", "digest"]);
  const contract = readArtifact({ contract: v.contract, value: null }).contract;
  pin(v.digest);
  ensure(
    contracts.some((allowed) => same(allowed, contract)),
    "invalid-reference",
    "Reference has an unsupported contract or version",
  );
  return v as unknown as ExactRef;
}
function document(raw: unknown, contract: Contract): Artifact {
  const value = readArtifact(raw);
  ensure(
    same(value.contract, contract),
    "contract-mismatch",
    `Expected ${contract.id}@${contract.version}`,
  );
  return value;
}

function binding(raw: Value | undefined, earlier: Set<string>): void {
  const v = record(raw);
  switch (v.kind) {
    case "literal":
      fields(v, ["kind", "value"]);
      return;
    case "object":
      fields(v, ["kind", "fields"]);
      Object.values(record(v.fields)).forEach((child) =>
        binding(child, earlier),
      );
      return;
    case "read":
      fields(
        v,
        v.from === "step"
          ? ["kind", "from", "step", "path"]
          : ["kind", "from", "path"],
      );
      ensure(
        v.from === "input" || v.from === "settings" || v.from === "step",
        "invalid-binding",
        "Reads must select input, settings, or an earlier step",
      );
      ensure(
        Array.isArray(v.path) &&
          v.path.every((part) => typeof part === "string"),
        "invalid-binding",
        "Read paths must be arrays of literal member names",
      );
      if (v.from === "step") {
        name(v.step);
        ensure(
          earlier.has(v.step),
          "invalid-binding",
          `Step ${v.step} is not an earlier step`,
        );
      }
      return;
    default:
      throw new SequenceError("invalid-binding", "Unknown binding kind");
  }
}

/** Admit a saved definition. Host-dependent resolution happens before execution. */
export function readSequence(raw: unknown): DefinitionArtifact {
  const a = document(raw, SEQUENCE);
  const v = fields(a.value, [
    "operation",
    "settingsSchema",
    "requires",
    "steps",
  ]);
  readOperation(v.operation);
  ensure(
    typeof v.settingsSchema === "boolean" ||
      (v.settingsSchema !== null &&
        typeof v.settingsSchema === "object" &&
        !Array.isArray(v.settingsSchema)),
    "invalid-settings-schema",
    "Settings schema must be a JSON Schema object or boolean",
  );
  const requirements = record(v.requires);
  for (const [key, operation] of Object.entries(requirements)) {
    name(key);
    readOperation(operation);
  }
  ensure(
    Array.isArray(v.steps) &&
      v.steps.length > 0 &&
      v.steps.length <= SEQUENCE_LIMITS.steps,
    "invalid-definition",
    `A sequence needs 1–${SEQUENCE_LIMITS.steps} steps`,
  );
  const earlier = new Set<string>();
  for (const rawStep of v.steps) {
    const step = fields(rawStep, ["id", "target", "input"]);
    name(step.id);
    ensure(
      !earlier.has(step.id),
      "duplicate-step",
      `Duplicate step ID: ${step.id}`,
    );
    const target = record(step.target);
    if (Object.hasOwn(target, "ref")) {
      fields(target, ["ref"]);
      ref(target.ref, [NATIVE, USE]);
    } else {
      fields(target, ["requirement"]);
      name(target.requirement);
      ensure(
        Object.hasOwn(requirements, target.requirement),
        "missing-requirement",
        `Undeclared requirement: ${target.requirement}`,
      );
    }
    binding(step.input, earlier);
    earlier.add(step.id);
  }
  return a as DefinitionArtifact;
}

export function readUse(raw: unknown): UseArtifact {
  const a = document(raw, USE);
  const v = fields(a.value, ["definition", "settings", "bindings"]);
  ref(v.definition, [SEQUENCE]);
  record(v.settings);
  for (const [key, target] of Object.entries(record(v.bindings))) {
    name(key);
    ref(target, [NATIVE, USE]);
  }
  return a as UseArtifact;
}

export function readNative(raw: unknown): NativeArtifact {
  const a = document(raw, NATIVE);
  const v = fields(a.value, ["operation", "build", "entry"]);
  readOperation(v.operation);
  pin(v.build);
  name(v.entry);
  return a as NativeArtifact;
}

export function sequence(value: SequenceDefinition): DefinitionArtifact {
  return readSequence(artifact(SEQUENCE, value));
}
export function configure(value: SequenceUse): UseArtifact {
  return readUse(artifact(USE, value));
}
export function native(value: NativeDefinition): NativeArtifact {
  return readNative(artifact(NATIVE, value));
}
export function reference(value: Artifact): ExactRef {
  const a = readArtifact(value);
  return Object.freeze({ contract: a.contract, digest: artifactId(a) });
}
export function request(use: SequenceUse, input: Artifact): Artifact {
  return artifact(REQUEST, {
    use: configure(use).value,
    input: readArtifact(input),
  });
}
export function readRequest(raw: unknown): {
  use: SequenceUse;
  input: Artifact;
} {
  const v = fields(document(raw, REQUEST).value, ["use", "input"]);
  return {
    use: readUse(artifact(USE, v.use)).value,
    input: readArtifact(v.input),
  };
}

/** Helpers construct portable data and own their arguments immediately. */
export const literal = (value: Value): Binding =>
  snapshot({ kind: "literal", value }) as Binding;
export const readInput = (...path: string[]): Binding =>
  snapshot({ kind: "read", from: "input", path }) as Binding;
export const readSetting = (...path: string[]): Binding =>
  snapshot({ kind: "read", from: "settings", path }) as Binding;
export const readStep = (step: string, ...path: string[]): Binding =>
  snapshot({ kind: "read", from: "step", step, path }) as Binding;
export const object = (fields: Readonly<Record<string, Binding>>): Binding =>
  snapshot({ kind: "object", fields }) as Binding;
