import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import WorkspaceCard from "./WorkspaceCard.vue";
import { heartbeatTargetCount, resetHeartbeatForTests } from "../../app/status-heartbeat.js";

/**
 * The sidebar card owns three of the shared heartbeat's primary targets: the
 * running task dot, the active-PR dot, and the pending-checks dot. Each must
 * register only in its own state, drop out again without a remount when the
 * state moves on, and keep carrying that state statically (colour class,
 * glyph, title) between beats.
 */

/** The subset of WorkspaceCardData these tests drive. */
interface CardWorkspace {
  active: boolean;
  attentionCount: number;
  attentionFresh: boolean;
  depth: number;
  name: string;
  id: string;
  kind?: string;
  taskState?: string;
  prStatus?: string;
  programStatus?: string | null;
  checksState?: string;
  starred?: boolean;
  lastActivity?: string;
  lastActivityTitle?: string;
  isolated?: boolean;
  workItems?: Array<{
    ref: { provider: "jira"; connectionId: string; issueId: string; issueKey: string };
    summary?: string;
    status?: string;
  }>;
}

function props(overrides: Partial<CardWorkspace> = {}): { workspace: CardWorkspace } {
  return {
    workspace: {
      active: false,
      attentionCount: 0,
      attentionFresh: false,
      depth: 0,
      name: "ws",
      id: "ws-1",
      ...overrides,
    },
  };
}

describe("WorkspaceCard — shared heartbeat targets", () => {
  beforeEach(() => {
    resetHeartbeatForTests();
  });

  afterEach(() => {
    resetHeartbeatForTests();
  });

  test("shows concise program prompts with the warning workspace cue", () => {
    const wrapper = mount(WorkspaceCard, { props: props({ programStatus: "question" }) });
    const dot = wrapper.get(".workspace-card__status-dot");
    expect(dot.classes()).toContain("workspace-card__status-dot--paused");
    expect(dot.attributes("title")).toBe("Question");
    wrapper.unmount();
  });

  test("marks a workspace that works in isolation, and only that one", () => {
    const isolated = mount(WorkspaceCard, { props: props({ isolated: true }) });
    expect(isolated.find('[data-testid="workspace-isolated"]').exists()).toBe(true);
    isolated.unmount();
    const plain = mount(WorkspaceCard, { props: props() });
    expect(plain.find('[data-testid="workspace-isolated"]').exists()).toBe(false);
    plain.unmount();
  });

  test("shows linked Jira issue keys and status chips", () => {
    const wrapper = mount(WorkspaceCard, {
      props: props({
        workItems: [
          {
            ref: { provider: "jira", connectionId: "c1", issueId: "1", issueKey: "ENG-1" },
            summary: "Login fix",
            status: "In Progress",
          },
          { ref: { provider: "jira", connectionId: "c1", issueId: "2", issueKey: "ENG-2" }, status: "Open" },
          {
            ref: { provider: "jira", connectionId: "deleted-connection", issueId: "1", issueKey: "OLD-1" },
            status: "Done",
          },
          {
            ref: { provider: "jira", connectionId: "c2", issueId: "2", issueKey: "ENG-2" },
            status: "Open",
          },
        ],
      }),
    });
    expect(wrapper.findAll(".workspace-card__jira-chip")).toHaveLength(3);
    expect(wrapper.findAll(".workspace-card__jira-chip")[0].text()).toContain("ENG-1");
    expect(wrapper.findAll(".workspace-card__jira-chip")[0].text()).toContain("In Progress");
    expect(wrapper.text()).toContain("OLD-1");
    expect(wrapper.find(".workspace-card__jira-more").text()).toBe("+1");
  });

  test("links only refs belonging to the configured connection and preserves the Jira context path", () => {
    const wrapper = mount(WorkspaceCard, {
      props: {
        ...props({
          workItems: [
            { ref: { provider: "jira", connectionId: "c1", issueId: "1", issueKey: "ENG-1" } },
            { ref: { provider: "jira", connectionId: "disabled", issueId: "2", issueKey: "ENG-2" } },
          ],
        }),
        jiraRoutes: [{ connectionId: "c1", label: "Jira", webUrl: "https://jira.example/jira", issueKeyPrefixes: [] }],
      },
    });
    const chips = wrapper.findAll(".workspace-card__jira-chip");
    expect(chips[0].attributes("href")).toBe("https://jira.example/jira/browse/ENG-1");
    expect(chips[1].attributes("href")).toBeUndefined();
  });

  test("a running task dot registers exactly one target", () => {
    const wrapper = mount(WorkspaceCard, { props: props({ kind: "task", taskState: "running" }) });

    expect(heartbeatTargetCount()).toBe(1);
    const dot = wrapper.get(".workspace-card__status-dot");
    expect(dot.classes()).toContain("workspace-card__status-dot--running");
    expect(dot.attributes("title")).toBe("Running…");

    wrapper.unmount();
    expect(heartbeatTargetCount()).toBe(0);
  });

  test("running → completed deregisters without remounting the dot", async () => {
    const wrapper = mount(WorkspaceCard, { props: props({ kind: "task", taskState: "running" }) });
    const el = wrapper.get(".workspace-card__status-dot").element;
    expect(heartbeatTargetCount()).toBe(1);

    // setProps's typing is too strict on script-setup components; cast to
    // accept the prop name the component does take (same precedent as
    // AgentProviderConfig.test.ts / TerminalSearchOverlay.test.ts).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapper as any).setProps(props({ kind: "task", taskState: "completed" }));

    expect(heartbeatTargetCount()).toBe(0);
    const dot = wrapper.get(".workspace-card__status-dot");
    // Same DOM node — the binding, not a v-if, drives registration.
    expect(dot.element).toBe(el);
    // Static semantics survive: colour class and title still say "completed".
    expect(dot.classes()).toContain("workspace-card__status-dot--completed");
    expect(dot.attributes("title")).toBe("Completed");

    wrapper.unmount();
  });

  test.each([
    ["completed", "workspace-card__status-dot--completed"],
    ["failed", "workspace-card__status-dot--failed"],
    ["stopped", "workspace-card__status-dot--stopped"],
    ["paused", "workspace-card__status-dot--paused"],
  ])("a %s task dot is static", (taskState, expectedClass) => {
    const wrapper = mount(WorkspaceCard, { props: props({ kind: "task", taskState }) });

    expect(heartbeatTargetCount()).toBe(0);
    expect(wrapper.get(".workspace-card__status-dot").classes()).toContain(expectedClass);

    wrapper.unmount();
  });

  test("an open PR dot registers; merged and abandoned ones do not", () => {
    const open = mount(WorkspaceCard, { props: props({ prStatus: "active" }) });
    expect(heartbeatTargetCount()).toBe(1);
    expect(open.get(".workspace-card__status-dot").classes()).toContain("workspace-card__status-dot--pr-active");
    open.unmount();

    for (const prStatus of ["completed", "abandoned"]) {
      const wrapper = mount(WorkspaceCard, { props: props({ prStatus }) });
      expect(heartbeatTargetCount()).toBe(0);
      wrapper.unmount();
    }
  });

  test("only the pending checks dot registers, and it keeps its title", async () => {
    const wrapper = mount(WorkspaceCard, { props: props({ checksState: "pending" }) });

    expect(heartbeatTargetCount()).toBe(1);
    const dot = wrapper.get(".workspace-card__checks-dot");
    expect(dot.classes()).toContain("workspace-card__checks-dot--pending");
    expect(dot.attributes("title")).toContain("still running");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapper as any).setProps(props({ checksState: "passed" }));
    expect(heartbeatTargetCount()).toBe(0);
    expect(wrapper.get(".workspace-card__checks-dot").classes()).toContain("workspace-card__checks-dot--passed");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapper as any).setProps(props({ checksState: "failed" }));
    expect(heartbeatTargetCount()).toBe(0);

    wrapper.unmount();
  });

  test("a running task with pending checks registers both dots and no more", () => {
    const wrapper = mount(WorkspaceCard, {
      props: props({ kind: "task", taskState: "running", checksState: "pending" }),
    });

    expect(heartbeatTargetCount()).toBe(2);

    wrapper.unmount();
    expect(heartbeatTargetCount()).toBe(0);
  });

  test("a card with no live state registers nothing", () => {
    const wrapper = mount(WorkspaceCard, { props: props() });

    expect(wrapper.find(".workspace-card__status-dot").exists()).toBe(false);
    expect(heartbeatTargetCount()).toBe(0);

    wrapper.unmount();
  });
});

// The card's timestamp chip has exactly one meaning again: PR/git/attention
// "last activity". V2 moved "when did I last work here" out of the card and
// into the recent shortcut card, so the card no longer takes a second,
// recent-view-only timestamp that silently outranked this one.
describe("WorkspaceCard — last-activity timestamp", () => {
  test("shows the tree-view last activity with its own tooltip", () => {
    const wrapper = mount(WorkspaceCard, {
      props: props({ lastActivity: "2h", lastActivityTitle: "Last activity: yesterday" }),
    });

    const chip = wrapper.get(".workspace-card__last-activity");
    expect(chip.text()).toBe("2h");
    expect(chip.attributes("title")).toBe("Last activity: yesterday");

    wrapper.unmount();
  });

  test("shows no timestamp chip when there is no activity to report", () => {
    const wrapper = mount(WorkspaceCard, { props: props() });
    expect(wrapper.find(".workspace-card__last-activity").exists()).toBe(false);
    wrapper.unmount();
  });

  test("existing status indicators (task dot, star, attention) render unchanged alongside it", () => {
    const wrapper = mount(WorkspaceCard, {
      props: props({
        kind: "task",
        taskState: "running",
        starred: true,
        attentionCount: 2,
        lastActivity: "5m",
        lastActivityTitle: "Last activity: 5 minutes ago",
      }),
    });

    expect(wrapper.get(".workspace-card__status-dot").classes()).toContain("workspace-card__status-dot--running");
    expect(wrapper.get(".workspace-card__star").classes()).toContain("workspace-card__star--active");
    expect(wrapper.get(".workspace-card__attention-count").text()).toBe("2");
    expect(wrapper.get(".workspace-card__last-activity").text()).toBe("5m");

    wrapper.unmount();
  });
});

test("opens a linked GitHub issue only on the current connection host", () => {
  const origin = "https://ghe.example";
  const item = {
    ref: { origin, connectionId: "gh", issueId: "100", repository: "acme/widgets", number: 44 },
    summary: "Handle expired sessions",
    status: "open" as const,
  };
  const show = (host: string) =>
    mount(WorkspaceCard, {
      props: { workspace: { ...props().workspace, githubWorkItems: [item] }, githubHosts: new Map([["gh", host]]) },
    });
  const current = show(origin);
  expect(current.get('[aria-label="Linked GitHub issues"] a').attributes("href")).toBe(
    "https://ghe.example/acme/widgets/issues/44",
  );
  current.unmount();

  const reconnected = show("https://other.example");
  expect(reconnected.find('[aria-label="Linked GitHub issues"] a').exists()).toBe(false);
  expect(reconnected.get('[aria-label="Linked GitHub issues"]').text()).toContain("acme/widgets#44");
  reconnected.unmount();
});

test("labels the source PR and links it only through a matching GitHub host", () => {
  const origin = "https://ghe.example";
  const show = (host: string) =>
    mount(WorkspaceCard, {
      props: {
        workspace: {
          ...props().workspace,
          githubPullRequestSource: { origin, connectionId: "gh", repository: "acme/widgets", number: 44 },
        },
        githubHosts: new Map([["gh", host]]),
      },
    });
  const selector = '[aria-label="Source pull request"]';
  const wrapper = show(origin);
  expect(wrapper.get(selector).attributes("href")).toBe("https://ghe.example/acme/widgets/pull/44");
  wrapper.unmount();

  const reconnected = show("https://other.example");
  expect(reconnected.get(selector).attributes("href")).toBeUndefined();
  expect(reconnected.get(selector).text()).toContain("acme/widgets#44");
  reconnected.unmount();
});
