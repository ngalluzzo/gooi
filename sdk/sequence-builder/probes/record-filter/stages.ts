import {
  readArtifactRef,
  type GetArtifact,
  type PutArtifact,
} from "@gooi/artifacts";
import { edge, type Implementation } from "@gooi/exchange";
import { canonical } from "@gooi/kernel/value";
import type { Artifact, Contract, Value } from "@gooi/kernel/types";
import {
  USE,
  configure,
  native,
  object,
  readInput,
  readSetting,
  sequence,
} from "@gooi/sequence";
import { localExecutable } from "../../installation";

const contract = (name: string, version = 1): Contract => ({
  id: "urn:probe:filter:" + name,
  version,
});
export const SCHEMA = contract("record-schema");
export const EQUALITY = contract("equality");
export const BINDING = contract("binding");
export const ROWS = contract("row-batch");
export const SELECTION = contract("selection");
const CHECKED_V1 = contract("checked", 1);
const CHECKED_V2 = contract("checked", 2);
const APPLY = contract("apply");

function record(value: Value | undefined): Readonly<Record<string, Value>> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Readonly<Record<string, Value>>;
}

function stage(
  entry: string,
  input: Contract,
  output: Contract,
  apply: (input: Artifact) => unknown,
) {
  const implementation: Implementation = edge(
    {
      operation: { input, output },
      claim: contract(entry),
      scope: "Completed " + entry,
    },
    apply,
  );
  return localExecutable(entry, implementation, new URL(import.meta.url));
}

export async function makeStages(get: GetArtifact, put: PutArtifact) {
  const checker = await stage(
    "check",
    BINDING,
    CHECKED_V1,
    async ({ value }) => {
      const binding = record(value);
      const schemaRef = readArtifactRef(binding.schema);
      const [schema, expression] = await Promise.all([
        get(schemaRef),
        get(binding.expression),
      ]);
      if (
        canonical(schema.contract) !== canonical(SCHEMA) ||
        canonical(expression.contract) !== canonical(EQUALITY)
      )
        throw new Error("Expected a record schema and an equality expression");
      const { field, literal } = record(expression.value);
      if (typeof field !== "string" || typeof literal !== "string")
        throw new Error("Expected a field and text literal");
      const columns = record(schema.value).columns;
      if (!Array.isArray(columns))
        throw new Error("Expected column declarations");
      const column = columns
        .map(record)
        .find((column) => column.name === field);
      if (!column) throw new Error("Missing column: " + field);
      if (column.type !== "TEXT")
        throw new Error("Text equality requires a TEXT column: " + field);
      return { schema: schemaRef, field, literal };
    },
  );

  const adapter = await stage(
    "upgrade",
    CHECKED_V1,
    CHECKED_V2,
    ({ value }) => {
      const { schema, field, literal } = record(value);
      return { schema, comparison: { column: field, text: literal } };
    },
  );

  const select = await stage("select", APPLY, SELECTION, ({ value }) => {
    const input = record(value);
    const batch = record(input.batch);
    const filter = record(input.filter);
    if (
      canonical(readArtifactRef(batch.schema)) !==
      canonical(readArtifactRef(filter.schema))
    )
      throw new Error("Batch schema differs from checked schema");
    const { column, text } = record(filter.comparison);
    if (
      typeof column !== "string" ||
      typeof text !== "string" ||
      !Array.isArray(batch.rows)
    )
      throw new Error("Expected a text comparison and a row batch");
    return batch.rows.filter((row) => record(row)[column] === text);
  });
  const runtimeRef = await put(
    native({ ...select.ref, operation: select.implementation.operation }),
  );
  const emit = await stage("emit", CHECKED_V2, USE, async ({ value }) => {
    const definition = sequence({
      operation: { input: ROWS, output: SELECTION },
      settingsSchema: true,
      requires: {},
      steps: [
        {
          id: "select",
          target: { ref: runtimeRef },
          input: object({ batch: readInput(), filter: readSetting("filter") }),
        },
      ],
    });
    return configure({
      definition: await put(definition),
      settings: { filter: value },
      bindings: {},
    }).value;
  });
  return { compilers: [emit, adapter, checker], runtime: select, adapter };
}
