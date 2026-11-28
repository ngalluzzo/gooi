import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import {
  openSqliteArtifactReader,
  openSqliteArtifactStore,
} from "@gooi/artifacts/sqlite";
import { edge } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import {
  configure,
  createInterpreter,
  native,
  readInput,
  request,
  sequence,
} from "@gooi/sequence";
import {
  createAppendAttemptEvent,
  createBeginAttempt,
  createReadAttempt,
  type ReadInput,
} from "../src/index.js";
import {
  attemptRequest,
  createRunAttempt,
  readAttemptEvent,
} from "../src/run.js";
import {
  openSqliteAttemptReader,
  openSqliteAttemptStore,
} from "../src/sqlite.js";

async function run(filename: string, attempt: string) {
  const artifacts = openSqliteArtifactStore(filename);
  try {
    const journal = openSqliteAttemptStore(filename);
    try {
      const putArtifact = createPutArtifact(artifacts.sink),
        getArtifact = createGetArtifact(artifacts.source);
      const DATA = { id: "urn:example:attempt-text", version: 1 };
      const operation = { input: DATA, output: DATA };
      // Trusted demo bootstrap. Production installation must establish real
      // deployed build identities; these label digests are placeholders.
      const nativeRef = {
        build: digest("demo normalizer build"),
        entry: "normalize",
      };
      const executor = {
        build: digest("demo interpreter build"),
        entry: "interpret",
      };
      const implementation = edge(
        {
          operation,
          inputSchema: { type: "string" },
          claim: { id: "urn:example:trimmed", version: 1 },
          scope: "Trimmed surrounding whitespace",
        },
        ({ value }) => (value as string).trim(),
      );
      const resolveNative = createResolveExecutable(
        createInstalledCatalog([{ ref: nativeRef, implementation }]),
      );
      const target = await putArtifact(native({ operation, ...nativeRef }));
      const definition = await putArtifact(
        sequence({
          operation,
          settingsSchema: { type: "object", additionalProperties: false },
          requires: {},
          steps: [
            { id: "normalize", target: { ref: target }, input: readInput() },
          ],
        }),
      );
      const use = configure({ definition, settings: {}, bindings: {} });
      const input = await putArtifact(
        request(use.value, artifact(DATA, "  a recorded attempt  ")),
      );
      const rootRequest = await putArtifact(
        attemptRequest({ executor, input }),
      );
      const interpreter = createInterpreter({
        artifact: getArtifact,
        async native({ value: { build, entry } }) {
          return (await resolveNative({ build, entry })).implementation;
        },
      });
      const runAttempt = createRunAttempt({
        beginAttempt: createBeginAttempt(journal.creator),
        appendAttemptEvent: createAppendAttemptEvent(journal.appender),
        getArtifact,
        putArtifact,
        resolveExecutable: createResolveExecutable(
          createInstalledCatalog([
            { ref: executor, implementation: interpreter },
          ]),
        ),
      });
      const outcome = await runAttempt({ attempt, request: rootRequest });
      console.log(
        JSON.stringify(
          {
            attempt,
            outcome: outcome.kind,
            cursor: outcome.cursor,
            ...(outcome.kind === "result" ? { result: outcome.resultRef } : {}),
          },
          null,
          2,
        ),
      );
    } finally {
      journal.close();
    }
  } finally {
    artifacts.close();
  }
}

async function inspect(filename: string, attempt: string) {
  const journal = openSqliteAttemptReader(filename);
  try {
    const artifacts = openSqliteArtifactReader(filename);
    try {
      const readAttempt = createReadAttempt(journal.source),
        getArtifact = createGetArtifact(artifacts.source);
      let query: ReadInput | null = { attempt, limit: 2 };
      while (query) {
        const page = await readAttempt(query);
        for (const record of page.records) {
          const entry = record.value.entry;
          const observation =
            entry.kind === "opened"
              ? entry
              : readAttemptEvent(await getArtifact(entry.event));
          console.log(
            JSON.stringify({ position: record.value.position, observation }),
          );
        }
        query = page.next;
      }
    } finally {
      artifacts.close();
    }
  } finally {
    journal.close();
  }
}

const [mode = "demo", filename, attempt = "example-1"] = Bun.argv.slice(2);
if (mode === "demo") {
  const directory = await mkdtemp(join(tmpdir(), "gooi-attempt-demo-"));
  try {
    const database = join(directory, "host.sqlite");
    await run(database, attempt);
    await run(database, attempt); // Existing identity: no second invocation.
    await inspect(database, attempt);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} else {
  if (!filename || (mode !== "run" && mode !== "read"))
    throw new Error(
      "Usage: run.ts [demo | run DATABASE ATTEMPT | read DATABASE ATTEMPT]",
    );
  await (mode === "run" ? run : inspect)(filename, attempt);
}
