import { describe, expect, test } from "bun:test";
import { edge, invoke, type Implementation } from "@gooi/exchange";
import { artifact } from "@gooi/kernel/evidence";
import type { Artifact } from "@gooi/kernel/types";
import { digest } from "@gooi/kernel/value";
import {
  createInstalledCatalog,
  createResolveExecutable,
  readExecutableRef,
  type ExecutableRef,
  type ExecutableSource,
  type ResolvedExecutable,
} from "./index.js";

const INPUT = { id: "urn:test:executable-input", version: 1 };
const OUTPUT = { id: "urn:test:executable-output", version: 1 };
const CLAIM = { id: "urn:test:executable-claim", version: 1 };
const BUILD = digest("trusted test registration");
const REF: ExecutableRef = { build: BUILD, entry: "copy" };
const operation = { input: INPUT, output: OUTPUT };
const copy = () =>
  edge({ operation, claim: CLAIM, scope: "Copied input" }, (a) => a.value);
const input = artifact(INPUT, { n: 1 });

describe("executable references", () => {
  test("admit detached exact references and preserve literal entry spelling", () => {
    const raw = { ...REF };
    const owned = readExecutableRef(raw);
    raw.entry = "changed";
    expect(owned).toEqual(REF);
    expect(Object.isFrozen(owned)).toBe(true);
    expect(readExecutableRef({ ...REF, entry: " copy " }).entry).toBe(" copy ");
  });

  test("reject malformed caller references before lookup without invoking data accessors", async () => {
    let lookups = 0;
    let getters = 0;
    const resolve = createResolveExecutable({
      async lookup() {
        lookups++;
        return null;
      },
    });
    const invalid: unknown[] = [
      null,
      [],
      {},
      { build: BUILD },
      { ...REF, extra: true },
      { ...REF, build: "latest" },
      { ...REF, build: `sha256:${"a".repeat(63)}` },
      { ...REF, build: `sha256:${"A".repeat(64)}` },
      ...["", " ", "x".repeat(1025), "\ud800", 3].map((entry) => ({
        ...REF,
        entry,
      })),
      {
        build: BUILD,
        get entry() {
          getters++;
          return "copy";
        },
      },
    ];
    for (const ref of invalid) await expect(resolve(ref)).rejects.toThrow();
    expect(lookups).toBe(0);
    expect(getters).toBe(0);
  });
});

describe("installed catalog", () => {
  test("resolving never runs code, and the resulting implementation invokes through exchange", async () => {
    let executions = 0;
    const implementation = edge(
      { operation, claim: CLAIM, scope: "Counted execution" },
      (a) => {
        executions++;
        return a.value;
      },
    );
    const catalog = createInstalledCatalog([{ ref: REF, implementation }]);
    const resolved = await createResolveExecutable(catalog)(REF);
    expect(executions).toBe(0);
    expect(resolved.ref).toEqual(REF);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.implementation)).toBe(true);
    expect(Object.isFrozen(resolved.implementation.operation.input)).toBe(true);
    expect((await invoke(resolved.implementation, input)).artifact).toEqual(
      artifact(OUTPUT, input.value),
    );
    expect(executions).toBe(1);
    expect(Object.keys(catalog)).toEqual(["lookup"]);
  });

  test("rejects duplicate identities, including repeated registration of the same object", () => {
    const entry = { ref: REF, implementation: copy() };
    expect(() => createInstalledCatalog([entry, entry])).toThrow(
      expect.objectContaining({ code: "duplicate-registration" }),
    );
    expect(() =>
      createInstalledCatalog([
        entry,
        { ref: { ...REF }, implementation: copy() },
      ]),
    ).toThrow(expect.objectContaining({ code: "duplicate-registration" }));
  });

  test("the full build and entry pair selects code without normalization or fallback", async () => {
    const refs: ExecutableRef[] = [
      REF,
      { ...REF, build: digest("another build") },
      ...["__proto__", "constructor", "a/b", "a", "a\u0000b", " copy "].map(
        (entry) => ({ ...REF, entry }),
      ),
    ];
    const catalog = createInstalledCatalog(
      refs.map((ref, index) => ({
        ref,
        implementation: edge(
          { operation, claim: CLAIM, scope: "Selected literal entry" },
          () => index,
        ),
      })),
    );
    const resolve = createResolveExecutable(catalog);
    for (const [index, ref] of refs.entries()) {
      const resolved = await resolve(ref);
      expect(
        (await invoke(resolved.implementation, input)).artifact.value,
      ).toBe(index);
    }
    await expect(resolve({ ...REF, entry: "COPY" })).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(
      resolve({ ...REF, build: digest("not installed") }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      createResolveExecutable(createInstalledCatalog([]))(REF),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  test("captures registrations, methods, signatures and nested schema data at construction", async () => {
    const rawRef = { ...REF };
    const signature = { input: { ...INPUT }, output: { ...OUTPUT } };
    const schema = {
      type: "object",
      required: ["n"],
      properties: { n: { type: "integer" } },
    };
    let runs = 0;
    const original = copy();
    const implementation = {
      operation: signature,
      inputSchema: schema,
      async run(a: Artifact) {
        runs++;
        return original.run(a);
      },
    };
    const registrations = [{ ref: rawRef, implementation }];
    const resolve = createResolveExecutable(
      createInstalledCatalog(registrations),
    );
    rawRef.entry = "different";
    signature.output.id = "urn:test:changed";
    schema.properties.n.type = "string";
    implementation.run = async () => {
      throw new Error("replaced method");
    };
    registrations.length = 0;
    const resolved = await resolve(REF);
    expect(
      (await invoke(resolved.implementation, input)).artifact.value,
    ).toEqual({ n: 1 });
    await expect(
      invoke(resolved.implementation, artifact(INPUT, { n: "invalid" })),
    ).rejects.toThrow();
    expect(runs).toBe(1);
    expect(Object.isFrozen(resolved.implementation.inputSchema)).toBe(true);
    await expect(resolve({ ...REF, entry: "different" })).rejects.toMatchObject(
      { code: "unavailable" },
    );
  });

  test("preserves a method receiver and its deliberately mutable resource state", async () => {
    class InstalledCopy implements Implementation {
      readonly operation = operation;
      #count = 0;
      async run(a: Artifact) {
        this.#count++;
        return edge(
          { operation, claim: CLAIM, scope: "Read scoped state" },
          () => this.#count,
        ).run(a);
      }
    }
    const resolve = createResolveExecutable(
      createInstalledCatalog([
        { ref: REF, implementation: new InstalledCopy() },
      ]),
    );
    const { implementation } = await resolve(REF);
    expect((await invoke(implementation, input)).artifact.value).toBe(1);
    expect((await invoke(implementation, input)).artifact.value).toBe(2);
  });

  test("scoped catalogs can bind the same code reference to different resources", async () => {
    const bind = (readName: () => string) =>
      edge({ operation, claim: CLAIM, scope: "Read supplied resource" }, () =>
        readName(),
      );
    const a = createResolveExecutable(
      createInstalledCatalog([
        { ref: REF, implementation: bind(() => "scope A") },
      ]),
    );
    const b = createResolveExecutable(
      createInstalledCatalog([
        { ref: REF, implementation: bind(() => "scope B") },
      ]),
    );
    expect((await a(REF)).ref).toEqual((await b(REF)).ref);
    expect(
      (await invoke((await a(REF)).implementation, input)).artifact.value,
    ).toBe("scope A");
    expect(
      (await invoke((await b(REF)).implementation, input)).artifact.value,
    ).toBe("scope B");
  });

  test("refuses malformed executable metadata without executing it", () => {
    let executions = 0;
    const run = async () => {
      executions++;
      return {};
    };
    const invalid: unknown[] = [
      null,
      {},
      { operation, run: 42 },
      { operation: { input: INPUT }, run },
      { operation: { ...operation, input: { id: "plain", version: 1 } }, run },
      ...[null, true, [], { type: () => "object" }].map((inputSchema) => ({
        operation,
        inputSchema,
        run,
      })),
    ];
    for (const implementation of invalid)
      expect(() =>
        createInstalledCatalog([
          { ref: REF, implementation } as ResolvedExecutable,
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid-implementation" }));
    expect(executions).toBe(0);
  });
});

describe("resolver over a supplied source", () => {
  test("snapshots the request before waiting and captures the lookup method", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: ExecutableRef[] = [];
    const source: ExecutableSource = {
      async lookup(ref) {
        seen.push(ref);
        await gate;
        return { ref, implementation: copy() };
      },
    };
    const resolve = createResolveExecutable(source);
    source.lookup = async () => {
      throw new Error("replaced source");
    };
    const raw = { ...REF };
    const pending = resolve(raw);
    raw.entry = "changed";
    release();
    const resolved = await pending;
    expect(seen).toEqual([REF]);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(resolved.ref).toEqual(REF);
  });

  test("refuses a substituted identity before inspecting its implementation", async () => {
    let inspected = 0;
    for (const ref of [
      { ...REF, build: digest("substituted") },
      { ...REF, entry: "other" },
    ]) {
      const source: ExecutableSource = {
        async lookup() {
          return {
            ref,
            get implementation(): Implementation {
              inspected++;
              throw new Error("must not inspect");
            },
          };
        },
      };
      await expect(createResolveExecutable(source)(REF)).rejects.toMatchObject({
        code: "identity-mismatch",
      });
    }
    expect(inspected).toBe(0);
  });

  test("captures returned metadata and methods independently of the supplied source", async () => {
    const signature = { input: { ...INPUT }, output: { ...OUTPUT } };
    const original = copy();
    const implementation = { operation: signature, run: original.run };
    const registration = { ref: { ...REF }, implementation };
    const resolve = createResolveExecutable({
      async lookup() {
        return registration;
      },
    });
    const resolved = await resolve(REF);
    registration.ref.build = digest("changed");
    signature.output.id = "urn:test:changed";
    implementation.run = async () => {
      throw new Error("replaced");
    };
    expect(resolved.ref).toEqual(REF);
    expect((await invoke(resolved.implementation, input)).artifact).toEqual(
      artifact(OUTPUT, input.value),
    );
  });

  test("unavailable, broken source, and malformed source responses remain distinct", async () => {
    const failure = new Error("source unavailable");
    await expect(
      createResolveExecutable({
        async lookup() {
          return null;
        },
      })(REF),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      createResolveExecutable({
        async lookup() {
          throw failure;
        },
      })(REF),
    ).rejects.toBe(failure);
    for (const malformed of [
      undefined,
      false,
      {},
      { ref: { build: "bad", entry: "copy" }, implementation: copy() },
    ]) {
      const source = {
        async lookup() {
          return malformed;
        },
      } as ExecutableSource;
      await expect(createResolveExecutable(source)(REF)).rejects.toMatchObject({
        code: "invalid-registration",
      });
    }
    await expect(
      createResolveExecutable({
        async lookup() {
          return { ref: REF, implementation: {} as Implementation };
        },
      })(REF),
    ).rejects.toMatchObject({ code: "invalid-implementation" });
  });

  test("consults availability on each resolution; an existing handle retains its original capability", async () => {
    let available = true;
    let lookups = 0;
    const resolve = createResolveExecutable({
      async lookup() {
        lookups++;
        return available ? { ref: REF, implementation: copy() } : null;
      },
    });
    const handle = await resolve(REF);
    available = false;
    await expect(resolve(REF)).rejects.toMatchObject({ code: "unavailable" });
    expect(lookups).toBe(2);
    expect((await invoke(handle.implementation, input)).artifact.value).toEqual(
      input.value,
    );
  });

  test("schema semantics and result admission remain at the exchange boundary", async () => {
    let executions = 0;
    const resolve = createResolveExecutable(
      createInstalledCatalog([
        {
          ref: REF,
          implementation: {
            operation,
            inputSchema: { type: "not-a-json-schema-type" },
            async run() {
              executions++;
              return {};
            },
          },
        },
      ]),
    );
    const handle = await resolve(REF);
    await expect(invoke(handle.implementation, input)).rejects.toThrow();
    expect(executions).toBe(0);

    const invalidOutput = createResolveExecutable(
      createInstalledCatalog([
        {
          ref: REF,
          implementation: {
            operation,
            async run() {
              return { artifact: artifact(OUTPUT, {}), claims: [] };
            },
          },
        },
      ]),
    );
    await expect(
      invoke((await invalidOutput(REF)).implementation, input),
    ).rejects.toMatchObject({ code: "invalid-envelope" });
  });
});
