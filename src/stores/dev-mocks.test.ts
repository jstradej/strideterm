import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import {
  injectAzureMocks,
  injectGitHubMocks,
  injectGitLabMocks,
  injectAllMocks,
  maybeApplyMockFromUrl,
} from "./dev-mocks.js";

describe("dev-mocks", () => {
  test("injectAzureMocks adds connections, inbox, and a sample PR detail", () => {
    const result = injectAzureMocks({ existing: "preserved" });
    expect(result?.existing).toBe("preserved");
    const ado = result?.azureDevops;
    expect(Array.isArray(ado.connections)).toBe(true);
    expect(ado.connections.length).toBe(1);
    expect(ado.inbox.recentlyUpdated.length).toBeGreaterThan(0);
    expect(ado.inbox.needsAttention.length).toBeGreaterThan(0);
    // The detail PR is keyed by prKey so AzureReviewPane selectors find it.
    expect(ado.pullRequests["azure:1001"]).toBeTruthy();
    expect(ado.pullRequests["azure:1001"].changedFiles.length).toBeGreaterThan(0);
  });

  test("injectAzureMocks does not crash on null payload", () => {
    expect(injectAzureMocks(null)).toBeNull();
  });

  test("injectGitHubMocks adds connections, inbox, and a sample PR detail", () => {
    const result = injectGitHubMocks({});
    expect(result?.github?.connections?.length).toBe(1);
    expect(result?.github?.inbox?.recentlyUpdated?.length).toBeGreaterThan(0);
    expect(result?.github?.pullRequests?.["github:42"]).toBeTruthy();
  });

  test("injectGitLabMocks adds a connection, inbox rows keyed by prKey and a detail with threads and checks", () => {
    const result = injectGitLabMocks({ existing: "preserved" });
    expect(result?.existing).toBe("preserved");
    const gl = result?.gitlab;
    expect(gl.connections).toHaveLength(1);
    expect(gl.inbox.recentlyUpdated.length).toBeGreaterThan(0);
    const keys = Object.keys(gl.pullRequests);
    expect(keys).toHaveLength(1);
    // prKey = connectionId:projectId:iid (plan 2.3), and the inbox row points at the same detail.
    expect(keys[0]).toMatch(/^mock-gitlab-1:\d+:\d+$/);
    expect(gl.inbox.recentlyUpdated.some((row: { prKey: string }) => row.prKey === keys[0])).toBe(true);
    const detail = gl.pullRequests[keys[0]];
    expect(detail.threads.map((t: { commentKind: string }) => t.commentKind)).toContain("gitlab-overview");
    expect(detail.checks.items.length).toBeGreaterThan(0);
    expect(detail.diffRefs.headSha).toBe(detail.headSha);
  });

  test("injectGitLabMocks does not crash on null payload", () => {
    expect(injectGitLabMocks(null)).toBeNull();
  });

  test("injectAllMocks combines all providers", () => {
    const result = injectAllMocks({});
    expect(result?.azureDevops?.connections?.length).toBe(1);
    expect(result?.github?.connections?.length).toBe(1);
    expect(result?.gitlab?.connections?.length).toBe(1);
  });

  describe("maybeApplyMockFromUrl", () => {
    const originalLocation = window.location;

    beforeEach(() => {
      // Patch window.location.hash for these tests; restore afterwards.
      Object.defineProperty(window, "location", {
        value: { ...originalLocation, hash: "" },
        writable: true,
      });
    });

    afterEach(() => {
      Object.defineProperty(window, "location", { value: originalLocation, writable: true });
      vi.restoreAllMocks();
    });

    test("returns the payload unchanged when no #mock= is present", () => {
      window.location.hash = "";
      const input = { x: 1 };
      expect(maybeApplyMockFromUrl(input)).toBe(input);
    });

    test("#mock=azure injects azureDevops snapshot", () => {
      window.location.hash = "#mock=azure";
      const result = maybeApplyMockFromUrl({});
      expect(result?.azureDevops?.connections?.length).toBe(1);
      expect(result?.github).toBeUndefined();
    });

    test("#mock=github injects github snapshot", () => {
      window.location.hash = "#mock=github";
      const result = maybeApplyMockFromUrl({});
      expect(result?.github?.connections?.length).toBe(1);
      expect(result?.azureDevops).toBeUndefined();
    });

    test.each(["gitlab", "gitlab-rich"])("#mock=%s injects only the gitlab snapshot", (kind) => {
      window.location.hash = `#mock=${kind}`;
      const result = maybeApplyMockFromUrl({});
      expect(result?.gitlab?.connections?.length).toBe(1);
      expect(result?.azureDevops).toBeUndefined();
      expect(result?.github).toBeUndefined();
    });

    test.each(["both", "all", "rich"])("#mock=%s injects every provider", (kind) => {
      window.location.hash = `#mock=${kind}`;
      const result = maybeApplyMockFromUrl({});
      expect(result?.azureDevops?.connections?.length).toBe(1);
      expect(result?.github?.connections?.length).toBe(1);
      expect(result?.gitlab?.connections?.length).toBe(1);
    });

    test("#mock=clear leaves payload alone", () => {
      window.location.hash = "#mock=clear";
      const input = { existing: true };
      expect(maybeApplyMockFromUrl(input)).toBe(input);
    });

    test("returns null payload as-is", () => {
      window.location.hash = "#mock=both";
      expect(maybeApplyMockFromUrl(null)).toBeNull();
    });
  });
});
