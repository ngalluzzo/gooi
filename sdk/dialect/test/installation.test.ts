import { expect, test } from "bun:test";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { invoke } from "@gooi/exchange";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import { createInterpreter, request } from "@gooi/sequence";
import { dialect, operation } from "@gooi/dialect";
import { contribute } from "@gooi/dialect/install";

test("an installed dialect operation advertises a stage pinned to its runtime executable", async () => {
  const store = openSqliteArtifactStore(":memory:");
  try {
    const text = dialect({
      id: "urn:test:text",
      read(raw) {
        if (typeof raw !== "string") throw Error("Expected text");
        return raw;
      },
    });
    const build = digest("uppercase");
    const contribution = contribute(
      build,
      operation(
        {
          id: "uppercase",
          from: text,
          to: text,
        },
        (value) => value.toUpperCase(),
      ),
    );
    const [registered] = contribution.runtime();
    const put = createPutArtifact(store.sink),
      get = createGetArtifact(store.source);
    const [stage] = await contribution.stages({ put });
    const interpreter = createInterpreter({
      artifact: get,
      native: ({ value: { build, entry } }) => {
        expect({ build, entry }).toEqual(registered.ref);
        return registered.implementation;
      },
    });
    const receipt = await invoke(
      interpreter,
      request(
        stage.value,
        artifact(registered.implementation.operation.input, "hello"),
      ),
    );
    expect(receipt.artifact.value).toMatchObject({
      status: "completed",
      output: { value: "HELLO" },
    });
  } finally {
    store.close();
  }
});
