import { createHash } from "node:crypto";
import { isGitLabRequestError } from "./gitlab-api.js";
import { ownedReviewWorkspaceId } from "./shared/base-manager.js";
import type { GitLabCheckItem, GitLabJobLogResult } from "../shared/gitlab-types.js";
import { GITLAB_JOB_LOG_DEFAULT_MAX_BYTES } from "../shared/gitlab-types.js";
import { gitLabReviewHistorySchema, type GitLabReviewHistoryRequest } from "../shared/gitlab-review-history.js";
import { readGitLabReviewHistory } from "./gitlab-review-history.js";
import { connectionGitAuthScopes } from "./shared/git-auth-utils.js";
import { buildCheckItems, buildPullRequestSummary, findWorkspaceForPullRequest } from "./gitlab-pr-summary.js";
import {
  diffFileFlags,
  diffRefsFromVersion,
  hasDiffRefs,
  parseUnifiedDiff,
  type GitLabApiDiffFile,
} from "./gitlab-anchor.js";
import { parseGitLabRemote, gitlabSupportsInlineRanges, normalizeGitLabChecksForAutomation } from "./gitlab-utils.js";
import {
  errorText,
  stampOf,
  JOB_LOG_DEADLINE_MS,
  type GitLabManagerConnection,
  type Raw,
  type SyncWorkspace,
  type MrExtras,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

// ---------------------------------------------------------------------------
// MR detail
// ---------------------------------------------------------------------------

/** The head pipeline (full object), its jobs and the commit statuses. The pipeline's own `project_id` is used (fork MRs). */
export async function loadPipelinePart(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  mr: Raw,
): Promise<Pick<MrExtras, "headPipeline" | "pipelineJobs" | "commitStatuses" | "checksIncomplete">> {
  const stub = mr.head_pipeline;
  const allowed = new Set([mr.project_id, mr.source_project_id, mr.target_project_id].map(Number));
  let headPipeline: Raw | null = null;
  let pipelineJobs: Raw[] = [];
  let checksIncomplete = false;
  const partialPage = { items: [], partial: true, pages: 0 };
  if (stub?.id) {
    const pipelineProject = Number(stub.project_id) || Number(mr.project_id);
    if (allowed.has(pipelineProject)) {
      const [pipeline, jobs] = await Promise.all([
        this.softly(this.gl.getPipeline(connection, token, pipelineProject, stub.id), null),
        this.softly(this.gl.listPipelineJobs(connection, token, pipelineProject, stub.id), partialPage),
      ]);
      headPipeline = pipeline ?? stub;
      pipelineJobs = jobs.items;
      checksIncomplete = !pipeline || jobs.partial;
    } else {
      checksIncomplete = true;
    }
  }
  const statusProject = Number(mr.source_project_id) || Number(mr.project_id);
  const statuses = mr.sha
    ? await this.softly(this.gl.listCommitStatuses(connection, token, statusProject, String(mr.sha)), partialPage)
    : partialPage;
  return {
    headPipeline,
    pipelineJobs,
    commitStatuses: statuses.items,
    checksIncomplete: checksIncomplete || statuses.partial,
  };
}

/** Reviewers, approvals, (Premium) approval state and every discussion page, plus the pipeline part. */
export async function loadExtras(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  listMr: Raw,
  opts: { discussions: boolean },
): Promise<MrExtras> {
  const projectId = Number(listMr.project_id);
  const iid = Number(listMr.iid);
  const mr = await this.gl.getMergeRequest(connection, token, projectId, iid);
  const wantsApprovalState = connection.capabilities?.approvalState === "yes";
  const [reviewers, approvals, approvalState, discussions, pipelinePart] = await Promise.all([
    this.softly(this.gl.listReviewers(connection, token, projectId, iid), undefined),
    this.softly(this.gl.getApprovals(connection, token, projectId, iid), null),
    wantsApprovalState
      ? this.softly(this.gl.getApprovalState(connection, token, projectId, iid), null)
      : Promise.resolve(null),
    opts.discussions ? this.gl.listDiscussions(connection, token, projectId, iid) : Promise.resolve(null),
    this.loadPipelinePart(connection, token, mr),
  ]);
  return {
    stamp: stampOf(mr),
    mr,
    reviewers,
    reviewersComplete: Array.isArray(reviewers),
    approvals,
    approvalState,
    discussions: discussions?.items,
    discussionsComplete: Boolean(discussions && !discussions.partial),
    ...pipelinePart,
  };
}

/** Re-reads the MR and its pipeline but keeps the cached discussions, reviewers and approvals. */
export async function refreshPipeline(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  listMr: Raw,
  cached: MrExtras,
  opts: { reviewers?: boolean } = {},
): Promise<MrExtras> {
  const mr = await this.gl.getMergeRequest(connection, token, Number(listMr.project_id), Number(listMr.iid));
  const [pipelinePart, reviewers] = await Promise.all([
    this.loadPipelinePart(connection, token, mr),
    opts.reviewers
      ? this.softly(this.gl.listReviewers(connection, token, Number(mr.project_id), Number(mr.iid)), undefined)
      : undefined,
  ]);
  return {
    ...cached,
    mr,
    stamp: cached.stamp,
    ...(opts.reviewers && reviewers !== undefined && { reviewers, reviewersComplete: true }),
    ...(opts.reviewers && reviewers === undefined && { reviewersComplete: false }),
    ...pipelinePart,
  };
}

/**
 * The state of one merge request from a single `GET`, for the closed-MR cleanup: no discussions, pipelines or diffs,
 * and no snapshot, bridge or opened-detail side effects. `active` is GitLab's `opened`; only a 404 means "gone".
 */
export async function getPullRequestStatus(
  this: GitLabManager,
  prKey: string,
  opts: { callerProfileId?: string } = {},
): Promise<{ status: string; lastMergeSourceCommitId: string }> {
  const { connection, token, projectId, iid } = this.resolveMr(prKey, opts);
  try {
    const mr = await this.gl.getMergeRequest(connection, token, projectId, iid);
    const state = String(mr?.state || "").toLowerCase();
    return {
      status: state === "opened" || state === "locked" ? "active" : state,
      lastMergeSourceCommitId: String(mr?.sha || ""),
    };
  } catch (error) {
    if (isGitLabRequestError(error) && error.status === 404)
      return { status: "not-found", lastMergeSourceCommitId: "" };
    throw error;
  }
}

export async function ensurePullRequestDetail(
  this: GitLabManager,
  prKey: string,
  { workspaces = [], force = false }: { workspaces?: SyncWorkspace[]; force?: boolean } = {},
): Promise<Record<string, any>> {
  const ref = this.resolveMr(prKey);
  this.openedDetails.delete(prKey);
  this.openedDetails.add(prKey);
  if (this.openedDetails.size > 20) this.openedDetails.delete(this.openedDetails.keys().next().value as string);
  const current = this.findActionSummary(prKey);
  if (
    !force &&
    current &&
    Array.isArray(current.diffFiles) &&
    current.detailKey === `${current.headSha}|${current.pullRequest?.updatedAt}`
  ) {
    return current;
  }
  const owner = {};
  this.detailWriters.set(prKey, owner);
  try {
    return await this.loadPullRequestDetail(prKey, ref, workspaces, owner, current);
  } finally {
    if (this.detailWriters.get(prKey) === owner) this.detailWriters.delete(prKey);
  }
}

export async function loadPullRequestDetail(
  this: GitLabManager,
  prKey: string,
  ref: ReturnType<GitLabManager["resolveMr"]>,
  workspaces: SyncWorkspace[],
  owner: object,
  current: Raw | null,
) {
  const { connection, token, projectId, iid } = ref;
  const gl = this.gl;

  const mr = await gl.getMergeRequest(connection, token, projectId, iid);
  const [reviewers, approvals, approvalState, discussions, versions, diffs, pipelines, project, pipelinePart] =
    await Promise.all([
      this.softly(gl.listReviewers(connection, token, projectId, iid), undefined),
      this.softly(gl.getApprovals(connection, token, projectId, iid), null),
      this.loadApprovalState(connection, token, projectId, iid),
      gl.listDiscussions(connection, token, projectId, iid).catch((error) => {
        this.log.warn("could not load merge request discussions", { prKey, err: errorText(error) });
        return null;
      }),
      this.softly(gl.listVersions(connection, token, projectId, iid), [] as Raw[]),
      gl.listDiffs(connection, token, projectId, iid).catch((error) => {
        this.log.warn("could not load merge request diffs", { prKey, err: errorText(error) });
        return null;
      }),
      this.softly(gl.listMergeRequestPipelines(connection, token, projectId, iid), {
        items: [],
        partial: false,
        pages: 0,
      }),
      this.getProjectCached(connection, token, Number(mr.target_project_id ?? mr.project_id)).catch(() => null),
      this.loadPipelinePart(connection, token, mr),
    ]);
  const sameProject = Number(mr.source_project_id) === Number(mr.target_project_id);
  const sourceProject = sameProject
    ? null
    : await this.getProjectCached(connection, token, Number(mr.source_project_id)).catch(() => null);

  const myIdentity = await this.currentIdentity(connection, token).catch(() => null);
  const summaryConnection = {
    ...connection,
    currentUserId: connection.currentUserId || myIdentity?.id || "",
    currentUserLogin: connection.currentUserLogin || myIdentity?.login || "",
  };
  const tracked = (this.reviewStore.getTrackedPullRequest(prKey) || {}) as Raw;
  const profileWorkspaces = this.profileWorkspaces(workspaces, connection);
  const { summary } = buildPullRequestSummary(summaryConnection, mr, {
    reviewers,
    approvals,
    approvalState,
    discussions: discussions?.items ?? [],
    headPipeline: pipelinePart.headPipeline,
    pipelineJobs: pipelinePart.pipelineJobs,
    commitStatuses: pipelinePart.commitStatuses,
    project,
    sourceProject,
    tracked,
    workspaces: profileWorkspaces,
    activeProfileId: connection.profileId || "default",
  });

  // History pipelines belong to this MR because GitLab returned them for it; shown after the current rows
  // and never counted (the counts describe the head pipeline).
  const allowedProjects = new Set([mr.project_id, mr.source_project_id, mr.target_project_id].map(Number));
  const history = (pipelines.items as Raw[])
    .filter(
      (p) => p?.id && p.id !== pipelinePart.headPipeline?.id && allowedProjects.has(Number(p.project_id) || projectId),
    )
    .slice(0, 10);
  const historyItems: GitLabCheckItem[] = [];
  for (const p of history) {
    historyItems.push(...buildCheckItems({ pipeline: { ...p, project_id: Number(p.project_id) || projectId } }));
  }
  const checks = {
    ...(summary.checks as Raw),
    items: [...(summary.checks as Raw).items, ...historyItems.map((item) => ({ ...item, retried: true }))],
  };

  const newestVersion = (versions as Raw[])[0];
  const versionRefs = diffRefsFromVersion(newestVersion);
  const diffRefs = hasDiffRefs(versionRefs) ? versionRefs : summary.diffRefs;
  const files = (diffs?.items || []) as GitLabApiDiffFile[];
  const changedFiles = files.map((file) => {
    const lines = parseUnifiedDiff(file.diff);
    return {
      path: file.new_path || file.old_path,
      oldPath: file.old_path,
      changeType: file.new_file ? "added" : file.deleted_file ? "removed" : file.renamed_file ? "renamed" : "modified",
      additions: lines.filter((l) => l.kind === "added").length,
      deletions: lines.filter((l) => l.kind === "removed").length,
      oldMode: file.old_mode,
      newMode: file.new_mode,
      collapsed: file.collapsed === true,
      tooLarge: file.too_large === true,
      binary: file.binary === true,
      patch: file.diff || "",
      ...(file.collapsed !== true &&
        file.too_large !== true &&
        file.binary !== true &&
        ((typeof file.diff === "string" && file.diff.length > 0) ||
          (!file.diff && file.old_mode && file.new_mode && file.old_mode !== file.new_mode)) && {
          reviewFileFingerprint: createHash("sha256")
            .update(
              JSON.stringify([
                file.old_path,
                file.new_path,
                file.new_file === true,
                file.deleted_file === true,
                file.renamed_file === true,
                file.old_mode ?? null,
                file.new_mode ?? null,
                (file.diff || "").replace(/\r\n/g, "\n"),
              ]),
            )
            .digest("hex"),
        }),
    };
  });

  const workspace =
    findWorkspaceForPullRequest(profileWorkspaces as any, prKey) ||
    (current?.existingWorkspaceId ? profileWorkspaces.find((ws) => ws.id === current.existingWorkspaceId) : null);
  const workspaceCwd = (workspace as SyncWorkspace | undefined)?.cwd;
  const targetRef = String(summary.pullRequest.targetRefName || "");
  // Independent read-only git calls (merge-tree leaves the worktree and index alone): run them together.
  const [localChangedFiles, localMergeCheck] = await Promise.all([
    workspaceCwd ? this.listLocalChangedFiles(workspaceCwd, targetRef).catch(() => []) : [],
    workspaceCwd ? this.checkLocalMerge(workspaceCwd, targetRef) : null,
  ]);

  const next: Record<string, any> = {
    ...(current || {}),
    ...summary,
    checks,
    diffRefs: diffRefs || null,
    diffRefsPending: !diffRefs && summary.state === "opened",
    inlineRangeSupported: gitlabSupportsInlineRanges(connection.server?.version),
    diffFiles: files.map(diffFileFlags),
    diffPartial: diffs?.partial === true,
    threadsPartial: !discussions || discussions.partial,
    changedFiles,
    localChangedFiles,
    localMergeCheck,
    capabilities: connection.capabilities ?? null,
    existingWorkspaceId: (workspace as SyncWorkspace | undefined)?.id || summary.existingWorkspaceId || "",
    reviewWorkspaceId: ownedReviewWorkspaceId(
      workspace as SyncWorkspace | undefined,
      "gitlab",
      summary.reviewWorkspaceId,
    ),
    detailKey: `${summary.headSha}|${summary.pullRequest.updatedAt}`,
  };

  if (this.detailWriters.get(prKey) !== owner) return next;
  this.pollWriters.delete(prKey);
  this.hydration.set(prKey, {
    stamp: stampOf(mr),
    mr,
    reviewers,
    approvals,
    approvalState,
    discussions: discussions?.items,
    discussionsComplete: Boolean(discussions && !discussions.partial),
    ...pipelinePart,
  });
  if (this.wantsAutomationChecks(next)) {
    this.onAutomationChecks?.(
      normalizeGitLabChecksForAutomation(next, pipelinePart.checksIncomplete),
      new Date(this.now()).toISOString(),
    );
  }
  this.setSnapshot({
    ...this.snapshot,
    pullRequests: { ...this.snapshot.pullRequests, [prKey]: next as any },
  });
  if (discussions && !discussions.partial) await this.syncBridge(next);
  return next;
}

export async function getReviewHistory(this: GitLabManager, input: GitLabReviewHistoryRequest) {
  const parsed = gitLabReviewHistorySchema.safeParse(input);
  if (!parsed.success) return { state: "unavailable" as const };
  const request = parsed.data;
  try {
    const { connection, token, projectId, iid } = this.resolveMr(request.prKey);
    if (
      connection.id !== request.connectionId ||
      (connection.profileId || "default") !== request.profileId ||
      projectId !== request.projectId
    ) {
      return { state: "unavailable" as const };
    }
    this.setAuditContext({ connectionId: connection.id, userInitiated: true });
    const [mr, versions] = await Promise.all([
      this.gl.getMergeRequest(connection, token, projectId, iid),
      this.gl.listVersions(connection, token, projectId, iid),
    ]);
    const versionRows = versions as Raw[];
    const refs = diffRefsFromVersion(versionRows[0]);
    if (
      !hasDiffRefs(refs) ||
      Number(mr.project_id) !== projectId ||
      Number(mr.iid) !== iid ||
      String(mr.sha || "").toLowerCase() !== refs.headSha.toLowerCase()
    ) {
      return { state: "unavailable" as const };
    }
    const previousVersionExists = versionRows.some((version) => {
      const old = diffRefsFromVersion(version);
      return (
        old.headSha.toLowerCase() === request.previousHeadSha.toLowerCase() &&
        old.startSha.toLowerCase() === request.previousBaseSha.toLowerCase() &&
        (!request.previousMergeBaseSha || old.baseSha.toLowerCase() === request.previousMergeBaseSha.toLowerCase())
      );
    });
    if (!previousVersionExists) return { state: "unavailable" as const };
    const sourceProjectId = Number(mr.source_project_id);
    if (!Number.isSafeInteger(sourceProjectId) || sourceProjectId <= 0) return { state: "unavailable" as const };
    return await readGitLabReviewHistory(request, refs, async (oldHead, newHead) => {
      const common = await this.gl.getRepositoryMergeBase(connection, token, sourceProjectId, [oldHead, newHead]);
      return typeof common?.id === "string" && /^[a-f0-9]{40}$/i.test(common.id) ? common.id : undefined;
    });
  } catch (error) {
    this.log.debug("GitLab review revision history could not be verified", {
      prKey: request.prKey,
      err: errorText(error),
    });
    return { state: "unavailable" as const };
  }
}

// ---------------------------------------------------------------------------
// Checks: rerun / cancel / job log (plan §5.10)
// ---------------------------------------------------------------------------

/**
 * Proves a client-supplied check item belongs to this MR before the token is used on it: the project must be one
 * of the MR's pipelines' projects, the pipeline one of the MR's pipelines, a job one of that pipeline's jobs.
 * `requireCurrent` (rerun) also demands the pipeline be the MR's head pipeline or run for its head SHA.
 */
export async function verifyCheckTarget(
  this: GitLabManager,
  ref: ReturnType<GitLabManager["resolveMr"]>,
  item: { kind?: string; jobId?: number; pipelineId?: number; projectId?: number },
  opts: { requireCurrent: boolean; expectedHeadSha?: string },
): Promise<{ kind: "job" | "pipeline"; projectId: number; jobId?: number; pipelineId: number; job?: Raw }> {
  const { connection, token, projectId, iid } = ref;
  const [mr, listed] = await Promise.all([
    this.gl.getMergeRequest(connection, token, projectId, iid),
    this.gl.listMergeRequestPipelines(connection, token, projectId, iid),
  ]);
  if (opts.expectedHeadSha && String(mr.sha || "").toLowerCase() !== opts.expectedHeadSha.toLowerCase()) {
    throw new Error("The merge request head changed. Read the current merge request and pipeline before trying again.");
  }
  const allowed = new Set([mr.project_id, mr.source_project_id, mr.target_project_id].map(Number));
  const pipelines = [...(listed.items as Raw[]), ...(mr.head_pipeline?.id ? [mr.head_pipeline] : [])]
    .map((p) => ({ ...p, project_id: Number(p.project_id) || projectId }))
    .filter((p) => allowed.has(p.project_id));
  const isCurrent = (p: Raw) => p.id === mr.head_pipeline?.id || (Boolean(mr.sha) && p.sha === mr.sha);
  const kind = item.kind === "job" ? "job" : item.kind === "pipeline" ? "pipeline" : null;
  if (!kind) throw new Error("Only a pipeline or a job can be handled here, not an external status.");
  const requestedProject = item.projectId ?? undefined;

  if (kind === "pipeline") {
    const pipeline = pipelines.find(
      (p) => p.id === item.pipelineId && (!requestedProject || p.project_id === requestedProject),
    );
    if (!pipeline) throw new Error("That pipeline does not belong to this merge request.");
    if (opts.requireCurrent && !isCurrent(pipeline)) {
      throw new Error("That pipeline is not for the merge request's current commit; open the merge request again.");
    }
    return { kind, projectId: pipeline.project_id, pipelineId: pipeline.id };
  }
  const jobProject = requestedProject ?? projectId;
  if (!pipelines.some((p) => p.project_id === jobProject)) {
    throw new Error("That job's project is not one of this merge request's pipeline projects.");
  }
  if (!item.jobId) throw new Error("A job id is required.");
  const job = await this.gl.getJob(connection, token, jobProject, item.jobId);
  const owner = pipelines.find(
    (p) =>
      p.id === job?.pipeline?.id &&
      (item.pipelineId === undefined || p.id === item.pipelineId) &&
      (Number(job.pipeline.project_id) || jobProject) === p.project_id &&
      p.project_id === jobProject,
  );
  if (!owner) throw new Error("That job does not belong to a pipeline of this merge request.");
  if (opts.requireCurrent && !isCurrent(owner)) {
    throw new Error("That job is not for the merge request's current commit; open the merge request again.");
  }
  return { kind, projectId: jobProject, jobId: item.jobId, pipelineId: owner.id, job };
}

export async function rerunCheck(
  this: GitLabManager,
  prKey: string,
  checkItem: Partial<GitLabCheckItem> & { id?: string },
  opts: { callerProfileId?: string; expectedHeadSha?: string; assertCurrent?: () => void | Promise<void> } = {},
): Promise<Record<string, any>> {
  const ref = this.resolveMr(prKey, opts);
  const target = await this.verifyCheckTarget(ref, checkItem, {
    requireCurrent: true,
    expectedHeadSha: opts.expectedHeadSha,
  });
  if (opts.assertCurrent) await opts.assertCurrent();
  if (target.kind === "job") await this.gl.retryJob(ref.connection, ref.token, target.projectId, target.jobId!);
  else await this.gl.retryPipeline(ref.connection, ref.token, target.projectId, target.pipelineId);
  this.invalidate(prKey);
  return this.ensurePullRequestDetail(prKey, { force: true });
}

export async function cancelCheck(
  this: GitLabManager,
  prKey: string,
  checkItem: Partial<GitLabCheckItem> & { id?: string },
  opts: { callerProfileId?: string; expectedHeadSha?: string; assertCurrent?: () => void | Promise<void> } = {},
): Promise<Record<string, any>> {
  const ref = this.resolveMr(prKey, opts);
  const target = await this.verifyCheckTarget(ref, checkItem, {
    requireCurrent: false,
    expectedHeadSha: opts.expectedHeadSha,
  });
  if (opts.assertCurrent) await opts.assertCurrent();
  if (target.kind === "job") await this.gl.cancelJob(ref.connection, ref.token, target.projectId, target.jobId!);
  else await this.gl.cancelPipeline(ref.connection, ref.token, target.projectId, target.pipelineId);
  this.invalidate(prKey);
  return this.ensurePullRequestDetail(prKey, { force: true });
}

export async function readMergeRequestPipeline(
  this: GitLabManager,
  prKey: string,
  item: { pipelineId: number; projectId?: number },
  opts: { callerProfileId: string },
) {
  const ref = this.resolveMr(prKey, opts);
  const target = await this.verifyCheckTarget(ref, { kind: "pipeline", ...item }, { requireCurrent: false });
  const [pipeline, jobs] = await Promise.all([
    this.gl.getPipeline(ref.connection, ref.token, target.projectId, target.pipelineId),
    this.gl.listPipelineJobs(ref.connection, ref.token, target.projectId, target.pipelineId, { maxPages: 2 }),
  ]);
  return { pipeline, jobs };
}

/**
 * Reads the tail of a job log. Never audited, logged, broadcast or stored: the text goes to the caller only.
 * `jobRef.projectId` is optional and re-verified against the MR's pipelines before the token touches it.
 */
export async function readJobLog(
  this: GitLabManager,
  prKey: string,
  jobRef: { jobId: number; projectId?: number },
  opts: { maxBytes?: number; signal?: AbortSignal; callerProfileId?: string } = {},
): Promise<GitLabJobLogResult> {
  const ref = this.resolveMr(prKey, opts);
  // The mobile relay cancels a request that has not started answering after 30 s: the WHOLE read (verify the
  // job, then the trace) answers within JOB_LOG_DEADLINE_MS, with the tail read so far when the trace is slow.
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Reading the job log took too long; open it on GitLab instead.")),
      JOB_LOG_DEADLINE_MS,
    );
  });
  deadline.catch(() => {});
  try {
    const verifying = this.verifyCheckTarget(
      ref,
      { kind: "job", jobId: jobRef.jobId, projectId: jobRef.projectId },
      { requireCurrent: false },
    );
    verifying.catch(() => {});
    const target = await Promise.race([verifying, deadline]);
    const trace = await this.gl.readJobTrace(ref.connection, ref.token, target.projectId, target.jobId!, {
      maxBytes: opts.maxBytes ?? GITLAB_JOB_LOG_DEFAULT_MAX_BYTES,
      signal: opts.signal,
      timeoutMs: Math.max(1, JOB_LOG_DEADLINE_MS - (Date.now() - startedAt)),
      partialOnTimeout: true,
    });
    return {
      prKey,
      jobId: target.jobId!,
      projectId: target.projectId,
      text: trace.text,
      truncated: trace.truncated,
      totalBytes: trace.totalBytes,
      webUrl: String(target.job?.web_url || ""),
      ...(trace.expired ? { expired: true } : {}),
      ...(trace.timedOut ? { timedOut: true } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Managed checkout (cache repo + worktree)
// ---------------------------------------------------------------------------

/** A clone URL is acceptable only on the connection's own origin (the token is scoped to it). */
export function assertCloneUrlInScope(
  this: GitLabManager,
  remoteUrl: string,
  connection: GitLabManagerConnection,
): void {
  const scopes = connectionGitAuthScopes(connection, "gitlab");
  let origin = "";
  try {
    origin = new URL(remoteUrl).origin;
  } catch {
    // handled below
  }
  if (!origin || !scopes.includes(origin) || !parseGitLabRemote(remoteUrl, connection)) {
    throw new Error(
      "The merge request's clone URL is not on this GitLab connection's host; refusing to send credentials.",
    );
  }
}
