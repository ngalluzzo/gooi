import {
  readArtifactRef,
  type ArtifactRef,
  type GetArtifact,
  type PutArtifact,
} from "@gooi/artifacts";
import { invoke } from "@gooi/exchange";
import {
  readExecutableRef,
  type ExecutableRef,
  type ResolveExecutable,
  type ResolvedExecutable,
} from "@gooi/executables";
import {
  artifact,
  readArtifact,
  readOperation,
  readResult,
} from "@gooi/kernel/evidence";
import type { Artifact, Operation, Result } from "@gooi/kernel/types";
import { ensure, fields, readAttemptId } from "./admit.js";
import type {
  AppendAttemptEvent,
  AttemptCursor,
  BeginAttempt,
} from "./types.js";

export const REQUEST = Object.freeze({
  id: "urn:gooi:attempt:request",
  version: 1,
});
export const RESULT = Object.freeze({
  id: "urn:gooi:attempt:result",
  version: 1,
});
export const EVENT = Object.freeze({
  id: "urn:gooi:attempt:event",
  version: 1,
});
export interface AttemptRequest {
  readonly executor: ExecutableRef;
  readonly input: ArtifactRef;
}
export interface Diagnostic {
  readonly name: string;
  readonly message: string;
}
export type AttemptEvent =
  | {
      readonly kind: "dispatch-intended";
      readonly executor: ExecutableRef;
      readonly operation: Operation;
    }
  | { readonly kind: "result-recorded"; readonly result: ArtifactRef }
  | {
      readonly kind: "error-recorded";
      readonly stage: "prepare" | "invoke";
      readonly diagnostic: Diagnostic;
    };
export type InvocationObservation =
  | { readonly kind: "not-invoked" }
  | { readonly kind: "result"; readonly result: Result }
  | {
      readonly kind: "error";
      readonly stage: "prepare" | "invoke";
      readonly error: unknown;
    };
export type RunAttemptOutcome =
  | { readonly kind: "existing"; readonly cursor: AttemptCursor }
  | {
      readonly kind: "result";
      readonly cursor: AttemptCursor;
      readonly result: Result;
      readonly resultRef: ArtifactRef;
    }
  | {
      readonly kind: "error";
      readonly cursor: AttemptCursor;
      readonly stage: "prepare" | "invoke";
      readonly error: unknown;
      readonly diagnostic: Diagnostic;
    };
export type RunAttempt = (input: unknown) => Promise<RunAttemptOutcome>;
export interface RunAttemptCapabilities {
  readonly beginAttempt: BeginAttempt;
  readonly appendAttemptEvent: AppendAttemptEvent;
  readonly getArtifact: GetArtifact;
  readonly putArtifact: PutArtifact;
  readonly resolveExecutable: ResolveExecutable;
}

/** Runtime recovery information. This error is not portable evidence and must
 * never be treated as an instruction to invoke again. A write may have committed. */
export class AttemptRecordingError extends Error {
  override readonly name = "AttemptRecordingError";
  readonly observation: InvocationObservation;
  constructor(
    readonly attempt: string,
    readonly request: ArtifactRef,
    readonly stage: "begin" | "dispatch" | "record-result" | "record-error",
    readonly lastAcknowledged: AttemptCursor | null,
    observation: InvocationObservation,
    readonly resultRef: ArtifactRef | null,
    cause: unknown,
  ) {
    super(
      `Attempt recording failed during ${stage}; invocation must not be repeated automatically`,
      { cause },
    );
    this.observation = Object.freeze(observation);
  }
}

export function readAttemptRequest(raw: unknown): AttemptRequest {
  const a = readArtifact(raw);
  ensure(
    a.contract.id === REQUEST.id && a.contract.version === REQUEST.version,
    "Unsupported attempt request contract",
  );
  const v = fields(a.value, ["executor", "input"]);
  return Object.freeze({
    executor: readExecutableRef(v.executor),
    input: readArtifactRef(v.input),
  });
}
export function attemptRequest(value: AttemptRequest): Artifact {
  const a = artifact(REQUEST, value);
  readAttemptRequest(a);
  return a;
}
export function readAttemptEvent(raw: unknown): AttemptEvent {
  const a = readArtifact(raw);
  ensure(
    a.contract.id === EVENT.id && a.contract.version === EVENT.version,
    "Unsupported attempt event contract",
  );
  const value = fields(
    a.value,
    ["kind"],
    ["executor", "operation", "result", "stage", "diagnostic"],
  );
  if (value.kind === "dispatch-intended") {
    const v = fields(value, ["kind", "executor", "operation"]);
    readExecutableRef(v.executor);
    readOperation(v.operation);
  } else if (value.kind === "result-recorded") {
    const v = fields(value, ["kind", "result"]);
    const ref = readArtifactRef(v.result);
    ensure(
      ref.contract.id === RESULT.id && ref.contract.version === RESULT.version,
      "Expected a complete attempt result reference",
    );
  } else {
    const v = fields(value, ["kind", "stage", "diagnostic"]);
    ensure(
      v.kind === "error-recorded" &&
        (v.stage === "prepare" || v.stage === "invoke"),
      "Unsupported attempt event or stage",
    );
    const diagnostic = fields(v.diagnostic, ["name", "message"]);
    ensure(
      typeof diagnostic.name === "string" &&
        diagnostic.name.length <= 128 &&
        typeof diagnostic.message === "string" &&
        diagnostic.message.length <= 2048,
      "Invalid diagnostic",
    );
  }
  return value as unknown as AttemptEvent;
}
export function attemptEvent(value: AttemptEvent): Artifact {
  const a = artifact(EVENT, value);
  readAttemptEvent(a);
  return a;
}
/** Admission still requires the actual operation and input, just as exchange does. */
export function readAttemptResult(
  raw: unknown,
  operation: Operation,
  input: Artifact,
): Result {
  const a = readArtifact(raw);
  ensure(
    a.contract.id === RESULT.id && a.contract.version === RESULT.version,
    "Unsupported attempt result contract",
  );
  return readResult(a.value, operation, input);
}
function diagnose(error: unknown): Diagnostic {
  // Arbitrary thrown values, stacks, causes, and language-specific state remain
  // in-process. Even Error properties can be hostile accessors.
  let name = "Error",
    message = "Invocation threw an uninspectable value";
  try {
    if (error instanceof Error) {
      if (typeof error.name === "string")
        name = error.name.slice(0, 128).toWellFormed();
      if (typeof error.message === "string")
        message = error.message.slice(0, 2048).toWellFormed();
    }
  } catch {
    /* Keep the bounded fallback. */
  }
  return Object.freeze({ name, message });
}

/** One root invocation opportunity. Existing attempts are never resumed. The
 * supplied capabilities are trusted to honor their documented storage guarantees. */
export function createRunAttempt(
  capabilities: RunAttemptCapabilities,
): RunAttempt {
  const begin = capabilities.beginAttempt.bind(capabilities);
  const append = capabilities.appendAttemptEvent.bind(capabilities);
  const get = capabilities.getArtifact.bind(capabilities);
  const put = capabilities.putArtifact.bind(capabilities);
  const resolve = capabilities.resolveExecutable.bind(capabilities);
  return async (raw) => {
    const v = fields(raw, ["attempt", "request"]);
    const attempt = readAttemptId(v.attempt),
      requestRef = readArtifactRef(v.request);
    let cursor: AttemptCursor | null = null;
    let resultRef: ArtifactRef | null = null;
    const recordingError = (
      stage: AttemptRecordingError["stage"],
      observation: InvocationObservation,
      cause: unknown,
    ) =>
      new AttemptRecordingError(
        attempt,
        requestRef,
        stage,
        cursor,
        observation,
        resultRef,
        cause,
      );
    let opening: Awaited<ReturnType<BeginAttempt>>;
    try {
      opening = await begin({ attempt, request: requestRef });
    } catch (cause) {
      throw recordingError("begin", { kind: "not-invoked" }, cause);
    }
    cursor = opening.cursor;
    if (!opening.created) return Object.freeze({ kind: "existing", cursor });

    const recordEvent = async (event: AttemptEvent) => {
      const ref = await put(attemptEvent(event));
      const outcome = await append({ after: cursor!, event: ref });
      cursor = outcome.cursor;
      return outcome;
    };
    const recordError = async (
      stage: "prepare" | "invoke",
      error: unknown,
    ): Promise<RunAttemptOutcome> => {
      const diagnostic = diagnose(error);
      try {
        await recordEvent({ kind: "error-recorded", stage, diagnostic });
      } catch (cause) {
        throw recordingError(
          "record-error",
          { kind: "error", stage, error },
          cause,
        );
      }
      return Object.freeze({
        kind: "error" as const,
        cursor: cursor!,
        stage,
        error,
        diagnostic,
      });
    };

    let executable: ResolvedExecutable, input: Artifact;
    try {
      const request = readAttemptRequest(await get(requestRef));
      [input, executable] = await Promise.all([
        get(request.input),
        resolve(request.executor),
      ]);
    } catch (error) {
      return recordError("prepare", error);
    }
    try {
      const dispatch = await recordEvent({
        kind: "dispatch-intended",
        executor: executable.ref,
        operation: executable.implementation.operation,
      });
      if (!dispatch.appended)
        return Object.freeze({ kind: "existing", cursor: cursor! });
    } catch (cause) {
      throw recordingError("dispatch", { kind: "not-invoked" }, cause);
    }

    let result: Result;
    try {
      result = await invoke(executable.implementation, input);
    } catch (error) {
      return recordError("invoke", error);
    }
    try {
      resultRef = await put(artifact(RESULT, result));
      await recordEvent({ kind: "result-recorded", result: resultRef });
    } catch (cause) {
      throw recordingError("record-result", { kind: "result", result }, cause);
    }
    return Object.freeze({
      kind: "result",
      cursor: cursor!,
      result,
      resultRef,
    });
  };
}
