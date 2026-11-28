// The browser edits JSON values. Installed operations choose controls, requests and entries.
import type { ArtifactRef } from "@gooi/artifacts";
import type { ExecutableRef } from "@gooi/executables";
import type { Operation, Value } from "@gooi/kernel/types";
import type { Entry, Review, ReviewObservation } from "./index.js";

export const EDIT = { id: "urn:gooi:authoring:edit", version: 1 } as const;
export const EDIT_STEP = {
  id: "urn:gooi:authoring:edit-step",
  version: 1,
} as const;
export interface EditInput {
  intent: "open" | "try" | "save";
  slot: string;
  state: Value | null;
  entries: Record<string, Entry>;
  published: ArtifactRef | null;
  operations: readonly {
    provider: string;
    ref: ExecutableRef;
    operation: Operation;
    inputSchema?: Value;
  }[];
  definitions: readonly { provider: string; name: string; ref: ArtifactRef }[];
  reply:
    | { token: Value; observation: ReviewObservation }
    | { token: Value; review: Pick<Review, "base" | "entries"> }
    | null;
}

export type Control = { label: string; path: string[] } & (
  | { kind: "select"; options: { label: string; value: Value }[] }
  | { kind: "text" | "json" }
);
export interface EditorView {
  title: string;
  state: Value;
  controls: Control[];
  message?: string;
  tables?: { title: string; columns: string[]; rows: Value[][] }[];
}
export type EditStep =
  | { kind: "observe"; request: ArtifactRef; token: Value }
  | { kind: "inspect"; entries: Record<string, Entry>; token: Value }
  | { kind: "view"; view: EditorView }
  | { kind: "save"; state: Value; entries: Record<string, Entry> };
