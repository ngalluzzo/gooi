import { artifact } from "@gooi/kernel/evidence";
import type { Contract } from "@gooi/kernel/types";

export const JSON_SCHEMA = { id: "urn:gooi:json-schema", version: 1 };
export const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

/** This convention applies to schemas published for versioned Gooi contracts. */
export function describedContract(schemaId: unknown): Contract {
  const parts =
    typeof schemaId === "string" && /^([^#]+):v([1-9][0-9]*)$/u.exec(schemaId);
  if (!parts)
    throw new Error("Expected an absolute schema $id ending in :v<version>");
  const contract = { id: parts[1], version: Number(parts[2]) };
  return artifact(contract, null).contract;
}
