import { expect, test } from "bun:test";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import { reference } from "@gooi/sequence";
import { guardExecutable, readCapabilities, readGrants } from "./capabilities";

test("a resolved native handle rechecks every required action against its actual inputs on every call", async () => {
  const type = (name: string) => ({ id: "urn:test:" + name, version: 1 });
  const target = type("resource"),
    copy = type("copy"),
    read = type("read"),
    write = type("write");
  const north = reference(artifact(target, "north")),
    south = reference(artifact(target, "south"));
  const capabilities = readCapabilities([
    { action: read, resource: target, inputPath: ["from"] },
    { action: write, resource: target, inputPath: ["to"] },
  ]);
  let grants = [
    { action: read, resource: north },
    { action: write, resource: south },
  ];
  let calls = 0;
  const entry = {
    ref: { build: digest("copy"), entry: "copy" },
    implementation: {
      operation: { input: copy, output: copy },
      async run() {
        calls++;
      },
    },
  };
  const guarded = guardExecutable(entry, capabilities, async () =>
    readGrants(grants),
  );
  const input = artifact(copy, { from: "north", to: "south" });
  expect(guarded.ref).not.toEqual(entry.ref);
  expect(
    guardExecutable(entry, [capabilities[0]!], async () => readGrants([])).ref,
  ).not.toEqual(guarded.ref);
  await guarded.implementation.run(input);
  grants = grants.slice(0, 1);
  await expect(guarded.implementation.run(input)).rejects.toThrow(
    "Capability denied: urn:test:write",
  );
  grants.push({ action: write, resource: north });
  await expect(guarded.implementation.run(input)).rejects.toThrow(
    "Capability denied: urn:test:write",
  );
  expect(calls).toBe(1);
});
