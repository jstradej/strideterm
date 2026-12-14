import { describe, expect, it } from "vitest";
import { automationDefinitionInputSchema } from "./automation-api.js";
import { AUTOMATION_EVENT_CATALOG } from "./automation-events.js";
import { automationStateSchema } from "./automation.js";

const definition = {
  parentWorkspaceId: "parent",
  enabled: true,
  trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: "2026-01-01T00:00:00Z" },
  executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
  prompt: "Do the work",
  location: "automation",
  policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
  createdBy: { kind: "desktop" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  enabledAt: "2026-01-01T00:00:00Z",
};

describe("automation definition", () => {
  it("accepts a valid definition", () => {
    expect(automationStateSchema.safeParse(definition).success).toBe(true);
  });
  it("rejects extra agent arguments and short intervals", () => {
    expect(
      automationStateSchema.safeParse({
        ...definition,
        executor: { type: "agent", agent: { ...definition.executor.agent, extra: "--unsafe" } },
      }).success,
    ).toBe(false);
    expect(
      automationStateSchema.safeParse({ ...definition, trigger: { ...definition.trigger, everyMinutes: 4 } }).success,
    ).toBe(false);
  });
  it("rejects unsupported effort and PR-review combinations", () => {
    const agent = { ...definition.executor.agent, providerId: "gemini", effort: "high" };
    expect(automationStateSchema.safeParse({ ...definition, executor: { type: "agent", agent } }).success).toBe(false);
    expect(automationStateSchema.safeParse({ ...definition, location: "pr-review" }).success).toBe(false);
    expect(
      automationStateSchema.safeParse({
        ...definition,
        location: "pr-review",
        trigger: { type: "event", source: "github", kinds: ["pr-new"] },
      }).success,
    ).toBe(true);
    expect(
      automationStateSchema.safeParse({
        ...definition,
        location: "pr-review",
        trigger: { type: "event", source: "github", kinds: ["pr-merged"] },
      }).success,
    ).toBe(false);
  });
  it("accepts GitLab as an event source for the catalog's PR events", () => {
    const trigger = {
      type: "event",
      source: "gitlab",
      kinds: ["pr-new", "pr-merge-status-changed", "pr-checks-failed"],
    };
    expect(automationStateSchema.safeParse({ ...definition, trigger }).success).toBe(true);
    expect(
      automationStateSchema.safeParse({ ...definition, trigger: { ...trigger, source: "bitbucket" } }).success,
    ).toBe(false);
  });
  it("does not allow a model id to become an extra CLI flag", () => {
    const agent = { ...definition.executor.agent, model: "--dangerously-bypass-approvals-and-sandbox" };
    expect(automationStateSchema.safeParse({ ...definition, executor: { type: "agent", agent } }).success).toBe(false);
  });
  describe("GitHub issue triggers", () => {
    const parse = (trigger: Record<string, unknown>) =>
      automationStateSchema.safeParse({ ...definition, trigger: { type: "event", source: "github", ...trigger } });
    it("accepts every issue kind with repositories and labels", () => {
      const kinds = [
        "issue-new",
        "issue-labeled",
        "issue-assigned",
        "issue-new-comment",
        "issue-closed",
        "issue-reopened",
      ];
      expect(parse({ kinds, repositories: ["Org/Ideas"], labels: ["ready", "bug"] }).success).toBe(true);
      expect(
        AUTOMATION_EVENT_CATALOG.filter((event) => event.kind.startsWith("issue-")).map((event) => event.kind),
      ).toEqual(kinds);
    });
    it("requires owner/repository names, and refuses issue kinds for other sources", () => {
      expect(parse({ kinds: ["issue-new"] }).success).toBe(false);
      expect(parse({ kinds: ["issue-new"], repositories: [] }).success).toBe(false);
      expect(parse({ kinds: ["issue-new"], repositories: ["ideas"] }).success).toBe(false);
      expect(parse({ kinds: ["issue-new"], repositories: ["a/b/c"] }).success).toBe(false);
      expect(
        automationStateSchema.safeParse({
          ...definition,
          trigger: { type: "event", source: "azure-devops", kinds: ["issue-new"], repositories: ["o/r"] },
        }).success,
      ).toBe(false);
    });
    it("does not mix issue and pull request kinds or filters", () => {
      expect(parse({ kinds: ["issue-new", "pr-new"], repositories: ["o/r"] }).success).toBe(false);
      expect(parse({ kinds: ["issue-new"], repositories: ["o/r"], role: "author" }).success).toBe(false);
      expect(parse({ kinds: ["issue-new"], repositories: ["o/r"], targetBranches: ["main"] }).success).toBe(false);
      expect(parse({ kinds: ["pr-new"], labels: ["ready"] }).success).toBe(false);
    });
    it("is accepted by the MCP and UI definition input schema", () => {
      const input: Record<string, unknown> = { ...definition };
      for (const key of ["enabledAt", "createdAt", "updatedAt", "createdBy", "parentWorkspaceId"]) delete input[key];
      expect(
        automationDefinitionInputSchema.safeParse({
          ...input,
          trigger: {
            type: "event",
            source: "github",
            kinds: ["issue-labeled"],
            repositories: ["o/r"],
            labels: ["ready"],
          },
        }).success,
      ).toBe(true);
    });
  });
  describe("PR roles", () => {
    const parse = (role?: string) =>
      automationStateSchema.safeParse({
        ...definition,
        trigger: { type: "event", source: "github", kinds: ["pr-new"], ...(role ? { role } : {}) },
      }).success;
    it("keeps triggers without a role valid and accepts observer and any", () => {
      expect(parse()).toBe(true);
      for (const role of ["author", "reviewer", "observer", "any"]) expect(parse(role)).toBe(true);
      expect(parse("owner")).toBe(false);
    });
    it("catalogues pr-checks-passed for GitHub, GitLab and Gitea", () => {
      expect(AUTOMATION_EVENT_CATALOG.find((event) => event.kind === "pr-checks-passed")?.sources).toEqual([
        "github",
        "gitlab",
        "gitea",
      ]);
    });
  });
});
