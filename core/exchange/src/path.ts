import { inspectEvidence } from "@gooi/kernel/compose";
import { readOperation } from "@gooi/kernel/evidence";
import type {
  Artifact,
  Contract,
  EvidenceInspection,
  Stage,
} from "@gooi/kernel/types";
import { boundary } from "./edge.js";
import { execute } from "./execute.js";
import { invoke } from "./invoke.js";
import { ownInputSchema } from "./schema.js";
import type { Implementation } from "./types.js";

const PATH = Object.freeze({ id: "urn:gooi:exchange:path", version: 1 });
const same = (a: Contract, b: Contract) =>
  a.id === b.id && a.version === b.version;
const show = (c: Contract) => `${c.id}@${c.version}`;

/** All admitted leaf claims and their inspection, in invocation order. */
export type PathWitness = EvidenceInspection;

type Runner = (input: Artifact, stages: Stage[]) => Promise<Artifact>;
// Only paths created here can contribute leaf stages directly. A claim's
// contract or witness never authorizes treating arbitrary code as a path.
const paths = new WeakMap<Implementation, Runner>();

/** Run edges in order, passing each output to the next edge. The path owns a
 * snapshot of the first step's input schema and retains all leaf steps' evidence.
 * Nested paths keep their invocation checks; evidence is inspected once at the outer
 * boundary. Its verdict summarizes traces starting at the first step. Any failed
 * trace yields failed, all passed traces yield passed, and otherwise unknown. */
export function path(...steps: Implementation[]): Implementation {
  if (!steps.length) throw new Error("A path needs at least one edge");
  steps.forEach((step, i) => {
    const before = steps[i - 1];
    if (before && !same(before.operation.output, step.operation.input))
      throw new Error(
        `Step ${i + 1} takes ${show(step.operation.input)} but step ${i} gives ${show(before.operation.output)}`,
      );
  });
  const operation = readOperation({
    input: steps[0]!.operation.input,
    output: steps.at(-1)!.operation.output,
  });
  const schema = steps[0]!.inputSchema;
  const inputSchema = schema === undefined ? undefined : ownInputSchema(schema);
  const run: Runner = async (input, stages) => {
    let current = input;
    for (const step of steps) {
      const nested = paths.get(step);
      if (nested) {
        const result = await execute(step, current, async (input) => ({
          artifact: await nested(input, stages),
        }));
        current = result.artifact;
      } else {
        const result = await invoke(step, current);
        stages.push({ claims: result.claims });
        current = result.artifact;
      }
    }
    return current;
  };
  const implementation = Object.freeze({
    operation,
    ...(inputSchema === undefined ? {} : { inputSchema }),
    async run(input: Artifact) {
      const stages: Stage[] = [];
      const current = await run(input, stages);
      const witness: PathWitness = inspectEvidence(stages);
      const { traces } = witness;
      const verdict = traces.every((t) => t.verdict === "passed")
        ? "passed"
        : traces.some((t) => t.verdict === "failed")
          ? "failed"
          : "unknown";
      return {
        artifact: current,
        claims: [
          {
            contract: PATH,
            scope: `Ran ${stages.length} edges in order, each output feeding the next. The verdict summarizes traces starting at step 1. Any failed trace yields failed, all passed traces yield passed, and otherwise the verdict is unknown.`,
            from: [boundary(input, operation.input)],
            to: [boundary(current, operation.output)],
            verdict,
            witness,
          },
        ],
      };
    },
  });
  paths.set(implementation, run);
  return implementation;
}
