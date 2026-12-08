import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitLabAuditLogStore, toGitLabAuditEntry } from "../gitlab-audit-log-store.js";

const API = "https://gitlab.example.com/api/v4";

describe("audit store connectionIds filter (profile-scoped audit reads)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("returns only rows of the listed connections, in query and in stats; an empty list matches nothing", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "audit-connection-ids-"));
    const store = createGitLabAuditLogStore(path.join(dir, "audit.db"));
    try {
      for (const connectionId of ["gl-a", "gl-b", "gl-b"]) {
        store.logEntry(
          toGitLabAuditEntry(
            { method: "GET", url: `${API}/projects/3/merge_requests/1`, statusCode: 200 },
            { connectionId },
          ),
        );
      }
      expect(store.query({ connectionIds: ["gl-a"] }).total).toBe(1);
      expect(store.query({ connectionIds: ["gl-b"] }).total).toBe(2);
      expect(store.query({ connectionIds: ["gl-a", "gl-b"] }).total).toBe(3);
      expect(store.query({ connectionIds: [] }).total).toBe(0);
      expect(store.getStats({ connectionIds: ["gl-a"] }).total).toBe(1);
      expect(store.getStats({ connectionIds: [] }).total).toBe(0);
      // No filter at all keeps the old behaviour (desktop IPC without a viewer).
      expect(store.query({}).total).toBe(3);
    } finally {
      store.close();
    }
  });
});
