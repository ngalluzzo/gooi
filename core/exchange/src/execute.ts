import { readArtifact, readOperation } from "@gooi/kernel/evidence";
import { KernelError } from "@gooi/kernel/errors";
import type { Artifact, Operation } from "@gooi/kernel/types";
import { checkInput } from "./schema.js";
import type { Implementation } from "./types.js";

/** Keep invocation checks around both leaf execution and known nested paths. */
export async function execute<T extends { readonly artifact: Artifact }>(
  implementation: Implementation,
  rawInput: unknown,
  run: (input: Artifact, operation: Operation) => Promise<T>,
): Promise<T> {
  const operation = readOperation(implementation.operation);
  const input = readArtifact(rawInput);
  if (
    input.contract.id !== operation.input.id ||
    input.contract.version !== operation.input.version
  ) {
    throw new KernelError(
      "contract-mismatch",
      "Input artifact contract differs from the operation",
    );
  }
  const inputSchema = implementation.inputSchema;
  if (inputSchema !== undefined) checkInput(inputSchema, input.value);
  const result = await run(input, operation);
  if (
    result.artifact.contract.id !== operation.output.id ||
    result.artifact.contract.version !== operation.output.version
  ) {
    throw new KernelError(
      "contract-mismatch",
      "Invocation artifact contracts differ from the operation",
    );
  }
  return result;
}
