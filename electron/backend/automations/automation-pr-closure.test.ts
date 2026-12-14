import { describe, expect, it } from "vitest";
import {
  automationPrReference,
  automationPrTerminalEvent,
  parseAutomationPrReference,
} from "./automation-pr-closure.js";

const gitlabSummary = {
  profileId: "p",
  connectionId: "conn-1",
  prKey: "conn-1:42:7",
  role: "author",
  repository: { fullName: "group/sub/project", id: "42" },
  project: { id: "42" },
  pullRequest: { number: 7, title: "MR", webUrl: "https://gitlab.example/group/sub/project/-/merge_requests/7" },
};

describe("GitLab automation PR reference", () => {
  it("accepts a nested-group path and keys the repository by connection + numeric project id", () => {
    const ref = automationPrReference("gitlab", gitlabSummary);
    expect(ref).toMatchObject({ source: "gitlab", repositoryName: "group/sub/project", repositoryId: "42" });
    expect(parseAutomationPrReference(JSON.parse(JSON.stringify(ref)))).toEqual(ref);
  });

  it("rejects a reference whose prKey does not carry the same connection and project id", () => {
    expect(automationPrReference("gitlab", { ...gitlabSummary, prKey: "other:42:7" })).toBeNull();
    expect(automationPrReference("gitlab", { ...gitlabSummary, prKey: "conn-1:99:7" })).toBeNull();
    expect(
      automationPrReference("gitlab", { ...gitlabSummary, repository: { fullName: "project", id: "42" } }),
    ).toBeNull();
    expect(
      automationPrReference("gitlab", { ...gitlabSummary, repository: { fullName: "a/b", id: "abc" } }),
    ).toBeNull();
  });

  it("raises the terminal event with the gitlab source", () => {
    const ref = automationPrReference("gitlab", gitlabSummary)!;
    expect(automationPrTerminalEvent(ref, "pr-merged", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")).toMatchObject({
      source: "gitlab",
      kind: "pr-merged",
      connectionId: "conn-1",
    });
  });

  it("still refuses an unknown source", () => {
    expect(parseAutomationPrReference({ source: "bitbucket" })).toBeNull();
  });
});

const summary = (role: string) => ({
  profileId: "p",
  connectionId: "c",
  prKey: "c:org/repo:7",
  role,
  repository: { fullName: "org/repo", id: "r1" },
  pullRequest: { number: 7, title: "Followed", webUrl: "https://github.com/org/repo/pull/7", headSha: "abc" },
});

describe("automation PR closure references", () => {
  it("tracks observed (assigned, watched or followed) PRs so their merge or close reaches automations", () => {
    const reference = automationPrReference("github", summary("observer"));
    expect(reference).toMatchObject({ role: "observer", repositoryName: "org/repo", pullRequestNumber: 7 });
    expect(parseAutomationPrReference(JSON.parse(JSON.stringify(reference)))).toEqual(reference);
    expect(automationPrTerminalEvent(reference!, "pr-merged", "2026-01-01T00:00:00Z", "t")).toMatchObject({
      kind: "pr-merged",
      pr: { role: "observer" },
    });
  });
  it("still rejects an unknown role", () => {
    expect(automationPrReference("github", summary("someone"))).toBeNull();
    expect(
      parseAutomationPrReference({ ...automationPrReference("github", summary("author")), role: "someone" }),
    ).toBeNull();
  });
  it("keeps author and reviewer references", () => {
    for (const role of ["author", "reviewer"]) expect(automationPrReference("github", summary(role))?.role).toBe(role);
  });
});

describe("Gitea automation PR references", () => {
  it("pins the instance connection, repository id and internal pull request id", () => {
    const value = {
      ...summary("reviewer"),
      repository: { fullName: "Org/Repo", id: "17" },
      pullRequest: { ...summary("reviewer").pullRequest, restId: 99 },
    };
    const reference = automationPrReference("gitea", value);
    expect(reference).toMatchObject({ repositoryId: "17", providerResourceId: 99 });
    expect(parseAutomationPrReference(reference)).toEqual(reference);
    expect(parseAutomationPrReference({ ...reference, providerResourceId: undefined })).toBeNull();
    expect(automationPrReference("gitea", { ...value, prKey: "other:org/repo:7" })).toBeNull();
    expect(automationPrReference("gitea", { ...value, prKey: "c:another/repo:7" })).toBeNull();
  });
});
