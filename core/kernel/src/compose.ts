import { ensure } from "./assert.js";
import { canonical, snapshot } from "./data.js";
import { EVIDENCE_LIMITS, readClaim } from "./evidence.js";
import { boundary } from "./evidence-validation.js";
import type {
  Claim,
  EvidenceInspection,
  IndexedTrace,
  Stage,
  Trace,
  Value,
  Verdict,
} from "./types.js";

function rank(verdict: Verdict): number {
  switch (verdict) {
    case "passed":
      return 0;
    case "unknown":
      return 1;
    case "failed":
      return 2;
  }
  const unreachable: never = verdict;
  throw new Error(`Unknown verdict: ${unreachable}`);
}

/** Compose evidence starting at the first stage, retaining branches and missing continuations. */
export function compose(value: readonly Stage[]): readonly Trace[] {
  return composeTraces(readStages(value), (claims) => ({
    claims: Object.freeze(claims.map(({ claim }) => claim)),
  }));
}

/** Compose the same traces with references to claims in the supplied stages. */
export function composeIndexed(
  value: readonly Stage[],
): readonly IndexedTrace[] {
  return indexedTraces(readStages(value));
}

/** Inspect one bounded sequence: indexed traces (including gaps) and all
 * unconnected claims use the same admitted stages and composition limits. */
export function inspectEvidence(value: readonly Stage[]): EvidenceInspection {
  const stages = readStages(value);
  const traces = indexedTraces(stages);
  const connected = stages.map(() => new Set<number>());
  for (const trace of traces) {
    trace.claimIndices.forEach((claimIndex, stage) => {
      connected[stage]!.add(claimIndex);
    });
  }
  const unconnected = stages.flatMap(({ claims }, stage) =>
    claims.flatMap((_, claimIndex) =>
      connected[stage]!.has(claimIndex)
        ? []
        : [Object.freeze({ stage: stage + 1, claimIndex })],
    ),
  );
  return Object.freeze({
    stages,
    traces,
    unconnected: Object.freeze(unconnected),
  });
}

function indexedTraces(stages: readonly Stage[]): readonly IndexedTrace[] {
  return composeTraces(stages, (claims) => ({
    claimIndices: Object.freeze(claims.map(({ claimIndex }) => claimIndex)),
  }));
}

type Candidate = { claim: Claim; claimIndex: number; bytes: number };

function composeTraces<T extends object>(
  stages: readonly Stage[],
  project: (claims: readonly Candidate[]) => T,
): readonly (T & Omit<Trace, "claims">)[] {
  ensure(
    stages[0]!.claims.length > 0,
    "invalid-envelope",
    "The initial stage must contain claims",
  );
  type Pending = {
    claims: readonly Candidate[];
    missing: number | null;
    bytes: number;
  };
  let active: Pending[] = [];
  for (const [index, { claims: stageClaims }] of stages.entries()) {
    const indexed = stageClaims.map((claim, claimIndex) => ({
      claim,
      claimIndex,
      bytes: claimBytes(claim),
    }));
    const candidates = new Map<string, Candidate[]>();
    for (const candidate of indexed) {
      const signature = boundary(candidate.claim.from as unknown as Value),
        group = candidates.get(signature) ?? [];
      group.push(candidate);
      candidates.set(signature, group);
    }
    const next: Pending[] = [];
    let bytes = 0,
      claims = 0;
    function append(prior: Pending, candidate?: Candidate) {
      const size = prior.bytes + (candidate?.bytes ?? 0),
        count = prior.claims.length + Number(Boolean(candidate));
      bytes += size;
      claims += count;
      ensure(
        next.length < EVIDENCE_LIMITS.traces &&
          claims <= EVIDENCE_LIMITS.traceClaims &&
          bytes <= EVIDENCE_LIMITS.bytes,
        "limit-exceeded",
        "Evidence trace expansion exceeds its limits",
      );
      next.push({
        claims: candidate ? [...prior.claims, candidate] : prior.claims,
        missing: candidate ? null : (prior.missing ?? index + 1),
        bytes: size,
      });
    }
    if (index === 0) {
      for (const candidate of indexed)
        append({ claims: [], missing: null, bytes: 0 }, candidate);
    } else {
      for (const prior of active) {
        const matches =
          prior.missing === null
            ? candidates.get(
                boundary(prior.claims.at(-1)!.claim.to as unknown as Value),
              )
            : undefined;
        if (matches) for (const candidate of matches) append(prior, candidate);
        else append(prior);
      }
    }
    active = next;
  }
  return Object.freeze(
    active.map(({ claims, missing }) => {
      const first = claims.findIndex(({ claim }) => claim.verdict !== "passed");
      const strongest = claims.reduce<Verdict>(
        (current, { claim }) =>
          rank(claim.verdict) > rank(current) ? claim.verdict : current,
        "passed",
      );
      const verdict: Trace["verdict"] =
        strongest === "passed" && missing !== null ? "missing" : strongest;
      return Object.freeze({
        ...project(claims),
        missingStage: missing,
        firstIssueStage: first < 0 ? missing : first + 1,
        verdict,
      });
    }),
  );
}

type RecordValue = { readonly [key: string]: Value };
function readStages(value: unknown): readonly Stage[] {
  const stages = snapshot(value);
  ensure(
    Array.isArray(stages) && stages.length > 0,
    "invalid-envelope",
    "Composition requires stages",
  );
  ensure(
    stages.length <= EVIDENCE_LIMITS.stages,
    "limit-exceeded",
    "Too many stages",
  );
  let count = 0;
  return Object.freeze(
    stages.map((stage) => {
      // A stage projects claims from a result or another admitted record. Its other
      // metadata has no role in evidence composition or invocation validation.
      ensure(
        stage !== null && typeof stage === "object" && !Array.isArray(stage),
        "invalid-envelope",
        "Expected a stage record",
      );
      const v = stage as RecordValue;
      ensure(
        Array.isArray(v.claims),
        "invalid-envelope",
        "Stage claims must be an array",
      );
      ensure(
        (count += v.claims.length) <= EVIDENCE_LIMITS.claims,
        "limit-exceeded",
        "Too many claims",
      );
      return Object.freeze({ claims: Object.freeze(v.claims.map(readClaim)) });
    }),
  );
}

function claimBytes(claim: Claim): number {
  return new TextEncoder().encode(canonical(claim)).length;
}
