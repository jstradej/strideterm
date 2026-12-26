import type { IssueDevelopmentSnapshot, ProviderIssueSource, ProviderIssueTarget } from "./issue-development-files.js";
import { giteaRepositoryRef } from "./gitea-pr-summary.js";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { GiteaHttpError } from "./gitea-api.js";
import { GITEA_ATTACHMENT_MAX_BYTES, type GiteaConnectionInput, type GiteaRequest } from "../shared/gitea-requests.js";
import {
  giteaRepositoryInScope,
  normalizeGiteaRepositoryFilters,
  parseGiteaHost,
  parseGiteaPullRequestKey,
} from "../shared/gitea-host.js";
import type { AppState, GiteaConnection, ReviewInfo, WorkspaceState } from "../shared/types/state.js";
import { carryOverPrePrBaseline } from "../shared/review-source-identity.js";
import { assertNever } from "../shared/review-providers.js";
import type { GiteaManager } from "./gitea-manager.js";
import type { createGiteaAuditLogStore } from "./gitea-audit-log-store.js";
import { normalizeWorkspace } from "./default-state.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { connectionSecretRef, findOwnedConnection } from "./shared/connection-secret.js";
import type { CredentialStore } from "./shared/credential-store.js";
import { mirrorActivationIntoSlot } from "./shared/runtime-provider-guards.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { holdAgentTabs } from "../shared/jira-development.js";
import { markWorkspaceWorked, type AcceptedQuickFixContext } from "./runtime-utils.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { insertWorkspace } from "./workspace-order.js";

interface Context {
  gitea: GiteaManager;
  getState: () => AppState;
  getPayload: () => unknown;
  store: { mutate: (_fn: (_state: AppState) => void) => Promise<unknown> };
  credentialStore: CredentialStore;
  audit: ReturnType<typeof createGiteaAuditLogStore>;
  ensureWorkspace: (_profileId: string) => Promise<WorkspaceState>;
  refresh: () => Promise<unknown>;
  schedulePolling: () => void;
  getViewerProfileId: (_windowId?: string) => string | null;
  getViewerActiveWorkspaceId: (_windowId?: string) => string | null;
  mirrorRemoteViewerWorkspace: (_windowId: string | undefined, _workspaceId: string) => void;
  openWorkspaceSessions: (_workspaceId: string) => Promise<void>;
  gitSnapshot: (
    _workspace: WorkspaceState,
    _rootPath?: string,
  ) => { available?: boolean; branch?: string; remotes?: { origin?: string } } | undefined;
  broadcastState: () => void;
  log: { warn: (_message: string, _context: Record<string, unknown>) => void };
}

export function createGiteaHandlers(ctx: Context) {
  const { gitea, store, credentialStore } = ctx;
  const profileOf = (windowId?: string) => {
    const profileId = ctx.getViewerProfileId(windowId);
    if (windowId && !profileId) throw new ClientRequestError("The Gitea viewer is no longer available.", 403);
    return profileId || "default";
  };
  const settings = () => ctx.getState().settings.integrations.gitea;
  let connectionWrite: Promise<unknown> = Promise.resolve();

  function writeConnection<T>(work: () => Promise<T>): Promise<T> {
    const pending = connectionWrite.then(work, work);
    connectionWrite = pending;
    return pending;
  }

  function inputToken(input: GiteaConnectionInput, profileId: string) {
    const host = parseGiteaHost(input.hostUrl);
    if (!host) throw new ClientRequestError("Enter the base URL of the Gitea instance.");
    const prior = input.id ? findOwnedConnection(settings().connections, input.id, profileId) : undefined;
    if (input.id && !prior) throw new ClientRequestError("The Gitea connection was removed.");
    if (prior && prior.hostUrl !== host.hostUrl) {
      throw new ClientRequestError("Add a new connection to use a different Gitea instance URL.");
    }
    const token = input.pat || (prior ? credentialStore.getSecret(connectionSecretRef(prior.id)) : "");
    if (!token) throw new ClientRequestError("Enter a Gitea access token.");
    return { hostUrl: host.hostUrl, token, prior };
  }

  function warnRefresh(error: unknown) {
    ctx.log.warn("Gitea refresh after an action failed", { error });
  }

  async function activateWorkspace(
    raw: Record<string, unknown>,
    windowId: string | undefined,
    profileId: string,
    deferred = false,
    accepted?: AcceptedQuickFixContext,
    attaching?: WorkspaceState,
  ) {
    const workspace = normalizeWorkspace(raw);
    if (workspace.profileId !== profileId)
      throw new ClientRequestError("The Gitea workspace belongs to another profile.");
    await store.mutate((draft) => {
      if (!draft.profiles.some((profile) => profile.id === profileId))
        throw new ClientRequestError("The Gitea workspace profile was removed.", 403);
      accepted?.development?.assertCurrent();
      if (!accepted && profileOf(windowId) !== profileId) throw new ClientRequestError("The viewer changed profiles.");
      const current = draft.workspaces.find((item) => item.id === workspace.id);
      if (
        attaching &&
        (!current ||
          current.profileId !== profileId ||
          current.cwd !== attaching.cwd ||
          (current.review?.prKey && current.review.prKey !== workspace.review?.prKey))
      ) {
        throw new ClientRequestError("The Gitea workspace changed while the pull request was opening.");
      }
      if (current) {
        current.review = workspace.review;
      } else {
        accepted?.development?.prepareWorkspace(workspace);
        insertWorkspace(draft.workspaces, workspace, ctx.getViewerActiveWorkspaceId(windowId) || "");
        markWorkspaceWorked(draft, workspace.id);
      }
      if (!deferred) {
        draft.activeWorkspaceId = workspace.id;
        mirrorActivationIntoSlot(draft, windowId, workspace);
      }
    });
    if (!deferred) {
      ctx.mirrorRemoteViewerWorkspace(windowId, workspace.id);
      await ctx.openWorkspaceSessions(workspace.id);
    }
    ctx.broadcastState();
    return {
      workspaceId: workspace.id,
      ...(parseRemoteViewerId(windowId) ? {} : { payload: ctx.getPayload() }),
    };
  }

  async function pullRequest(request: Extract<GiteaRequest, { prKey: string }>, windowId?: string) {
    const profileId = profileOf(windowId);
    const { prKey } = request;
    assertPrKeyBelongsToProvider("gitea", prKey, ctx.getState());
    const target = gitea.resolvePull(prKey, profileId);
    const { repo, number } = target;
    const readDetail = () => gitea.ensurePullRequestDetail(prKey, { profileId, workspaces: ctx.getState().workspaces });
    switch (request.operation) {
      case "pull":
        return readDetail();
      case "edit-pull": {
        const result = await gitea.editPullRequest({ ...request, callerProfileId: profileId });
        readDetail().catch(warnRefresh);
        return result;
      }
      case "add-pull-labels":
      case "add-pull-assignees": {
        const current = await repo.pull(number);
        if (
          current.number !== number ||
          current.base?.repo?.full_name.toLowerCase() !== target.repository.toLowerCase() ||
          current.id !== request.revision.pullRequestId ||
          current.head?.sha !== request.revision.headSha ||
          current.base.sha !== request.revision.baseSha
        ) {
          throw new ClientRequestError("The Gitea pull request changed. Read it again before editing.");
        }
        target.assertCurrent();
        if (request.operation === "add-pull-labels") {
          const labels = await repo.addLabels(number, [...new Set(request.labels)]);
          return { labels };
        }
        try {
          const result = await repo.addAssignees(number, [...new Set(request.assignees)]);
          return { assignees: result.assignees?.map((user) => user.login) ?? [] };
        } catch (error) {
          if (error instanceof GiteaHttpError && error.status === 404)
            throw new ClientRequestError(
              "This Gitea instance did not expose additive assignment for this pull request.",
            );
          throw error;
        }
      }
      case "pull-action": {
        gitea.assertAgentGrant();
        const snapshot = await gitea.getPullRequestActionSnapshot(
          prKey,
          { fresh: true },
          { callerProfileId: profileId },
        );
        if (
          snapshot.providerResourceId !== String(request.revision.pullRequestId) ||
          snapshot.source.sha !== request.revision.headSha ||
          snapshot.target.sha !== request.revision.baseSha
        ) {
          throw new ClientRequestError("The Gitea pull request changed. Read it again before acting.");
        }
        if (profileOf(windowId) !== profileId) throw new ClientRequestError("The viewer changed profiles.", 403);
        const outcome = await gitea.executePullRequestAction({
          prKey,
          action: request.action,
          options: { mergeMethod: request.mergeMethod },
          expectedSnapshot: snapshot,
          callerProfileId: profileId,
        });
        readDetail().catch(warnRefresh);
        return { webUrl: snapshot.url, outcome };
      }
      case "diff":
        return { diff: await repo.diff(number) };
      case "seen":
        await gitea.markPullRequestSeen(prKey);
        return { ok: true };
      case "open": {
        const state = ctx.getState();
        const selected = request.workspaceId
          ? state.workspaces.find((workspace) => workspace.id === request.workspaceId)
          : undefined;
        const result = await gitea.openReviewWorkspace({
          state,
          prKey,
          callerProfileId: profileId,
          isolated: request.isolated,
          workspaceId: request.workspaceId,
          forceReview: request.forceReview,
        });
        target.assertCurrent();
        const opened = await activateWorkspace(result.workspace, windowId, profileId, false, undefined, selected);
        await gitea.markPullRequestSeen(prKey);
        return opened;
      }
      case "comment":
        await gitea.addPullRequestComment({ ...request, callerProfileId: profileId });
        break;
      case "review":
        await gitea.submitReview({ ...request, callerProfileId: profileId });
        break;
      case "resolve-thread": {
        const current = await readDetail();
        if (
          !current.threads.some((thread) => thread.id === request.id && thread.commentKind === "gitea-review-comment")
        ) {
          throw new ClientRequestError("This review thread does not belong to the Gitea pull request.");
        }
        target.assertCurrent();
        await repo.resolveComment(request.id, request.resolved);
        break;
      }
      case "follow":
        await repo.follow(number, target.connection.currentUserLogin, request.follow);
        readDetail().catch(warnRefresh);
        return { followed: request.follow };
      case "request-review":
        await repo.requestReview(number, request.login, request.remove);
        break;
      case "update-branch": {
        const current = await repo.pull(number);
        if (current.head?.sha !== request.headSha) throw new ClientRequestError("The Gitea pull request head changed.");
        target.assertCurrent();
        await repo.updateBranch(number);
        break;
      }
      default:
        return assertNever(request);
    }
    // The mutation succeeded. An asynchronous detail refresh can temporarily race the instance's indexing.
    readDetail().catch(warnRefresh);
    return { ok: true };
  }

  async function repositoryRequest(request: Extract<GiteaRequest, { connectionId: string }>, windowId?: string) {
    const profileId = profileOf(windowId);
    const target = gitea.session(request.connectionId, profileId);
    const { api, connection, repository, assertCurrent } = target;
    const listIssues = async (
      type: "pulls" | "issues",
      query: {
        repository?: string;
        query?: string;
        state?: "open" | "closed" | "all";
        assigned?: boolean;
        created?: boolean;
        labels?: string;
        milestones?: string;
        author?: string;
        assignee?: string;
      },
    ) => {
      if (query.assignee && !query.repository)
        throw new ClientRequestError("Choose a repository to filter by a specific assignee.");
      const params = {
        type,
        q: query.query,
        state: query.state,
        assigned: query.assigned && !query.assignee ? true : undefined,
        created: query.created && !query.author ? true : undefined,
        labels: query.labels || undefined,
        milestones: query.milestones || undefined,
        created_by: query.author || (query.created ? connection.currentUserLogin : undefined),
      };
      const repo = query.repository ? repository(query.repository) : null;
      const result = repo
        ? await repo.issues({
            ...params,
            assigned_by: query.assignee || (query.assigned ? connection.currentUserLogin : undefined),
          })
        : await api.searchIssues(params);
      assertCurrent();
      return {
        partial: result.partial,
        items: result.items.flatMap((item) => {
          const name = query.repository || item.repository?.full_name || "";
          if (!giteaRepositoryInScope(name, connection.repositoryFilters)) return [];
          const path = type === "pulls" ? "pulls" : "issues";
          return [
            {
              ...item,
              repositoryName: name,
              html_url: `${connection.hostUrl}/${name}/${path}/${item.number}`,
              ...(type === "pulls" && {
                prKey: gitea.resolveReference(connection.id, String(item.number), name, profileId),
              }),
            },
          ];
        }),
      };
    };
    switch (request.operation) {
      case "repositories":
        return gitea.listRepositories(connection.id, profileId, request.search);
      case "branches": {
        const result = await repository(request.repository).branches();
        return { branches: result.items.map((branch) => branch.name), partial: result.partial };
      }
      case "reference":
        return { prKey: gitea.resolveReference(connection.id, request.reference, request.repository, profileId) };
      case "find-pulls":
        return listIssues("pulls", request);
      case "issues":
        return listIssues("issues", request);
      case "quickfix": {
        const result = await gitea.openQuickFix({ ...request, state: ctx.getState(), callerProfileId: profileId });
        assertCurrent();
        return activateWorkspace(result.workspace, windowId, profileId);
      }
      case "create-pull": {
        const workspace = ctx
          .getState()
          .workspaces.find((item) => item.id === request.workspaceId && item.profileId === profileId);
        if (!workspace) throw new ClientRequestError("Select a workspace in this profile.");
        const git = ctx.gitSnapshot(workspace, request.rootPath);
        const remote = git?.remotes?.origin;
        const match = remote && gitea.findConnectionForRemote(remote, profileId, [connection]);
        if (
          !git?.available ||
          !git.branch ||
          !match ||
          match.repository.toLowerCase() !== request.repository.toLowerCase()
        ) {
          throw new ClientRequestError("The checkout is not on the selected Gitea repository and branch.");
        }
        const summary = await gitea.createPullForBranch({ ...request, sourceBranch: git.branch, profileId });
        assertCurrent();
        if (workspace.quickfix?.connectionId === connection.id) {
          await store.mutate((draft) => {
            const current = draft.workspaces.find((item) => item.id === workspace.id && item.profileId === profileId);
            if (!current?.quickfix || current.quickfix.connectionId !== connection.id || current.cwd !== workspace.cwd)
              return;
            const checkout = current.review?.checkout || {
              mode: "linked-existing-workspace",
              rootPath: current.cwd,
              cacheRepoPath: "",
            };
            const review = gitea.reviewMetadata(summary, checkout, {
              parentWorkspaceId: current.review?.parentWorkspaceId,
            }) as unknown as ReviewInfo;
            const baseline = carryOverPrePrBaseline(current, review);
            current.review = baseline ? { ...review, sourceBaselineSha: baseline } : review;
            current.quickfix = null;
            current.name = `${summary.repository.fullName} #${summary.pullRequest.number}`;
            markWorkspaceWorked(draft, current.id);
          });
        }
        ctx.broadcastState();
        gitea
          .ensurePullRequestDetail(summary.prKey, { profileId, workspaces: ctx.getState().workspaces })
          .catch(warnRefresh);
        return {
          prKey: summary.prKey,
          pullRequestNumber: summary.pullRequest.number,
          url: summary.pullRequest.webUrl,
          title: summary.pullRequest.title,
        };
      }
      case "issue": {
        const repo = repository(request.repository);
        const [issue, comments] = await Promise.all([repo.issue(request.number), repo.comments(request.number)]);
        if (issue.pull_request) throw new ClientRequestError("This item is a Gitea pull request.");
        assertCurrent();
        return { issue, comments: comments.items, partial: comments.partial };
      }
      case "link-issue": {
        const repo = repository(request.repository);
        const item = request.unlink ? undefined : await repo.issue(request.number);
        if (!request.unlink && (!item || item.pull_request || item.number !== request.number))
          throw new ClientRequestError("Choose a Gitea issue to link.");
        await store.mutate((draft) => {
          assertCurrent();
          if (profileOf(windowId) !== profileId) throw new ClientRequestError("The viewer changed profiles.", 403);
          const workspace = draft.workspaces.find((entry) => entry.id === request.workspaceId);
          if (!workspace || workspace.kind !== "terminal" || workspace.profileId !== profileId || !workspace.cwd)
            throw new ClientRequestError("Choose a Git workspace in this profile.");
          const previous = workspace.giteaIssue;
          const same =
            previous?.connectionId === request.connectionId &&
            previous.repository.toLowerCase() === request.repository.toLowerCase() &&
            previous.number === request.number;
          if (previous && !same) throw new ClientRequestError("This workspace is linked to a different Gitea issue.");
          if (item) {
            if (!ctx.gitSnapshot(workspace)?.available)
              throw new ClientRequestError("Choose a workspace with an available Git checkout.");
            workspace.giteaIssue = {
              connectionId: request.connectionId,
              repository: request.repository,
              number: item.number,
              title: item.title,
              url: `${connection.hostUrl}/${request.repository}/issues/${item.number}`,
            };
          } else if (same) {
            delete workspace.giteaIssue;
          }
        });
        ctx.broadcastState();
        return { linked: !request.unlink };
      }
      case "milestones": {
        const result = await repository(request.repository).milestones();
        assertCurrent();
        return result;
      }
      case "get-issue-attachment": {
        const repo = repository(request.repository);
        const [issue, comment] = await Promise.all([
          repo.issue(request.number),
          request.commentId ? repo.issueComment(request.commentId) : undefined,
        ]);
        if (issue.pull_request || issue.number !== request.number) {
          throw new ClientRequestError("Choose an attachment on a Gitea issue.");
        }
        if (request.commentId) {
          const issuePath = comment?.issue_url ? URL.parse(comment.issue_url)?.pathname.toLowerCase() : undefined;
          const expected = `/${request.repository.toLowerCase()}/issues/${request.number}`;
          if (comment?.id !== request.commentId || !issuePath?.endsWith(expected)) {
            throw new ClientRequestError("The attachment comment is outside the selected Gitea issue.");
          }
        }
        const asset = request.commentId
          ? await repo.commentAttachment(request.commentId, request.attachmentId)
          : issue.assets?.find((item) => item.id === request.attachmentId);
        if (asset?.id !== request.attachmentId)
          throw new ClientRequestError("The attachment is outside the selected Gitea issue.");
        assertCurrent();
        const result = await repo.attachment(request.number, asset);
        assertCurrent();
        return result;
      }
      case "create-issue": {
        const repo = repository(request.repository);
        try {
          return await repo.createIssue({
            title: request.title,
            body: request.body,
            labels: request.labels,
            assignees: request.assignees,
          });
        } catch (error) {
          if (error instanceof GiteaHttpError && error.status < 500 && error.status !== 408) throw error;
          // No answer, or a server failure after the request was sent: the issue may exist.
          throw new Error(
            "Gitea may have accepted the issue creation. Check the repository before creating another issue.",
            { cause: error },
          );
        }
      }
      case "edit-issue":
      case "issue-comment":
      case "issue-attachment":
      case "set-labels": {
        const repo = repository(request.repository);
        const issue = await repo.issue(request.number);
        if (issue.pull_request) throw new ClientRequestError("This item is a Gitea pull request.");
        assertCurrent();
        if (request.operation === "set-labels") return repo.setLabels(request.number, request.labels);
        if (request.operation === "issue-attachment") {
          const bytes = Buffer.from(request.base64, "base64");
          if (!bytes.length || bytes.length > GITEA_ATTACHMENT_MAX_BYTES)
            throw new ClientRequestError("Choose a file up to 5 MB.");
          return repo.addAttachment(request.number, request.name, new Blob([bytes]));
        }
        if (request.operation === "issue-comment") {
          if (!request.body.trim()) throw new ClientRequestError("Write a comment before posting it.");
          return repo.comment(request.number, request.body);
        }
        const { title, body, state, assignees } = request;
        return repo.editIssue(request.number, { title, body, state, assignees });
      }
      case "labels":
        return repository(request.repository).labels();
      case "projects": {
        const repo = repository(request.repository);
        const info = await repo.get();
        const webUrl = `${connection.hostUrl}/${request.repository}/projects`;
        if (info.has_projects === false) return { available: false, disabled: true, webUrl };
        try {
          const projects = await repo.projects();
          assertCurrent();
          return { ...projects, available: true, webUrl };
        } catch (error) {
          if (error instanceof GiteaHttpError && error.status === 404) return { available: false, webUrl };
          throw error;
        }
      }
      case "project": {
        const repo = repository(request.repository);
        const [project, columns] = await Promise.all([
          repo.project(request.projectId),
          repo.projectColumns(request.projectId),
        ]);
        const items = await Promise.all(
          columns.items.map(async (column) => {
            const result = await repo.projectIssues(project.id, column.id);
            return {
              ...column,
              partial: result.partial,
              items: result.items.filter(
                (item) =>
                  !item.repository?.full_name ||
                  item.repository.full_name.toLowerCase() === request.repository.toLowerCase(),
              ),
            };
          }),
        );
        assertCurrent();
        return { project, columns: items, partial: columns.partial || items.some((entry) => entry.partial) };
      }
      case "move-project-issue": {
        const repo = repository(request.repository);
        const [issue, columns] = await Promise.all([
          repo.issue(request.number),
          repo.projectColumns(request.projectId),
        ]);
        if (!columns.items.some((column) => column.id === request.columnId)) {
          throw new ClientRequestError("This column does not belong to the Gitea project.");
        }
        assertCurrent();
        await repo.moveProjectIssue(request.projectId, issue.id, request.columnId);
        return { ok: true };
      }
      case "actions": {
        const repo = repository(request.repository);
        const repoInfo = await repo.get();
        assertCurrent();
        if (!repoInfo.has_actions) return { workflows: [], runs: [], partial: false, enabled: false };
        const [workflows, runs] = await Promise.all([
          repo.workflows(),
          repo.runs({
            head_sha: request.headSha,
            workflow: request.workflow,
            branch: request.branch,
            event: request.event,
            status: request.status,
          }),
        ]);
        assertCurrent();
        const supportsAttempts = Number(connection.version.split(".")[0]) >= 28;
        return {
          workflows,
          runs: runs.items,
          partial: runs.partial,
          enabled: true,
          canCancel: supportsAttempts,
          supportsAttempts,
        };
      }
      case "jobs":
        return repository(request.repository).jobs(request.runId);
      case "run-detail": {
        const repo = repository(request.repository);
        const [run, jobs] = await Promise.all([
          repo.run(request.runId, request.attempt),
          repo.jobs(request.runId, request.attempt),
        ]);
        if (
          run.id !== request.runId ||
          (request.attempt && request.attempt !== run.run_attempt) ||
          (request.expectedAttempt && request.expectedAttempt !== run.run_attempt) ||
          (request.expectedHeadSha && request.expectedHeadSha !== run.head_sha) ||
          jobs.items.some(
            (job) =>
              (job.run_id !== undefined && job.run_id !== run.id) ||
              (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt) ||
              (job.head_sha && job.head_sha !== run.head_sha),
          )
        )
          throw new ClientRequestError("The Gitea workflow run changed. Refresh Actions and select it again.");
        const latest = request.attempt ? run : await repo.run(request.runId);
        if (latest.id !== run.id || latest.run_attempt !== run.run_attempt || latest.head_sha !== run.head_sha)
          throw new ClientRequestError("The Gitea workflow run changed while its jobs were loading.");
        assertCurrent();
        return { run: latest, jobs: jobs.items, partial: jobs.partial };
      }
      case "cancel-run": {
        const repo = repository(request.repository);
        const run = await repo.run(request.runId);
        if (
          run.id !== request.runId ||
          run.run_attempt !== request.expectedAttempt ||
          run.head_sha !== request.expectedHeadSha ||
          run.status === "completed"
        ) {
          throw new ClientRequestError("The Gitea workflow run changed. Refresh Actions before cancelling it.");
        }
        assertCurrent();
        try {
          return await repo.cancelRun(run.id);
        } catch (error) {
          if (error instanceof GiteaHttpError && error.status === 404)
            throw new ClientRequestError("This Gitea instance does not expose run cancellation in its API.");
          throw error;
        }
      }
      case "job-log":
      case "rerun": {
        const repo = repository(request.repository);
        if (request.operation === "rerun") {
          const run = await repo.run(request.runId);
          if (
            run.id !== request.runId ||
            run.run_attempt !== request.expectedAttempt ||
            run.head_sha !== request.expectedHeadSha ||
            run.status !== "completed"
          )
            throw new ClientRequestError("The Gitea workflow run changed. Refresh Actions before rerunning it.");
        }
        if (request.jobId) {
          const attempt = request.operation === "job-log" ? request.attempt : undefined;
          const jobs = await repo.jobs(request.runId, attempt);
          if (!jobs.items.some((job) => job.id === request.jobId)) {
            throw new ClientRequestError("This Actions job does not belong to the selected run.");
          }
        }
        assertCurrent();
        if (request.operation === "rerun") return repo.rerun(request.runId, request);
        const log = await repo.jobLog(request.jobId);
        assertCurrent();
        return { ...log, text: stripVTControlCharacters(log.text) };
      }
      case "dispatch": {
        const repo = repository(request.repository);
        const workflows = await repo.workflows();
        if (!workflows.some((workflow) => workflow.id === request.workflow)) {
          throw new ClientRequestError("The Gitea workflow is no longer available.");
        }
        assertCurrent();
        await repo.dispatch(request.workflow, request.ref, request.inputs);
        return { ok: true };
      }
      default:
        return assertNever(request);
    }
  }

  return {
    async giteaDevelopmentSource(
      ref: ProviderIssueSource<"gitea">,
      target: ProviderIssueTarget<"gitea">,
      windowId: string | undefined,
      profileId: string,
    ): Promise<IssueDevelopmentSnapshot> {
      const session = gitea.session(ref.connectionId, profileId);
      const assertCurrent = () => {
        if (profileOf(windowId) !== profileId) throw new Error("The viewer changed profiles.");
        session.assertCurrent();
      };
      assertCurrent();
      const repo = session.repository(ref.repository);
      const repository = giteaRepositoryRef(session.connection.hostUrl, await repo.get());
      const remote = target.remoteUrl?.replace(/\/$/u, "");
      if (
        repository.fullName.toLowerCase() !== ref.repository.toLowerCase() ||
        repository.fullName.toLowerCase() !== target.repository.toLowerCase() ||
        (remote && remote !== repository.remoteUrl && `${remote}.git` !== repository.remoteUrl)
      ) {
        throw new Error("The destination does not match the selected Gitea repository.");
      }
      const url = `${session.connection.hostUrl}/${repository.fullName}/issues/${ref.number}`;
      const [issue, comments] = await Promise.all([repo.issue(ref.number), repo.comments(ref.number)]);
      assertCurrent();
      if (
        !Number.isSafeInteger(issue.id) ||
        issue.id <= 0 ||
        issue.pull_request ||
        issue.number !== ref.number ||
        issue.html_url?.toLowerCase() !== url.toLowerCase() ||
        (issue.repository && issue.repository.full_name.toLowerCase() !== repository.fullName.toLowerCase())
      ) {
        throw new Error("Gitea did not return the selected issue.");
      }
      const validComments = comments.items.filter((comment) => {
        if (!comment.issue_url) return true;
        const path = URL.parse(comment.issue_url)?.pathname.toLowerCase();
        return path?.endsWith(`/${repository.fullName.toLowerCase()}/issues/${ref.number}`) === true;
      });
      const attachments = [
        ...(issue.assets || []).map((asset) => ({ asset, commentId: undefined })),
        ...validComments.flatMap((comment) =>
          (comment.assets || []).map((asset) => ({ asset, commentId: comment.id })),
        ),
      ];
      return {
        issueKey: `${repository.fullName}#${ref.number}`,
        number: ref.number,
        repository: repository.fullName,
        title: issue.title,
        url,
        body: issue.body,
        status: issue.state,
        comments: validComments.map((comment) => ({
          author: comment.user?.login || "",
          createdAt: comment.created_at,
          body: comment.body,
        })),
        commentsPartial:
          comments.partial || validComments.length !== comments.items.length || issue.comments > validComments.length,
        attachments: attachments.map(({ asset, commentId }) => ({
          name: asset.name,
          size: asset.size,
          read: async () => {
            assertCurrent();
            const file = commentId ? await repo.commentAttachment(commentId, asset.id) : asset;
            if (file.id !== asset.id || file.uuid !== asset.uuid) {
              throw new Error("The Gitea attachment changed while loading the issue.");
            }
            const result = await repo.attachment(ref.number, file);
            assertCurrent();
            return { bytes: Buffer.from(result.data, "base64"), contentType: result.contentType };
          },
        })),
        assertCurrent,
        linkWorkspace: (workspace) => {
          if (workspace.review?.repository?.id !== repository.id) {
            throw new Error("The Gitea repository changed while preparing the checkout.");
          }
          workspace.giteaIssue = {
            connectionId: ref.connectionId,
            repository: repository.fullName,
            number: ref.number,
            title: issue.title.slice(0, 255),
            url,
          };
        },
      };
    },
    async giteaQuickFixCreateWorkspace(
      input: {
        connectionId: string;
        repository: string;
        baseBranch: string;
        newBranchName: string;
        initialCommit?: boolean;
        holdAgentTabs?: boolean;
        deferActivation?: boolean;
      },
      windowId?: string,
      accepted?: AcceptedQuickFixContext,
    ) {
      const profileId = accepted?.profileId ?? profileOf(windowId);
      const session = gitea.session(input.connectionId, profileId);
      accepted?.development?.assertCurrent();
      const result = await gitea.openQuickFix({
        ...input,
        state: ctx.getState(),
        callerProfileId: profileId,
        assertCurrent: accepted?.development?.assertCurrent,
      });
      session.assertCurrent();
      const workspace = normalizeWorkspace(result.workspace);
      if (input.holdAgentTabs) workspace.panels = holdAgentTabs(workspace.panels);
      if (accepted?.workItem) workspace.workItems = [accepted.workItem];
      return activateWorkspace(
        workspace as unknown as Record<string, unknown>,
        windowId,
        profileId,
        input.deferActivation,
        accepted,
      );
    },
    verifyGiteaConnection(input: GiteaConnectionInput, windowId?: string) {
      const { hostUrl, token } = inputToken(input, profileOf(windowId));
      return gitea.verifyConnection(hostUrl, token);
    },
    saveGiteaConnection(input: GiteaConnectionInput, windowId?: string) {
      const profileId = profileOf(windowId);
      return writeConnection(async () => {
        const { hostUrl, token, prior } = inputToken(input, profileId);
        const verified = await gitea.verifyConnection(hostUrl, token);
        if (profileOf(windowId) !== profileId) throw new ClientRequestError("The viewer changed profiles.");
        if (prior?.currentUserId && prior.currentUserId !== verified.userId) {
          throw new ClientRequestError("Add a new connection to connect a different Gitea account.");
        }
        const id = prior?.id || `gitea-${randomUUID()}`;
        const tokenRef = connectionSecretRef(id);
        const repositoryFilters = normalizeGiteaRepositoryFilters(input.repositoryFilters ?? prior?.repositoryFilters);
        if (input.repositoryFilters?.length && !repositoryFilters.length) {
          throw new ClientRequestError("Enter a repository filter as owner/repository, owner/*, or owner.");
        }
        const connection: GiteaConnection = {
          id,
          profileId,
          hostUrl,
          tokenRef,
          repositoryFilters,
          label: input.label || prior?.label || `${verified.login} @ ${new URL(hostUrl).host}`,
          enabled: input.enabled ?? prior?.enabled ?? true,
          currentUserId: verified.userId,
          currentUserLogin: verified.login,
          currentUserName: verified.name,
          version: verified.version,
          pollSeconds: input.pollSeconds ?? prior?.pollSeconds ?? settings().defaultPollSeconds,
          reviewRoot: input.reviewRoot ?? prior?.reviewRoot ?? "",
        };
        const priorSecret = credentialStore.getSecret(tokenRef);
        await credentialStore.setSecret(tokenRef, token);
        try {
          await store.mutate((draft) => {
            const list = draft.settings.integrations.gitea.connections;
            const index = list.findIndex((entry) => entry.id === id);
            if (index >= 0) list.splice(index, 1, connection);
            else list.push(connection);
          });
        } catch (error) {
          if (priorSecret) await credentialStore.setSecret(tokenRef, priorSecret);
          else await credentialStore.deleteSecret(tokenRef);
          throw error;
        }
        gitea.invalidateConnection(id);
        await ctx.ensureWorkspace(profileId);
        ctx.schedulePolling();
        ctx.refresh().catch(warnRefresh);
        ctx.broadcastState();
        return { connectionId: id, payload: ctx.getPayload() };
      });
    },
    deleteGiteaConnection(connectionId: string, windowId?: string) {
      const profileId = profileOf(windowId);
      return writeConnection(async () => {
        if (!findOwnedConnection(settings().connections, connectionId, profileId)) return { ok: true };
        await store.mutate((draft) => {
          draft.settings.integrations.gitea.connections = draft.settings.integrations.gitea.connections.filter(
            (connection) => connection.id !== connectionId,
          );
        });
        gitea.invalidateConnection(connectionId);
        await credentialStore.deleteSecret(connectionSecretRef(connectionId));
        ctx.schedulePolling();
        await ctx.refresh();
        ctx.broadcastState();
        return { ok: true, payload: ctx.getPayload() };
      });
    },
    giteaRequest(request: GiteaRequest, windowId?: string) {
      if (request.operation === "refresh") return ctx.refresh().then(() => ({ ok: true }));
      if (request.operation === "audit" || request.operation === "audit-stats") {
        const profileId = profileOf(windowId);
        const connectionIds = settings()
          .connections.filter((connection) => connection.profileId === profileId)
          .map((connection) => connection.id);
        const { operation, ...filters } = request;
        return Promise.resolve(
          operation === "audit"
            ? ctx.audit.query({ ...filters, connectionIds })
            : ctx.audit.getStats({ ...filters, connectionIds }),
        );
      }
      if ("prKey" in request) {
        const key = parseGiteaPullRequestKey(request.prKey);
        if (!key) throw new ClientRequestError("Invalid Gitea pull request key.");
        return pullRequest(request, windowId);
      }
      if ("connectionId" in request) return repositoryRequest(request, windowId);
      throw new ClientRequestError("Unknown Gitea operation.");
    },
  };
}
