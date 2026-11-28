import { readResult } from "@gooi/kernel/evidence";
import type { Result } from "@gooi/kernel/types";
import { execute } from "./execute.js";
import type { Implementation } from "./types.js";

export type { Implementation } from "./types.js";
export { edge, type EdgeOptions } from "./edge.js";
export { checkInput, InputError } from "./schema.js";
export { path, type PathWitness } from "./path.js";

/** Execute once against owned inputs and admit the result without choosing an acceptance policy. */
export async function invoke(
  implementation: Implementation,
  rawInput: unknown,
): Promise<Result> {
  return execute(implementation, rawInput, async (input, operation) =>
    readResult(await implementation.run(input), operation, input),
  );
}
