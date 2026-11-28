# @gooi/sequence

Save a composition as data, configure it independently, and use it as a step in
another composition. The package interprets a finite sequence of artifact
operations using the public kernel and exchange APIs.

Definitions own their implementation choices. Configured uses own their settings
and exposed dependency choices. Changing a use creates a new artifact without
changing its shared definition.

## Try it

From the workspace root:

```sh
bun run --cwd core/sequence example
bun run --cwd core/sequence typecheck
bun run --cwd core/sequence test
```

The example loads [acknowledgement.json](examples/acknowledgement.json) from disk.
It runs two recipients against one definition, substitutes a formatter, and runs
the configured composition as a step in another composition. The interpreter
receives installed code only through the host resolver. The reload test runs the
example in a fresh process.

[definition.ts](examples/definition.ts) shows how that saved data was authored.
After deliberately changing the example or its installed native module, regenerate
the saved bundle with `bun core/sequence/examples/acknowledgement.ts --save`.

## The saved boundary

```ts
import { artifact } from "@gooi/kernel/evidence";
import { invoke } from "@gooi/exchange";
import {
  sequence,
  configure,
  reference,
  request,
  createInterpreter,
  readInput,
  readStep,
  readSetting,
  object,
} from "@gooi/sequence";

const definition = sequence({
  operation: { input: requestContract, output: acknowledgementContract },
  settingsSchema: {
    type: "object",
    properties: { recipient: { type: "string", minLength: 1 } },
    required: ["recipient"],
    additionalProperties: false,
  },
  requires: {
    formatter: {
      input: formatterInputContract,
      output: acknowledgementContract,
    },
  },
  steps: [
    { id: "normalize", target: { ref: normalizeRef }, input: readInput() },
    {
      id: "prepare",
      target: { requirement: "formatter" },
      input: object({
        request: readStep("normalize"),
        recipient: readSetting("recipient"),
      }),
    },
  ],
});

const dispatch = configure({
  definition: reference(definition),
  settings: { recipient: "dispatch" },
  bindings: { formatter: standardFormatterRef },
});
const maintenance = configure({
  ...dispatch.value,
  settings: { recipient: "maintenance" },
});

const result = await invoke(
  createInterpreter(resolver),
  request(
    maintenance.value,
    artifact(requestContract, { description: "Repair the lobby light" }),
  ),
);
// result.artifact is a receipt; its value.output is the domain output on completion.
```

Contract and implementation references in this excerpt are supplied by the host;
the complete runnable example defines them explicitly.

| Artifact contract (version 1)  | Meaning                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `urn:gooi:sequence:definition` | Public operation, settings schema, requirements, ordered steps                     |
| `urn:gooi:sequence:use`        | Exact definition reference, explicit settings, exact requirement bindings          |
| `urn:gooi:sequence:native`     | Public operation, installed build digest, exported entry name                      |
| `urn:gooi:sequence:request`    | Configured use and exact domain input artifact                                     |
| `urn:gooi:sequence:receipt`    | Configuration, resolved artifacts, attempted calls, final output or stopping issue |

`sequence`, `configure`, and `native` construct and admit these documents.
`readSequence`, `readUse`, and `readNative` admit decoded artifacts. They reject
unknown fields, unsupported versions, malformed references, duplicate step IDs,
undeclared requirements, and forward or self reads. They return detached, deeply
frozen values. Semantic JSON Schema compilation and dependency resolution happen
during preparation.

Every reference is `{ contract, digest }`, using the kernel's artifact identity.
A step target is either `{ ref }`, fixed by the definition's author, or
`{ requirement: name }`, selected by the configured use. Both can resolve to a
native manifest or a configured sequence with the required operation signature.
Bare sequence definitions are not callable: configuration must be explicit.

Settings and requirement bindings are separate. Settings contain JSON data;
bindings select behavior. Inputs belong to individual invocations. No credentials,
host resources, execution state, or functions are implicitly serialized.

## Version 1 execution semantics

1. Snapshot the request. Resolve and verify every referenced artifact by contract
   and digest. Validate all settings and exact binding names, dependency signatures,
   installed implementations, and nested configurations before running code.
2. Require the original input contract to match the sequence signature. Require
   the last step's declared output contract to match the sequence output contract.
3. Evaluate each step's binding in declared order. Construct its input artifact
   under the selected target's input contract. Validate the native input schema,
   when provided, before calling its code. There is no automatic structural
   compatibility inference between domain contracts.
4. Invoke native code through exchange and admit its result. **Every returned
   claim must pass** before continuing. A failed or unknown claim stops execution,
   including a claim disconnected from any evidence trace.
5. Stop on binding errors, thrown errors, malformed results, or a stopped nested
   sequence. Retain previous results and identify the attempted step. No retries,
   rollback, parallel effects, loops, or branches occur.
6. On completion, expose the final step's artifact as the domain output. On a
   stop, expose no final domain output; intermediate results remain inspectable.

Limits are 128 expanded step occurrences and eight sequence levels, counting the
outer sequence as level one. Preparation also limits the total steps in resolved
definitions, including configurations of unused declared requirements. Repeated
uses count at each execution position. Excessive expansion is rejected before
code runs. Kernel value limits apply to all artifacts and evidence.

Settings use JSON Schema 2020-12. Defaults are annotations and are never inserted;
an authoring client must materialize chosen defaults into a use. Validation does
not coerce values, remove properties, load remote schemas, or interpret formats as
assertions. Unknown schema keywords are annotations. Each schema has its own
reference scope, so independent definitions may reuse a `$id`.

## Binding language

| Helper                  | Saved meaning                                 |
| ----------------------- | --------------------------------------------- |
| `literal(value)`        | A JSON constant, including arrays and null    |
| `readInput(...path)`    | Read the original domain input's value        |
| `readSetting(...path)`  | Read this use's settings                      |
| `readStep(id, ...path)` | Read an earlier completed step's output value |
| `object(fields)`        | Construct an object from named child bindings |

Paths are arrays of literal member names, not executable strings or JSON Pointer
syntax. No path means the whole value. Array indices must be canonical decimal
strings, such as `"0"`; array `length` and inherited properties are unavailable.
A present null is a value; a missing member is an error. Object construction
preserves literal keys, including `__proto__`. The language has no coercions,
arithmetic, string interpolation, or computed array construction. Contribute an
operation when a transformation requires code.

## Receipts and evidence

`createInterpreter(resolver)` is an ordinary exchange `Implementation` with the
request/receipt signature. Its completion claim pins the entire configured
request and receipt. Changing settings or dependencies changes the request's
identity even when the domain input is unchanged.

The receipt contains:

- The exact use and domain input.
- Every resolved definition and target manifest. This inventory lives on the
  outer receipt; nested receipts share it and have an empty `resolved` array.
- Each attempted step's stable ID, exact target reference, and evaluated input.
- The complete admitted native result, with all claims and witnesses, or a
  nested sequence's complete execution record.
- A `completed` or `stopped` status, an issue with phase/code/step, and the final
  output only when completed.

The claim asserts completion under this language's rules. It does not independently
prove native claims or establish evidence coverage for an application's policy.
Domain observations can be inspected separately using the kernel. No connected
trace replaces or filters the retained step results.

Failed claims yield a failed completion verdict. Unknown claims yield unknown
unless a returned claim also failed. Invocation exceptions and rejected result
evidence yield unknown: code may have performed an effect before losing its reply.
Preparation and binding refusals yield failed completion. Nested stops preserve
the child's verdict. Business rejection can be a valid domain output with passing
claims; version 1 does not branch on that output.

Malformed requests reject before a receipt is produced. Ordinary preparation and
execution stops return receipts. If the aggregate record exceeds kernel limits,
`ReceiptError` exposes the frozen in-process `receipt` and the admission error as
`cause`; it does not discard the record or rerun any step. A single malformed or
oversized native result is not admitted as evidence. This runtime is in-process:
it provides no durable crash recovery, timeouts, effect transaction, idempotency,
or sandbox for native code.

## Host responsibilities

`resolver.artifact(ref)` loads decoded data from an explicit store. The interpreter
checks its identity and contract. Storage is replaceable because the references
are ordinary data.

`resolver.native(manifest)` selects authorized code for the exact installed build
and entry. The interpreter captures its signature, schema, and method before
execution and checks the signature against the manifest. **The host must verify
that the code really belongs to the declared build.** A manifest hash is not
executable-code authentication, nor can it freeze closure state or external data.
Resolver methods perform lookup/preparation; business effects belong in `run`.

The example's host fingerprints its installed native module source. A production
host should identify the full deployed build and its dependencies. A different
editor or host can produce and interpret these same artifacts without using the
example's authoring code.
