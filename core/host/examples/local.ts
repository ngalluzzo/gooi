import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import {
  openSqliteArtifactReader,
  openSqliteArtifactStore,
} from "@gooi/artifacts/sqlite";
import { createReadAttempt } from "@gooi/attempts";
import { openSqliteAttemptReader } from "@gooi/attempts/sqlite";
import type { RunAttemptOutcome } from "@gooi/attempts/run";
import type { Receipt } from "@gooi/sequence";
import { publishProgram } from "./program.js";
import { inspectAttempt } from "./inspect.js";

function summarize(outcome: RunAttemptOutcome) {
  return {
    outcome: outcome.kind,
    cursor: outcome.cursor,
    ...(outcome.kind === "result" ? { result: outcome.resultRef } : {}),
    ...(outcome.kind === "error"
      ? { stage: outcome.stage, diagnostic: outcome.diagnostic }
      : {}),
  };
}
async function inspect(filename: string, attempt: string) {
  const journal = openSqliteAttemptReader(filename);
  try {
    const artifacts = openSqliteArtifactReader(filename);
    try {
      return await inspectAttempt(
        {
          getArtifact: createGetArtifact(artifacts.source),
          readAttempt: createReadAttempt(journal.source),
        },
        attempt,
      );
    } finally {
      artifacts.close();
    }
  } finally {
    journal.close();
  }
}

const [mode = "demo", filename, attempt = "hello-1"] = Bun.argv.slice(2);
if (mode === "demo") {
  const directory = await mkdtemp(join(tmpdir(), "gooi-host-"));
  try {
    const database = join(directory, "host.sqlite");
    const { openExampleHost } = await import("./bootstrap.js");
    const installed = openExampleHost(database);
    try {
      const { host } = installed;
      // Pass only the capability this authoring composition requires.
      const request = await publishProgram({ putArtifact: host.putArtifact });
      const outcome = await host.runAttempt({ attempt, request });
      const repeated = await host.runAttempt({ attempt, request });
      console.log(
        JSON.stringify(
          {
            first: summarize(outcome),
            repeated: summarize(repeated),
            ...(outcome.kind === "result"
              ? {
                  greeting: (
                    outcome.result.artifact.value as unknown as Receipt
                  ).output?.value,
                }
              : {}),
          },
          null,
          2,
        ),
      );
    } finally {
      installed.close();
    }
    // This consumer runs after the execution resources have been closed.
    console.log(JSON.stringify(await inspect(database, attempt), null, 2));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} else {
  if (!filename || !["publish", "run", "read"].includes(mode))
    throw new Error(
      "Usage: local.ts [demo | publish DATABASE | run DATABASE ATTEMPT < request.json | read DATABASE ATTEMPT]",
    );
  if (mode === "publish") {
    const storage = openSqliteArtifactStore(filename);
    try {
      console.log(
        JSON.stringify(
          await publishProgram({
            putArtifact: createPutArtifact(storage.sink),
          }),
        ),
      );
    } finally {
      storage.close();
    }
  } else if (mode === "read") {
    console.log(JSON.stringify(await inspect(filename, attempt), null, 2));
  } else {
    const { openExampleHost } = await import("./bootstrap.js");
    const installed = openExampleHost(filename);
    try {
      console.log(
        JSON.stringify(
          summarize(
            await installed.host.runAttempt({
              attempt,
              request: await Bun.stdin.json(),
            }),
          ),
          null,
          2,
        ),
      );
    } finally {
      installed.close();
    }
  }
}
