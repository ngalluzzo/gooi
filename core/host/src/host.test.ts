import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGetArtifact,
  createPutArtifact,
  type ArtifactRef,
} from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import {
  createAppendAttemptEvent,
  createBeginAttempt,
  createReadAttempt,
} from "@gooi/attempts";
import {
  attemptRequest,
  AttemptRecordingError,
  RESULT,
} from "@gooi/attempts/run";
import { openSqliteAttemptStore } from "@gooi/attempts/sqlite";
import { edge } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
  type ResolvedExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import type { Receipt } from "@gooi/sequence";
import { openExampleHost } from "../examples/bootstrap.js";
import { publishProgram } from "../examples/program.js";
import { createHost, type HostRequirements } from "./index.js";

const TEXT = { id: "urn:test:host-text", version: 1 };
const executor = { build: digest("trusted host test build"), entry: "work" };
function resources(entries: readonly ResolvedExecutable[] = []) {
  const artifacts = openSqliteArtifactStore(":memory:");
  const journal = openSqliteAttemptStore(":memory:");
  const required = {
    putArtifact: createPutArtifact(artifacts.sink),
    getArtifact: createGetArtifact(artifacts.source),
    beginAttempt: createBeginAttempt(journal.creator),
    appendAttemptEvent: createAppendAttemptEvent(journal.appender),
    readAttempt: createReadAttempt(journal.source),
    resolveExecutable: createResolveExecutable(createInstalledCatalog(entries)),
  } satisfies HostRequirements;
  return {
    required,
    close() {
      journal.close();
      artifacts.close();
    },
  };
}

test("the public host composes a saved nested sequence without exposing its execution or journal ports", async () => {
  const installation = openExampleHost(":memory:");
  try {
    const { host } = installation;
    expect(Object.keys(host).sort()).toEqual([
      "getArtifact",
      "putArtifact",
      "readAttempt",
      "runAttempt",
    ]);
    expect(Object.isFrozen(host)).toBe(true);
    const request = await publishProgram({ putArtifact: host.putArtifact });
    const outcome = await host.runAttempt({ attempt: "nested", request });
    if (outcome.kind !== "result") throw new Error("Expected result");
    const receipt = outcome.result.artifact.value as unknown as Receipt;
    expect(receipt.status).toBe("completed");
    expect(receipt.output!.value).toBe("Hello, Maya");
    expect(receipt.steps[0]!.execution!.steps.map((step) => step.id)).toEqual([
      "normalize",
      "format",
    ]);
    expect(await host.getArtifact(outcome.resultRef)).toEqual(
      artifact(RESULT, outcome.result),
    );
    expect((await host.readAttempt({ attempt: "nested" })).head).toEqual(
      outcome.cursor,
    );
    expect((await host.runAttempt({ attempt: "nested", request })).kind).toBe(
      "existing",
    );
  } finally {
    installation.close();
  }
});

test("an exported host capability participates in an independent executable on another host", async () => {
  const archiveResources = resources();
  const archiveHost = createHost(archiveResources.required);
  const ARCHIVED = { id: "urn:test:host-archived-note", version: 1 };
  const REFERENCE = { id: "urn:test:host-artifact-reference", version: 1 };
  // This contribution only receives the archive's publication capability. It
  // has no archive reader, executable resolver, or journal writer.
  const publication = { putArtifact: archiveHost.putArtifact };
  const storeNote = edge(
    {
      operation: { input: TEXT, output: REFERENCE },
      claim: { id: "urn:test:host-note-stored", version: 1 },
      scope: "Stored the note through the supplied publisher",
    },
    (input) =>
      publication.putArtifact(artifact(ARCHIVED, { note: input.value })),
  );
  const runnerResources = resources([
    { ref: executor, implementation: storeNote },
  ]);
  try {
    const runner = createHost(runnerResources.required);
    const input = await runner.putArtifact(
      artifact(TEXT, "reuse this capability"),
    );
    const request = await runner.putArtifact(
      attemptRequest({ executor, input }),
    );
    const outcome = await runner.runAttempt({
      attempt: "archive-note",
      request,
    });
    if (outcome.kind !== "result") throw new Error("Expected result");
    const stored = outcome.result.artifact.value as unknown as ArtifactRef;
    expect(await archiveHost.getArtifact(stored)).toEqual(
      artifact(ARCHIVED, { note: "reuse this capability" }),
    );
    await expect(runner.getArtifact(stored)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(
      (await runner.readAttempt({ attempt: "archive-note" })).records,
    ).toHaveLength(3);
    await expect(
      archiveHost.readAttempt({ attempt: "archive-note" }),
    ).rejects.toMatchObject({ code: "not-found" });
  } finally {
    runnerResources.close();
    archiveResources.close();
  }
});

test("host assembly captures supplied methods, preserves receivers, and performs no construction-time I/O", async () => {
  const operation = { input: TEXT, output: TEXT };
  const implementation = edge(
    {
      operation,
      claim: { id: "urn:test:host-copy", version: 1 },
      scope: "Copied text",
    },
    (input) => input.value,
  );
  const backing = resources([{ ref: executor, implementation }]);
  try {
    const required = { ...backing.required };
    const originalPut = required.putArtifact;
    let writes = 0;
    required.putArtifact = async function (raw) {
      expect(this).toBe(required);
      writes++;
      return originalPut(raw);
    };
    const host = createHost(required);
    expect(writes).toBe(0);
    required.putArtifact = async () => {
      throw new Error("replaced method");
    };
    required.getArtifact = async () => {
      throw new Error("replaced reader");
    };
    required.resolveExecutable = async () => {
      throw new Error("replaced resolver");
    };
    const input = await host.putArtifact(artifact(TEXT, "owned methods"));
    const request = await host.putArtifact(attemptRequest({ executor, input }));
    const result = await host.runAttempt({ attempt: "captured", request });
    expect(result.kind).toBe("result");
    expect(writes).toBe(5); // Two caller publications plus dispatch, result, terminal event.
    expect((await host.getArtifact(input)).value).toBe("owned methods");
  } finally {
    backing.close();
  }
});

test("recording failure crosses the host boundary with the original result and cause intact", async () => {
  let effects = 0;
  const implementation = edge(
    {
      operation: { input: TEXT, output: TEXT },
      claim: { id: "urn:test:host-effect", version: 1 },
      scope: "Performed one operation",
    },
    () => {
      effects++;
      return "effect completed";
    },
  );
  const backing = resources([{ ref: executor, implementation }]);
  const storageFailure = new Error("result storage unavailable");
  try {
    const host = createHost({
      ...backing.required,
      async putArtifact(raw) {
        if ((raw as { contract: { id: string } }).contract.id === RESULT.id)
          throw storageFailure;
        return backing.required.putArtifact(raw);
      },
    });
    const input = await host.putArtifact(artifact(TEXT, "input"));
    const request = await host.putArtifact(attemptRequest({ executor, input }));
    let failure: unknown;
    try {
      await host.runAttempt({ attempt: "uncertain", request });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AttemptRecordingError);
    const error = failure as AttemptRecordingError;
    expect(error.cause).toBe(storageFailure);
    expect(error.stage).toBe("record-result");
    if (error.observation.kind !== "result")
      throw new Error("Lost the observed result");
    expect(error.observation.result.artifact.value).toBe("effect completed");
    expect(
      (await host.readAttempt({ attempt: "uncertain" })).head.position,
    ).toBe(1);
    expect(
      (await host.runAttempt({ attempt: "uncertain", request })).kind,
    ).toBe("existing");
    expect(effects).toBe(1);
  } finally {
    backing.close();
  }
});

test("publication, execution, and inspection work as independent processes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gooi-host-processes-"));
  const database = join(directory, "host.sqlite");
  const script = new URL("../examples/local.ts", import.meta.url).pathname;
  async function child(mode: string, input?: unknown) {
    const worker = Bun.spawn(
      [process.execPath, script, mode, database, "independent"],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    if (input !== undefined) worker.stdin.write(JSON.stringify(input));
    worker.stdin.end();
    const [out, error, exit] = await Promise.all([
      new Response(worker.stdout).text(),
      new Response(worker.stderr).text(),
      worker.exited,
    ]);
    if (exit !== 0) throw new Error(error);
    return JSON.parse(out);
  }
  try {
    const request = await child("publish");
    expect((await child("run", request)).outcome).toBe("result");
    const history = await child("read");
    expect(
      history.map(
        (item: { observation: { kind: string } }) => item.observation.kind,
      ),
    ).toEqual(["opened", "dispatch-intended", "result-recorded"]);
    expect(history[0].observation.request).toEqual(request);
    expect((await child("run", request)).outcome).toBe("existing");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
