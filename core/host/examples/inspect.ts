import type { GetArtifact } from "@gooi/artifacts";
import type { ReadAttempt, ReadInput } from "@gooi/attempts";
import { readAttemptEvent } from "@gooi/attempts/run";

/** An independent consumer. Its supplied object has no execution or write methods. */
export async function inspectAttempt(
  {
    getArtifact,
    readAttempt,
  }: { readonly getArtifact: GetArtifact; readonly readAttempt: ReadAttempt },
  attempt: string,
) {
  let query: ReadInput | null = { attempt, limit: 2 };
  const events: unknown[] = [];
  while (query) {
    const page = await readAttempt(query);
    for (const record of page.records) {
      const entry = record.value.entry;
      events.push({
        position: record.value.position,
        observation:
          entry.kind === "opened"
            ? entry
            : readAttemptEvent(await getArtifact(entry.event)),
      });
    }
    query = page.next;
  }
  return events;
}
