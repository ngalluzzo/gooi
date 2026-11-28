export type Value =
  | null
  | boolean
  | number
  | string
  | readonly Value[]
  | { readonly [key: string]: Value };
export type Digest = `sha256:${string}`;

/** An exact reference to published semantics; the kernel does not resolve it. */
export interface Contract {
  readonly id: string;
  readonly version: number;
}

export interface Artifact {
  readonly contract: Contract;
  readonly value: Value;
}

export interface Observation {
  readonly contract: Contract;
  readonly key: string;
  readonly value: Value;
  readonly id: Digest;
  readonly artifact: Digest;
}

export type Verdict = "passed" | "failed" | "unknown";

export interface Claim {
  readonly contract: Contract;
  readonly scope: string;
  readonly from: readonly Observation[];
  readonly to: readonly Observation[];
  readonly verdict: Verdict;
  readonly witness: Value;
}

export interface Operation {
  readonly input: Contract;
  readonly output: Contract;
}

export interface Result {
  readonly artifact: Artifact;
  readonly claims: readonly Claim[];
}

export interface Stage {
  readonly claims: readonly Claim[];
}

export interface Trace {
  readonly claims: readonly Claim[];
  readonly verdict: Verdict | "missing";
  /** One-based stage number, or null when all connected claims passed. */
  readonly firstIssueStage: number | null;
  readonly missingStage: number | null;
}

export interface IndexedTrace extends Omit<Trace, "claims"> {
  /** Entry i is the zero-based claim index in stage i. */
  readonly claimIndices: readonly number[];
}

export interface EvidenceInspection {
  /** All admitted claims, including those absent from every trace. */
  readonly stages: readonly Stage[];
  /** Traces start at stage 1; missingStage records the first gap without skipping stages. */
  readonly traces: readonly IndexedTrace[];
  /** Claims absent from every trace. Stage numbers are one-based, claim indices zero-based. */
  readonly unconnected: readonly {
    readonly stage: number;
    readonly claimIndex: number;
  }[];
}
