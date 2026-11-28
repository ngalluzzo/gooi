import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import type { Value } from "@gooi/kernel/types";
import { canonical, snapshot } from "@gooi/kernel/value";

/** The input value does not match the edge's declared JSON Schema. */
export class InputError extends Error {
  override readonly name = "InputError";
}

type InputSchema = { readonly [key: string]: Value };
type Compilation =
  | { readonly kind: "ready"; readonly validate: ValidateFunction }
  | { readonly kind: "failed"; readonly error: unknown };
interface PreparedSchema {
  readonly key: string;
  readonly schema: InputSchema;
  compilation?: Compilation;
}

// Only snapshots made here qualify for the identity fast path. A caller's
// frozen root can still have mutable children.
const owned = new WeakMap<object, PreparedSchema>();
// Share whole documents, never $id registrations. Bound the strong lookup;
// live owned snapshots retain their prepared entries even after eviction.
const prepared = new Map<string, PreparedSchema>();
// Eviction drops only the strong reference. Equivalent snapshots can still
// find a prepared entry while an owner keeps it alive. Finalization removes
// the index key without retaining the entry or its validator.
const live = new Map<string, WeakRef<PreparedSchema>>();
const collected = new FinalizationRegistry<{
  key: string;
  reference: WeakRef<PreparedSchema>;
}>(({ key, reference }) => {
  // An old callback must not remove a newer entry for the same document.
  if (live.get(key) === reference) live.delete(key);
});
const MAX_CACHE_ENTRIES = 128;
const MAX_CACHE_CHARACTERS = 4 * 1024 * 1024;
let cachedCharacters = 0;

function isSchema(value: Value): value is InputSchema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function retain(entry: PreparedSchema): void {
  if (!prepared.delete(entry.key)) cachedCharacters += entry.key.length;
  prepared.set(entry.key, entry);
  while (
    prepared.size > MAX_CACHE_ENTRIES ||
    cachedCharacters > MAX_CACHE_CHARACTERS
  ) {
    const oldest = prepared.keys().next().value!;
    cachedCharacters -= oldest.length;
    prepared.delete(oldest);
  }
}

/** Own a schema declaration without compiling it. Already owned snapshots can
 * be shared by edges and paths because their entire contents are immutable. */
export function ownInputSchema(value: Value): Value {
  const existing = isSchema(value) ? owned.get(value) : undefined;
  if (existing) {
    retain(existing);
    return value;
  }
  const schema = snapshot(value);
  if (isSchema(schema)) {
    const key = canonical(schema);
    let entry = prepared.get(key) ?? live.get(key)?.deref();
    if (!entry) {
      entry = { key, schema };
      const reference = new WeakRef(entry);
      live.set(key, reference);
      collected.register(entry, { key, reference });
    }
    retain(entry);
    owned.set(schema, entry);
  }
  return schema;
}

function throwCompilationFailure(error: unknown): never {
  if (!(error instanceof Error)) throw error;
  // Keep the cached diagnostic private. Each caller gets its own error,
  // including Ajv's missingRef/missingSchema fields and native error type.
  const copy = structuredClone(error);
  Object.setPrototypeOf(copy, Object.getPrototypeOf(error));
  Object.assign(copy, structuredClone({ ...error }));
  throw copy;
}

function message(error: ErrorObject): string {
  const location = error.instancePath ? " at " + error.instancePath : "";
  if (error.keyword === "required")
    return `Missing field: ${error.params.missingProperty}${location}`;
  if (error.keyword === "additionalProperties")
    return `Unexpected field: ${error.params.additionalProperty}${location}`;
  const field = error.instancePath.replace(/^\//u, "").replaceAll("/", ".");
  return `${field || "Input"} ${error.message}`;
}

/** Check a value against an owned schema snapshot; throws InputError naming the first problem. */
export function checkInput(schema: Value, value: Value): void {
  if (!isSchema(schema))
    throw new TypeError("An input schema must be a JSON Schema object");
  const admitted = ownInputSchema(schema) as InputSchema;
  const entry = owned.get(admitted)!;
  let compilation = entry.compilation;
  if (!compilation) {
    try {
      // Each complete document has its own registry so $id and local references
      // cannot collide with, or resolve against, another document's definitions.
      // Unknown keywords are ignored and formats remain annotations, as in
      // JSON Schema 2020-12, so schemas from other standards can be adopted.
      const ajv = new Ajv2020({
        allErrors: false,
        strictSchema: false,
        validateFormats: false,
      });
      const validate = ajv.compile(entry.schema);
      if ("$async" in validate && validate.$async === true)
        throw new TypeError("Asynchronous input schemas are not supported");
      compilation = { kind: "ready", validate };
    } catch (error) {
      // With fixed options and document-local references, compilation failure
      // is independent of input values. A schema mutation selects a new entry.
      compilation = { kind: "failed", error };
    }
    entry.compilation = compilation;
  }
  if (compilation.kind === "failed") throwCompilationFailure(compilation.error);
  const { validate } = compilation;
  if (!validate(value)) throw new InputError(message(validate.errors![0]!));
}
