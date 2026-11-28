import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptRequest } from "@gooi/attempts/run";
import {
  AuthoringConflict,
  EXAMPLE_CHECK,
  EXAMPLE_VERDICT,
  OUTPUT_COMPARISON,
  STRUCTURAL_CHANGES,
  inspectRequest,
  readApp,
  publishedResult,
  RELEASE,
} from "@gooi/authoring";
import { openSqliteAuthoring } from "@gooi/authoring/sqlite";
import { edge, invoke } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import type { Contract } from "@gooi/kernel/types";
import { digest, snapshot } from "@gooi/kernel/value";

const text = { id: "urn:test:text", version: 1 };
const executor = { build: digest("echo"), entry: "echo" };
const resolve = createResolveExecutable(
  createInstalledCatalog([
    {
      ref: executor,
      implementation: edge(
        {
          operation: { input: text, output: text },
          claim: text,
          scope: "Echo the input",
        },
        (input) => input.value,
      ),
    },
  ]),
);

test("authoring saves, previews and publishes v1 artifacts", async () => {
  const studio = openSqliteAuthoring(":memory:");
  try {
    const input = await studio.put(artifact(text, "first"));
    const request = await studio.put(attemptRequest({ executor, input }));
    const source = { entries: { echo: { request } } };
    const draft = await studio.save("app", null, source);
    expect(await inspectRequest(studio.get, request)).toEqual({
      executor,
      input,
      value: "first",
    });
    const review = await studio.preview("app", resolve);
    expect(await studio.save("app", draft, source)).toEqual(draft);
    const release = await studio.publish("app", review.ref);
    expect(
      [draft, review.ref, release].map((ref) => ref.contract.version),
    ).toEqual([1, 1, 1]);
    expect(await publishedResult(studio.get, release, "echo")).toEqual(input);
    expect(await studio.publishedSource(release)).toEqual(source);
    expect(await studio.publish("app", review.ref)).toEqual(release);
    await expect(
      publishedResult(studio.get, release, "toString"),
    ).rejects.toThrow("Unknown published entry");
    const unsupported = await studio.put(
      artifact(
        { ...RELEASE, version: RELEASE.version + 1 },
        (await studio.get(release)).value,
      ),
    );
    await expect(
      publishedResult(studio.get, unsupported, "echo"),
    ).rejects.toThrow("Expected " + RELEASE.id);
    await expect(studio.publishedSource(unsupported)).rejects.toThrow(
      "Expected " + RELEASE.id,
    );
  } finally {
    studio.close();
  }
});

test("implicit defaults preserve exact verdicts and literal structural change paths", async () => {
  const studio = openSqliteAuthoring(":memory:");
  try {
    const before = await studio.put(
      artifact(text, { "a.b": { "/": [1, 2], "": false } }),
    );
    const after = await studio.put(
      artifact(text, { "a.b": { "/": [2, 1], added: null } }),
    );
    const initial = {
      request: await studio.put(attemptRequest({ executor, input: before })),
    };
    const draft = await studio.save("app", null, {
      entries: { "a.b": initial },
    });
    const baseline = await studio.preview("app", resolve);
    expect(baseline.report.changes).toEqual([
      { path: ["entries", "a.b"], after: snapshot(initial) },
    ]);
    await studio.publish("app", baseline.ref);

    const request = await studio.put(
      attemptRequest({ executor, input: after }),
    );
    await studio.save("app", draft, {
      entries: {
        "a.b": {
          request,
          examples: {
            observed: { input: after },
            mismatch: { input: after, expect: before },
          },
        },
      },
    });
    const next = await studio.preview("app", resolve);
    const entry = next.report.entries["a.b"];
    expect(entry.changes).toEqual([
      { path: ["value", "a.b", ""], before: false },
      { path: ["value", "a.b", "/"], before: [1, 2], after: [2, 1] },
      { path: ["value", "a.b", "added"], after: null },
    ]);
    expect(
      (await studio.get(entry.examples.observed.check!.output!)).value,
    ).toEqual({ passed: true });
    expect(
      (await studio.get(entry.examples.mismatch.check!.output!)).value,
    ).toEqual({ passed: false });
    expect(next.report.publishable).toBe(false);
  } finally {
    studio.close();
  }
});

test("missing request or example pins leave the saved draft intact", async () => {
  const studio = openSqliteAuthoring(":memory:");
  try {
    const input = await studio.put(artifact(text, "first"));
    const request = await studio.put(attemptRequest({ executor, input }));
    const source = { entries: { echo: { request } } };
    const draft = await studio.save("app", null, source);
    const absent = { ...input, digest: digest("absent") };
    for (const entry of [
      { request: { ...request, digest: absent.digest } },
      {
        request: await studio.put(attemptRequest({ executor, input: absent })),
      },
      { request, examples: { sample: { input: absent } } },
      { request, examples: { sample: { input, expect: absent } } },
    ]) {
      await expect(
        studio.save("app", draft, { entries: { echo: entry } }),
      ).rejects.toThrow();
    }
    expect(await studio.read("app")).toMatchObject({
      draft,
      source,
      review: null,
      published: null,
    });
  } finally {
    studio.close();
  }
});

test("a second writer invalidates an in-flight operation review and a stale save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gooi-operations-test-"));
  const file = join(dir, "workspace.sqlite");
  const first = openSqliteAuthoring(file);
  const second = openSqliteAuthoring(file);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    const input = await first.put(artifact(text, "one"));
    const request = await first.put(attemptRequest({ executor, input }));
    const source = { entries: { one: { request } } };
    const draft = await first.save("app", null, source);
    const initial = await first.preview("app", resolve);
    const release = await first.publish("app", initial.ref);
    const pending = first.preview("app", async (ref) => {
      started.resolve();
      await resume.promise;
      return resolve(ref);
    });
    await started.promise;
    const next = await second.save("app", draft, {
      entries: { two: { request } },
    });
    resume.resolve();
    await expect(pending).rejects.toBeInstanceOf(AuthoringConflict);
    await expect(first.save("app", draft, source)).rejects.toBeInstanceOf(
      AuthoringConflict,
    );
    await expect(first.publish("app", initial.ref)).rejects.toBeInstanceOf(
      AuthoringConflict,
    );
    expect(await first.read("app")).toMatchObject({
      draft: next,
      published: release,
      review: null,
    });
  } finally {
    resume.resolve();
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review operations fail closed and leave other entries and the published baseline available", async () => {
  const studio = openSqliteAuthoring(":memory:");
  try {
    const actual = await studio.put(artifact(text, "abc"));
    const request = await studio.put(
      attemptRequest({ executor, input: actual }),
    );
    const first = await studio.save("app", null, {
      entries: { keep: { request } },
    });
    const review = await studio.preview("app", resolve);
    const baseline = await studio.publish("app", review.ref);

    const makePin = (entry: string) => ({ entry, build: digest(entry) });
    const check = (entry: string, output: Contract = EXAMPLE_VERDICT) => {
      const implementation = edge(
        {
          operation: { input: EXAMPLE_CHECK, output },
          claim: output,
          scope: "Report an example verdict",
        },
        () =>
          entry === "invalid"
            ? { passed: "yes" }
            : { passed: entry !== "false" },
      );
      return { ref: makePin(entry), implementation };
    };
    const refused = check("refused");
    const throwing = makePin("compare");
    const malformed = makePin("malformed");
    const installed = createResolveExecutable(
      createInstalledCatalog([
        await resolve(executor),
        check("false"),
        check("invalid"),
        check("wrong-contract", text),
        {
          ref: refused.ref,
          implementation: {
            ...refused.implementation,
            async run(input) {
              const result = await invoke(refused.implementation, input);
              return {
                ...result,
                claims: result.claims.map((claim) => ({
                  ...claim,
                  verdict: "unknown",
                })),
              };
            },
          },
        },
        {
          ref: malformed,
          implementation: edge(
            {
              operation: {
                input: OUTPUT_COMPARISON,
                output: STRUCTURAL_CHANGES,
              },
              claim: STRUCTURAL_CHANGES,
              scope: "Report changes with an invalid path",
            },
            () => [{ path: "value", after: true }],
          ),
        },
        {
          ref: throwing,
          implementation: edge(
            {
              operation: { input: OUTPUT_COMPARISON, output: text },
              claim: text,
              scope: "Unsuccessful comparison",
            },
            () => {
              throw Error("Comparison failed");
            },
          ),
        },
      ]),
    );
    // A matching expectation and a computable structural diff cannot substitute for a selected operation.
    const examples = Object.fromEntries(
      ["false", "invalid", "wrong-contract", "refused", "missing"].map(
        (entry) => [
          entry,
          { input: actual, expect: actual, check: makePin(entry) },
        ],
      ),
    );
    await studio.save("app", first, {
      entries: {
        keep: { request },
        checks: { request, examples },
        diff: { request, compare: throwing },
      },
    });
    const next = await studio.preview("app", installed);
    const samples = next.report.entries.checks.examples;
    expect(next.report.entries.keep.ready).toBe(true);
    expect(next.report.publishable).toBe(false);
    expect(Object.values(samples).every((e) => !e.passed)).toBe(true);
    expect((await studio.get(samples.false.check!.output!)).value).toEqual({
      passed: false,
    });
    expect(samples.invalid.check!.diagnostic?.name).toBe(
      "InvalidExampleVerdict",
    );
    expect(samples["wrong-contract"].check!.diagnostic?.name).toBe(
      "InvalidExampleVerdict",
    );
    expect(samples.refused.check!.diagnostic?.name).toBe("ClaimFailure");
    expect(samples.missing.check!.diagnostic?.message).toContain("unavailable");
    expect(next.report.entries.diff).toMatchObject({
      ready: false,
      changes: [],
      comparison: {
        output: null,
        diagnostic: { message: "Comparison failed" },
      },
    });
    await expect(studio.publish("app", next.ref)).rejects.toThrow("review");
    expect((await studio.read("app")).published).toEqual(baseline);
    await studio.save("app", next.report.draft, {
      entries: { keep: { request } },
      compare: malformed,
    });
    const broken = await studio.preview("app", installed);
    expect(broken.report.entries.keep.ready).toBe(true);
    expect(broken.report.comparison.diagnostic?.name).toBe(
      "InvalidStructuralChanges",
    );
    expect(broken.report.publishable).toBe(false);
    await expect(studio.publish("app", broken.ref)).rejects.toThrow("review");
    expect(() =>
      readApp({ entries: { bad: { request, compare: "latest" } } }),
    ).toThrow();
    expect(() =>
      readApp({
        entries: {
          bad: {
            request,
            examples: {
              sample: { input: actual, check: { entry: "missing-build" } },
            },
          },
        },
      }),
    ).toThrow();
  } finally {
    studio.close();
  }
});
