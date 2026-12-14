import type { ReviewPrAction } from "../../shared/review-pr-actions.js";
import { gitlabMcpTools } from "../../shared/internal-mcp-gitlab.js";
import type { GitLabConnection } from "../../shared/types/state.js";
import { isGitLabRequestError } from "../gitlab-api.js";
import { matchesProjectFilters, type GitLabManager } from "../gitlab-manager.js";
import { isAmbiguousSendError } from "../gitlab-publish.js";
import { createPullRequestKey } from "../gitlab-utils.js";
import { InternalMcpError } from "./errors.js";
import type { GitLabInternalMcpApi } from "./internal-mcp-broker.js";

const MAX_PROJECT_PAGES = 2;

const actions = {
  approve: "approve",
  merge: "merge",
  "enable-auto-merge": "enable_auto_merge",
  "disable-auto-merge": "disable_auto_merge",
  "mark-draft": "set_draft",
  "mark-ready": "set_ready",
  close: "close",
  reopen: "reopen",
} as const satisfies Record<string, ReviewPrAction>;

function connectionIdentity(connection: GitLabConnection) {
  return JSON.stringify([
    connection.hostUrl,
    connection.profileId,
    connection.tokenRef,
    connection.currentUserId,
    connection.currentUserLogin,
    connection.projectFilters,
  ]);
}

// Select API fields explicitly. Several read APIs also return emails, commit messages and internal metadata.
function mergeRequestRow(row: Record<string, unknown>, projectId?: number) {
  const reference = (row.references as { full?: string } | undefined)?.full;
  return {
    iid: row.iid,
    projectId: row.target_project_id || row.project_id || projectId,
    projectPath: reference?.replace(/!\d+$/u, ""),
    title: row.title,
    state: row.state,
    draft: row.draft,
    headSha: row.sha,
    sourceBranch: row.source_branch,
    targetBranch: row.target_branch,
    webUrl: row.web_url,
  };
}

function pipelineRow(row: Record<string, unknown>, fallbackProjectId: number) {
  return {
    id: row.id,
    projectId: row.project_id || fallbackProjectId,
    sha: row.sha,
    ref: row.ref,
    status: row.status,
    webUrl: row.web_url,
  };
}

export function createGitLabInternalMcpApi({
  manager,
  connections,
  onWrite,
}: {
  manager: Pick<
    GitLabManager,
    | "runAsAgent"
    | "getPublishDeps"
    | "listQuickFixRepositoryPage"
    | "ensurePullRequestDetail"
    | "createPullRequestForWorkspace"
    | "editMergeRequest"
    | "addPullRequestComment"
    | "getPullRequestActionSnapshot"
    | "executePullRequestAction"
    | "setReviewDecision"
    | "readMergeRequestPipeline"
    | "readJobLog"
    | "rerunCheck"
    | "cancelCheck"
    | "getProjectPipeline"
    | "readProjectJobLog"
    | "retryProjectPipeline"
    | "cancelProjectPipeline"
    | "listGitLabIssueProjects"
    | "listGitLabIssueAssignees"
    | "searchGitLabIssues"
    | "getGitLabIssueDetail"
    | "createGitLabIssue"
    | "updateGitLabIssue"
    | "commentGitLabIssue"
    | "setGitLabIssueStatus"
  >;
  connections: () => GitLabConnection[];
  onWrite?: (metadata: { operation: string; workspaceId: string; connectionId: string; projectId: number }) => void;
}): GitLabInternalMcpApi {
  return {
    async execute(grant, request, { assertGrant, signal }) {
      await assertGrant();
      const requestInput = gitlabMcpTools[request.operation].schema.safeParse(request.input);
      if (!requestInput.success) {
        throw new InternalMcpError("invalid_request", "The GitLab tool input is invalid for this pipeline scope.");
      }
      const available = () =>
        connections().filter((item) => item.enabled && (item.profileId || "default") === grant.profileId);
      if (request.operation === "gitlab_list_connections") {
        return {
          connections: available().map(({ id, label, hostUrl, currentUserLogin, projectFilters }) => ({
            id,
            label,
            hostUrl,
            login: currentUserLogin,
            projectFilters,
          })),
        };
      }

      const { connectionId } = request.input;
      const candidates = available();
      const selected = connectionId
        ? candidates.find((item) => item.id === connectionId)
        : candidates.length === 1
          ? candidates[0]
          : undefined;
      if (!selected) {
        throw new InternalMcpError(
          "scope_denied",
          "Choose an enabled GitLab connection from gitlab_list_connections in this profile.",
        );
      }

      const selectedIdentity = connectionIdentity(selected);
      let selectedToken: string | null = null;
      const assertCurrent = async () => {
        await assertGrant();
        const current = available().find((item) => item.id === selected.id);
        if (!current || connectionIdentity(current) !== selectedIdentity) {
          throw new InternalMcpError("scope_denied", "The GitLab connection changed. List connections and try again.");
        }
        if (selectedToken !== null) {
          try {
            const latest = manager.getPublishDeps().resolveConnectionAndToken(selected.id);
            if (latest.token !== selectedToken || latest.connection.hostUrl !== selected.hostUrl.replace(/\/+$/u, "")) {
              throw new InternalMcpError(
                "scope_denied",
                "The GitLab token or account changed. List connections and try again.",
              );
            }
          } catch (error) {
            if (error instanceof InternalMcpError) throw error;
            throw new InternalMcpError(
              "scope_denied",
              "The GitLab token or account changed. List connections and try again.",
              { cause: error },
            );
          }
        }
      };

      return manager.runAsAgent(grant.sessionId, selected.id, async () => {
        let attemptedWrite = false;
        try {
          const { api, resolveConnectionAndToken } = manager.getPublishDeps();
          const { connection, token } = resolveConnectionAndToken(selected.id);
          selectedToken = token;
          if (
            connection.enabled === false ||
            (connection.profileId || "default") !== grant.profileId ||
            connection.hostUrl !== selected.hostUrl.replace(/\/+$/u, "")
          ) {
            throw new InternalMcpError(
              "scope_denied",
              "The GitLab connection changed. List connections and try again.",
            );
          }
          const allowed = (path: string) => matchesProjectFilters(path, selected.projectFilters);
          const projectOf = async (target: string | number) => {
            if (typeof target === "string" && !allowed(target)) {
              throw new InternalMcpError(
                "scope_denied",
                "The GitLab project is outside this connection's project filters.",
              );
            }
            const project = await api.getProject(connection, token, target);
            if (
              !Number.isSafeInteger(project.id) ||
              project.id < 1 ||
              (typeof target === "number" && project.id !== target) ||
              !allowed(project.path_with_namespace || "")
            ) {
              throw new InternalMcpError(
                "scope_denied",
                "The GitLab project is outside this connection's project filters.",
              );
            }
            await assertCurrent();
            return Number(project.id);
          };
          const callerProfileId = grant.profileId;
          const beginWrite = async () => {
            await assertCurrent();
            attemptedWrite = true;
          };
          const logWrite = (projectId: number) =>
            onWrite?.({
              operation: request.operation,
              workspaceId: grant.workspaceId,
              connectionId: selected.id,
              projectId,
            });
          if (request.operation === "gitlab_list_projects") {
            const { repositories, partial } = await manager.listQuickFixRepositoryPage(
              selected.id,
              request.input.search,
            );
            const projects = repositories
              .filter((item) => allowed(item.fullName))
              .map(({ id, fullName, name, defaultBranch }) => ({ id, path: fullName, name, defaultBranch }));
            await assertCurrent();
            return { projects, partial };
          }
          if (request.operation === "gitlab_search_merge_requests") {
            const { project, search, state } = request.input;
            const projectId = project === undefined ? undefined : await projectOf(project);
            const page = await api.listMergeRequests(connection, token, {
              scope: "all",
              projectId,
              search,
              state,
              maxPages: MAX_PROJECT_PAGES,
            });
            const rows = page.items
              .map((row) => mergeRequestRow(row, projectId))
              .filter((row) => projectId !== undefined || allowed(row.projectPath || ""));
            await assertCurrent();
            return { mergeRequests: rows.slice(0, 100), partial: page.partial || rows.length > 100 };
          }

          if (request.operation === "gitlab_list_issues") {
            const { project, ...input } = request.input;
            const projectId = project === undefined ? undefined : await projectOf(project);
            const result = await manager.searchGitLabIssues(
              { ...input, connectionId: selected.id, ...(projectId !== undefined && { projectId }) },
              { callerProfileId },
            );
            await assertCurrent();
            return result;
          }
          const projectId = await projectOf(request.input.project);
          if (request.operation === "gitlab_get_issue") {
            const detail = await manager.getGitLabIssueDetail(
              { connectionId: selected.id, projectId, iid: request.input.iid },
              { callerProfileId },
            );
            await assertCurrent();
            return detail;
          }
          if (request.operation === "gitlab_create_issue") {
            const created = await manager.createGitLabIssue(
              {
                connectionId: selected.id,
                projectId,
                title: request.input.title,
                description: request.input.description,
                labels: request.input.labels,
                assigneeIds: request.input.assigneeIds,
                confidential: request.input.confidential,
              },
              { callerProfileId, assertCurrent: beginWrite },
            );
            logWrite(projectId);
            return created;
          }
          if (request.operation === "gitlab_update_issue") {
            const updated = await manager.updateGitLabIssue(
              {
                connectionId: selected.id,
                projectId,
                iid: request.input.iid,
                expectedUpdatedAt: request.input.expectedUpdatedAt,
                title: request.input.title,
                description: request.input.description,
                labels: request.input.labels,
                assigneeIds: request.input.assigneeIds,
                confidential: request.input.confidential,
              },
              { callerProfileId, assertCurrent: beginWrite },
            );
            logWrite(projectId);
            return updated;
          }
          if (request.operation === "gitlab_comment_issue") {
            const result = await manager.commentGitLabIssue(
              {
                connectionId: selected.id,
                projectId,
                iid: request.input.iid,
                body: request.input.body,
                internal: request.input.internal,
              },
              { callerProfileId, assertCurrent: beginWrite },
            );
            logWrite(projectId);
            return result;
          }
          if (request.operation === "gitlab_issue_action") {
            const result = await manager.setGitLabIssueStatus(
              {
                connectionId: selected.id,
                projectId,
                iid: request.input.iid,
                expectedUpdatedAt: request.input.expectedUpdatedAt,
                action: request.input.action,
              },
              { callerProfileId, assertCurrent: beginWrite },
            );
            logWrite(projectId);
            return result;
          }
          if (request.operation === "gitlab_list_project_pipelines") {
            const { ref, status, updatedAfter, updatedBefore } = request.input;
            const page = await api.listProjectPipelines(connection, token, projectId, {
              ref,
              status,
              updatedAfter,
              updatedBefore,
            });
            await assertCurrent();
            return { pipelines: page.items.map((row) => pipelineRow(row, projectId)), partial: page.partial };
          }
          if (request.operation === "gitlab_run_project_pipeline") {
            const { ref, inputs } = request.input;
            await beginWrite();
            const pipeline = await api.createProjectPipeline(connection, token, projectId, ref, inputs);
            logWrite(projectId);
            return { pipeline: pipelineRow(pipeline, projectId) };
          }
          if (request.operation === "gitlab_get_pipeline" && request.input.iid === undefined) {
            const result = await manager.getProjectPipeline(
              { connectionId: selected.id, projectId, pipelineId: request.input.pipelineId },
              { callerProfileId },
            );
            await assertCurrent();
            return {
              pipeline: pipelineRow(result.pipeline, projectId),
              jobs: result.jobs.items.map((job: Record<string, unknown>) => ({
                id: job.id,
                name: job.name,
                stage: job.stage,
                status: job.status,
                webUrl: job.web_url,
              })),
              partial: result.jobs.partial,
            };
          }
          if (request.operation === "gitlab_get_job_log" && request.input.iid === undefined) {
            const log = await manager.readProjectJobLog(
              {
                connectionId: selected.id,
                projectId,
                pipelineId: request.input.pipelineId!,
                jobId: request.input.jobId,
              },
              { callerProfileId, signal },
            );
            await assertCurrent();
            return {
              jobId: log.jobId,
              projectId: log.projectId,
              pipelineId: log.pipelineId,
              text: log.text,
              truncated: log.truncated,
              totalBytes: log.totalBytes,
              timedOut: log.timedOut,
            };
          }
          if (
            (request.operation === "gitlab_retry_pipeline" || request.operation === "gitlab_cancel_pipeline") &&
            request.input.iid === undefined
          ) {
            const input = {
              connectionId: selected.id,
              projectId,
              pipelineId: request.input.pipelineId,
              expectedRef: request.input.expectedRef!,
              expectedSha: request.input.expectedSha!,
            };
            const result =
              request.operation === "gitlab_retry_pipeline"
                ? await manager.retryProjectPipeline(input, { callerProfileId, assertCurrent: beginWrite })
                : await manager.cancelProjectPipeline(input, { callerProfileId, assertCurrent: beginWrite });
            logWrite(projectId);
            return { pipeline: pipelineRow(result.pipeline, projectId) };
          }
          if (request.operation === "gitlab_create_merge_request") {
            const { targetProject, sourceBranch, targetBranch, title, description, draft, removeSourceBranch } =
              request.input;
            const targetProjectId = targetProject === undefined ? undefined : await projectOf(targetProject);
            await beginWrite();
            const created = await manager.createPullRequestForWorkspace({
              connectionId: selected.id,
              projectId,
              targetProjectId,
              sourceBranch,
              targetBranch,
              title,
              description,
              isDraft: draft,
              removeSourceBranch,
              workspaceProfileId: callerProfileId,
            });
            logWrite(projectId);
            return created;
          }

          const iid = request.input.iid;
          if (iid === undefined)
            throw new InternalMcpError("internal_error", "An MR iid is required for this operation.");
          const prKey = createPullRequestKey(selected.id, projectId, iid);
          switch (request.operation) {
            case "gitlab_get_merge_request": {
              const detail = await manager.ensurePullRequestDetail(prKey, { force: true });
              await assertCurrent();
              return {
                connectionId: selected.id,
                projectId,
                iid,
                prKey,
                repository: detail.repository,
                pullRequest: detail.pullRequest,
                approvals: detail.approvals,
                reviewers: detail.reviewers,
                diffRefs: detail.diffRefs,
                checks: detail.checks,
                threads: detail.threads?.slice(0, 60),
                threadsPartial: detail.threadsPartial || detail.threads?.length > 60,
                changedFiles: detail.diffFiles
                  ?.slice(0, 100)
                  .map(({ patch: _patch, ...file }: Record<string, unknown>) => file),
                diffPartial: detail.diffPartial || detail.diffFiles?.length > 100,
                mergeReadiness: detail.mergeReadiness,
              };
            }
            case "gitlab_update_merge_request": {
              const { title, description, reviewerIds, assigneeIds } = request.input;
              const updated = await manager.editMergeRequest(
                prKey,
                { title, description, reviewerIds, assigneeIds },
                {
                  callerProfileId,
                  assertCurrent: beginWrite,
                },
              );
              logWrite(projectId);
              return mergeRequestRow(updated, projectId);
            }
            case "gitlab_comment_merge_request": {
              const { body, discussionId } = request.input;
              await beginWrite();
              const result = await manager.addPullRequestComment({
                prKey,
                body,
                callerProfileId,
                ...(discussionId ? { kind: "reply", discussionId } : { kind: "general" }),
              });
              logWrite(projectId);
              return result;
            }
            case "gitlab_merge_request_action": {
              const { action, expectedHeadSha, squash } = request.input;
              const snapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true }, { callerProfileId });
              if (snapshot.source.sha.toLowerCase() !== expectedHeadSha.toLowerCase()) {
                throw new InternalMcpError(
                  "gitlab_unconfirmed",
                  "The merge request head changed. Read the current merge request first.",
                );
              }
              if (action === "unapprove") await beginWrite();
              const result =
                action === "unapprove"
                  ? await manager.setReviewDecision({
                      prKey,
                      decision: action,
                      expectedSha: snapshot.source.sha,
                      callerProfileId,
                    })
                  : await manager.executePullRequestAction({
                      prKey,
                      action: actions[action],
                      expectedSnapshot: snapshot,
                      callerProfileId,
                      assertCurrent: beginWrite,
                      options: squash === undefined ? {} : { mergeMethod: squash ? "squash" : "merge" },
                    });
              logWrite(projectId);
              return result;
            }
            case "gitlab_list_merge_request_pipelines": {
              const page = await api.listMergeRequestPipelines(connection, token, projectId, iid);
              await assertCurrent();
              return { pipelines: page.items.map((row) => pipelineRow(row, projectId)), partial: page.partial };
            }
            case "gitlab_get_pipeline": {
              const { pipelineId, projectId: pipelineProjectId } = request.input;
              const { pipeline, jobs } = await manager.readMergeRequestPipeline(
                prKey,
                { pipelineId, projectId: pipelineProjectId },
                { callerProfileId },
              );
              await assertCurrent();
              return {
                pipeline: pipelineRow(pipeline, pipelineProjectId || projectId),
                jobs: jobs.items.map((job) => ({
                  id: job.id,
                  name: job.name,
                  stage: job.stage,
                  status: job.status,
                  webUrl: job.web_url,
                })),
                partial: jobs.partial,
              };
            }
            case "gitlab_get_job_log": {
              const { jobId, projectId: pipelineProjectId } = request.input;
              const log = await manager.readJobLog(
                prKey,
                { jobId, projectId: pipelineProjectId },
                { callerProfileId, signal },
              );
              await assertCurrent();
              return log;
            }
            case "gitlab_retry_pipeline":
            case "gitlab_cancel_pipeline": {
              const { pipelineId, projectId: pipelineProjectId, jobId, expectedHeadSha } = request.input;
              const target = {
                pipelineId,
                projectId: pipelineProjectId,
                ...(jobId ? { kind: "job" as const, jobId } : { kind: "pipeline" as const }),
              };
              const method = request.operation === "gitlab_retry_pipeline" ? "rerunCheck" : "cancelCheck";
              await manager[method](prKey, target, { callerProfileId, expectedHeadSha, assertCurrent: beginWrite });
              logWrite(projectId);
              return { ok: true, pipelineId, ...(jobId ? { jobId } : {}) };
            }
          }
        } catch (error) {
          if (error instanceof InternalMcpError) throw error;
          const message = error instanceof Error ? error.message : "GitLab request failed.";
          if (
            /outside .*scope|Cross-profile refused|not in profile|does not have permission|does not belong to the selected GitLab project pipeline/iu.test(
              message,
            )
          ) {
            throw new InternalMcpError(
              "scope_denied",
              "The GitLab project or connection is outside this grant's scope.",
            );
          }
          if (isGitLabRequestError(error)) {
            if (attemptedWrite && isAmbiguousSendError(error)) {
              throw new InternalMcpError(
                "gitlab_unconfirmed",
                "GitLab did not confirm the write. Read the merge request or pipeline before retrying.",
              );
            }
            const { status } = error;
            if ([403, 404].includes(status)) {
              throw new InternalMcpError(
                "scope_denied",
                "The GitLab project or resource is outside this grant's scope.",
              );
            }
            throw new InternalMcpError(
              status === 409 ? "gitlab_unconfirmed" : "gitlab_unavailable",
              `GitLab returned HTTP ${status}. Check the GitLab activity log for the request.`,
            );
          }
          if (attemptedWrite && /GitLab (?:did not confirm|may have accepted)/i.test(message)) {
            throw new InternalMcpError("gitlab_unconfirmed", message);
          }
          throw new InternalMcpError("gitlab_unavailable", message);
        }
      });
    },
  };
}
