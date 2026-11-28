import { readArtifactRef } from "@gooi/artifacts";
import { artifact, artifactId, readArtifact } from "@gooi/kernel/evidence";
import { canonical } from "@gooi/kernel/value";
import type { Digest } from "@gooi/kernel/types";
import { ensure, fields, position, readAttemptId } from "./admit.js";
import {
  AttemptJournalError,
  JOURNAL_LIMITS,
  RECORD,
  type AttemptCursor,
  type AttemptEntry,
  type AttemptRecord,
} from "./types.js";

function pin(raw: unknown): asserts raw is Digest {
  ensure(
    typeof raw === "string" && /^sha256:[a-f0-9]{64}$/u.test(raw),
    "Expected a SHA-256 digest",
  );
}
export function readAttemptCursor(raw: unknown): AttemptCursor {
  const v = fields(raw, ["attempt", "position", "digest"]);
  readAttemptId(v.attempt);
  position(v.position);
  pin(v.digest);
  return v as unknown as AttemptCursor;
}
export function readAttemptRecord(raw: unknown): AttemptRecord {
  const a = readArtifact(raw);
  ensure(
    a.contract.id === RECORD.id && a.contract.version === RECORD.version,
    "Unsupported attempt record contract",
  );
  const v = fields(a.value, ["attempt", "position", "previous", "entry"]);
  readAttemptId(v.attempt);
  position(v.position);
  if (v.position === 0) {
    ensure(v.previous === null, "An opening record has no predecessor");
    const entry = fields(v.entry, ["kind", "request"]);
    ensure(entry.kind === "opened", "The first record must open the attempt");
    readArtifactRef(entry.request);
  } else {
    pin(v.previous);
    const entry = fields(v.entry, ["kind", "event"]);
    ensure(entry.kind === "event", "Later records reference events");
    readArtifactRef(entry.event);
  }
  return a as AttemptRecord;
}
export function record(
  attempt: string,
  index: number,
  previous: Digest | null,
  entry: AttemptEntry,
): AttemptRecord {
  return readAttemptRecord(
    artifact(RECORD, { attempt, position: index, previous, entry }),
  );
}
export function cursorOf(a: AttemptRecord): AttemptCursor {
  return Object.freeze({
    attempt: a.value.attempt,
    position: a.value.position,
    digest: artifactId(a),
  });
}
export function sameCursor(a: AttemptCursor, b: AttemptCursor): boolean {
  return (
    a.attempt === b.attempt &&
    a.position === b.position &&
    a.digest === b.digest
  );
}
export function decodeRecord(raw: unknown): AttemptRecord {
  try {
    if (
      typeof raw !== "string" ||
      raw.length > JOURNAL_LIMITS.recordBytes ||
      new TextEncoder().encode(raw).length > JOURNAL_LIMITS.recordBytes
    )
      throw new Error("Invalid journal record size or encoding");
    const value = readAttemptRecord(JSON.parse(raw));
    if (canonical(value) !== raw)
      throw new Error("Journal records must use canonical JSON");
    return value;
  } catch (cause) {
    throw new AttemptJournalError(
      "integrity",
      "Invalid stored attempt record",
      { cause },
    );
  }
}
