import { describe, expect, it, vi } from "vitest";
import { eventTriggerSchema } from "../../shared/automation.js";
import type { AppState, GitLabConnection } from "../../shared/types/state.js";
import { automationEventSubject, matchesAutomationEvent } from "./automation-event-router.js";
import { gitLabIssuePollScope, planGitLabIssuePolling, pollGitLabIssueActivity } from "./gitlab-issue-polling.js";

const project = "workspace/subgroup/issues";
const connection: GitLabConnection = {
  id: "gl-1",
  profileId: "profile-1",
  enabled: true,
  hostUrl: "https://gitlab.example.test/prefix",
  label: "GitLab",
  currentUserId: "10",
  projectFilters: ["workspace/subgroup"],
};
const trigger = eventTriggerSchema.parse({
  type: "event",
  source: "gitlab",
  kinds: ["issue-new-comment"],
  repositories: [project],
});
const target = {
  repositoryName: project,
  profileId: "profile-1",
  connectionId: connection.id,
  scope: gitLabIssuePollScope(connection),
  kinds: trigger.kinds,
};
const baseline = new Date("2026-04-20T13:00:00Z");
const next = new Date("2026-04-20T13:02:00Z");

describe("GitLab issue automation", () => {
  it("requires a GitLab project path, supports subgroups and rejects mixed issue and MR kinds", () => {
    expect(eventTriggerSchema.safeParse({ ...trigger, repositories: ["workspace/subgroup/issues"] }).success).toBe(
      true,
    );
    expect(eventTriggerSchema.safeParse({ ...trigger, repositories: ["workspace/../issues"] }).success).toBe(false);
    expect(eventTriggerSchema.safeParse({ ...trigger, source: "github" }).success).toBe(false);
    expect(eventTriggerSchema.safeParse({ ...trigger, kinds: ["issue-new", "pr-new"] }).success).toBe(false);
    expect(eventTriggerSchema.safeParse({ ...trigger, role: "author" }).success).toBe(false);
  });

  it("polls only named projects in the automation's profile and groups different kinds into one target", () => {
    const state = {
      workspaces: [
        { id: "one", profileId: "profile-1", kind: "automation", automation: { enabled: true, trigger } },
        {
          id: "two",
          profileId: "profile-1",
          kind: "automation",
          automation: {
            enabled: true,
            trigger: { ...trigger, kinds: ["issue-labeled"], repositories: [project.toUpperCase()] },
          },
        },
        { id: "three", profileId: "profile-2", kind: "automation", automation: { enabled: true, trigger } },
      ],
      settings: {
        integrations: {
          gitlab: {
            connections: [
              connection,
              { ...connection, id: "gl-2", profileId: "profile-2", projectFilters: ["other/project"] },
            ],
          },
        },
      },
    } as Pick<AppState, "workspaces" | "settings">;
    expect(planGitLabIssuePolling(state)).toMatchObject({
      targets: [{ ...target, kinds: ["issue-new-comment", "issue-labeled"] }],
      unreachable: [{ workspaceId: "three", profileId: "profile-2", repositoryName: project }],
    });
  });

  it("uses project events for comments and ignores old activity, system notes, MR notes and foreign issues", async () => {
    const note = {
      id: 8,
      noteable_type: "Issue",
      noteable_iid: 5,
      noteable_id: 37,
      created_at: "2026-04-20T13:01:00Z",
      system: false,
      body: "private comment",
    };
    const item = { project_id: 41, action_name: "commented on", author_username: "alex", note };
    const api = {
      getProject: vi.fn().mockResolvedValue({ id: 41, path_with_namespace: project }),
      listProjectIssues: vi.fn(),
      listIssueNotes: vi.fn(),
      getProjectIssue: vi.fn().mockResolvedValue({
        id: 37,
        iid: 5,
        project_id: 41,
        title: "Issue five",
        state: "opened",
        labels: ["bug"],
        created_at: "2026-02-01T10:00:00Z",
        description: "private issue body",
      }),
      requestAllPages: vi.fn().mockResolvedValue({
        items: [
          item,
          { ...item, note: { ...note, id: 9, system: true } },
          { ...item, note: { ...note, id: 10, noteable_type: "MergeRequest" } },
          { ...item, note: { ...note, id: 11, noteable_id: 110 } },
          { ...item, note: { ...note, id: 12, created_at: "2026-04-20T12:59:59Z" } },
        ],
        partial: false,
      }),
    };
    const first = await pollGitLabIssueActivity(api, connection, "token", target, undefined, baseline);
    expect(first.events).toEqual([]);
    expect(api.requestAllPages).not.toHaveBeenCalled();
    const result = await pollGitLabIssueActivity(api, connection, "token", target, first.cursor, next);
    expect(api.listProjectIssues).not.toHaveBeenCalled();
    expect(api.getProjectIssue).toHaveBeenCalledOnce();
    expect(result.events).toEqual([
      expect.objectContaining({
        source: "gitlab",
        kind: "issue-new-comment",
        issue: {
          host: "gitlab.example.test",
          repositoryName: project,
          number: 5,
          title: "Issue five",
          webUrl: `https://gitlab.example.test/prefix/${project}/-/issues/5`,
          labels: ["bug"],
          state: "open",
          actor: "alex",
        },
      }),
    ]);
    const event = result.events[0]!;
    const anotherConnection = { ...connection, id: "another" };
    const repeated = await pollGitLabIssueActivity(
      api,
      anotherConnection,
      "token",
      { ...target, connectionId: anotherConnection.id },
      first.cursor,
      next,
    );
    expect(repeated.events[0]).toMatchObject({ id: event.id, connectionId: anotherConnection.id });
    expect(automationEventSubject(event)).not.toBe(automationEventSubject({ ...event, connectionId: "another" }));
    const rule = {
      workspaceId: "automation",
      profileId: "profile-1",
      automation: { enabled: true, enabledAt: baseline.toISOString(), trigger: { ...trigger, labels: ["BUG"] } },
    } as Parameters<typeof matchesAutomationEvent>[0];
    expect(matchesAutomationEvent(rule, event)).toBe(true);
    expect(matchesAutomationEvent({ ...rule, profileId: "another" }, event)).toBe(false);
    expect((await pollGitLabIssueActivity(api, connection, "token", target, result.cursor, next)).events).toEqual([]);
  });

  it("refuses a project ID resolved from a different path before reading activity", async () => {
    const api = {
      getProject: vi.fn().mockResolvedValue({ id: 41, path_with_namespace: "another/scope" }),
      listProjectIssues: vi.fn(),
      listIssueNotes: vi.fn(),
      getProjectIssue: vi.fn(),
      requestAllPages: vi.fn(),
    };
    await expect(pollGitLabIssueActivity(api, connection, "token", target, undefined, baseline)).rejects.toThrow(
      /not confirmed/,
    );
    expect(api.requestAllPages).not.toHaveBeenCalled();
  });
});
