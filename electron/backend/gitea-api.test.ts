import { describe, expect, it, vi } from "vitest";
import { createGiteaApi } from "./gitea-api.js";
import { GITEA_ATTACHMENT_MAX_BYTES } from "../shared/gitea-requests.js";
import {
  giteaPullRequestKey,
  giteaRepositoryInScope,
  giteaWebPath,
  parseGiteaHost,
  parseGiteaPullRequestKey,
} from "../shared/gitea-host.js";

describe("Gitea instance and repository identity", () => {
  it("preserves the instance path and port and refuses credentials in the URL", () => {
    const host = parseGiteaHost(" https://example.test:8443/git/ ")!;
    expect(host.apiBaseUrl).toBe("https://example.test:8443/git/api/v1");
    expect(giteaWebPath(host, "https://example.test:8443/git/org/repo/pulls/4#note")).toBe("org/repo/pulls/4");
    expect(giteaWebPath(host, "https://example.test/git/org/repo/pulls/4")).toBeNull();
    expect(giteaWebPath(host, "https://example.test:8443/git-other/org/repo/pulls/4")).toBeNull();
    for (const invalid of [
      "https://user:pass@example.test",
      "https://example.test?",
      "https://example.test/#",
      "file:///tmp/git",
      "https://example.test/git%2fother",
    ]) {
      expect(parseGiteaHost(invalid)).toBeNull();
    }
  });

  it("normalizes the repository key and keeps repository filters exact", () => {
    expect(parseGiteaPullRequestKey(giteaPullRequestKey("account", "Org/Repo", 42))).toEqual({
      connectionId: "account",
      repository: "org/repo",
      number: 42,
    });
    expect(parseGiteaPullRequestKey("account:Org/Repo:9007199254740993")).toBeNull();
    expect(giteaRepositoryInScope("org/Repo", ["Org/*"])).toBe(true);
    expect(giteaRepositoryInScope("org/repository", ["org/repo"])).toBe(false);
    expect(giteaRepositoryInScope("org/..")).toBe(false);
  });
});

describe("Gitea REST transport", () => {
  it("authenticates under the instance root and follows page numbers without trusting a Link URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    fetchImpl.mockResolvedValueOnce(
      Response.json([{ id: 1 }], {
        headers: { link: '<https://other.example/repos?page=2>; rel="next"' },
      }),
    );
    fetchImpl.mockResolvedValueOnce(Response.json([{ id: 2 }]));
    const api = createGiteaApi(fetchImpl).session({ hostUrl: "https://forge.example/git" }, "test-token");
    await expect(api.repositories()).resolves.toEqual({ items: [{ id: 1 }, { id: 2 }], partial: false });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://forge.example/git/api/v1/user/repos?page=1&limit=50",
      "https://forge.example/git/api/v1/user/repos?page=2&limit=50",
    ]);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: "token test-token" },
      redirect: "error",
    });
  });

  it("records status and operation without server text, query strings, credentials or user content", async () => {
    const audit = vi.fn();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ message: "private-token and private-text" }, { status: 422 }));
    const api = createGiteaApi(fetchImpl, audit).session(
      { hostUrl: "https://forge.example", id: "c1", profileId: "p1" },
      "private-token",
    );
    await expect(api.repo("owner/repo").comment(2, "private-text")).rejects.toThrow(
      "The instance rejected the provided values.",
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "createComment",
        method: "POST",
        statusCode: 422,
        success: false,
        connectionId: "c1",
        profileId: "p1",
        owner: "owner",
        repository: "repo",
      }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain("private-");
  });

  it("accepts empty success bodies and sends the expected head for merge", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const repo = createGiteaApi(fetchImpl).session({ hostUrl: "https://forge.example" }, "token").repo("owner/repo");
    const head = "b".repeat(40);
    await expect(repo.merge(3, "squash", head)).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://forge.example/api/v1/repos/owner/repo/pulls/3/merge"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ do: "squash", head_commit_id: head }),
      }),
    );
  });

  it("uses Gitea's workflow-specific run route and keeps the supported run filters", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ workflow_runs: [] }));
    const repo = createGiteaApi(fetchImpl)
      .session({ hostUrl: "https://forge.example/prefix" }, "token")
      .repo("owner/repo");

    await expect(
      repo.runs({ workflow: "build.yml", branch: "main", event: "push", status: "success" }),
    ).resolves.toEqual({ items: [], partial: false });

    const requestedUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(requestedUrl.pathname).toBe("/prefix/api/v1/repos/owner/repo/actions/workflows/build.yml/runs");
    expect(Object.fromEntries(requestedUrl.searchParams)).toEqual({
      branch: "main",
      event: "push",
      status: "success",
      page: "1",
      limit: "50",
    });
  });

  it("sends repository issue search filters and lists milestones through the prefixed API", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([{ id: 12, title: "Sprint 12", state: "open" }]));
    const repo = createGiteaApi(fetchImpl)
      .session({ hostUrl: "https://forge.example/gitea" }, "token")
      .repo("acme/app");

    await expect(
      repo.issues({
        type: "issues",
        state: "all",
        labels: "bug,urgent",
        milestones: "12",
        created_by: "alice",
        assigned_by: "bob",
      }),
    ).resolves.toMatchObject({ items: [], partial: false });
    await expect(repo.milestones()).resolves.toMatchObject({
      items: [{ id: 12, title: "Sprint 12", state: "open" }],
      partial: false,
    });

    const issueUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(issueUrl.pathname).toBe("/gitea/api/v1/repos/acme/app/issues");
    expect(Object.fromEntries(issueUrl.searchParams)).toMatchObject({
      type: "issues",
      state: "all",
      labels: "bug,urgent",
      milestones: "12",
      created_by: "alice",
      assigned_by: "bob",
      page: "1",
      limit: "50",
    });
    const milestonesUrl = new URL(String(fetchImpl.mock.calls[1]?.[0]));
    expect(milestonesUrl.pathname).toBe("/gitea/api/v1/repos/acme/app/milestones");
    expect(milestonesUrl.searchParams.get("state")).toBe("all");
  });

  it("downloads an issue attachment from the canonical prefixed UUID path and sniffs its bytes", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(png, { headers: { "content-type": "text/plain" } }));
    const repo = createGiteaApi(fetchImpl)
      .session({ hostUrl: "https://forge.example/forge/base" }, "private-token")
      .repo("acme/app");
    const asset = {
      id: 77,
      uuid: "AABBCCDD-1122-3344-5566-778899AABBCC",
      name: "screenshot.bin",
      size: png.byteLength,
      browser_download_url: "https://untrusted.example/should-not-be-requested",
    };

    await expect(repo.attachment(9, asset)).resolves.toEqual({
      fileName: "screenshot.bin",
      contentType: "image/png",
      size: png.byteLength,
      data: Buffer.from(png).toString("base64"),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://forge.example/forge/base/attachments/aabbccdd-1122-3344-5566-778899aabbcc"),
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "token private-token",
          Accept: "application/octet-stream",
        }),
        redirect: "error",
      }),
    );
    expect(fetchImpl.mock.calls[0]?.[0]).not.toBe(asset.browser_download_url);
  });

  it("rejects oversized attachment metadata and a streamed body that exceeds the limit", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const repo = createGiteaApi(fetchImpl)
      .session({ hostUrl: "https://forge.example/prefix" }, "token")
      .repo("acme/app");
    const asset = {
      id: 3,
      uuid: "12345678-1234-1234-1234-123456789abc",
      name: "large.bin",
      size: GITEA_ATTACHMENT_MAX_BYTES + 1,
      browser_download_url: "https://untrusted.example/file",
    };

    await expect(repo.attachment(4, asset)).rejects.toThrow("Choose a Gitea attachment up to 5 MB.");
    expect(fetchImpl).not.toHaveBeenCalled();

    fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(GITEA_ATTACHMENT_MAX_BYTES + 1)));
    await expect(repo.attachment(4, { ...asset, size: 1 })).rejects.toThrow("Choose a Gitea attachment up to 5 MB.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
