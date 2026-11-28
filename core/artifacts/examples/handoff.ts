import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactId } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import { createGetArtifact, createPutArtifact } from "../src/index.js";
import {
  openSqliteArtifactReader,
  openSqliteArtifactStore,
} from "../src/sqlite.js";

const [mode, filename] = Bun.argv.slice(2);
if (mode === "put" || mode === "get") {
  if (!filename) throw new Error("A database filename is required");
  const input: unknown = await Bun.stdin.json();
  if (mode === "put") {
    const store = openSqliteArtifactStore(filename);
    try {
      console.log(JSON.stringify(await createPutArtifact(store.sink)(input)));
    } finally {
      store.close();
    }
  } else {
    const reader = openSqliteArtifactReader(filename);
    try {
      console.log(
        JSON.stringify(await createGetArtifact(reader.source)(input)),
      );
    } finally {
      reader.close();
    }
  }
} else {
  // Only this consumer knows the sequence language. Neither capability nor the
  // SQLite adapter imports its reader, follows dependencies, or executes code.
  const { native, sequence, reference, readInput, readSequence } =
    await import("@gooi/sequence");
  const DATA = { id: "urn:example:handoff-data", version: 1 };
  const operation = { input: DATA, output: DATA };
  const manifest = native({
    operation,
    build: digest("example echo build"),
    entry: "echo",
  });
  const definition = sequence({
    operation,
    settingsSchema: { type: "object", additionalProperties: false },
    requires: {},
    steps: [
      { id: "echo", target: { ref: reference(manifest) }, input: readInput() },
    ],
  });
  const directory = await mkdtemp(join(tmpdir(), "gooi-artifact-handoff-"));
  const database = join(directory, "artifacts.sqlite");
  async function child(action: string, input: unknown) {
    const worker = Bun.spawn(
      [process.execPath, import.meta.path, action, database],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    worker.stdin.write(JSON.stringify(input));
    worker.stdin.end();
    const [output, errors, code] = await Promise.all([
      new Response(worker.stdout).text(),
      new Response(worker.stderr).text(),
      worker.exited,
    ]);
    if (code !== 0) throw new Error(errors);
    return JSON.parse(output);
  }
  try {
    const ref = await child("put", definition);
    // The producer has exited before this independent read-only process starts.
    const loaded = readSequence(await child("get", ref));
    if (artifactId(loaded) !== ref.digest)
      throw new Error("Identity changed across the handoff");
    console.log(
      JSON.stringify(
        {
          published: ref,
          recovered: artifactId(loaded),
          steps: loaded.value.steps.map((step) => step.id),
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
