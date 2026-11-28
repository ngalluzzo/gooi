import { readArtifactRef } from "@gooi/artifacts";
import type { ResolvedExecutable } from "@gooi/executables";
import { artifact, readArtifact } from "@gooi/kernel/evidence";
import type { Contract, Value } from "@gooi/kernel/types";
import { canonical, digest } from "@gooi/kernel/value";
import { reference, type ExactRef } from "@gooi/sequence";

/** A native entry declares the action and the path to its actual resource value. */
export interface NativeCapability {
  readonly action: Contract;
  readonly resource: Contract;
  readonly inputPath: readonly string[];
}

export function readCapabilities(
  raw: readonly NativeCapability[],
): readonly NativeCapability[] {
  if (!Array.isArray(raw) || !raw.length)
    throw new Error("Expected one or more native capabilities");
  return Object.freeze(
    raw.map(({ action, resource, inputPath }) => {
      if (
        !Array.isArray(inputPath) ||
        !inputPath.every((k) => typeof k === "string")
      )
        throw new Error("Expected a capability resource input path");
      return Object.freeze({
        action: artifact(action, null).contract,
        resource: artifact(resource, null).contract,
        inputPath: Object.freeze([...inputPath]),
      });
    }),
  );
}

export type GrantPolicy = ReturnType<typeof readGrants>;

/** Grant identity includes both the versioned action and the complete resource ref. */
export function readGrants(raw: unknown) {
  if (!Array.isArray(raw)) throw new Error("Expected an array of gooi.grants");
  const exact = new Set<string>();
  for (const grant of raw) {
    if (
      !grant ||
      typeof grant !== "object" ||
      Object.keys(grant).length !== 2 ||
      !Object.hasOwn(grant, "action") ||
      !Object.hasOwn(grant, "resource")
    )
      throw new Error("Expected a grant with action and resource");
    const action = artifact(grant.action, null).contract;
    const resource = readArtifactRef(grant.resource);
    exact.add(canonical({ action, resource }));
  }
  return {
    allows: (action: Contract, resource: ExactRef) =>
      exact.has(canonical({ action, resource })),
  };
}

export function requireGrant(
  policy: GrantPolicy,
  action: Contract,
  resource: ExactRef,
) {
  if (!policy.allows(action, resource))
    throw new Error(
      `Capability denied: ${action.id} v${action.version} on ${resource.digest}`,
    );
}

export function guardExecutable(
  executable: ResolvedExecutable,
  capabilities: readonly NativeCapability[],
  currentPolicy: () => Promise<GrantPolicy>,
): ResolvedExecutable {
  const { ref, implementation } = executable;
  const run = implementation.run.bind(implementation);
  // A protected pin cannot accidentally resolve to the older unrestricted native entry.
  const build = digest({ kind: "gooi.guarded-runtime/1", ref, capabilities });
  return {
    ref: { build, entry: ref.entry },
    implementation: {
      operation: implementation.operation,
      inputSchema: implementation.inputSchema,
      async run(raw) {
        const input = readArtifact(raw);
        const policy = await currentPolicy();
        for (const { action, resource, inputPath } of capabilities) {
          let value: Value = input.value;
          for (const key of inputPath) {
            if (
              !value ||
              typeof value !== "object" ||
              !Object.hasOwn(value, key)
            )
              throw new Error(
                "Missing capability resource input for " + action.id,
              );
            value = (value as Record<string, Value>)[key]!;
          }
          requireGrant(policy, action, reference(artifact(resource, value)));
        }
        return run(input);
      },
    },
  };
}
