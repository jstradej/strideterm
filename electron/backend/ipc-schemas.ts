import { z } from "zod";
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
export * from "./ipc-schemas-workspace.js";
export * from "./ipc-schemas-review.js";
export * from "./ipc-schemas-jira.js";
export * from "./ipc-schemas-integrations.js";
export * from "./ipc-schemas-gitlab.js";
export * from "./ipc-schemas-github.js";
export * from "./ipc-schemas-git.js";
export * from "./ipc-schemas-docker.js";
export * from "./ipc-schemas-tasks.js";
export * from "./ipc-schemas-remote.js";
export * from "./ipc-schemas-files.js";
export * from "./ipc-schemas-mobile.js";

// ----------------------------------------

export function validateIpc<T extends z.ZodTypeAny>(schema: T, payload: unknown, channel: string): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`IPC validation failed on '${channel}': ${issues}`);
  }
  return result.data as z.infer<T>;
}
