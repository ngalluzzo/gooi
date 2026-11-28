import { invoke, type Implementation } from "@gooi/exchange";
import {
  artifact,
  artifactId,
  observe,
  readArtifact,
  readResult,
} from "@gooi/kernel/evidence";
import type { Artifact, Value } from "@gooi/kernel/types";
import { evaluate } from "./bind.js";
import { prepare, type Plan } from "./prepare.js";
import { ensure, readRequest, same } from "./read.js";
import {
  COMPLETION,
  RECEIPT,
  REQUEST,
  ReceiptError,
  SequenceError,
  type Attempt,
  type Issue,
  type Receipt,
  type Resolver,
} from "./types.js";

function errorIssue(
  error: unknown,
  phase: Issue["phase"],
  step: string | null,
): Issue {
  return {
    phase,
    code: error instanceof SequenceError ? error.code : `${phase}-error`,
    // Arbitrary thrown values are not serialized into public evidence.
    message:
      error instanceof Error
        ? error.message.slice(0, 2048).toWellFormed()
        : "Execution threw a non-Error value",
    step,
    verdict: phase === "invoke" ? "unknown" : "failed",
  };
}

async function execute(
  plan: Plan,
  input: Artifact,
  resolved: readonly Artifact[],
): Promise<Receipt> {
  const steps: Attempt[] = [];
  const outputs = new Map<string, Value>();
  const base = { use: plan.use, input, resolved, steps };
  for (const { step, ref, target } of plan.steps) {
    let callInput: Artifact;
    try {
      callInput = artifact(
        target.operation.input,
        evaluate(step.input, input.value, plan.use.settings, outputs),
      );
    } catch (error) {
      const issue = errorIssue(error, "binding", step.id);
      steps.push({
        id: step.id,
        target: ref,
        input: null,
        result: null,
        execution: null,
        issue,
      });
      return { ...base, status: "stopped", output: null, issue };
    }
    if (target.kind === "sequence") {
      // The outer receipt owns the complete resolution inventory.
      const execution = await execute(target.plan, callInput, []);
      const issue: Issue | null =
        execution.issue === null
          ? null
          : {
              phase: "sequence",
              code: "nested-stopped",
              message: `Nested sequence stopped at ${step.id}`,
              step: step.id,
              verdict: execution.issue.verdict,
            };
      steps.push({
        id: step.id,
        target: ref,
        input: callInput,
        result: null,
        execution,
        issue,
      });
      if (issue) return { ...base, status: "stopped", output: null, issue };
      outputs.set(step.id, execution.output!.value);
    } else {
      try {
        const result = await invoke(target.implementation, callInput);
        const problem = result.claims.some(
          (claim) => claim.verdict !== "passed",
        );
        const issue: Issue | null = problem
          ? {
              phase: "claims",
              code: "non-passing-claims",
              message: "Every returned claim must pass before continuing",
              step: step.id,
              verdict: result.claims.some((claim) => claim.verdict === "failed")
                ? "failed"
                : "unknown",
            }
          : null;
        steps.push({
          id: step.id,
          target: ref,
          input: callInput,
          result,
          execution: null,
          issue,
        });
        if (issue) return { ...base, status: "stopped", output: null, issue };
        outputs.set(step.id, result.artifact.value);
      } catch (error) {
        const issue = errorIssue(error, "invoke", step.id);
        steps.push({
          id: step.id,
          target: ref,
          input: callInput,
          result: null,
          execution: null,
          issue,
        });
        return { ...base, status: "stopped", output: null, issue };
      }
    }
  }
  const last = steps.at(-1)!;
  return {
    ...base,
    status: "completed",
    output: last.result?.artifact ?? last.execution!.output!,
    issue: null,
  };
}

/** An ordinary exchange implementation: configured request in, complete receipt out. */
export function createInterpreter(resolver: Resolver): Implementation {
  // Own resolver methods for this interpreter. Resolution data is owned per invocation.
  const host: Resolver = {
    artifact: resolver.artifact.bind(resolver),
    native: resolver.native.bind(resolver),
  };
  const operation = Object.freeze({ input: REQUEST, output: RECEIPT });
  return Object.freeze({
    operation,
    async run(rawInput: Artifact) {
      const source = readArtifact(rawInput);
      const { use, input } = readRequest(source);
      const resolved = new Map<string, Artifact>();
      let receipt: Receipt;
      let plan: Plan;
      try {
        plan = await prepare(use, host, resolved);
        ensure(
          same(input.contract, plan.operation.input),
          "contract-mismatch",
          "Input differs from the sequence's declared input contract",
        );
      } catch (error) {
        receipt = {
          use,
          input,
          resolved: [...resolved.values()],
          status: "stopped",
          steps: [],
          output: null,
          issue: errorIssue(error, "prepare", null),
        };
        return finish(source, receipt);
      }
      receipt = await execute(plan, input, [...resolved.values()]);
      return finish(source, receipt);
    },
  });

  function finish(input: Artifact, receipt: Receipt) {
    const owned = freezeReceipt(receipt);
    try {
      const output = artifact(RECEIPT, owned);
      const boundary = (a: Artifact) =>
        observe(a, a.contract, "artifact-id", artifactId(a));
      return readResult(
        {
          artifact: output,
          claims: [
            {
              contract: COMPLETION,
              scope:
                "Completed the configured sequence in order, with every native call returning admitted, passing claims. This does not independently verify their truth.",
              from: [boundary(input)],
              to: [boundary(output)],
              verdict: owned.issue?.verdict ?? "passed",
              witness: null,
            },
          ],
        },
        operation,
        input,
      );
    } catch (error) {
      throw new ReceiptError(owned, error);
    }
  }
}

// Inputs, uses, resolved artifacts and native results are already owned by their
// readers. Freeze only the records and arrays constructed during execution.
function freezeReceipt(receipt: Receipt): Receipt {
  return Object.freeze({
    ...receipt,
    resolved: Object.freeze([...receipt.resolved]),
    issue: receipt.issue && Object.freeze(receipt.issue),
    steps: Object.freeze(
      receipt.steps.map((step) =>
        Object.freeze({
          ...step,
          issue: step.issue && Object.freeze(step.issue),
          execution: step.execution && freezeReceipt(step.execution),
        }),
      ),
    ),
  });
}
