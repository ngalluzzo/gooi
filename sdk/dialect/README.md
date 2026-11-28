# @gooi/dialect

Each package under `dialects/` owns one vocabulary and its typed reader. An operation that connects two dialects lives under `operations/`, imports both public contracts, and owns its installation entry.

```ts
import { dialect, operation } from "@gooi/dialect";
import { readVegaLiteV5 } from "./readers.js";
import { rowRequirements, analyzeChartInputs } from "./rows.js";

export const vegaLite = dialect({
  id: "https://vega.github.io/schema/vega-lite/v5.json",
  read: readVegaLiteV5,
});

export const chartInputs = operation(
  { id: "chart-inputs", from: vegaLite, to: rowRequirements },
  analyzeChartInputs,
);

const requirements = chartInputs(vegaLite.read(document));
```

Here the dialect author supplies the native reader, the analysis, and its result contract. A reader receives `unknown`, returns a native value, and throws on invalid input. Calling the reader explicitly selects the dialect even when a document omits `$schema`. A dialect's `contract` is its exact kernel identity. The GOOI contract version defaults to 1. Set `version` when changing the contract at the same ID.

The input reader determines the callback parameter type. The output contract constrains its return type. A synchronous function stays synchronous. An asynchronous reader or callback returns a promise at its own call site. An ordinary result contract can be a plain `{ contract: { id, version }, read }` satisfying `TypedContract<T>`. It can live in a package owned by the consumer.

## Calling and installing an operation

A direct call takes an already-read native value and returns the author's result. A failed dialect reader throws `DialectReadError` with the contract and original cause. The operation propagates errors from the author, such as an analysis that supports only unit charts. Use `await chartInputs.runValue(raw)` to test the stored-value boundary as well.

For discovery, give the provider package a `./gooi-install` export pointing to a module like this:

```ts
import { contribute } from "@gooi/dialect/install";
import { chartInputs } from "./analysis.js";
import { buildDigest } from "./build-id.js";

export const contribution = contribute(buildDigest, chartInputs);
```

Supply the SHA-256 digest of the executable build, covering the implementation, its readers, and their dependencies. The operation ID names an entry within that build. A provider can pass several operations to `contribute`. Installing the provider as a direct deployment dependency makes each operation a ready stage in the existing discovery API. Discovery and binding use the declared signatures. Execution calls the reader and the operation.

At execution the kernel checks the input artifact's contract. The adapter reads its stored value, runs the callback, encodes the result, and checks the encoded value with the output reader before publishing it. The current kernel stores portable data values. If a native result needs a different stored representation, supply `write` on its dialect. For example, a reader can produce a JavaScript `bigint` from decimal text and its writer can return `n.toString()`. Direct calls still use `bigint`.
