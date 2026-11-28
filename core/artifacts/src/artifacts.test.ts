import { describe, expect, test } from "bun:test";
import { artifact, artifactId } from "@gooi/kernel/evidence";
import { canonical, VALUE_LIMITS } from "@gooi/kernel/value";
import type { Digest } from "@gooi/kernel/types";
import {
  createGetArtifact,
  createPutArtifact,
  readArtifactRef,
  type ArtifactRef,
  type ArtifactSink,
  type ArtifactSource,
} from "./index.js";

const CONTRACT = { id: "urn:test:stored", version: 1 };
const OTHER = { id: "urn:test:other", version: 1 };
const refOf = (a: ReturnType<typeof artifact>): ArtifactRef => ({
  contract: a.contract,
  digest: artifactId(a),
});

function memory() {
  const entries = new Map<Digest, string>();
  const reads: Digest[] = [];
  const writes: Digest[] = [];
  const source: ArtifactSource = {
    async read(key) {
      reads.push(key);
      return entries.get(key) ?? null;
    },
  };
  const sink: ArtifactSink = {
    async putIfAbsent(key, text) {
      writes.push(key);
      const existing = entries.get(key);
      if (existing !== undefined) return existing;
      entries.set(key, text);
      return null;
    },
  };
  return {
    entries,
    reads,
    writes,
    source,
    sink,
    put: createPutArtifact(sink),
    get: createGetArtifact(source),
  };
}

describe("putArtifact", () => {
  test("works with only insert authority and returns the exact immutable reference", async () => {
    const store = memory();
    const a = artifact(CONTRACT, { value: 7 });
    const ref = await store.put(a);
    expect(ref).toEqual(refOf(a));
    expect(Object.isFrozen(ref)).toBe(true);
    expect(Object.isFrozen(ref.contract)).toBe(true);
    expect(store.reads).toEqual([]);
    expect(store.entries.get(ref.digest)).toBe(canonical(a));
  });

  test("repeated equivalent values reuse one entry; contracts remain part of identity", async () => {
    const store = memory();
    const first = await store.put(artifact(CONTRACT, { a: 1, b: 2 }));
    expect(await store.put(artifact(CONTRACT, { b: 2, a: 1 }))).toEqual(first);
    const other = await store.put(artifact(OTHER, { a: 1, b: 2 }));
    expect(other.digest).not.toBe(first.digest);
    expect(store.entries.size).toBe(2);
  });

  test("refuses invalid inputs before storage and does not invoke accessors", async () => {
    const store = memory();
    let getterCalls = 0;
    const invalid: unknown[] = [
      {},
      { contract: CONTRACT, value: undefined },
      { contract: CONTRACT, value: 1, extra: true },
      {
        contract: CONTRACT,
        get value() {
          getterCalls++;
          return 1;
        },
      },
    ];
    for (const raw of invalid) await expect(store.put(raw)).rejects.toThrow();
    expect(getterCalls).toBe(0);
    expect(store.writes).toEqual([]);
  });

  test("owns caller data before waiting for storage", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stored = "";
    const put = createPutArtifact({
      async putIfAbsent(_, text) {
        await gate;
        stored = text;
        return null;
      },
    });
    const raw = { contract: { ...CONTRACT }, value: { name: "before" } };
    const expected = refOf(artifact(CONTRACT, { name: "before" }));
    const pending = put(raw);
    raw.value.name = "after";
    raw.contract.version = 2;
    release();
    expect(await pending).toEqual(expected);
    expect(JSON.parse(stored)).toEqual(artifact(CONTRACT, { name: "before" }));
  });

  test("a conflicting or corrupt existing entry is never replaced", async () => {
    const store = memory();
    const a = artifact(CONTRACT, { original: true });
    const key = artifactId(a);
    for (const text of [
      canonical(artifact(CONTRACT, { substituted: true })),
      "not JSON",
      "",
    ]) {
      store.entries.set(key, text);
      await expect(store.put(a)).rejects.toMatchObject({ code: "integrity" });
      expect(store.entries.get(key)).toBe(text);
    }
  });

  test("a rejected write may have committed; a later retry verifies the same content", async () => {
    const store = memory();
    const failure = new Error("commit response lost");
    const put = createPutArtifact({
      async putIfAbsent(key, text) {
        await store.sink.putIfAbsent(key, text);
        throw failure;
      },
    });
    const a = artifact(CONTRACT, "retained");
    await expect(put(a)).rejects.toBe(failure);
    expect(await store.get(refOf(a))).toEqual(a);
    expect(await store.put(a)).toEqual(refOf(a));
    expect(store.entries.size).toBe(1);
  });
});

describe("getArtifact", () => {
  test("works with only read authority and returns detached frozen data", async () => {
    const store = memory();
    const raw = JSON.parse(
      '{"nested":{"__proto__":{"safe":true},"items":[null,"é"]}}',
    );
    const a = artifact(CONTRACT, raw);
    const ref = refOf(a);
    store.entries.set(ref.digest, canonical(a));
    const result = await store.get(ref);
    expect(result).toEqual(a);
    expect(result).not.toBe(a);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen((result.value as { nested: object }).nested)).toBe(
      true,
    );
    expect(store.writes).toEqual([]);
  });

  test("absence is distinct from storage failure and corrupt data", async () => {
    const ref = refOf(artifact(CONTRACT, null));
    const store = memory();
    await expect(store.get(ref)).rejects.toMatchObject({ code: "not-found" });
    store.entries.set(ref.digest, "broken");
    await expect(store.get(ref)).rejects.toMatchObject({ code: "integrity" });
    const failure = new Error("storage unavailable");
    await expect(
      createGetArtifact({
        async read() {
          throw failure;
        },
      })(ref),
    ).rejects.toBe(failure);
  });

  test("both the exact contract and digest are checked on retrieval", async () => {
    const store = memory();
    const a = artifact(CONTRACT, 1);
    const ref = await store.put(a);
    for (const contract of [OTHER, { ...CONTRACT, version: 2 }])
      await expect(store.get({ ...ref, contract })).rejects.toMatchObject({
        code: "integrity",
      });
    store.entries.set(ref.digest, canonical(artifact(CONTRACT, 2)));
    await expect(store.get(ref)).rejects.toMatchObject({ code: "integrity" });
  });

  test("valid hashes do not allow duplicate names or other noncanonical storage encodings", async () => {
    const store = memory();
    const a = artifact(CONTRACT, 2);
    const ref = refOf(a);
    const texts = [
      `{"contract":${JSON.stringify(CONTRACT)},"value":1,"value":2}`,
      JSON.stringify(a, null, 2),
      canonical(a).replace('"value":2', '"value":2.0'),
      canonical(a).replace('"value":2', '"value":2,"unknown":true'),
      canonical(a).replace('"value":2', '"value":"\\ud800"'),
    ];
    for (const text of texts) {
      store.entries.set(ref.digest, text);
      await expect(store.get(ref)).rejects.toMatchObject({ code: "integrity" });
    }
  });

  test("malformed references are refused before storage access", async () => {
    const store = memory();
    const ref = refOf(artifact(CONTRACT, null));
    const invalid: unknown[] = [
      null,
      [],
      { ...ref, extra: true },
      { digest: ref.digest },
      { ...ref, contract: { ...CONTRACT, version: 0 } },
      { ...ref, digest: "../../outside" },
      { ...ref, digest: `sha256:${"a".repeat(63)}` },
    ];
    for (const raw of invalid) await expect(store.get(raw)).rejects.toThrow();
    expect(store.reads).toEqual([]);
  });

  test("owns the reference before awaiting a read and captures the source method", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const a = artifact(CONTRACT, { name: "before" });
    const raw = { contract: { ...CONTRACT }, digest: artifactId(a) };
    const source: ArtifactSource = {
      async read() {
        await gate;
        return canonical(a);
      },
    };
    const get = createGetArtifact(source);
    source.read = async () => {
      throw new Error("replaced");
    };
    const pending = get(raw);
    raw.contract.version = 2;
    raw.digest = artifactId(artifact(CONTRACT, "other"));
    release();
    expect(await pending).toEqual(a);
  });

  test("all admitted artifact sizes remain storable; oversized stored data is refused", async () => {
    const store = memory();
    const overhead = canonical(artifact(CONTRACT, "")).length;
    const a = artifact(CONTRACT, "x".repeat(VALUE_LIMITS.bytes - overhead));
    const ref = await store.put(a);
    expect(artifactId(await store.get(ref))).toBe(ref.digest);
    store.entries.set(ref.digest, "x".repeat(VALUE_LIMITS.bytes + 1));
    await expect(store.get(ref)).rejects.toMatchObject({ code: "integrity" });
  });

  test("unknown domain contracts are stored without a language reader or registry", async () => {
    const store = memory();
    const a = artifact(
      { id: "urn:independent:future-language", version: 42 },
      { steps: "not a sequence", settings: 3 },
    );
    const ref = await store.put(a);
    expect(await store.get(ref)).toEqual(a);
    expect(readArtifactRef(JSON.parse(JSON.stringify(ref)))).toEqual(ref);
  });
});
