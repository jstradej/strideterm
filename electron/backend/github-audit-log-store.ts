/// <reference types="node" />
import { createAuditLogStore } from "./shared/base-audit-log-store.js";

/**
 * Classify a GitHub API request by URL pattern and HTTP method.
 * Returns { operation, category, resourceType }.
 */
export function classifyGitHubRequest(
  method: string | undefined | null,
  url: string | undefined | null,
): { operation: string; category: string; resourceType: string } {
  const m = method?.toUpperCase() || "GET";
  const p = url || "";

  if (/\/(?:issues|pulls)\/comments\/\d+\/reactions\b/.test(p)) {
    if (m === "POST") return { operation: "addCommentReaction", category: "write", resourceType: "reaction" };
    if (m === "DELETE") return { operation: "removeCommentReaction", category: "write", resourceType: "reaction" };
    if (m === "GET") return { operation: "listCommentReactions", category: "read", resourceType: "reaction" };
  }

  if (m !== "GET") {
    if (m === "POST") {
      const action = /\/actions\/(?:runs|jobs|workflows)\/\d+\/(rerun-failed-jobs|rerun|cancel|dispatches)$/.exec(
        p,
      )?.[1];
      if (action) return { operation: `actions:${action}`, category: "write", resourceType: "workflow" };
    }
    if (m === "POST" && /\/repos\/[^/]+\/[^/]+\/issues$/.test(p))
      return { operation: "createIssue", category: "write", resourceType: "issue" };
    if (m === "PATCH" && /\/issues\/\d+$/.test(p))
      return { operation: "updateIssue", category: "write", resourceType: "issue" };

    if (m === "POST" && /\/issues\/\d+\/labels$/.test(p))
      return { operation: "addIssueLabels", category: "write", resourceType: "label" };
    if (m === "POST" && /\/issues\/\d+\/assignees$/.test(p))
      return { operation: "addIssueAssignees", category: "write", resourceType: "assignee" };
    if (m === "POST" && /\/pulls\/\d+\/requested_reviewers(?:\/rerequest)?$/.test(p))
      return {
        operation: p.endsWith("/rerequest") ? "rerequestPullRequestReview" : "requestPullRequestReview",
        category: "write",
        resourceType: "reviewer",
      };
    if (p.includes("/pulls/") && p.includes("/reviews") && m === "POST")
      return { operation: "submitReview", category: "write", resourceType: "review" };
    if (p.includes("/issues/") && p.includes("/comments") && m === "POST")
      return { operation: "createIssueComment", category: "write", resourceType: "comment" };
    if (p.includes("/pulls/") && p.includes("/comments") && m === "POST")
      return { operation: "createReviewComment", category: "write", resourceType: "reviewComment" };
    if (p.includes("/check-suites/") && p.includes("/rerequest"))
      return { operation: "rerunCheckSuite", category: "write", resourceType: "checkSuite" };
    if (p.includes("/pulls") && m === "POST")
      return { operation: "createPullRequest", category: "write", resourceType: "pullRequest" };
    if (p.includes("/pulls/") && (m === "PATCH" || m === "PUT"))
      return { operation: "updatePullRequest", category: "write", resourceType: "pullRequest" };
    return { operation: `${m.toLowerCase()}Request`, category: "write", resourceType: "" };
  }

  // Read operations (GET)
  if (/\/contents\/(?:(?:\.github|docs)\/)?pull_request_template\.md$/i.test(p))
    return { operation: "getPullRequestTemplate", category: "read", resourceType: "pullRequestTemplate" };
  const contentsPath = p.toLowerCase().split("/contents/")[1] || "";
  const templateFolders = ["pull_request_template", ".github/pull_request_template", "docs/pull_request_template"];
  if (templateFolders.includes(contentsPath))
    return { operation: "listPullRequestTemplates", category: "read", resourceType: "pullRequestTemplate" };
  if (contentsPath.endsWith(".md") && templateFolders.includes(contentsPath.slice(0, contentsPath.lastIndexOf("/"))))
    return { operation: "getPullRequestTemplate", category: "read", resourceType: "pullRequestTemplate" };
  if (p.includes("/stacks")) return { operation: "getStackMembership", category: "read", resourceType: "stack" };
  if (/\/check-runs\/\d+$/.test(p)) return { operation: "getCheckDetail", category: "read", resourceType: "check" };
  if (p.includes("/actions/jobs/")) return { operation: "getWorkflowJob", category: "read", resourceType: "job" };
  if (p.includes("/actions/runs/")) return { operation: "getWorkflowAttempt", category: "read", resourceType: "run" };
  if (p.includes("/search/issues"))
    return /(?:q=|%20)is%3Aissue(?:[+%&]|$)/i.test(p)
      ? { operation: "searchIssues", category: "read", resourceType: "issue" }
      : { operation: "searchPullRequests", category: "read", resourceType: "pullRequest" };
  if (p.includes("/user") && !p.includes("/users/"))
    return { operation: "getAuthenticatedUser", category: "read", resourceType: "user" };
  if (p.includes("/pulls/") && p.includes("/files"))
    return { operation: "listPullRequestFiles", category: "read", resourceType: "file" };
  if (p.includes("/pulls/") && p.includes("/reviews"))
    return { operation: "listReviews", category: "read", resourceType: "review" };
  if (p.includes("/pulls/") && p.includes("/comments"))
    return { operation: "listReviewComments", category: "read", resourceType: "reviewComment" };
  if (p.includes("/pulls/") && p.includes("/requested_reviewers"))
    return { operation: "listRequestedReviewers", category: "read", resourceType: "reviewer" };
  if (p.includes("/issues/") && p.includes("/comments"))
    return { operation: "listIssueComments", category: "read", resourceType: "comment" };
  if (p.includes("/issues/")) return { operation: "getIssue", category: "read", resourceType: "issue" };
  if (p.includes("/pulls/")) return { operation: "getPullRequest", category: "read", resourceType: "pullRequest" };
  if (p.includes("/check-runs")) return { operation: "listCheckRuns", category: "read", resourceType: "check" };
  if (p.includes("/status")) return { operation: "getCombinedStatus", category: "read", resourceType: "status" };
  return { operation: "getRequest", category: "read", resourceType: "" };
}

/**
 * Extract owner and repo from a GitHub API URL.
 */
export function parseGitHubUrl(url: string | undefined | null): { owner: string; repository: string } {
  try {
    const u = new URL(url ?? "");
    const parts = u.pathname.split("/").filter(Boolean);
    // /repos/{owner}/{repo}/...
    const reposIndex = parts.indexOf("repos");
    if (reposIndex >= 0 && parts.length > reposIndex + 2) {
      return {
        owner: decodeURIComponent(parts[reposIndex + 1]),
        repository: decodeURIComponent(parts[reposIndex + 2]),
      };
    }
    // /search/issues or /user
    return { owner: "", repository: "" };
  } catch {
    return { owner: "", repository: "" };
  }
}

export function createGitHubAuditLogStore(databasePath: string) {
  return createAuditLogStore(databasePath, {
    tableName: "github_audit_log",
    indexPrefix: "github_audit",
    providerColumns: [
      { name: "owner", default: "" },
      { name: "repository", default: "" },
    ],
    mapEntryToProviderValues: (entry) => [String(entry.owner || ""), String(entry.repository || "")],
    mapRowToProviderFields: (row) => ({ owner: row.owner, repository: row.repository }),
    searchFields: ["owner", "repository", "operation_id"],
  });
}
