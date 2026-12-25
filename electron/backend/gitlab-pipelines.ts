import { isGitLabRequestError } from "./gitlab-api.js";
import type { GitLabProjectJobLogResult } from "../shared/gitlab-types.js";
import { GITLAB_JOB_LOG_DEFAULT_MAX_BYTES } from "../shared/gitlab-types.js";
import { matchesGitLabProjectFilters as matchesProjectFilters } from "../shared/gitlab-host.js";
import { JOB_LOG_DEADLINE_MS, type Raw } from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

export async function listProjectPipelineProjects(
  this: GitLabManager,
  input: { connectionId: string; search?: string },
  opts: { callerProfileId?: string } = {},
) {
  this.setAuditContext({ connectionId: input.connectionId, userInitiated: true });
  const { connection, token } = this.resolveGl(input.connectionId);
  this.assertCallerProfile(connection, opts.callerProfileId);
  const page = await this.gl.listProjects(connection, token, { search: input.search?.trim() || undefined });
  const projects = (page.items as Raw[])
    .filter((project) => project.archived !== true)
    .filter((project) => matchesProjectFilters(String(project.path_with_namespace || ""), connection.projectFilters))
    .map((project) => {
      const permissions = project.permissions || {};
      const access = Math.max(
        Number(permissions.project_access?.access_level || 0),
        Number(permissions.group_access?.access_level || 0),
      );
      return {
        id: Number(project.id),
        name: String(project.name || project.path || ""),
        fullName: String(project.path_with_namespace || ""),
        webUrl: String(project.web_url || ""),
        defaultBranch: String(project.default_branch || ""),
        canWrite: access >= 30,
      };
    })
    .filter((project) => Number.isSafeInteger(project.id) && project.id > 0 && project.fullName);
  return { projects, partial: page.partial };
}

export async function listProjectPipelines(
  this: GitLabManager,
  input: {
    connectionId: string;
    projectId: number;
    ref?: string;
    status?: string;
    updatedAfter?: string;
    updatedBefore?: string;
  },
  opts: { callerProfileId?: string } = {},
) {
  const { connection, token, project } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const page = await this.gl.listProjectPipelines(connection, token, input.projectId, {
    ref: input.ref,
    status: input.status,
    updatedAfter: input.updatedAfter,
    updatedBefore: input.updatedBefore,
  });
  return { project: { id: input.projectId, path: String(project.path_with_namespace || "") }, ...page };
}

export async function getProjectPipeline(
  this: GitLabManager,
  input: { connectionId: string; projectId: number; pipelineId: number },
  opts: { callerProfileId?: string } = {},
) {
  const { connection, token } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const [pipeline, jobs] = await Promise.all([
    this.gl.getPipeline(connection, token, input.projectId, input.pipelineId),
    this.gl.listPipelineJobs(connection, token, input.projectId, input.pipelineId, { maxPages: 2 }),
  ]);
  if (Number(pipeline.project_id) !== input.projectId || Number(pipeline.id) !== input.pipelineId) {
    throw new Error("GitLab returned a different pipeline than the selected pipeline.");
  }
  return { pipeline, jobs };
}

export async function listProjectPipelineRefs(
  this: GitLabManager,
  input: { connectionId: string; projectId: number },
  opts: { callerProfileId?: string } = {},
) {
  const { connection, token } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const [branches, tags] = await Promise.all([
    this.gl.listBranches(connection, token, input.projectId, { maxPages: 2 }),
    this.gl.listTags(connection, token, input.projectId, { maxPages: 2 }),
  ]);
  return {
    refs: [
      ...branches.items.map((row: Raw) => ({
        kind: "branch",
        name: String(row.name || ""),
        sha: String(row.commit?.id || ""),
      })),
      ...tags.items.map((row: Raw) => ({
        kind: "tag",
        name: String(row.name || ""),
        sha: String(row.commit?.id || ""),
      })),
    ].filter((ref) => ref.name && ref.sha),
    partial: branches.partial || tags.partial,
  };
}

export async function readProjectJobLog(
  this: GitLabManager,
  input: { connectionId: string; projectId: number; pipelineId: number; jobId: number; maxBytes?: number },
  opts: { callerProfileId?: string; signal?: AbortSignal } = {},
): Promise<GitLabProjectJobLogResult> {
  const { connection, token } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  const [pipeline, job] = await Promise.all([
    this.gl.getPipeline(connection, token, input.projectId, input.pipelineId),
    this.gl.getJob(connection, token, input.projectId, input.jobId),
  ]);
  if (
    Number(pipeline.project_id) !== input.projectId ||
    Number(pipeline.id) !== input.pipelineId ||
    Number(job.pipeline?.id) !== input.pipelineId
  ) {
    throw new Error("That job does not belong to the selected GitLab project pipeline.");
  }
  const trace = await this.gl.readJobTrace(connection, token, input.projectId, input.jobId, {
    maxBytes: input.maxBytes ?? GITLAB_JOB_LOG_DEFAULT_MAX_BYTES,
    signal: opts.signal,
    timeoutMs: JOB_LOG_DEADLINE_MS,
    partialOnTimeout: true,
  });
  return {
    text: trace.text,
    truncated: trace.truncated,
    totalBytes: trace.totalBytes,
    jobId: input.jobId,
    projectId: input.projectId,
    pipelineId: input.pipelineId,
    timedOut: trace.timedOut,
  };
}

export async function runProjectPipeline(
  this: GitLabManager,
  input: { connectionId: string; projectId: number; ref: string; refKind: "branch" | "tag"; expectedSha: string },
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectPipelines(project);
  const ref =
    input.refKind === "branch"
      ? await this.gl.getBranch(connection, token, input.projectId, input.ref)
      : await this.gl.getTag(connection, token, input.projectId, input.ref);
  if (String(ref.commit?.id || "").toLowerCase() !== input.expectedSha.toLowerCase())
    throw new Error("The selected branch or tag moved; refresh before starting a pipeline.");
  let opposite: Raw | null = null;
  try {
    opposite =
      input.refKind === "branch"
        ? await this.gl.getTag(connection, token, input.projectId, input.ref)
        : await this.gl.getBranch(connection, token, input.projectId, input.ref);
  } catch (error) {
    if (!isGitLabRequestError(error) || error.status !== 404) throw error;
  }
  if (opposite && String(opposite.commit?.id || "").toLowerCase() !== input.expectedSha.toLowerCase()) {
    throw new Error(
      "A branch and tag share this ref name but point to different commits; GitLab cannot select between them safely.",
    );
  }
  this.assertProjectPipelineScopeUnchanged(
    input.connectionId,
    connection,
    token,
    String(project.path_with_namespace || ""),
  );
  if (opts.assertCurrent) await opts.assertCurrent();
  let pipeline: Raw;
  try {
    pipeline = await this.gl.createProjectPipeline(connection, token, input.projectId, input.ref);
  } catch (error) {
    if (isGitLabRequestError(error) && ["server", "network"].includes(error.kind)) {
      throw new Error(
        "GitLab did not confirm this pipeline start. Inspect the project's pipelines before trying again.",
        { cause: error },
      );
    }
    throw error;
  }
  return { pipeline, confirmedSha: String(pipeline.sha || "").toLowerCase() === input.expectedSha.toLowerCase() };
}

export async function retryProjectPipeline(
  this: GitLabManager,
  input: { connectionId: string; projectId: number; pipelineId: number; expectedRef: string; expectedSha: string },
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectPipelines(project);
  const current = await this.gl.getPipeline(connection, token, input.projectId, input.pipelineId);
  if (Number(current.project_id) !== input.projectId || Number(current.id) !== input.pipelineId) {
    throw new Error("GitLab returned a different pipeline than the selected pipeline.");
  }
  if (String(current.ref || "") !== input.expectedRef)
    throw new Error("The pipeline ref changed; refresh before retrying.");
  if (String(current.sha || "").toLowerCase() !== input.expectedSha.toLowerCase())
    throw new Error("The pipeline commit changed; refresh before retrying.");
  if (!["failed", "canceled"].includes(String(current.status)))
    throw new Error("Only failed or canceled pipelines can be retried.");
  this.assertProjectPipelineScopeUnchanged(
    input.connectionId,
    connection,
    token,
    String(project.path_with_namespace || ""),
  );
  if (opts.assertCurrent) await opts.assertCurrent();
  let result: Raw;
  try {
    result = await this.gl.retryPipeline(connection, token, input.projectId, input.pipelineId);
  } catch (error) {
    if (isGitLabRequestError(error) && ["server", "network"].includes(error.kind)) {
      throw new Error(
        "GitLab did not confirm this pipeline retry. Inspect the project's pipelines before trying again.",
        { cause: error },
      );
    }
    throw error;
  }
  return { pipeline: result };
}

export async function cancelProjectPipeline(
  this: GitLabManager,
  input: { connectionId: string; projectId: number; pipelineId: number; expectedRef: string; expectedSha: string },
  opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
) {
  const { connection, token, project } = await this.resolveProjectPipelineScope(
    input.connectionId,
    input.projectId,
    opts.callerProfileId,
  );
  this.assertCanWriteProjectPipelines(project);
  const current = await this.gl.getPipeline(connection, token, input.projectId, input.pipelineId);
  if (Number(current.project_id) !== input.projectId || Number(current.id) !== input.pipelineId) {
    throw new Error("GitLab returned a different pipeline than the selected pipeline.");
  }
  if (String(current.ref || "") !== input.expectedRef)
    throw new Error("The pipeline ref changed; refresh before canceling.");
  if (String(current.sha || "").toLowerCase() !== input.expectedSha.toLowerCase())
    throw new Error("The pipeline commit changed; refresh before canceling.");
  if (
    !["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"].includes(
      String(current.status),
    )
  ) {
    throw new Error("That GitLab pipeline is no longer running.");
  }
  this.assertProjectPipelineScopeUnchanged(
    input.connectionId,
    connection,
    token,
    String(project.path_with_namespace || ""),
  );
  if (opts.assertCurrent) await opts.assertCurrent();
  let result: Raw;
  try {
    result = await this.gl.cancelPipeline(connection, token, input.projectId, input.pipelineId);
  } catch (error) {
    if (isGitLabRequestError(error) && ["server", "network"].includes(error.kind)) {
      throw new Error(
        "GitLab did not confirm this pipeline cancellation. Inspect the project's pipelines before trying again.",
        { cause: error },
      );
    }
    throw error;
  }
  return { pipeline: result };
}
