import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationState } from "../../shared/automation.js";
import type { AutomationEvent } from "../../shared/automation-events.js";
import { AutomationJournal } from "./automation-journal.js";
import {
  AutomationEventRouter,
  automationEventSubject,
  automationSubjectLabel,
  matchesAutomationEvent,
  matchesAutomationRepository,
  matchesAutomationRole,
  type EventAutomation,
} from "./automation-event-router.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const definition: EventAutomation = {
  workspaceId: "auto",
  profileId: "p1",
  automation: {
    parentWorkspaceId: "root",
    enabled: true,
    enabledAt: "2026-01-01T00:00:00Z",
    trigger: { type: "event", source: "github", kinds: ["pr-new"] },
    executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
    prompt: "",
    location: "automation",
    policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
    createdBy: { kind: "desktop" },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } satisfies AutomationState,
};
const event: AutomationEvent = {
  id: "e1",
  detectedAt: "2026-01-01T00:10:00Z",
  source: "github",
  kind: "pr-new",
  profileId: "p1",
  connectionId: "a",
  pr: {
    prKey: "a:1",
    repositoryName: "org/repo",
    pullRequestNumber: 1,
    title: "PR",
    webUrl: "https://example.com",
    headSha: "abc",
    role: "reviewer",
    draft: false,
  },
};
async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "automation-events-"));
  dirs.push(dir);
  const journal = new AutomationJournal(dir, () => {});
  const ready = vi.fn();
  return { journal, ready, router: new AutomationEventRouter(journal, ready) };
}
describe("automation event router", () => {
  it("keeps GitLab events with the same project path and IID separate across connections", async () => {
    const { journal, router } = await setup();
    const rule = structuredClone(definition);
    rule.automation.trigger = {
      type: "event",
      source: "gitlab",
      kinds: ["pr-checks-passed"],
      repositories: ["Org/Sub/Repo"],
    };
    const first = {
      ...event,
      source: "gitlab" as const,
      kind: "pr-checks-passed" as const,
      pr: { ...event.pr!, prKey: "a:7:1", repositoryName: "org/sub/repo" },
    };
    await router.route(rule, first, 60_000);
    await router.route(rule, { ...first, id: "e2", connectionId: "b", pr: { ...first.pr, prKey: "b:7:1" } }, 60_000);
    const { pendingEvents } = await journal.read("auto");
    expect(pendingEvents.map((item) => item.subject)).toEqual([
      "pr:gitlab:a:org/sub/repo:1",
      "pr:gitlab:b:org/sub/repo:1",
    ]);
    expect(automationSubjectLabel(pendingEvents[0]!.subject, [])).toBe("org/sub/repo !1");
    expect(automationSubjectLabel("pr:gitlab:org/sub/repo:1", [])).toBe("org/sub/repo !1");
  });
  it("enforces profile and enable-time boundaries", () => {
    expect(matchesAutomationEvent(definition, event)).toBe(true);
    expect(matchesAutomationEvent(definition, { ...event, profileId: "p2" })).toBe(false);
    expect(matchesAutomationEvent(definition, { ...event, detectedAt: "2025-12-31T00:00:00Z" })).toBe(false);
  });
  it("matches target branches with or without the Git ref prefix", () => {
    const rule = structuredClone(definition);
    if (rule.automation.trigger.type !== "event") throw new Error("Expected event trigger");
    rule.automation.trigger.targetBranches = ["main"];
    expect(matchesAutomationEvent(rule, { ...event, pr: { ...event.pr!, targetBranch: "refs/heads/main" } })).toBe(
      true,
    );
    rule.automation.trigger.targetBranches = ["refs/heads/main"];
    expect(matchesAutomationEvent(rule, { ...event, pr: { ...event.pr!, targetBranch: "main" } })).toBe(true);
    expect(matchesAutomationEvent(rule, { ...event, pr: { ...event.pr!, targetBranch: "other" } })).toBe(false);
  });
  it("deduplicates across restarts and merges the same subject from separate connections", async () => {
    const { journal, ready, router } = await setup();
    await router.route(definition, { ...event, body: "secret" } as AutomationEvent, 60_000);
    await new AutomationEventRouter(journal, ready).route(definition, event, 60_000);
    await router.route(
      definition,
      { ...event, id: "e2", connectionId: "b", pr: { ...event.pr!, prKey: "b:1" } },
      60_000,
    );
    const state = await journal.read("auto");
    expect(state.pendingEvents).toHaveLength(1);
    expect(state.pendingEvents[0]!.events).toHaveLength(2);
    expect(JSON.stringify(state)).not.toContain("secret");
    expect(ready).toHaveBeenCalledTimes(2);
  });
  it("enforces connection, repository, role and Jira query filters", () => {
    const rule = structuredClone(definition);
    if (rule.automation.trigger.type !== "event") throw new Error("Expected event trigger");
    Object.assign(rule.automation.trigger, { connectionId: "a", repositories: ["org/repo"], role: "reviewer" });
    expect(matchesAutomationEvent(rule, event)).toBe(true);
    expect(matchesAutomationEvent(rule, { ...event, connectionId: "other" })).toBe(false);
    expect(matchesAutomationEvent(rule, { ...event, pr: { ...event.pr!, repositoryName: "other" } })).toBe(false);
    expect(matchesAutomationEvent(rule, { ...event, pr: { ...event.pr!, role: "author" } })).toBe(false);
    rule.automation.trigger = { type: "event", source: "jira", kinds: ["jira-issue-added"], jiraQueryId: "query" };
    const jira = {
      id: "jira",
      detectedAt: event.detectedAt,
      source: "jira" as const,
      kind: "jira-issue-added" as const,
      profileId: "p1",
      connectionId: "a",
      jira: { issueId: "1", issueKey: "A-1", queryId: "query" },
    };
    expect(matchesAutomationEvent(rule, jira)).toBe(true);
    expect(matchesAutomationEvent(rule, { ...jira, jira: { ...jira.jira, queryId: "other" } })).toBe(false);
  });
  it("records queue overflow and still merges events for an existing subject", async () => {
    const { journal, router } = await setup();
    await journal.update("auto", (state) => {
      for (let i = 0; i < 20; i++) state.pendingEvents.push({ subject: `pr:github:org/repo:${i}`, events: [] });
    });
    await router.route(definition, { ...event, pr: { ...event.pr!, pullRequestNumber: 21 } }, 60_000);
    await router.route(definition, { ...event, id: "merge" }, 60_000);
    const state = await journal.read("auto");
    expect(state.pendingEvents).toHaveLength(20);
    expect(state.pendingEvents[1]!.events).toHaveLength(1);
    expect(state.runs.at(-1)).toMatchObject({ state: "skipped", reason: "queue-full" });
  });
  it("respects the post-finish poll window and subject cooldown boundary", async () => {
    const { journal, router } = await setup();
    await journal.update("auto", (state) =>
      state.runs.push({
        runId: "run",
        state: "succeeded",
        trigger: { type: "event" },
        subject: "pr:github:org/repo:1",
        startedAt: "2026-01-01T00:00:00Z",
        finishedAt: "2026-01-01T00:09:30Z",
      }),
    );
    await router.route(definition, event, 60_000);
    await router.route(definition, { ...event, id: "after", detectedAt: "2026-01-01T00:10:31Z" }, 60_000);
    const state = await journal.read("auto");
    expect(state.runs.at(-1)).toMatchObject({ state: "skipped", reason: "cooldown" });
    expect(state.pendingEvents[0]?.events).toHaveLength(1);
  });
  it("records an event during its own subject's run as cooldown", async () => {
    const { journal, router } = await setup();
    await journal.update("auto", (state) => {
      state.runs.push({
        runId: "run",
        state: "running",
        trigger: { type: "event" },
        subject: "pr:github:org/repo:1",
        startedAt: "2026-01-01T00:05:00Z",
      });
    });
    await router.route(definition, event, 60_000);
    const state = await journal.read("auto");
    expect(state.pendingEvents).toHaveLength(0);
    expect(state.runs.at(-1)).toMatchObject({ state: "skipped", reason: "cooldown" });
  });

  it("keeps the role semantics of existing triggers and adds observer and any", () => {
    // No role: author or reviewer, as before observers were routed.
    expect(matchesAutomationRole(undefined, "author")).toBe(true);
    expect(matchesAutomationRole(undefined, "reviewer")).toBe(true);
    expect(matchesAutomationRole(undefined, "observer")).toBe(false);
    expect(matchesAutomationRole("author", "reviewer")).toBe(false);
    expect(matchesAutomationRole("observer", "observer")).toBe(true);
    expect(matchesAutomationRole("observer", "author")).toBe(false);
    expect(matchesAutomationRole("any", "observer")).toBe(true);
    expect(matchesAutomationRole("any", "author")).toBe(true);
    const rule = structuredClone(definition);
    const observed = { ...event, pr: { ...event.pr!, role: "observer" as const } };
    expect(matchesAutomationEvent(rule, observed)).toBe(false);
    Object.assign(rule.automation.trigger, { role: "observer" });
    expect(matchesAutomationEvent(rule, observed)).toBe(true);
    expect(matchesAutomationEvent(rule, event)).toBe(false);
    Object.assign(rule.automation.trigger, { role: "any" });
    expect(matchesAutomationEvent(rule, observed)).toBe(true);
    expect(matchesAutomationEvent(rule, event)).toBe(true);
  });
  it("compares GitHub repositories case-insensitively and Azure DevOps exactly", () => {
    expect(matchesAutomationRepository("github", ["Org/Repo"], "org/repo")).toBe(true);
    expect(matchesAutomationRepository("github", ["org/repo"], "ORG/REPO")).toBe(true);
    expect(matchesAutomationRepository("github", ["org/other"], "org/repo")).toBe(false);
    expect(matchesAutomationRepository("azure-devops", ["Repo"], "repo")).toBe(false);
    expect(matchesAutomationRepository("azure-devops", ["Repo"], "Repo")).toBe(true);
    const rule = structuredClone(definition);
    Object.assign(rule.automation.trigger, { repositories: ["ORG/Repo"] });
    expect(matchesAutomationEvent(rule, event)).toBe(true);
  });
  it("includes the connection in Jira subjects and still honours runs recorded under the old subject", async () => {
    const jira = {
      id: "jira-1",
      detectedAt: "2026-01-01T00:10:00Z",
      source: "jira" as const,
      kind: "jira-issue-changed" as const,
      profileId: "p1",
      connectionId: "conn-a",
      jira: { issueId: "42", issueKey: "A-42", queryId: "query" },
    };
    expect(automationEventSubject(jira)).toBe("jira:conn-a:42");
    expect(automationEventSubject({ ...jira, connectionId: "conn-b" })).toBe("jira:conn-b:42");
    const rule = structuredClone(definition);
    rule.automation.trigger = { type: "event", source: "jira", kinds: ["jira-issue-changed"] };
    const { journal, router } = await setup();
    // A journal written before the change recorded the subject without the connection.
    await journal.update("auto", (state) =>
      state.runs.push({
        runId: "old",
        state: "running",
        trigger: { type: "event" },
        subject: "jira:42",
        startedAt: "2026-01-01T00:05:00Z",
      }),
    );
    await router.route(rule, jira, 60_000);
    const state = await journal.read("auto");
    expect(state.pendingEvents).toHaveLength(0);
    expect(state.runs.at(-1)).toMatchObject({ state: "skipped", reason: "cooldown", subject: "jira:conn-a:42" });
    // The same issue key on another connection is a different subject and is not suppressed by an unrelated run.
    const other = await setup();
    await other.journal.update("auto", (current) =>
      current.runs.push({
        runId: "run",
        state: "running",
        trigger: { type: "event" },
        subject: "jira:conn-b:42",
        startedAt: "2026-01-01T00:05:00Z",
      }),
    );
    await other.router.route(rule, jira, 60_000);
    expect((await other.journal.read("auto")).pendingEvents[0]?.subject).toBe("jira:conn-a:42");
  });
  describe("GitHub issue events", () => {
    const issueEvent: AutomationEvent = {
      id: "issue:github.com/org/ideas:event:1",
      detectedAt: "2026-01-01T00:10:00Z",
      source: "github",
      kind: "issue-labeled",
      profileId: "p1",
      connectionId: "a",
      issue: {
        host: "github.com",
        repositoryName: "Org/Ideas",
        number: 5,
        title: "Idea",
        webUrl: "https://github.com/org/ideas/issues/5",
        labels: ["bug", "Ready"],
        state: "open",
        actor: "octocat",
        label: "Ready",
      },
    };
    function issueRule(trigger: Record<string, unknown>): EventAutomation {
      const rule = structuredClone(definition);
      rule.automation.trigger = {
        type: "event",
        source: "github",
        kinds: ["issue-labeled"],
        repositories: ["org/ideas"],
        ...trigger,
      } as AutomationState["trigger"];
      return rule;
    }
    it("uses one subject per issue and host, case-insensitively", () => {
      expect(automationEventSubject(issueEvent)).toBe("issue:github:github.com/org/ideas:5");
      expect(automationEventSubject({ ...issueEvent, issue: { ...issueEvent.issue!, number: 6 } })).toBe(
        "issue:github:github.com/org/ideas:6",
      );
      expect(automationEventSubject({ ...issueEvent, issue: { ...issueEvent.issue!, host: "GHE.example.com" } })).toBe(
        "issue:github:ghe.example.com/org/ideas:5",
      );
    });
    it("requires a repository and matches it case-insensitively", () => {
      expect(matchesAutomationEvent(issueRule({}), issueEvent)).toBe(true);
      expect(matchesAutomationEvent(issueRule({ repositories: ["ORG/IDEAS"] }), issueEvent)).toBe(true);
      expect(matchesAutomationEvent(issueRule({ repositories: ["org/other"] }), issueEvent)).toBe(false);
      expect(matchesAutomationEvent(issueRule({ repositories: undefined }), issueEvent)).toBe(false);
    });
    it("filters labels: the added label for issue-labeled, current labels for other kinds", () => {
      expect(matchesAutomationEvent(issueRule({ labels: ["ready"] }), issueEvent)).toBe(true);
      expect(matchesAutomationEvent(issueRule({ labels: ["bug"] }), issueEvent)).toBe(false);
      expect(matchesAutomationEvent(issueRule({ labels: ["x", "READY"] }), issueEvent)).toBe(true);
      const comment = { ...issueEvent, kind: "issue-new-comment" as const };
      const commentRule = (labels: string[]) => issueRule({ kinds: ["issue-new-comment"], labels });
      expect(matchesAutomationEvent(commentRule(["bug"]), comment)).toBe(true);
      expect(matchesAutomationEvent(commentRule(["other"]), comment)).toBe(false);
      expect(matchesAutomationEvent(issueRule({ kinds: ["issue-new-comment"] }), comment)).toBe(true);
    });
    it("matches kinds, source, connection and profile", () => {
      expect(matchesAutomationEvent(issueRule({ kinds: ["issue-closed"] }), issueEvent)).toBe(false);
      expect(matchesAutomationEvent(issueRule({ connectionId: "other" }), issueEvent)).toBe(false);
      expect(matchesAutomationEvent(issueRule({ connectionId: "a" }), issueEvent)).toBe(true);
      expect(matchesAutomationEvent(issueRule({}), { ...issueEvent, profileId: "p2" })).toBe(false);
      // A PR trigger never receives issue events and vice versa.
      expect(matchesAutomationEvent(definition, issueEvent)).toBe(false);
      expect(matchesAutomationEvent(issueRule({}), event)).toBe(false);
    });
    it("copies issue metadata but never a body", async () => {
      const { journal, router } = await setup();
      await router.route(issueRule({}), { ...issueEvent, body: "secret issue body" } as AutomationEvent, 60_000);
      const state = await journal.read("auto");
      expect(state.pendingEvents[0]!.subject).toBe("issue:github:github.com/org/ideas:5");
      expect(state.pendingEvents[0]!.events[0]).toMatchObject({
        issue: { number: 5, label: "Ready", actor: "octocat", labels: ["bug", "Ready"] },
      });
      expect(JSON.stringify(state)).not.toContain("secret issue body");
    });
    it("suppresses an issue's own follow-up events while a run for that issue is active, but not other issues", async () => {
      const { journal, router } = await setup();
      await journal.update("auto", (state) =>
        state.runs.push({
          runId: "run",
          state: "running",
          trigger: { type: "event" },
          subject: "issue:github:github.com/org/ideas:5",
          startedAt: "2026-01-01T00:05:00Z",
        }),
      );
      const rule = issueRule({ kinds: ["issue-new-comment", "issue-labeled"] });
      await router.route(rule, { ...issueEvent, id: "c1", kind: "issue-new-comment" }, 60_000);
      let state = await journal.read("auto");
      expect(state.pendingEvents).toHaveLength(0);
      expect(state.runs.at(-1)).toMatchObject({ state: "skipped", reason: "cooldown" });
      await router.route(rule, { ...issueEvent, id: "c2", issue: { ...issueEvent.issue!, number: 6 } }, 60_000);
      state = await journal.read("auto");
      expect(state.pendingEvents.map((item) => item.subject)).toEqual(["issue:github:github.com/org/ideas:6"]);
    });
    it("routes only to the automation in the event's profile", async () => {
      const { journal, router } = await setup();
      const inOtherProfile: EventAutomation = { ...issueRule({}), profileId: "p2" };
      await router.route(inOtherProfile, issueEvent, 60_000);
      expect((await journal.read("auto")).pendingEvents).toHaveLength(0);
      await router.route(issueRule({}), issueEvent, 60_000);
      expect((await journal.read("auto")).pendingEvents).toHaveLength(1);
    });
  });
});

describe("automationSubjectLabel", () => {
  it("shows people a repository and number or the Jira key, never the raw subject", () => {
    expect(
      automationSubjectLabel("issue:github:github.com/me/ideas:17", [
        { issue: { repositoryName: "me/Ideas", number: 17 } },
      ]),
    ).toBe("me/Ideas #17");
    expect(
      automationSubjectLabel("pr:github:org/repo:42", [{ pr: { repositoryName: "org/repo", pullRequestNumber: 42 } }]),
    ).toBe("org/repo #42");
    expect(
      automationSubjectLabel("jira:5c1b0a6e-0000-4000-8000-000000000000:10001", [{ jira: { issueKey: "PRJ-12" } }]),
    ).toBe("PRJ-12");
    expect(automationSubjectLabel("issue:github:github.com/me/ideas:17", [])).toBe("me/ideas #17");
    expect(automationSubjectLabel("pr:azure-devops:proj/repo:9", [])).toBe("proj/repo #9");
    expect(automationSubjectLabel("jira:abc:1", [])).toBe("Jira issue");
  });
});
