import { describe, expect, test, vi } from "vitest";
import { submitPullRequest, type CreatePullRequestPayload } from "./pull-request-submit.js";

const payload: CreatePullRequestPayload = {
  title: "My PR",
  description: "desc",
  sourceBranch: "feature/x",
  targetBranch: "main",
  connectionId: "conn-1",
};

describe("submitPullRequest", () => {
  // Regression: the Azure DevOps path is unchanged by the provider generalisation.
  test("azure: returns ok:true with the pr number and url on success", async () => {
    const createPullRequest = vi.fn().mockResolvedValue(undefined);
    const gitUi = { lastResult: { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" } };

    const result = await submitPullRequest({ createPullRequest }, "ws1", "azure-devops", payload, gitUi);

    expect(createPullRequest).toHaveBeenCalledWith("ws1", "azure-devops", payload);
    expect(result).toEqual({
      ok: true,
      summary: "PR #42 created.",
      url: "https://dev.azure.com/pr/42",
      pullRequestId: 42,
    });
  });

  test("github: reads the pull request number", async () => {
    const createPullRequest = vi.fn().mockResolvedValue(undefined);
    const gitUi = { lastResult: { ok: true, pullRequestNumber: 7, url: "https://github.com/o/r/pull/7" } };

    const result = await submitPullRequest({ createPullRequest }, "ws1", "github", payload, gitUi);

    expect(createPullRequest).toHaveBeenCalledWith("ws1", "github", payload);
    expect(result.summary).toBe("PR #7 created.");
  });

  test("gitlab: words it as a merge request with the ! sigil", async () => {
    const createPullRequest = vi.fn().mockResolvedValue(undefined);
    const gitUi = { lastResult: { ok: true, pullRequestId: 9, url: "https://gitlab.com/g/p/-/merge_requests/9" } };

    const result = await submitPullRequest({ createPullRequest }, "ws1", "gitlab", payload, gitUi);

    expect(createPullRequest).toHaveBeenCalledWith("ws1", "gitlab", payload);
    expect(result).toEqual({
      ok: true,
      summary: "MR !9 created.",
      url: "https://gitlab.com/g/p/-/merge_requests/9",
      pullRequestId: 9,
    });
  });

  test("returns ok:true with an empty id when the backend omits pullRequestId", async () => {
    const createPullRequest = vi.fn().mockResolvedValue(undefined);
    const gitUi = { lastResult: { ok: true } };

    const result = await submitPullRequest({ createPullRequest }, "ws1", "azure-devops", payload, gitUi);

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("PR # created.");
    expect(result.url).toBe("");
  });

  test("returns ok:false with the backend summary on failure", async () => {
    const createPullRequest = vi.fn().mockResolvedValue(undefined);
    const gitUi = { lastResult: { ok: false, summary: "A pull request already exists for this branch." } };

    const result = await submitPullRequest({ createPullRequest }, "ws1", "azure-devops", payload, gitUi);

    expect(result).toEqual({ ok: false, summary: "A pull request already exists for this branch.", url: "" });
  });

  test("falls back to a provider-worded failure message when the backend gives none", async () => {
    const createPullRequest = vi.fn().mockResolvedValue(undefined);

    expect(
      await submitPullRequest({ createPullRequest }, "ws1", "azure-devops", payload, { lastResult: null }),
    ).toEqual({ ok: false, summary: "Failed to create pull request.", url: "" });
    expect(await submitPullRequest({ createPullRequest }, "ws1", "gitlab", payload, { lastResult: null })).toEqual({
      ok: false,
      summary: "Failed to create merge request.",
      url: "",
    });
  });
});
