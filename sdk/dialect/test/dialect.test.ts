import { expect, expectTypeOf, test } from "bun:test";
import {
  dialect,
  DialectReadError,
  operation,
  type TypedContract,
} from "@gooi/dialect";
import { contribute } from "@gooi/dialect/install";
import { invoke } from "@gooi/exchange";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";

const text = dialect({
  id: "urn:test:text",
  read(value) {
    if (typeof value !== "string") throw new TypeError("Expected text");
    return value;
  },
});

// An ordinary result contract works without declaring another dialect.
const count = {
  contract: { id: "urn:test:count", version: 2 },
  read(value: unknown) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw new Error("Expected count");
    return value;
  },
} satisfies TypedContract<number>;

test("selecting the dialect out of band preserves a reader's native document", () => {
  const source = Object.freeze({ mark: "text", usermeta: { label: "été" } });
  const chart = dialect({
    id: "urn:test:chart",
    read(input) {
      if (typeof input !== "object" || input === null || !("mark" in input))
        throw Error("Missing mark");
      return input;
    },
  });
  expect(chart.read(source)).toBe(source);
  expect(Object.hasOwn(source, "$schema")).toBe(false);
  expect(() =>
    dialect({ id: "urn:test:chart", version: 0, read: chart.read }),
  ).toThrow();
});

test("operation inference comes from its endpoints, including an ordinary output contract", () => {
  const length = operation({ id: "length", from: text, to: count }, (value) => {
    expectTypeOf(value).toEqualTypeOf<string>();
    return value.length;
  });
  expectTypeOf(length("abc")).toEqualTypeOf<number>();
  expect(text.contract).toEqual({ id: "urn:test:text", version: 1 });
  expect(length(text.read("abc"))).toBe(3);
  expect(length.signature).toEqual({
    input: text.contract,
    output: count.contract,
  });
});

// tsc checks these calls without executing intentionally invalid programs.
function invalidTypes() {
  // @ts-expect-error Output must match the chosen contract.
  operation({ id: "invalid", from: text, to: count }, (input) => input);
  // @ts-expect-error Asynchronous results are subject to the same contract.
  operation({ id: "invalid", from: text, to: count }, async (input) => input);
  // @ts-expect-error Input comes from the reader.
  operation({ id: "invalid", from: text, to: count }, (input: number) => input);
  const length = operation(
    { id: "length", from: text, to: count },
    (input) => input.length,
  );
  // @ts-expect-error A direct call takes a native value of the input dialect.
  length(123);
}

test("reader failures identify the dialect; a valid but unsupported input keeps the author's error", async () => {
  const unsupported = new Error("Multiline input is outside this analysis");
  const firstLineOnly = operation(
    { id: "line-length", from: text, to: count },
    (value) => {
      if (value.includes("\n")) throw unsupported;
      return value.length;
    },
  );
  expect(() => text.read(false)).toThrow(DialectReadError);
  try {
    text.read(false);
  } catch (error) {
    expect(error).toMatchObject({
      contract: text.contract,
      cause: expect.any(TypeError),
    });
  }
  expect(() => firstLineOnly(text.read("a\nb"))).toThrow(unsupported);
  await expect(firstLineOnly.runValue(false)).rejects.toBeInstanceOf(
    DialectReadError,
  );
  await expect(firstLineOnly.runValue("a\nb")).rejects.toBe(unsupported);
});

test("native values can cross the artifact boundary using a reader and writer", async () => {
  const integer = dialect({
    id: "urn:test:integer",
    version: 3,
    async read(value) {
      if (typeof value !== "string") throw Error("Expected decimal text");
      return BigInt(value);
    },
    write: (value) => value.toString(),
  });
  expectTypeOf(integer.read("17")).toEqualTypeOf<Promise<bigint>>();
  const addOne = operation(
    { id: "add-one", from: integer, to: integer },
    async (value) => {
      expectTypeOf(value).toEqualTypeOf<bigint>();
      return value + 1n;
    },
  );
  expectTypeOf(addOne(17n)).toEqualTypeOf<Promise<bigint>>();
  expect(await addOne(await integer.read("17"))).toBe(18n);
  await expect(integer.read("!")).rejects.toBeInstanceOf(DialectReadError);
  const [{ implementation }] = contribute(
    digest("add-one fixture"),
    addOne,
  ).runtime();
  const result = await invoke(implementation, artifact(integer.contract, "17"));
  expect(result.artifact).toEqual(artifact(integer.contract, "18"));
  expect(result.claims[0]?.verdict).toBe("passed");
  await expect(
    invoke(implementation, artifact({ ...integer.contract, version: 2 }, "17")),
  ).rejects.toMatchObject({ code: "contract-mismatch" });
});

test("typed output is still checked when publishing a kernel value", async () => {
  const invalid = operation(
    { id: "negative", from: text, to: count },
    () => -1,
  );
  const [{ implementation }] = contribute(
    digest("negative fixture"),
    invalid,
  ).runtime();
  await expect(
    invoke(implementation, artifact(text.contract, "ok")),
  ).rejects.toThrow("Expected count");
});
