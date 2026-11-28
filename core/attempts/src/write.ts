import { readArtifactRef } from "@gooi/artifacts";
import { canonical } from "@gooi/kernel/value";
import { ensure, fields, readAttemptId } from "./admit.js";
import { cursorOf, decodeRecord, readAttemptCursor, record } from "./record.js";
import {
  AttemptJournalError,
  type AttemptAppender,
  type AttemptCreator,
  type AppendAttemptEvent,
  type BeginAttempt,
} from "./types.js";

export function createBeginAttempt(sink: AttemptCreator): BeginAttempt {
  const create = sink.createIfAbsent.bind(sink);
  return async (raw) => {
    const v = fields(raw, ["attempt", "request"]);
    const attempt = readAttemptId(v.attempt),
      request = readArtifactRef(v.request);
    const opening = record(attempt, 0, null, { kind: "opened", request });
    const text = canonical(opening);
    const existing = await create(attempt, text);
    if (existing !== null) {
      const old = decodeRecord(existing);
      if (old.value.attempt !== attempt || old.value.position !== 0)
        throw new AttemptJournalError(
          "integrity",
          "Source returned an opening from another journal position",
        );
      if (existing !== text)
        throw new AttemptJournalError(
          "conflict",
          "Attempt ID already names a different opening record",
        );
    }
    return Object.freeze({
      created: existing === null,
      cursor: cursorOf(opening),
    });
  };
}

export function createAppendAttemptEvent(
  sink: AttemptAppender,
): AppendAttemptEvent {
  const append = sink.appendIfHead.bind(sink);
  return async (raw) => {
    const v = fields(raw, ["after", "event"]);
    const after = readAttemptCursor(v.after),
      event = readArtifactRef(v.event);
    ensure(
      after.position < Number.MAX_SAFE_INTEGER,
      "Attempt position exhausted",
    );
    const next = record(after.attempt, after.position + 1, after.digest, {
      kind: "event",
      event,
    });
    const text = canonical(next);
    const acknowledgement = await append(after, text);
    let outcome: ReturnType<typeof fields>;
    try {
      outcome = fields(acknowledgement, ["kind"], ["text"]);
    } catch (cause) {
      throw new AttemptJournalError(
        "integrity",
        "Invalid append acknowledgement",
        { cause },
      );
    }
    if (outcome.kind === "existing" && Object.hasOwn(outcome, "text")) {
      const old = decodeRecord(outcome.text);
      if (
        old.value.attempt !== after.attempt ||
        old.value.position !== after.position + 1
      )
        throw new AttemptJournalError(
          "integrity",
          "Source returned a record from another journal position",
        );
      if (outcome.text !== text)
        throw new AttemptJournalError(
          "conflict",
          "The next attempt position already contains a different record",
        );
    } else if (outcome.kind === "conflict" && !Object.hasOwn(outcome, "text")) {
      throw new AttemptJournalError(
        "conflict",
        "The supplied cursor is not the current attempt head",
      );
    } else if (outcome.kind !== "appended" || Object.hasOwn(outcome, "text")) {
      throw new AttemptJournalError(
        "integrity",
        "Invalid append acknowledgement",
      );
    }
    return Object.freeze({
      appended: outcome.kind === "appended",
      cursor: cursorOf(next),
    });
  };
}
