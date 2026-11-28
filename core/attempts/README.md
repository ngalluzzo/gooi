# @gooi/attempts

Three independent journal capabilities and a runner composed from explicit
capabilities. The journal records ordered observations of one attempt. The runner
records a root exchange invocation without interpreting its domain or language.

## Journal capabilities

| Factory                    | Capability input → output                                           | Required port            |
| -------------------------- | ------------------------------------------------------------------- | ------------------------ |
| `createBeginAttempt`       | `{ attempt, request }` → `{ created, cursor }`                      | Atomic create-if-absent  |
| `createAppendAttemptEvent` | `{ after, event }` → `{ appended, cursor }`                         | Atomic append-if-head    |
| `createReadAttempt`        | `{ attempt, after?, through?, limit? }` → `{ head, records, next }` | Consistent read snapshot |

`request` and `event` are exact artifact references. Publish their payloads with
`putArtifact` before referencing them; consumers use `getArtifact` to retrieve and
verify those payloads. The journal owns the ordering between references. It does
not fetch payloads, discover dependencies, interpret events, or execute code.

```ts
const beginAttempt = createBeginAttempt(journal.creator);
const appendAttemptEvent = createAppendAttemptEvent(journal.appender);
const readAttempt = createReadAttempt(journal.source);

const opened = await beginAttempt({
  attempt: "attempt-42",
  request: requestRef,
});
const appended = await appendAttemptEvent({
  after: opened.cursor,
  event: eventRef,
});
const page = await readAttempt({ attempt: "attempt-42" });
```

Attempt IDs are caller-supplied nonblank strings of at most 256 UTF-16 code units,
preserved literally. Two attempts may name the same request. Reusing an ID with
a different request conflicts. A repeated opening returns `created: false` and
the original opening cursor, even if the attempt has since advanced.

Records are immutable artifacts under `urn:gooi:attempt:record@1`, stored as
canonical JSON by the journal adapter. Position zero contains an `opened` entry
with the request reference and no predecessor. Later positions contain an `event`
entry and the preceding record's artifact digest. A cursor is
`{ attempt, position, digest }`; it identifies the whole record, including its
predecessor and event reference. Exported readers admit these structures.

Appending requires the exact current head. An occupied next slot returns its
existing text for comparison. An exact duplicate returns `appended: false` and
its original cursor, including after subsequent appends. A different record
conflicts; it is never overwritten or automatically rebased. Acknowledgements
follow commit. An error can occur after commit, so a rejected write has an
uncertain persistence outcome.

The read capability verifies canonical encoding, indexed identity, contiguous
positions, predecessor links, anchors, and the advertised page head. The first
page fixes the head. Pass the complete `page.next` query to continue that same
history while other writers append. Page sizes are 1–128, default 32. Positions
order records; timestamps are not invented. Hashes detect inconsistent content;
they do not authenticate the host, prove event truth, or prove that an untrusted
store disclosed its latest history.

## Storage ports

`AttemptCreator.createIfAbsent(attempt, text)` returns `null` after a new committed
opening, or the unchanged existing opening text. It must refuse replacement.

`AttemptAppender.appendIfHead(after, text)` returns `{ kind: "appended" }`,
`{ kind: "existing", text }`, or `{ kind: "conflict" }`. Slot inspection and
head comparison must happen atomically. A read followed by an unconditional
write is insufficient. Exact duplicate inspection precedes current-head checking.

`AttemptSource.read(attempt, afterPosition, throughPosition, limit)` returns
`{ head, anchor, records }` as canonical text from one consistent snapshot.
`afterPosition = -1` starts before the opening; `throughPosition = null` selects
the current head. Otherwise it selects the specified position. The anchor is the
record at `afterPosition`, or null when absent. Missing heads are null.

The capabilities capture supplied methods and own caller data before I/O. The
ports expose separate creation, append, and read authority for one store. The
caller can bind narrower wrappers for a particular attempt. Storage adapters
remain trusted for atomicity, isolation, and durability.

Malformed caller data raises kernel admission errors before storage access.
`AttemptJournalError` distinguishes `conflict`, `not-found`, `cursor-mismatch`,
and `integrity`. Storage exceptions propagate unchanged. There are no retries,
updates, deletions, mutable attempt statuses, or event-type lifecycle policies.

## Composed runner

Import the runner separately from `@gooi/attempts/run`:

```ts
const inputRef = await putArtifact(inputArtifact);
const requestRef = await putArtifact(
  attemptRequest({ executor, input: inputRef }),
);
const runAttempt = createRunAttempt({
  beginAttempt,
  appendAttemptEvent,
  getArtifact,
  putArtifact,
  resolveExecutable,
});
const outcome = await runAttempt({
  attempt: "attempt-42",
  request: requestRef,
});
```

`executor` is the exact `{ build, entry }` reference, including when it names a
sequence interpreter. Bootstrap binds the interpreter's resources before
installing it. Executable registration still trusts bootstrap to establish that
the loaded code belongs to its declared build.

The runner opens the attempt, retrieves its request/input and resolves its code,
commits a dispatch event, invokes once through exchange, preserves the complete
result or a bounded error diagnostic, and appends the outcome event.

| Document or event            | Meaning                                                                  |
| ---------------------------- | ------------------------------------------------------------------------ |
| `urn:gooi:attempt:request@1` | Exact root executable and input reference                                |
| `dispatch-intended`          | The runner recorded an intention to enter exchange invocation            |
| `result-recorded`            | An admitted result and every claim/witness were preserved                |
| `error-recorded`             | An error was observed during preparation or invocation                   |
| `urn:gooi:attempt:result@1`  | The complete exchange `Result`, including its output artifact and claims |

Events use `urn:gooi:attempt:event@1`. `attemptRequest` and `attemptEvent` construct
these documents; their corresponding readers admit them. `readAttemptResult`
requires the actual operation and input to admit recovered result evidence. A
result reference to only the output artifact is insufficient and is rejected by
the runner's event reader.

Outcomes are `existing`, `result`, or `error`. A returned result may contain failed
or unknown claims, or a sequence's stopped receipt. The runner retains all of it;
it does not decide whether to accept the operation's business outcome. On a
recorded error, the original thrown value also remains available in process.

Only a fresh opening followed by a fresh acknowledged dispatch append authorizes
this runner to invoke. Existing attempts return `existing` without resolution or
invocation. An already-present dispatch acknowledgement likewise cannot authorize
execution. An uncertain opening or dispatch write aborts before invocation.

## Recording failure and uncertainty

`AttemptRecordingError` separates recording failure from the observed invocation.
It contains the attempt ID, request reference, recording stage, last acknowledged
cursor, original storage error as `cause`, and an `observation`:

- `not-invoked`: this runner did not enter exchange invocation.
- `result`: the entire admitted result remains available in process.
- `error`: the original preparation/invocation error remains available in process.

If the complete result was stored successfully before a later failure, `resultRef`
also survives. A lost acknowledgement means the journal may already contain the
unacknowledged event. Inspect its history and retry the same recording operation
if appropriate; never infer permission to invoke from that retry. The error and
its live recovery information are not serializable artifacts.

A full result may be admissible at the exchange boundary but too large to fit
inside the additional storage envelope. That is a `record-result` failure; the
result remains on the error. No claims are dropped to make it fit. Chunked result
storage is not implemented. If the process then exits, unstored recovery data is
lost. The durable history preserves uncertainty.

An invocation error can follow an effect. A dispatch marker can precede a crash
before code runs. A missing terminal event establishes neither success nor
failure, and neither marker is a safe-retry signal. This runner performs no
automatic resumption or retries. A deliberate new execution needs a new attempt
ID; effect idempotency belongs to the operation/resource boundary.

The generic journal permits custom event artifacts and does not enforce terminal
states. Its writer is trusted to report observations honestly. Its atomic append
does not make the external effect transactional. A root sequence receipt is
preserved when returned; per-step crash recovery still needs recording inside
the interpreter. The runner imports no sequence code.

## SQLite and manual use

`@gooi/attempts/sqlite` requires Bun. `openSqliteAttemptStore(filename)` exposes
`creator`, `appender`, `source`, and `close`. `openSqliteAttemptReader(filename)`
opens an existing database read-only and exposes only `source` and `close`.
The default journal entry has no SQLite, executable-resolution, or exchange-runtime
imports; the runner and adapter are separate entry points.

The adapter uses a composite primary key `(attempt, position)`, immediate write
transactions, consistent read transactions, WAL, and `synchronous=FULL`. Durability
depends on SQLite and the filesystem honoring synchronization. `:memory:` is
ephemeral. The artifact and journal adapters may share one SQLite file, but their
writes are separate transactions: payloads commit before journal references.
An interrupted write can leave unreferenced artifacts; no garbage collector runs.

From the workspace root:

```sh
bun run --cwd core/attempts example
bun run --cwd core/attempts typecheck
bun run --cwd core/attempts test
```

The demo composes artifact storage, executable catalogs, the sequence interpreter,
and the journal. It records a sequence invocation, refuses a second invocation
with the same attempt ID, and reads its history through read-only capabilities.
The temporary database is removed afterward. Demo build IDs are label digests,
explicitly not authenticated deployed-build identities.

For a persistent database and separate inspection process:

```sh
bun core/attempts/examples/run.ts run ./host.sqlite example-1
bun core/attempts/examples/run.ts read ./host.sqlite example-1
```

Tests exercise independent processes, concurrent writers and runners, process exit
without connection cleanup, pinned pagination, corruption, lost acknowledgements,
effects followed by errors, and failures while preserving results. They do not
simulate power loss or establish exactly-once external effects.
