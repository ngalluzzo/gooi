import type { GetArtifact, PutArtifact } from "@gooi/artifacts";
import { attemptRequest } from "@gooi/attempts/run";
import {
  ExecutableError,
  createResolveExecutable,
  type ExecutableRef,
  type ResolveExecutable,
  type ResolvedExecutable,
} from "@gooi/executables";
import { artifact, artifactId, readArtifact } from "@gooi/kernel/evidence";
import type { Operation, Value } from "@gooi/kernel/types";
import { canonical, snapshot } from "@gooi/kernel/value";
import { openInstallation } from "@gooi/sequence-builder/installation";

export interface InstalledOperation {
  readonly provider: string;
  readonly ref: ExecutableRef;
  readonly operation: Operation;
  readonly inputSchema?: Value;
}
type Installation = Pick<
  Awaited<ReturnType<typeof openInstallation>>,
  "definitionRefs" | "compilerCatalog" | "runtimeEntries" | "resolveRuntime"
>;

async function discoverDefinitions(
  installed: Installation,
  get: GetArtifact,
  put: PutArtifact,
) {
  const entries = await installed.definitionRefs(put);
  return Object.freeze(
    await Promise.all(
      entries.map(async (entry) => {
        const doc = readArtifact(await get(entry.ref));
        if (
          artifactId(doc) !== entry.ref.digest ||
          canonical(doc.contract) !== canonical(entry.ref.contract)
        )
          throw Error(
            "Artifact differs from the pinned revision: " + entry.ref.digest,
          );
        return Object.freeze({ ...entry, artifact: doc });
      }),
    ),
  );
}

/** Enumerate installed operations and artifacts and pin provider-defined requests. */
export async function openDiscovery(
  deployment: string | Installation,
  { get, put }: { get: GetArtifact; put: PutArtifact },
) {
  const installed =
    typeof deployment === "string"
      ? await openInstallation(deployment)
      : deployment;
  const definitions = await discoverDefinitions(installed, get, put);
  const { resolveCompiler, compilerEntries } = await installed.compilerCatalog(
    put,
    get,
  );
  const operations: InstalledOperation[] = [];
  const registrations = new Map<string, ResolvedExecutable | null>();
  async function advertise(
    entries: { provider: string; ref: ExecutableRef }[],
    resolve: ResolveExecutable,
  ) {
    for (const { provider, ref } of entries) {
      const executable = await resolve(ref);
      const key = canonical(executable.ref);
      // Runtime and compiler catalogs are independently scoped. A bare attempt pin
      // must identify exactly one entry across both, even if signatures coincide.
      registrations.set(key, registrations.has(key) ? null : executable);
      const { operation, inputSchema } = executable.implementation;
      operations.push(
        Object.freeze({
          provider,
          ref: executable.ref,
          operation,
          ...(inputSchema === undefined ? {} : { inputSchema }),
        }),
      );
    }
  }
  await advertise(installed.runtimeEntries, installed.resolveRuntime);
  await advertise(compilerEntries, resolveCompiler);
  const resolveExecutable = createResolveExecutable({
    async lookup(ref) {
      const registration = registrations.get(canonical(ref));
      if (registration === null)
        throw new ExecutableError(
          "duplicate-registration",
          "Ambiguous runtime and compiler pin: " + canonical(ref),
        );
      return registration ?? null;
    },
  });
  return {
    definitions,
    operations: Object.freeze(operations),
    resolveExecutable,
    async request(ref: ExecutableRef, value: unknown) {
      const owned = snapshot(value);
      const { ref: executor, implementation } = await resolveExecutable(ref);
      const input = await put(artifact(implementation.operation.input, owned));
      return put(attemptRequest({ executor, input }));
    },
  };
}
