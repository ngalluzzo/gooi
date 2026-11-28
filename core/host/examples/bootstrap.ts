import { createGetArtifact, createPutArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";
import {
  createAppendAttemptEvent,
  createBeginAttempt,
  createReadAttempt,
} from "@gooi/attempts";
import { openSqliteAttemptStore } from "@gooi/attempts/sqlite";
import { edge } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { createInterpreter } from "@gooi/sequence";
import { createHost } from "../src/index.js";
import {
  formatOperation,
  formatRef,
  interpreterRef,
  normalizeOperation,
  normalizeRef,
} from "./program.js";

/** Example-only installation. Bootstrap owns storage, code selection, language
 * adapters, and cleanup. None of these choices are hidden inside createHost. */
export function openExampleHost(filename: string) {
  const artifacts = openSqliteArtifactStore(filename);
  try {
    const journal = openSqliteAttemptStore(filename);
    try {
      const putArtifact = createPutArtifact(artifacts.sink);
      const getArtifact = createGetArtifact(artifacts.source);
      const normalize = edge(
        {
          operation: normalizeOperation,
          inputSchema: { type: "string" },
          claim: { id: "urn:example:host-normalized", version: 1 },
          scope: "Trimmed surrounding whitespace",
        },
        ({ value }) => (value as string).trim(),
      );
      const format = edge(
        {
          operation: formatOperation,
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              prefix: { type: "string" },
            },
            required: ["name", "prefix"],
            additionalProperties: false,
          },
          claim: { id: "urn:example:host-formatted", version: 1 },
          scope: "Prefixed the supplied name",
        },
        ({ value }) => {
          const fields = value as { name: string; prefix: string };
          return fields.prefix + fields.name;
        },
      );
      const resolveNative = createResolveExecutable(
        createInstalledCatalog([
          { ref: normalizeRef, implementation: normalize },
          { ref: formatRef, implementation: format },
        ]),
      );
      const interpreter = createInterpreter({
        artifact: getArtifact,
        async native({ value: { build, entry } }) {
          return (await resolveNative({ build, entry })).implementation;
        },
      });
      const host = createHost({
        putArtifact,
        getArtifact,
        resolveExecutable: createResolveExecutable(
          createInstalledCatalog([
            { ref: interpreterRef, implementation: interpreter },
          ]),
        ),
        beginAttempt: createBeginAttempt(journal.creator),
        appendAttemptEvent: createAppendAttemptEvent(journal.appender),
        readAttempt: createReadAttempt(journal.source),
      });
      return Object.freeze({
        host,
        close() {
          try {
            journal.close();
          } finally {
            artifacts.close();
          }
        },
      });
    } catch (error) {
      journal.close();
      throw error;
    }
  } catch (error) {
    artifacts.close();
    throw error;
  }
}
