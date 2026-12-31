import { z } from "zod";
import { REVIEW_WORKSPACE_KINDS } from "../shared/review-providers.js";
import {
  nonEmptyString,
  TASK_BRIEF_MAX_CHARS,
  providerConfigSchema,
  workspaceIdSchema,
} from "./ipc-schemas-primitives.js";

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

export const taskWorkspaceActionSchema = z.object({
  workspaceId: nonEmptyString,
});
export type TaskWorkspaceAction = z.infer<typeof taskWorkspaceActionSchema>;

// `extra` is left out on purpose: it can carry `--mcp-config`, and the handler keeps
// whatever the task's stored config already holds.
export const taskUpdateSettingsSchema = z.object({
  workspaceId: nonEmptyString,
  workerProvider: providerConfigSchema.omit({ extra: true }).optional(),
  judgeProvider: providerConfigSchema.omit({ extra: true }).optional(),
  maxRounds: z.number().int().min(1).max(100).optional(),
});
// A phone changes the agent, model and effort. Permission policy stays with the host.
const mobileTaskProvider = providerConfigSchema.omit({ extra: true, skipPermissions: true }).strict().optional();
export const mobileTaskUpdateSettingsSchema = taskUpdateSettingsSchema
  .extend({
    workerProvider: mobileTaskProvider,
    judgeProvider: mobileTaskProvider,
  })
  .strict();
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
