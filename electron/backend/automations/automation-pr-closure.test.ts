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
