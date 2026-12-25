import { githubWorkItemRepository } from "../shared/github-work-item.js";
import { gitHubReactionLabels, type GitHubReaction } from "../shared/github-reaction.js";
import {
  gitHubIssueBodyLimit,
  gitHubIssueCommentLimit,
  gitHubIssueNameLimit,
  gitHubIssueNamesLimit,
} from "../shared/github-issue.js";
import {
  gitHubPullRequestSearchPageLimit,
  gitHubMergeRequestIdPattern,
  gitHubPullRequestTitleQueryPattern,
  gitHubPullRequestSearchStates,
  gitHubPullRequestSearchAuthorPattern,
  gitHubPullRequestSearchLabelPattern,
  gitHubPullRequestSearchBranchPattern,
  gitHubNamedPullRequestTemplatePattern,
} from "../shared/github-pr-lookup.js";
import { z } from "zod";
import { githubCommitShaSchema } from "../shared/github-review-history.js";
import { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
import {
  gitLabMergeRequestSearchAuthorPattern,
  gitLabMergeRequestSearchBranchPattern,
  gitLabMergeRequestSearchLabelPattern,
  gitLabMergeRequestSearchStates,
  gitLabMergeRequestSearchTitlePattern,
} from "../shared/gitlab-merge-request-discovery.js";
import {
  reviewGitConfirmationSchema,
  reviewGitOperationKindSchema,
  reviewGitReviewInputSchema,
} from "../shared/review-git-events.js";
import { EFFORT_LEVELS, MODEL_ID_MAX_LENGTH, MODEL_ID_RULE, isValidModelId } from "../shared/agent-provider-catalog.js";
import { JIRA_SMART_FILTER_IDS } from "../shared/jira-smart-filters.js";
import { REMOTE_CWD_MAX_LENGTH } from "../shared/ssh-remote-cwd.js";
import { SSH_FILE_TEXT_MAX_BYTES } from "../shared/ssh-file-events.js";
import { normalizeSshTmuxName } from "../shared/ssh-tmux.js";
import { USAGE_INTERVAL_OPTIONS, USAGE_WARN_PERCENT_OPTIONS } from "../shared/agent-usage.js";
import {
  JIRA_CONNECTION_HEALTH_STATES,
  JIRA_REQUEST_ERROR_CODES,
  JIRA_SAFE_ERROR_CODES,
  JIRA_WRITE_SAFE_CODE_PATTERN,
} from "../shared/jira-error-codes.js";
import { REVIEW_WORKSPACE_KINDS } from "../shared/review-providers.js";
import {
  gitHubReviewerLoginSchema,
  reviewPrActionSchema,
  reviewPrActionOptionsSchema,
} from "../shared/review-pr-actions.js";
export { remoteSessionRevokeSchema } from "../shared/remote-access.js";
export {
  gitLabProjectPipelinesListSchema,
  gitLabProjectPipelineProjectsSchema,
  gitLabProjectPipelineSchema,
  gitLabProjectPipelineRefsSchema,
  gitLabProjectJobLogSchema,
  gitLabRunProjectPipelineSchema,
  gitLabProjectPipelineActionSchema,
} from "../shared/gitlab-project-pipelines.js";
export type {
  GitLabProjectPipelinesList,
  GitLabProjectPipelineProjects,
  GitLabProjectPipelineRef,
  GitLabProjectPipelineRefs,
  GitLabProjectJobLog,
  GitLabRunProjectPipeline,
  GitLabProjectPipelineAction,
} from "../shared/gitlab-project-pipelines.js";
export { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
export {
  gitLabIssueProjectsSchema,
  gitLabIssueAssigneesSchema,
  gitLabIssueSearchSchema,
  gitLabIssueRefSchema,
  gitLabIssueCreateSchema,
  gitLabIssueUpdateSchema,
  gitLabIssueCommentSchema,
  gitLabIssueStatusSchema,
  gitLabIssueAttachmentUploadSchema,
  gitLabIssueWorkspaceLinkSchema,
  gitLabIssueWorkspaceUnlinkSchema,
} from "../shared/gitlab-issues.js";
export type {
  GitLabIssueProjects,
  GitLabIssueAssignees,
  GitLabIssueSearch,
  GitLabIssueRef,
  GitLabIssueCreate,
  GitLabIssueUpdate,
  GitLabIssueComment,
  GitLabIssueStatus,
  GitLabIssueAttachmentUpload,
  GitLabIssueWorkspaceLinkRequest,
  GitLabIssueWorkspaceUnlinkRequest,
} from "../shared/gitlab-issues.js";

import type { AccountUiState } from "./account/account-state.js";
import {
  JIRA_POLL_DEFAULT_SECONDS,
  JIRA_POLL_MAX_SECONDS,
  JIRA_POLL_MIN_SECONDS,
} from "../shared/jira-poll-interval.js";

/**
 * Zod schemas for IPC payload validation.
 * Only covers handlers that accept complex objects from the renderer.
 */

const nonEmptyString = z.string().min(1);
const sshLaunchViaSchema = z.enum(["default", "ssh2", "system-ssh", "wsl"]);

// Git refs cannot start with '-' — prevents option injection in execFile args arrays.
const safeGitRef = z.string().refine((v) => !v.startsWith("-"), {
  message: "Git ref cannot start with '-'",
});

const sshInlineAuthSchema = z
  .object({
    methods: z.array(z.enum(["password", "publickey", "keyboard-interactive", "agent"])).default(["publickey"]),
    keyRef: z.string().optional(),
    certRef: z.string().optional(),
    passwordRef: z.string().optional(),
    passphraseRef: z.string().optional(),
    agent: z.enum(["auto", "socket", "pageant", "pipe", "off"]).optional(),
  })
  .passthrough();

const sshInlineSchema = z
  .object({
    host: nonEmptyString,
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().optional(),
    hostKeyPolicy: z.enum(["strict", "warn", "accept-new"]).optional(),
    auth: sshInlineAuthSchema,
    advanced: z
      .object({
        launchVia: sshLaunchViaSchema.default("default"),
        portOverride: z.boolean().optional(),
        command: z.string().optional(),
        sshPath: z.string().nullable().optional(),
        agentForward: z.boolean().optional(),
        keepaliveIntervalMs: z.number().int().min(0).nullable().optional(),
        keepaliveCountMax: z.number().int().min(0).nullable().optional(),
        compression: z.boolean().nullable().optional(),
        wsl: z
          .object({
            distro: z.string().trim().min(1).nullable().optional(),
            user: z
              .string()
              .trim()
              .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/)
              .nullable()
              .optional(),
            exec: z
              .string()
              .trim()
              .min(1)
              .refine((value) => !value.startsWith("-") && !/[\0\r\n]/.test(value))
              .optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .partial()
      .default({}),
  })
  .passthrough();

const panelLaunchSchema = z
  .object({
    kind: z.string().optional(),
    file: z.string().optional(),
    args: z.array(z.string()).optional(),
    sshHostId: z.string().optional(),
    sshInline: sshInlineSchema.optional(),
    remoteCwd: z.string().max(REMOTE_CWD_MAX_LENGTH).optional(),
    tmux: z
      .object({
        name: z.string().refine((name) => normalizeSshTmuxName(name) !== null, "Invalid tmux session name"),
        readOnly: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough()
  .refine((launch) => launch.tmux === undefined || launch.kind === "ssh", {
    path: ["tmux"],
    message: "A tmux target requires an SSH launch",
  })
  .nullable()
  .optional();

export const workspaceSchema = z
  .object({
    id: nonEmptyString,
    name: z.string(),
    cwd: z.string().optional(),
    gitRoots: z.array(z.string()).optional(),
    kind: z.string().optional(),
    internalMcpEnabled: z.boolean().optional(),
    sshMcpEnabled: z.boolean().optional(),
    sandboxEnabled: z.boolean().optional(),
    sandboxAllowedDomains: z.array(z.string().max(260)).max(200).optional(),
    sandboxBlockedDomains: z.array(z.string().max(260)).max(200).optional(),
    sandboxKeychainRead: z.boolean().optional(),
    sandboxHostCommands: z
      .array(
        // Limits and messages belong to `validateSandboxHostCommands`, which saveWorkspace runs: a limit here would
        // reach the user as a schema error instead of a sentence.
        z.object({
          name: z.string(),
          program: z.string(),
          fixedArgs: z.array(z.string()).max(200),
          blockedArgs: z.array(z.string()).max(200),
        }),
      )
      .max(200)
      .optional(),
    jiraMcpEnabled: z.boolean().optional(),
    githubMcpEnabled: z.boolean().optional(),
    gitlabMcpEnabled: z.boolean().optional(),
    giteaMcpEnabled: z.boolean().optional(),
    jiraMcpCommentDrafts: z
      .array(
        z
          .object({
            id: nonEmptyString.max(128),
            ref: z
              .object({
                provider: z.literal("jira"),
                connectionId: nonEmptyString.max(128),
                issueId: nonEmptyString.max(128),
                issueKey: nonEmptyString.max(128),
              })
              .strict(),
            body: z.string().min(1).max(32_000),
            sourceWorkspaceId: nonEmptyString.max(128),
            sourceTaskId: nonEmptyString.max(128).optional(),
            createdAt: z.string().max(64),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    panels: z
      .array(
        z
          .object({
            id: nonEmptyString,
            title: z.string(),
            command: z.string().optional(),
            cwd: z.string().optional(),
            shell: z.boolean().optional(),
            startup: z.string().optional(),
            sshMcpEnabled: z.boolean().optional(),
            sandboxShell: z.boolean().optional(),
            hostedBy: z.string().optional(),
            launch: panelLaunchSchema,
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
export type Workspace = z.infer<typeof workspaceSchema>;

export const projectSchema = workspaceSchema;
export type Project = z.infer<typeof projectSchema>;

export const workspaceUIStateSchema = z.object({
  workspaceId: nonEmptyString,
  uiState: z.object({
    activeViewId: z.string().optional(),
    splitLayout: z.enum(["cols", "rows", "top-split", "left-split", "grid"]).nullable().optional(),
    splitViewIds: z.array(z.string()).optional(),
    activeRootPath: z.string().optional(),
    gitViewPreferences: z.record(z.string(), z.enum(["history", "changes", "review"])).optional(),
  }),
});
export type WorkspaceUIState = z.infer<typeof workspaceUIStateSchema>;

export const settingsSchema = z
  .object({
    palette: z.enum(["default", "soft", "autumn", "winter", "forest"]).optional(),
    git: z
      .object({
        ui: z.object({}).passthrough().optional(),
      })
      .passthrough()
      .optional(),
    remoteAccess: z.object({ paused: z.boolean().optional() }).passthrough().optional(),
    ssh: z
      .object({
        defaultLaunchVia: z.enum(["ssh2", "system-ssh", "wsl"]).optional(),
        systemSshPath: z.string().trim().optional(),
        wslDefaultDistro: z.string().trim().optional(),
        wslSshExec: z
          .string()
          .trim()
          .min(1)
          .refine((value) => !value.startsWith("-") && !/[\0\r\n]/.test(value))
          .optional(),
        agentPath: z.string().optional(),
        defaultAgentMode: z.enum(["auto", "socket", "pageant", "pipe", "off"]).optional(),
        requireEncryptedStorage: z.boolean().optional(),
      })
      .optional(),
  })
  .passthrough();
export type SettingsPayload = z.infer<typeof settingsSchema>;

export const agentUsageSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    intervalMinutes: z
      .number()
      .refine((value) => (USAGE_INTERVAL_OPTIONS as readonly number[]).includes(value), "Unsupported interval.")
      .optional(),
    recordHistory: z.boolean().optional(),
    limitWarnings: z.boolean().optional(),
    warnAtPercent: z
      .number()
      .refine((value) => (USAGE_WARN_PERCENT_OPTIONS as readonly number[]).includes(value), "Unsupported threshold.")
      .optional(),
    autoSnapshot: z.boolean().optional(),
  })
  .strict();

export const usageHistoryQuerySchema = z
  .object({
    provider: z.enum(["claude", "codex"]),
    accountKey: z.string().min(1).max(256),
    windowLabel: z.string().min(1).max(128),
    scope: z.string().max(128),
    from: z.number().finite(),
    to: z.number().finite(),
    maxPoints: z.number().int().min(1).max(2000),
  })
  .strict();

export const azureConnectionSchema = z
  .object({
    organization: z.string().optional(),
    project: z.string().optional(),
    pat: z.string().optional(),
    /** Owning profile — validated against the caller viewer's profile in saveAzureConnection. */
    profileId: z.string().optional(),
  })
  .passthrough();
export type AzureConnectionPayload = z.infer<typeof azureConnectionSchema>;

export const jiraConnectionIdSchema = nonEmptyString;
export const jiraConnectionSaveSchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().trim().min(1).max(80),
  deployment: z.enum(["cloud", "data-center"]),
  webUrl: z.string().url(),
  apiBaseUrl: z.string().url(),
  email: z.string().trim().email().max(254).optional(),
  apiToken: z.string().max(4096).optional(),
  pat: z.string().optional(),
  authMode: z.enum(["pat", "apim"]).optional(),
  subscriptionKey: z.string().max(4096).optional(),
  subscriptionHeaderName: z.string().trim().min(1).max(128).optional(),
  clientCertificatePath: z.string().max(4096).optional(),
  clientCertificatePassword: z.string().max(4096).optional(),
  clearClientCertificatePassword: z.boolean().optional(),
  profileId: z.string().optional(),
  accountPurpose: z.enum(["personal", "technical"]).optional(),
});
export const jiraConnectionTestSchema = jiraConnectionSaveSchema;
export const jiraSearchSchema = z.object({
  connectionId: nonEmptyString,
  jql: z.string().max(2000).default(""),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().max(2048).optional(),
  cacheOnly: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
  refreshInBackground: z.boolean().optional(),
  projectKeys: z
    .array(
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    )
    .max(50)
    .optional(),
});
export const jiraBoardSearchSchema = z.object({
  connectionId: nonEmptyString,
  query: z.string().trim().max(255).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z
    .string()
    .regex(/^\d{1,8}$/)
    .optional(),
  projectKeys: z
    .array(
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    )
    .max(50)
    .optional(),
});
export const jiraConnectionMetadataSchema = z.object({
  connectionId: nonEmptyString,
  label: z.string().trim().min(1).max(80),
  accountPurpose: z.enum(["personal", "technical"]),
  issueKeyPrefixes: z
    .array(
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    )
    .max(50),
  defaultJql: z.string().trim().max(2000),
  projectKeys: z
    .array(
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    )
    .max(100),
  pollSeconds: z.number().int().min(JIRA_POLL_MIN_SECONDS).max(JIRA_POLL_MAX_SECONDS),
});
export const jiraRepoBindingPreferenceQuerySchema = z.object({
  connectionId: nonEmptyString,
  projectKey: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
});
export const jiraSavedFilterLookupSchema = z.object({
  connectionId: nonEmptyString,
  filterId: z.string().regex(/^\d{1,20}$/),
});
export const jiraRepoBindingPreferenceDtoSchema = z
  .object({
    profileId: nonEmptyString.max(128),
    jiraConnectionId: nonEmptyString.max(128),
    projectKey: z.string().regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    provider: z.enum(REVIEW_WORKSPACE_KINDS),
    connectionId: nonEmptyString.max(128),
    repoId: nonEmptyString.max(255),
    projectId: z.string().max(255).optional(),
    repoName: z.string().max(255),
    remoteUrl: z.string().max(2048),
    baseBranch: z.string().max(255),
  })
  .strict();
export const jiraIssueLookupSchema = z.object({
  connectionId: nonEmptyString,
  issueId: z.string().min(1).max(128),
  cacheOnly: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
  refreshInBackground: z.boolean().optional(),
});
export const jiraAttachmentLookupSchema = z
  .object({
    connectionId: nonEmptyString.max(128),
    issueId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    attachmentId: z.string().min(1).max(32).regex(/^\d+$/),
  })
  .strict();
export const jiraAttachmentUploadSchema = z
  .object({
    connectionId: nonEmptyString.max(128),
    issueId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();
export const jiraRemoteCommentsSchema = z.object({ connectionId: nonEmptyString, issueId: z.string().min(1).max(128) });
export const jiraBoardViewSchema = z.object({
  connectionId: nonEmptyString,
  boardId: z.number().int().min(1),
  mode: z.enum(["issues", "backlog", "sprints"]).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,5}$/)
    .optional(),
  sprintId: z.number().int().positive().optional(),
  quickFilterIds: z.array(z.number().int().positive()).max(50).optional(),
  assignee: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("user"), id: nonEmptyString.max(255) }).strict(),
      z.object({ kind: z.literal("unassigned") }).strict(),
    ])
    .optional(),
  doneWithinDays: z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)]).optional(),
  cacheOnly: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
  refreshInBackground: z.boolean().optional(),
  projectKeys: z
    .array(
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    )
    .max(50)
    .optional(),
});
export const jiraBoardQuickFiltersSchema = z.object({
  connectionId: nonEmptyString,
  boardId: z.number().int().positive(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,5}$/)
    .optional(),
  cacheOnly: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
  refreshInBackground: z.boolean().optional(),
});
export const jiraUserSearchSchema = z.object({
  connectionId: nonEmptyString,
  query: z.string().trim().min(1).max(100),
  limit: z.number().int().min(1).max(50).optional(),
});
const jiraWriteIssueRefSchema = z.object({
  connectionId: nonEmptyString,
  issueId: nonEmptyString,
  issueKey: nonEmptyString,
});
export const quickFixJiraIssueRefSchema = jiraWriteIssueRefSchema.strict();
export const jiraRecentListSchema = z
  .object({ connectionId: nonEmptyString, limit: z.number().int().min(1).max(20).optional() })
  .strict();
export const jiraWorkspaceViewsGetSchema = z.object({ workspaceId: nonEmptyString }).strict();
export const jiraIssuePopoutSchema = z
  .object({
    workspaceId: nonEmptyString,
    ref: jiraWriteIssueRefSchema.strict(),
    summary: z.string().max(500).optional(),
  })
  .strict();
export type JiraIssuePopoutPayload = z.infer<typeof jiraIssuePopoutSchema>;
const jiraProjectKeysSchema = z
  .array(
    z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
  )
  .max(50);
export const jiraWorkspaceProjectScopeGetSchema = z
  .object({ workspaceId: nonEmptyString, connectionId: nonEmptyString })
  .strict();
export const jiraWorkspaceProjectScopeSetSchema = z
  .object({ workspaceId: nonEmptyString, connectionId: nonEmptyString, projectKeys: jiraProjectKeysSchema.nullable() })
  .strict();
export const jiraWorkspaceProjectScopeDtoSchema = jiraProjectKeysSchema.nullable();
export const jiraWorkspaceViewInputSchema = z
  .object({
    viewId: nonEmptyString.max(128).optional(),
    kind: z.enum(["board", "personal"]),
    connectionId: nonEmptyString.max(256),
    boardId: z.number().int().positive().nullable().optional(),
    boardName: z.string().trim().max(200).optional(),
    title: z.string().trim().max(200).optional(),
    mode: z.enum(["issues", "backlog", "sprints"]).optional(),
    sprintId: z.number().int().positive().nullable().optional(),
    quickFilterIds: z.array(z.number().int().positive()).max(50).optional(),
    assignee: z
      .discriminatedUnion("kind", [
        z
          .object({ kind: z.literal("user"), id: nonEmptyString.max(255), label: z.string().max(256).optional() })
          .strict(),
        z.object({ kind: z.literal("unassigned") }).strict(),
      ])
      .nullable()
      .optional(),
    doneWithinDays: z
      .union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)])
      .nullable()
      .optional(),
    presentation: z.enum(["board", "list"]).optional(),
    statusFilter: z.string().max(200).nullable().optional(),
    personalScope: z.enum(["open", "all"]).optional(),
    projectKeys: jiraProjectKeysSchema.nullable().optional(),
  })
  .strict()
  .superRefine((view, ctx) => {
    if (view.kind === "board" && !view.boardId)
      ctx.addIssue({ code: "custom", path: ["boardId"], message: "A board view requires a board." });
    if (view.kind === "personal" && view.boardId != null)
      ctx.addIssue({ code: "custom", path: ["boardId"], message: "A personal view cannot target a team board." });
    if (view.kind === "board" && view.personalScope !== undefined)
      ctx.addIssue({ code: "custom", path: ["personalScope"], message: "Only personal views have an issue scope." });
  });
export const jiraWorkspaceViewSaveSchema = z
  .object({ workspaceId: nonEmptyString, view: jiraWorkspaceViewInputSchema })
  .strict();
export const jiraWorkspaceViewTargetSchema = z
  .object({ workspaceId: nonEmptyString, viewId: nonEmptyString.max(128) })
  .strict();
export const jiraWorkspaceViewRefreshSchema = z
  .object({ workspaceId: nonEmptyString, viewId: nonEmptyString.max(128).optional() })
  .strict();
export const jiraWorkspaceViewRenameSchema = z
  .object({ workspaceId: nonEmptyString, viewId: nonEmptyString.max(128), title: z.string().trim().min(1).max(200) })
  .strict();
export const jiraWorkspaceViewReorderSchema = z
  .object({ workspaceId: nonEmptyString, viewIds: z.array(nonEmptyString.max(128)).max(50) })
  .strict()
  .refine(({ viewIds }) => new Set(viewIds).size === viewIds.length, "View order cannot contain duplicates.");
export const jiraRememberSearchSchema = z
  .object({
    connectionId: nonEmptyString,
    jql: z.string().trim().min(1).max(2000),
    label: z.string().trim().max(200).optional(),
  })
  .strict();
export const jiraRememberIssueViewedSchema = z
  .object({ ref: jiraWriteIssueRefSchema.extend({ provider: z.literal("jira") }) })
  .strict();
export const jiraWorkspaceIssueLinkSchema = z.object({ workspaceId: nonEmptyString, ref: jiraWriteIssueRefSchema });
export const jiraCommentDraftSaveSchema = z.object({
  sourceWorkspaceId: nonEmptyString,
  ref: jiraWriteIssueRefSchema,
  body: z.string().trim().min(1).max(32_000),
});
export const jiraCommentDraftDeleteSchema = z.object({ sourceWorkspaceId: nonEmptyString, draftId: nonEmptyString });
export const jiraTransitionLookupSchema = z.object({ ref: jiraWriteIssueRefSchema });
export const jiraCommentsLookupSchema = z.object({ ref: jiraWriteIssueRefSchema });
export const jiraOwnIdentitySchema = z
  .object({
    connectionId: nonEmptyString,
    userId: z.string().trim().min(1).max(255),
  })
  .strict();
export const jiraCommentAttributionSchema = z
  .object({
    enabled: z.boolean(),
    text: z.string().max(500),
    position: z.enum(["before", "after"]),
  })
  .partial()
  .strict();
/** Sandbox status query: the distro is only meaningful on Windows. */
export const sandboxStatusRequestSchema = z
  .object({ force: z.boolean().optional(), distro: z.string().max(128).optional() })
  .strict();
export const sandboxInstallRequestSchema = z.object({ distro: z.string().max(128).optional() }).strict();
export const sandboxDecisionSchema = z
  .object({
    requestId: nonEmptyString.max(128),
    allow: z.boolean(),
    /** Remember the answer for the workspace the request came from: allow adds it to the allowed list, deny to the blocked one. */
    remember: z.boolean().optional(),
  })
  .strict();
export const sandboxDestinationsRequestSchema = z.object({ workspaceId: nonEmptyString.max(128) }).strict();
export const sandboxDestinationRuleSchema = z
  .object({
    workspaceId: nonEmptyString.max(128),
    destination: nonEmptyString.max(260),
    rule: z.enum(["allow", "block", "ask"]),
  })
  .strict();
export const registrySaveSchema = z
  .object({
    id: nonEmptyString.max(128),
    label: z.string().max(120),
    kind: z.enum(["maven", "npm", "pip", "gradle"]),
    url: z.string().max(2048),
    mode: z.enum(["mirror", "additional"]),
    authKind: z.enum(["none", "basic", "bearer"]),
    username: z.string().max(256),
    npmScope: z.string().max(214),
    /** The secret to store; omitted to keep the stored one. Never echoed back. */
    secret: z.string().max(8192).optional(),
  })
  .strict();
export const registryIdSchema = nonEmptyString.max(128);
export const registryTestSchema = z
  .object({ connectionId: nonEmptyString.max(128), probePath: z.string().max(512).optional() })
  .strict();

/** `credentials:remove` payload: the credential-store reference only; the runtime re-classifies it. */
export const credentialRemoveSchema = z.object({ ref: nonEmptyString.max(512) }).strict();

export const jiraAgentAttachmentLimitsSchema = z
  .object({
    maxFiles: z.number().int().min(1).max(500),
    maxMegabytes: z.number().int().min(1).max(500),
  })
  .partial()
  .strict();
/** `cache-only` never reaches Jira; `if-stale` asks only past the cache TTL; `force` always asks. */
export const jiraMyIssuesRequestSchema = z
  .object({ refresh: z.enum(["cache-only", "if-stale", "force"]).optional() })
  .strict();
export const jiraOwnIssuesQuerySchema = z.object({
  connectionId: nonEmptyString,
  baseJql: z.string().max(2000).optional(),
  personalScope: z.enum(["open", "all"]).optional(),
  projectKeys: z
    .array(
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9_]{0,19}$/),
    )
    .max(50)
    .optional(),
  smartFilters: z.array(z.enum(JIRA_SMART_FILTER_IDS)).max(JIRA_SMART_FILTER_IDS.length).optional(),
});
export const jiraWriteHistorySchema = z.object({
  connectionId: nonEmptyString.optional(),
  issueId: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export const jiraWriteReconcileSchema = nonEmptyString;
export const jiraWriteReconcileRemoteSchema = z.object({ journalId: nonEmptyString }).strict();
export const jiraQuerySaveSchema = z.object({
  id: z.string().min(1).optional(),
  connectionId: nonEmptyString,
  name: z.string().trim().min(1).max(100),
  jql: z.string().max(2000),
  notificationsEnabled: z.boolean().optional(),
});
export const jiraQueryDeleteSchema = nonEmptyString;
export const jiraCacheMetadataDtoSchema = z
  .object({
    source: z.enum(["cache", "network"]),
    fetchedAt: z.number().finite(),
    stale: z.boolean(),
    refreshError: z
      .object({
        code: z.enum(JIRA_REQUEST_ERROR_CODES),
        message: z.string().max(240),
        retryAfterMs: z.number().int().min(0).max(300_000).optional(),
      })
      .optional(),
  })
  .strict();
export const jiraIssueDtoSchema = z.object({
  ref: z.object({
    provider: z.literal("jira"),
    connectionId: nonEmptyString,
    issueId: nonEmptyString,
    issueKey: nonEmptyString,
  }),
  summary: z.string().max(32_000),
  status: z.string().max(256),
  statusId: z.string().max(128).optional(),
  statusCategory: z.enum(["new", "indeterminate", "done"]).optional(),
  issueType: z.string().max(256),
  projectKey: z.string().max(128),
  updated: z.string().max(128),
  assignee: z.string().max(256).optional(),
  assigneeRef: z
    .discriminatedUnion("kind", [
      z
        .object({ kind: z.literal("cloud"), accountId: nonEmptyString.max(255), displayName: z.string().max(256) })
        .strict(),
      z
        .object({
          kind: z.literal("data-center"),
          key: z.string().max(255).optional(),
          name: nonEmptyString.max(255),
          displayName: z.string().max(256),
        })
        .strict(),
    ])
    .optional(),
  priority: z.string().max(256).optional(),
  reporter: z.string().max(256).optional(),
  created: z.string().max(128).optional(),
  resolution: z.string().max(256).optional(),
  labels: z.array(z.string().max(256)).max(100).optional(),
  components: z.array(z.string().max(256)).max(100).optional(),
  versions: z.array(z.string().max(256)).max(100).optional(),
  issueLinks: z
    .array(
      z
        .object({
          type: z.string().max(256),
          direction: z.enum(["inward", "outward"]),
          issueKey: z.string().max(128),
          summary: z.string().max(32_000).optional(),
          status: z.string().max(256).optional(),
        })
        .strict(),
    )
    .max(100)
    .optional(),
  url: z.string().url(),
  description: z.string().max(32_000).optional(),
  descriptionMarkdown: z.string().max(32_000).optional(),
  descriptionHtml: z.string().max(200_000).optional(),
  cache: jiraCacheMetadataDtoSchema.optional(),
  attachments: z
    .array(
      z
        .object({
          id: z.string().regex(/^\d{1,32}$/),
          fileName: z.string().min(1).max(128),
          mediaType: z.string().max(128),
          sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
    )
    .max(100)
    .optional(),
});
export const jiraRecentSearchesDtoSchema = z
  .array(
    z
      .object({
        jql: z.string().max(2000),
        label: z.string().max(200).optional(),
        usedAt: z.number().int().nonnegative(),
      })
      .strict(),
  )
  .max(20);
export const jiraRecentIssuesDtoSchema = z
  .array(
    z
      .object({
        ref: jiraIssueDtoSchema.shape.ref,
        summary: z.string().max(32_000),
        status: z.string().max(256),
        statusCategory: z.enum(["new", "indeterminate", "done"]).optional(),
        issueType: z.string().max(256).optional(),
        viewedAt: z.number().int().nonnegative(),
      })
      .strict(),
  )
  .max(20);
export const jiraSearchResultDtoSchema = z.object({
  issues: z.array(jiraIssueDtoSchema).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(2048).optional(),
  truncated: z.boolean(),
  cache: jiraCacheMetadataDtoSchema.optional(),
});
export const jiraMyIssuesDtoSchema = z.object({
  connections: z
    .array(
      z.object({
        connectionId: z.string().max(128),
        label: z.string().max(80),
        issues: z.array(jiraIssueDtoSchema).max(100),
        hasMore: z.boolean(),
        cache: jiraCacheMetadataDtoSchema.nullable(),
        error: z.object({ code: z.string().max(64) }).optional(),
      }),
    )
    .max(100),
});
export const jiraCommentDtoSchema = z.object({
  id: z.string().max(128),
  author: z.string().max(256),
  created: z.string().max(128),
  updated: z.string().max(128).optional(),
  body: z.string().max(32_000),
  bodyHtml: z.string().max(200_000).optional(),
});
export const jiraTransitionDtoSchema = z.object({
  id: z.string().max(128),
  name: z.string().max(500),
  to: z.string().max(500),
  requiredFields: z
    .array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          type: z.string(),
          required: z.boolean(),
          supported: z.boolean(),
          allowedValues: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
        })
        .strict(),
    )
    .max(100),
});
export const jiraBoardDtoSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  type: z.enum(["scrum", "kanban"]),
  location: z.object({ projectKey: z.string().optional(), projectName: z.string().optional() }).optional(),
});
export const jiraBoardSearchResultDtoSchema = z.object({
  boards: z.array(jiraBoardDtoSchema).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(8).optional(),
  truncated: z.boolean(),
});
export const jiraIdentityDtoSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cloud"), accountId: nonEmptyString.max(255), displayName: z.string().max(256) }).strict(),
  z
    .object({
      kind: z.literal("data-center"),
      key: z.string().max(255).optional(),
      name: nonEmptyString.max(255),
      displayName: z.string().max(256),
    })
    .strict(),
]);
export const jiraUserSearchDtoSchema = z.array(jiraIdentityDtoSchema).max(50);
export const jiraConnectionHealthDtoSchema = z
  .object({
    state: z.enum(JIRA_CONNECTION_HEALTH_STATES),
    checkedAt: z.string().max(64),
    retryAfterMs: z.number().int().min(0).max(300_000).optional(),
  })
  .strict();
export const jiraConnectionDtoSchema = z
  .object({
    id: nonEmptyString.max(128),
    profileId: nonEmptyString.max(128),
    label: z.string().max(80),
    issueKeyPrefixes: z
      .array(z.string().regex(/^[A-Z][A-Z0-9_]{0,19}$/))
      .max(50)
      .default([]),
    defaultJql: z.string().max(2000).default(""),
    projectKeys: z
      .array(z.string().regex(/^[A-Z][A-Z0-9_]{0,19}$/))
      .max(100)
      .default([]),
    pollSeconds: z
      .number()
      .int()
      .min(JIRA_POLL_MIN_SECONDS)
      .max(JIRA_POLL_MAX_SECONDS)
      .default(JIRA_POLL_DEFAULT_SECONDS),
    enabled: z.boolean(),
    deployment: z.enum(["cloud", "data-center"]),
    webUrl: z.string().url().max(2048),
    apiBaseUrl: z.string().max(2048),
    cloudId: z.string().max(255).optional(),
    subscriptionHeaderName: z.string().max(128).optional(),
    clientCertificatePath: z.string().max(4096).optional(),
    auth: z
      .object({ kind: z.enum(["cloud-api-token", "dc-pat", "dc-apim"]), email: z.string().max(254).optional() })
      .strict(),
    accountPurpose: z.enum(["personal", "technical"]),
    verifiedIdentity: jiraIdentityDtoSchema.optional(),
    ownIdentity: jiraIdentityDtoSchema.optional(),
    status: z.enum(["connected", "needs-login", "unavailable"]).optional(),
    health: jiraConnectionHealthDtoSchema.optional(),
  })
  .strict();
export const jiraSavedQueryDtoSchema = z
  .object({
    id: nonEmptyString.max(128),
    connectionId: nonEmptyString.max(128),
    profileId: nonEmptyString.max(128),
    name: z.string().max(100),
    jql: z.string().max(2000),
    notificationsEnabled: z.boolean(),
    updatedAt: z.string().max(64),
  })
  .strict();
export const jiraSavedFilterDtoSchema = z
  .object({ id: z.string().regex(/^\d{1,20}$/), name: z.string().max(100), jql: z.string().max(2000).optional() })
  .strict();
export const jiraCommentDraftDtoSchema = z
  .object({
    id: nonEmptyString.max(128),
    ref: z
      .object({
        provider: z.literal("jira"),
        connectionId: nonEmptyString.max(128),
        issueId: nonEmptyString.max(128),
        issueKey: nonEmptyString.max(128),
      })
      .strict(),
    body: z.string().min(1).max(32_000),
    sourceWorkspaceId: nonEmptyString.max(128),
    sourceTaskId: nonEmptyString.max(128).optional(),
    createdAt: z.string().max(64),
  })
  .strict();
export const jiraProjectDtoSchema = z
  .object({ id: nonEmptyString.max(128), key: nonEmptyString.max(128), name: z.string().max(500) })
  .strict();
export const jiraMcpConnectionDtoSchema = z
  .object({
    id: nonEmptyString.max(128),
    label: z.string().max(80),
    deployment: z.enum(["cloud", "data-center"]),
    enabled: z.literal(true),
    accountPurpose: z.enum(["personal", "technical"]),
  })
  .strict();
export const jiraOwnIssuesQueryDtoSchema = z
  .object({ jql: z.string().max(2000), identityLabel: z.string().max(256) })
  .strict();
export const jiraLinkedWorkDtoSchema = z
  .object({
    id: z.string().max(128),
    url: z.string().url().max(2048),
    title: z.string().max(500),
    relationship: z.string().max(256).optional(),
  })
  .strict();
export const jiraMcpAttachmentDtoSchema = z
  .object({
    fileName: z.string().min(1).max(128),
    filePath: z.string().min(1).max(4096),
    mediaType: z.string().max(128),
    sizeBytes: z
      .number()
      .int()
      .min(0)
      .max(10 * 1024 * 1024),
  })
  .strict();
export const jiraCommentDraftResultDtoSchema = z
  .object({
    draftId: nonEmptyString.max(128),
    createdAt: z.string().max(64),
    status: z.literal("draft"),
    reviewLocation: z.literal("Jira workspace → Agent comment drafts"),
    message: z.literal("Saved for review only; nothing was posted to Jira."),
  })
  .strict();
export const jiraTaskContextDtoSchema = z
  .object({
    jiraIssueRefs: z
      .array(
        z
          .object({
            provider: z.literal("jira").optional(),
            connectionId: nonEmptyString.max(128),
            issueId: nonEmptyString.max(128),
            issueKey: z.string().max(128).optional(),
          })
          .strict(),
      )
      .max(100),
    jiraPreparedSnapshot: z
      .array(
        z
          .object({
            ref: z
              .object({
                provider: z.literal("jira").optional(),
                connectionId: nonEmptyString.max(128),
                issueId: nonEmptyString.max(128),
                issueKey: z.string().max(128).optional(),
              })
              .strict(),
            fields: z
              .object({
                summary: z.string().max(32_000).optional(),
                status: z.string().max(256).optional(),
                issueType: z.string().max(256).optional(),
                projectKey: z.string().max(128).optional(),
                updated: z.string().max(128).optional(),
                assignee: z.string().max(256).optional(),
                description: z.string().max(32_000).optional(),
                comments: z.array(jiraCommentDtoSchema).max(100).optional(),
              })
              .strict(),
          })
          .strict(),
      )
      .max(100),
    jiraIssueSnapshots: z
      .array(
        z
          .object({
            ref: z
              .object({
                provider: z.literal("jira").optional(),
                connectionId: nonEmptyString.max(128),
                issueId: nonEmptyString.max(128),
                issueKey: nonEmptyString.max(128).optional(),
              })
              .strict(),
            fields: z
              .object({
                summary: z.string().max(32_000),
                status: z.string().max(256),
                issueType: z.string().max(256),
                projectKey: z.string().max(128),
                updated: z.string().max(128),
                assignee: z.string().max(256).optional(),
              })
              .strict(),
            hash: z.string().max(128),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export const jiraWriteExecutionResultDtoSchema = z
  .object({ status: z.enum(["succeeded", "failed", "unknown"]), journalId: nonEmptyString })
  .strict();
export const jiraWriteConfirmationDtoSchema = z
  .object({ token: nonEmptyString.max(128), intent: z.string().min(8).max(500), preview: z.string().max(32_000) })
  .strict();
export const jiraSafeErrorDtoSchema = z
  .object({
    code: z.enum(JIRA_SAFE_ERROR_CODES),
    message: z.string().max(500),
    journalId: nonEmptyString.max(128).optional(),
    status: z.enum(["unknown", "failed"]).optional(),
    retryAfterMs: z.number().int().min(0).max(300_000).optional(),
  })
  .strict();
export const jiraVerifyConnectionDtoSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      identity: jiraIdentityDtoSchema,
      serverTitle: z.string().max(500),
      health: jiraConnectionHealthDtoSchema,
    })
    .strict(),
  z.object({ ok: z.literal(false), health: jiraConnectionHealthDtoSchema, error: jiraSafeErrorDtoSchema }).strict(),
]);
export const jiraWriteInvokeResultDtoSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: jiraWriteExecutionResultDtoSchema }).strict(),
  z.object({ ok: z.literal(false), error: jiraSafeErrorDtoSchema }).strict(),
]);
export const jiraAttachmentUploadResultDtoSchema = z.union([
  jiraWriteInvokeResultDtoSchema,
  z.object({ ok: z.literal(true), cancelled: z.literal(true) }).strict(),
]);
export const jiraBoardViewDtoSchema = z.object({
  boardId: z.number().int().positive(),
  mode: z.string(),
  issues: z.array(jiraIssueDtoSchema),
  filter: z
    .object({
      id: z.union([z.number().int(), z.string().max(128)]),
      name: z.string().max(256),
      jql: z.string().max(2000).optional(),
    })
    .optional(),
  owner: z.object({ displayName: z.string().max(256), accountId: z.string().max(255).optional() }).optional(),
  columns: z
    .array(z.object({ name: z.string(), statuses: z.array(z.object({ id: z.string(), name: z.string() })) }))
    .optional(),
  sprints: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        state: z.string(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      }),
    )
    .optional(),
  capability: z.string().optional(),
  hasMore: z.boolean(),
  nextCursor: z.string().max(64).optional(),
  truncated: z.boolean(),
  cache: jiraCacheMetadataDtoSchema.optional(),
  sprintsHasMore: z.boolean().optional(),
  sprintsNextCursor: z.string().max(64).optional(),
  selectedSprintId: z.number().int().positive().optional(),
  capabilities: z.object({
    configuration: z.enum(["available", "unknown", "unsupported", "permission-denied"]),
    issues: z.enum(["available", "unknown", "unsupported", "permission-denied"]),
    backlog: z.enum(["available", "unknown", "unsupported", "permission-denied"]),
    sprints: z.enum(["available", "unknown", "unsupported", "permission-denied"]),
    quickFilters: z.enum(["available", "unknown", "unsupported", "permission-denied"]),
  }),
});
export const jiraBoardQuickFiltersDtoSchema = z.object({
  filters: z
    .array(
      z.object({
        id: z.number().int().positive(),
        name: z.string().max(256),
        description: z.string().max(1000).optional(),
        jql: z.string().max(2000),
        position: z.number().int(),
      }),
    )
    .max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(8).optional(),
  truncated: z.boolean(),
  capability: z.enum(["available", "unknown", "unsupported", "permission-denied"]),
  cache: jiraCacheMetadataDtoSchema.optional(),
});
const jiraWriteMetadataDtoSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("transition"),
      transitionId: nonEmptyString.max(128),
      targetStatus: z.string().max(500),
      beforeStatus: z.string().max(500),
      beforeUpdatedAt: z.string().max(64),
    })
    .strict(),
  z
    .object({
      kind: z.literal("comment"),
      bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
      submittedAt: z.number().finite(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("worklog"),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      submittedAt: z.number().finite(),
      seconds: z.number().int().positive(),
      started: z.string().max(64),
      commentHash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({ kind: z.literal("remote-link"), globalId: nonEmptyString.max(1000), submittedAt: z.number().finite() })
    .strict(),
  z
    .object({
      kind: z.literal("assign"),
      target: z.string().max(255),
      beforeAssignee: z.string().max(255),
      submittedAt: z.number().finite(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("attachment"),
      nameHash: z.string().regex(/^[a-f0-9]{64}$/),
      size: z.number().int().min(0),
      beforeCount: z.number().int().min(0),
      submittedAt: z.number().finite(),
    })
    .strict(),
]);
export const jiraWriteJournalEntryDtoSchema = z
  .object({
    id: nonEmptyString.max(128),
    profileId: nonEmptyString.max(128),
    connectionId: nonEmptyString.max(128),
    issueId: nonEmptyString.max(128),
    issueKey: nonEmptyString.max(128),
    kind: z.enum(["transition", "comment", "worklog", "remote-link", "assign", "attachment"]),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    requester: z.string().max(200),
    apiActor: z.string().max(200),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
    state: z.enum(["pending", "succeeded", "failed", "unknown", "reconciled"]),
    reconciliation: z.enum(["applied", "not-applied", "unresolved"]).optional(),
    safeCode: z.string().regex(JIRA_WRITE_SAFE_CODE_PATTERN).optional(),
    metadata: jiraWriteMetadataDtoSchema,
  })
  .strict();
export const jiraWriteReconcileResultDtoSchema = z
  .object({
    journalId: nonEmptyString.max(128),
    status: z.enum(["reconciled", "unknown"]),
    outcome: z.enum(["applied", "not-applied", "unresolved"]),
  })
  .strict();
const jiraWriteConfirmationSchema = z.object({
  token: nonEmptyString,
  intent: nonEmptyString,
  preview: z.string().max(32_000),
});
export const jiraAssignRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("user"), id: nonEmptyString.max(255), displayName: z.string().max(200).optional() })
    .strict(),
  z.object({ kind: z.literal("me") }).strict(),
  z.object({ kind: z.literal("unassigned") }).strict(),
]);
export const jiraWritePreviewSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("assign"),
    ref: jiraWriteIssueRefSchema,
    assignee: jiraAssignRequestSchema,
    intent: z.string().min(8).max(500),
  }),
  z.object({
    action: z.literal("transition"),
    ref: jiraWriteIssueRefSchema,
    transitionId: nonEmptyString,
    fields: z
      .record(z.string().min(1).max(200), z.unknown())
      .refine((fields) => Object.keys(fields).length <= 30)
      .optional(),
    intent: z.string().min(8).max(500),
  }),
  z.object({
    action: z.literal("comment"),
    ref: jiraWriteIssueRefSchema,
    body: z.string().min(1).max(32_000),
    intent: z.string().min(8).max(500),
  }),
  z.object({
    action: z.literal("worklog"),
    ref: jiraWriteIssueRefSchema,
    seconds: z.number().int().positive(),
    started: z.string().min(1),
    comment: z.string().max(32_000).optional(),
    intent: z.string().min(8).max(500),
  }),
  z.object({
    action: z.literal("remote-link"),
    ref: jiraWriteIssueRefSchema,
    url: z.string().url(),
    title: z.string().min(1).max(500),
    globalId: z.string().min(1).max(1000),
    intent: z.string().min(8).max(500),
  }),
]);
export const jiraWriteExecuteSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("assign"),
    ref: jiraWriteIssueRefSchema,
    assignee: jiraAssignRequestSchema,
    confirmation: jiraWriteConfirmationSchema,
  }),
  z.object({
    action: z.literal("transition"),
    ref: jiraWriteIssueRefSchema,
    transitionId: nonEmptyString,
    fields: z
      .record(z.string().min(1).max(200), z.unknown())
      .refine((fields) => Object.keys(fields).length <= 30)
      .optional(),
    confirmation: jiraWriteConfirmationSchema,
  }),
  z.object({
    action: z.literal("comment"),
    ref: jiraWriteIssueRefSchema,
    body: z.string().min(1).max(32_000),
    confirmation: jiraWriteConfirmationSchema,
  }),
  z.object({
    action: z.literal("worklog"),
    ref: jiraWriteIssueRefSchema,
    seconds: z.number().int().positive(),
    started: z.string().min(1),
    comment: z.string().max(32_000).optional(),
    confirmation: jiraWriteConfirmationSchema,
  }),
  z.object({
    action: z.literal("remote-link"),
    ref: jiraWriteIssueRefSchema,
    url: z.string().url(),
    title: z.string().min(1).max(500),
    globalId: z.string().min(1).max(1000),
    confirmation: jiraWriteConfirmationSchema,
  }),
]);
export type JiraWritePreviewPayload = z.input<typeof jiraWritePreviewSchema>;
export type JiraWriteExecutePayload = z.input<typeof jiraWriteExecuteSchema>;
export type JiraWriteConfirmationDto = z.infer<typeof jiraWriteConfirmationDtoSchema>;
export type JiraWriteInvokeResultDto = z.infer<typeof jiraWriteInvokeResultDtoSchema>;
export type JiraAttachmentUploadResultDto = z.infer<typeof jiraAttachmentUploadResultDtoSchema>;
export type JiraSearchPayload = z.infer<typeof jiraSearchSchema>;
export type JiraBoardSearchPayload = z.infer<typeof jiraBoardSearchSchema>;
export type JiraIssueLookupPayload = z.infer<typeof jiraIssueLookupSchema>;

export const azureCommentSchema = z.object({
  prKey: nonEmptyString,
  content: z.string(),
  threadId: z.number().nullable().optional(),
  parentCommentId: z.number().optional(),
});
export type AzureComment = z.infer<typeof azureCommentSchema>;

export const azureVoteSchema = z.object({
  prKey: nonEmptyString,
  vote: z.number(),
});
export type AzureVote = z.infer<typeof azureVoteSchema>;

export const azureThreadStatusSchema = z.object({
  prKey: nonEmptyString,
  threadId: z.number(),
  status: z.enum(["active", "fixed", "closed", "wontFix", "pending", "byDesign"]),
});
export type AzureThreadStatus = z.infer<typeof azureThreadStatusSchema>;

export const openPrSchema = z.object({
  prKey: nonEmptyString,
  workspaceId: z.string().optional(),
  expectedNodeId: z.string().min(1).max(500).optional(),
  expectedRestId: z.number().int().positive().optional(),
  /** Ask for a managed review checkout instead of attaching the PR to the
   *  author's workspace that happens to sit on its source branch. */
  forceReview: z.boolean().optional(),
});
export type OpenPr = z.infer<typeof openPrSchema>;

export const reviewBridgeDraftSchema = z
  .object({
    prKey: nonEmptyString,
  })
  .passthrough();
export type ReviewBridgeDraft = z.infer<typeof reviewBridgeDraftSchema>;

const gitLabLineNumber = z.number().int().positive();
export const gitLabDraftAnchorSchema = z
  .object({
    v: z.literal(2).optional(),
    provider: z.literal("gitlab").optional(),
    baseSha: z.string().max(100).optional(),
    startSha: z.string().max(100).optional(),
    headSha: z.string().max(100).optional(),
    oldPath: z.string().min(1).max(4096),
    newPath: z.string().min(1).max(4096),
    oldLine: gitLabLineNumber.optional(),
    newLine: gitLabLineNumber.optional(),
    lineRange: z.object({ startLine: gitLabLineNumber, endLine: gitLabLineNumber }).strict().optional(),
    side: z.enum(["left", "right"]),
  })
  .strict();

const reviewBridgeGitHubDiffIdentitySchema = z
  .object({
    accountId: nonEmptyString,
    profileId: nonEmptyString,
    repositoryId: nonEmptyString,
    apiOrigin: nonEmptyString,
  })
  .strict();

export const reviewBridgeReanchorSchema = z
  .object({
    prKey: nonEmptyString,
    reanchor: z
      .object({
        commentKey: nonEmptyString,
        draftId: nonEmptyString,
        draftUpdatedAt: nonEmptyString,
        filePath: nonEmptyString,
        lineNumber: z.number().int().positive(),
        startLine: z.number().int().positive().optional(),
        lineSide: z.enum(["old", "new"]),
        revision: z
          .object({
            headSha: nonEmptyString.max(128),
            baseSha: nonEmptyString.max(128),
            ...reviewBridgeGitHubDiffIdentitySchema.shape,
            mergeBaseSha: githubCommitShaSchema.optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type ReviewBridgeReanchor = z.infer<typeof reviewBridgeReanchorSchema>;

// Turns an inline draft GitHub cannot anchor into a PR conversation draft.
export const reviewBridgePostAsGeneralSchema = z
  .object({
    prKey: nonEmptyString,
    postAsGeneral: z
      .object({
        commentKey: nonEmptyString,
        draftId: nonEmptyString,
        draftUpdatedAt: nonEmptyString,
      })
      .strict(),
  })
  .strict();
export type ReviewBridgePostAsGeneral = z.infer<typeof reviewBridgePostAsGeneralSchema>;

const newReviewBridgeDraftCommentSchema = z.object({
  reanchor: z.never().optional(),
  postAsGeneral: z.never().optional(),
  prKey: nonEmptyString,
  body: z.string().min(1),
  title: z.string().optional(),
  filePath: z.string().optional(),
  lineNumber: z.number().int().positive().nullable().optional(),
  startLine: z.number().int().positive().optional(),
  lineSide: z.enum(["old", "new"]).optional(),
  priority: z.string().optional(),
  authorAgent: z.string().optional(),
  /** A number for Azure DevOps / GitHub threads, GitLab's opaque string discussion id for a reply draft. */
  threadId: z
    .union([z.number().int(), z.string().trim().min(1).max(200)])
    .nullable()
    .optional(),
  /**
   * GitLab inline anchor (`GitLabDraftAnchor` v2). The backend re-resolves it against the newest diff version and
   * fills the SHAs itself, so only the location fields are read; a client-supplied SHA is ignored.
   */
  anchor: gitLabDraftAnchorSchema.optional(),
  expectedGitLabDiffRefs: z
    .object({ baseSha: nonEmptyString.max(100), startSha: nonEmptyString.max(100), headSha: nonEmptyString.max(100) })
    .strict()
    .optional(),
  autoQueue: z.boolean().optional(),
  expectedGitHubIdentity: reviewBridgeGitHubDiffIdentitySchema.optional(),
  expectedGitHubMergeBaseSha: githubCommitShaSchema.optional(),
  expectedGitHubRevision: z
    .object({ headSha: nonEmptyString.max(128), baseSha: nonEmptyString.max(128) })
    .strict()
    .optional(),
});
export const reviewBridgeDraftCommentSchema = z.union([
  reviewBridgeReanchorSchema,
  reviewBridgePostAsGeneralSchema,
  newReviewBridgeDraftCommentSchema,
]);
export type ReviewBridgeDraftComment = z.infer<typeof reviewBridgeDraftCommentSchema>;

export const reviewBridgeQueueSchema = z
  .object({
    prKey: nonEmptyString,
    draftId: nonEmptyString.optional(),
    commentKey: nonEmptyString.optional(),
    confirmedUncertainAt: nonEmptyString.optional(),
  })
  .refine(({ draftId, commentKey }) => Boolean(draftId) !== Boolean(commentKey), {
    message: "Provide exactly one of draftId or commentKey.",
  });
export type ReviewBridgeQueue = z.infer<typeof reviewBridgeQueueSchema>;

export const reviewBridgeDeleteDraftSchema = z.object({
  prKey: nonEmptyString,
  draftId: nonEmptyString,
});
export type ReviewBridgeDeleteDraft = z.infer<typeof reviewBridgeDeleteDraftSchema>;

export const reviewBridgeDeleteCommentSchema = z.object({
  prKey: nonEmptyString,
  commentKey: nonEmptyString,
});
export type ReviewBridgeDeleteComment = z.infer<typeof reviewBridgeDeleteCommentSchema>;

export const reviewBridgeReplyWithChangesSchema = z
  .object({
    prKey: nonEmptyString,
  })
  .passthrough();
export type ReviewBridgeReplyWithChanges = z.infer<typeof reviewBridgeReplyWithChangesSchema>;

export const reviewBridgeSyncSchema = z.object({
  prKey: nonEmptyString,
});
export type ReviewBridgeSync = z.infer<typeof reviewBridgeSyncSchema>;

export const gitHubInlineReviewSyncSchema = z.strictObject({
  prKey: nonEmptyString,
  event: z.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
  body: z.string().optional(),
  selection: z
    .array(z.strictObject({ draftId: nonEmptyString, draftUpdatedAt: nonEmptyString, queueUpdatedAt: nonEmptyString }))
    .min(1)
    .refine((selection) => new Set(selection.map(({ draftId }) => draftId)).size === selection.length, {
      message: "Selected drafts must be unique.",
    }),
});
export type GitHubInlineReviewSync = z.infer<typeof gitHubInlineReviewSyncSchema>;

export const reviewGitStartSchema = z
  .object({
    kind: reviewGitOperationKindSchema,
    workspaceId: nonEmptyString,
    idempotencyKey: z.string().trim().min(8).max(100).optional(),
    confirmation: reviewGitConfirmationSchema.optional(),
    review: reviewGitReviewInputSchema.optional(),
  })
  .strict();
export type ReviewGitStart = z.infer<typeof reviewGitStartSchema>;

export const prepareReviewPrActionSchema = z
  .object({
    workspaceId: nonEmptyString,
    prKey: nonEmptyString,
    action: reviewPrActionSchema.optional(),
    options: reviewPrActionOptionsSchema.optional(),
  })
  .strict();
export type PrepareReviewPrAction = z.infer<typeof prepareReviewPrActionSchema>;

export const reviewPrActionConfirmSchema = z
  .object({
    proposalId: nonEmptyString,
    approved: z.boolean(),
    includeReviewReceipt: z.literal(true).optional(),
    reviewReceiptRequestId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) => !value.reviewReceiptRequestId || (value.approved && value.includeReviewReceipt),
    "A receipt request ID requires an approved action with a receipt.",
  );
export type ReviewPrActionConfirm = z.infer<typeof reviewPrActionConfirmSchema>;

export const reviewPrActionProposalRequestSchema = z
  .object({
    action: reviewPrActionSchema,
    options: reviewPrActionOptionsSchema.default({}),
  })
  .strict();
export type ReviewPrActionProposalRequest = z.infer<typeof reviewPrActionProposalRequestSchema>;

export const agentPromptSaveSchema = z.object({}).passthrough();
export type AgentPromptSave = z.infer<typeof agentPromptSaveSchema>;

export const agentPromptDeleteSchema = z.object({
  promptId: nonEmptyString,
});
export type AgentPromptDelete = z.infer<typeof agentPromptDeleteSchema>;

export const gitPayloadSchema = z
  .object({
    workspaceId: nonEmptyString,
    baseBranch: safeGitRef.optional(),
    rootPath: z.string().optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .passthrough();
export type GitPayload = z.infer<typeof gitPayloadSchema>;

const worktreeBranch = safeGitRef.refine((value) => value.length > 0 && value.length <= 1024);
const worktreeHead = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const gitWorktreePlanSchema = z.strictObject({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  targetBranch: worktreeBranch.optional(),
});
export const gitWorktreeCleanupPlanSchema = gitWorktreePlanSchema.extend({ targetBranch: worktreeBranch });
export const gitWorktreeCleanupSchema = z.strictObject({
  workspaceId: nonEmptyString,
  token: z.string().uuid(),
  branches: z
    .array(worktreeBranch)
    .min(1)
    .max(100)
    .refine((a) => new Set(a).size === a.length),
  deleteBranches: z.boolean(),
});
export type GitWorktreeCleanupPlanPayload = z.infer<typeof gitWorktreeCleanupPlanSchema>;
export type GitWorktreeCleanupPayload = z.infer<typeof gitWorktreeCleanupSchema>;
export const gitWorktreeIntegrateSchema = gitWorktreePlanSchema.extend({
  targetBranch: worktreeBranch,
  targetHead: worktreeHead,
  sources: z
    .array(z.strictObject({ branch: worktreeBranch, head: worktreeHead }))
    .min(1)
    .max(100),
  idempotencyKey: z.string().min(1).max(200).optional(),
});
export const gitTaskResultSchema = z.strictObject({ workspaceId: nonEmptyString, taskId: nonEmptyString });
export type GitWorktreeIntegratePayload = z.infer<typeof gitWorktreeIntegrateSchema>;
export type GitWorktreePlanPayload = z.infer<typeof gitWorktreePlanSchema>;
export type GitTaskResultPayload = z.infer<typeof gitTaskResultSchema>;

export const githubForkTargetSchema = z.strictObject({
  repository: z.string().max(200).regex(githubWorkItemRepository),
  sourceRepository: z.string().max(200).regex(githubWorkItemRepository),
  sourceBranch: safeGitRef.refine((value) => value.length > 0 && value.length <= 1024),
});

export const githubPullRequestCreationSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  connectionId: nonEmptyString.optional(),
  expectedGitHubRepositoryUrl: z.string().max(512).optional(),
  githubForkTarget: githubForkTargetSchema.optional(),
  sourceBranch: safeGitRef.optional(),
  targetBranch: safeGitRef.refine((value) => value.length > 0),
  title: nonEmptyString,
  description: z.string().optional(),
  isDraft: z.boolean().optional(),
  stackBaseConfirmation: z.string().optional(),
});

export const githubBranchListSchema = githubPullRequestCreationSchema.pick({
  workspaceId: true,
  rootPath: true,
  githubForkTarget: true,
});

export const githubPullRequestTemplateSchema = z.strictObject({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  connectionId: nonEmptyString,
  expectedGitHubRepositoryUrl: z.string().max(512),
  githubForkTarget: githubForkTargetSchema.optional(),
  templatePath: z.string().max(512).regex(gitHubNamedPullRequestTemplatePattern).optional(),
  includeAlternatives: z.boolean().optional(),
});

export const githubPullRequestLabelsSchema = z.strictObject({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  connectionId: nonEmptyString,
  pullRequestUrl: z.string().max(512),
  labels: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(50)
        .regex(/^[^\x00-\x1f\x7f]+$/u),
    )
    .min(1)
    .max(20),
  confirmation: z.uuid().optional(),
});

export const githubPullRequestAssigneesSchema = githubPullRequestLabelsSchema.omit({ labels: true }).extend({
  assignees: z.array(z.string().trim().regex(gitHubPullRequestSearchAuthorPattern)).min(1).max(10),
});

export const githubPullRequestReviewerSchema = githubPullRequestLabelsSchema.omit({ labels: true }).extend({
  reviewer: gitHubReviewerLoginSchema,
});

export const gitRefreshSchema = z.object({
  projectId: z.string().nullable().optional(),
  force: z.boolean().optional(),
  rootPath: z.string().max(4096).optional(),
  ackOnly: z.boolean().optional(),
});
export const gitInterestSchema = z.object({
  viewId: nonEmptyString.max(200),
  workspaceId: nonEmptyString,
  rootPath: z.string().max(4096).optional().default(""),
  scope: z.enum(["summary", "detail"]).default("detail"),
  active: z.boolean(),
  generation: z.number().int().nonnegative(),
});

// Permissive payload for the Azure DevOps Pipelines tab IPC calls. Only the
// connection is required; projectName / pipelineId / runId / branch /
// parameters / variables ride along via passthrough.
export const azurePipelinePayloadSchema = z
  .object({
    connectionId: nonEmptyString,
  })
  .passthrough();
export type AzurePipelinePayload = z.infer<typeof azurePipelinePayloadSchema>;

export const gitLogPageSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  baseBranch: safeGitRef.optional(),
  skip: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(500).default(100),
});
export type GitLogPage = z.infer<typeof gitLogPageSchema>;

export const gitDiffPreviewSchema = z.object({
  workspaceId: nonEmptyString,
  path: nonEmptyString,
  scope: z.string().optional(),
  baseBranch: safeGitRef.optional(),
  rootPath: z.string().optional(),
});
export type GitDiffPreview = z.infer<typeof gitDiffPreviewSchema>;

export const gitStageFileSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  path: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => !value.startsWith("-") && !value.startsWith("/")),
});
export type GitStageFile = z.infer<typeof gitStageFileSchema>;

export const gitStageHunkSchema = gitStageFileSchema.extend({
  action: z.enum(["stage", "unstage"]).default("stage"),
  scope: z.enum(["staged", "unstaged"]).default("unstaged"),
  diffToken: z.string().regex(/^[a-f0-9]{64}$/),
  hunk: z.string().min(1).max(2_000_000),
});
export type GitStageHunk = z.infer<typeof gitStageHunkSchema>;

export const gitCommitStagedSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  message: z.string().trim().min(1).max(10000),
});
export type GitCommitStaged = z.infer<typeof gitCommitStagedSchema>;

export const gitCommitSchema = z
  .object({
    workspaceId: nonEmptyString,
    message: z.string().optional(),
    // When present, commit only these repo-relative paths; otherwise commit the
    // whole working tree (git add -A). An empty array is an explicitly-scoped
    // request with no files, which the handler rejects rather than committing
    // everything. Entries must be non-empty.
    paths: z.array(nonEmptyString).optional(),
    // Old names of selected staged renames — committed (never staged) so the
    // delete side of a rename is recorded. Kept separate from `paths`.
    previousPaths: z.array(nonEmptyString).optional(),
  })
  .passthrough();
export type GitCommit = z.infer<typeof gitCommitSchema>;

export const gitTagSchema = z.object({
  workspaceId: nonEmptyString,
  tagName: nonEmptyString,
  message: z.string().optional(),
  commit: safeGitRef.optional(),
  rootPath: z.string().optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
});
export type GitTag = z.infer<typeof gitTagSchema>;

// Hex-only commit hashes (short or full) — rules out option injection in the
// execFile args array the same way safeGitRef does, but stricter.
const commitHashString = z.string().regex(/^[0-9a-fA-F]{4,40}$/);

export const gitCherryPickSchema = z.object({
  workspaceId: nonEmptyString,
  hashes: z.array(commitHashString).min(1).max(200),
  rootPath: z.string().optional(),
});
export type GitCherryPick = z.infer<typeof gitCherryPickSchema>;

export const gitSquashSchema = z.object({
  workspaceId: nonEmptyString,
  hashes: z.array(commitHashString).min(2).max(200),
  message: nonEmptyString,
  rootPath: z.string().optional(),
});
export type GitSquash = z.infer<typeof gitSquashSchema>;

// --- Stash detail / lifecycle schemas ---
// A strict `stash@{N}` regex on `ref` defends the IPC layer against
// command-injection through the git CLI.
const stashRefString = z.string().regex(/^stash@\{\d+\}$/);

export const gitStashListSchema = z.object({
  workspaceId: nonEmptyString,
  projectId: z.string().optional(),
  rootPath: z.string().optional(),
});
export type GitStashList = z.infer<typeof gitStashListSchema>;

export const gitStashRefSchema = gitStashListSchema.extend({ ref: stashRefString });
export type GitStashRef = z.infer<typeof gitStashRefSchema>;

export const gitStashFilesSchema = gitStashRefSchema;
export const gitStashFileDiffSchema = gitStashRefSchema.extend({ relativePath: z.string().min(1) });
export type GitStashFileDiff = z.infer<typeof gitStashFileDiffSchema>;
export const gitStashApplySchema = gitStashRefSchema;
export const gitStashDropSchema = gitStashRefSchema;
export const gitStashBranchSchema = gitStashRefSchema.extend({
  branchName: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9._/-]+$/),
  switchImmediately: z.boolean(),
});
export type GitStashBranch = z.infer<typeof gitStashBranchSchema>;
export const gitStashExportSchema = gitStashRefSchema;
export const gitStashImportSchema = gitStashListSchema.extend({
  // 64 MiB cap — anything larger is almost certainly a mistake.
  patch: z
    .string()
    .min(1)
    .max(64 * 1024 * 1024),
  message: z.string().optional(),
});
export type GitStashImport = z.infer<typeof gitStashImportSchema>;

export const gitBranchListSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
});
export type GitBranchList = z.infer<typeof gitBranchListSchema>;

export const gitBranchDeleteSchema = z.object({
  workspaceId: nonEmptyString,
  branch: safeGitRef,
  force: z.boolean().optional(),
  rootPath: z.string().optional(),
});
export type GitBranchDelete = z.infer<typeof gitBranchDeleteSchema>;

export const gitRemoteBranchDeleteSchema = z.object({
  workspaceId: nonEmptyString,
  branch: safeGitRef,
  remote: safeGitRef.optional(),
  rootPath: z.string().optional(),
});
export type GitRemoteBranchDelete = z.infer<typeof gitRemoteBranchDeleteSchema>;

export const gitBranchRenameSchema = z.object({
  workspaceId: nonEmptyString,
  branch: safeGitRef.optional(),
  newName: safeGitRef,
  rootPath: z.string().optional(),
});
export type GitBranchRename = z.infer<typeof gitBranchRenameSchema>;

export const gitCheckoutRemoteSchema = z.object({
  workspaceId: nonEmptyString,
  remoteBranch: safeGitRef,
  localBranch: safeGitRef.optional(),
  reset: z.boolean().optional(),
  rootPath: z.string().optional(),
});
export type GitCheckoutRemote = z.infer<typeof gitCheckoutRemoteSchema>;

// ISO 8601 date or git-friendly relative ("2 weeks ago"). Rejects flags to
// prevent injection — same defence as safeGitRef.
const safeDateExpr = z
  .string()
  .max(64)
  .refine((v) => !v.startsWith("-"), { message: "Date cannot start with '-'" });

// Repository-relative path. Reject "-" prefix and any "../" escape; keep
// max length sane.
const safeRepoPath = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.startsWith("-") && !v.includes(".."), {
    message: "Invalid repo-relative path",
  });

// Author filter for git log --author=<pattern>. Rejects leading '-' to keep
// the value from being interpreted as a flag once it lands in execFile argv.
const safeAuthorPattern = z
  .string()
  .max(128)
  .refine((v) => !v.startsWith("-"), { message: "Author cannot start with '-'" });

export const gitLogGraphSchema = z.object({
  workspaceId: nonEmptyString,
  rootPath: z.string().optional(),
  limit: z.number().int().min(1).max(2000).optional(),
  skip: z.number().int().min(0).optional(),
  includeRemotes: z.boolean().optional(),
  branch: safeGitRef.optional(),
  sinceDate: safeDateExpr.optional(),
  untilDate: safeDateExpr.optional(),
  paths: z.array(safeRepoPath).max(32).optional(),
  topoOrder: z.boolean().optional(),
  author: safeAuthorPattern.optional(),
});
export type GitLogGraph = z.infer<typeof gitLogGraphSchema>;

// Safe identifier: alphanumeric + dash/underscore/colon, max 128 chars, cannot start with '-'.
const safeDockerId = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => !v.startsWith("-"), { message: "Docker ID cannot start with '-'" });

// Docker volume names per docker source: `[a-zA-Z0-9][a-zA-Z0-9_.-]+`. We're a
// bit looser (allow leading underscore) but explicitly reject ':' so an
// attacker can't smuggle a host-path remount via `-v <name>:/_vol:ro`.
const safeDockerVolumeName = z
  .string()
  .min(1)
  .max(255)
  .refine((v) => !v.startsWith("-") && !v.includes(":") && !v.includes("/"), {
    message: "Volume name cannot start with '-' or contain ':' or '/'",
  });

export const dockerActionSchema = z.object({
  action: nonEmptyString,
  // Container IDs/names are alphanumeric (`[a-zA-Z0-9][a-zA-Z0-9_.-]+`) per
  // docker. Reuse safeDockerId so a `-rf`-style argv injection is blocked at
  // the IPC boundary even though execFile already prevents shell injection.
  containerId: safeDockerId,
  backendId: z.string().optional(),
  contextName: safeDockerId.optional(),
});
export type DockerAction = z.infer<typeof dockerActionSchema>;

export const dockerSessionSchema = z
  .object({
    workspaceId: nonEmptyString,
    containerId: z.string().optional(),
    mode: z.string().optional(),
    backendId: z.string().optional(),
    contextName: safeDockerId.optional(),
  })
  .passthrough();
export type DockerSession = z.infer<typeof dockerSessionSchema>;

/**
 * Tail param accepts either a positive integer (capped at 1_000_000 so we
 * don't accidentally start a "replay the whole log file" DoS) or the literal
 * "all". The default is filled in by DockerLogSession.
 */
const tailParam = z.union([z.literal("all"), z.number().int().positive().max(1_000_000)]);

export const dockerLogsOpenSchema = z.object({
  sessionId: nonEmptyString,
  containerId: safeDockerId,
  backendId: z.string().min(1),
  contextName: safeDockerId,
  timestamps: z.boolean().optional(),
  tail: tailParam.optional(),
});
export type DockerLogsOpen = z.infer<typeof dockerLogsOpenSchema>;

export const dockerLogsUpdateSchema = z.object({
  sessionId: nonEmptyString,
  timestamps: z.boolean().optional(),
  tail: tailParam.optional(),
});
export type DockerLogsUpdate = z.infer<typeof dockerLogsUpdateSchema>;

export const dockerLogsCloseSchema = z.object({
  sessionId: nonEmptyString,
});
export type DockerLogsClose = z.infer<typeof dockerLogsCloseSchema>;

export const dockerComposeActionSchema = z.object({
  action: z.enum(["start", "stop", "restart"]),
  backendId: z.string().min(1),
  contextName: safeDockerId,
  projectName: nonEmptyString,
});
export type DockerComposeAction = z.infer<typeof dockerComposeActionSchema>;

export const dockerInspectSchema = z.object({
  containerId: safeDockerId,
  backendId: z.string().min(1),
  contextName: safeDockerId,
});
export type DockerInspect = z.infer<typeof dockerInspectSchema>;

export const dockerTopSchema = dockerInspectSchema;
export type DockerTop = DockerInspect;

export const dockerStatsSchema = dockerInspectSchema;
export type DockerStats = DockerInspect;

export const dockerShellOpenSchema = z.object({
  sessionId: nonEmptyString,
  containerId: safeDockerId,
  backendId: z.string().min(1),
  contextName: safeDockerId,
  cols: z.number().int().positive().max(1000).optional(),
  rows: z.number().int().positive().max(1000).optional(),
});
export type DockerShellOpen = z.infer<typeof dockerShellOpenSchema>;

export const dockerShellWriteSchema = z.object({
  sessionId: nonEmptyString,
  data: z.string().max(1024 * 1024),
});
export type DockerShellWrite = z.infer<typeof dockerShellWriteSchema>;

export const dockerShellResizeSchema = z.object({
  sessionId: nonEmptyString,
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
});
export type DockerShellResize = z.infer<typeof dockerShellResizeSchema>;

export const dockerShellCloseSchema = z.object({
  sessionId: nonEmptyString,
});
export type DockerShellClose = z.infer<typeof dockerShellCloseSchema>;

export const dockerResourceRefSchema = z.object({
  /** Image ID, volume name, or network ID. Allow @, :, /, _, ., - in addition
   * to the strict alphanumeric set so we can target e.g. `repo/name:tag`. */
  resource: z
    .string()
    .min(1)
    .max(256)
    .refine((v) => !v.startsWith("-"), { message: "Resource ref cannot start with '-'" }),
  backendId: z.string().min(1),
  contextName: safeDockerId,
});
export type DockerResourceRef = z.infer<typeof dockerResourceRefSchema>;

export const dockerRemoveSchema = dockerResourceRefSchema.extend({
  force: z.boolean().optional(),
});
export type DockerRemove = z.infer<typeof dockerRemoveSchema>;

export const dockerSystemDfSchema = z.object({
  backendId: z.string().min(1).optional(),
  contextName: safeDockerId.optional(),
});
export type DockerSystemDf = z.infer<typeof dockerSystemDfSchema>;

/**
 * Prune actions (image / volume / network / builder). `all` is only meaningful
 * for image and builder prune; ignored for volume / network.
 */
export const dockerPruneSchema = z.object({
  backendId: z.string().min(1),
  contextName: safeDockerId,
  all: z.boolean().optional(),
});
export type DockerPrune = z.infer<typeof dockerPruneSchema>;

export const dockerVolumeBrowseSchema = z.object({
  volumeName: safeDockerVolumeName,
  backendId: z.string().min(1),
  contextName: safeDockerId,
  // Cap path length defensively. The deeper guard against `..` lives in
  // DockerManager.sanitizeVolumePath; here we only reject obviously bogus
  // input before it crosses the IPC boundary.
  subPath: z
    .string()
    .max(1024)
    .refine((v) => !v.includes("\0"), { message: "NUL bytes are not allowed in paths" })
    .default("/"),
});
export type DockerVolumeBrowse = z.infer<typeof dockerVolumeBrowseSchema>;

export const terminalResizeSchema = z.object({
  cell: z.object({ width: z.number().int().min(1).max(256), height: z.number().int().min(1).max(256) }).optional(),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
});
export type TerminalResize = z.infer<typeof terminalResizeSchema>;

export const terminalSubmitSchema = z.tuple([nonEmptyString, z.string(), z.string().optional()]);

export const terminalSessionSchema = z.object({
  sessionId: nonEmptyString,
});
export type TerminalSession = z.infer<typeof terminalSessionSchema>;

export const profileSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    sidebarWorkspaceViewMode: z.enum(["tree", "recent"]).optional(),
  })
  .passthrough();
export type ProfilePayload = z.infer<typeof profileSchema>;

export const worktreeBaseSchema = z
  .object({
    baseCommit: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
      .optional(),
    baseRef: z
      .string()
      .max(1024)
      .regex(/^refs\/(heads|remotes)\/[^\s]+$/u)
      .optional(),
  })
  .refine(({ baseCommit, baseRef }) => !!baseCommit === !!baseRef, "Select a starting branch and its commit together.");

export const worktreeSchema = z
  .object({
    workspaceId: nonEmptyString,
    name: nonEmptyString,
    rootPath: z.string().optional(),
  })
  .and(worktreeBaseSchema);
export type WorktreePayload = z.infer<typeof worktreeSchema>;

export const worktreePathPreviewSchema = z.object({
  workspaceId: nonEmptyString,
  name: z.string(),
  rootPath: z.string().optional(),
});
export type WorktreePathPreviewPayload = z.infer<typeof worktreePathPreviewSchema>;

export const removeWorktreeSchema = z.object({
  workspaceId: nonEmptyString,
  worktreePath: nonEmptyString,
  deleteBranch: z.boolean().optional(),
  rootPath: z.string().optional(),
});
export type RemoveWorktree = z.infer<typeof removeWorktreeSchema>;

export const quickFixListProjectsSchema = z.object({
  connectionId: nonEmptyString,
});
export type QuickFixListProjects = z.infer<typeof quickFixListProjectsSchema>;

export const quickFixListRepositoriesSchema = z.object({
  connectionId: nonEmptyString,
  projectName: nonEmptyString,
});
export type QuickFixListRepositories = z.infer<typeof quickFixListRepositoriesSchema>;

export const quickFixListBranchesSchema = z.object({
  connectionId: nonEmptyString,
  projectName: nonEmptyString,
  repositoryId: nonEmptyString,
});
export type QuickFixListBranches = z.infer<typeof quickFixListBranchesSchema>;

export const quickFixCreateSchema = z.object({
  connectionId: nonEmptyString,
  projectName: nonEmptyString,
  repositoryId: nonEmptyString,
  repositoryName: nonEmptyString,
  remoteUrl: nonEmptyString,
  baseBranch: nonEmptyString,
  newBranchName: nonEmptyString,
  /** An empty repository: the workspace starts its first commit on `newBranchName`, which must equal `baseBranch`. */
  initialCommit: z.literal(true).optional(),
  jiraIssueRef: quickFixJiraIssueRefSchema.optional(),
});

export const startReviewAgentPreparationSchema = z.discriminatedUnion("provider", [
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("gitea"),
      connectionId: nonEmptyString,
      repository: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("azure-devops"),
      connectionId: nonEmptyString,
      projectName: nonEmptyString,
      repositoryId: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("github"),
      connectionId: nonEmptyString,
      owner: nonEmptyString,
      repo: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
  z
    .object({
      parentWorkspaceId: nonEmptyString,
      provider: z.literal("gitlab"),
      connectionId: nonEmptyString,
      /** Numeric GitLab project id (the one inside the prKey). */
      projectId: nonEmptyString,
      panelId: nonEmptyString,
      idempotencyKey: nonEmptyString,
    })
    .strict(),
]);
export type StartReviewAgentPreparation = z.infer<typeof startReviewAgentPreparationSchema>;
export const reviewAgentPreparationStopSchema = z
  .object({ operationId: nonEmptyString.optional(), sessionId: nonEmptyString.optional() })
  .strict()
  .refine(
    (value) => Boolean(value.operationId) !== Boolean(value.sessionId),
    "Provide exactly one session or operation id",
  );
export type QuickFixCreate = z.infer<typeof quickFixCreateSchema>;

export const azureAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  category: z.string().optional(),
  connectionId: z.string().optional(),
  success: z.boolean().optional(),
  operation: z.string().optional(),
  userInitiated: z.boolean().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type AzureAuditLogQuery = z.infer<typeof azureAuditLogQuerySchema>;

export const azureAuditLogStatsSchema = z.object({
  from: z.string().optional(),
  connectionId: z.string().optional(),
});
export type AzureAuditLogStats = z.infer<typeof azureAuditLogStatsSchema>;

/**
 * Filters for the permission auto-approval log. Same shape as the provider
 * audit-log queries — the underlying store is the same factory.
 */
export const approvalAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  /**
   * Exclusive keyset cursors on the row id — the column the store orders by.
   * The Notification Center back-fill pages with these because a timestamp
   * window cannot page an `id DESC` ordering losslessly (see `AuditLogFilters`).
   */
  afterId: z.number().int().positive().optional(),
  beforeId: z.number().int().positive().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
  /**
   * Scope the trail to one profile. Desktop IPC only — a remote caller's scope
   * comes from the SERVER's view of its bound session (see
   * `approvalAuditLogFilters` in remote-server.ts), never from the request, so
   * accepting the field here cannot widen anyone's reach.
   */
  profileId: z.string().optional(),
});
export type ApprovalAuditLogQuery = z.infer<typeof approvalAuditLogQuerySchema>;

/**
 * Rows the user asked to forget, from the Approvals tab in the notification
 * dock. Either an explicit `ids` list or `all: true` — see `deleteEntries`
 * in base-audit-log-store.ts for why there is no "delete what matches".
 *
 * Desktop IPC only. The remote server exposes no delete route: reading the
 * trail from a phone is fine, erasing the record of a bypass that ran on the
 * desktop is not — same reasoning as `autoApprovePermissions` itself, which
 * a remote caller may not arm.
 */
export const approvalAuditLogDeleteSchema = z
  .object({
    ids: z.array(z.number().int().positive()).max(500).optional(),
    all: z.boolean().optional(),
    /** Scope the clear to one profile. Omitted means the whole installation. */
    profileId: z.string().optional(),
  })
  .refine((value) => (value.ids?.length ?? 0) > 0 || value.all === true, {
    message: "approvals:audit-log:delete requires a non-empty ids list or all: true",
  });
export type ApprovalAuditLogDelete = z.infer<typeof approvalAuditLogDeleteSchema>;

export const operationDiscardSchema = z.object({ operationId: nonEmptyString }).strict();
export type OperationDiscard = z.infer<typeof operationDiscardSchema>;

export const approvalAuditLogStatsSchema = z.object({
  from: z.string().optional(),
});
export type ApprovalAuditLogStats = z.infer<typeof approvalAuditLogStatsSchema>;

export const githubConnectionSchema = z
  .object({
    hostUrl: z.string().optional(),
    pat: z.string().optional(),
    /** Owning profile — validated against the caller viewer's profile in saveGitHubConnection. */
    profileId: z.string().optional(),
  })
  .passthrough();
export type GithubConnectionPayload = z.infer<typeof githubConnectionSchema>;

export const telegramConnectionSchema = z
  .object({
    id: z.string().optional(),
    label: z.string().optional(),
    botToken: z.string().optional(),
    botTokenRef: z.string().optional(),
    chatId: z.string().optional(),
    enabled: z.boolean().optional(),
    notificationsEnabled: z.boolean().optional(),
    pollSeconds: z.number().int().min(1).max(3600).optional(),
    profileId: z.string().optional(),
    forwardKinds: z.array(z.string()).optional(),
  })
  .passthrough();
export type TelegramConnectionPayload = z.infer<typeof telegramConnectionSchema>;

// Updating delivery preferences must never create a bot, change its identity, or send a verification message.
export const telegramPreferencesSchema = telegramConnectionSchema
  .pick({
    label: true,
    enabled: true,
    notificationsEnabled: true,
    pollSeconds: true,
    profileId: true,
    forwardKinds: true,
  })
  .extend({ id: nonEmptyString })
  .strict();
export type TelegramPreferences = z.infer<typeof telegramPreferencesSchema>;

export const githubCommentSchema = z.object({
  prKey: nonEmptyString,
  body: z.string().min(1),
  threadId: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
    .nullable()
    .optional(),
  filePath: nonEmptyString.optional(),
  lineNumber: z.number().int().positive().nullable().optional(),
  lineSide: z.enum(["old", "new"]).optional(),
});
export type GithubComment = z.infer<typeof githubCommentSchema>;

export const githubReviewSchema = z.object({
  prKey: nonEmptyString,
  event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
  body: z.string().optional(),
});
export type GithubReview = z.infer<typeof githubReviewSchema>;

export const githubAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  category: z.string().optional(),
  connectionId: z.string().optional(),
  success: z.boolean().optional(),
  operation: z.string().optional(),
  userInitiated: z.boolean().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type GithubAuditLogQuery = z.infer<typeof githubAuditLogQuerySchema>;

export const githubAuditLogStatsSchema = z.object({
  from: z.string().optional(),
  connectionId: z.string().optional(),
});
export type GithubAuditLogStats = z.infer<typeof githubAuditLogStatsSchema>;

export const githubQuickFixListReposSchema = z.object({
  connectionId: nonEmptyString,
});
export type GithubQuickFixListRepos = z.infer<typeof githubQuickFixListReposSchema>;

export const githubQuickFixListBranchesSchema = z.object({
  connectionId: nonEmptyString,
  owner: nonEmptyString,
  repo: nonEmptyString,
});
export type GithubQuickFixListBranches = z.infer<typeof githubQuickFixListBranchesSchema>;

const githubIssueLinkRefSchema = z.strictObject({
  connectionId: nonEmptyString.max(200),
  repository: z
    .string()
    .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i)
    .max(200),
  number: z.number().int().positive(),
  issueId: z.string().regex(/^[1-9]\d{0,15}$/),
});

export const githubQuickFixCreateSchema = z.object({
  connectionId: nonEmptyString,
  owner: nonEmptyString,
  repo: nonEmptyString,
  remoteUrl: nonEmptyString,
  baseBranch: nonEmptyString,
  newBranchName: nonEmptyString,
  /** An empty repository: the workspace starts its first commit on `newBranchName`, which must equal `baseBranch`. */
  initialCommit: z.literal(true).optional(),
  jiraIssueRef: quickFixJiraIssueRefSchema.optional(),
  githubIssueRef: githubIssueLinkRefSchema.extend({ origin: z.string().max(512) }).optional(),
  githubPullRequestSource: z.object({ connectionId: nonEmptyString, reference: z.string().url().max(2048) }).optional(),
  githubProjectDraftSource: z
    .strictObject({
      connectionId: nonEmptyString.max(200),
      projectId: nonEmptyString.max(500),
      viewId: nonEmptyString.max(500).optional(),
      itemId: nonEmptyString.max(500),
    })
    .optional(),
  storeGitHubIssueContext: z.boolean().optional(),
  githubIssueAgent: z.enum(["claude", "codex", "copilot", "opencode"]).optional(),
  confirmDifferentRepository: z.boolean().optional(),
});
export type GithubQuickFixCreate = z.infer<typeof githubQuickFixCreateSchema>;

/**
 * GitLab connection payload. Strict on purpose: `apiBaseUrl` is derived by the backend from `hostUrl`
 * and `tokenRef` from the connection id, so a request may carry neither (plan §2.6).
 */
export const gitlabConnectionSchema = z
  .object({
    id: z.string().optional(),
    label: z.string().optional(),
    enabled: z.boolean().optional(),
    hostUrl: z.string().optional(),
    pat: z.string().optional(),
    sshHost: z.string().optional(),
    projectFilters: z.array(z.string()).optional(),
    pollSeconds: z.number().int().positive().optional(),
    reviewRoot: z.string().optional(),
    /** Owning profile — validated against the caller viewer's profile in saveGitLabConnection. */
    profileId: z.string().optional(),
  })
  .strict();
export type GitLabConnectionPayload = z.infer<typeof gitlabConnectionSchema>;

const gitlabAnchorSchema = z
  .object({
    oldPath: z.string().min(1),
    newPath: z.string().min(1),
    side: z.enum(["left", "right"]),
    oldLine: z.number().int().positive().optional(),
    newLine: z.number().int().positive().optional(),
    lineRange: z
      .object({ startLine: z.number().int().positive(), endLine: z.number().int().positive() })
      .strict()
      .optional(),
  })
  .strict();

/** Matches `GitLabCommentInput` in shared/gitlab-types.ts. */
export const gitlabCommentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("general"), prKey: nonEmptyString, body: z.string().min(1) }).strict(),
  z
    .object({ kind: z.literal("inline"), prKey: nonEmptyString, body: z.string().min(1), anchor: gitlabAnchorSchema })
    .strict(),
  z
    .object({ kind: z.literal("reply"), prKey: nonEmptyString, body: z.string().min(1), discussionId: nonEmptyString })
    .strict(),
]);
export type GitLabComment = z.infer<typeof gitlabCommentSchema>;

export const gitlabThreadStatusSchema = z
  .object({ prKey: nonEmptyString, discussionId: nonEmptyString, resolved: z.boolean() })
  .strict();
export type GitLabThreadStatus = z.infer<typeof gitlabThreadStatusSchema>;

/** Open a merge request by URL or `group/project!iid`; `connectionId` is optional (the runtime picks the caller profile's matching connection). */
export const gitlabOpenByReferenceSchema = z
  .object({
    reference: nonEmptyString.max(2048),
    connectionId: z.string().optional(),
    workspaceId: z.string().optional(),
    forceReview: z.boolean().optional(),
  })
  .strict();
export type GitLabOpenByReference = z.infer<typeof gitlabOpenByReferenceSchema>;

export const gitlabMergeRequestFollowSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: nonEmptyString.max(2048),
    prKey: nonEmptyString.max(1000).optional(),
    follow: z.boolean(),
    expectedProjectId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedIid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type GitLabMergeRequestFollow = z.infer<typeof gitlabMergeRequestFollowSchema>;

export const gitlabMergeRequestSearchSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    query: z.string().trim().max(120).regex(gitLabMergeRequestSearchTitlePattern).or(z.literal("")),
    state: z.enum(gitLabMergeRequestSearchStates).optional(),
    draft: z.boolean().optional(),
    author: z.string().trim().regex(gitLabMergeRequestSearchAuthorPattern).optional(),
    label: z.string().trim().regex(gitLabMergeRequestSearchLabelPattern).optional(),
    head: z.string().trim().regex(gitLabMergeRequestSearchBranchPattern).optional(),
    base: z.string().trim().regex(gitLabMergeRequestSearchBranchPattern).optional(),
    page: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .refine(
    ({ query, head, base, author, label, draft }) =>
      query.length >= 2 || (query === "" && Boolean(head || base || author || label || draft !== undefined)),
    "Enter a title keyword of at least two characters or choose an author, label, branch, or draft filter.",
  );
export type GitLabMergeRequestSearch = z.infer<typeof gitlabMergeRequestSearchSchema>;

export const gitlabMergeRequestLookupSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: nonEmptyString.max(2048),
    expectedProjectId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedIid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedHeadSha: nonEmptyString.max(128).optional(),
  })
  .strict();
export type GitLabMergeRequestLookup = z.infer<typeof gitlabMergeRequestLookupSchema>;

export const gitlabReviewDecisionSchema = z
  .object({
    prKey: nonEmptyString,
    decision: z.enum(["approve", "unapprove", "request_changes", "reviewed"]),
    expectedSha: nonEmptyString,
  })
  .strict();
export type GitLabReviewDecisionPayload = z.infer<typeof gitlabReviewDecisionSchema>;

export const gitlabJobLogSchema = z
  .object({
    prKey: nonEmptyString,
    jobId: z.number().int().positive(),
    projectId: z.number().int().positive().optional(),
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(4 * 1024 * 1024)
      .optional(),
  })
  .strict();
export type GitLabJobLogPayload = z.infer<typeof gitlabJobLogSchema>;

export const gitlabAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  category: z.string().optional(),
  connectionId: z.string().optional(),
  success: z.boolean().optional(),
  operation: z.string().optional(),
  userInitiated: z.boolean().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type GitLabAuditLogQuery = z.infer<typeof gitlabAuditLogQuerySchema>;

export const gitlabAuditLogStatsSchema = z.object({
  from: z.string().optional(),
  connectionId: z.string().optional(),
});
export type GitLabAuditLogStats = z.infer<typeof gitlabAuditLogStatsSchema>;

/** A bare GitLab connection id or prKey (delete-connection, pull-request/seen): a non-empty string, nothing else. */
export const gitlabIdSchema = nonEmptyString.max(512);

export const gitlabQuickFixListReposSchema = z.object({
  connectionId: nonEmptyString,
  search: z.string().max(256).optional(),
});
export type GitLabQuickFixListRepos = z.infer<typeof gitlabQuickFixListReposSchema>;

export const gitlabQuickFixListBranchesSchema = z.object({
  connectionId: nonEmptyString,
  projectId: nonEmptyString,
});
export type GitLabQuickFixListBranches = z.infer<typeof gitlabQuickFixListBranchesSchema>;

export const gitlabQuickFixCreateSchema = z.object({
  connectionId: nonEmptyString,
  projectId: nonEmptyString,
  /** `path_with_namespace`. */
  projectPath: nonEmptyString,
  remoteUrl: nonEmptyString,
  baseBranch: nonEmptyString,
  newBranchName: nonEmptyString,
  /** An empty repository: the workspace starts its first commit on `newBranchName`, which must equal `baseBranch`. */
  initialCommit: z.literal(true).optional(),
  jiraIssueRef: quickFixJiraIssueRefSchema.optional(),
  gitLabIssueRef: z
    .object({
      connectionId: nonEmptyString,
      projectId: z.number().int().positive(),
      iid: z.number().int().positive(),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
    })
    .strict()
    .optional(),
});
export type GitLabQuickFixCreate = z.infer<typeof gitlabQuickFixCreateSchema>;

/** Provider-neutral lookup of the review provider + connection that owns a git remote (profile-filtered by the runtime). */
export const gitProviderForRemoteSchema = z
  .object({ workspaceId: z.string().optional(), remoteUrl: nonEmptyString })
  .strict();
export type GitProviderForRemote = z.infer<typeof gitProviderForRemoteSchema>;

export const providerConfigSchema = z.object({
  providerId: z.enum(["claude", "codex", "gemini", "copilot", "opencode"]),
  model: z.string().trim().max(MODEL_ID_MAX_LENGTH).refine(isValidModelId, MODEL_ID_RULE),
  effort: z.union([z.enum(EFFORT_LEVELS), z.literal("")]).optional(),
  skipPermissions: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type ProviderConfigPayload = z.infer<typeof providerConfigSchema>;

// Kept aligned with src/app/task-brief.ts:TASK_BRIEF_MAX_CHARS so the UI
// maxlength and the IPC validator agree on the same ceiling.
export const TASK_BRIEF_MAX_CHARS = 20000;

export const taskWorkspaceCreateSchema = z.object({
  cwd: nonEmptyString,
  jiraMcpEnabled: z.boolean().optional().default(false),
  githubMcpEnabled: z.boolean().optional().default(false),
  gitlabMcpEnabled: z.boolean().optional().default(false),
  isolated: z.boolean().optional().default(false),
  description: z.string().max(TASK_BRIEF_MAX_CHARS).optional().default(""),
  parentWorkspaceId: z.string().optional(),
  maxRounds: z.number().int().min(1).max(100).optional(),
  useWorktree: z.boolean().optional(),
  worktreeBranch: z.string().optional(),
  gitRoots: z.array(z.string()).optional(),
  name: z.string().max(60).optional(),
  icon: z.string().max(4).optional(),
  color: z.string().max(20).optional(),
  notes: z.string().max(500).optional(),
  workerCommand: z.string().max(500).optional(),
  judgeCommand: z.string().max(500).optional(),
  workerProvider: providerConfigSchema.optional(),
  judgeProvider: providerConfigSchema.optional(),
  jiraIssueRefs: z
    .array(
      z.object({
        provider: z.literal("jira"),
        connectionId: nonEmptyString,
        issueId: nonEmptyString,
        issueKey: nonEmptyString,
      }),
    )
    .max(20)
    .optional(),
  jiraPreparedContext: z.object({ token: nonEmptyString, hash: nonEmptyString }).optional(),
  repoBinding: z
    .object({
      provider: z.enum(REVIEW_WORKSPACE_KINDS),
      connectionId: nonEmptyString,
      repoId: nonEmptyString,
      projectId: nonEmptyString.optional(),
      repoName: nonEmptyString,
      remoteUrl: z.string().url(),
      baseBranch: nonEmptyString,
      branch: nonEmptyString,
      checkoutMode: z.enum(["existing", "worktree"]),
    })
    .optional(),
});
export type TaskWorkspaceCreate = z.infer<typeof taskWorkspaceCreateSchema>;
export const jiraTaskContextPrepareSchema = z.object({
  refs: z
    .array(
      z.object({
        provider: z.literal("jira"),
        connectionId: nonEmptyString,
        issueId: nonEmptyString,
        issueKey: nonEmptyString,
      }),
    )
    .min(1)
    .max(20),
  repo: z.object({
    provider: z.enum(REVIEW_WORKSPACE_KINDS),
    connectionId: nonEmptyString,
    repoId: nonEmptyString,
    projectId: nonEmptyString.optional(),
    repoName: nonEmptyString,
    remoteUrl: z.string().url(),
    cwd: nonEmptyString,
  }),
  baseBranch: nonEmptyString,
  branch: nonEmptyString,
  checkoutMode: z.enum(["existing", "worktree"]),
  taskConfig: z.object({
    description: z.string().max(TASK_BRIEF_MAX_CHARS),
    selectedFields: z.array(z.enum(["summary", "status", "description", "comments"])).max(4),
  }),
});

export const taskWorkspaceActionSchema = z.object({
  workspaceId: nonEmptyString,
});
export type TaskWorkspaceAction = z.infer<typeof taskWorkspaceActionSchema>;

// Desktop-only (no remote route). `extra` is left out on purpose: it can carry `--mcp-config`, and the handler keeps
// whatever the task's stored config already holds.
export const taskUpdateSettingsSchema = z.object({
  workspaceId: nonEmptyString,
  workerProvider: providerConfigSchema.omit({ extra: true }).optional(),
  judgeProvider: providerConfigSchema.omit({ extra: true }).optional(),
  maxRounds: z.number().int().min(1).max(100).optional(),
});
export type TaskUpdateSettings = z.infer<typeof taskUpdateSettingsSchema>;

export const taskRejectVerdictSchema = z.object({
  workspaceId: nonEmptyString,
  feedback: z.string().min(1).max(5000),
});
export type TaskRejectVerdict = z.infer<typeof taskRejectVerdictSchema>;

export const taskResendInstructionSchema = z.object({
  workspaceId: nonEmptyString,
  role: z.enum(["worker", "judge"]),
});
export type TaskResendInstruction = z.infer<typeof taskResendInstructionSchema>;

export const taskUpdateDescriptionSchema = z.object({
  workspaceId: nonEmptyString,
  description: z.string().max(TASK_BRIEF_MAX_CHARS),
});
export type TaskUpdateDescription = z.infer<typeof taskUpdateDescriptionSchema>;

export const taskRecoveryResolveSchema = z.object({
  decisions: z.record(z.string(), z.enum(["continue", "fresh", "skip"])),
});
export type TaskRecoveryResolve = z.infer<typeof taskRecoveryResolveSchema>;

// ---------------------------------------------------------------------------
// Attached mode (Companion loop) — plan §7. Separate create channel: the
// authoritative source workspace/panel/cwd/parent/profile are ALWAYS derived
// server-side from `sourceSessionId`, never accepted from the client.
// ---------------------------------------------------------------------------

export const taskCompanionCreateSchema = z.object({
  sourceSessionId: nonEmptyString,
  // Informational only — timeout/prompt-injection-style hint for the
  // existing Primary session. Never used to change its command/model/env.
  primaryProvider: providerConfigSchema.optional(),
  companionRole: z.enum(["reviewer", "planner", "consultant", "critic"]),
  companionProvider: providerConfigSchema,
  // Full CLI command, replacing the one built from companionProvider — the
  // same escape hatch a standard task's worker/judge already has.
  companionCommand: z.string().max(500).optional(),
  focus: z.string().max(5000).optional().default(""),
  maxRounds: z.number().int().min(1).max(100).optional(),
  // Skip the "Brief ready" confirmation and start the baseline evaluation as
  // soon as the capture validates. Absent means the manual gate is kept.
  autoStartAfterCapture: z.boolean().optional(),
});
export type TaskCompanionCreate = z.infer<typeof taskCompanionCreateSchema>;

export const taskCompanionAnswerSchema = z.object({
  workspaceId: nonEmptyString,
  questionIds: z
    .array(z.string().regex(/^Q-[0-9]+$/))
    .min(1)
    .max(5),
  answer: z.string().min(1).max(5000),
});
export type TaskCompanionAnswer = z.infer<typeof taskCompanionAnswerSchema>;

export const workspaceReorderSchema = z.array(nonEmptyString);
export type WorkspaceReorder = z.infer<typeof workspaceReorderSchema>;

export const workspaceIdSchema = z.string().min(1);
export type WorkspaceId = z.infer<typeof workspaceIdSchema>;

export const azureClosedPrCleanupSchema = z.object({ parentWorkspaceId: nonEmptyString }).strict();
export type AzureClosedPrCleanup = z.infer<typeof azureClosedPrCleanupSchema>;

export const gitHubReviewCleanupSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    confirmation: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

export const workspaceDeleteOptionsSchema = z
  .object({
    deleteFromDisk: z.boolean().optional(),
    diskPath: z.string().optional(),
  })
  .strict();
export type WorkspaceDeleteOptions = z.infer<typeof workspaceDeleteOptionsSchema>;

export const nativeWorkspaceProfileSchema = z
  .object({
    profileId: z.string().min(1).max(128),
    requestId: z.string().max(128).optional(),
  })
  .strict();
export const nativeWorkspaceDirectoryListSchema = nativeWorkspaceProfileSchema.extend({
  path: z.string().max(4096).optional(),
  query: z.string().max(256).optional(),
  sort: z.enum(["nameAsc", "nameDesc"]).optional(),
});
export const nativeWorkspaceDirectoryCreateSchema = nativeWorkspaceProfileSchema.extend({
  parentPath: z.string().min(1).max(4096),
  name: z.string().min(1).max(128),
});
export const nativeWorkspaceCreateSchema = nativeWorkspaceProfileSchema.extend({
  path: z.string().min(1).max(4096),
  name: z.string().max(120).optional(),
});
export const nativeScratchpadKeepSchema = nativeWorkspaceProfileSchema.extend({
  workspaceId: workspaceIdSchema,
  name: z.string().max(120).optional(),
  parentPath: z.string().max(4096).optional(),
  directoryName: z.string().max(128).optional(),
});
export const nativeScratchpadDiscardSchema = nativeWorkspaceProfileSchema.extend({
  workspaceId: workspaceIdSchema,
  confirmed: z.literal(true),
});

export const attentionSyncSchema = z.object({
  visibleSessionIds: z.array(z.string()).optional(),
  windowFocused: z.boolean().optional(),
  inbox: z.object({ profileId: z.string().min(1), count: z.number().int().nonnegative() }).optional(),
});
export type AttentionSync = z.infer<typeof attentionSyncSchema>;

export const notificationShowSchema = z.object({
  title: z.string().optional(),
  body: z.string().optional(),
  urgency: z.enum(["normal", "urgent"]).optional(),
  requireInteraction: z.boolean().optional(),
  /** Alert session key — dedupes identical OS popups fired by multiple windows of the same profile. */
  dedupeKey: z.string().optional(),
  /** Exact Notification Center thread to reveal when the popup is clicked. */
  sessionId: z.string().max(1000).optional(),
});
export type NotificationShow = z.infer<typeof notificationShowSchema>;

export const githubPullRequestLookupSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: z.string().trim().min(1).max(2048),
    repository: z.string().max(201).optional(),
    mergeRequestId: z.string().trim().regex(gitHubMergeRequestIdPattern).optional(),
    includeStack: z.boolean().optional(),
    includeFiles: z.boolean().optional(),
    fileListPage: z.number().int().min(2).max(100).optional(),
    reviewThread: z
      .strictObject({
        threadId: nonEmptyString.max(200),
        rootId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        continuation: z
          .strictObject({
            cursor: nonEmptyString.max(2048),
            knownReplyIds: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(1000),
          })
          .optional(),
      })
      .optional(),
    activityPage: z.number().int().min(2).max(10).optional(),
    expectedActivityNodeId: nonEmptyString.max(200).optional(),
    expectedActivityRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedDiffNodeId: nonEmptyString.max(500).optional(),
    expectedDiffRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    filePath: nonEmptyString.max(4096).optional(),
    expectedHeadSha: nonEmptyString.max(128).optional(),
    expectedBaseSha: nonEmptyString.max(128).optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.expectedDiffNodeId === undefined && value.expectedDiffRestId === undefined) ||
      ((value.includeFiles === true || Boolean(value.filePath)) &&
        value.activityPage === undefined &&
        !value.reviewThread),
    "A pull request diff identity requires a file lookup.",
  )
  .refine(
    (value) =>
      (value.activityPage === undefined &&
        (value.reviewThread !== undefined ||
          (value.expectedActivityNodeId === undefined && value.expectedActivityRestId === undefined))) ||
      (value.activityPage !== undefined &&
        Boolean(value.expectedHeadSha && value.expectedBaseSha) &&
        !value.includeStack &&
        !value.includeFiles &&
        !value.filePath &&
        !value.mergeRequestId),
    "A pull request timeline page requires head and base revisions and no other lookup options.",
  )
  .refine(
    (value) =>
      !value.reviewThread ||
      (Boolean(value.expectedHeadSha && value.expectedBaseSha) &&
        !value.includeStack &&
        !value.includeFiles &&
        !value.filePath &&
        !value.mergeRequestId &&
        value.activityPage === undefined),
    "A review thread lookup requires head and base revisions and no other lookup options.",
  )
  .refine(
    (value) =>
      value.fileListPage === undefined ||
      (value.includeFiles === true &&
        Boolean(value.expectedHeadSha && value.expectedBaseSha) &&
        !value.filePath &&
        !value.includeStack &&
        !value.mergeRequestId &&
        value.activityPage === undefined &&
        !value.reviewThread),
    "A file list page requires a verified pull request revision and no other lookup options.",
  );
export type GitHubPullRequestLookupRequest = z.infer<typeof githubPullRequestLookupSchema>;
export const githubStackBasePreviewSchema = z
  .object({
    workspaceId: nonEmptyString.max(200),
    rootPath: z.string().max(4096).optional(),
    targetBranch: nonEmptyString.max(1024),
  })
  .strict();
export type GitHubStackBasePreviewRequest = z.infer<typeof githubStackBasePreviewSchema>;

export const githubPullRequestFollowSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    reference: nonEmptyString.max(2048),
    follow: z.boolean(),
    expectedNodeId: nonEmptyString.max(500).optional(),
    expectedRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export const githubStackRegistrationRetrySchema = githubPullRequestFollowSchema.omit({ follow: true });
export type GitHubStackRegistrationRetryRequest = z.infer<typeof githubStackRegistrationRetrySchema>;
export type GitHubPullRequestFollowRequest = z.infer<typeof githubPullRequestFollowSchema>;
export const githubClosedPullRequestsSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    page: z.number().int().min(1).max(gitHubPullRequestSearchPageLimit).optional(),
  })
  .strict();
export type GitHubClosedPullRequestsRequest = z.infer<typeof githubClosedPullRequestsSchema>;
export const githubPullRequestSearchSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    query: z.string().trim().max(120).regex(gitHubPullRequestTitleQueryPattern).or(z.literal("")),
    state: z.enum(gitHubPullRequestSearchStates).optional(),
    draft: z.boolean().optional(),
    author: z.string().trim().regex(gitHubPullRequestSearchAuthorPattern).optional(),
    label: z.string().trim().regex(gitHubPullRequestSearchLabelPattern).optional(),
    head: z.string().trim().regex(gitHubPullRequestSearchBranchPattern).optional(),
    base: z.string().trim().regex(gitHubPullRequestSearchBranchPattern).optional(),
    page: z.number().int().min(1).max(gitHubPullRequestSearchPageLimit).optional(),
    repository: z.string().regex(githubWorkItemRepository).optional(),
  })
  .strict()
  .refine(
    ({ query, head, base, author, label, draft }) =>
      query.length >= 2 || (query === "" && Boolean(head || base || author || label || draft !== undefined)),
    "Enter a title keyword of at least two characters or choose an author, label, branch, or draft filter.",
  );
export type GitHubPullRequestSearchRequest = z.infer<typeof githubPullRequestSearchSchema>;

const githubProjectKeySchema = z.object({
  connectionId: nonEmptyString.max(200),
  projectId: nonEmptyString.max(500),
  viewId: nonEmptyString.max(500).optional(),
});
export const githubProjectBoardSchema = githubProjectKeySchema
  .extend({ cursor: nonEmptyString.max(1000).optional(), sourceDraftId: nonEmptyString.max(500).optional() })
  .strict()
  .refine((value) => !value.cursor || !value.sourceDraftId, "A source draft lookup requires the first board page.");
export const githubProjectManageSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("attach"), connectionId: nonEmptyString.max(200), url: z.string().url().max(2048) })
    .strict(),
  githubProjectKeySchema.extend({ action: z.literal("remove") }).strict(),
]);
export const githubProjectFieldChangeSchema = githubProjectKeySchema
  .extend({
    itemId: nonEmptyString.max(500),
    expectedItemType: z.enum(["DRAFT_ISSUE", "ISSUE", "PULL_REQUEST"]).optional(),
    expectedContentId: nonEmptyString.max(500).optional(),
    fieldId: nonEmptyString.max(500),
    fieldName: nonEmptyString.max(500),
    expectedOptionId: nonEmptyString.max(500).nullable(),
    expectedOptionName: nonEmptyString.max(500).nullable(),
    targetOptionId: nonEmptyString.max(500).nullable(),
    targetOptionName: nonEmptyString.max(500).nullable(),
  })
  .strict()
  .refine(({ targetOptionId, targetOptionName }) => (targetOptionId === null) === (targetOptionName === null), {
    message: "Provide both the target option ID and name, or set both to null to clear the field.",
  });
export type GitHubProjectFieldChangeRequest = z.infer<typeof githubProjectFieldChangeSchema>;
export type GitHubProjectBoardRequest = z.infer<typeof githubProjectBoardSchema>;
export type GitHubProjectManageRequest = z.infer<typeof githubProjectManageSchema>;

const githubIssueUpdateTarget = z.object({
  connectionId: nonEmptyString.max(200),
  repository: z
    .string()
    .max(200)
    .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  issueId: z.string().regex(/^[1-9]\d{0,15}$/),
  expectedNodeId: nonEmptyString.max(200).optional(),
  expectedUpdatedAt: z.iso.datetime(),
});
const githubIssueTitleEdit = z.strictObject({
  expected: z.string().max(1000),
  value: z.string().trim().min(1).max(256),
});
const githubIssueBodyEdit = z.strictObject({
  expected: z.string().max(gitHubIssueBodyLimit),
  value: z.string().max(gitHubIssueBodyLimit),
});
const githubIssueNameList = z
  .array(z.string().min(1).max(gitHubIssueNameLimit))
  .max(gitHubIssueNamesLimit)
  .refine(
    (names) => new Set(names.map((name) => name.toLowerCase())).size === names.length,
    "Use each name only once.",
  );
const githubIssueNamesEdit = z.strictObject({ expected: githubIssueNameList, value: githubIssueNameList });
const githubIssueClose = githubIssueUpdateTarget
  .extend({ action: z.literal("close"), reason: z.enum(["completed", "not_planned"]) })
  .strict();
const githubIssueReopen = githubIssueUpdateTarget.extend({ action: z.literal("reopen") }).strict();
export const githubIssueStateChangeSchema = z.discriminatedUnion("action", [githubIssueClose, githubIssueReopen]);
export type GitHubIssueStateChangeRequest = z.infer<typeof githubIssueStateChangeSchema>;

export const githubIssueCommentSchema = githubIssueUpdateTarget
  .extend({
    action: z.literal("comment"),
    body: z.string().trim().min(1).max(gitHubIssueCommentLimit),
    expectedCommentCount: z.number().int().nonnegative(),
  })
  .strict();

export const githubIssueUpdateSchema = z.discriminatedUnion("action", [
  githubIssueClose,
  githubIssueReopen,
  githubIssueCommentSchema,
  githubIssueUpdateTarget
    .extend({
      action: z.literal("edit"),
      title: githubIssueTitleEdit.optional(),
      body: githubIssueBodyEdit.optional(),
      labels: githubIssueNamesEdit.optional(),
      assignees: githubIssueNamesEdit.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.title !== undefined ||
        value.body !== undefined ||
        value.labels !== undefined ||
        value.assignees !== undefined,
      "Edit the issue title, body, labels, or assignees.",
    ),
]);
export type GitHubIssueUpdateRequest = z.infer<typeof githubIssueUpdateSchema>;

export const githubIssueStatusChangeSchema = githubIssueUpdateTarget
  .extend({ statusId: nonEmptyString.max(200), expectedUpdatedAt: z.iso.datetime().optional() })
  .strict();
export type GitHubIssueStatusChangeRequest = z.infer<typeof githubIssueStatusChangeSchema>;

export const githubIssueCreateSchema = githubIssueUpdateTarget
  .pick({ connectionId: true, repository: true })
  .extend({ title: z.string().trim().min(1).max(256), body: z.string().max(gitHubIssueBodyLimit) })
  .strict();
export type GitHubIssueCreateRequest = z.infer<typeof githubIssueCreateSchema>;

const githubIssueAttachmentTarget = githubIssueUpdateTarget.pick({ connectionId: true, repository: true }).extend({
  issueNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const githubCliStatusSchema = z.strictObject({
  connectionId: nonEmptyString.max(200),
  refresh: z.boolean().optional(),
});
export type GitHubCliStatusRequest = z.infer<typeof githubCliStatusSchema>;
// Files travel in the request (local IPC, desktop only), base64 encoded: 100 MB is the largest a video may be.
const githubAttachmentBase64Limit = Math.ceil((100 * 1024 * 1024) / 3) * 4;
const githubAttachmentTotalBase64Limit = Math.ceil((120 * 1024 * 1024) / 3) * 4;
export const githubIssueAddAttachmentsSchema = githubIssueAttachmentTarget
  .extend({
    files: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(255),
          data: z.string().min(1).max(githubAttachmentBase64Limit),
        }),
      )
      .min(1)
      .max(10),
  })
  .strict()
  .refine(
    (request) => request.files.reduce((sum, { data }) => sum + data.length, 0) <= githubAttachmentTotalBase64Limit,
    {
      message: "The files are too large to upload in one go.",
      path: ["files"],
    },
  );
export type GitHubIssueAddAttachmentsRequest = z.infer<typeof githubIssueAddAttachmentsSchema>;
export const githubIssueAttachmentSchema = githubIssueAttachmentTarget
  .extend({ assetUrl: z.string().min(1).max(300) })
  .strict();
export type GitHubIssueAttachmentRequest = z.infer<typeof githubIssueAttachmentSchema>;

export const githubIssueLinkSchema = z.strictObject({
  workspaceId: nonEmptyString.max(200),
  ref: githubIssueLinkRefSchema,
});
export const githubIssueUnlinkSchema = githubIssueLinkSchema.extend({ origin: z.string().max(512) });
export type GitHubIssueLinkRequest = z.infer<typeof githubIssueLinkSchema>;
export type GitHubIssueUnlinkRequest = z.infer<typeof githubIssueUnlinkSchema>;

export const githubIssueSearchSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    query: z.string().trim().max(500),
    workspaceId: nonEmptyString.max(200).optional(),
    repository: z
      .string()
      .trim()
      .max(200)
      .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i)
      .optional(),
    includeBody: z.boolean().optional(),
    /** Agent tools only (the renderer never sends it): with `includeBody`, skip the detail the tool does not return. */
    lean: z.enum(["read", "write"]).optional(),
    expectedIssueId: nonEmptyString.max(200).optional(),
    discussionPage: z.number().int().min(2).max(10).optional(),
    activityPage: z.number().int().min(2).max(10).optional(),
    projectPage: z
      .strictObject({ number: z.number().int().min(3).max(10), cursor: nonEmptyString.max(1000) })
      .optional(),
    projectActivityPage: z
      .strictObject({ number: z.number().int().min(2).max(10), cursor: nonEmptyString.max(1000) })
      .optional(),
    /** At most 5 pages of the default size 10, or 20 of size 50 (GitHub's search ends at 1000); the search enforces it. */
    page: z.number().int().min(1).max(20).optional(),
    /**
     * Results per page. Only the list UI sends 50, and only on a host that knows the field; the agent tools never
     * send it. An older paired host's strict schema rejects the field, which the renderer answers by retrying without it.
     */
    pageSize: z.union([z.literal(10), z.literal(50)]).optional(),
    state: z.enum(["open", "closed"]).optional(),
    assignedToMe: z.boolean().optional(),
    commentedByMe: z.boolean().optional(),
    assignee: z.string().trim().min(1).max(100).optional(),
    commenter: z.string().trim().min(1).max(100).optional(),
    authoredByMe: z.boolean().optional(),
    author: z.string().trim().min(1).max(100).optional(),
    label: z.string().trim().min(1).max(100).optional(),
    milestone: z.string().trim().min(1).max(100).optional(),
    /**
     * Exact issue status name. The renderer sends it only when a status is chosen: an older paired host's strict
     * schema rejects the unknown field, so such a host fails only a search that actually filters by status.
     */
    status: z.string().trim().min(1).max(100).optional(),
    updatedWithin: z.enum(["day", "week", "month", "quarter"]).optional(),
    /**
     * Search all of GitHub when no repository or configured scope narrows the search; agent tools ask for it.
     * Without it such a search stays within the owners of the repositories the account can reach. The default is the
     * narrow one so that an older client, which never sends this field, gets it too.
     */
    anywhereOnGitHub: z.boolean().optional(),
    /**
     * Cache controls, sent by the Issues list only and only when set: an older paired host's strict schema rejects an
     * unknown field, and the renderer then reads without them. `cacheOnly` answers from the stored result, stale or
     * not, and reports `cacheMiss` when there is none; `forceRefresh` skips a fresh stored result.
     */
    cacheOnly: z.boolean().optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict();
export type GitHubIssueSearchRequest = z.infer<typeof githubIssueSearchSchema>;

export const githubIssueFilterOptionsSchema = z
  .object({
    connectionId: nonEmptyString.max(200),
    repository: z
      .string()
      .trim()
      .max(200)
      .regex(/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i)
      .optional(),
  })
  .strict();
export type GitHubIssueFilterOptionsRequest = z.infer<typeof githubIssueFilterOptionsSchema>;

export const githubFileViewedSchema = z.strictObject({
  prKey: nonEmptyString,
  path: z.string().min(1).max(4096),
  headSha: nonEmptyString.max(128),
  baseSha: nonEmptyString.max(128),
  viewed: z.boolean(),
});
export type GitHubFileViewed = z.infer<typeof githubFileViewedSchema>;

export const gitHubCommentReactionSchema = z.strictObject({
  prKey: nonEmptyString.max(512),
  commentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  commentKind: z.enum(["github-review-comment", "github-issue-comment"]),
  reaction: z.custom<GitHubReaction>(
    (value) => typeof value === "string" && Object.hasOwn(gitHubReactionLabels, value),
  ),
  present: z.boolean(),
});

export const githubReviewThreadResolutionSchema = z.strictObject({
  prKey: nonEmptyString,
  rootCommentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  resolved: z.boolean(),
});
export type GitHubReviewThreadResolution = z.infer<typeof githubReviewThreadResolutionSchema>;

export const githubCheckDetailSchema = z
  .object({
    prKey: nonEmptyString.max(500),
    checkRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    expectedHeadSha: z.string().regex(/^[a-f0-9]{40,64}$/i),
    includeLog: z.boolean().optional(),
    comparePrevious: z.boolean().optional(),
    annotationPage: z
      .strictObject({
        page: z.number().int().min(2).max(100),
        total: z.number().int().positive(),
      })
      .optional(),
    requestId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) => !value.annotationPage || (!value.includeLog && !value.comparePrevious),
    "Load annotation pages separately from logs and comparisons.",
  );
export type GitHubCheckDetailRequest = z.infer<typeof githubCheckDetailSchema>;

export const rerunCheckSchema = z.object({
  prKey: nonEmptyString,
  checkItem: z.object({
    /** Azure / GitHub check ids; a GitLab check item is identified by kind + jobId / pipelineId / projectId and carries none. */
    id: z.string().optional(),
    kind: z.string(),
    evaluationId: z.string().nullable().optional(),
    checkSuiteId: z.union([z.string(), z.number()]).nullable().optional(),
    name: z.string().optional(),
    /** GitLab: job / pipeline / project the check item belongs to (the backend re-verifies them against the MR). */
    jobId: z.number().int().positive().optional(),
    pipelineId: z.number().int().positive().optional(),
    projectId: z.number().int().positive().optional(),
    requestId: z.uuid().optional(),
    expectedPullRequestNodeId: z.string().min(1).max(500).optional(),
    expectedPullRequestRestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedConnectionId: nonEmptyString.optional(),
    expectedConnectionRevision: z.number().int().nonnegative().optional(),
    verifiedPriorRerun: z.boolean().optional(),
    expectedHeadSha: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/i)
      .optional(),
    expectedBaseSha: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/i)
      .optional(),
  }),
});
export type RerunCheck = z.infer<typeof rerunCheckSchema>;

export const wsTerminalInputSchema = z.object({
  type: z.literal("terminal:input"),
  replyToSeq: z.number().int().positive().optional(),
  sessionId: nonEmptyString,
  data: z.string(),
  /**
   * Workspace whose UI the viewer typed in. Only ever a HINT — the runtime
   * validates it against the session before crediting the workspace with
   * work, so a crafted value can at worst be ignored. Needed because an
   * attached task's Primary tab is presented in the task workspace while its
   * session id still names the source workspace.
   */
  originWorkspaceId: z.string().optional(),
  /**
   * Present when `data` is a click the viewer synthesised (a tap): the pointer
   * motion to deliver first, empty when the app does not track motion. The
   * runtime sequences focus, arrival and click at the PTY.
   */
  pointerArrival: z.string().max(256).optional(),
});
export type WsTerminalInput = z.infer<typeof wsTerminalInputSchema>;

export const wsTerminalSubmitSchema = z.object({
  type: z.literal("terminal:submit"),
  sessionId: nonEmptyString,
  text: z.string(),
  originWorkspaceId: z.string().optional(),
});
export type WsTerminalSubmit = z.infer<typeof wsTerminalSubmitSchema>;

export const wsTerminalResizeSchema = terminalResizeSchema.extend({
  type: z.literal("terminal:resize"),
  sessionId: nonEmptyString,
});
export type WsTerminalResize = z.infer<typeof wsTerminalResizeSchema>;

// The complete set of terminal sessions a remote client currently renders.
// Resending the same set is idempotent; an empty set means "render nothing".
// Bounded generously here; the server applies its own runtime cap as well.
export const wsTerminalSubscribeSchema = z.object({
  type: z.literal("terminal:subscribe"),
  sessionIds: z.array(nonEmptyString).max(256),
  // Ids of `sessionIds` to replay again even though this socket already streams
  // them — the client lost its proof of having rendered them. Ignored for an id
  // the same message does not subscribe.
  replay: z.array(nonEmptyString).max(256).optional(),
  // Present (even empty) when the client can append a delta replay: what it already shows, per id.
  // A malformed value only loses the savings, never the subscription.
  have: z
    .array(
      z.object({
        sessionId: nonEmptyString,
        epoch: z.string().min(1).max(64),
        seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      }),
    )
    .max(256)
    .optional()
    .catch([]),
});
export type WsTerminalSubscribe = z.infer<typeof wsTerminalSubscribeSchema>;

// Page-side timing of one connection's first parsed replay. Durations and sizes only.
const timingMs = z.number().int().min(0).max(86_400_000);
export const wsClientTerminalTimingSchema = z.object({
  type: z.literal("client:terminal-timing"),
  reconnect: z.boolean(),
  delta: z.boolean(),
  chars: z.number().int().min(0).max(10_000_000),
  pageMs: timingMs,
  openMs: timingMs,
  subscribeMs: timingMs.optional(),
  replayMs: timingMs,
  parsedMs: timingMs,
});

// The complete set of slim-core DETAIL resources a remote client currently
// renders (git panes, docker pane, provider inbox/review panes across every
// visible grid cell). Analogous to terminal:subscribe: the client sends the
// whole set, the server pushes resource:invalidate for changed/new ones.
export const wsResourceInterestSchema = z.object({
  type: z.literal("resource:interest"),
  resources: z.array(nonEmptyString).max(256),
});
export type WsResourceInterest = z.infer<typeof wsResourceInterestSchema>;

// Per-pane Git checkout interest. Unlike resource:interest (which identifies
// only a workspace for remote detail invalidation), this carries the selected
// repository root and is owned by the server socket that sent it.
export const wsGitInterestSchema = z.object({
  type: z.literal("git:interest"),
  viewId: nonEmptyString.max(200),
  workspaceId: nonEmptyString.max(512),
  rootPath: z.string().max(4096).default(""),
  scope: z.enum(["summary", "detail"]).default("detail"),
  active: z.boolean(),
  generation: z.number().int().nonnegative(),
});
export type WsGitInterest = z.infer<typeof wsGitInterestSchema>;

// Client → server over the WS socket: keystrokes/resizes for a docker exec
// shell session. Mirrors wsTerminalInputSchema/wsTerminalResizeSchema above —
// a docker shell is a PTY-like stream just like a regular terminal, and
// write/resize are per-keystroke frequent, so they ride the socket instead of
// an HTTP POST per keystroke. `data`/cols/rows caps match the existing IPC-side
// dockerShellWriteSchema/dockerShellResizeSchema above.
export const wsDockerShellWriteSchema = z.object({
  type: z.literal("docker:shell:write"),
  sessionId: nonEmptyString,
  data: z.string().max(1024 * 1024),
});
export type WsDockerShellWrite = z.infer<typeof wsDockerShellWriteSchema>;

export const wsDockerShellResizeSchema = z.object({
  type: z.literal("docker:shell:resize"),
  sessionId: nonEmptyString,
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
});
export type WsDockerShellResize = z.infer<typeof wsDockerShellResizeSchema>;

export const fileSearchSchema = z.object({
  rootPath: z.string().min(1),
  session: z.string().min(1).max(80),
  action: z.enum(["start", "next", "cancel"]),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  query: z.string().max(512).default(""),
  recent: z.array(z.string().max(4096)).max(20).default([]),
});
export type FileSearch = z.input<typeof fileSearchSchema>;

export const fileContentSearchSchema = z.object({
  rootPath: z.string().min(1),
  query: z.string().min(1).max(512),
  regex: z.boolean().default(false),
  caseSensitive: z.boolean().default(false),
  glob: z.string().max(256).default(""),
});
export type FileContentSearch = z.input<typeof fileContentSearchSchema>;

export const fileListSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string(),
});
export type FileList = z.infer<typeof fileListSchema>;

export const fileReadSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
});
export type FileRead = z.infer<typeof fileReadSchema>;

export const filePreviewSchema = fileReadSchema.extend({ quickView: z.boolean().optional() });

export const fileWriteSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  content: z.string(),
  expectedMtimeMs: z.number().finite().optional(),
});
export type FileWrite = z.infer<typeof fileWriteSchema>;

export const fileCreateSchema = z.object({
  rootPath: z.string().min(1),
  parentPath: z.string(),
  name: z.string().min(1),
});
export type FileCreate = z.infer<typeof fileCreateSchema>;

export const fileRenameSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  newName: z.string().min(1),
});
export type FileRename = z.infer<typeof fileRenameSchema>;

export const fileDeleteSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
});
export type FileDelete = z.infer<typeof fileDeleteSchema>;

export const fileGitIgnoreSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  isDirectory: z.boolean().optional(),
});
export type FileGitIgnore = z.infer<typeof fileGitIgnoreSchema>;

export const fileMoveSchema = z.object({
  rootPath: z.string().min(1),
  fromPath: z.string().min(1),
  toPath: z.string().min(1),
});
export type FileMove = z.infer<typeof fileMoveSchema>;

export const fileGitStatusSchema = z.object({
  rootPath: z.string().min(1),
  includeIgnored: z.boolean().optional(),
});
export type FileGitStatus = z.infer<typeof fileGitStatusSchema>;

export const fileGitRefsSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().optional(),
});
export type FileGitRefs = z.infer<typeof fileGitRefsSchema>;

export const fileGitDiffSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  source: z.enum(["head", "staged", "commit", "branch", "tag", "range"]).default("head"),
  revisionRef: z.string().optional(),
  baseRef: z.string().optional(),
  targetRef: z.string().optional(),
  basePath: z.string().min(1).optional(),
});
export type FileGitDiff = z.infer<typeof fileGitDiffSchema>;

export const fileCommitFilesSchema = z.object({
  rootPath: z.string().min(1),
  hash: z.string().min(1),
});
export type FileCommitFiles = z.infer<typeof fileCommitFilesSchema>;

export const fileCommitDiffSchema = z.object({
  rootPath: z.string().min(1),
  relativePath: z.string().min(1),
  hash: z.string().min(1),
});
export type FileCommitDiff = z.infer<typeof fileCommitDiffSchema>;

const sshAuthSchema = z
  .object({
    methods: z.array(z.enum(["password", "publickey", "keyboard-interactive", "agent"])).min(1),
    keyRef: z.string().optional(),
    certRef: z.string().optional(),
    passwordRef: z.string().optional(),
    passphraseRef: z.string().optional(),
    agent: z.enum(["auto", "socket", "pageant", "pipe", "off"]).nullable().optional(),
  })
  .passthrough();

const sshWslSchema = z
  .object({
    distro: z.string().trim().min(1).nullable().optional(),
    user: z
      .string()
      .trim()
      .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/)
      .nullable()
      .optional(),
    exec: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.startsWith("-") && !/[\0\r\n]/.test(value))
      .optional(),
    importFromWsl: z.boolean().optional(),
  })
  .passthrough();

const sshAdvancedSchema = z
  .object({
    keepaliveIntervalMs: z.number().int().min(0).nullable().optional(),
    keepaliveCountMax: z.number().int().min(0).nullable().optional(),
    compression: z.boolean().nullable().optional(),
    agentForward: z.boolean().optional(),
    env: z.record(z.string(), z.string()).nullable().optional(),
    command: z.string().nullable().optional(),
    sshPath: z.string().nullable().optional(),
    useSystemSsh: z.boolean().optional(),
    launchVia: sshLaunchViaSchema.optional(),
    portOverride: z.boolean().optional(),
    wsl: sshWslSchema.nullable().optional(),
  })
  .passthrough();

export const sshHostCreateSchema = z.object({
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().optional(),
  auth: sshAuthSchema.optional(),
  jump: z.array(z.string()).optional(),
  hostKeyPolicy: z.enum(["strict", "warn", "accept-new"]).optional(),
  advanced: sshAdvancedSchema.optional(),
  tags: z.array(z.string()).optional(),
});
export type SshHostCreate = z.infer<typeof sshHostCreateSchema>;

export const sshTestStartSchema = z.object({
  profileId: nonEmptyString,
  draft: sshHostCreateSchema.extend({ name: z.string().optional() }),
});
export type SshTestStart = z.infer<typeof sshTestStartSchema>;

export const sshTestStopSchema = z.object({ sessionId: nonEmptyString });
export type SshTestStop = z.infer<typeof sshTestStopSchema>;

const sshHostPatchSchema = z
  .object({
    name: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    username: z.string().nullable().optional(),
    auth: sshAuthSchema.partial().optional(),
    jump: z.array(z.string()).optional(),
    hostKeyPolicy: z.enum(["strict", "warn", "accept-new"]).nullable().optional(),
    advanced: sshAdvancedSchema.partial().nullable().optional(),
    tags: z.array(z.string()).optional(),
  })
  .passthrough();

export const sshHostUpdateSchema = z.object({
  id: z.string().min(1),
  patch: sshHostPatchSchema,
});
export type SshHostUpdate = z.infer<typeof sshHostUpdateSchema>;

export const sshHostDeleteSchema = z.object({ id: z.string() });
export type SshHostDelete = z.infer<typeof sshHostDeleteSchema>;

export const sshKeyImportSchema = z.object({
  label: z.string(),
  privateKey: z.string().min(1),
  passphrase: z.string().optional(),
});
export type SshKeyImport = z.infer<typeof sshKeyImportSchema>;
export const sshKeyRenameSchema = z.object({
  id: nonEmptyString,
  label: z.string().min(1).max(60),
});
export type SshKeyRename = z.infer<typeof sshKeyRenameSchema>;
export const sshKeyTransferStartSchema = z
  .object({
    profileId: nonEmptyString,
    hostId: nonEmptyString.optional(),
    draft: sshHostCreateSchema.extend({ name: z.string().optional() }).optional(),
    keyId: nonEmptyString,
  })
  .refine((value) => Boolean(value.hostId) !== Boolean(value.draft), {
    message: "Provide exactly one saved host ID or host draft.",
    path: ["hostId"],
  });
export type SshKeyTransferStart = z.infer<typeof sshKeyTransferStartSchema>;
export const sshKeyTransferStopSchema = z.object({ operationId: nonEmptyString });
export type SshKeyTransferStop = z.infer<typeof sshKeyTransferStopSchema>;
export const sshKeyGenerateSchema = z.object({
  kind: z.enum(["ed25519", "ecdsa", "rsa"]),
  bits: z.number().int().optional(),
  comment: z.string().default(""),
  passphrase: z.string().optional(),
});
export type SshKeyGenerate = z.infer<typeof sshKeyGenerateSchema>;

export const sshKeyDeleteSchema = z.object({ id: z.string().min(1) });
export const sshCertDeleteSchema = z.object({ id: z.string().min(1) });

export const sshCertImportSchema = z.object({
  keyId: z.string(),
  certificate: z.string().min(1),
});
export type SshCertImport = z.infer<typeof sshCertImportSchema>;

export const sshAuthAnswerSchema = z.object({
  sessionId: z.string(),
  answers: z.array(z.string()),
  // Generation token echoed from the prompt so a stale dialog's answer is not
  // applied to a newer connection that reused the sessionId. Mandatory: every
  // prompt carries a promptId, so a request without one can only be a stale or
  // spoofed client trying to hit the current prompt by sessionId alone.
  promptId: z.string(),
});
export type SshAuthAnswer = z.infer<typeof sshAuthAnswerSchema>;

export const sshAcceptHostKeySchema = z.object({
  sessionId: z.string(),
  mode: z.enum(["once", "permanent"]),
  // Mandatory generation token — see sshAuthAnswerSchema. Accepting a host key
  // for a superseded generation could pin a different server's key to the new
  // connection, so a request without a promptId is rejected at the boundary.
  promptId: z.string(),
});
export type SshAcceptHostKey = z.infer<typeof sshAcceptHostKeySchema>;

export const sshAuthCancelSchema = z.object({
  sessionId: z.string(),
  // Mandatory generation token — see sshAuthAnswerSchema. Cancelling by
  // sessionId alone would let a stale/spoofed client dismiss the CURRENT
  // prompt of a newer connection that reused the id, so the token is required
  // at the boundary and re-checked unconditionally in the manager.
  promptId: z.string(),
});
export type SshAuthCancel = z.infer<typeof sshAuthCancelSchema>;

export const sshRejectHostKeySchema = z.object({
  sessionId: z.string(),
  // Mandatory generation token — see sshAcceptHostKeySchema. Rejecting the
  // wrong generation would abort a newer connection's host-key decision, so a
  // request without a promptId is rejected at the boundary.
  promptId: z.string(),
});
export type SshRejectHostKey = z.infer<typeof sshRejectHostKeySchema>;

// ---- SSH file transfer ----
//
// Every request names the SSH tab (or SFTP browser tab) of a workspace; the runtime resolves the connection from it
// and applies the caller's access policy. Remote paths are absolute POSIX paths; local paths are absolute native paths.

const sshFileRemotePath = z.string().min(1).max(4096);
const sshFileLocalPath = z.string().min(1).max(4096);
const sshFileConflictSchema = z.enum(["fail", "overwrite", "skip"]);

const sshFileTargetShape = { workspaceId: nonEmptyString, panelId: nonEmptyString };

export const sshFileRealpathSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath.optional() }).strict();
export type SshFileRealpath = z.infer<typeof sshFileRealpathSchema>;

export const sshFileListSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath.optional() }).strict();
export type SshFileList = z.infer<typeof sshFileListSchema>;

export const sshFilePreviewSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath }).strict();
export type SshFilePreviewRequest = z.infer<typeof sshFilePreviewSchema>;

export const sshFileSaveTextSchema = sshFilePreviewSchema.extend({
  text: z.string().max(SSH_FILE_TEXT_MAX_BYTES),
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
export type SshFileSaveText = z.infer<typeof sshFileSaveTextSchema>;

export const sshFileMkdirSchema = z.object({ ...sshFileTargetShape, path: sshFileRemotePath }).strict();
export type SshFileMkdir = z.infer<typeof sshFileMkdirSchema>;

export const sshFilePasteImageSchema = z.object({ ...sshFileTargetShape, localPath: sshFileLocalPath }).strict();
export type SshFilePasteImage = z.infer<typeof sshFilePasteImageSchema>;

export const sshFileRenameSchema = z
  .object({ ...sshFileTargetShape, from: sshFileRemotePath, to: sshFileRemotePath })
  .strict();
export type SshFileRename = z.infer<typeof sshFileRenameSchema>;

export const sshFileDeleteSchema = z
  .object({
    ...sshFileTargetShape,
    paths: z.array(sshFileRemotePath).min(1).max(1000),
    recursive: z.boolean().optional(),
  })
  .strict();
export type SshFileDelete = z.infer<typeof sshFileDeleteSchema>;

export const sshFileUploadSchema = z
  .object({
    ...sshFileTargetShape,
    localPaths: z.array(sshFileLocalPath).min(1).max(1000),
    remoteDir: sshFileRemotePath,
    conflict: sshFileConflictSchema.default("fail"),
  })
  .strict();
export type SshFileUpload = z.input<typeof sshFileUploadSchema>;

export const sshFileDownloadSchema = z
  .object({
    ...sshFileTargetShape,
    remotePaths: z.array(sshFileRemotePath).min(1).max(1000),
    localDir: sshFileLocalPath,
    conflict: sshFileConflictSchema.default("fail"),
  })
  .strict();
export type SshFileDownload = z.input<typeof sshFileDownloadSchema>;

export const commanderSftpCopySchema = z
  .object({
    ...sshFileTargetShape,
    direction: z.enum(["upload", "download"]),
    localRoot: sshFileLocalPath,
    localDirectory: z.string().max(4096),
    remoteDirectory: sshFileRemotePath,
    names: z.array(z.string().min(1).max(4096)).min(1).max(1000),
    conflict: sshFileConflictSchema.default("fail"),
  })
  .strict();
export type CommanderSftpCopy = z.input<typeof commanderSftpCopySchema>;

export const sshFileTransferCancelSchema = z.object({ transferId: nonEmptyString }).strict();
export type SshFileTransferCancel = z.infer<typeof sshFileTransferCancelSchema>;

/** `dialog:browse-paths` — desktop-only native picker for upload sources. */
export const browsePathsSchema = z
  .object({
    title: z.string().max(200).optional(),
    defaultPath: z.string().max(4096).optional(),
    files: z.boolean().optional(),
    directories: z.boolean().optional(),
  })
  .strict();
export type BrowsePaths = z.infer<typeof browsePathsSchema>;

export const sshConfigImportSchema = z.object({
  path: z.string().optional(),
  hostIds: z.array(z.string()).optional(),
});
export type SshConfigImport = z.infer<typeof sshConfigImportSchema>;

export const sshKnownHostsImportSchema = z.object({
  path: z.string().optional(),
});
export type SshKnownHostsImport = z.infer<typeof sshKnownHostsImportSchema>;

// ------- Workspace grid schemas -------

const workspaceGridLayoutSchema = z.enum(["cols", "rows", "top-split", "left-split", "grid"]);

export const workspaceGridEnableSchema = z.object({
  layout: workspaceGridLayoutSchema,
  workspaceIds: z.array(z.string().nullable()).optional(),
});
export type WorkspaceGridEnable = z.infer<typeof workspaceGridEnableSchema>;

export const workspaceGridSetLayoutSchema = z.object({
  layout: workspaceGridLayoutSchema,
});
export type WorkspaceGridSetLayout = z.infer<typeof workspaceGridSetLayoutSchema>;

export const workspaceGridSetCellSchema = z.object({
  cellIndex: z.number().int().min(0).max(3),
  workspaceId: z.string().nullable(),
});
export type WorkspaceGridSetCell = z.infer<typeof workspaceGridSetCellSchema>;

export const workspaceGridSwapCellsSchema = z.object({
  a: z.number().int().min(0).max(3),
  b: z.number().int().min(0).max(3),
});
export type WorkspaceGridSwapCells = z.infer<typeof workspaceGridSwapCellsSchema>;
export const attachmentWorkspaceSchema = z.object({ workspaceId: workspaceIdSchema });
export const attachmentWorkspaceDeleteSchema = attachmentWorkspaceSchema.extend({
  transferId: z.string().uuid(),
  name: z.string().min(1),
});

// ----------------------------------------

/**
 * The grants the pairing dialog may hand out.
 *
 * A closed enum, not `z.string()`: these values become the device's `capabilities`, and the
 * desktop's COMMAND_POLICY table decides which one each command type requires. A free-form string
 * here could only ever be a grant that matches nothing — which reads on screen as "this device may
 * do X" while denying every X (review 2 §P0.3). It is duplicated from `MobileCapability` in
 * shared/types/state.ts rather than derived, because zod needs a value and that is a type; the two
 * are pinned together by `ipc-schemas.test.ts`.
 */
export const mobileCapabilitySchema = z.enum([
  "notifications",
  "status.read",
  "task.control",
  "task.destructive",
  "review.start",
  "remote.request",
  "remote.webSession",
]);

/** `mobile:pairing:create` payload (plan §5.2/§10.5) — the allowlist/capabilities the user picks in the "Pair device" dialog. */
export const mobileCreatePairingInvitationSchema = z.object({
  profileAllowlist: z.array(nonEmptyString).min(1),
  capabilities: z.array(mobileCapabilitySchema).min(1),
});
export type MobileCreatePairingInvitation = z.infer<typeof mobileCreatePairingInvitationSchema>;

/** `mobile:device:rename` payload — desktop-local display label only. */
export const mobileRenameDeviceSchema = z.object({
  deviceId: nonEmptyString,
  label: z.string().min(1).max(60),
});
export type MobileRenameDevice = z.infer<typeof mobileRenameDeviceSchema>;

/**
 * `mobile:device:reject` payload (review 3 §P0.1).
 *
 * The reason is a closed enum, not free text: it is written to the durable audit log and shown to a
 * human during an incident, so a renderer must not be able to put arbitrary strings there.
 */
export const mobileRejectDeviceSchema = z.object({
  deviceId: nonEmptyString,
  reason: z.enum(["sas-mismatch", "dialog-dismissed", "key-proof-failed", "grant-mismatch", "timeout"]),
});
export type MobileRejectDevice = z.infer<typeof mobileRejectDeviceSchema>;

/** `mobile:device:update-allowlist` payload (plan §10.5 "update device capabilities/profile allowlist"). */
export const mobileUpdateDeviceAllowlistSchema = z.object({
  deviceId: nonEmptyString,
  capabilities: z.array(mobileCapabilitySchema).optional(),
  profileAllowlist: z.array(nonEmptyString).optional(),
  excludedProfileIds: z.array(nonEmptyString).optional(),
});
export type MobileUpdateDeviceAllowlist = z.infer<typeof mobileUpdateDeviceAllowlistSchema>;

/** Desktop-only, reversible gate for a paired phone's remote UI access. */
export const mobileSetRemoteUiPausedSchema = z.object({
  deviceId: nonEmptyString,
  paused: z.boolean(),
});
export type MobileSetRemoteUiPaused = z.infer<typeof mobileSetRemoteUiPausedSchema>;

/** `mobile:audit-log:query` payload — mirrors azureAuditLogQuerySchema's shape, scoped to MobileAuditLogFilters' fields. */
export const mobileAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  deviceId: z.string().optional(),
  action: z.string().optional(),
  status: z.enum(["success", "failure"]).optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type MobileAuditLogQuery = z.infer<typeof mobileAuditLogQuerySchema>;

// ----------------------------------------

/**
 * Body of the unauthenticated `POST /api/mobile/session/bootstrap` route
 * (remote-server.ts, plan §9.2/§10.6). The ticket IS the auth — no session
 * cookie or master token is required to call this route — so both fields
 * are validated as plain non-empty strings; the actual device/pair/profile
 * identity is read from the consumed ticket record, never trusted from here.
 */
export const mobileSessionBootstrapSchema = z.object({
  ticketId: nonEmptyString,
  secret: nonEmptyString,
});
export const mobileAttachmentEnvelopeSchema = z.object({
  version: z.literal(1),
  requestId: z.string().uuid(),
  pairId: z.string().min(1).max(256),
  sourceDeviceId: z.string().min(1).max(256),
  targetDeviceId: z.string().min(1).max(256),
  sessionKeyVersion: z.number().int().positive(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  nonce: z.string().min(16).max(32),
  ciphertext: z
    .string()
    .min(22)
    .max(8 * 1024 * 1024),
});
const attachmentOperationTimes = {
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
};
const attachmentWorkspacePayload = { workspaceId: workspaceIdSchema };
const attachmentTransferPayload = { ...attachmentWorkspacePayload, transferId: z.string().uuid() };
const attachmentB64Url = z
  .string()
  .min(1)
  .max(1024 * 1024 * 2)
  .regex(/^[A-Za-z0-9_-]+={0,2}$/);
export const mobileAttachmentOperationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("attachment.begin"),
      payload: z
        .object({
          ...attachmentWorkspacePayload,
          name: z.string().min(1).max(180),
          size: z
            .number()
            .int()
            .min(0)
            .max(25 * 1024 * 1024),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          idempotencyKey: z.string().min(1).max(256).optional(),
        })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.chunk"),
      payload: z
        .object({ ...attachmentTransferPayload, offset: z.number().int().nonnegative(), data: attachmentB64Url })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.status"),
      payload: z.object(attachmentTransferPayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.finish"),
      payload: z
        .object({
          ...attachmentTransferPayload,
          sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.cancel"),
      payload: z.object(attachmentTransferPayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.list"),
      payload: z.object(attachmentWorkspacePayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.delete"),
      payload: z
        .object({ ...attachmentWorkspacePayload, transferId: z.string().uuid(), name: z.string().min(1) })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
]);
export type MobileSessionBootstrap = z.infer<typeof mobileSessionBootstrapSchema>;

// ----------------------------------------
//
// ACCOUNT (plan §8.2, and the passwordless revision's §8 Fáze 3). Every one of these is
// DESKTOP-ONLY, including for the remote web renderer: `remote-server.ts` routes none of them and
// `src/transport.test.ts` lists them in `KNOWN_DESKTOP_ONLY_METHODS`. Signing in, paying and revoking
// are acts that belong at the machine whose consequences they land on.
//
// THERE IS NO PASSWORD FIELD ANY MORE, anywhere in this stack. What replaced it is an address and,
// for the manual fallback, the text of a sign-in link — and the link is the one payload here that
// carries a live credential, which is why it has its own schema, its own bound, and an explicit
// redaction test in `logger-redaction.test.ts`.
//
// NOTHING LOGS AN IPC PAYLOAD. `withOperationPromise` carries an `opId` and no arguments, and
// `validateIpc` names the CHANNEL rather than echoing what failed to parse — which matters most
// exactly here, because a link that failed validation is still a link (plan §8, Fáze 3: "Auth IPC
// nesmí logovat celý payload, ani když Zod validace selže").

const accountEmail = z.string().min(3).max(320);

export const accountEmailSchema = z.object({ email: accountEmail });
export type AccountEmail = z.infer<typeof accountEmailSchema>;

/**
 * `account:sign-in:start` — one address, one pinned purpose, and the operand of the one purpose that
 * has one.
 *
 * THE PURPOSE IS AN ENUM AND NOT FREE TEXT: it decides what happens once an identity is proved, and
 * the renderer names which of a closed set it wants rather than describing an action.
 */
export const accountSignInStartSchema = z
  .object({
    email: accountEmail,
    purpose: z.enum([
      "enrol",
      "enrol-with-trial",
      // The TRIAL ALONE, on a machine that is already registered — the resume of a half-finished
      // onboarding (follow-up F06). It is a purpose rather than a flag because it decides what
      // happens after the identity is proved, exactly like the others.
      "trial",
      "recover-uid",
      "reauth",
      "checkout",
      "portal",
      "change-email",
      "delete-account",
      "signout-installation",
      // A revocation whose local recent-auth window had already lapsed (plan §7/C2). Carries the
      // packed revoke target the same way `checkout` carries an offer id — see `account-manager.ts`'s
      // `decodeRevokeTarget` and `SettingsAccountTab.vue`'s `revokeOrReauth`.
      "revoke-device",
    ]),
    offerId: z.string().min(1).max(128).optional(),
    confirmationPhrase: z.string().max(64).optional(),
    // STRICT, so a field this channel does not have is a refusal rather than a silently dropped one.
    // Zod's default is to strip, which would let two builds of the renderer disagree about what a
    // request said while both were accepted.
  })
  .strict();
export type AccountSignInStart = z.infer<typeof accountSignInStartSchema>;

const bootstrapErrorOutputSchema = z
  .object({
    stage: z.enum(["fetch", "verify", "persist"]),
    category: z.enum([
      "dns",
      "timeout",
      "connection-refused",
      "connection-reset",
      "tls",
      "http",
      "redirect",
      "invalid-response",
      "verification",
      "not-configured",
      "storage",
      "network",
      "cancelled",
    ]),
    code: z.string().max(64).optional(),
    status: z.number().int().min(100).max(599).optional(),
    url: z.string().max(2048).optional(),
    retryAfterMs: z.number().finite().min(0).max(3_600_000).optional(),
    refusal: z
      .enum([
        "unsupported-version",
        "unknown-key",
        "bad-signature",
        "wrong-environment",
        "epoch-not-newer",
        "not-yet-valid",
        "insecure-endpoint",
        "malformed",
        "not-configured",
      ])
      .optional(),
    message: z.string().min(1).max(500),
  })
  .strict();

export const onlineBootstrapStateOutputSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("idle") }).strict(),
  z
    .object({
      phase: z.literal("downloading"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
    })
    .strict(),
  z
    .object({
      phase: z.literal("failed"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
      error: bootstrapErrorOutputSchema,
      retryAt: z.number().finite().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      phase: z.literal("cache-warning"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
      error: bootstrapErrorOutputSchema,
      retryAt: z.number().finite().nonnegative().optional(),
    })
    .strict(),
]);

/**
 * Validates the new dynamic bootstrap substate while preserving the account DTO's existing fields.
 * If a future or malformed bootstrap field is present, omit that field so the rest of Account stays
 * usable; never forward unchecked server or network text to a renderer.
 */
export function sanitizeAccountUiStateOutput(value: unknown): AccountUiState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid account state output");
  }
  const state = value as Record<string, unknown>;
  if (state.onlineBootstrap === undefined) return state as unknown as AccountUiState;
  const onlineBootstrap = onlineBootstrapStateOutputSchema.safeParse(state.onlineBootstrap);
  if (onlineBootstrap.success) return { ...state, onlineBootstrap: onlineBootstrap.data } as unknown as AccountUiState;
  const { onlineBootstrap: _invalidBootstrapState, ...safeState } = state;
  return safeState as unknown as AccountUiState;
}

/**
 * `account:sign-in:link` — the whole link, pasted out of a mail client.
 *
 * The ONE payload in this file that carries a live credential. It is bounded before anything parses
 * it, it reaches exactly one backend method, and it is never broadcast, stored or logged. The parser
 * that reads it (`authlink-config.ts`) never fetches the URL it was given.
 */
export const accountSignInLinkSchema = z.object({ link: z.string().min(1).max(4096) }).strict();
export type AccountSignInLink = z.infer<typeof accountSignInLinkSchema>;

/**
 * `account:enrol` — `recover-uid` is the same-key re-enrolment after a lost installation token.
 *
 * The value is spelled EXACTLY as the generated server contract spells it. It used to be `recover`
 * all the way down this stack, and the server's `InstallationRegistrationRequestSchema` accepts only
 * `register` or `recover-uid` — so the one path that exists for a desktop that lost its refresh token
 * was refused as a malformed request against a correct backend.
 */
export const accountEnrolSchema = z.object({
  mode: z.enum(["register", "recover-uid"]).default("register"),
  /**
   * Pair ids this desktop already knows about, as LOCATOR HINTS only.
   *
   * The server re-reads each pair's `publicMeta` and accepts one only when its recorded desktop uid
   * is the challenge's own; a client-supplied id is never authority. Bounded, because an unbounded
   * hint list is an unbounded read somebody else pays for.
   */
  pairHints: z.array(nonEmptyString).max(32).optional(),
});
export type AccountEnrol = z.infer<typeof accountEnrolSchema>;

/** `account:recovery-refused:dismiss` — what the owner chose after a restore was refused. */
export const accountRecoveryAnswerSchema = z.object({ answer: z.enum(["register", "back"]) }).strict();
export type AccountRecoveryAnswer = z.infer<typeof accountRecoveryAnswerSchema>;

/** `account:checkout` — an opaque catalog offer id, never a provider price. */
export const accountCheckoutSchema = z.object({ offerId: nonEmptyString });
export type AccountCheckout = z.infer<typeof accountCheckoutSchema>;

/** `account:checkout:copy` — identifies which offer to copy; the URL never crosses IPC. */
export const accountCheckoutCopySchema = z.object({ offerId: nonEmptyString });

export const accountRevokeSchema = z.object({
  kind: z.enum(["installation", "mobile-device", "pair", "account-wide"]),
  targetId: nonEmptyString.optional(),
});
export type AccountRevoke = z.infer<typeof accountRevokeSchema>;

export const accountNoticeAckSchema = z.object({ noticeId: nonEmptyString });
export type AccountNoticeAck = z.infer<typeof accountNoticeAckSchema>;

/**
 * `account:sign-out` — `disconnect` is the deliberate second act.
 *
 * Sign-out is an online revocation: while this machine still has pairings or a live relay session
 * the UI offers "cancel" or "disconnect this installation", and only the second one proceeds. A
 * boolean the renderer must set explicitly is what stops a stray click disconnecting somebody's
 * phones.
 */
export const accountSignOutSchema = z.object({ disconnect: z.boolean() });
export type AccountSignOut = z.infer<typeof accountSignOutSchema>;

/**
 * `account:diagnostics:submit` / `account:diagnostics:export` — the note, and nothing else.
 *
 * The REPORT is not a payload: it is assembled in the main process from this installation's own
 * bounded log. A renderer that could hand over the entries would be a renderer that could put
 * anything in a document destined for the control plane, which is the opposite of what a redacted,
 * closed-vocabulary log is for. The note is the one thing the user actually wrote, bounded to the
 * same length the server keeps.
 */
export const accountDiagnosticsSchema = z.object({ note: z.string().max(500).optional() });
export type AccountDiagnostics = z.infer<typeof accountDiagnosticsSchema>;

/** `account:delete` — the phrase is compared server-side; nothing here is a confirmation on its own. */
export const accountDeleteSchema = z.object({ confirmationPhrase: z.string().min(1).max(64) });
export type AccountDelete = z.infer<typeof accountDeleteSchema>;

export const remoteClientTargetActivateSchema = z
  .object({
    profileId: z.string().min(1),
    workspaceId: z.string().min(1),
  })
  .strict();
export type RemoteClientTargetActivate = z.infer<typeof remoteClientTargetActivateSchema>;

// ----------------------------------------

export function validateIpc<T extends z.ZodTypeAny>(schema: T, payload: unknown, channel: string): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`IPC validation failed on '${channel}': ${issues}`);
  }
  return result.data as z.infer<T>;
}
