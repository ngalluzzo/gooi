import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  EXAMPLE_CHECK,
  EXAMPLE_VERDICT,
  OUTPUT_COMPARISON,
  STRUCTURAL_CHANGES,
  inspectRequest,
  publishedResult,
} from "@gooi/authoring";
import { openSqliteAuthoring } from "@gooi/authoring/sqlite";
import { artifact } from "@gooi/kernel/evidence";
import { canonical, digest, snapshot } from "@gooi/kernel/value";
import { reference } from "@gooi/sequence";
import { openDiscovery } from "@gooi/use-discovery";
import type { ArtifactRef } from "@gooi/artifacts";

// Frozen operands and projection evaluator from the row-link and authored-projection trials.
const fixtures = join(import.meta.dir, "fixtures");

async function deployment(
  dir: string,
  modules: Record<string, string | null>,
  gooi?: { resourceCatalog: string },
) {
  const packages = join(dir, "node_modules");
  await mkdir(packages, { recursive: true });
  // Resolve the same workspace packages that a packed provider declares as dependencies.
  for (const dependency of ["@gooi", "ajv"])
    await symlink(
      resolve(import.meta.dir, "../node_modules", dependency),
      join(packages, dependency),
      "dir",
    );
  for (const [name, entry] of Object.entries(modules)) {
    if (entry === null) continue; // already installed through the workspace dependencies
    const pkg = join(packages, name);
    await mkdir(pkg, { recursive: true });
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({ exports: { "./gooi-install": "./install.mjs" } }),
    );
    await writeFile(join(pkg, "install.mjs"), entry);
  }
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      gooi,
      dependencies: Object.fromEntries(
        Object.keys(modules).map((name) => [name, "*"]),
      ),
    }),
  );
}

test("catalog discovery and replay do not initialize sequence stages or resources", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-catalog-"));
  const studio = openSqliteAuthoring(":memory:");
  try {
    const fixture = JSON.stringify(
      new URL("./provider.ts", import.meta.url).href,
    );
    await deployment(
      dir,
      {
        echo: `import { provider } from ${fixture};
        export const contribution = {
          runtime: provider(1).runtime,
          compilers: () => provider(2).runtime().slice(1),
          stages() { throw Error("unexpected sequence stages"); },
          resourceStages() { throw Error("unexpected resource stages"); },
          resourceCatalog() { throw Error("unexpected resource catalog"); }
        };`,
      },
      { resourceCatalog: "echo" },
    );
    let writes = 0;
    const catalog = await openDiscovery(dir, {
      get: studio.get,
      async put(doc) {
        writes++;
        return studio.put(doc);
      },
    });
    expect(writes).toBe(0);
    const [runtime, compiler] = catalog.operations;
    await studio.save("app", null, {
      entries: {
        runtime: { request: await catalog.request(runtime.ref, "input") },
        compiler: { request: await catalog.request(compiler.ref, "input") },
      },
    });
    const { report } = await studio.preview("app", catalog.resolveExecutable);
    expect(report.publishable).toBe(true);
    expect(
      (await studio.get(report.entries.runtime.result.output!)).value,
    ).toBe("1/input");
    expect(
      (await studio.get(report.entries.compiler.result.output!)).value,
    ).toBe("2/input");
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an empty app discovers the real row linker, reviews its diagnostic, and publishes its checked artifact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-linker-"));
  const studio = openSqliteAuthoring(join(dir, "app.sqlite"));
  try {
    const requirements = await Bun.file(
      join(fixtures, "requirements.json"),
    ).json();
    const supply = await Bun.file(join(fixtures, "supply.json")).json();
    await deployment(dir, {
      "@gooi/row-linker": null,
      chart: `export const contribution={async definitions({put}){return {readings:await put(${JSON.stringify(requirements)})}}}`,
      table: `export const contribution={async definitions({put}){return {rows:await put(${JSON.stringify(supply)})}}}`,
    });
    const { source, draft } = await studio.read("chart");
    expect(source.entries).toEqual({});
    const sdk = await openDiscovery(dir, studio);
    const [linker] = sdk.operations;
    expect(linker.provider).toBe("@gooi/row-linker");
    expect(linker.inputSchema).toMatchObject({
      required: ["input", "requirements", "supply"],
    });
    const offer = sdk.definitions.find((item) => item.provider === "table")!;
    // Model a caller filling the discovered schema. Object fields select advertised artifacts by contract.
    const schema = linker.inputSchema as {
      properties: Record<
        string,
        { type: string; properties?: { contract: { const: unknown } } }
      >;
    };
    const input = Object.fromEntries(
      Object.entries(schema.properties).map(([key, field]) => {
        if (field.type === "string") return [key, "readings"];
        const option = sdk.definitions.find(
          (item) =>
            canonical(item.ref.contract) ===
            canonical(field.properties?.contract.const),
        );
        if (!option) throw Error("Missing selection for " + key);
        return [key, option.artifact];
      }),
    );
    const bad = await sdk.request(linker.ref, input);
    const base = await studio.save("chart", draft, {
      entries: { readings: { request: bad } },
    });
    const rejected = await studio.preview("chart", sdk.resolveExecutable);
    const failure = rejected.report.entries.readings.result;
    expect(failure.output).toBeNull();
    expect(JSON.parse(failure.diagnostic!.message)).toMatchObject({
      code: "incompatible-row-input",
      issues: [{ field: "k", reasons: ["may-be-nonfinite"] }],
    });
    await expect(studio.publish("chart", rejected.ref)).rejects.toThrow(
      "review",
    );
    expect((await studio.read("chart")).published).toBeNull();

    const savedRequest = await inspectRequest(studio.get, bad);
    expect(savedRequest.executor).toEqual(linker.ref);
    expect(savedRequest.value).toEqual(input);
    const compatible = structuredClone(requirements);
    compatible.value.inputs[0].fields[0].requires = "present";
    const revised = await studio.put(compatible);
    const request = await sdk.request(linker.ref, {
      ...input,
      requirements: await studio.get(revised),
    });
    await studio.save("chart", base, { entries: { readings: { request } } });
    const review = await studio.preview("chart", sdk.resolveExecutable);
    expect(review.report.publishable).toBe(true);
    const release = await studio.publish("chart", review.ref);
    const result = await publishedResult(studio.get, release, "readings");
    expect(review.report.entries.readings.result.output).toEqual(result);
    expect(await studio.get(result)).toEqual(
      artifact(linker.operation.output, {
        input: "readings",
        requirements: revised,
        supply: offer.ref,
      }),
    );
    expect(await studio.publish("chart", review.ref)).toEqual(release);
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("editing an authored projection reroutes a write through the same operation workflow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-projection-"));
  const studio = openSqliteAuthoring(join(dir, "app.sqlite"));
  try {
    const source = artifact(
      { id: "urn:test:reading", version: 1 },
      { meter: 12, reserve: 64, unseen: "keep" },
    );
    await deployment(dir, {
      projection: `
      import { revise } from "./provider/lens.mjs";
      import { edge } from "@gooi/exchange";
      import { localExecutable } from "@gooi/sequence-builder/installation";
      const input={id:"urn:test:projection-edit",version:1}, output=${JSON.stringify(source.contract)};
      const op=edge({operation:{input,output},claim:output,scope:"Apply the authored projection"},
        ({value:{mapping,source,edit}})=>revise(mapping,source,edit).value);
      export const contribution={compilers:async()=>[await localExecutable("revise",op,new URL(import.meta.url),new URL("./provider/lens.mjs",import.meta.url),new URL("./contracts/projection.schema.json",import.meta.url))]};
    `,
    });
    const pkg = join(dir, "node_modules/projection");
    for (const path of [
      "provider/lens.mjs",
      "contracts/projection.schema.json",
    ]) {
      await mkdir(join(pkg, path.split("/")[0]), { recursive: true });
      await copyFile(join(fixtures, "projection", path), join(pkg, path));
    }
    const sdk = await openDiscovery(dir, studio);
    const [op] = sdk.operations;
    async function request(member: string) {
      const mapping = {
        source: source.contract,
        axes: [],
        bindings: [
          {
            over: [],
            view: ["reading"],
            path: ["value", member],
            check: { type: "integer" },
            writable: true,
          },
        ],
      };
      return sdk.request(op.ref, { mapping, source, edit: { reading: 37 } });
    }
    const first = await studio.save("meters", null, {
      entries: { edit: { request: await request("meter") } },
    });
    const initial = await studio.preview("meters", sdk.resolveExecutable);
    const release = await studio.publish("meters", initial.ref);
    expect(
      (await studio.get(await publishedResult(studio.get, release, "edit")))
        .value,
    ).toEqual({ meter: 37, reserve: 64, unseen: "keep" });
    await studio.save("meters", first, {
      entries: { edit: { request: await request("reserve") } },
    });
    const changed = await studio.preview("meters", sdk.resolveExecutable);
    expect(changed.report.entries.edit.changes).toEqual([
      { path: ["value", "meter"], before: 37, after: 12 },
      { path: ["value", "reserve"], before: 64, after: 37 },
    ]);
    expect(
      (await studio.get(changed.report.entries.edit.result.output!)).value,
    ).toEqual({ meter: 12, reserve: 37, unseen: "keep" });
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("provider upgrades replay the saved build and examples until the app adopts a revision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-upgrade-"));
  const filename = join(dir, "app.sqlite");
  const studio = openSqliteAuthoring(filename);
  const fixture = JSON.stringify(
    new URL("./provider.ts", import.meta.url).href,
  );
  async function open(version: number) {
    const path = join(dir, String(version));
    await deployment(path, {
      echo: `import {provider} from ${fixture};export const contribution=provider(${version})`,
    });
    return openDiscovery(path, studio);
  }
  try {
    const first = await open(1);
    const [oldOp] = first.operations;
    const input = first.definitions[0];
    const expected = await studio.put(
      artifact(oldOp.operation.output, "1/" + input.artifact.value),
    );
    const examples = { retained: { input: input.ref, expect: expected } };
    const entry = {
      request: await first.request(oldOp.ref, input.artifact.value),
      examples,
    };
    const draft = await studio.save("app", null, { entries: { echo: entry } });
    const baseline = await studio.preview("app", first.resolveExecutable);
    const release = await studio.publish("app", baseline.ref);
    const next = await open(2);
    expect(next.definitions[0].ref).not.toEqual(input.ref);
    const reopened = openSqliteAuthoring(filename);
    try {
      expect((await reopened.read("app")).source.entries.echo).toEqual(entry);
      const replay = await reopened.preview("app", next.resolveExecutable);
      expect(replay.report.entries.echo.result.output).toEqual(expected);
      expect(replay.report.entries.echo.examples.retained.passed).toBe(true);
      const op = next.operations.find((o) => o.ref.build !== oldOp.ref.build)!;
      const request = await next.request(
        op.ref,
        next.definitions[0].artifact.value,
      );
      await reopened.save("app", draft, {
        entries: { echo: { request, examples } },
      });
      const review = await reopened.preview("app", next.resolveExecutable);
      expect(review.report.entries.echo.examples.retained.passed).toBe(false);
      expect(
        (
          await reopened.get(
            review.report.entries.echo.examples.retained.output!,
          )
        ).value,
      ).toBe("2/v1");
      await expect(reopened.publish("app", review.ref)).rejects.toThrow();
      expect((await reopened.read("app")).published).toEqual(release);
      const missing = await reopened.preview("app", first.resolveExecutable);
      expect(missing.report.entries.echo.result.diagnostic?.message).toContain(
        "unavailable",
      );
    } finally {
      reopened.close();
    }
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an advertised artifact must match its exact pin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-missing-"));
  const studio = openSqliteAuthoring(":memory:");
  try {
    const ref: ArtifactRef = reference(
      artifact({ id: "urn:test:any", version: 2 }, {}),
    );
    await deployment(dir, {
      provider: `export const contribution={definitions:()=>({missing:${JSON.stringify(ref)}})}`,
    });
    await expect(openDiscovery(dir, studio)).rejects.toThrow("not found");
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a draft pins independent review operations, replays their evidence, and publishes the candidate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-review-ops-"));
  const db = join(dir, "studio.sqlite");
  const studio = openSqliteAuthoring(db);
  try {
    const fixture = (name: string) =>
      JSON.stringify(new URL(name, import.meta.url).href);
    await deployment(dir, {
      echo: `import {provider} from ${fixture("./provider.ts")}; export const contribution = provider(1);`,
      reviewers: `export {contribution} from ${fixture("./review-provider.ts")};`,
    });
    const catalog = await openDiscovery(dir, studio);
    const subject = catalog.operations.find((op) => op.provider === "echo")!;
    const checker = catalog.operations.find(
      (op) =>
        canonical(op.operation) ===
        canonical({ input: EXAMPLE_CHECK, output: EXAMPLE_VERDICT }),
    )!;
    const comparator = catalog.operations.find(
      (op) => canonical(op.operation.input) === canonical(OUTPUT_COMPARISON),
    )!;
    const before = await catalog.request(subject.ref, "one");
    const initial = await studio.save("app", null, {
      entries: { text: { request: before, compare: comparator.ref } },
    });
    const baseline = await studio.preview("app", catalog.resolveExecutable);
    const first = baseline.report.entries.text;
    expect((await studio.get(first.comparison!.output!)).value).toEqual({
      previous: null,
      proposed: "1/one",
    });
    const firstRelease = await studio.publish("app", baseline.ref);

    const next = await catalog.request(subject.ref, "two");
    const { input } = await inspectRequest(studio.get, next);
    const expected = await studio.put(
      artifact(subject.operation.output, "1/TWO"),
    );
    const malformed = await studio.put(artifact(subject.operation.input, 42));
    const expectedError = await studio.put(
      artifact(subject.operation.output, "InputError"),
    );
    const examples = {
      text: { input, expect: expected, check: checker.ref },
      invalid: { input: malformed, expect: expectedError, check: checker.ref },
    };
    const source = {
      compare: comparator.ref,
      entries: { text: { request: next, examples, compare: comparator.ref } },
    };
    await studio.save("app", initial, source);
    const review = await studio.preview("app", catalog.resolveExecutable);
    const entry = review.report.entries.text;
    expect(review.report.publishable).toBe(true);
    expect(review.report.changes).toEqual([]);
    expect((await studio.get(review.report.comparison.output!)).value).toEqual(
      snapshot({
        previous: (await studio.get(initial)).value,
        proposed: source,
      }),
    );
    expect(entry.examples.text.passed).toBe(true);
    expect(entry.examples.text.output).not.toEqual(expected);
    expect(entry.examples.invalid.output).toBeNull();
    expect(entry.examples.invalid.passed).toBe(true);
    expect(entry.examples.invalid.diagnostic?.name).toBe("InputError");
    expect(
      (await studio.get(entry.examples.text.check!.output!)).value,
    ).toEqual({ passed: true, actual: "1/two" });
    expect(entry.changes).toEqual([]);
    expect((await studio.get(entry.comparison!.output!)).value).toEqual({
      previous: "1/one",
      proposed: "1/two",
    });
    expect(
      await inspectRequest(studio.get, entry.comparison!.request),
    ).toMatchObject({
      executor: comparator.ref,
      value: {
        before: await publishedResult(studio.get, firstRelease, "text"),
        after: entry.result.output,
      },
    });
    expect(
      await inspectRequest(studio.get, entry.examples.text.check!.request),
    ).toMatchObject({
      executor: checker.ref,
      value: {
        input,
        expect: expected,
        output: entry.examples.text.output,
        diagnostic: null,
      },
    });

    const reopened = openSqliteAuthoring(db);
    try {
      expect((await reopened.read("app")).source).toEqual(source);
      const installed = await openDiscovery(dir, reopened);
      const replay = await reopened.preview("app", installed.resolveExecutable);
      const repeated = replay.report.entries.text;
      expect(repeated.examples.text.check!.request).toEqual(
        entry.examples.text.check!.request,
      );
      expect(repeated.examples.text.check!.attempt).not.toBe(
        entry.examples.text.check!.attempt,
      );
      expect(repeated.comparison!.output).toEqual(entry.comparison!.output);
      const release = await reopened.publish("app", replay.ref);
      expect(await publishedResult(reopened.get, release, "text")).toEqual(
        repeated.result.output!,
      );

      const newer = join(dir, "newer");
      await deployment(newer, {
        echo: `import { provider } from ${fixture("./provider.ts")}; export const contribution = provider(1);`,
        reviewers: `
          import { contribution as prior } from ${fixture("./review-provider.ts")};
          export const contribution = {
            async compilers(host) {
              const entries = await prior.compilers(host);
              return entries.map(op => ({ ...op, ref: { ...op.ref, build: ${JSON.stringify(digest("changed reviewer build"))} } }));
            },
          };`,
      });
      const upgraded = await openDiscovery(newer, reopened);
      const unavailable = await reopened.preview(
        "app",
        upgraded.resolveExecutable,
      );
      const issues = unavailable.report.entries.text;
      expect(issues.result.output).toEqual(repeated.result.output);
      expect(issues.examples.text.check!.diagnostic?.message).toContain(
        "unavailable",
      );
      expect(issues.comparison!.diagnostic?.message).toContain("unavailable");
      await expect(reopened.publish("app", unavailable.ref)).rejects.toThrow(
        "review",
      );
      expect((await reopened.read("app")).published).toEqual(release);
    } finally {
      reopened.close();
    }
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an app discovers the default reviewers, pins them and replays their saved requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-default-review-"));
  const studio = openSqliteAuthoring(":memory:");
  try {
    const fixture = JSON.stringify(
      new URL("./provider.ts", import.meta.url).href,
    );
    const echo = `import {provider} from ${fixture}; export const contribution = provider(1)`;
    await deployment(dir, { echo, "@gooi/review-defaults": null });
    const installed = await openDiscovery(dir, studio);
    const offered = installed.operations.filter(
      (op) => op.provider === "@gooi/review-defaults",
    );
    const check = offered.find((op) => op.ref.entry === "exact-match")!;
    const compare = offered.find((op) => op.ref.entry === "structural-diff")!;
    expect(offered).toHaveLength(2);
    expect(check.operation).toEqual({
      input: EXAMPLE_CHECK,
      output: EXAMPLE_VERDICT,
    });
    expect(compare.operation).toEqual({
      input: OUTPUT_COMPARISON,
      output: STRUCTURAL_CHANGES,
    });
    expect(check.inputSchema).toMatchObject({
      required: ["input", "expect", "output", "diagnostic"],
    });
    expect(compare.inputSchema).toMatchObject({
      required: ["before", "after"],
    });

    const subject = installed.operations.find((op) => op.provider === "echo")!;
    const request = await installed.request(subject.ref, "one");
    const { input } = await inspectRequest(studio.get, request);
    const expected = await studio.put(
      artifact(subject.operation.output, "1/one"),
    );
    const sample = { input, expect: expected };
    await studio.save("implicit", null, {
      entries: { output: { request, examples: { same: sample } } },
    });
    await studio.save("pinned", null, {
      compare: compare.ref,
      entries: {
        output: {
          request,
          compare: compare.ref,
          examples: { same: { ...sample, check: check.ref } },
        },
      },
    });
    const implicit = await studio.preview(
      "implicit",
      installed.resolveExecutable,
    );
    const pinned = await studio.preview("pinned", installed.resolveExecutable);
    const observed = implicit.report.entries.output;
    const selected = pinned.report.entries.output;
    expect(selected.examples.same.check!.request).toEqual(
      observed.examples.same.check!.request,
    );
    expect(selected.comparison!.request).toEqual(observed.comparison!.request);
    expect(selected.changes).toEqual([
      { path: [], after: snapshot(await studio.get(expected)) },
    ]);
    expect((await studio.get(selected.comparison!.output!)).value).toEqual(
      snapshot(selected.changes),
    );
    expect(
      (await studio.get(selected.examples.same.check!.output!)).value,
    ).toEqual({ passed: true });
    expect(
      (await inspectRequest(studio.get, selected.examples.same.check!.request))
        .executor,
    ).toEqual(check.ref);
    expect(
      (await inspectRequest(studio.get, selected.comparison!.request)).executor,
    ).toEqual(compare.ref);
    expect(
      (await inspectRequest(studio.get, pinned.report.comparison.request))
        .executor,
    ).toEqual(compare.ref);
    expect(
      await studio.publishedSource(await studio.publish("pinned", pinned.ref)),
    ).toMatchObject({ compare: compare.ref });

    // Reuse the review requests as ordinary app entries.
    await studio.save("replay", null, {
      entries: {
        verdict: { request: selected.examples.same.check!.request },
        diff: { request: selected.comparison!.request },
      },
    });
    const replay = await studio.preview("replay", installed.resolveExecutable);
    expect(replay.report.entries.verdict.result.output).toEqual(
      selected.examples.same.check!.output,
    );
    expect(replay.report.entries.diff.result.output).toEqual(
      selected.comparison!.output,
    );

    const other = join(dir, "other");
    await deployment(other, { echo });
    const absent = await openDiscovery(other, studio);
    const rejected = await studio.preview("pinned", absent.resolveExecutable);
    expect(rejected.report.publishable).toBe(false);
    expect(rejected.report.comparison.diagnostic?.message).toContain(
      "unavailable",
    );
    expect(
      rejected.report.entries.output.comparison!.diagnostic?.message,
    ).toContain("unavailable");
    expect(
      rejected.report.entries.output.examples.same.check!.diagnostic?.message,
    ).toContain("unavailable");
    await expect(studio.publish("pinned", rejected.ref)).rejects.toThrow(
      "review",
    );
    expect(
      (await studio.preview("implicit", absent.resolveExecutable)).report
        .publishable,
    ).toBe(true);
  } finally {
    studio.close();
    await rm(dir, { recursive: true, force: true });
  }
});
