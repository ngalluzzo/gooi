import type { Implementation } from "@gooi/exchange";
import type {
  Artifact,
  Contract,
  Digest,
  Operation,
  Result,
  Value,
} from "@gooi/kernel/types";

export const SEQUENCE = Object.freeze({
  id: "urn:gooi:sequence:definition",
  version: 1,
});
export const USE = Object.freeze({ id: "urn:gooi:sequence:use", version: 1 });
export const NATIVE = Object.freeze({
  id: "urn:gooi:sequence:native",
  version: 1,
});
export const REQUEST = Object.freeze({
  id: "urn:gooi:sequence:request",
  version: 1,
});
export const RECEIPT = Object.freeze({
  id: "urn:gooi:sequence:receipt",
  version: 1,
});
export const COMPLETION = Object.freeze({
  id: "urn:gooi:sequence:completion",
  version: 1,
});

/** Limits apply to the fully expanded invocation, before any implementation runs. */
export const SEQUENCE_LIMITS = Object.freeze({ steps: 128, depth: 8 });

export interface ExactRef {
  readonly contract: Contract;
  readonly digest: Digest;
}

/** Paths are literal member names; array indices use canonical decimal spelling. */
export type Binding =
  | { readonly kind: "literal"; readonly value: Value }
  | {
      readonly kind: "read";
      readonly from: "input" | "settings";
      readonly path: readonly string[];
    }
  | {
      readonly kind: "read";
      readonly from: "step";
      readonly step: string;
      readonly path: readonly string[];
    }
  | {
      readonly kind: "object";
      readonly fields: Readonly<Record<string, Binding>>;
    };

export type Target =
  { readonly ref: ExactRef } | { readonly requirement: string };
export interface Step {
  readonly id: string;
  readonly target: Target;
  readonly input: Binding;
}
export interface SequenceDefinition {
  readonly operation: Operation;
  readonly settingsSchema: Value;
  readonly requires: Readonly<Record<string, Operation>>;
  readonly steps: readonly Step[];
}
export interface SequenceUse {
  readonly definition: ExactRef;
  readonly settings: Readonly<Record<string, Value>>;
  readonly bindings: Readonly<Record<string, ExactRef>>;
}
export interface NativeDefinition {
  readonly operation: Operation;
  /** Digest of the installed executable build, verified by the host. */
  readonly build: Digest;
  readonly entry: string;
}
type Document<T> = {
  readonly contract: Contract;
  readonly value: T & Readonly<Record<string, Value>>;
};
export type DefinitionArtifact = Document<SequenceDefinition>;
export type UseArtifact = Document<SequenceUse>;
export type NativeArtifact = Document<NativeDefinition>;

export interface Resolver {
  /** Load decoded data. The interpreter checks its exact contract and digest. */
  artifact(ref: ExactRef): unknown | Promise<unknown>;
  /** Trusted host boundary: select authorized code for this exact build and entry. */
  native(definition: NativeArtifact): Implementation | Promise<Implementation>;
}

export interface Issue {
  readonly phase: "prepare" | "binding" | "invoke" | "claims" | "sequence";
  readonly code: string;
  readonly message: string;
  readonly step: string | null;
  readonly verdict: "failed" | "unknown";
}

export interface Attempt {
  readonly id: string;
  readonly target: ExactRef;
  /** Null means input binding failed before a call could be made. */
  readonly input: Artifact | null;
  /** Native results retain every admitted claim, regardless of connectivity. */
  readonly result: Result | null;
  /** A configured sequence retains its complete nested execution. */
  readonly execution: Receipt | null;
  readonly issue: Issue | null;
}

export interface Receipt {
  readonly use: SequenceUse;
  readonly input: Artifact;
  /** The outer receipt owns all resolved artifacts; nested receipts use an empty inventory. */
  readonly resolved: readonly Artifact[];
  readonly status: "completed" | "stopped";
  readonly steps: readonly Attempt[];
  /** Only a completed sequence exposes a final output. */
  readonly output: Artifact | null;
  readonly issue: Issue | null;
}

export class SequenceError extends Error {
  override readonly name = "SequenceError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Execution finished, but its complete record cannot fit in a kernel artifact.
 * The frozen in-process record remains available; retrying may repeat effects. */
export class ReceiptError extends Error {
  override readonly name = "ReceiptError";
  constructor(
    readonly receipt: Receipt,
    cause: unknown,
  ) {
    super(
      "The complete execution receipt could not be admitted as an artifact",
      { cause },
    );
  }
}
