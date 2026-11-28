import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import { edge, invoke } from "@gooi/exchange";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import {
  configure,
  createInterpreter,
  native,
  readInput,
  readUse,
  request,
  sequence,
  type Receipt,
} from "@gooi/sequence";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "../src/index.js";

const TEXT = { id: "urn:example:executable-text", version: 1 };
const operation = { input: TEXT, output: TEXT };

// This bootstrap trusts its imports. These demo identifiers are placeholders
// for digests of deployed builds; resolution does not authenticate code bytes.
const normalizeRef = {
  build: digest("demo normalization build"),
  entry: "normalize",
};
const interpreterRef = {
  build: digest("demo sequence build"),
  entry: "interpret",
};
const normalize = edge(
  {
    operation,
    inputSchema: { type: "string" },
    claim: { id: "urn:example:normalized-text", version: 1 },
    scope: "Removed surrounding whitespace",
  },
  ({ value }) => (value as string).trim(),
);

const directory = await mkdtemp(join(tmpdir(), "gooi-executables-"));
try {
  const storage = openSqliteArtifactStore(join(directory, "artifacts.sqlite"));
  try {
    const putArtifact = createPutArtifact(storage.sink);
    const getArtifact = createGetArtifact(storage.source);
    const resolveNative = createResolveExecutable(
      createInstalledCatalog([
        { ref: normalizeRef, implementation: normalize },
      ]),
    );

    // The manifest and configured composition are ordinary stored artifacts.
    const manifestRef = await putArtifact(
      native({ operation, ...normalizeRef }),
    );
    const definitionRef = await putArtifact(
      sequence({
        operation,
        settingsSchema: { type: "object", additionalProperties: false },
        requires: { normalizer: operation },
        steps: [
          {
            id: "normalize",
            target: { requirement: "normalizer" },
            input: readInput(),
          },
        ],
      }),
    );
    const useRef = await putArtifact(
      configure({
        definition: definitionRef,
        settings: {},
        bindings: { normalizer: manifestRef },
      }),
    );

    // Language knowledge is confined to this consumer-side adapter. The
    // interpreter receives only artifact reads and its scoped native resolver.
    const interpreter = createInterpreter({
      artifact: getArtifact,
      async native({ value: { build, entry } }) {
        return (await resolveNative({ build, entry })).implementation;
      },
    });
    const resolveRoot = createResolveExecutable(
      createInstalledCatalog([
        { ref: interpreterRef, implementation: interpreter },
      ]),
    );

    const input = artifact(TEXT, "  available to the next composition  ");
    const direct = await invoke(
      (await resolveNative(normalizeRef)).implementation,
      input,
    );
    const use = readUse(await getArtifact(useRef));
    const root = await resolveRoot(interpreterRef);
    const result = await invoke(root.implementation, request(use.value, input));
    const receipt = result.artifact.value as unknown as Receipt;
    const receiptRef = await putArtifact(result.artifact);
    console.log(
      JSON.stringify(
        {
          executable: root.ref,
          configuredUse: useRef,
          directOutput: direct.artifact.value,
          sequence: { status: receipt.status, output: receipt.output?.value },
          receipt: receiptRef,
        },
        null,
        2,
      ),
    );
  } finally {
    storage.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
