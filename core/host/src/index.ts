import type { GetArtifact, PutArtifact } from "@gooi/artifacts";
import type { ReadAttempt } from "@gooi/attempts";
import {
  createRunAttempt,
  type RunAttempt,
  type RunAttemptCapabilities,
} from "@gooi/attempts/run";

/** Required capabilities are supplied by trusted bootstrap. Their resource
 * scopes, installation policy, and lifetimes belong to that bootstrap. */
export interface HostRequirements extends RunAttemptCapabilities {
  readonly readAttempt: ReadAttempt;
}

/** Public capabilities of the composition. Each can be passed independently to
 * another consumer. Executable handles and journal writes are not exported. */
export interface Host {
  readonly putArtifact: PutArtifact;
  readonly getArtifact: GetArtifact;
  readonly runAttempt: RunAttempt;
  readonly readAttempt: ReadAttempt;
}

/** Assemble existing capabilities. Construction performs no I/O or execution.
 * The runner retains its original outcomes, errors, and uncertainty semantics. */
export function createHost(required: HostRequirements): Host {
  const putArtifact = required.putArtifact.bind(required);
  const getArtifact = required.getArtifact.bind(required);
  const readAttempt = required.readAttempt.bind(required);
  const runAttempt = createRunAttempt({
    putArtifact,
    getArtifact,
    beginAttempt: required.beginAttempt.bind(required),
    appendAttemptEvent: required.appendAttemptEvent.bind(required),
    resolveExecutable: required.resolveExecutable.bind(required),
  });
  return Object.freeze({ putArtifact, getArtifact, runAttempt, readAttempt });
}
