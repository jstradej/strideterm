import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createGiteaApi, GiteaHttpError } from "./gitea-api.js";
import { pollGiteaIssueActivity } from "./automations/gitea-issue-activity.js";
import type { GiteaConnection, WorkspaceState } from "../shared/types/state.js";
import type { GiteaActionRun, GiteaAttachment, GiteaLabel, GiteaProject, GiteaProjectColumn } from "./gitea-api.js";
import type { ReviewActivityEvent } from "./shared/review-activity.js";
import { createRuntime } from "./runtime.js";
import { giteaPullRequestKey } from "../shared/gitea-host.js";
import type { GiteaReviewRevision } from "../shared/gitea-requests.js";

const host = process.env.STRIDETERM_TEST_GITEA_URL;
const authorToken = process.env.STRIDETERM_TEST_GITEA_AUTHOR_TOKEN;
const reviewerToken = process.env.STRIDETERM_TEST_GITEA_REVIEWER_TOKEN;
const expectRunner = process.env.STRIDETERM_TEST_GITEA_RUNNER === "1";
const execFileAsync = promisify(execFile);

describe.skipIf(!host || !authorToken || !reviewerToken)("Gitea REST against a disposable instance", () => {
  it("reads and edits private issues, reviews a PR, dispatches Actions, and merges the reviewed revision", async () => {
    const endpoint = { hostUrl: host! };
    const api = createGiteaApi();
    const author = api.session(endpoint, authorToken!);
    const reviewer = api.session(endpoint, reviewerToken!);
    const [user, secondUser] = await Promise.all([author.user(), reviewer.user()]);
    const name = `strideterm-live-${randomUUID().slice(0, 8)}`;
    const repository = `${user.login}/${name}`;
    const repo = author.repo(repository);
    const reviewRepo = reviewer.repo(repository);

    async function setupRequest<T = void>(resource: string, method: string, body?: unknown, json = false): Promise<T> {
      const response = await fetch(`${author.host.apiBaseUrl}/${resource}`, {
        method,
        redirect: "error",
        headers: { Authorization: `token ${authorToken}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.ok, `${method} ${resource} returned ${response.status}`).toBe(true);
      if (json) return (await response.json()) as T;
      await response.body?.cancel();
      return undefined as T;
    }

    await setupRequest("user/repos", "POST", { name, auto_init: true, default_branch: "main", private: true });
    try {
      const repoPath = `repos/${repository}`;
      await setupRequest(`${repoPath}/collaborators/${secondUser.login}`, "PUT", { permission: "write" });
      await setupRequest(repoPath, "PATCH", { has_actions: true });
      await setupRequest(`${repoPath}/contents/.gitea/workflows/live.yml`, "POST", {
        message: "Add manual workflow",
        content: Buffer.from(
          "name: Live test\non: workflow_dispatch\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo verified\n",
        ).toString("base64"),
      });
      await setupRequest(`${repoPath}/contents/.gitea/workflows/cancel.yml`, "POST", {
        message: "Add cancellable workflow",
        content: Buffer.from(
          "name: Cancel test\non: workflow_dispatch\njobs:\n  queue:\n    runs-on: strideterm-test-unavailable\n    steps:\n      - run: echo pending\n",
        ).toString("base64"),
      });
      await setupRequest(`${repoPath}/contents/review.txt`, "POST", {
        new_branch: "review",
        message: "Add a line",
        content: Buffer.from("line to review\n").toString("base64"),
      });

      const { version } = await author.version();
      expect(version).toMatch(/^\d+\./u);
      expect((await author.repositories()).items.map((item) => item.full_name)).toContain(repository);
      expect((await repo.branches()).items.map((branch) => branch.name)).toContain("review");
      const issue = await repo.createIssue({ title: "Integration issue", body: "Issue description" });
      const reply = await reviewRepo.comment(issue.number, "Issue reply");
      expect((await repo.comments(issue.number)).items[0]?.body).toBe("Issue reply");
      const attachment = await repo.addAttachment(
        issue.number,
        "notes.txt",
        new Blob(["Live file attachment"], { type: "text/plain" }),
      );
      const commentAssetForm = new FormData();
      commentAssetForm.append("attachment", new Blob(["Live comment attachment"]), "reply.txt");
      const commentAssetResponse = await fetch(
        `${author.host.apiBaseUrl}/${repoPath}/issues/comments/${reply.id}/assets?name=reply.txt`,
        {
          method: "POST",
          headers: { Authorization: `token ${reviewerToken}` },
          body: commentAssetForm,
          redirect: "error",
        },
      );
      expect(commentAssetResponse.status).toBe(201);
      const commentAttachment = (await commentAssetResponse.json()) as GiteaAttachment;
      expect((await repo.issue(issue.number)).assets?.some((asset) => asset.id === attachment.id)).toBe(true);
      expect((await repo.editIssue(issue.number, { state: "closed" })).state).toBe("closed");
      expect((await repo.issues({ state: "closed", type: "issues" })).items.map((item) => item.number)).toContain(
        issue.number,
      );
      const pollConnection: GiteaConnection = {
        id: "live",
        hostUrl: author.host.hostUrl,
        label: "Live",
        profileId: "default",
        currentUserId: String(user.id),
        currentUserLogin: user.login,
        currentUserName: user.login,
        enabled: true,
        version,
        pollSeconds: 60,
        tokenRef: "",
        repositoryFilters: [repository],
        reviewRoot: "",
      };
      const pollIssues = (cursor?: Awaited<ReturnType<typeof pollGiteaIssueActivity>>["cursor"]) =>
        pollGiteaIssueActivity(repo, repository, pollConnection, cursor, new Date(), () => {});
      const baseline = await pollIssues();
      expect(baseline.events).toEqual([]);
      const deltaIssue = await repo.createIssue({ title: "Issue for automation" });
      const label = await setupRequest<GiteaLabel>(
        `${repoPath}/labels`,
        "POST",
        { name: "live-event", color: "ff0000" },
        true,
      );
      const additionalLabel = await setupRequest<GiteaLabel>(
        `${repoPath}/labels`,
        "POST",
        { name: "live-pr-label", color: "0000ff" },
        true,
      );
      await repo.setLabels(deltaIssue.number, [label.id]);
      await repo.editIssue(deltaIssue.number, { assignees: [secondUser.login] });
      await reviewRepo.comment(deltaIssue.number, "Body must remain outside the event");
      await repo.editIssue(deltaIssue.number, { state: "closed" });
      await repo.editIssue(deltaIssue.number, { state: "open" });
      const delta = await pollIssues(baseline.cursor);
      expect(
        delta.events
          .filter((event) => event.issue?.number === deltaIssue.number)
          .map((event) => event.kind)
          .sort(),
      ).toEqual([
        "issue-assigned",
        "issue-closed",
        "issue-labeled",
        "issue-new",
        "issue-new-comment",
        "issue-reopened",
      ]);
      expect(JSON.stringify(delta.events)).not.toContain("Body must remain outside the event");
      expect(
        (await repo.issues({ state: "all", type: "issues", assigned_by: secondUser.login })).items.map(
          (item) => item.number,
        ),
      ).toEqual([deltaIssue.number]);
      expect((await pollIssues(delta.cursor)).events).toEqual([]);

      if (Number(version.split(".")[0]) >= 28) {
        await setupRequest(repoPath, "PATCH", { has_projects: true });
        const project = await setupRequest<GiteaProject>(`${repoPath}/projects`, "POST", { title: "Live board" }, true);
        const first = await setupRequest<GiteaProjectColumn>(
          `${repoPath}/projects/${project.id}/columns`,
          "POST",
          { title: "Inbox" },
          true,
        );
        const second = await setupRequest<GiteaProjectColumn>(
          `${repoPath}/projects/${project.id}/columns`,
          "POST",
          { title: "Done" },
          true,
        );
        await setupRequest(`${repoPath}/projects/${project.id}/columns/${first.id}/issues/${issue.id}`, "POST");
        expect((await repo.projects()).items).toContainEqual(expect.objectContaining({ id: project.id }));
        expect((await repo.projectColumns(project.id)).items).toContainEqual(expect.objectContaining({ id: first.id }));
        expect((await repo.projectIssues(project.id, first.id)).items).toContainEqual(
          expect.objectContaining({ id: issue.id }),
        );
        await repo.moveProjectIssue(project.id, issue.id, second.id);
        expect((await repo.projectIssues(project.id, second.id)).items).toContainEqual(
          expect.objectContaining({ id: issue.id }),
        );
      } else {
        await expect(repo.projects()).rejects.toMatchObject({ status: 404 });
      }

      const pull = await repo.createPull({ title: "Live review", body: "", base: "main", head: "review" });
      const head = pull.head!.sha;
      expect((await repo.pulls()).items.map((item) => item.number)).toContain(pull.number);
      expect((await repo.files(pull.number)).items[0]?.filename).toBe("review.txt");
      expect(await repo.diff(pull.number)).toContain("+line to review");
      expect((await repo.commits(pull.number)).items.map((item) => item.sha)).toContain(head);
      await repo.requestReview(pull.number, secondUser.login);
      expect((await repo.pull(pull.number)).requested_reviewers?.map((item) => item.login)).toContain(secondUser.login);
      await reviewRepo.follow(pull.number, secondUser.login, true);
      expect(await reviewRepo.followed(pull.number)).toBe(true);
      await reviewRepo.follow(pull.number, secondUser.login, false);
      expect(await reviewRepo.followed(pull.number)).toBe(false);
      const review = await reviewRepo.review(pull.number, {
        event: "APPROVED",
        body: "Approved",
        commit_id: head,
        comments: [{ path: "review.txt", body: "Inline review", old_position: 0, new_position: 1 }],
      });
      const [inline] = await repo.reviewComments(pull.number, review.id);
      expect(inline?.body).toBe("Inline review");
      await repo.resolveComment(inline!.id, true);
      expect((await repo.reviewComments(pull.number, review.id))[0]?.resolver?.login).toBe(user.login);

      const workflows = await repo.workflows();
      const workflow = workflows.find((item) => item.path.endsWith("/live.yml"));
      expect(workflow).toBeDefined();
      await repo.dispatch(workflow!.id, "refs/heads/main", {});
      const readDispatched = async () => (await repo.runs()).items.find((item) => item.conclusion !== "cancelled");
      await expect.poll(readDispatched).toBeTruthy();
      const run = await readDispatched();
      expect(run?.event).toBe("workflow_dispatch");
      expect((await repo.jobs(run!.id)).items[0]?.name).toBe("verify");
      await verifyRuntime(repository, pull.number, head, {
        number: issue.number,
        otherIssueNumber: deltaIssue.number,
        attachmentId: attachment.id,
        commentId: reply.id,
        commentAttachmentId: commentAttachment.id,
        runId: run!.id,
        labels: [label.id, additionalLabel.id],
        reviewer: secondUser.login,
        supportsAddAssignees: Number(version.split(".")[0]) >= 28,
      });
      await expect
        .poll(
          async () => {
            if (!(await repo.pull(pull.number)).mergeable) return 405;
            try {
              await repo.merge(pull.number, "merge", "0".repeat(40));
              return 200;
            } catch (error) {
              if (!(error instanceof GiteaHttpError)) throw error;
              return error.status;
            }
          },
          { timeout: 15_000 },
        )
        .toBe(409);
      await expect
        .poll(
          async () => {
            const current = await repo.pull(pull.number);
            if (current.merged) return true;
            if (!current.mergeable) return false;
            try {
              await repo.merge(pull.number, "merge", head);
            } catch (error) {
              if (!(error instanceof GiteaHttpError) || error.status !== 405) throw error;
            }
            return (await repo.pull(pull.number)).merged;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    } finally {
      await setupRequest(`repos/${repository}`, "DELETE");
    }
  });
});

async function verifyRuntime(
  repository: string,
  number: number,
  head: string,
  fixture: {
    number: number;
    otherIssueNumber: number;
    attachmentId: number;
    commentId: number;
    commentAttachmentId: number;
    runId: number;
    labels: [number, number];
    reviewer: string;
    supportsAddAssignees: boolean;
  },
) {
  const issueNumber = fixture.number;
  const root = await mkdtemp(path.join(os.tmpdir(), "strideterm-gitea-live-"));
  vi.stubEnv("STRIDETERM_DATA_DIR", root);
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    runtime = await createRuntime({ userDataPath: root, deferInitialRefresh: true });
    const saved = await runtime.saveGiteaConnection({
      hostUrl: host!,
      pat: reviewerToken!,
      repositoryFilters: [repository],
      reviewRoot: path.join(root, "review"),
    });
    const repoTarget = { connectionId: saved.connectionId, repository };
    const download = (input: { attachmentId: number; number: number; commentId?: number }) =>
      runtime!.giteaRequest({ operation: "get-issue-attachment", ...repoTarget, ...input });
    await expect(download({ number: issueNumber, attachmentId: fixture.attachmentId })).resolves.toMatchObject({
      fileName: "notes.txt",
      data: Buffer.from("Live file attachment").toString("base64"),
    });
    await expect(
      download({ number: issueNumber, commentId: fixture.commentId, attachmentId: fixture.commentAttachmentId }),
    ).resolves.toMatchObject({
      fileName: "reply.txt",
      data: Buffer.from("Live comment attachment").toString("base64"),
    });
    await expect(download({ number: fixture.otherIssueNumber, attachmentId: fixture.attachmentId })).rejects.toThrow(
      "outside the selected Gitea issue",
    );
    await expect(
      download({
        number: fixture.otherIssueNumber,
        commentId: fixture.commentId,
        attachmentId: fixture.commentAttachmentId,
      }),
    ).rejects.toThrow("outside the selected Gitea issue");
    await expect(
      runtime.giteaRequest({ operation: "run-detail", ...repoTarget, runId: fixture.runId }),
    ).resolves.toMatchObject({ run: { id: fixture.runId }, jobs: [expect.objectContaining({ name: "verify" })] });
    await expect(
      runtime.giteaRequest({
        operation: "run-detail",
        ...repoTarget,
        runId: fixture.runId,
        expectedHeadSha: "0".repeat(40),
      }),
    ).rejects.toThrow("workflow run changed");
    const prKey = giteaPullRequestKey(saved.connectionId, repository, number);
    await runtime.giteaRequest({ operation: "refresh" });
    expect(runtime.getPayload().gitea.inbox.recentlyUpdated).toContainEqual(expect.objectContaining({ prKey }));
    expect(JSON.stringify(runtime.getPayload()).includes(reviewerToken!)).toBe(false);
    const detail = (await runtime.giteaRequest({ operation: "pull", prKey })) as {
      pullRequest: { title: string };
      giteaRevision: GiteaReviewRevision;
      contentVersion: number;
    };
    expect(detail).toMatchObject({
      pullRequest: { headSha: head },
      giteaRevision: { headSha: head },
      threads: expect.arrayContaining([expect.objectContaining({ filePath: "review.txt", status: "resolved" })]),
    });
    const edit = {
      operation: "edit-pull" as const,
      prKey,
      revision: detail.giteaRevision,
      contentVersion: detail.contentVersion,
      body: "Edited through the local runtime.",
    };
    const updated = (await runtime.giteaRequest(edit)) as { contentVersion: number; body: string };
    expect(updated.body).toBe(edit.body);
    await expect(runtime.giteaRequest({ ...edit, body: "Stale edit" })).rejects.toThrow("pull request changed");
    const rename = {
      operation: "edit-pull" as const,
      prKey,
      revision: detail.giteaRevision,
      contentVersion: updated.contentVersion,
      expectedTitle: detail.pullRequest.title,
      title: "Updated live review",
    };
    await expect(runtime.giteaRequest(rename)).resolves.toMatchObject({ title: rename.title });
    await expect(runtime.giteaRequest({ ...rename, title: "Stale title" })).rejects.toThrow("pull request changed");
    const addLabels = { operation: "add-pull-labels" as const, prKey, revision: edit.revision };
    for (const [index, label] of fixture.labels.entries()) {
      await expect(runtime.giteaRequest({ ...addLabels, labels: [label] })).resolves.toMatchObject({
        labels: expect.arrayContaining(fixture.labels.slice(0, index + 1).map((id) => expect.objectContaining({ id }))),
      });
    }
    const addAssignees = {
      operation: "add-pull-assignees" as const,
      prKey,
      revision: edit.revision,
      assignees: [fixture.reviewer],
    };
    if (fixture.supportsAddAssignees) {
      await expect(runtime.giteaRequest(addAssignees)).resolves.toMatchObject({ assignees: [fixture.reviewer] });
      const owner = repository.split("/")[0];
      await expect(runtime.giteaRequest({ ...addAssignees, assignees: [owner] })).resolves.toMatchObject({
        assignees: expect.arrayContaining([owner, fixture.reviewer]),
      });
    } else {
      await expect(runtime.giteaRequest(addAssignees)).rejects.toThrow("did not expose additive assignment");
    }
    await expect(
      runtime.giteaRequest({ operation: "pull-action", prKey, revision: edit.revision, action: "close" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.giteaRequest({
        operation: "comment",
        prKey,
        body: "Unpinned line",
        threadId: "issue-1",
        filePath: "review.txt",
        lineNumber: 1,
        lineSide: "right",
      }),
    ).rejects.toThrow("Choose a line on the current Gitea diff");
    await expect(
      runtime.giteaRequest(
        {
          operation: "issue",
          connectionId: saved.connectionId,
          repository,
          number: issueNumber,
        },
        "closed-window",
      ),
    ).rejects.toThrow("viewer is no longer available");

    const authorRepo = createGiteaApi().session({ hostUrl: host! }, authorToken!).repo(repository);
    const notes = await Promise.all([
      authorRepo.comment(number, "First PR notification"),
      authorRepo.comment(number, "Second PR notification"),
    ]);
    await runtime.giteaRequest({ operation: "refresh" });
    const reviewEvents = () =>
      (runtime!.getPayload().gitea.reviewActivity as ReviewActivityEvent[]).filter(
        (activity) => activity.kind === "pr-new-comment" && activity.prKey === prKey,
      );
    const newComments = reviewEvents();
    for (const note of notes) {
      expect(newComments).toContainEqual(
        expect.objectContaining({
          id: `${prKey}:pr-new-comment:${note.id}`,
          body: note.body,
          commentTarget: { kind: "gitea-issue-comment", commentId: String(note.id) },
        }),
      );
    }
    await runtime.giteaRequest({ operation: "refresh" });
    expect(reviewEvents()).toHaveLength(2);
    const checkout = (await runtime.giteaRequest({ operation: "open", prKey })) as { workspaceId: string };
    const workspace = runtime.getPayload().appState.workspaces.find((item) => item.id === checkout.workspaceId);
    expect(workspace?.review).toMatchObject({ provider: "gitea", prKey });
    expect((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace!.cwd })).stdout.trim()).toBe(head);
    expect(await readFile(path.join(workspace!.cwd, "review.txt"), "utf8")).toContain("line to review");
    await expect(runtime.giteaRequest({ operation: "pull", prKey })).resolves.toMatchObject({
      giteaCheckpointComplete: true,
      changedFiles: [{ path: "review.txt", reviewFileFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
    });
    const window = await runtime.createWindowSlot("default");
    const author = createGiteaApi().session({ hostUrl: host! }, authorToken!);
    await runtime.setAutomationsPaused({ paused: true });
    await runtime.createAutomation(
      {
        parentWorkspaceId: checkout.workspaceId,
        name: "Live Gitea check outcomes",
        definition: {
          enabled: true,
          trigger: {
            type: "event",
            source: "gitea",
            kinds: ["pr-checks-failed", "pr-checks-passed"],
            connectionId: repoTarget.connectionId,
            repositories: [repository],
            role: "any",
          },
          executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
          prompt: "Check outcome",
          location: "automation",
          policy: { maxRunMinutes: 5, maxRunsPerHour: 6, subjectCooldownMinutes: 0, catchUp: "skip" },
        },
      },
      window.id,
    );
    await runtime.giteaRequest({ operation: "follow", prKey, follow: true });
    const checkOutcomes = () =>
      (runtime!.getPayload().gitea.reviewActivity as ReviewActivityEvent[]).filter(
        (event) => event.prKey === prKey && ["pr-checks-failed", "pr-checks-passed"].includes(event.kind),
      );
    for (const [state, expected] of [
      ["pending", []],
      ["failure", ["pr-checks-failed"]],
      ["success", ["pr-checks-failed", "pr-checks-passed"]],
      ["success", ["pr-checks-failed", "pr-checks-passed"]],
    ] as const) {
      const posted = await fetch(`${author.host.apiBaseUrl}/repos/${repository}/statuses/${head}`, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `token ${authorToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ state, context: "strideterm-live-check" }),
      });
      expect(posted.ok).toBe(true);
      await posted.body?.cancel();
      await runtime.giteaRequest({ operation: "refresh" });
      expect(
        checkOutcomes()
          .map((event) => event.kind)
          .sort(),
      ).toEqual(expected);
    }

    const actionTarget = { workspaceId: checkout.workspaceId, prKey };
    expect(await runtime.prepareReviewPrAction(actionTarget, window.id)).toMatchObject({
      snapshot: { provider: "gitea", source: { sha: head }, supportedActions: expect.arrayContaining(["close"]) },
    });
    for (const [action, expected] of [
      ["set_draft", { state: "open", isDraft: true }],
      ["set_ready", { state: "open", isDraft: false }],
      ["close", { state: "closed", isDraft: false }],
      ["reopen", { state: "open", isDraft: false }],
    ] as const) {
      if (action === "close") {
        await expect.poll(async () => (await author.repo(repository).pull(number)).mergeable).toBe(true);
      }
      expect(await runtime.prepareReviewPrAction({ ...actionTarget, action }, window.id)).toEqual({ proposed: true });
      const proposal = runtime.getPayload().reviewPrActions.pending.find((item) => item.action === action);
      expect(proposal?.snapshot.source.sha).toBe(head);
      expect(
        await runtime.confirmReviewPrAction({ proposalId: proposal!.proposalId, approved: true }, window.id),
      ).toMatchObject({ status: "started" });
      await expect
        .poll(async () => runtime!.prepareReviewPrAction(actionTarget, window.id), { timeout: 15_000 })
        .toMatchObject({ snapshot: expected });
    }
    const branch = (await runtime.giteaRequest({
      operation: "quickfix",
      connectionId: saved.connectionId,
      repository,
      issueNumber,
      baseBranch: "main",
      newBranchName: `fix/issue-${issueNumber}`,
    })) as { workspaceId: string };
    const quickfix = runtime.getPayload().appState.workspaces.find((item) => item.id === branch.workspaceId);
    expect(quickfix?.giteaIssue).toMatchObject({ connectionId: saved.connectionId, repository, number: issueNumber });
    expect(quickfix?.quickfix).toMatchObject({ branchName: `fix/issue-${issueNumber}`, repositoryName: repository });
    expect((await execFileAsync("git", ["branch", "--show-current"], { cwd: quickfix!.cwd })).stdout.trim()).toBe(
      `fix/issue-${issueNumber}`,
    );
    await writeFile(path.join(quickfix!.cwd, "issue-fix.txt"), "issue fix\n");
    await execFileAsync("git", ["add", "issue-fix.txt"], { cwd: quickfix!.cwd });
    await execFileAsync(
      "git",
      ["-c", "user.name=Gitea live test", "-c", "user.email=gitea-live@example.invalid", "commit", "-m", "Fix issue"],
      { cwd: quickfix!.cwd },
    );
    const pushed = await runtime.startReviewGitOperation({ kind: "push", workspaceId: quickfix!.id }, window.id);
    await expect
      .poll(() => runtime!.getPayload().reviewGit.lastRuns.find((run) => run.operationId === pushed.operationId), {
        timeout: 10_000,
      })
      .toMatchObject({ state: "succeeded", result: { status: "pushed" } });
    const created = (await runtime.giteaRequest(
      {
        operation: "create-pull",
        connectionId: saved.connectionId,
        repository,
        workspaceId: quickfix!.id,
        targetBranch: "main",
        title: "Work from an issue",
        body: `Closes #${issueNumber}`,
        draft: true,
      },
      window.id,
    )) as { prKey: string };
    expect(created.prKey).not.toBe(prKey);
    await expect(runtime.giteaRequest({ operation: "pull", prKey: created.prKey })).resolves.toMatchObject({
      pullRequest: { draft: true, body: `Closes #${issueNumber}` },
    });
    expect(runtime.getPayload().appState.workspaces.find((item) => item.id === quickfix!.id)).toMatchObject({
      quickfix: null,
      review: { prKey: created.prKey },
      giteaIssue: { number: issueNumber },
    });
    const actionsTarget = { connectionId: saved.connectionId, repository };
    const catalog = (await runtime.giteaRequest({ operation: "actions", ...actionsTarget })) as {
      canCancel?: boolean;
      supportsAttempts?: boolean;
      workflows: { id: string; path: string }[];
    };
    const filter = { operation: "actions" as const, ...actionsTarget, branch: "main", event: "workflow_dispatch" };
    await expect(runtime.giteaRequest(filter)).resolves.toMatchObject({
      runs: [expect.objectContaining({ id: fixture.runId })],
    });
    await expect(runtime.giteaRequest({ ...filter, branch: "missing-branch" })).resolves.toMatchObject({ runs: [] });
    if (expectRunner) {
      const run = () => author.repo(repository).run(fixture.runId);
      await expect.poll(async () => (await run()).conclusion, { timeout: 35_000 }).toBe("success");
      await expect(runtime.giteaRequest({ ...filter, status: "success" })).resolves.toMatchObject({
        runs: [expect.objectContaining({ id: fixture.runId })],
      });
      const firstAttempt = await run();
      const [job] = (await author.repo(repository).jobs(fixture.runId)).items;
      const logRequest = { operation: "job-log" as const, ...actionsTarget, runId: fixture.runId, jobId: job.id };
      await expect(runtime.giteaRequest(logRequest)).resolves.toMatchObject({
        text: expect.stringContaining("verified"),
      });
      await expect(
        runtime.giteaRequest({
          operation: "rerun",
          ...actionsTarget,
          runId: fixture.runId,
          expectedAttempt: firstAttempt.run_attempt,
          expectedHeadSha: firstAttempt.head_sha,
        }),
      ).resolves.toMatchObject({ id: fixture.runId });
      if (catalog.supportsAttempts) {
        await expect.poll(async () => (await run()).run_attempt).toBe(firstAttempt.run_attempt + 1);
        await expect(
          runtime.giteaRequest({
            operation: "run-detail",
            ...actionsTarget,
            runId: fixture.runId,
            attempt: firstAttempt.run_attempt,
            expectedHeadSha: firstAttempt.head_sha,
          }),
        ).resolves.toMatchObject({
          run: { run_attempt: firstAttempt.run_attempt, conclusion: "success" },
          jobs: [expect.objectContaining({ id: job.id, name: "verify" })],
        });
        await expect(runtime.giteaRequest({ ...logRequest, attempt: firstAttempt.run_attempt })).resolves.toMatchObject(
          { text: expect.stringContaining("verified") },
        );
      }
    }
    if (catalog.canCancel) {
      const workflow = catalog.workflows.find((item) => item.path.endsWith("/cancel.yml"));
      expect(workflow).toBeDefined();
      await runtime.giteaRequest({
        operation: "dispatch",
        ...actionsTarget,
        workflow: workflow!.id,
        ref: "main",
        inputs: {},
      });
      const readRun = async () => {
        const value = (await runtime!.giteaRequest({ operation: "actions", ...actionsTarget })) as {
          runs: GiteaActionRun[];
        };
        return value.runs.find((run) => run.id !== fixture.runId);
      };
      await expect.poll(readRun).toBeTruthy();
      const pending = (await readRun())!;
      await expect(
        runtime.giteaRequest({
          operation: "cancel-run",
          ...actionsTarget,
          runId: pending.id,
          expectedAttempt: pending.run_attempt + 1,
          expectedHeadSha: pending.head_sha,
        }),
      ).rejects.toThrow("workflow run changed");
      await runtime.giteaRequest({
        operation: "cancel-run",
        ...actionsTarget,
        runId: pending.id,
        expectedAttempt: pending.run_attempt,
        expectedHeadSha: pending.head_sha,
      });
      await expect.poll(readRun).toMatchObject({ status: "completed", conclusion: "cancelled" });
    }
    const jiraProfile = "jira-gitea-live";
    await runtime.saveProfile({ id: jiraProfile, name: "Jira Gitea live" });
    const jiraWindow = await runtime.createWindowSlot(jiraProfile);
    const jiraConnection = await runtime.saveGiteaConnection(
      {
        hostUrl: host!,
        pat: reviewerToken!,
        repositoryFilters: [repository],
      },
      jiraWindow.id,
    );
    await expect(
      runtime.giteaQuickFixListRepos({ connectionId: jiraConnection.connectionId }, jiraProfile),
    ).resolves.toMatchObject({
      repositories: expect.arrayContaining([expect.objectContaining({ fullName: repository })]),
    });
    await expect(
      runtime.giteaQuickFixListBranches({ connectionId: jiraConnection.connectionId, repository }, jiraProfile),
    ).resolves.toMatchObject({ branches: expect.arrayContaining(["main"]) });
    await expect(
      runtime.giteaQuickFixListRepos({ connectionId: jiraConnection.connectionId }, "default"),
    ).rejects.toThrow("another profile");

    const workItem: NonNullable<WorkspaceState["workItems"]>[number] = {
      ref: { provider: "jira", connectionId: "jira-live-fixture", issueId: "202", issueKey: "TEST-202" },
      summary: "Jira issue for the branch",
      status: "Open",
    };
    const acceptedBranch = await runtime.giteaQuickFixCreateWorkspace(
      {
        connectionId: jiraConnection.connectionId,
        repository,
        baseBranch: "main",
        newBranchName: "fix/jira-context",
        deferActivation: true,
        holdAgentTabs: true,
      },
      "closed-window",
      { profileId: jiraProfile, workItem },
    );
    expect(
      runtime.getPayload().appState.workspaces.find((item) => item.id === acceptedBranch.workspaceId),
    ).toMatchObject({ profileId: jiraProfile, workItems: [workItem] });
    await runtime.deleteGiteaConnection(jiraConnection.connectionId, jiraWindow.id);
    const authorProfile = "gitea-live-author";
    await runtime.saveProfile({ id: authorProfile, name: "Gitea author" });
    const authorWindow = await runtime.createWindowSlot(authorProfile);
    const authorConnection = await runtime.saveGiteaConnection(
      { hostUrl: host!, pat: authorToken!, repositoryFilters: [repository] },
      authorWindow.id,
    );
    const authorKey = giteaPullRequestKey(authorConnection.connectionId, repository, number);
    const authorCwd = path.join(root, "author-workspace");
    await execFileAsync("git", ["clone", "--no-hardlinks", workspace!.cwd, authorCwd]);
    await execFileAsync("git", ["checkout", "-B", "review", head], { cwd: authorCwd });
    await execFileAsync("git", ["remote", "set-url", "origin", `${author.host.hostUrl}/${repository}.git`], {
      cwd: authorCwd,
    });
    const authorWorkspace = await runtime.createWorkspaceFromDirectory(
      authorProfile,
      authorCwd,
      "Existing checkout",
      authorWindow.id,
    );
    await runtime.activateWorkspaceInWindow(authorWorkspace.workspaceId, authorWindow.id);
    await runtime.refreshGitState(authorWorkspace.workspaceId, { force: true }, authorWindow.id);
    const getMatch = async () => {
      await runtime!.giteaRequest({ operation: "refresh" }, authorWindow.id);
      const payload = runtime!.getPayload();
      const summary = payload.gitea.inbox.recentlyUpdated.find((item) => item.prKey === authorKey);
      const git = payload.git.workspaces[authorWorkspace.workspaceId] as
        { branch?: string; remotes?: { origin?: string }; error?: string } | undefined;
      const entry = payload.appState.workspaces.find((item) => item.id === authorWorkspace.workspaceId);
      return {
        summary: {
          workspaceId: summary?.existingWorkspaceId,
          role: summary?.role,
        },
        git: { branch: git?.branch, origin: git?.remotes?.origin, error: git?.error ?? "" },
        workspace: { kind: entry?.kind, profileId: entry?.profileId, cwd: entry?.cwd },
      };
    };
    const link = { operation: "open" as const, prKey: authorKey, workspaceId: authorWorkspace.workspaceId };
    await expect.poll(getMatch, { timeout: 5_000 }).toEqual({
      summary: { workspaceId: authorWorkspace.workspaceId, role: "author" },
      git: { branch: "review", origin: `${author.host.hostUrl}/${repository}.git`, error: "" },
      workspace: { kind: "terminal", profileId: authorProfile, cwd: authorCwd },
    });
    await execFileAsync("git", ["checkout", "-B", "other-branch", head], { cwd: authorCwd });
    await expect(runtime.giteaRequest(link, authorWindow.id)).rejects.toThrow("no longer checks out the source branch");
    await execFileAsync("git", ["checkout", "review"], { cwd: authorCwd });
    await expect(runtime.giteaRequest(link, authorWindow.id)).resolves.toMatchObject({
      workspaceId: authorWorkspace.workspaceId,
    });
    expect(
      runtime.getPayload().appState.workspaces.find((item) => item.id === authorWorkspace.workspaceId),
    ).toMatchObject({
      cwd: authorCwd,
      review: { provider: "gitea", prKey: authorKey, checkout: { mode: "linked-existing-workspace" } },
    });
    const issueLink = {
      operation: "link-issue" as const,
      repository,
      number: issueNumber,
      connectionId: authorConnection.connectionId,
      workspaceId: authorWorkspace.workspaceId,
    };
    await expect(runtime.giteaRequest(issueLink, authorWindow.id)).resolves.toEqual({ linked: true });
    const linkedIssue = () =>
      runtime!.getPayload().appState.workspaces.find((item) => item.id === authorWorkspace.workspaceId)?.giteaIssue;
    expect(linkedIssue()).toMatchObject({ repository, number: issueNumber });
    await expect(
      runtime.giteaRequest({ ...issueLink, number: fixture.otherIssueNumber }, authorWindow.id),
    ).rejects.toThrow("different Gitea issue");
    await expect(runtime.giteaRequest({ ...issueLink, unlink: true }, authorWindow.id)).resolves.toEqual({
      linked: false,
    });
    expect(linkedIssue()).toBeUndefined();
    await runtime.deleteGiteaConnection(saved.connectionId);
    await expect(runtime.giteaRequest({ operation: "pull", prKey })).rejects.toThrow("not found");
  } finally {
    await runtime?.stop();
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  }
}
