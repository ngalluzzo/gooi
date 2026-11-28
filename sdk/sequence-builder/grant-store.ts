import { Database } from "bun:sqlite";
import { isAbsolute } from "node:path";
import { canonical } from "@gooi/kernel/value";
import type { Contract } from "@gooi/kernel/types";
import type { ExactRef } from "@gooi/sequence";
import { readGrants } from "./capabilities";

function configuredFile(config: unknown) {
  if (
    !config ||
    typeof config !== "object" ||
    Object.keys(config).length !== 1 ||
    !("file" in config) ||
    typeof config.file !== "string" ||
    !isAbsolute(config.file)
  )
    throw new Error("Expected an absolute gooi.grants.file");
  return config.file;
}

export function deploymentGrants(config: unknown) {
  if (config === undefined || Array.isArray(config))
    return readGrants(config ?? []);
  const db = new Database(configuredFile(config), { readonly: true });
  try {
    const exists = db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gooi_grants'",
      )
      .get();
    const rows = exists
      ? db
          .query<{ action: string; resource: string }, []>(
            "SELECT action, resource FROM gooi_grants",
          )
          .all()
      : [];
    return readGrants(
      rows.map((row) => ({
        action: JSON.parse(row.action),
        resource: JSON.parse(row.resource),
      })),
    );
  } finally {
    db.close();
  }
}

export function decideGrant(
  config: unknown,
  action: Contract,
  resource: ExactRef,
  allow: boolean,
) {
  const file = configuredFile(config);
  // The operator launches this client with write authority for one policy store.
  // A request cannot opt its own process into an operator session.
  if (process.env.GOOI_OPERATOR_GRANT_FILE !== file)
    throw new Error("Operator session required for this grant store");
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.transaction(() => {
      db.run(
        "CREATE TABLE IF NOT EXISTS gooi_grants (action TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY(action, resource))",
      );
      const sql = allow
        ? "INSERT OR IGNORE INTO gooi_grants VALUES (?, ?)"
        : "DELETE FROM gooi_grants WHERE action = ? AND resource = ?";
      db.query(sql).run(canonical(action), canonical(resource));
    }).immediate();
  } finally {
    db.close();
  }
}
