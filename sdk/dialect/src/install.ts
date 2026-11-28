import type { PutArtifact } from "@gooi/artifacts";
import { edge } from "@gooi/exchange";
import { readExecutableRef } from "@gooi/executables";
import type { Digest } from "@gooi/kernel/types";
import { configure, native, readInput, sequence } from "@gooi/sequence";
import type { ArtifactOperation } from "./index.js";

/** Export the result as `contribution` at a provider's ./gooi-install subpath. */
export function contribute(
  build: Digest,
  first: ArtifactOperation,
  ...others: ArtifactOperation[]
) {
  const entries = Object.freeze(
    [first, ...others].map((op) => {
      const ref = readExecutableRef({ build, entry: op.id });
      const implementation = edge(
        {
          operation: op.signature,
          claim: { id: "urn:gooi:dialect:operation-applied", version: 1 },
          scope: `Applied ${op.id} and validated the encoded result with the output contract's reader.`,
        },
        (input) => op.runValue(input.value),
      );
      return Object.freeze({ ref, implementation });
    }),
  );
  return {
    runtime: () => entries,
    stages: ({ put }: { put: PutArtifact }) =>
      Promise.all(
        entries.map(async ({ ref, implementation }) => {
          const operation = implementation.operation;
          const target = await put(native({ ...ref, operation }));
          const definition = await put(
            sequence({
              operation,
              settingsSchema: { type: "object", additionalProperties: false },
              requires: {},
              steps: [
                { id: "apply", target: { ref: target }, input: readInput() },
              ],
            }),
          );
          return configure({ definition, settings: {}, bindings: {} });
        }),
      ),
  };
}
