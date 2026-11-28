import { ensure, fields, readAttemptId } from "./admit.js";
import {
  cursorOf,
  decodeRecord,
  readAttemptCursor,
  sameCursor,
} from "./record.js";
import {
  AttemptJournalError,
  JOURNAL_LIMITS,
  type AttemptSource,
  type ReadAttempt,
} from "./types.js";

export function createReadAttempt(source: AttemptSource): ReadAttempt {
  const read = source.read.bind(source);
  return async (raw) => {
    const v = fields(raw, ["attempt"], ["after", "through", "limit"]);
    const attempt = readAttemptId(v.attempt);
    const after = Object.hasOwn(v, "after") ? readAttemptCursor(v.after) : null;
    const through = Object.hasOwn(v, "through")
      ? readAttemptCursor(v.through)
      : null;
    const limit = Object.hasOwn(v, "limit") ? v.limit : 32;
    ensure(
      typeof limit === "number" &&
        Number.isInteger(limit) &&
        limit >= 1 &&
        limit <= JOURNAL_LIMITS.page,
      "Invalid journal page size",
    );
    ensure(
      (!after || after.attempt === attempt) &&
        (!through || through.attempt === attempt),
      "Cursors must belong to the requested attempt",
    );
    ensure(
      !after || !through || after.position <= through.position,
      "Page starts beyond its pinned head",
    );
    const rawPage = await read(
      attempt,
      after?.position ?? -1,
      through?.position ?? null,
      limit,
    );
    let page: ReturnType<typeof fields>;
    try {
      page = fields(rawPage, ["head", "anchor", "records"]);
    } catch (cause) {
      throw new AttemptJournalError("integrity", "Invalid journal page", {
        cause,
      });
    }
    if (page.head === null) {
      if (
        (!through && page.anchor !== null) ||
        !Array.isArray(page.records) ||
        page.records.length
      )
        throw new AttemptJournalError(
          "integrity",
          "An absent head cannot have records",
        );
      throw new AttemptJournalError(
        through ? "cursor-mismatch" : "not-found",
        "Attempt head was not found",
      );
    }
    const head = cursorOf(decodeRecord(page.head));
    if (head.attempt !== attempt)
      throw new AttemptJournalError(
        "integrity",
        "Source returned another attempt",
      );
    if (through && !sameCursor(head, through))
      throw new AttemptJournalError(
        "cursor-mismatch",
        "Pinned head differs from stored history",
      );
    if (after) {
      if (
        page.anchor === null ||
        !sameCursor(cursorOf(decodeRecord(page.anchor)), after) ||
        after.position > head.position
      )
        throw new AttemptJournalError(
          "cursor-mismatch",
          "Page cursor differs from stored history",
        );
    } else if (page.anchor !== null)
      throw new AttemptJournalError("integrity", "Unexpected page anchor");
    const count = Math.min(limit, head.position - (after?.position ?? -1));
    if (!Array.isArray(page.records) || page.records.length !== count)
      throw new AttemptJournalError(
        "integrity",
        "Journal page has missing or excess records",
      );
    let previous = after;
    const records = page.records.map((text) => {
      const a = decodeRecord(text);
      if (
        a.value.attempt !== attempt ||
        a.value.position !== (previous?.position ?? -1) + 1 ||
        a.value.previous !== (previous?.digest ?? null)
      )
        throw new AttemptJournalError(
          "integrity",
          "Journal record order or predecessor differs",
        );
      previous = cursorOf(a);
      return a;
    });
    if (previous?.position === head.position && !sameCursor(previous, head))
      throw new AttemptJournalError(
        "integrity",
        "Page does not end at the advertised head",
      );
    const next =
      previous && previous.position < head.position
        ? Object.freeze({ attempt, after: previous, through: head, limit })
        : null;
    return Object.freeze({ head, records: Object.freeze(records), next });
  };
}
