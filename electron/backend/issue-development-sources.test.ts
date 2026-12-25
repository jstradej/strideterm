import { expect, test, vi } from "vitest";
import { createGitLabHandlers } from "./runtime-gitlab-handlers.js";
import { createGiteaHandlers } from "./runtime-gitea-handlers.js";
import type { WorkspaceState } from "../shared/types/state.js";

const branch = { baseBranch: "main", newBranchName: "issue-42" };
test("GitLab copies notes and project uploads, verifies freshness, and links the same project to the checkout", async () => {
  const connection = { id: "gl", profileId: "work", enabled: true, hostUrl: "https://gitlab.example" };
  const source = { provider: "gitlab" as const, connectionId: "gl", projectId: 45, iid: 42, expectedUpdatedAt: "v1" };
  const target = {
    ...branch,
    provider: "gitlab" as const,
    connectionId: "gl",
    projectId: "45",
    projectPath: "team/sub/project",
    remoteUrl: "https://gitlab.example/team/sub/project.git",
  };
  const notes = [
    { body: "![proof](/uploads/0123456789abcdef0123456789abcdef/log.png)", author: "A", createdAt: "now" },
  ];
  const download = vi.fn(async () => ({ bytes: Buffer.from("proof"), contentType: "image/png" }));
  const manager = {
    withDevelopmentConnection: (_id: string, current: () => unknown, action: () => unknown) => {
      current();
      return action();
    },
    withAuditConnection: (_id: string, _read: boolean, action: () => unknown) => action(),
    resolveProjectIssueScope: async () => ({
      connection,
      token: "test-token",
      project: { id: 45, path_with_namespace: target.projectPath },
    }),
    assertProjectIssueScopeUnchanged: vi.fn(),
    getGitLabIssueDetail: async () => ({
      issue: {
        ...source,
        project: target.projectPath,
        title: "Fix login",
        webUrl: "https://gitlab.example/team/sub/project/-/issues/42",
        updatedAt: "v1",
      },
      notes,
      notesPartial: true,
    }),
    buildGitLabIssueWorkspaceSource: async () => source,
    gl: { downloadProjectMarkdownFile: download },
  };
  const handlers = createGitLabHandlers({
    gitlab: manager,
    getViewerProfileId: () => "work",
    getState: () => ({
      profiles: [{ id: "work" }],
      settings: { integrations: { gitlab: { enabled: true, connections: [connection] } } },
    }),
  } as unknown as Parameters<typeof createGitLabHandlers>[0]);
  const load = (ref = source) => handlers.gitlabDevelopmentSource(ref, target, "agent-profile:work", "work");
  await expect(load({ ...source, expectedUpdatedAt: "older" })).rejects.toThrow("changed");
  const snapshot = await load();
  expect(snapshot).toMatchObject({ comments: notes, commentsPartial: true, issueKey: "team/sub/project#42" });
  const workspace = { quickfix: {} } as WorkspaceState;
  snapshot.linkWorkspace(workspace);
  expect(workspace.gitlabIssueSource).toEqual(source);
  expect(workspace.quickfix?.gitlabIssueSource).toEqual(source);
  await snapshot.attachments![0].read();
  expect(download).toHaveBeenCalledWith(connection, "test-token", 45, expect.objectContaining({ fileName: "log.png" }));
  connection.enabled = false;
  await expect(snapshot.attachments![0].read()).rejects.toThrow("not available");
  expect(download).toHaveBeenCalledTimes(1);
});

test("Gitea verifies the issue, comment attachments and repository identity before linking", async () => {
  const source = { provider: "gitea" as const, connectionId: "gt", repository: "team/app", number: 42 };
  const target = { ...branch, provider: "gitea" as const, connectionId: "gt", repository: "team/app" };
  const asset = { id: 12, uuid: "asset", name: "details.txt", size: 5 };
  const issue = {
    id: 50,
    number: 42,
    title: "Improve sign-in",
    html_url: "https://gitea.example/team/app/issues/42",
    comments: 2,
    pull_request: false,
  };
  const repo = {
    get: async () => ({ id: 9, full_name: "team/app" }),
    issue: async () => issue,
    comments: async () => ({
      items: [
        { id: 7, issue_url: issue.html_url, body: "Details", assets: [asset] },
        { id: 8, issue_url: "https://gitea.example/other/app/issues/42", body: "Foreign" },
      ],
    }),
    commentAttachment: vi.fn(async () => ({ ...asset })),
    attachment: vi.fn(async () => ({ data: Buffer.from("proof").toString("base64"), contentType: "text/plain" })),
  };
  const handlers = createGiteaHandlers({
    getViewerProfileId: () => "work",
    gitea: {
      session: () => ({
        connection: { hostUrl: "https://gitea.example" },
        assertCurrent: vi.fn(),
        repository: () => repo,
      }),
    },
  } as unknown as Parameters<typeof createGiteaHandlers>[0]);
  const load = () => handlers.giteaDevelopmentSource(source, target, "agent-profile:work", "work");
  const snapshot = await load();
  expect(snapshot.comments).toMatchObject([{ body: "Details" }]);
  expect(snapshot.commentsPartial).toBe(true);
  expect(() => snapshot.linkWorkspace({} as WorkspaceState)).toThrow("repository changed");
  const workspace = { review: { repository: { id: "9" } } } as WorkspaceState;
  snapshot.linkWorkspace(workspace);
  expect(workspace.giteaIssue).toMatchObject({ repository: "team/app", number: 42 });
  expect((await snapshot.attachments![0].read()).bytes).toEqual(Buffer.from("proof"));
  repo.commentAttachment.mockResolvedValueOnce({ ...asset, uuid: "different" });
  await expect(snapshot.attachments![0].read()).rejects.toThrow("attachment changed");
  expect(repo.attachment).toHaveBeenCalledOnce();
  issue.pull_request = true;
  await expect(load()).rejects.toThrow("selected issue");
});
