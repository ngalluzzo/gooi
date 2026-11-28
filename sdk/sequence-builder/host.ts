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
import { openSqliteAttemptStore } from "@gooi/attempts/sqlite";
import { attemptRequest } from "@gooi/attempts/run";
import { createHost, type Host } from "@gooi/host";
import type { Artifact, Contract } from "@gooi/kernel/types";
import { canonical } from "@gooi/kernel/value";
import { USE } from "@gooi/sequence";
import { openInstallation } from "./installation.ts";
import { readCompilerManifest } from "./manifest.ts";

/** Run bounded operations from one installation with a shared artifact store and attempt journal. */
export async function withInstalledCompilers<T>(
  directory: string,
  filename: string,
  use: (installed: {
    host: Host;
    compile(
      input: Artifact,
      output: Contract,
    ): Promise<{ output: Artifact; ref: ArtifactRef; attempt: string }>;
  }) => T | Promise<T>,
): Promise<T> {
  const artifacts = openSqliteArtifactStore(filename);
  try {
    const journal = openSqliteAttemptStore(filename);
    try {
      const putArtifact = createPutArtifact(artifacts.sink);
      const getArtifact = createGetArtifact(artifacts.source);
      const installation = await openInstallation(directory);
      const { compilerRefs, resolveCompiler } =
        await installation.buildTools(putArtifact, getArtifact);
      const compilerPins = compilerRefs.filter(
        (ref) => canonical(ref.contract) !== canonical(USE),
      );
      const manifests = await Promise.all(
        compilerPins.map(
          async (ref) =>
            readCompilerManifest(await getArtifact(ref)).native.value,
        ),
      );
      const host = createHost({
        putArtifact,
        getArtifact,
        resolveExecutable: resolveCompiler,
        beginAttempt: createBeginAttempt(journal.creator),
        appendAttemptEvent: createAppendAttemptEvent(journal.appender),
        readAttempt: createReadAttempt(journal.source),
      });
      async function compile(input: Artifact, output: Contract) {
        const operation = canonical({ input: input.contract, output });
        const matches = manifests.filter(
          (item) => canonical(item.operation) === operation,
        );
        if (matches.length !== 1)
          throw Error(
            "Expected one installed compiler for " +
              operation +
              ", found " +
              matches.length,
          );
        const { build, entry } = matches[0];
        const request = await host.putArtifact(
          attemptRequest({
            executor: { build, entry },
            input: await host.putArtifact(input),
          }),
        );
        const attempt = crypto.randomUUID();
        const outcome = await host.runAttempt({ attempt, request });
        if (outcome.kind === "error") throw outcome.error;
        if (outcome.kind !== "result")
          throw Error("Compiler attempt already exists: " + attempt);
        if (outcome.result.claims.some((claim) => claim.verdict !== "passed"))
          throw Error("Compiler refused the input");
        const product = outcome.result.artifact;
        return {
          output: product,
          ref: await host.putArtifact(product),
          attempt,
        };
      }

      return await use({ host, compile });
    } finally {
      journal.close();
    }
  } finally {
    artifacts.close();
  }
}
