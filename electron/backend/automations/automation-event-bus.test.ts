import { describe, expect, it, vi } from "vitest";
import { buildReviewActivityEvent, buildConnectionErrorEvent } from "../shared/review-activity.js";
import {
  AutomationEventBus,
  AutomationCheckTracker,
  jiraPollToAutomationEvent,
  reviewActivityToAutomationEvent,
} from "./automation-event-bus.js";
import { normalizeGitLabChecksForAutomation } from "../gitlab-utils.js";
import { createHarness, fixture, mrRoutes } from "../../../test/helpers/gitlab-manager-harness.js";

describe("automation event bus", () => {
  it("fires GitLab Checks passed only after a complete same-head transition", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2026-01-01T00:00:00Z"));
    const observe = (headSha: string, state: string, second: number, incomplete = false) => {
      tracker.observe(
        "gitlab",
        {
          prKey: "gl:3:7",
          profileId: "p",
          connectionId: "gl",
          role: "reviewer",
          repository: { fullName: "group/sub/project" },
          pullRequest: { number: 7, headSha, targetRefName: "refs/heads/main" },
          checks: { state, incomplete },
        },
        `2026-01-01T00:00:${second}Z`,
      );
    };
    observe("sha-1", "success", 11);
    observe("sha-2", "success", 12);
    observe("sha-2", "failure", 13);
    observe("sha-2", "success", 14, true);
    expect(publish).not.toHaveBeenCalled();
    observe("sha-2", "success", 15);
    observe("sha-2", "success", 16);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: "gitlab",
        kind: "pr-checks-passed",
        profileId: "p",
        connectionId: "gl",
        pr: expect.objectContaining({ headSha: "sha-2", targetBranch: "main", repositoryName: "group/sub/project" }),
      }),
    );
  });

  it("emits a finished check after a pending state and for a new finished check on a known PR", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2025-12-31T23:59:00Z"));
    const summary = {
      prKey: "c:42",
      profileId: "p",
      connectionId: "c",
      role: "author",
      repository: { fullName: "org/repo" },
      pullRequest: { number: 42, title: "PR", headSha: "sha-1", targetRefName: "refs/heads/main" },
      checks: { items: [{ id: "check:1", name: "CI", state: "pending" }] },
    };
    const at = "2026-01-01T00:00:00.000Z";
    tracker.observe("github", summary, at);
    tracker.observe(
      "github",
      {
        ...summary,
        pullRequest: { ...summary.pullRequest, headSha: "sha-2" },
        checks: { items: [{ id: "check:1", name: "CI", state: "failed" }] },
      },
      at,
    );
    // A check id first seen on a new head that is already finished fires too (it ran within one poll).
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ pr: expect.objectContaining({ headSha: "sha-2" }), check: expect.anything() }),
    );
    tracker.observe("github", { ...summary, checks: { items: [{ id: "check:1", name: "CI", state: "failed" }] } }, at);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "pr-check-finished",
        pr: expect.objectContaining({ headSha: "sha-1", targetBranch: "main" }),
        check: { checkId: "check:1", name: "CI", result: "failed" },
      }),
    );
    tracker.observe("github", { ...summary, checks: { items: [{ id: "check:1", name: "CI", state: "failed" }] } }, at);
    expect(publish).toHaveBeenCalledTimes(2);
  });
  it("fires for a check that is first seen already finished, but not for the first sighting of a PR", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2025-12-31T23:59:00Z"));
    const summary = {
      prKey: "c:7",
      profileId: "p",
      connectionId: "c",
      role: "observer",
      repository: { fullName: "org/repo" },
      pullRequest: { number: 7, title: "PR", headSha: "sha-1" },
      checks: { items: [{ id: "old", name: "Old", state: "succeeded" }] },
    };
    const at = "2026-01-01T00:00:00.000Z";
    // First sighting of the PR (also the first poll after start): baseline only, even though a check is finished.
    tracker.observe("github", summary, at);
    expect(publish).not.toHaveBeenCalled();
    // A fast check that ran entirely between two polls.
    tracker.observe(
      "github",
      {
        ...summary,
        checks: {
          items: [
            { id: "old", name: "Old", state: "succeeded" },
            { id: "fast", name: "Fast", state: "succeeded" },
            { id: "still", name: "Still running", state: "pending" },
          ],
        },
      },
      at,
    );
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.stringContaining("fast"),
        pr: expect.objectContaining({ role: "observer" }),
        check: { checkId: "fast", name: "Fast", result: "succeeded" },
      }),
    );
    // Unchanged results never repeat, and a different PR is a baseline of its own.
    tracker.observe(
      "github",
      { ...summary, checks: { items: [{ id: "fast", name: "Fast", state: "succeeded" }] } },
      at,
    );
    tracker.observe("github", { ...summary, prKey: "c:8", pullRequest: { number: 8, headSha: "x" } }, at);
    expect(publish).toHaveBeenCalledOnce();
  });
  it("does not report checks first revealed by a partial check list", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2025-12-31T23:59:00Z"));
    const summary = {
      prKey: "c:9",
      profileId: "p",
      connectionId: "c",
      role: "author",
      repository: { fullName: "org/repo" },
      pullRequest: { number: 9, headSha: "sha" },
      checks: { items: [{ id: "a", state: "pending" }] },
    };
    const at = "2026-01-01T00:00:00.000Z";
    tracker.observe("github", summary, at);
    tracker.observe(
      "github",
      {
        ...summary,
        checks: { incomplete: true, items: [{ id: "old-long-finished", name: "Old", state: "succeeded" }] },
      },
      at,
    );
    expect(publish).not.toHaveBeenCalled();
    // Once the list is complete, the earlier-recorded check is not reported as new either.
    tracker.observe(
      "github",
      {
        ...summary,
        checks: {
          items: [
            { id: "a", state: "pending" },
            { id: "old-long-finished", state: "succeeded" },
          ],
        },
      },
      at,
    );
    expect(publish).not.toHaveBeenCalled();
  });
  it("normalizes Azure PR and check metadata", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2025-12-31T23:59:00Z"));
    const summary = {
      prKey: "ado:42",
      profileId: "p",
      connectionId: "c",
      role: "reviewer",
      repository: { name: "repo" },
      pullRequest: { id: 42, title: "PR", sourceCommitId: "head", isDraft: true },
      checks: { items: [{ id: "policy:1", state: "pending" }] },
    };
    tracker.observe("azure-devops", summary, "2026-01-01T00:00:00Z");
    tracker.observe(
      "azure-devops",
      { ...summary, checks: { items: [{ id: "policy:1", state: "succeeded" }] } },
      "2026-01-01T00:00:01Z",
    );
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "azure-devops",
        pr: expect.objectContaining({ repositoryName: "repo", pullRequestNumber: 42, headSha: "head", draft: true }),
      }),
    );
  });
  it("seeds check state during the startup grace period without sending events", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2026-01-01T00:00:00Z"));
    const summary = {
      prKey: "c:42",
      profileId: "p",
      connectionId: "c",
      role: "author",
      repository: { fullName: "org/repo" },
      pullRequest: { number: 42, headSha: "sha" },
      checks: { items: [{ id: "ci", state: "pending" }] },
    };
    tracker.observe("github", summary, "2026-01-01T00:00:01Z");
    tracker.observe(
      "github",
      { ...summary, checks: { items: [{ id: "ci", state: "failed" }] } },
      "2026-01-01T00:00:02Z",
    );
    tracker.observe(
      "github",
      { ...summary, checks: { items: [{ id: "ci", state: "failed" }] } },
      "2026-01-01T00:00:11Z",
    );
    expect(publish).not.toHaveBeenCalled();
  });
  it("uses detection time, retains metadata and excludes comment content", () => {
    const event = buildReviewActivityEvent({
      provider: "github",
      summary: {
        prKey: "connection:42",
        connectionId: "connection",
        profileId: "p",
        role: "reviewer",
        repository: { fullName: "org/repo" },
        pullRequest: { number: 42, title: "Example", targetRefName: "main", headSha: "abc" },
      },
      kind: "pr-new-comment",
      at: "2026-01-01T00:00:00Z",
      title: "title",
      body: "private comment",
    });
    const result = reviewActivityToAutomationEvent(event, "2026-01-02T00:00:00Z");
    expect(result).toMatchObject({
      detectedAt: "2026-01-02T00:00:00Z",
      profileId: "p",
      pr: { targetBranch: "main", headSha: "abc" },
    });
    expect(JSON.stringify(result)).not.toContain("private comment");
  });
  it("routes observer PR activity and aggregate check results from followed PRs", () => {
    const base = {
      provider: "github",
      summary: {
        prKey: "connection:42",
        connectionId: "connection",
        profileId: "p",
        role: "observer",
        repository: { fullName: "org/repo" },
        pullRequest: { number: 42, title: "Example", headSha: "abc" },
      },
      at: "2026-01-01T00:00:00Z",
      title: "title",
      body: "body",
    };
    for (const kind of ["pr-new", "pr-source-updated", "pr-checks-failed", "pr-checks-passed"]) {
      const result = reviewActivityToAutomationEvent(buildReviewActivityEvent({ ...base, kind }), base.at);
      expect(result).toMatchObject({ kind, source: "github", pr: { role: "observer" } });
    }
    const unknownRole = buildReviewActivityEvent({ ...base, kind: "pr-new" });
    expect(reviewActivityToAutomationEvent({ ...unknownRole, role: "someone" }, base.at)).toBeNull();
  });
  it("keeps GitLab aggregate passed automations on the complete-check tracker", () => {
    const activity = buildReviewActivityEvent({
      provider: "gitlab",
      summary: {
        prKey: "connection:3:12",
        connectionId: "connection",
        profileId: "p",
        role: "observer",
        repository: { fullName: "group/project" },
        pullRequest: { number: 12, title: "Example", headSha: "abc" },
      },
      kind: "pr-checks-passed",
      at: "2026-01-01T00:00:00Z",
      title: "Checks passed",
      body: "Example",
    });
    expect(reviewActivityToAutomationEvent(activity, "2026-01-01T00:00:00Z")).toBeNull();
  });
  it("does not forward connection failures and supports unsubscribe", () => {
    const error = buildConnectionErrorEvent({
      provider: "github",
      connection: { id: "x" },
      prevState: null,
      currentStatus: "error",
      currentError: "failure",
      at: "2026-01-01T00:00:00Z",
    });
    expect(error && reviewActivityToAutomationEvent(error, "2026-01-01T00:00:00Z")).toBeNull();
    const bus = new AutomationEventBus();
    const listener = vi.fn();
    const unsubscribe = bus.subscribe(listener);
    unsubscribe();
    if (error) bus.publishReviewActivity([error], "2026-01-01T00:00:00Z");
    expect(listener).not.toHaveBeenCalled();
  });
  it("does not replay an old result for a PR whose check states were evicted", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2025-12-31T23:59:00Z"));
    const at = "2026-01-01T00:00:00.000Z";
    const summary = (number: number, count: number) => ({
      prKey: `c:${number}`,
      profileId: "p",
      connectionId: "c",
      role: "author",
      repository: { fullName: "org/repo" },
      pullRequest: { number, title: "PR", headSha: "sha-1" },
      checks: {
        items: Array.from({ length: count }, (_, index) => ({ id: `check:${index}`, name: "CI", state: "succeeded" })),
      },
    });
    tracker.observe("github", summary(1, 1), at);
    for (let number = 2; number <= 60; number++) tracker.observe("github", summary(number, 100), at);
    // The first PR's state fell out of the 5000-entry window; seeing it again is a new baseline, not a new result.
    tracker.observe("github", summary(1, 1), at);
    expect(publish).not.toHaveBeenCalled();
  });
  it("maps Jira poll notifications without issue content", () => {
    const notification = {
      profileId: "p",
      connectionId: "c",
      queryId: "q",
      eventId: "e",
      type: "changed" as const,
      issueId: "12",
      issueKey: "PRJ-12",
      observedAt: Date.parse("2026-01-01T00:00:00Z"),
    };
    expect(jiraPollToAutomationEvent(notification)).toEqual({
      id: "e",
      detectedAt: "2026-01-01T00:00:00.000Z",
      source: "jira",
      kind: "jira-issue-changed",
      profileId: "p",
      connectionId: "c",
      jira: { issueId: "12", issueKey: "PRJ-12", queryId: "q" },
    });
  });
});

describe("GitLab automation events", () => {
  it("publishes GitLab Checks passed after a full poll confirms the head pipeline finished", async () => {
    let status = "running";
    let jobsIncomplete = false;
    const now = Date.parse("2026-12-07T10:00:00Z");
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, now - 60_000);
    const h = createHarness({
      now: () => now,
      wantsAutomationChecks: () => true,
      onAutomationChecks: (summary, at) => tracker.observe("gitlab", summary, at),
      routes: [
        {
          method: "GET",
          match: /\/projects\/3\/pipelines\/77$/u,
          respond: () => ({ json: { ...fixture<Record<string, unknown>>("pipeline"), status } }),
        },
        {
          method: "GET",
          match: /\/projects\/3\/pipelines\/77\/jobs/u,
          respond: () => ({
            json: jobsIncomplete
              ? { error: "partial response" }
              : [{ ...fixture<Record<string, unknown>>("job"), status: "success" }],
          }),
        },
        { method: "GET", match: /\/statuses/u, respond: { json: [] } },
        ...mrRoutes(),
      ],
    });
    await h.sync();
    status = "success";
    jobsIncomplete = true;
    await h.sync();
    expect(publish).not.toHaveBeenCalled();
    jobsIncomplete = false;
    await h.sync();
    await h.sync();
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: "gitlab",
        kind: "pr-checks-passed",
        connectionId: "c1",
        profileId: "p1",
        pr: expect.objectContaining({ prKey: "c1:3:12", repositoryName: "group/sub/project" }),
      }),
    );
  });

  it("converts GitLab review activity and tracks GitLab check completion", () => {
    const publish = vi.fn();
    const tracker = new AutomationCheckTracker(publish, Date.parse("2025-12-31T23:59:00Z"));
    const summary = {
      prKey: "c:42:7",
      profileId: "p",
      connectionId: "c",
      role: "author",
      repository: { fullName: "group/sub/project" },
      pullRequest: { number: 7, title: "MR", headSha: "sha-1", targetRefName: "main" },
      // The real GitLab shape: no id, `success` / `failure` / `pending` states.
      checks: {
        items: [
          {
            kind: "pipeline",
            name: "Pipeline #9",
            state: "pending",
            rawStatus: "running",
            projectId: 42,
            pipelineId: 9,
          },
          {
            kind: "job",
            name: "build",
            state: "pending",
            rawStatus: "running",
            projectId: 42,
            pipelineId: 9,
            jobId: 1,
          },
        ],
      },
    };
    const at = "2026-01-01T00:00:00.000Z";
    const observe = (state: string, rawStatus: string) =>
      tracker.observe(
        "gitlab",
        normalizeGitLabChecksForAutomation({
          ...summary,
          checks: {
            items: summary.checks.items.map((item) => ({ ...item, state, rawStatus })),
          },
        }),
        at,
      );
    observe("pending", "running");
    expect(publish).not.toHaveBeenCalled();
    observe("failure", "failed");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "gitlab",
        kind: "pr-check-finished",
        check: expect.objectContaining({ name: "build", result: "failed" }),
      }),
    );
  });

  it("drops activity from a provider outside the registry", () => {
    expect(
      reviewActivityToAutomationEvent({ provider: "bitbucket", kind: "pr-new" } as never, "2026-01-01T00:00:00.000Z"),
    ).toBeNull();
  });
});
