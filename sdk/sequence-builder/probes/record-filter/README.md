# Record filter experiment

Can the existing builder compile the same equality expression against either a SQLite table or a saved SQL view, through an intermediate contract that the host has never heard of?

The filter selects whole rows by exact text equality in input order. The schema publisher reports SQLite column names and declared types. The probe supports columns declared TEXT and uses SQLite's default binary collation. The saved filter expression carries a field name and text literal. A binding pins that expression and one published schema. The checker validates the binding at build time. Execution consumes a batch pinned to the checked schema.

## Acceptance rules

1. Use the public artifact store, builder, and sequence interpreter. Give the builder the endpoints and a collection of candidate manifests. Handing it the stage order or changing the host to recognize either source disqualifies the result.
2. Use the same saved expression on a table and a saved query that actually omits some rows. Compare every returned row, including order, against a separately executed SQLite WHERE query. Change the field, literal, and stored rows across cases. A matching receipt status alone earns no credit.
3. Make the compiler and its consumer speak different versions with different payloads. Removing the adapter must make the build fail. Restoring it must make the same request work regardless of manifest order.
4. A missing column or a column with the wrong declared type must be rejected while building. Feeding an already-built use a batch pinned to a different schema must stop execution without a selection.
5. In a disposable copy, invert the runtime equality operator and rerun the unchanged acceptance tests. The row comparison must fail. If the mutant survives, the experiment is inconclusive.

Run the experiment and the mutation checks from the workspace root.

```sh
bun test contributions/sequence-builder/probes/record-filter
bun contributions/sequence-builder/probes/record-filter/mutations.ts
```

The mutation runner first runs an unmodified copy, then changes one line per trial. It checks the test failure for the intended assertion. It exercises reversed equality, a disabled field-type check, a disabled schema-pin check, and a router that ignores contract versions.

## A counterexample

The probe also changes the source column's SQLite collation from BINARY to NOCASE. The published schema, checked filter, and execution status stay identical. GOOI's filter returns IDs 1, 3, and 6. SQLite additionally returns ID 4, whose condition is uppercase WORN. The schema publisher omitted a fact that affects the meaning of equality. The test preserves this disagreement so that a passing suite cannot be cited as evidence of arbitrary SQLite predicate compatibility.

## Held-out claim

This is a single-author experiment. Both sources use the same SQLite schema publisher. A test of independent interoperability requires freezing the wire format and semantics, handing only that specification to a new implementer, and exercising their contribution with previously unseen inputs. Record every clarification, shared private helper, special adapter, and host edit. A change to the published meaning starts a new trial. A fixture-specific bridge disqualifies a claim that the independent implementations interoperated directly.
