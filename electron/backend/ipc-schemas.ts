import { z } from "zod";
import { REMOTE_CWD_MAX_LENGTH } from "../shared/ssh-remote-cwd.js";
import { normalizeSshTmuxName } from "../shared/ssh-tmux.js";
import { USAGE_INTERVAL_OPTIONS, USAGE_WARN_PERCENT_OPTIONS } from "../shared/agent-usage.js";
import { sshInlineSchema } from "./ipc-schemas-ssh.js";
import { nonEmptyString } from "./ipc-schemas-primitives.js";
import { quickFixJiraIssueRefSchema } from "./ipc-schemas-jira.js";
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
export * from "./ipc-schemas-primitives.js";
export * from "./ipc-schemas-ssh.js";
export * from "./ipc-schemas-jira.js";
export * from "./ipc-schemas-gitlab.js";
export * from "./ipc-schemas-github.js";
export * from "./ipc-schemas-review.js";
export * from "./ipc-schemas-git.js";
export * from "./ipc-schemas-docker.js";
export * from "./ipc-schemas-tasks.js";
export * from "./ipc-schemas-remote.js";
export * from "./ipc-schemas-files.js";
export * from "./ipc-schemas-mobile.js";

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
export type QuickFixCreate = z.infer<typeof quickFixCreateSchema>;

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

// ----------------------------------------

export function validateIpc<T extends z.ZodTypeAny>(schema: T, payload: unknown, channel: string): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`IPC validation failed on '${channel}': ${issues}`);
  }
  return result.data as z.infer<T>;
}
