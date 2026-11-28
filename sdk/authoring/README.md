# @gooi/authoring

Start with an empty app, select an installed operation, save its request, and publish the exact artifact produced during review. Providers own the request schema, execution, diagnostics and output contract. The app owns named requests and retained examples.

## Author an operation

```ts
import { inspectRequest, publishedResult } from "@gooi/authoring";
import { openSqliteAuthoring } from "@gooi/authoring/sqlite";
import { openDiscovery } from "@gooi/use-discovery";

const studio = openSqliteAuthoring(filename);
try {
  const catalog = await openDiscovery(deploymentDirectory, studio);
  const { draft, source } = await studio.read(appName);
  const operation = await choose(catalog.operations);
  const value = await edit(operation.inputSchema, catalog.definitions);
  const request = await catalog.request(operation.ref, value);
  await studio.save(appName, draft, {
    ...source,
    entries: { ...source.entries, [entryName]: { request } },
  });
  const review = await studio.preview(appName, catalog.resolveExecutable);
  const entry = review.report.entries[entryName];
  if (review.report.publishable) {
    const release = await studio.publish(appName, review.ref);
    const result = await studio.get(await publishedResult(studio.get, release, entryName));
  } else {
    showReview(entry);
  }
} finally {
  studio.close();
}
```

Here `choose`, `edit`, and `showReview` are the caller's controls. The browser discovers provider-defined editing workflows through ordinary editor operations. [Authoring client](../../clients/connection-editor/README.md) The catalog exposes each executable's build and entry, input and output contracts, and declared JSON Schema when present. A provider can advertise named artifacts for selection in the editor. The editor supplies the value in the provider's own format. To reopen a saved form, call `inspectRequest(studio.get, request)` for the executor, input ref and original value. Editing the value or selecting a different build produces a new request pin.

## Review and replay

An editor can call `studio.observe(request, resolve)` to try a pinned request before saving. It returns the journaled observation and leaves the draft, review, and published heads in place.

`studio.inspect(app, entries, resolve)` runs the supplied entries through the same example checks and output comparisons as a saved draft review. It returns the published base and the entry reports without advancing any app heads. Clients can show the actual checker verdict before saving.

A draft can retain named artifact pins in `attachments`. Save and publish verify each attachment, and the release pins the complete draft. Clients and providers own the attachments’ contents.

Drafts, reviews, and releases use v1 contracts. `save` checks that request and example pins exist. Save can retain unfinished input. Preview invokes the pinned executable through the attempt journal, including its schema validation and claims. Pass a resolver for disposable resources when reviewing effectful operations. The SQLite workspace uses the catalog's resolver directly for pure operations. A missing build or a provider refusal appears on the entry as a diagnostic. Independent entries can still be reviewed.

An entry may have `examples: { [name]: { input, expect } }`. Both values are artifact refs. Each example runs its saved input through the candidate executable. Omitting `expect` records the observation. With the default check, a mismatched expectation blocks publication. The primary request and an example with that same request share an observation. The report includes the attempt IDs, exact output refs, and changes from the published output at literal document paths. Retain an observed output ref as an expectation to check future edits.

A release records the reviewed draft and its output refs. Publication advances the app name to the reviewed results after checking the draft and published baseline. It reads stored artifacts without invoking providers again. Opening a newer catalog leaves saved requests pinned to their original inputs and executable builds. `publishedResult(get, release, name)` reads a release entry's ref without opening an installation.

## Pin a checker or comparison operation

Add `@gooi/review-defaults` to the deployment’s direct dependencies to list `exact-match` and `structural-diff` in `catalog.operations`. Choose by provider and entry or by the contracts shown below. Save the discovered `ref` on `example.check`, `entry.compare`, or the app’s top-level `compare` for a draft comparison. Each ref pins the build and entry.

Omitting a pin runs the corresponding operation from the provider packaged with `@gooi/authoring`. An explicit pin always resolves through the deployment. Preview records the exact executable used in either case.

```ts
import { EXAMPLE_CHECK, EXAMPLE_VERDICT, OUTPUT_COMPARISON } from "@gooi/authoring";
import { canonical } from "@gooi/kernel/value";

const checker = await choose(catalog.operations.filter(op =>
  canonical(op.operation) === canonical({ input: EXAMPLE_CHECK, output: EXAMPLE_VERDICT })
));
const comparator = await choose(catalog.operations.filter(op =>
  canonical(op.operation.input) === canonical(OUTPUT_COMPARISON)
));
const entry = {
  request,
  compare: comparator.ref,
  examples: { retained: { input, expect: expected, check: checker.ref } },
};
await studio.save(appName, draft, { ...source, entries: { ...source.entries, [entryName]: entry } });
const { report } = await studio.preview(appName, catalog.resolveExecutable);
const reviewed = report.entries[entryName];
if (reviewed.comparison?.output) {
  showReport(await studio.get(reviewed.comparison.output));
}
```

The contracts below are exported by `@gooi/authoring`. Providers register ordinary operations through their existing install hooks. A provider can use the host’s artifact reader to inspect any pinned operand.

| Use | Input contract and value | Output |
| --- | --- | --- |
| Check an example | `EXAMPLE_CHECK` takes `{ input, expect, output, diagnostic }`. The first three fields are artifact refs. An omitted expectation becomes `null`. A failed invocation or refused claim supplies a diagnostic and a null output. | `EXAMPLE_VERDICT` with a boolean `passed` field. A provider may include its reasons or other evidence in the same artifact. |
| Compare entry outputs | `OUTPUT_COMPARISON` takes `{ before, after }`. These are the published and candidate output refs. The first publication uses `before: null`. | Any provider-defined report artifact. Read its ref from `entry.comparison.output`. |
| Compare app drafts | `OUTPUT_COMPARISON` takes the published and candidate draft refs. The first baseline is an empty draft with `{ entries: {} }`. | Read the report from the top-level `report.comparison.output`. |

Each preview records the checker and comparator requests, attempt IDs, output refs and diagnostics. The example’s `passed` field records the verdict and `example.check.output` identifies its evidence. A checker can verify an expected invocation diagnostic. An example whose attempt failed during preparation still fails, and the entry’s primary request must produce an accepted output.

A false verdict, unavailable pin, malformed verdict or structural report, or failed review operation blocks publication. A `STRUCTURAL_CHANGES` report contains a list of `{ path, before?, after? }` changes. Entry paths address the full output artifact. Top-level `report.changes` shows changes within the editable draft value, with paths starting at its fields. Arrays are compared as whole values. Other comparison contracts retain their report artifact and leave the inline change list empty. Publication consumes the stored review without replaying its operations.

## Storage

To supply another backend, call `createAuthoring({ get, put, heads, beginAttempt, appendAttemptEvent })` with artifact storage, an app-head store with atomic compare-and-swap, and the existing attempt journal capabilities.
