import { describe, expect, test } from "bun:test";
import { artifact, artifactId } from "@gooi/kernel/evidence";
import { canonical, digest } from "@gooi/kernel/value";
import type { ArtifactRef } from "@gooi/artifacts";
import {
  createAppendAttemptEvent,
  createBeginAttempt,
  createReadAttempt,
  readAttemptCursor,
  type AttemptAppender,
  type AttemptCreator,
  type AttemptSource,
} from "./index.js";
import { openSqliteAttemptStore } from "./sqlite.js";

const ref = (value: unknown): ArtifactRef => {
  const a = artifact({ id: "urn:test:journal-data", version: 1 }, value);
  return { contract: a.contract, digest: artifactId(a) };
};
const request = ref("request"),
  event = ref("event");

test("opening attempts preserves distinct identities and refuses replacement", async () => {
  const store = openSqliteAttemptStore(":memory:");
  try {
    const begin = createBeginAttempt(store.creator);
    const first = await begin({ attempt: "one", request });
    expect(first.created).toBe(true);
    expect(first.cursor.position).toBe(0);
    expect(await begin({ attempt: "one", request })).toEqual({
      created: false,
      cursor: first.cursor,
    });
    await expect(
      begin({ attempt: "one", request: ref("other") }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await begin({ attempt: "two", request })).cursor.digest).not.toBe(
      first.cursor.digest,
    );
    expect(Object.keys(store.creator)).toEqual(["createIfAbsent"]);
    expect(Object.keys(store.appender)).toEqual(["appendIfHead"]);
    expect(Object.keys(store.source)).toEqual(["read"]);
    expect(Object.isFrozen(first.cursor)).toBe(true);
  } finally {
    store.close();
  }
});

test("append compares the exact head; historical duplicates return their original positions", async () => {
  const store = openSqliteAttemptStore(":memory:");
  try {
    const begin = createBeginAttempt(store.creator),
      append = createAppendAttemptEvent(store.appender);
    const a = await begin({ attempt: "one", request });
    const b = await append({ after: a.cursor, event });
    const c = await append({ after: b.cursor, event: ref("next") });
    expect(b.appended).toBe(true);
    expect(c.cursor.position).toBe(2);
    expect(await append({ after: a.cursor, event })).toEqual({
      appended: false,
      cursor: b.cursor,
    });
    await expect(
      append({ after: a.cursor, event: ref("conflict") }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      append({ after: { ...c.cursor, digest: digest("forged") }, event }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      append({ after: { ...c.cursor, attempt: "missing" }, event }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (await createReadAttempt(store.source)({ attempt: "one" })).records,
    ).toHaveLength(3);
  } finally {
    store.close();
  }
});

test("ambiguous commits never become fresh creation or append acknowledgements on retry", async () => {
  const store = openSqliteAttemptStore(":memory:");
  const lost = new Error("acknowledgement lost");
  try {
    const begin = createBeginAttempt(store.creator);
    const uncertainBegin = createBeginAttempt({
      async createIfAbsent(id, text) {
        await store.creator.createIfAbsent(id, text);
        throw lost;
      },
    });
    await expect(uncertainBegin({ attempt: "one", request })).rejects.toBe(
      lost,
    );
    const opened = await begin({ attempt: "one", request });
    expect(opened.created).toBe(false);
    const uncertainAppend = createAppendAttemptEvent({
      async appendIfHead(after, text) {
        await store.appender.appendIfHead(after, text);
        throw lost;
      },
    });
    await expect(uncertainAppend({ after: opened.cursor, event })).rejects.toBe(
      lost,
    );
    expect(
      (
        await createAppendAttemptEvent(store.appender)({
          after: opened.cursor,
          event,
        })
      ).appended,
    ).toBe(false);
  } finally {
    store.close();
  }
});

test("caller admission precedes every storage call, including rejecting data getters", async () => {
  let calls = 0,
    getters = 0;
  const begin = createBeginAttempt({
    async createIfAbsent() {
      calls++;
      return null;
    },
  });
  const append = createAppendAttemptEvent({
    async appendIfHead() {
      calls++;
      return { kind: "appended" };
    },
  });
  const read = createReadAttempt({
    async read() {
      calls++;
      return { head: null, anchor: null, records: [] };
    },
  });
  for (const invalid of [
    null,
    {},
    { attempt: "", request },
    { attempt: "x".repeat(257), request },
    { attempt: "one", request, extra: true },
    {
      attempt: "one",
      get request() {
        getters++;
        return request;
      },
    },
  ])
    await expect(begin(invalid)).rejects.toThrow();
  const cursor = { attempt: "one", position: 0, digest: digest("cursor") };
  for (const invalid of [
    { after: { ...cursor, position: -1 }, event },
    { after: { ...cursor, position: Number.MAX_SAFE_INTEGER }, event },
    { after: { ...cursor, digest: "bad" }, event },
    { after: cursor, event: null },
  ])
    await expect(append(invalid)).rejects.toThrow();
  for (const invalid of [
    { attempt: "one", limit: 0 },
    { attempt: "one", limit: 129 },
    { attempt: "one", limit: null },
    { attempt: "one", after: { ...cursor, attempt: "other" } },
    { attempt: "one", through: { ...cursor, extra: true } },
  ])
    await expect(read(invalid)).rejects.toThrow();
  expect(calls).toBe(0);
  expect(getters).toBe(0);
});

test("write capabilities capture their ports and own references before awaiting I/O", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let text = "";
  const sink: AttemptCreator = {
    async createIfAbsent(_, value) {
      await gate;
      text = value;
      return null;
    },
  };
  const begin = createBeginAttempt(sink);
  sink.createIfAbsent = async () => {
    throw new Error("replaced");
  };
  const raw = {
    attempt: "before",
    request: { contract: { ...request.contract }, digest: request.digest },
  };
  const pending = begin(raw);
  raw.attempt = "after";
  raw.request.contract.version = 9;
  release();
  const outcome = await pending;
  expect(outcome.cursor.attempt).toBe("before");
  expect(JSON.parse(text).value.entry.request).toEqual(request);
});

test("pages pin their initial head while other writers extend the attempt", async () => {
  const store = openSqliteAttemptStore(":memory:");
  try {
    const begin = createBeginAttempt(store.creator),
      append = createAppendAttemptEvent(store.appender),
      read = createReadAttempt(store.source);
    const a = await begin({ attempt: "one", request });
    const b = await append({ after: a.cursor, event });
    const c = await append({ after: b.cursor, event: ref("two") });
    const first = await read({ attempt: "one", limit: 1 });
    await append({ after: c.cursor, event: ref("three") });
    const second = await read(first.next);
    const third = await read(second.next);
    expect(
      [first, second, third].map((p) => p.records[0]!.value.position),
    ).toEqual([0, 1, 2]);
    expect(first.head).toEqual(c.cursor);
    expect(third.next).toBeNull();
    expect(third.head).toEqual(c.cursor);
    expect((await read({ attempt: "one" })).records).toHaveLength(4);
    expect(
      (await read({ attempt: "one", after: c.cursor, through: c.cursor }))
        .records,
    ).toEqual([]);
    expect(Object.isFrozen(first.records[0]!.value.entry)).toBe(true);
    await expect(read({ attempt: "absent" })).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      read({ attempt: "one", after: { ...a.cursor, digest: digest("wrong") } }),
    ).rejects.toMatchObject({ code: "cursor-mismatch" });
    await expect(
      read({
        attempt: "one",
        through: { ...a.cursor, digest: digest("wrong") },
      }),
    ).rejects.toMatchObject({ code: "cursor-mismatch" });
    await expect(
      read({ attempt: "one", through: { ...a.cursor, position: 50 } }),
    ).rejects.toMatchObject({ code: "cursor-mismatch" });
    await expect(
      read({
        attempt: "one",
        after: a.cursor,
        through: { ...a.cursor, position: 50 },
      }),
    ).rejects.toMatchObject({ code: "cursor-mismatch" });
  } finally {
    store.close();
  }
});

describe("journal integrity", () => {
  test("refuses missing, reordered, noncanonical, disconnected, and substituted records", async () => {
    const store = openSqliteAttemptStore(":memory:");
    try {
      const a = await createBeginAttempt(store.creator)({
        attempt: "one",
        request,
      });
      await createAppendAttemptEvent(store.appender)({
        after: a.cursor,
        event,
      });
      const valid = await store.source.read("one", -1, null, 32);
      const broken = JSON.parse(valid.records[1]!);
      broken.value.previous = digest("wrong predecessor");
      const other = JSON.parse(valid.records[0]!);
      other.value.attempt = "other";
      const cases = [
        { ...valid, records: valid.records.slice(1) },
        { ...valid, records: [...valid.records].reverse() },
        {
          ...valid,
          records: [
            JSON.stringify(JSON.parse(valid.records[0]!), null, 2),
            valid.records[1]!,
          ],
        },
        { ...valid, records: [valid.records[0]!, canonical(broken)] },
        { ...valid, records: [canonical(other), valid.records[1]!] },
        {
          ...valid,
          records: [valid.records[0]!, valid.records[1]!, valid.records[1]!],
        },
        { ...valid, head: null },
        { ...valid, head: "x".repeat(16_385) },
        { ...valid, anchor: valid.records[0]! },
      ];
      for (const value of cases) {
        const read = createReadAttempt({
          async read() {
            return value;
          },
        });
        await expect(read({ attempt: "one" })).rejects.toMatchObject({
          code: "integrity",
        });
      }
    } finally {
      store.close();
    }
  });

  test("source failures propagate unchanged; malformed acknowledgements cannot claim fresh commits", async () => {
    const failure = new Error("storage offline");
    await expect(
      createBeginAttempt({
        async createIfAbsent() {
          throw failure;
        },
      })({ attempt: "one", request }),
    ).rejects.toBe(failure);
    await expect(
      createReadAttempt({
        async read() {
          throw failure;
        },
      })({ attempt: "one" }),
    ).rejects.toBe(failure);
    const after = readAttemptCursor({
      attempt: "one",
      position: 0,
      digest: digest("head"),
    });
    for (const value of [
      null,
      {},
      { kind: "appended", text: "unexpected" },
      { kind: "existing", text: "corrupt" },
    ]) {
      const sink = {
        async appendIfHead() {
          return value;
        },
      } as AttemptAppender;
      await expect(
        createAppendAttemptEvent(sink)({ after, event }),
      ).rejects.toMatchObject({ code: "integrity" });
    }
    const source = {
      async read() {
        return { head: null };
      },
    } as unknown as AttemptSource;
    await expect(
      createReadAttempt(source)({ attempt: "one" }),
    ).rejects.toMatchObject({ code: "integrity" });
  });
});
