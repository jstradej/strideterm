import { z } from "zod";
import { giteaRequestSchema, type GiteaRequest } from "./gitea-requests.js";

export const INTERNAL_MCP_GITEA_ENABLED_ENV = "STRIDETERM_INTERNAL_MCP_GITEA_ENABLED";

/** A named tool exposes one validated Gitea operation, never a generic URL or HTTP method. */
export const GITEA_MCP_TOOLS = {
  gitea_list_connections: ["connections", "List enabled Gitea connections in this profile"],
  gitea_list_repositories: ["repositories", "List repositories visible to a Gitea connection"],
  gitea_list_branches: ["branches", "List branches of a Gitea repository"],
  gitea_search_issues: ["issues", "Search Gitea issues, optionally by repository, state, labels or assignee"],
  gitea_get_issue: ["issue", "Read a Gitea issue, its comments and attachment metadata"],
  gitea_get_issue_attachment: [
    "get-issue-attachment",
    "Save an issue or issue comment attachment to this workspace's managed folder",
  ],
  gitea_create_issue: ["create-issue", "Create a Gitea issue in the selected repository"],
  gitea_update_issue: ["edit-issue", "Update the fields or state of an existing Gitea issue"],
  gitea_comment_issue: ["issue-comment", "Post a comment on a Gitea issue"],
  gitea_list_labels: ["labels", "List labels available in a Gitea repository"],
  gitea_set_issue_labels: ["set-labels", "Replace a Gitea issue's labels with the supplied label IDs"],
  gitea_add_issue_attachment: ["issue-attachment", "Attach base64-encoded file data to an existing Gitea issue"],
  gitea_search_pull_requests: ["find-pulls", "Search Gitea pull requests by text, repository or state"],
  gitea_resolve_pull_request: ["reference", "Get a pull request key from a Gitea URL or owner/repository#number"],
  gitea_get_pull_request: ["pull", "Read a Gitea pull request, files, commits, reviews, threads and check status"],
  gitea_get_pull_request_diff: ["diff", "Read the unified diff of a Gitea pull request"],
  gitea_comment_pull_request: [
    "comment",
    "Post a Gitea pull request comment. Inline comments require the revision returned by gitea_get_pull_request.",
  ],
  gitea_follow_pull_request: ["follow", "Subscribe or unsubscribe the connected user from a Gitea pull request"],
  gitea_request_pull_request_review: ["request-review", "Request or remove a reviewer on a Gitea pull request"],
  gitea_resolve_review_thread: ["resolve-thread", "Resolve or reopen a Gitea review thread"],
  gitea_create_pull_request: ["create-pull", "Create a Gitea pull request from your workspace's published branch"],
  gitea_update_pull_request: [
    "edit-pull",
    "Update a Gitea pull request title or description. Use the detail's revision and content version. For a title edit, include the current title.",
  ],
  gitea_add_pull_request_labels: [
    "add-pull-labels",
    "Add label IDs to a Gitea pull request without replacing existing labels",
  ],
  gitea_add_pull_request_assignees: [
    "add-pull-assignees",
    "Add assignees to a Gitea pull request on instances that support adding assignees through the API",
  ],
  gitea_pull_request_action: [
    "pull-action",
    "Merge, close, reopen, or change draft state of a Gitea pull request using giteaRevision from its detail",
  ],
  gitea_start_development: ["quickfix", "Create a local branch workspace, optionally linked to a Gitea issue"],
  gitea_list_actions: ["actions", "List Gitea workflows and their runs"],
  gitea_get_workflow_run: ["run-detail", "Read the current or a selected attempt of a Gitea run, with jobs and steps"],
  gitea_list_workflow_jobs: ["jobs", "List jobs in a Gitea Actions run"],
  gitea_get_job_log: ["job-log", "Read the tail of a Gitea Actions job log"],
  gitea_cancel_workflow: ["cancel-run", "Cancel the specified attempt of an active Gitea Actions run"],
  gitea_rerun_workflow: ["rerun", "Rerun a workflow or job in Gitea Actions"],
  gitea_dispatch_workflow: ["dispatch", "Run a configured Gitea workflow on the named ref"],
  gitea_list_projects: ["projects", "List boards in a Gitea repository when its Projects API is available"],
  gitea_get_project_board: ["project", "Read the columns and issues of a Gitea project"],
  gitea_move_project_issue: ["move-project-issue", "Move a Gitea issue to a column in its project"],
} as const satisfies Record<string, readonly [GiteaRequest["operation"] | "connections", string]>;

const giteaToolNameSchema = z.enum(Object.keys(GITEA_MCP_TOOLS) as Array<keyof typeof GITEA_MCP_TOOLS>);
export const giteaMcpInputSchema = z
  .object({
    tool: giteaToolNameSchema,
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type GiteaMcpInput = z.infer<typeof giteaMcpInputSchema>;

export function giteaMcpToolShape(tool: keyof typeof GITEA_MCP_TOOLS): z.ZodRawShape {
  const [operation] = GITEA_MCP_TOOLS[tool];
  if (operation === "connections") return {};
  const schema = giteaRequestSchema.options.find((item) => item.shape.operation.safeParse(operation).success);
  if (!schema) throw new Error(`Missing schema for ${tool}.`);
  const { operation: _operation, ...shape } = schema.shape;
  return shape;
}

export function giteaMcpCommand(input: GiteaMcpInput): GiteaRequest | null {
  const [operation] = GITEA_MCP_TOOLS[input.tool];
  if (operation === "connections") {
    z.strictObject({}).parse(input.params);
    return null;
  }
  return giteaRequestSchema.parse({ ...input.params, operation });
}
