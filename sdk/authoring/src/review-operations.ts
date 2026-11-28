import type { ArtifactRef } from "@gooi/artifacts";
import {
  attemptRequest,
  createRunAttempt,
  type Diagnostic,
  type RunAttemptCapabilities,
} from "@gooi/attempts/run";
import {
  createInstalledCatalog,
  createResolveExecutable,
  type ExecutableRef,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import type { Contract, Value } from "@gooi/kernel/types";
import { canonical } from "@gooi/kernel/value";
import {
  EXACT_MATCH,
  STRUCTURAL_DIFF,
  EXAMPLE_CHECK,
  EXAMPLE_VERDICT,
  OUTPUT_COMPARISON,
  STRUCTURAL_CHANGES,
  contribution,
  isChangeList,
  type Change,
  type ExampleCheckInput,
  type OutputComparisonInput,
} from "@gooi/review-defaults";
import { loadValue } from "./workspace.js";

export interface Example {
  readonly input: ArtifactRef;
  readonly expect?: ArtifactRef;
  readonly check?: ExecutableRef;
}
export interface ReviewObservation {
  readonly request: ArtifactRef;
  readonly attempt: string;
  readonly output: ArtifactRef | null;
  readonly diagnostic: Diagnostic | null;
  readonly failureStage?: "prepare" | "invoke" | "claims";
}

export interface ExampleReview extends ReviewObservation {
  readonly passed: boolean;
  readonly check?: ReviewObservation;
}

export function createReviewRunner(capabilities: RunAttemptCapabilities) {
  const run = createRunAttempt(capabilities);
  const { getArtifact: get, putArtifact: put } = capabilities;

  // Omitted pins use the provider bundled with this SDK, even on hosts that
  // only resolve the app's own operations. Explicit pins use the host resolver.
  const runDefault = createRunAttempt({
    ...capabilities,
    resolveExecutable: createResolveExecutable(
      createInstalledCatalog(contribution.compilers({ get })),
    ),
  });

  async function observe(
    request: ArtifactRef,
    execute = run,
  ): Promise<ReviewObservation> {
    const attempt = crypto.randomUUID();
    const outcome = await execute({ attempt, request });
    if (outcome.kind === "existing")
      throw Error("Attempt already exists: " + attempt);
    if (outcome.kind === "error") {
      return {
        request,
        attempt,
        output: null,
        diagnostic: outcome.diagnostic,
        failureStage: outcome.stage,
      };
    }
    const refused = outcome.result.claims.filter((c) => c.verdict !== "passed");
    if (refused.length) {
      return {
        request,
        attempt,
        output: null,
        failureStage: "claims",
        diagnostic: {
          name: "ClaimFailure",
          message: refused
            .map((c) => c.contract.id + ": " + c.verdict)
            .join(", "),
        },
      };
    }
    return {
      request,
      attempt,
      output: await put(outcome.result.artifact),
      diagnostic: null,
    };
  }

  async function reviewOperation(
    selected: ExecutableRef | undefined,
    defaultPin: ExecutableRef,
    contract: Contract,
    value: unknown,
  ) {
    const input = await put(artifact(contract, value));
    const request = await put(
      attemptRequest({ executor: selected ?? defaultPin, input }),
    );
    return observe(request, selected ? run : runDefault);
  }

  return {
    observe,
    async checkExample(
      sample: Example,
      seen: ReviewObservation,
    ): Promise<ExampleReview> {
      if (seen.failureStage === "prepare") return { ...seen, passed: false };
      const input: ExampleCheckInput = {
        input: sample.input,
        expect: sample.expect ?? null,
        output: seen.output,
        diagnostic: seen.diagnostic,
      };
      const check = await reviewOperation(
        sample.check,
        EXACT_MATCH,
        EXAMPLE_CHECK,
        input,
      );
      if (!check.output) return { ...seen, passed: false, check };
      if (canonical(check.output.contract) === canonical(EXAMPLE_VERDICT)) {
        const value = await loadValue(get, check.output, EXAMPLE_VERDICT);
        if (
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          Object.hasOwn(value, "passed")
        ) {
          const { passed } = value as Readonly<Record<string, Value>>;
          if (typeof passed === "boolean") return { ...seen, passed, check };
        }
      }
      return {
        ...seen,
        passed: false,
        check: {
          ...check,
          diagnostic: {
            name: "InvalidExampleVerdict",
            message:
              "Expected an example-verdict v1 artifact with a boolean passed field",
          },
        },
      };
    },
    async compareOutputs(
      executor: ExecutableRef | undefined,
      before: ArtifactRef | null,
      after: ArtifactRef,
    ): Promise<{ changes: Change[]; comparison: ReviewObservation }> {
      const input: OutputComparisonInput = { before, after };
      const comparison = await reviewOperation(
        executor,
        STRUCTURAL_DIFF,
        OUTPUT_COMPARISON,
        input,
      );
      if (
        comparison.output &&
        canonical(comparison.output.contract) === canonical(STRUCTURAL_CHANGES)
      ) {
        const value = await loadValue(
          get,
          comparison.output,
          STRUCTURAL_CHANGES,
        );
        if (isChangeList(value)) return { changes: value, comparison };
        return {
          changes: [],
          comparison: {
            ...comparison,
            diagnostic: {
              name: "InvalidStructuralChanges",
              message:
                "Expected a list of changes with literal paths and before or after values",
            },
          },
        };
      }
      return { changes: [], comparison };
    },
  };
}
