import { createAuditLogStore } from "./shared/base-audit-log-store.js";

export function createGiteaAuditLogStore(databasePath: string) {
  return createAuditLogStore(databasePath, {
    tableName: "gitea_audit_log",
    indexPrefix: "gitea_audit",
    providerColumns: [
      { name: "owner", default: "" },
      { name: "repository", default: "" },
    ],
    mapEntryToProviderValues: (entry) => [String(entry.owner || ""), String(entry.repository || "")],
    mapRowToProviderFields: (row) => ({ owner: row.owner, repository: row.repository }),
    searchFields: ["owner", "repository", "operation_id"],
  });
}
