import {
  readArtifactRef,
  type ArtifactRef,
  type GetArtifact,
} from "@gooi/artifacts";
import type { AppendAttemptEvent, BeginAttempt } from "@gooi/attempts";
import {
  attemptRequest,
  readAttemptRequest,
  REQUEST,
} from "@gooi/attempts/run";
import {
  readExecutableRef,
  type ExecutableRef,
  type ResolveExecutable,
} from "@gooi/executables";
import { artifact } from "@gooi/kernel/evidence";
import { canonical, snapshot } from "@gooi/kernel/value";
import { reference } from "@gooi/sequence";
import type { Change } from "@gooi/review-defaults";
import {
  createReviewRunner,
  type Example,
  type ExampleReview,
  type ReviewObservation,
} from "./review-operations.js";
import {
  RELEASE,
  loadValue,
  name,
  record,
  AuthoringConflict,
  readRef,
  readRelease,
  type Heads,
  type Release,
  type Store,
} from "./workspace.js";

export {
  EXAMPLE_CHECK,
  EXAMPLE_VERDICT,
  OUTPUT_COMPARISON,
  STRUCTURAL_CHANGES,
  type Change,
  type ExampleCheckInput,
  type ExampleVerdict,
  type OutputComparisonInput,
} from "@gooi/review-defaults";
export {
  type Example,
  type ExampleReview,
  type ReviewObservation,
} from "./review-operations.js";
export {
  AuthoringConflict,
  RELEASE,
  emptyHeads,
  publishedResult,
  type Heads,
  type HeadStore,
} from "./workspace.js";
export const DRAFT = Object.freeze({
  id: "urn:gooi:authoring:draft",
  version: 1,
});
export const REVIEW = Object.freeze({
  id: "urn:gooi:authoring:review",
  version: 1,
});

export interface Entry {
  readonly request: ArtifactRef;
  readonly examples?: Readonly<Record<string, Example>>;
  readonly compare?: ExecutableRef;
}
export interface App {
  readonly attachments?: Readonly<Record<string, ArtifactRef>>;
  readonly compare?: ExecutableRef;
  readonly entries: Readonly<Record<string, Entry>>;
}

export function readApp(raw: unknown): App {
  const doc = record(snapshot(raw), ["entries"], ["compare", "attachments"]);
  if (Object.hasOwn(doc, "compare")) readExecutableRef(doc.compare);
  const entries = record(doc.entries);
  for (const [key, rawEntry] of Object.entries(entries)) {
    name(key);
    const entry = record(rawEntry, ["request"], ["examples", "compare"]);
    if (Object.hasOwn(entry, "compare")) readExecutableRef(entry.compare);
    readRef(entry.request, REQUEST);
    if (Object.hasOwn(entry, "examples")) {
      for (const [key, value] of Object.entries(record(entry.examples))) {
        name(key);
        const example = record(value, ["input"], ["expect", "check"]);
        if (Object.hasOwn(example, "check")) readExecutableRef(example.check);
        readArtifactRef(example.input);
        if (Object.hasOwn(example, "expect")) readArtifactRef(example.expect);
      }
    }
  }
  if (Object.hasOwn(doc, "attachments")) {
    for (const [key, ref] of Object.entries(record(doc.attachments))) {
      name(key);
      readArtifactRef(ref);
    }
  }
  return doc as unknown as App;
}

export interface EntryReview {
  result: ReviewObservation;
  before: ArtifactRef | null;
  changes: Change[];
  comparison?: ReviewObservation;
  examples: Record<string, ExampleReview>;
  ready: boolean;
}

export interface Review {
  readonly app: string;
  readonly draft: ArtifactRef;
  readonly base: ArtifactRef | null;
  readonly entries: Readonly<Record<string, EntryReview>>;
  readonly changes: Change[];
  readonly comparison: ReviewObservation;
  readonly publishable: boolean;
}

/** Reopen an editable request from its pins, even if its provider is currently absent. */
export async function inspectRequest(get: GetArtifact, ref: ArtifactRef) {
  const { executor, input } = readAttemptRequest(
    artifact(REQUEST, await loadValue(get, ref, REQUEST)),
  );
  return {
    executor,
    input,
    value: await loadValue(get, input, input.contract),
  };
}

export function createAuthoring(
  store: Store & {
    beginAttempt: BeginAttempt;
    appendAttemptEvent: AppendAttemptEvent;
  },
) {
  const get = store.get.bind(store);
  const put = store.put.bind(store);
  async function verifyInputs(app: App) {
    for (const ref of Object.values(app.attachments ?? {}))
      await loadValue(get, ref, ref.contract);
    for (const entry of Object.values(app.entries)) {
      const { input } = await inspectRequest(get, entry.request);
      for (const example of Object.values(entry.examples ?? {})) {
        await loadValue(get, example.input, input.contract);
        if (example.expect)
          await loadValue(get, example.expect, example.expect.contract);
      }
    }
  }
  const { heads } = store;
  async function readDraft(ref: ArtifactRef) {
    return readApp(await loadValue(get, ref, DRAFT));
  }
  function reviewRunner(resolve: ResolveExecutable) {
    return createReviewRunner({
      getArtifact: get,
      putArtifact: put,
      beginAttempt: store.beginAttempt.bind(store),
      appendAttemptEvent: store.appendAttemptEvent.bind(store),
      resolveExecutable: resolve,
    });
  }
  async function inspectEntries(
    proposed: App["entries"],
    release: Release | null,
    runner: ReturnType<typeof reviewRunner>,
  ) {
    const entries: [string, EntryReview][] = [];
    for (const [key, entry] of Object.entries(proposed)) {
      const pinned = await inspectRequest(get, entry.request);
      const result = await runner.observe(entry.request);
      const examples: [string, ExampleReview][] = [];
      for (const [label, sample] of Object.entries(entry.examples ?? {})) {
        const request = await put(
          attemptRequest({
            executor: pinned.executor,
            input: sample.input,
          }),
        );
        const seen =
          request.digest === entry.request.digest
            ? result
            : await runner.observe(request);
        examples.push([label, await runner.checkExample(sample, seen)]);
      }
      const before =
        release && Object.hasOwn(release.entries, key)
          ? release.entries[key]
          : null;
      const delta: Pick<EntryReview, "changes" | "comparison"> = result.output
        ? await runner.compareOutputs(entry.compare, before, result.output)
        : { changes: [] };
      entries.push([
        key,
        {
          result,
          before,
          ...delta,
          examples: Object.fromEntries(examples),
          ready:
            result.output !== null &&
            !delta.comparison?.diagnostic &&
            examples.every(([, sample]) => sample.passed),
        },
      ]);
    }
    return Object.fromEntries(entries);
  }
  async function reviewEntries(
    app: App,
    draft: ArtifactRef,
    release: Release | null,
    resolve: ResolveExecutable,
  ) {
    const runner = reviewRunner(resolve);
    const entries = await inspectEntries(app.entries, release, runner);
    const previous =
      release?.draft ?? (await put(artifact(DRAFT, { entries: {} })));
    const delta = await runner.compareOutputs(app.compare, previous, draft);
    return {
      entries,
      comparison: delta.comparison,
      // Entry paths address full artifacts. Draft paths address the editable app value.
      changes: delta.changes
        .filter((change) => change.path[0] === "value")
        .map((change) => ({ ...change, path: change.path.slice(1) })),
      publishable:
        !delta.comparison.diagnostic &&
        Object.values(entries).every((entry) => entry.ready),
    };
  }
  async function commit(app: string, expected: Heads, next: Heads) {
    if (!(await heads.compareAndSwap(app, expected, next)))
      throw new AuthoringConflict();
  }
  return {
    /** Journal one proposed request without moving any app heads. */
    observe(request: ArtifactRef, resolve: ResolveExecutable) {
      return reviewRunner(resolve).observe(request);
    },
    async publishedSource(ref: ArtifactRef) {
      return readDraft((await readRelease(get, ref)).draft);
    },
    async read(app: string) {
      name(app);
      const state = await heads.read(app);
      return {
        ...state,
        source: state.draft
          ? await readDraft(state.draft)
          : readApp({ entries: {} }),
      };
    },
    async save(app: string, expected: ArtifactRef | null, source: App) {
      name(app);
      const base = expected === null ? null : readRef(expected, DRAFT);
      const owned = readApp(source);
      const state = await heads.read(app);
      if (canonical(base) !== canonical(state.draft))
        throw new AuthoringConflict();
      await verifyInputs(owned);
      const draft = await put(artifact(DRAFT, owned));
      if (canonical(draft) !== canonical(state.draft))
        await commit(app, state, { ...state, draft, review: null });
      return draft;
    },
    /** Review proposed entries against the published baseline without moving any heads. */
    async inspect(
      app: string,
      proposed: App["entries"],
      resolve: ResolveExecutable,
    ) {
      name(app);
      const { entries } = readApp({ entries: proposed });
      const { published } = await heads.read(app);
      const release = published ? await readRelease(get, published) : null;
      return {
        base: published,
        entries: await inspectEntries(entries, release, reviewRunner(resolve)),
      };
    },
    async preview(app: string, resolve: ResolveExecutable) {
      name(app);
      const state = await heads.read(app);
      if (!state.draft) throw new Error("Save a draft before previewing it");
      const source = await readDraft(state.draft);
      const release = state.published
        ? await readRelease(get, state.published)
        : null;
      if (release) await readDraft(release.draft);
      const body = await reviewEntries(source, state.draft, release, resolve);
      const review = artifact(REVIEW, {
        ...body,
        app,
        draft: state.draft,
        base: state.published,
      });
      const ref = await put(review);
      await commit(app, state, { ...state, review: ref });
      return { ref, report: review.value as unknown as Review };
    },
    async publish(app: string, reviewed: ArtifactRef) {
      name(app);
      const ref = readRef(reviewed, REVIEW);
      const state = await heads.read(app);
      if (canonical(ref) !== canonical(state.review))
        throw new AuthoringConflict();
      const report = (await loadValue(get, ref, REVIEW)) as unknown as Review;
      if (!report.publishable)
        throw new Error(
          "Resolve the review issues or failed example checks before publishing",
        );
      if (
        report.app !== app ||
        canonical(report.draft) !== canonical(state.draft)
      )
        throw new AuthoringConflict();
      const entries = Object.fromEntries(
        Object.entries(report.entries).map(([key, entry]) => [
          key,
          readArtifactRef(entry.result.output),
        ]),
      );
      const release = artifact(RELEASE, {
        draft: report.draft,
        entries,
      });
      if (
        state.published &&
        canonical(state.published) === canonical(reference(release))
      )
        return state.published;
      if (canonical(state.published) !== canonical(report.base))
        throw new AuthoringConflict();
      await verifyInputs(await readDraft(report.draft));
      for (const entry of Object.values(entries))
        await loadValue(get, entry, entry.contract);
      const published = await put(release);
      await commit(app, state, { ...state, published });
      return published;
    },
  };
}
