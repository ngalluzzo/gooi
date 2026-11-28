import type { Contract, Operation } from "@gooi/kernel/types";
import type { ExactRef } from "@gooi/sequence";

export type Stage = { ref: ExactRef; operation: Operation };
export const contractKey = (contract: Contract) =>
  JSON.stringify([contract.id, contract.version]);

/** Breadth-first search. Two witnesses per contract suffice to detect an ambiguous shortest route. */
export function chooseRoute(
  stages: readonly Stage[],
  wanted: Operation,
): ExactRef[] {
  const source = contractKey(wanted.input),
    target = contractKey(wanted.output);
  const outgoing = Map.groupBy(stages, (stage) =>
    contractKey(stage.operation.input),
  );
  const visited = new Set([source]);
  let frontier = new Map<string, ExactRef[][]>([[source, [[]]]]);
  while (frontier.size) {
    const next = new Map<string, ExactRef[][]>();
    for (const [from, paths] of frontier) {
      for (const stage of outgoing.get(from) ?? []) {
        const to = contractKey(stage.operation.output);
        if (to !== target && visited.has(to)) continue;
        const arrivals = next.get(to) ?? [];
        for (const path of paths) {
          if (arrivals.length === 2) break;
          arrivals.push([...path, stage.ref]);
        }
        next.set(to, arrivals);
      }
    }
    const routes = next.get(target);
    if (routes?.length === 1) return routes[0];
    if (routes)
      throw new Error(
        "Ambiguous shortest runtime path from " + source + " to " + target,
      );
    for (const key of next.keys()) visited.add(key);
    frontier = next;
  }
  throw new Error("No runtime path from " + source + " to " + target);
}
