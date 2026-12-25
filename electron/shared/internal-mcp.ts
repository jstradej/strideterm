import { internalMcpDevelopmentRequestSchemas } from "./internal-mcp-development.js";
import { giteaMcpInputSchema } from "./gitea-mcp.js";
import { z } from "zod";
import {
  EFFORT_LEVELS,
  MODEL_ID_MAX_LENGTH,
  MODEL_ID_RULE,
  PROVIDER_CHOICES,
  isValidModelId,
} from "./agent-provider-catalog.js";
import { parseAgentCommand, type AgentCliProvider } from "./agent-ssh.js";
import { gitlabMcpRequestSchemas } from "./internal-mcp-gitlab.js";
import {
  automationRunNowSchema,
  automationRunRefSchema,
  automationUpdateSchema,
  automationSetEnabledSchema,
  automationDefinitionInputSchema,
  checkoutSchema,
} from "./automation-api.js";

export const INTERNAL_MCP_URL_ENV = "STRIDETERM_INTERNAL_MCP_URL";
export const INTERNAL_MCP_CAPABILITY_ENV = "STRIDETERM_INTERNAL_MCP_CAPABILITY";
export const INTERNAL_MCP_TASKS_ENABLED_ENV = "STRIDETERM_INTERNAL_MCP_TASKS_ENABLED";
export const INTERNAL_MCP_JIRA_ENABLED_ENV = "STRIDETERM_INTERNAL_MCP_JIRA_ENABLED";
export const INTERNAL_MCP_GITHUB_ENABLED_ENV = "STRIDETERM_INTERNAL_MCP_GITHUB_ENABLED";
export const INTERNAL_MCP_GITLAB_ENABLED_ENV = "STRIDETERM_INTERNAL_MCP_GITLAB_ENABLED";
export const INTERNAL_MCP_ENV_PREFIX = "STRIDETERM_INTERNAL_MCP_";
export const INTERNAL_MCP_SERVER_NAME = "strideterm";
export const INTERNAL_MCP_ROUTE = "/internal-mcp";

export const INTERNAL_MCP_MAX_SOURCES = 10;
export const INTERNAL_MCP_MAX_SOURCE_BYTES = 512 * 1024;
export const INTERNAL_MCP_MAX_ASSIGNMENT_CHARS = 16_000;
export const INTERNAL_MCP_PREPARATION_TTL_MS = 30 * 60 * 1000;
export const INTERNAL_MCP_TASK_LIST_MAX = 50;
export const INTERNAL_MCP_LOG_MAX_ENTRIES = 50;
export const INTERNAL_MCP_COMPANION_ROLES = ["reviewer", "planner", "consultant", "critic"] as const;

export const INTERNAL_MCP_ERROR_CODES = [
  "invalid_request",
  "workspace_not_found",
  "scope_denied",
  "provider_unavailable",
  "checkout_conflict",
  "needs_reprepare",
  "unsupported_workspace",
  "preparation_not_found",
  "preparation_not_ready",
  "idempotency_conflict",
  "file_not_accessible",
  "jira_unavailable",
  "jira_draft_not_saved",
  "github_unavailable",
  "github_unconfirmed",
  "gitlab_unavailable",
  "gitlab_unconfirmed",
  "operation_not_found",
  "task_not_found",
  "automation_not_found",
  "automation_limit_reached",
  "invalid_schedule",
  "busy",
  "start_refused",
  "internal_error",
] as const;
export type InternalMcpErrorCode = (typeof INTERNAL_MCP_ERROR_CODES)[number];

const providerIdSchema = z
  .string()
  .refine((id) => PROVIDER_CHOICES.some((choice) => choice.id === id), "Unknown provider id.");
const modelIdSchema = z.string().trim().max(MODEL_ID_MAX_LENGTH).refine(isValidModelId, MODEL_ID_RULE);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

export const internalMcpSourceSchema = z
  .object({
    path: z.string().trim().min(1).max(1024),
    /** Bytes the host already read with its own tools. Absent → the runtime may read it only inside its own grant. */
    content: z.string().max(INTERNAL_MCP_MAX_SOURCE_BYTES).optional(),
    /** Host-computed hash of `content`; checked against the runtime's own. */
    sha256: sha256Schema.optional(),
    /** The machine the path resolves on, kept as metadata. */
    origin: z.string().trim().max(200).optional(),
  })
  .strict();
export type InternalMcpSource = z.infer<typeof internalMcpSourceSchema>;

const roleInputSchema = z
  .object({
    providerId: providerIdSchema.optional(),
    model: modelIdSchema.optional(),
    /** Optional; one of the chosen provider's effortLevels. Absent → the CLI's own setting. */
    effort: z.enum(EFFORT_LEVELS).optional(),
  })
  .strict();

const branchSchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[a-zA-Z0-9._/-]+$/u);

export const internalMcpPrepareInputSchema = z
  .object({
    assignment: z.string().max(INTERNAL_MCP_MAX_ASSIGNMENT_CHARS).optional(),
    sources: z.array(internalMcpSourceSchema).max(INTERNAL_MCP_MAX_SOURCES).optional(),
    worker: roleInputSchema.optional(),
    judge: roleInputSchema.optional(),
    maxRounds: z.number().int().min(1).max(100).optional(),
    /** Asks for an isolated Worker and Judge. It can only turn isolation on: `false` never lifts a workspace's own. */
    isolated: z.boolean().optional(),
    checkout: z
      .object({
        mode: z.enum(["here", "worktree"]).optional(),
        repository: z.string().trim().min(1).max(1024).optional(),
        branch: branchSchema.optional(),
      })
      .strict()
      .optional(),
    /** Must name the workspace the grant was minted for; it can never widen it. */
    workspaceId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type InternalMcpPrepareInput = z.infer<typeof internalMcpPrepareInputSchema>;

export const internalMcpStartInputSchema = z
  .object({
    preparationId: z.string().trim().min(1).max(100),
    approvedInputHash: sha256Schema,
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/u),
  })
  .strict();
export type InternalMcpStartInput = z.infer<typeof internalMcpStartInputSchema>;

export const internalMcpOperationGetInputSchema = z.object({ operationId: z.string().trim().min(1).max(100) }).strict();

export const internalMcpTaskListInputSchema = z
  .object({
    activeOnly: z.boolean().optional(),
    parentWorkspaceId: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(INTERNAL_MCP_TASK_LIST_MAX).optional(),
    cursor: z.string().trim().max(200).optional(),
  })
  .strict();

export const internalMcpTaskGetInputSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(200),
    logCursor: z.string().trim().max(50).optional(),
    logLimit: z.number().int().min(1).max(INTERNAL_MCP_LOG_MAX_ENTRIES).optional(),
  })
  .strict();

export const internalMcpAutomationEmptyInputSchema = z.object({}).strict();
export const internalMcpAutomationCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    definition: automationDefinitionInputSchema,
    isolated: z.boolean().optional(),
    jiraMcpEnabled: z.boolean().optional(),
    githubMcpEnabled: z.boolean().optional(),
    gitlabMcpEnabled: z.boolean().optional(),
    sshMcpEnabled: z.boolean().optional(),
    checkout: checkoutSchema.optional(),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/u),
  })
  .strict();
export type InternalMcpAutomationCreateInput = z.infer<typeof internalMcpAutomationCreateInputSchema>;
export const internalMcpAutomationGetInputSchema = z
  .object({ workspaceId: z.string().trim().min(1).max(200) })
  .strict();

export const internalMcpCompanionCreateInputSchema = z
  .object({
    companionRole: z.enum(INTERNAL_MCP_COMPANION_ROLES),
    providerId: providerIdSchema,
    model: modelIdSchema,
    effort: z.enum(EFFORT_LEVELS).optional(),
    skipPermissions: z.boolean().optional(),
    focus: z.string().trim().max(5000).optional(),
    autoStartAfterCapture: z.boolean().optional(),
    maxRounds: z.number().int().min(1).max(100).optional(),
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/u),
  })
  .strict();
export type InternalMcpCompanionCreateInput = z.infer<typeof internalMcpCompanionCreateInputSchema>;
export const internalMcpCompanionControlInputSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(200),
  })
  .strict();
export const internalMcpCompanionAnswerInputSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(200),
    questionIds: z
      .array(z.string().regex(/^Q-[0-9]+$/u))
      .min(1)
      .max(5),
    answer: z.string().trim().min(1).max(5000),
  })
  .strict();

const jiraConnectionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u);
const jiraIssueIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/u);
export const internalMcpJiraGetIssueInputSchema = z
  .object({ connectionId: jiraConnectionIdSchema, issueId: jiraIssueIdSchema })
  .strict();
export const internalMcpJiraSearchInputSchema = z
  .object({
    connectionId: jiraConnectionIdSchema,
    query: z.string().trim().min(1).max(2000),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();
export const internalMcpJiraMyOpenIssuesInputSchema = z
  .object({
    connectionId: jiraConnectionIdSchema,
    limit: z.number().int().min(1).max(50).optional(),
    cursor: z.string().max(2048).optional(),
  })
  .strict();
export const internalMcpJiraCommentsInputSchema = z
  .object({ connectionId: jiraConnectionIdSchema, issueId: jiraIssueIdSchema })
  .strict();
export const internalMcpJiraConnectionInputSchema = z.object({ connectionId: jiraConnectionIdSchema }).strict();
export const internalMcpJiraEmptyInputSchema = z.object({}).strict();
export const internalMcpJiraSavedFilterInputSchema = z
  .object({ connectionId: jiraConnectionIdSchema, filterId: z.string().regex(/^\d{1,20}$/) })
  .strict();
export const internalMcpJiraBoardViewInputSchema = z
  .object({
    connectionId: jiraConnectionIdSchema,
    boardId: z.number().int().positive(),
    mode: z.enum(["issues", "backlog", "sprints"]).optional(),
    cursor: z.string().max(64).optional(),
    sprintId: z.number().int().positive().optional(),
  })
  .strict();
export const internalMcpJiraActiveSprintInputSchema = z
  .object({ connectionId: jiraConnectionIdSchema, boardId: z.number().int().positive() })
  .strict();
export const internalMcpJiraTransitionsInputSchema = z
  .object({ connectionId: jiraConnectionIdSchema, issueId: jiraIssueIdSchema })
  .strict();
export const internalMcpJiraAttachmentInputSchema = z
  .object({
    connectionId: jiraConnectionIdSchema,
    issueId: jiraIssueIdSchema,
    attachmentId: z.string().trim().min(1).max(32).regex(/^\d+$/u),
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/u),
  })
  .strict();
export const internalMcpJiraLinkedWorkInputSchema = z
  .object({ connectionId: jiraConnectionIdSchema, issueId: jiraIssueIdSchema })
  .strict();
export const internalMcpJiraProposeCommentInputSchema = z
  .object({
    connectionId: jiraConnectionIdSchema,
    issueId: jiraIssueIdSchema,
    body: z.string().trim().min(1).max(10_000),
  })
  .strict();

// ---------------------------------------------------------------------------
// GitHub tools. `connectionId` may be left out when the profile has exactly one enabled GitHub connection.
// ---------------------------------------------------------------------------
const githubConnectionIdSchema = z.string().trim().min(1).max(200).optional();
const githubRepositorySchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i, "Use the owner/repo form.");
const githubNumberSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const githubNameListSchema = z.array(z.string().trim().min(1).max(100)).max(50);
const githubPageSchema = z.number().int().min(1).max(50).optional();
/** The three values github_list_workflow_runs returns for each run: its id, attempt and head commit. */
const githubRunIdentitySchema = {
  runId: githubNumberSchema,
  attempt: githubNumberSchema,
  headSha: z.string().regex(/^[a-f0-9]{40}$/iu),
};
const githubTarget = { connectionId: githubConnectionIdSchema, repository: githubRepositorySchema };
const githubIssueTarget = { ...githubTarget, number: githubNumberSchema };

export const internalMcpGithubEmptyInputSchema = z.object({}).strict();
export const internalMcpGithubListRepositoriesInputSchema = z
  .object({
    connectionId: githubConnectionIdSchema,
    query: z.string().trim().max(100).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export const internalMcpGithubSearchIssuesInputSchema = z
  .object({
    connectionId: githubConnectionIdSchema,
    query: z.string().trim().max(500).optional(),
    repository: githubRepositorySchema.optional(),
    state: z.enum(["open", "closed"]).optional(),
    label: z.string().trim().min(1).max(100).optional(),
    assignee: z.string().trim().min(1).max(100).optional(),
    author: z.string().trim().min(1).max(100).optional(),
    /** Exact issue status name; github_get_issue lists a repository's statuses. */
    status: z.string().trim().min(1).max(100).optional(),
    page: z.number().int().min(1).max(5).optional(),
  })
  .strict();
export const internalMcpGithubGetIssueInputSchema = z
  .object({ ...githubIssueTarget, commentsPage: z.number().int().min(2).max(10).optional() })
  .strict();
export const internalMcpGithubGetAttachmentInputSchema = z
  .object({
    ...githubTarget,
    issueNumber: githubNumberSchema,
    /** One of the `attachments[].assetUrl` values github_get_issue returned. */
    assetUrl: z.string().trim().min(1).max(300),
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/u)
      .optional(),
  })
  .strict();
export const internalMcpGithubSearchPullRequestsInputSchema = z
  .object({
    connectionId: githubConnectionIdSchema,
    query: z.string().trim().max(120).optional(),
    repository: githubRepositorySchema.optional(),
    state: z.enum(["open", "closed", "merged", "all"]).optional(),
    draft: z.boolean().optional(),
    author: z.string().trim().min(1).max(100).optional(),
    label: z.string().trim().min(1).max(100).optional(),
    head: z.string().trim().min(1).max(256).optional(),
    base: z.string().trim().min(1).max(256).optional(),
    page: z.number().int().min(1).max(10).optional(),
  })
  .strict();
export const internalMcpGithubPullRequestInputSchema = z.object(githubIssueTarget).strict();
export const internalMcpGithubListWorkflowsInputSchema = z.object({ ...githubTarget, page: githubPageSchema }).strict();
export const internalMcpGithubListWorkflowRunsInputSchema = z
  .object({
    ...githubTarget,
    workflowId: githubNumberSchema.optional(),
    branch: z.string().trim().min(1).max(256).optional(),
    event: z
      .string()
      .trim()
      .regex(/^[a-z0-9_]{1,80}$/u)
      .optional(),
    status: z.string().trim().min(1).max(40).optional(),
    page: githubPageSchema,
  })
  .strict();
export const internalMcpGithubGetWorkflowRunInputSchema = z
  .object({ ...githubTarget, ...githubRunIdentitySchema })
  .strict();
export const internalMcpGithubGetJobLogInputSchema = z
  .object({
    ...githubTarget,
    ...githubRunIdentitySchema,
    jobId: githubNumberSchema,
    /** The last N lines are returned (default 200). */
    tailLines: z.number().int().min(1).max(1000).optional(),
  })
  .strict();
export const internalMcpGithubProjectBoardInputSchema = z
  .object({
    connectionId: githubConnectionIdSchema,
    /** Leave out to list the projects attached to the connection. */
    projectId: z.string().trim().min(1).max(500).optional(),
    viewId: z.string().trim().min(1).max(500).optional(),
    cursor: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

export const internalMcpGithubCreateIssueInputSchema = z
  .object({
    ...githubTarget,
    title: z.string().trim().min(1).max(256),
    body: z.string().max(40_000).optional(),
    labels: githubNameListSchema.optional(),
    assignees: githubNameListSchema.optional(),
  })
  .strict();
export const internalMcpGithubUpdateIssueInputSchema = z
  .object({
    ...githubIssueTarget,
    title: z.string().trim().min(1).max(256).optional(),
    body: z.string().max(40_000).optional(),
    state: z.enum(["open", "closed"]).optional(),
    stateReason: z.enum(["completed", "not_planned"]).optional(),
    /** Exact name of one of the repository's statuses (see github_get_issue); not together with `state`. */
    status: z.string().trim().min(1).max(100).optional(),
    addLabels: githubNameListSchema.optional(),
    removeLabels: githubNameListSchema.optional(),
    addAssignees: githubNameListSchema.optional(),
    removeAssignees: githubNameListSchema.optional(),
  })
  .strict();
export const internalMcpGithubCommentInputSchema = z
  .object({ ...githubIssueTarget, body: z.string().trim().min(1).max(4_000) })
  .strict();
export const internalMcpGithubAddIssueAttachmentsInputSchema = z
  .object({
    ...githubTarget,
    issueNumber: githubNumberSchema,
    paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(10),
  })
  .strict();
export const internalMcpGithubCreatePullRequestInputSchema = z
  .object({
    ...githubTarget,
    /** The source branch; when it lives in a fork, pass the fork as headRepository. */
    head: z.string().trim().min(1).max(256),
    headRepository: githubRepositorySchema.optional(),
    base: z.string().trim().min(1).max(256),
    title: z.string().trim().min(1).max(256),
    body: z.string().max(40_000).optional(),
    draft: z.boolean().optional(),
    /** Free text appended to the description on its own line, e.g. "Closes owner/repo#12". */
    closes: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export const internalMcpGithubUpdatePullRequestInputSchema = z
  .object({
    ...githubIssueTarget,
    /** Additions only, as in the app: labels and assignees are never removed by this tool. */
    addLabels: githubNameListSchema.optional(),
    addAssignees: githubNameListSchema.optional(),
    requestReviewers: githubNameListSchema.optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.addLabels?.length || value.addAssignees?.length || value.requestReviewers?.length),
    "Add at least one label, assignee or reviewer.",
  );
export const internalMcpGithubPullRequestActionInputSchema = z
  .object({
    ...githubIssueTarget,
    action: z.enum(["merge", "ready", "close", "reopen", "enable_auto_merge", "disable_auto_merge"]),
    mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
    /** Refuse unless the pull request still has this head commit. */
    expectedHeadSha: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/iu)
      .optional(),
  })
  .strict();
export const internalMcpGithubRerunWorkflowInputSchema = z
  .object({
    ...githubTarget,
    ...githubRunIdentitySchema,
    mode: z.enum(["failed", "all", "job"]).optional(),
    jobId: githubNumberSchema.optional(),
  })
  .strict()
  .refine((value) => (value.mode === "job") === (value.jobId !== undefined), "A job ID is required only for mode job.");
export const internalMcpGithubCancelWorkflowRunInputSchema = z
  .object({ ...githubTarget, ...githubRunIdentitySchema })
  .strict();
export const internalMcpGithubDispatchWorkflowInputSchema = z
  .object({
    ...githubTarget,
    workflowId: githubNumberSchema,
    ref: z.string().trim().min(1).max(256),
    inputs: z.record(z.string().max(100), z.union([z.string().max(65535), z.boolean(), z.number()])).optional(),
  })
  .strict();
export const internalMcpGithubUpdateProjectItemFieldInputSchema = z
  .object({
    connectionId: githubConnectionIdSchema,
    projectId: z.string().trim().min(1).max(500),
    viewId: z.string().trim().min(1).max(500).optional(),
    itemId: z.string().trim().min(1).max(500),
    fieldName: z.string().trim().min(1).max(500),
    /** The option's name, or null to clear the field. */
    optionName: z.string().trim().min(1).max(500).nullable(),
  })
  .strict();
export const internalMcpGithubStartDevelopmentInputSchema = z
  .object({
    connectionId: githubConnectionIdSchema,
    /** The issue the work is for. Optional: development without an issue is allowed. */
    issue: z.object({ repository: githubRepositorySchema, number: githubNumberSchema }).strict().optional(),
    /** Any repository the connection can reach; it may differ from the issue's repository. */
    destinationRepository: githubRepositorySchema,
    baseBranch: z.string().trim().min(1).max(256).optional(),
    branch: branchSchema.min(1),
    /** Default true when an issue is given. */
    storeIssueContext: z.boolean().optional(),
    agent: z.enum(["claude", "codex", "copilot", "opencode", "gemini"]).optional(),
    prompt: z.string().trim().min(1).max(16_000).optional(),
    /** For the NEW workspace. Both only narrow: they can never exceed what the calling workspace has. */
    githubMcpEnabled: z.boolean().optional(),
    jiraMcpEnabled: z.boolean().optional(),
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/u)
      .optional(),
  })
  .strict();

/** Operation name → input schema for every GitHub tool. */
export const internalMcpGithubInputSchemas = {
  github_list_connections: internalMcpGithubEmptyInputSchema,
  github_list_repositories: internalMcpGithubListRepositoriesInputSchema,
  github_search_issues: internalMcpGithubSearchIssuesInputSchema,
  github_get_issue: internalMcpGithubGetIssueInputSchema,
  github_get_attachment: internalMcpGithubGetAttachmentInputSchema,
  github_search_pull_requests: internalMcpGithubSearchPullRequestsInputSchema,
  github_get_pull_request: internalMcpGithubPullRequestInputSchema,
  github_list_workflows: internalMcpGithubListWorkflowsInputSchema,
  github_list_workflow_runs: internalMcpGithubListWorkflowRunsInputSchema,
  github_get_workflow_run: internalMcpGithubGetWorkflowRunInputSchema,
  github_get_job_log: internalMcpGithubGetJobLogInputSchema,
  github_get_project_board: internalMcpGithubProjectBoardInputSchema,
  github_create_issue: internalMcpGithubCreateIssueInputSchema,
  github_update_issue: internalMcpGithubUpdateIssueInputSchema,
  github_comment_issue: internalMcpGithubCommentInputSchema,
  github_add_issue_attachments: internalMcpGithubAddIssueAttachmentsInputSchema,
  github_create_pull_request: internalMcpGithubCreatePullRequestInputSchema,
  github_comment_pull_request: internalMcpGithubCommentInputSchema,
  github_update_pull_request: internalMcpGithubUpdatePullRequestInputSchema,
  github_pull_request_action: internalMcpGithubPullRequestActionInputSchema,
  github_rerun_workflow: internalMcpGithubRerunWorkflowInputSchema,
  github_cancel_workflow_run: internalMcpGithubCancelWorkflowRunInputSchema,
  github_dispatch_workflow: internalMcpGithubDispatchWorkflowInputSchema,
  github_update_project_item_field: internalMcpGithubUpdateProjectItemFieldInputSchema,
  github_start_development: internalMcpGithubStartDevelopmentInputSchema,
} as const;
export type InternalMcpGithubOperation = keyof typeof internalMcpGithubInputSchemas;
export function isInternalMcpGithubOperation(operation: string): operation is InternalMcpGithubOperation {
  return Object.hasOwn(internalMcpGithubInputSchemas, operation);
}
/** The operation kind of a `github_start_development` run, shared with the runtime's restart reconciliation. */
export const OPERATION_KIND_GITHUB_MCP_DEVELOPMENT = "github-mcp-development";

/** The one request envelope the stdio bridge sends to the broker. */
export const internalMcpRequestSchema = z.discriminatedUnion("operation", [
  ...gitlabMcpRequestSchemas,
  ...internalMcpDevelopmentRequestSchemas,
  z.strictObject({ operation: z.literal("gitea"), input: giteaMcpInputSchema }),
  z.object({ operation: z.literal("prepare"), input: internalMcpPrepareInputSchema }).strict(),
  z.object({ operation: z.literal("start"), input: internalMcpStartInputSchema }).strict(),
  z.object({ operation: z.literal("operation_get"), input: internalMcpOperationGetInputSchema }).strict(),
  z.object({ operation: z.literal("task_list"), input: internalMcpTaskListInputSchema }).strict(),
  z.object({ operation: z.literal("task_get"), input: internalMcpTaskGetInputSchema }).strict(),
  z.object({ operation: z.literal("automation_event_catalog"), input: internalMcpAutomationEmptyInputSchema }).strict(),
  z.object({ operation: z.literal("automation_list"), input: internalMcpAutomationEmptyInputSchema }).strict(),
  z.object({ operation: z.literal("automation_get"), input: internalMcpAutomationGetInputSchema }).strict(),
  z.object({ operation: z.literal("automation_create"), input: internalMcpAutomationCreateInputSchema }).strict(),
  z.object({ operation: z.literal("automation_delete"), input: internalMcpAutomationGetInputSchema }).strict(),
  z.object({ operation: z.literal("automation_update"), input: automationUpdateSchema }).strict(),
  z.object({ operation: z.literal("automation_set_enabled"), input: automationSetEnabledSchema }).strict(),
  z.object({ operation: z.literal("automation_run_now"), input: automationRunNowSchema }).strict(),
  z.object({ operation: z.literal("automation_stop_run"), input: automationRunRefSchema }).strict(),
  z.object({ operation: z.literal("companion_create"), input: internalMcpCompanionCreateInputSchema }).strict(),
  z.object({ operation: z.literal("companion_start"), input: internalMcpCompanionControlInputSchema }).strict(),
  z.object({ operation: z.literal("companion_pause"), input: internalMcpCompanionControlInputSchema }).strict(),
  z.object({ operation: z.literal("companion_answer"), input: internalMcpCompanionAnswerInputSchema }).strict(),
  z.object({ operation: z.literal("jira_get_issue"), input: internalMcpJiraGetIssueInputSchema }).strict(),
  z.object({ operation: z.literal("jira_search"), input: internalMcpJiraSearchInputSchema }).strict(),
  z.object({ operation: z.literal("jira_my_open_issues"), input: internalMcpJiraMyOpenIssuesInputSchema }).strict(),
  z.object({ operation: z.literal("jira_get_comments"), input: internalMcpJiraCommentsInputSchema }).strict(),
  z.object({ operation: z.literal("jira_list_projects"), input: internalMcpJiraConnectionInputSchema }).strict(),
  z.object({ operation: z.literal("jira_list_connections"), input: internalMcpJiraEmptyInputSchema }).strict(),
  z.object({ operation: z.literal("jira_list_filters"), input: internalMcpJiraConnectionInputSchema }).strict(),
  z.object({ operation: z.literal("jira_get_filter"), input: internalMcpJiraSavedFilterInputSchema }).strict(),
  z.object({ operation: z.literal("jira_list_boards"), input: internalMcpJiraConnectionInputSchema }).strict(),
  z.object({ operation: z.literal("jira_board_view"), input: internalMcpJiraBoardViewInputSchema }).strict(),
  z.object({ operation: z.literal("jira_active_sprint"), input: internalMcpJiraActiveSprintInputSchema }).strict(),
  z.object({ operation: z.literal("jira_get_transitions"), input: internalMcpJiraTransitionsInputSchema }).strict(),
  z.object({ operation: z.literal("jira_get_attachment"), input: internalMcpJiraAttachmentInputSchema }).strict(),
  z.object({ operation: z.literal("jira_linked_work"), input: internalMcpJiraLinkedWorkInputSchema }).strict(),
  z.object({ operation: z.literal("jira_propose_comment"), input: internalMcpJiraProposeCommentInputSchema }).strict(),
  z
    .object({
      operation: z.literal("github_list_connections"),
      input: internalMcpGithubInputSchemas.github_list_connections,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_list_repositories"),
      input: internalMcpGithubInputSchemas.github_list_repositories,
    })
    .strict(),
  z
    .object({ operation: z.literal("github_search_issues"), input: internalMcpGithubInputSchemas.github_search_issues })
    .strict(),
  z
    .object({ operation: z.literal("github_get_issue"), input: internalMcpGithubInputSchemas.github_get_issue })
    .strict(),
  z
    .object({
      operation: z.literal("github_get_attachment"),
      input: internalMcpGithubInputSchemas.github_get_attachment,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_search_pull_requests"),
      input: internalMcpGithubInputSchemas.github_search_pull_requests,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_get_pull_request"),
      input: internalMcpGithubInputSchemas.github_get_pull_request,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_list_workflows"),
      input: internalMcpGithubInputSchemas.github_list_workflows,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_list_workflow_runs"),
      input: internalMcpGithubInputSchemas.github_list_workflow_runs,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_get_workflow_run"),
      input: internalMcpGithubInputSchemas.github_get_workflow_run,
    })
    .strict(),
  z
    .object({ operation: z.literal("github_get_job_log"), input: internalMcpGithubInputSchemas.github_get_job_log })
    .strict(),
  z
    .object({
      operation: z.literal("github_get_project_board"),
      input: internalMcpGithubInputSchemas.github_get_project_board,
    })
    .strict(),
  z
    .object({ operation: z.literal("github_create_issue"), input: internalMcpGithubInputSchemas.github_create_issue })
    .strict(),
  z
    .object({ operation: z.literal("github_update_issue"), input: internalMcpGithubInputSchemas.github_update_issue })
    .strict(),
  z
    .object({ operation: z.literal("github_comment_issue"), input: internalMcpGithubInputSchemas.github_comment_issue })
    .strict(),
  z
    .object({
      operation: z.literal("github_add_issue_attachments"),
      input: internalMcpGithubInputSchemas.github_add_issue_attachments,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_create_pull_request"),
      input: internalMcpGithubInputSchemas.github_create_pull_request,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_comment_pull_request"),
      input: internalMcpGithubInputSchemas.github_comment_pull_request,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_update_pull_request"),
      input: internalMcpGithubInputSchemas.github_update_pull_request,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_pull_request_action"),
      input: internalMcpGithubInputSchemas.github_pull_request_action,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_rerun_workflow"),
      input: internalMcpGithubInputSchemas.github_rerun_workflow,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_cancel_workflow_run"),
      input: internalMcpGithubInputSchemas.github_cancel_workflow_run,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_dispatch_workflow"),
      input: internalMcpGithubInputSchemas.github_dispatch_workflow,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_update_project_item_field"),
      input: internalMcpGithubInputSchemas.github_update_project_item_field,
    })
    .strict(),
  z
    .object({
      operation: z.literal("github_start_development"),
      input: internalMcpGithubInputSchemas.github_start_development,
    })
    .strict(),
]);
export type InternalMcpRequest = z.infer<typeof internalMcpRequestSchema>;

export type InternalMcpRoleRef = { providerId: string; model: string; effort?: string };

export interface InternalMcpSourceSummary {
  index: number;
  path: string;
  origin: string;
  sha256: string;
  bytes: number;
  access: "host-provided" | "runtime-read";
  snapshotPath: string;
  preview: string;
}

export interface InternalMcpPrepareResult {
  preparationId: string;
  status: "requires_input" | "ready";
  missingInputs: string[];
  errors: Array<{ code: InternalMcpErrorCode; field?: string; message: string }>;
  choices: {
    providers: Array<{
      id: string;
      name: string;
      available: boolean;
      models: Array<{ id: string; name: string; suggestedRole: string | null; suggestedEffort?: string }>;
      customModelAllowed: true;
      effortLevels: string[];
    }>;
    checkout: {
      modes: Array<"here" | "worktree">;
      repositories: Array<{ path: string; head: string; dirty: boolean }>;
      suggestedBranch: string;
    };
  };
  defaults: { worker: InternalMcpRoleRef; judge: InternalMcpRoleRef; maxRounds: number; isolated: boolean };
  summary: Record<string, unknown>;
  inputHash: string;
  expiresAt: string;
}

export interface InternalMcpTaskOverview {
  workspaceId: string;
  taskId: string;
  name: string;
  state: string;
  parentWorkspaceId: string;
  currentRound: number;
  maxRounds: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastActivityAt: string | null;
  awaitingUserInTerminal: Array<"worker" | "judge">;
}

export type InternalMcpOperationStep =
  "preparing-worktree" | "creating-workspace" | "starting" | "ready" | "failed" | "interrupted";

export interface InternalMcpEligibility {
  supported: boolean;
  provider: AgentCliProvider | null;
  reason: string | null;
}

const INTERNAL_MCP_UNSUPPORTED_REASON =
  "The internal MCP is available only when this tab directly launches Claude Code, Codex, GitHub Copilot, OpenCode or Gemini CLI.";

export function getInternalMcpEligibility(command: unknown): InternalMcpEligibility {
  const parsed = parseAgentCommand(command);
  return parsed
    ? { supported: true, provider: parsed.provider, reason: null }
    : { supported: false, provider: null, reason: INTERNAL_MCP_UNSUPPORTED_REASON };
}
