import type { PutArtifact } from "@gooi/artifacts";
import { attemptRequest } from "@gooi/attempts/run";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import {
  configure,
  native,
  object,
  readInput,
  readSetting,
  readStep,
  request,
  sequence,
} from "@gooi/sequence";

export const TEXT = { id: "urn:example:host-text", version: 1 };
export const FORMAT_INPUT = { id: "urn:example:host-format-input", version: 1 };
export const normalizeOperation = { input: TEXT, output: TEXT };
export const formatOperation = { input: FORMAT_INPUT, output: TEXT };
// Demo labels only. Trusted production installation must establish the actual
// deployed build digests, including dependencies.
export const normalizeRef = {
  build: digest("demo host native build"),
  entry: "normalize",
};
export const formatRef = { build: normalizeRef.build, entry: "format" };
export const interpreterRef = {
  build: digest("demo host interpreter build"),
  entry: "interpret",
};

/** Authoring is another composition, requiring only publication authority.
 * The configured greeting exposes TEXT → TEXT and becomes an outer step. */
export async function publishProgram(
  { putArtifact }: { readonly putArtifact: PutArtifact },
  name = "  Maya  ",
) {
  const normalize = await putArtifact(
    native({ operation: normalizeOperation, ...normalizeRef }),
  );
  const formatter = await putArtifact(
    native({ operation: formatOperation, ...formatRef }),
  );
  const greeting = await putArtifact(
    sequence({
      operation: normalizeOperation,
      settingsSchema: {
        type: "object",
        properties: { prefix: { type: "string" } },
        required: ["prefix"],
        additionalProperties: false,
      },
      requires: { formatter: formatOperation },
      steps: [
        { id: "normalize", target: { ref: normalize }, input: readInput() },
        {
          id: "format",
          target: { requirement: "formatter" },
          input: object({
            name: readStep("normalize"),
            prefix: readSetting("prefix"),
          }),
        },
      ],
    }),
  );
  const configured = await putArtifact(
    configure({
      definition: greeting,
      settings: { prefix: "Hello, " },
      bindings: { formatter },
    }),
  );
  const outer = await putArtifact(
    sequence({
      operation: normalizeOperation,
      settingsSchema: { type: "object", additionalProperties: false },
      requires: {},
      steps: [{ id: "greet", target: { ref: configured }, input: readInput() }],
    }),
  );
  const use = configure({ definition: outer, settings: {}, bindings: {} });
  const input = await putArtifact(request(use.value, artifact(TEXT, name)));
  return putArtifact(attemptRequest({ executor: interpreterRef, input }));
}
