import { describe, expect, test, vi } from "vitest";
import {
  activateReviewCommentQuery,
  parseReviewCommentQuery,
  validateReviewCommentQuery,
} from "./review-comment-query.js";

const baseHref =
  "https://app.test/?token=secret&profileId=p1&reviewWorkspaceId=ws1&reviewProvider=azure-devops&reviewConnectionId=ado1&reviewPrKey=42&reviewCommentKind=azure-thread-comment&reviewCommentId=8&reviewThreadId=3&keep=yes#pane";

const payload = {
  appState: {
    workspaces: [
      {
        id: "ws1",
        profileId: "p1",
        review: { provider: "azure-devops", connectionId: "ado1", prKey: "42" },
      },
    ],
    settings: {
      integrations: {
        azureDevops: { connections: [{ id: "ado1", profileId: "p1" }] },
      },
    },
  },
};

describe("native review-comment query", () => {
  test("parses a valid locator and removes only its query fields", () => {
    const parsed = parseReviewCommentQuery(baseHref);
    expect(parsed.request).toEqual({
      profileId: "p1",
      workspaceId: "ws1",
      provider: "azure-devops",
      connectionId: "ado1",
      prKey: "42",
      target: { kind: "azure-thread-comment", threadId: "3", commentId: "8" },
    });
    expect(parsed.cleanedHref).toBe("/?token=secret&keep=yes#pane");
    expect(parsed.hasReviewParams).toBe(true);
  });

  test("consumes malformed or incomplete query targets without returning a request", () => {
    const parsed = parseReviewCommentQuery(
      "https://app.test/?token=secret&profileId=p1&reviewWorkspaceId=ws1&reviewProvider=azure-devops&reviewCommentKind=github-issue-comment&reviewCommentId=abc#home",
    );
    expect(parsed.request).toBeNull();
    expect(parsed.cleanedHref).toBe("/?token=secret#home");
  });

  test("leaves an unrelated profileId query untouched and rejects duplicate review fields", () => {
    expect(parseReviewCommentQuery("https://app.test/?profileId=p1&token=secret")).toEqual({
      request: null,
      cleanedHref: "https://app.test/?profileId=p1&token=secret",
      hasReviewParams: false,
    });
    const duplicate = parseReviewCommentQuery(baseHref.replace("#pane", "&reviewCommentId=9#pane"));
    expect(duplicate.request).toBeNull();
    expect(duplicate.cleanedHref).toBe("/?token=secret&keep=yes#pane");
  });

  test("requires the active profile and exact saved review and connection identities", () => {
    const request = parseReviewCommentQuery(baseHref).request;
    expect(request).not.toBeNull();
    if (!request) return;
    expect(validateReviewCommentQuery(request, payload, "p1")).toBe(true);
    expect(validateReviewCommentQuery(request, payload, "p2")).toBe(false);
    expect(validateReviewCommentQuery({ ...request, prKey: "43" }, payload, "p1")).toBe(false);
    expect(
      validateReviewCommentQuery(
        request,
        {
          appState: {
            ...payload.appState,
            settings: { integrations: { azureDevops: { connections: [{ id: "ado1", profileId: "p2" }] } } },
          },
        },
        "p1",
      ),
    ).toBe(false);
  });

  test("accepts the GitHub issue-comment target shape", () => {
    const parsed = parseReviewCommentQuery(
      "https://app.test/?profileId=p1&reviewWorkspaceId=ws1&reviewProvider=github&reviewConnectionId=gh1&reviewPrKey=owner%2Frepo%231&reviewCommentKind=github-issue-comment&reviewCommentId=99",
    );
    expect(parsed.request?.target).toEqual({ kind: "github-issue-comment", commentId: "99" });
  });

  test.each(["gitea-issue-comment", "gitea-review-comment"])("matches %s only in its Gitea workspace", (kind) => {
    const href = `https://app.test/?profileId=p1&reviewWorkspaceId=ws1&reviewProvider=gitea&reviewConnectionId=g1&reviewPrKey=g1%3Aorg%2Frepo%3A7&reviewCommentKind=${kind}&reviewCommentId=91`;
    const { request } = parseReviewCommentQuery(href);
    expect(request?.target).toEqual({ kind, commentId: "91" });
    const payload = {
      appState: {
        workspaces: [
          { id: "ws1", profileId: "p1", review: { provider: "gitea", connectionId: "g1", prKey: "g1:org/repo:7" } },
        ],
        settings: { integrations: { gitea: { connections: [{ id: "g1", profileId: "p1" }] } } },
      },
    };
    expect(validateReviewCommentQuery(request!, payload, "p1")).toBe(true);
    expect(validateReviewCommentQuery(request!, payload, "p2")).toBe(false);
    expect(parseReviewCommentQuery(href.replace("Provider=gitea", "Provider=github")).request).toBeNull();
    expect(parseReviewCommentQuery(href + "&reviewThreadId=91").request).toBeNull();
  });

  test("accepts GitLab discussion and overview note targets only for the gitlab provider", () => {
    const href = (kind: string, provider = "gitlab") =>
      `https://app.test/?profileId=p1&reviewWorkspaceId=ws1&reviewProvider=${provider}&reviewConnectionId=gl1&reviewPrKey=gl1%3A7%3A3&reviewCommentKind=${kind}&reviewCommentId=501&reviewThreadId=abc123def456`;
    expect(parseReviewCommentQuery(href("gitlab-discussion-note")).request?.target).toEqual({
      kind: "gitlab-discussion-note",
      discussionId: "abc123def456",
      noteId: "501",
    });
    expect(parseReviewCommentQuery(href("gitlab-overview-note")).request?.target.kind).toBe("gitlab-overview-note");
    // Kind pairs: a GitLab kind under another provider, or another provider's kind under gitlab, is dropped.
    expect(parseReviewCommentQuery(href("gitlab-discussion-note", "github")).request).toBeNull();
    expect(parseReviewCommentQuery(href("github-issue-comment")).request).toBeNull();
    expect(parseReviewCommentQuery(href("azure-thread-comment")).request).toBeNull();
    // A discussion note needs its discussion id.
    expect(
      parseReviewCommentQuery(href("gitlab-discussion-note").replace("&reviewThreadId=abc123def456", "")).request,
    ).toBeNull();
    // An unknown provider is not Azure.
    expect(parseReviewCommentQuery(href("azure-thread-comment", "bitbucket")).request).toBeNull();
  });

  test("validates a GitLab request against integrations.gitlab connections and the review's provider", () => {
    const gitlabPayload = {
      appState: {
        workspaces: [
          { id: "ws1", profileId: "p1", review: { provider: "gitlab", connectionId: "gl1", prKey: "gl1:7:3" } },
        ],
        settings: { integrations: { gitlab: { connections: [{ id: "gl1", profileId: "p1" }] } } },
      },
    };
    const request = parseReviewCommentQuery(
      "https://app.test/?profileId=p1&reviewWorkspaceId=ws1&reviewProvider=gitlab&reviewConnectionId=gl1&reviewPrKey=gl1%3A7%3A3&reviewCommentKind=gitlab-overview-note&reviewCommentId=9&reviewThreadId=d1d1d1",
    ).request;
    expect(request).not.toBeNull();
    if (!request) return;
    expect(validateReviewCommentQuery(request, gitlabPayload, "p1")).toBe(true);
    // The connection must be in the gitlab list, not borrowed from another provider's.
    expect(
      validateReviewCommentQuery(
        request,
        {
          appState: {
            ...gitlabPayload.appState,
            settings: { integrations: { azureDevops: { connections: [{ id: "gl1", profileId: "p1" }] } } },
          },
        },
        "p1",
      ),
    ).toBe(false);
  });

  test("activates only after the saved scope validates, then queues focus after activation", async () => {
    const request = parseReviewCommentQuery(baseHref).request;
    expect(request).not.toBeNull();
    if (!request) return;
    let activeWorkspaceId = "";
    const requestFocus = vi.fn();
    const activateWorkspace = vi.fn(async (workspaceId: string) => {
      activeWorkspaceId = workspaceId;
    });
    const activated = await activateReviewCommentQuery(request, {
      getPayload: () => payload,
      getActiveProfileId: () => "p1",
      getActiveWorkspaceId: () => activeWorkspaceId,
      activateWorkspace,
      requestFocus,
    });
    expect(activated).toBe(true);
    expect(activateWorkspace).toHaveBeenCalledWith("ws1");
    expect(requestFocus).toHaveBeenCalledWith(request);
  });

  test("does not activate or queue focus for a cross-profile cold-boot target", async () => {
    const request = parseReviewCommentQuery(baseHref).request;
    expect(request).not.toBeNull();
    if (!request) return;
    const activateWorkspace = vi.fn(async () => {});
    const requestFocus = vi.fn();
    const activated = await activateReviewCommentQuery(request, {
      getPayload: () => payload,
      getActiveProfileId: () => "other-profile",
      getActiveWorkspaceId: () => "",
      activateWorkspace,
      requestFocus,
    });
    expect(activated).toBe(false);
    expect(activateWorkspace).not.toHaveBeenCalled();
    expect(requestFocus).not.toHaveBeenCalled();
  });
});
