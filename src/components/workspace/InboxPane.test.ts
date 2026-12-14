/**
 * Component-level tests for InboxPane — the provider-parametrized merge of
 * the former AzureInboxPane.vue / GitHubInboxPane.vue (review §3.1 point 6).
 *
 * These run under jsdom (no dev server, no playwright) — they prove the
 * Vue conditional rendering for the popover triggers tracks `isMobile`
 * correctly, regardless of which dev server the e2e suite happens to
 * pick up. The matchMedia polyfill in test/vitest-setup.ts is overridden
 * per test via `setMatchMediaResult` so we can flip into desktop or
 * mobile mode without touching the viewport.
 */
import { afterEach, describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import InboxPane from "./InboxPane.vue";
import CustomSelect from "../common/CustomSelect.vue";
import AzurePipelinesTab from "./azure/AzurePipelinesTab.vue";
import GitHubProjectsPane from "./GitHubProjectsPane.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useRemoteDetailsStore } from "../../stores/remote-details.js";
import { REVIEW_PROVIDERS } from "../../../electron/shared/review-providers.js";
import { useGitHubProjectsNavigation } from "../../stores/github-projects-navigation.js";
import { useGitHubIssuesNavigation } from "../../stores/github-issues-navigation.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";

declare const setMatchMediaResult: (query: string, matches: boolean) => void;

type TestPrItem = {
  prKey: string;
  connectionId?: string;
  pullRequest: { id: number };
  repository: { name?: string };
  author: { id?: string; displayName: string; uniqueName?: string };
};
type MutableInboxFixture = {
  appState: { workspaces: Array<{ id: string; name: string; kind: string; panels: unknown[] }> };
  azureDevops?: { inbox: { recentlyUpdated: TestPrItem[]; needsAttention: TestPrItem[] } };
  github?: { inbox: { recentlyUpdated: TestPrItem[]; needsAttention: TestPrItem[] } };
};

function buildAzurePayload(overrides: Record<string, unknown> = {}): StatePayload {
  return {
    appState: {
      activeWorkspaceId: "ws-azure",
      activeProfileId: "default",
      workspaces: [{ id: "ws-azure", name: "Azure Inbox", kind: "azure", panels: [] }],
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-azure"] }],
    },
    azureDevops: {
      connections: [
        {
          id: "ado-1",
          label: "Mock org",
          orgUrl: "https://dev.azure.com/mock-org",
          login: "you@example.com",
          status: "ok",
          enabled: true,
        },
      ],
      inbox: {
        recentlyUpdated: [
          {
            prKey: "ado:1",
            project: { name: "MockProject" },
            repository: { name: "platform-api" },
            pullRequest: {
              id: 1,
              title: "Sample PR",
              isDraft: false,
              sourceRefName: "refs/heads/feat/x",
              targetRefName: "refs/heads/main",
              url: "",
            },
            author: { id: "alice", displayName: "Alice", uniqueName: "alice@example.com" },
            connectionId: "ado-1",
            role: "reviewer",
            hasAttention: true,
            attentionReason: "new comment",
            checks: { failedCount: 0, pendingCount: 0, passedCount: 1 },
          },
        ],
        needsAttention: [
          {
            prKey: "ado:1",
            project: { name: "MockProject" },
            repository: { name: "platform-api" },
            pullRequest: {
              id: 1,
              title: "Sample PR",
              isDraft: false,
              sourceRefName: "refs/heads/feat/x",
              targetRefName: "refs/heads/main",
              url: "",
            },
            author: { id: "alice", displayName: "Alice", uniqueName: "alice@example.com" },
            connectionId: "ado-1",
            role: "reviewer",
            hasAttention: true,
            attentionReason: "new comment",
            checks: { failedCount: 0, pendingCount: 0, passedCount: 1 },
          },
        ],
        needsMyReview: [],
        myPullRequests: [],
      },
      ...((overrides.azureDevops as Record<string, unknown>) || {}),
    },
    ...overrides,
  } as unknown as StatePayload;
}

function buildGitHubPayload(): StatePayload {
  return {
    appState: {
      activeWorkspaceId: "ws-github",
      activeProfileId: "default",
      workspaces: [{ id: "ws-github", name: "GitHub Inbox", kind: "github", panels: [] }],
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-github"] }],
      settings: { integrations: { github: { reviewRoot: "" } } },
    },
    github: {
      connections: [
        {
          id: "gh-1",
          label: "Mock GitHub",
          hostUrl: "https://github.com",
          currentUserLogin: "you",
          status: "ok",
          enabled: true,
        },
      ],
      inbox: {
        recentlyUpdated: [
          {
            prKey: "github:42",
            connectionId: "gh-1",
            repository: { fullName: "mock-org/strideterm" },
            pullRequest: {
              id: 42,
              number: 42,
              title: "Sample GitHub PR",
              draft: false,
              state: "open",
              nodeId: "pr-node",
              restId: 701,
              webUrl: "https://github.com/mock-org/strideterm/pull/42",
            },
            author: { login: "alice", displayName: "Alice" },
            role: "reviewer",
            hasAttention: true,
            attentionReason: "review state changed",
            checks: { failedCount: 0, pendingCount: 0, passedCount: 1 },
            reviewerSummary: {
              approvedCount: 0,
              changesRequestedCount: 0,
              pendingCount: 1,
              totalCount: 1,
              myIsRequested: true,
            },
          },
        ],
        needsMyReview: [],
        myPullRequests: [],
        needsAttention: [],
      },
    },
  } as unknown as StatePayload;
}

function buildGiteaPayload(workspaceId = "ws-gitea"): StatePayload {
  const github = buildGitHubPayload() as unknown as {
    github: { inbox: { recentlyUpdated: Array<Record<string, unknown>> } };
  };
  const pull = github.github.inbox.recentlyUpdated[0];
  return {
    appState: {
      activeWorkspaceId: workspaceId,
      activeProfileId: "default",
      workspaces: [{ id: workspaceId, name: "Gitea Inbox", kind: "gitea", panels: [] }],
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: [workspaceId] }],
      settings: { integrations: { gitea: { enabled: true, connections: [] } } },
    },
    gitea: {
      connections: [
        {
          id: "gt-1",
          label: "Mock Gitea",
          hostUrl: "https://gitea.example.com",
          currentUserLogin: "you",
          status: "ok",
          enabled: true,
        },
      ],
      inbox: {
        recentlyUpdated: [
          {
            ...pull,
            provider: "gitea",
            prKey: "https://gitea.example.com/mock-org/strideterm:42",
            connectionId: "gt-1",
            repository: { id: "17", name: "strideterm", fullName: "mock-org/strideterm" },
            pullRequest: {
              ...(pull.pullRequest as Record<string, unknown>),
              title: "Sample Gitea PR",
              number: 42,
              webUrl: "https://gitea.example.com/mock-org/strideterm/pulls/42",
            },
          },
        ],
        needsAttention: [],
        needsMyReview: [],
        myPullRequests: [],
      },
    },
  } as unknown as StatePayload;
}

function mountAzurePane(payload = buildAzurePayload()) {
  const appStore = useAppStore();
  appStore.payload = payload;
  return mount(InboxPane, {
    props: { workspaceId: "ws-azure", provider: "azure" },
    global: {
      stubs: {
        // The async PaneShell + PR row + audit log don't matter for the
        // chrome-collapse assertion; stubbing speeds up mount and avoids
        // pulling their dependencies into the test.
        PaneShell: true,
        PrRow: {
          props: ["item"],
          template: '<div class="azure-pr-row-stub">{{ item.author.displayName }}</div>',
        },
        AuditLog: true,
        AzurePipelinesTab: true,
      },
    },
  });
}

function mountGitHubPane(payload = buildGitHubPayload()) {
  const appStore = useAppStore();
  appStore.payload = payload;
  return mount(InboxPane, {
    props: { workspaceId: "ws-github", provider: "github" },
    global: {
      stubs: {
        PaneShell: true,
        PrRow: true,
        AuditLog: true,
        AzurePipelinesTab: true,
      },
    },
  });
}

function mountGiteaPane(payload = buildGiteaPayload()) {
  const appStore = useAppStore();
  appStore.payload = payload;
  const workspaceId = payload.appState.workspaces[0]?.id || "ws-gitea";
  return mount(InboxPane, {
    props: { workspaceId, provider: "gitea" },
    global: {
      stubs: { PaneShell: true, PrRow: true, AuditLog: true, AzurePipelinesTab: true },
    },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  // The inbox remembers its filters per workspace; every test starts unfiltered.
  window.localStorage.clear();
});

test("keeps the newest Projects navigation when activations finish out of order", async () => {
  const navigation = useGitHubProjectsNavigation();
  const view = { workspaceId: "ws-github", connectionId: "gh-1", projectId: "project", repository: "acme/web" };
  let resolveFirst!: () => void;
  const first = navigation.open(
    view,
    () =>
      new Promise<void>((resolve) => {
        resolveFirst = resolve;
      }),
  );
  const latest = { ...view, repository: "acme/other" };
  await navigation.open(latest, vi.fn().mockResolvedValue(undefined));
  resolveFirst();
  await first;
  expect(navigation.request).toEqual(latest);
});

test("consumes Projects navigation only in its destination inbox, even when the pane is reused", async () => {
  const store = useAppStore();
  store.payload = buildGitHubPayload();
  const navigation = useGitHubProjectsNavigation();
  const request = { workspaceId: "other-inbox", connectionId: "gh-1", projectId: "project", repository: "acme/web" };
  navigation.request = request;
  const wrapper = mount(InboxPane, {
    props: { workspaceId: "ws-github", provider: "github" },
    global: { stubs: { PaneShell: true, PrRow: true, AuditLog: true, GitHubProjectsPane: true } },
  });
  try {
    expect(navigation.request).toEqual(request);
    await wrapper.setProps({ workspaceId: "other-inbox" } as Parameters<typeof wrapper.setProps>[0]);
    expect(wrapper.getComponent(GitHubProjectsPane).props()).toMatchObject({ initialView: request });
    expect(navigation.request).toBeNull();
    await wrapper.setProps({ workspaceId: "ws-github" } as Parameters<typeof wrapper.setProps>[0]);
    expect(wrapper.getComponent(GitHubProjectsPane).props()).toMatchObject({ initialView: null });
  } finally {
    wrapper.unmount();
  }
});

test("labels cached GitHub results and distinguishes failed connections with no cached results", () => {
  const payload = buildGitHubPayload();
  payload.github.connections = [
    { ...payload.github.connections[0], status: "error", inboxStale: true, lastError: "Rate limited." },
    { id: "gh-2", label: "Other connection", enabled: true, status: "error", lastError: "Token expired." },
    { id: "gh-3", label: "Foreign account", enabled: true, profileId: "other", status: "error" },
  ] as unknown as typeof payload.github.connections;
  const wrapper = mountGitHubPane(payload);
  const callouts = wrapper.findAll('[data-testid="github-failure-callout"]');
  expect(callouts).toHaveLength(2);
  expect(callouts[0]!.text()).toContain("temporarily limiting requests");
  expect(callouts[0]!.text()).toContain("Showing pull requests from the last successful sync");
  expect(callouts[1]!.text()).toContain("Pull requests could not be refreshed.");
  expect(callouts[1]!.text()).toContain("Token expired.");
  expect(wrapper.text()).not.toContain("Foreign account");
  wrapper.unmount();
});

describe("GitHub refresh failures", () => {
  const retryAt = (ms: number) => new Date(Date.now() + ms).toISOString();
  const limited = (ms: number) =>
    `GitHub request failed (403): Rate limited (secondary limit). Retry after ${retryAt(ms)}.`;

  function failedPayload(over: Record<string, unknown>, emptyInbox: boolean) {
    const payload = buildGitHubPayload();
    payload.github.connections = [
      { ...payload.github.connections[0], status: "error", ...over },
    ] as unknown as typeof payload.github.connections;
    if (emptyInbox) {
      (payload.github as unknown as { inbox: unknown }).inbox = {
        recentlyUpdated: [],
        needsAttention: [],
        needsMyReview: [],
        myPullRequests: [],
      };
    }
    return payload;
  }

  test("a first load that failed says the list could not be loaded yet, not that there are no pull requests", () => {
    const wrapper = mountGitHubPane(failedPayload({ lastError: limited(180_000) }, true));
    expect(wrapper.text()).toContain("Pull requests couldn't be loaded yet.");
    expect(wrapper.text()).not.toContain("No active pull requests.");
    expect(wrapper.get('[data-testid="github-failure-callout"]').text()).toMatch(/try again at .+ \(in [23] min\)/);
    // The raw wording stays out of the pane and is kept for the details.
    expect(wrapper.get('[data-testid="github-failure-callout"]').text()).not.toContain("GitHub request failed (403)");
    wrapper.unmount();
  });

  test("a failure with an earlier list keeps showing that list with a note", () => {
    const payload = failedPayload({ lastError: limited(180_000), inboxStale: true }, false);
    const wrapper = mountGitHubPane(payload);
    expect(wrapper.text()).not.toContain("couldn't be loaded yet");
    expect(wrapper.text()).toContain("Showing pull requests from the last successful sync");
    expect(wrapper.findAllComponents({ name: "PrRow" }).length + wrapper.findAll("prrow-stub").length).toBeGreaterThan(
      0,
    );
    wrapper.unmount();
  });

  test("another kind of failure is readable and sits in the same callout", () => {
    const wrapper = mountGitHubPane(
      failedPayload({ lastError: "GitHub request failed (401): The token could not be authenticated." }, true),
    );
    const callout = wrapper.get('[data-testid="github-failure-callout"]');
    expect(callout.text()).toContain("Pull requests could not be refreshed. The token could not be authenticated.");
    expect(callout.text()).not.toContain("(401)");
    expect(callout.attributes("title")).toContain("HTTP 401");
    wrapper.unmount();
  });

  test("the countdown keeps running and turns into Retrying once the time has passed", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-09T17:46:00.000Z"));
      const wrapper = mountGitHubPane(
        failedPayload(
          {
            lastError:
              "GitHub request failed (403): Rate limited (secondary limit). Retry after 2026-12-09T17:49:00.000Z.",
          },
          true,
        ),
      );
      expect(wrapper.get('[data-testid="github-failure-callout"]').text()).toContain("(in 3 min)");
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(wrapper.get('[data-testid="github-failure-callout"]').text()).toContain("(in 1 min)");
      await vi.advanceTimersByTimeAsync(61_000);
      expect(wrapper.get('[data-testid="github-failure-callout"]').text()).toContain("Retrying…");
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

test("Connections tab shows one meta line and one sync line, and a failed attempt as an error", async () => {
  const payload = buildGitHubPayload();
  const iso = (ms: number) => new Date(Date.now() - ms).toISOString();
  payload.github.connections = [
    {
      ...payload.github.connections[0],
      status: "ok",
      lastError: "",
      lastSuccessAt: iso(5 * 60_000),
      lastSyncAt: iso(5 * 60_000),
    },
    {
      ...payload.github.connections[0],
      id: "gh-2",
      label: "Failing",
      status: "error",
      lastError: "Bad credentials",
      lastSuccessAt: iso(3 * 3600_000),
      lastSyncAt: iso(60_000),
    },
  ] as unknown as typeof payload.github.connections;
  const wrapper = mountGitHubPane(payload);
  await wrapper
    .findAll("button")
    .find((b) => b.text().startsWith("Connections"))!
    .trigger("click");
  await flushPromises();
  const cards = wrapper.findAll(".connection-card");
  expect(cards).toHaveLength(2);
  const ok = cards[0].get(".connection-card__sync");
  expect(ok.text()).toBe("Synced 5m ago");
  expect(ok.attributes("title")).toBe(
    new Date((payload.github.connections[0] as unknown as { lastSuccessAt: string }).lastSuccessAt).toLocaleString(),
  );
  expect(cards[0].text()).not.toContain("Last sync");
  const failed = cards[1].get(".connection-card__sync");
  expect(failed.text()).toBe("Last attempt failed 1m ago · last success 3h ago");
  expect(failed.classes()).toContain("connection-card__sync--failed");
  expect(cards[1].get(".connection-error").text()).toContain("Bad credentials");
  wrapper.unmount();
});

test("shows incomplete GitHub searches for enabled connections in the current profile", () => {
  const payload = buildGitHubPayload();
  payload.github.connections = [
    { ...payload.github.connections[0], label: "Visible account", inboxSearchPartial: true },
    { id: "gh-2", label: "Disabled account", enabled: false, inboxSearchPartial: true },
    { id: "gh-3", label: "Foreign account", enabled: true, profileId: "other", inboxSearchPartial: true },
  ] as unknown as typeof payload.github.connections;
  const wrapper = mountGitHubPane(payload);
  expect(wrapper.get('[role="status"]').text()).toBe("Visible account · GitHub inbox search results are incomplete.");
  wrapper.unmount();
});

test("filters loaded GitHub pull requests and restores the query from a saved view", async () => {
  const wrapper = mountGitHubPane(buildGitHubPayload());
  const query = wrapper.get<HTMLInputElement>('input[aria-label="Filter loaded pull requests"]');
  await query.setValue("sample ALICE #42");
  expect(wrapper.text()).not.toContain("No pull requests match the selected filters.");
  await wrapper.get('input[aria-label="Inbox view name"]').setValue("Alice reviews");
  const form = wrapper.findAll("form").find((entry) => entry.find('input[aria-label="Inbox view name"]').exists())!;
  await form.trigger("submit");

  await query.setValue("unmatched");
  expect(wrapper.text()).toContain("No pull requests match the selected filters.");
  const saved = wrapper.findAll("button").find((button) => button.text() === "Alice reviews")!;
  await saved.trigger("click");
  expect(query.element.value).toBe("sample ALICE #42");
  expect(wrapper.text()).not.toContain("No pull requests match the selected filters.");
  wrapper.unmount();
});

test("Gitea saves and restores inbox views in a provider-specific key", async () => {
  const workspaceId = "shared-test-inbox";
  const githubKey = `strideterm.github-inbox-views.${encodeURIComponent(JSON.stringify(["default", workspaceId]))}`;
  const giteaKey = `strideterm.gitea-inbox-views.${encodeURIComponent(JSON.stringify(["default", workspaceId]))}`;
  window.localStorage.setItem(
    githubKey,
    JSON.stringify([{ name: "GitHub only", tab: "all", repos: [], sort: "activity", hideDrafts: false, query: "" }]),
  );
  const wrapper = mountGiteaPane(buildGiteaPayload(workspaceId));
  expect(wrapper.text()).not.toContain("GitHub only");
  const query = wrapper.get<HTMLInputElement>('input[aria-label="Filter loaded pull requests"]');
  await query.setValue("sample GITEA #42");
  await wrapper.get('input[aria-label="Inbox view name"]').setValue("Gitea sample");
  await wrapper
    .findAll("form")
    .find((form) => form.find('input[aria-label="Inbox view name"]').exists())!
    .trigger("submit");
  expect(JSON.parse(window.localStorage.getItem(giteaKey) || "[]")).toMatchObject([
    { name: "Gitea sample", tab: "all", query: "sample GITEA #42" },
  ]);
  await query.setValue("unmatched");
  expect(wrapper.text()).toContain("No pull requests match the selected filters.");
  await wrapper.get('button[title="Apply the filters saved in this view"]').trigger("click");
  expect(query.element.value).toBe("sample GITEA #42");
  expect(wrapper.text()).not.toContain("No pull requests match the selected filters.");
  expect(window.localStorage.getItem(githubKey)).toContain("GitHub only");
  wrapper.unmount();
});

describe("InboxPane (azure) responsive chrome", () => {
  test("on desktop viewport the inline tabs + actions are visible, no popover triggers", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountAzurePane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox__tabs-trigger").exists()).toBe(false);
    expect(wrapper.find(".azure-inbox__menu-trigger").exists()).toBe(false);
    // Inline tabs strip + actions cluster always present in DOM
    expect(wrapper.find(".azure-inbox__tabs").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox__actions").exists()).toBe(true);
  });

  test("on mobile viewport the popover triggers render inside the inbox shell", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountAzurePane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox__tabs-trigger").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox__menu-trigger").exists()).toBe(true);
  });

  test("clicking the tabs trigger opens the tabs popover (toggles --tabs-menu-open class)", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountAzurePane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(false);
    await wrapper.find(".azure-inbox__tabs-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(true);
    // Backdrop dismisses
    await wrapper.find(".azure-inbox__menu-backdrop").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(false);
  });

  test("clicking the actions trigger opens the actions popover", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountAzurePane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(false);
    await wrapper.find(".azure-inbox__menu-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(true);
    await wrapper.find(".azure-inbox__menu-backdrop").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(false);
  });

  test("opening one popover closes the other (mutually exclusive)", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountAzurePane();
    await flushPromises();

    await wrapper.find(".azure-inbox__tabs-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(true);
    await wrapper.find(".azure-inbox__menu-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(false);
  });

  test("active tab info renders inside the trigger label on mobile", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountAzurePane();
    await flushPromises();

    // Default tab is "Needs attention" (most-actionable-first) — azure only.
    const triggerLabel = wrapper.find(".azure-inbox__tabs-trigger__label").text();
    expect(triggerLabel).toBe("Needs attention");
  });
});

function buildPr(id: number, author: string, repo = "platform-api", extra: Record<string, unknown> = {}) {
  const { pullRequest: pullRequestExtra, ...rest } = extra;
  return {
    prKey: `ado:${id}`,
    connectionId: "ado-1",
    project: { name: "MockProject" },
    repository: { name: repo },
    pullRequest: {
      id,
      title: `PR ${id}`,
      isDraft: false,
      sourceRefName: `refs/heads/feat/${id}`,
      targetRefName: "refs/heads/main",
      url: "",
      ...(pullRequestExtra as object),
    },
    author: {
      id: author.toLowerCase(),
      displayName: author,
      uniqueName: `${author.toLowerCase()}@example.com`,
    },
    role: "reviewer",
    hasAttention: true,
    attentionReason: "new comment",
    checks: { failedCount: 0, pendingCount: 0, passedCount: 1 },
    ...rest,
  };
}

function payloadWithPrs(prs: ReturnType<typeof buildPr>[]) {
  return buildAzurePayload({
    azureDevops: {
      connections: [
        {
          id: "ado-1",
          label: "Mock org",
          orgUrl: "https://dev.azure.com/mock-org",
          login: "you@example.com",
          status: "ok",
          enabled: true,
        },
      ],
      inbox: {
        recentlyUpdated: prs,
        needsAttention: prs,
        needsMyReview: prs,
        myPullRequests: [],
      },
    },
  });
}

function group(wrapper: ReturnType<typeof mountAzurePane>, label: string) {
  return wrapper.get(`[aria-label="${label}"]`);
}

function chipNames(el: ReturnType<typeof group>) {
  return el
    .findAll("button")
    .map((button) => (button.find("span").exists() ? button.get("span").text() : button.text()));
}

function rowAuthors(wrapper: ReturnType<typeof mountAzurePane>) {
  return wrapper.findAll(".azure-pr-row-stub").map((row) => row.text());
}

function customSelect(wrapper: ReturnType<typeof mountAzurePane>, className: string) {
  const select = wrapper.findAllComponents(CustomSelect).find((candidate) => candidate.classes(className));
  if (!select) throw new Error(`no CustomSelect .${className}`);
  return select;
}

function selectProps(select: ReturnType<typeof customSelect>) {
  return select.props() as unknown as { modelValue: unknown; options: Array<{ value: string; label: string }> };
}

async function openTab(wrapper: ReturnType<typeof mountAzurePane>, name: string) {
  await wrapper
    .findAll(".azure-tab")
    .find((b) => b.text().startsWith(name))!
    .trigger("click");
  await flushPromises();
}

describe("InboxPane (azure) filters", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("author chips carry counts and filter the PR rows", async () => {
    const wrapper = mountAzurePane(payloadWithPrs([buildPr(1, "Alice"), buildPr(2, "Bob"), buildPr(3, "Carol")]));
    await flushPromises();

    const authors = group(wrapper, "Author");
    expect(authors.find("select").exists()).toBe(false);
    expect(chipNames(authors)).toEqual(["All authors", "Alice", "Bob", "Carol"]);
    expect(
      authors
        .get(".azure-inbox__author-chips")
        .findAll(".azure-inbox__pill")
        .map((p) => p.text()),
    ).toEqual(["1", "1", "1"]);

    await authors.findAll("button")[2].trigger("click");
    expect(rowAuthors(wrapper)).toEqual(["Bob"]);
    expect(authors.findAll("button")[2].attributes("aria-pressed")).toBe("true");
  });

  test("the current user comes first as You, then by PR count, then by name", async () => {
    const wrapper = mountAzurePane(
      payloadWithPrs([
        buildPr(1, "Zed", "platform-api", { role: "author" }),
        buildPr(2, "Alice"),
        buildPr(3, "Bob"),
        buildPr(4, "Bob"),
      ]),
    );
    await flushPromises();
    expect(chipNames(group(wrapper, "Author"))).toEqual(["All authors", "You", "Bob", "Alice"]);
  });

  test("a shared Azure project becomes the row prefix and chips show the repo name; mixed projects show project/repo", async () => {
    const same = mountAzurePane(payloadWithPrs([buildPr(1, "Alice", "api"), buildPr(2, "Bob", "web")]));
    await flushPromises();
    expect(group(same, "Repository").get(".azure-inbox__filter-label").text()).toBe("MockProject /");
    expect(chipNames(group(same, "Repository"))).toEqual(["All repos", "api", "web"]);
    same.unmount();

    const mixed = mountAzurePane(
      payloadWithPrs([buildPr(1, "Alice", "api"), buildPr(2, "Bob", "web", { project: { name: "Other" } })]),
    );
    await flushPromises();
    expect(chipNames(group(mixed, "Repository"))).toEqual(["All repos", "MockProject/api", "Other/web"]);
  });

  test("combines author and repository filters", async () => {
    const wrapper = mountAzurePane(
      payloadWithPrs([buildPr(1, "Alice", "api"), buildPr(2, "Bob", "api"), buildPr(3, "Bob", "web")]),
    );
    await flushPromises();

    await group(wrapper, "Repository")
      .findAll("button")
      .find((button) => button.text() === "api")!
      .trigger("click");
    await group(wrapper, "Author")
      .findAll("button")
      .find((button) => button.text().startsWith("Bob"))!
      .trigger("click");

    expect(rowAuthors(wrapper)).toEqual(["Bob"]);
  });

  test("several repositories and several authors can be picked at once; All clears the pick", async () => {
    const wrapper = mountAzurePane(
      payloadWithPrs([
        buildPr(1, "Alice", "api"),
        buildPr(2, "Bob", "web"),
        buildPr(3, "Carol", "ops"),
        buildPr(4, "Dave", "api"),
      ]),
    );
    await flushPromises();
    const chip = (groupName: string, label: string) =>
      group(wrapper, groupName)
        .findAll("button")
        .find((button) => button.text().startsWith(label))!;

    await chip("Repository", "api").trigger("click");
    await chip("Repository", "web").trigger("click");
    expect(rowAuthors(wrapper)).toEqual(["Alice", "Bob", "Dave"]);
    expect(chip("Repository", "api").attributes("aria-pressed")).toBe("true");
    expect(chip("Repository", "web").attributes("aria-pressed")).toBe("true");
    expect(chip("Repository", "All repos").attributes("aria-pressed")).toBe("false");

    await chip("Author", "Alice").trigger("click");
    await chip("Author", "Bob").trigger("click");
    expect(rowAuthors(wrapper)).toEqual(["Alice", "Bob"]);

    // A second click takes one value back out.
    await chip("Repository", "web").trigger("click");
    expect(rowAuthors(wrapper)).toEqual(["Alice"]);

    await chip("Repository", "All repos").trigger("click");
    await chip("Author", "All authors").trigger("click");
    expect(rowAuthors(wrapper)).toEqual(["Alice", "Bob", "Carol", "Dave"]);
  });

  test("the filters are remembered for the next start of the same inbox", async () => {
    const prs = [
      buildPr(1, "Alice", "api"),
      buildPr(2, "Bob", "web"),
      buildPr(3, "Carol", "api", { pullRequest: { isDraft: true } }),
    ];
    const first = mountAzurePane(payloadWithPrs(prs));
    await flushPromises();
    await group(first, "Repository")
      .findAll("button")
      .find((button) => button.text() === "api")!
      .trigger("click");
    await customSelect(first, "azure-inbox__sort").setValue("created");
    await first.get('input[type="checkbox"]').setValue(true);
    first.unmount();

    const second = mountAzurePane(payloadWithPrs(prs));
    await flushPromises();
    expect(rowAuthors(second)).toEqual(["Alice"]);
    expect(
      group(second, "Repository")
        .findAll("button")
        .find((button) => button.text() === "api")!
        .attributes("aria-pressed"),
    ).toBe("true");
    expect(selectProps(customSelect(second, "azure-inbox__sort")).modelValue).toBe("created");
    expect((second.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true);
  });

  test("a remembered pick with no PR right now stays visible, so it never hides the list silently", async () => {
    window.localStorage.setItem(
      "strideterm-inbox-filters-v1:ws-azure",
      JSON.stringify({ repos: ["MockProject/gone"], authors: ["Zoe"], authorNames: { Zoe: "Zoe Former" } }),
    );
    const wrapper = mountAzurePane(payloadWithPrs([buildPr(1, "Alice", "api"), buildPr(2, "Bob", "web")]));
    await flushPromises();

    const gone = group(wrapper, "Repository")
      .findAll("button")
      .find((button) => button.text() === "gone")!;
    expect(gone.attributes("aria-pressed")).toBe("true");
    const zoe = group(wrapper, "Author")
      .findAll("button")
      .find((button) => button.text().startsWith("Zoe Former"))!;
    expect(zoe.attributes("aria-pressed")).toBe("true");
    expect(wrapper.text()).toContain("No pull requests match the selected filters.");

    await gone.trigger("click");
    await zoe.trigger("click");
    expect(rowAuthors(wrapper)).toEqual(["Alice", "Bob"]);
  });

  test("each inbox keeps its own filters", async () => {
    const prs = [buildPr(1, "Alice", "api"), buildPr(2, "Bob", "web")];
    const azure = mountAzurePane(payloadWithPrs(prs));
    await flushPromises();
    await group(azure, "Repository")
      .findAll("button")
      .find((button) => button.text() === "api")!
      .trigger("click");
    azure.unmount();

    expect(JSON.parse(window.localStorage.getItem("strideterm-inbox-filters-v1:ws-azure") || "{}").repos).toEqual([
      "MockProject/api",
    ]);
    expect(window.localStorage.getItem("strideterm-inbox-filters-v1:ws-azure-secondary")).toBeNull();
  });

  describe("author chips fit the available width", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    test("chips that do not fit move into a +N more select that filters and takes the active style", async () => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(700);
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);

      const prs = ["Alice", "Bob", "Carol", "Dave", "Erin", "Frank"].map((n, i) => buildPr(i + 1, n));
      const wrapper = mountAzurePane(payloadWithPrs(prs));
      await flushPromises();

      const authors = group(wrapper, "Author");
      expect(chipNames(authors.get(".azure-inbox__author-chips") as never)).toEqual([
        "All authors",
        "Alice",
        "Bob",
        "Carol",
      ]);
      const select = customSelect(wrapper, "azure-inbox__more-select");
      const optionLabels = () => selectProps(select).options.map((option) => option.label);
      expect(optionLabels()).toEqual(["+3 more", "Dave (1)", "Erin (1)", "Frank (1)"]);
      // The visible chip is sized to its own label, not to the longest option.
      expect(wrapper.get(".azure-inbox__more-label").text()).toBe("+3 more");

      // The invisible picker over the chip is a real button that opens the app's own list.
      await wrapper.get('button[aria-label="More authors"]').trigger("click");
      const frank = Array.from(document.body.querySelectorAll(".custom-select__option")).find(
        (option) => option.textContent?.trim() === "Frank (1)",
      )!;
      frank.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(rowAuthors(wrapper)).toEqual(["Frank"]);
      const chip = wrapper.get(".azure-inbox__more");
      expect(chip.attributes("data-active")).toBe("true");
      expect(chip.get(".azure-inbox__more-label").text()).toBe("Frank");
      expect(chip.get(".azure-inbox__pill").text()).toBe("1");
      // The list is back on "+3 more" and marks who is picked.
      expect(selectProps(select).modelValue).toBe("");
      expect(optionLabels()).toContain("✓ Frank (1)");

      select.vm.$emit("change", "dave");
      await flushPromises();
      expect(rowAuthors(wrapper)).toEqual(["Dave", "Frank"]);
      expect(chip.get(".azure-inbox__more-label").text()).toBe("+2 authors");

      // Picking a picked author again takes them out.
      select.vm.$emit("change", "frank");
      await flushPromises();
      expect(rowAuthors(wrapper)).toEqual(["Dave"]);
    });
  });

  test("with no layout information every author chip is shown and there is no select", async () => {
    const prs = ["Alice", "Bob", "Carol", "Dave", "Erin", "Frank"].map((n, i) => buildPr(i + 1, n));
    const wrapper = mountAzurePane(payloadWithPrs(prs));
    await flushPromises();
    expect(chipNames(group(wrapper, "Author"))).toHaveLength(7);
    expect(wrapper.find('[aria-label="More authors"]').exists()).toBe(false);
  });

  test("Hide drafts drops draft PRs", async () => {
    const wrapper = mountAzurePane(
      payloadWithPrs([buildPr(1, "Alice"), buildPr(2, "Bob", "platform-api", { pullRequest: { isDraft: true } })]),
    );
    await flushPromises();
    expect(rowAuthors(wrapper)).toEqual(["Alice", "Bob"].sort((a, b) => a.localeCompare(b)));

    await wrapper.get('input[type="checkbox"]').setValue(true);
    expect(rowAuthors(wrapper)).toEqual(["Alice"]);
  });

  test("Sort orders rows inside a group by activity, attention or creation date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-05T00:00:00.000Z"));
    try {
      const wrapper = mountAzurePane(
        payloadWithPrs([
          buildPr(1, "Ann", "platform-api", {
            hasAttention: false,
            lastActivityAt: "2026-01-01T00:00:00.000Z",
            pullRequest: { creationDate: "2026-01-04T00:00:00.000Z" },
          }),
          buildPr(2, "Bob", "platform-api", {
            hasAttention: false,
            lastActivityAt: "2026-01-03T00:00:00.000Z",
            pullRequest: { creationDate: "2026-01-01T00:00:00.000Z" },
          }),
          buildPr(3, "Cid", "platform-api", {
            hasAttention: true,
            lastActivityAt: "2026-01-02T00:00:00.000Z",
            pullRequest: { creationDate: "2026-01-02T00:00:00.000Z" },
          }),
        ]),
      );
      await flushPromises();
      await openTab(wrapper, "All");

      expect(rowAuthors(wrapper)).toEqual(["Bob", "Cid", "Ann"]);
      const sort = customSelect(wrapper, "azure-inbox__sort");
      await sort.setValue("attention");
      expect(rowAuthors(wrapper)).toEqual(["Cid", "Bob", "Ann"]);
      await sort.setValue("created");
      expect(rowAuthors(wrapper)).toEqual(["Ann", "Cid", "Bob"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("InboxPane (azure) groups", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("a repo group header shows project, repo, count, unread and attention, and collapses its rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-05T00:00:00.000Z"));
    const wrapper = mountAzurePane(
      payloadWithPrs([
        buildPr(1, "Alice", "api", { lastRemoteActivityAt: "2026-01-02T00:00:00.000Z" }),
        buildPr(2, "Bob", "api", {
          hasAttention: false,
          lastSeenActivityAt: "2026-01-02T00:00:00.000Z",
          lastRemoteActivityAt: "2026-01-02T00:00:00.000Z",
        }),
      ]),
    );
    await flushPromises();
    await openTab(wrapper, "All");

    const header = wrapper.get(".azure-repo-group__heading button");
    expect(wrapper.get(".azure-repo-group__heading").element.tagName).toBe("H2");
    expect(header.get(".azure-repo-group__project").text()).toBe("MockProject /");
    expect(header.get(".azure-repo-group__name").text()).toBe("api");
    expect(header.get(".azure-repo-group__count").text()).toBe("2");
    expect(header.get(".azure-repo-group__stats").text()).toContain("1 unread");
    expect(header.get(".azure-repo-group__attention").text()).toBe("1 needs attention");
    expect(header.attributes("aria-expanded")).toBe("true");
    expect(rowAuthors(wrapper)).toHaveLength(2);

    await header.trigger("click");
    expect(header.attributes("aria-expanded")).toBe("false");
    expect(rowAuthors(wrapper)).toHaveLength(0);
    await header.trigger("click");
    expect(rowAuthors(wrapper)).toHaveLength(2);
    vi.useRealTimers();
  });

  test("PRs idle for more than 30 days are folded behind a toggle row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
    try {
      const wrapper = mountAzurePane(
        payloadWithPrs([
          buildPr(1, "Ann", "api", { lastActivityAt: "2026-02-25T00:00:00.000Z" }),
          buildPr(2, "Bob", "api", { lastActivityAt: "2026-01-01T00:00:00.000Z" }),
          buildPr(3, "Cid", "api", { lastActivityAt: "2025-12-01T00:00:00.000Z" }),
        ]),
      );
      await flushPromises();
      await openTab(wrapper, "All");

      expect(rowAuthors(wrapper)).toEqual(["Ann"]);
      const toggle = wrapper.get(".azure-repo-group__older");
      expect(toggle.text()).toContain("2 older than 30 days");
      expect(toggle.text()).toContain("last activity 59 d – 90 d ago");
      expect(toggle.attributes("aria-expanded")).toBe("false");

      await toggle.trigger("click");
      expect(rowAuthors(wrapper)).toEqual(["Ann", "Bob", "Cid"]);
      expect(wrapper.get(".azure-repo-group__older").text()).toContain("Hide 2 older pull requests");
    } finally {
      vi.useRealTimers();
    }
  });

  test("reason codes bucket the Needs attention tab; a payload without them keeps the role buckets", async () => {
    const reason = (code: string, label: string) => ({
      attentionReason: label,
      attentionReasons: [{ code, label, ackOnSeen: true }],
    });
    const wrapper = mountAzurePane(
      payloadWithPrs([
        buildPr(1, "Ann", "api", reason("group-review-requested", "Review requested via Core Team")),
        buildPr(2, "Bob", "api", reason("conflicts", "Merge conflicts")),
        buildPr(3, "Cid", "api", reason("replies", "2 replies to you")),
        buildPr(4, "Dan", "api", reason("something-new", "Something")),
      ]),
    );
    await flushPromises();
    expect(wrapper.findAll(".azure-repo-group__name").map((n) => n.text())).toEqual([
      "Waiting for your review",
      "Your pull requests",
      "Replies to you",
      "Other activity",
    ]);
  });
});

describe("InboxPane (azure) connections tab", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("shows the reviewer-group recognition status, muted for ok and in the danger colour for an error", async () => {
    const payload = buildAzurePayload();
    const conn = payload.azureDevops!.connections as unknown as Array<Record<string, unknown>>;
    conn[0].groupMembership = { status: "ok", count: 3 };
    const wrapper = mountAzurePane(payload);
    await flushPromises();
    await openTab(wrapper, "Connections");
    expect(wrapper.text()).toContain("Reviewer groups: 3 recognised");
    wrapper.unmount();

    conn[0].groupMembership = { status: "error", error: "403 Forbidden" };
    const failed = mountAzurePane(payload);
    await flushPromises();
    await openTab(failed, "Connections");
    const line = failed.findAll("p").find((d) => d.text() === "Reviewer groups not recognised: 403 Forbidden")!;
    expect(line.classes()).toContain("connection-card__meta--danger");
  });
});

/**
 * Regression coverage for review-code-quality-2026-07.md finding 1.3: the
 * toolbar Refresh and connection-delete handlers were try/finally with no
 * catch, so a failed call silently reset the busy flag with zero
 * user-visible feedback. Both now go through notifications.runWithToast.
 */
describe("InboxPane (azure) — refresh and delete-connection surface failures instead of silently succeeding", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("handleRefresh: rejection is caught and surfaced as a toast, busy resets", async () => {
    const appStore = useAppStore();
    appStore.payload = buildAzurePayload();
    vi.spyOn(appStore, "refreshAzure").mockRejectedValue(new Error("network down"));
    const wrapper = mountAzurePane();
    await flushPromises();

    const refreshBtn = wrapper.findAll("button").find((b) => b.text().includes("Refresh"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Refresh failed");
    expect(refreshBtn.text()).toBe("Refresh");
    expect(refreshBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleDeleteConnection: rejection is caught and surfaced as a toast, busy resets", async () => {
    const appStore = useAppStore();
    appStore.payload = buildAzurePayload();
    vi.spyOn(appStore, "deleteAzureConnection").mockRejectedValue(new Error("connection in use"));
    const wrapper = mountAzurePane();
    await flushPromises();

    const connectionsTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Connections"))!;
    await connectionsTabBtn.trigger("click");

    const deleteBtn = wrapper.findAll("button").find((b) => b.text() === "Delete")!;
    await deleteBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Delete connection failed");
    expect(deleteBtn.attributes("disabled")).toBeUndefined();
  });
});

describe("InboxPane (azure) Pipelines tab", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("selecting the Pipelines tab renders AzurePipelinesTab with this profile's connections (azure only)", async () => {
    const wrapper = mountAzurePane();
    await flushPromises();

    const pipelinesTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Pipelines"));
    expect(pipelinesTabBtn).toBeTruthy();
    // Each tab's content is gated on activeTab === tab.id, so the pane isn't
    // mounted until the tab is actually selected.
    expect(wrapper.findComponent(AzurePipelinesTab).exists()).toBe(false);

    await pipelinesTabBtn!.trigger("click");
    await flushPromises();

    const pipelinesTab = wrapper.findComponent(AzurePipelinesTab);
    expect(pipelinesTab.exists()).toBe(true);
    const pipelinesTabProps = pipelinesTab.props() as { workspaceId: string; connections: Array<{ id: string }> };
    expect(pipelinesTabProps.workspaceId).toBe("ws-azure");
    expect(pipelinesTabProps.connections.map((c) => c.id)).toEqual(["ado-1"]);
  });
});

describe("InboxPane (azure) needs-attention sub-bucketing", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("PRs needing attention for different reasons render as separate labeled buckets", async () => {
    const reviewerPr = buildPr(1, "Alice"); // role: "reviewer" -> "You were asked to review"
    const authorPr = { ...buildPr(2, "Bob"), role: "author" }; // -> "Your PRs need a look"
    const wrapper = mountAzurePane(payloadWithPrs([reviewerPr, authorPr]));
    await flushPromises();

    // Default tab is "Needs attention" (azure only) — no tab switch needed.
    const groups = wrapper.findAll(".azure-repo-group");
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.find(".azure-repo-group__name").text())).toEqual([
      "You were asked to review",
      "Your PRs need a look",
    ]);
    expect(groups.map((g) => g.find(".azure-repo-group__count").text())).toEqual(["1", "1"]);
    expect(groups[0].find(".azure-pr-row-stub").text()).toBe("Alice");
    expect(groups[1].find(".azure-pr-row-stub").text()).toBe("Bob");
  });
});

/**
 * Mark as read is an icon button on every row of every PR tab (it replaced
 * the Needs-attention-only "Seen" text button). These tests mount the real
 * PrRow so the button is actually observable.
 */
describe("InboxPane (azure) mark as read", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  function mountAzurePaneWithRealPrRow(payload: StatePayload) {
    const appStore = useAppStore();
    appStore.payload = payload as unknown as StatePayload;
    return mount(InboxPane, {
      props: { workspaceId: "ws-azure", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
  }

  test("is offered on every PR tab", async () => {
    const wrapper = mountAzurePaneWithRealPrRow(payloadWithPrs([buildPr(1, "Alice")]));
    await flushPromises();

    for (const tab of ["Needs attention", "All", "Needs review"]) {
      await openTab(wrapper as never, tab);
      expect(wrapper.find('button[aria-label="Mark #1 as read"]').exists()).toBe(true);
    }
  });

  test("clicking it marks the PR seen via the store, and once the backend drops it the attention bucket empties", async () => {
    const wrapper = mountAzurePaneWithRealPrRow(payloadWithPrs([buildPr(1, "Alice")]));
    const appStore = useAppStore();
    vi.spyOn(appStore, "markAzurePrSeen").mockImplementation(async () => {
      // Simulate the real flow: the API round-trip completes and the next
      // broadcast state no longer lists this PR as needing attention.
      appStore.payload = payloadWithPrs([]);
    });
    await flushPromises();

    expect(wrapper.text()).toContain("Alice");
    await wrapper.get('button[aria-label="Mark #1 as read"]').trigger("click");
    await flushPromises();

    expect(appStore.markAzurePrSeen).toHaveBeenCalledWith("ado:1");
    expect(wrapper.findAll(".azure-repo-group")).toHaveLength(0);
    expect(wrapper.text()).not.toContain("Alice");
  });

  test("a review request gets no chip under 'Waiting for your review', but keeps it in a repository group", async () => {
    const pr = buildPr(1, "Alice", "platform-api", {
      attentionReason: "Your review",
      attentionReasons: [{ code: "review-requested", label: "Your review", ackOnSeen: false }],
    });
    const wrapper = mountAzurePaneWithRealPrRow(payloadWithPrs([pr]));
    await flushPromises();

    await openTab(wrapper as never, "Needs attention");
    expect(wrapper.text()).toContain("Waiting for your review");
    expect(wrapper.find(".azure-pr-row__chip--attention").exists()).toBe(false);
    // The bucket mixes repositories, so the row names its own.
    expect(wrapper.get(".azure-pr-row__repo").text()).toBe("platform-api");

    await openTab(wrapper as never, "All");
    expect(wrapper.get(".azure-pr-row__chip--attention").text()).toBe("Your review");
    expect(wrapper.find(".azure-pr-row__repo").exists()).toBe(false);
  });
});

describe("InboxPane (github) PR list", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  function mountRealGitHub() {
    const payload = buildGitHubPayload() as unknown as MutableInboxFixture & {
      github: { inbox: { recentlyUpdated: Array<Record<string, unknown>> } };
    };
    const first = payload.github.inbox.recentlyUpdated[0];
    first.connectionId = "gh-1";
    payload.github.inbox.recentlyUpdated.push({
      ...first,
      prKey: "github:43",
      repository: { fullName: "other-org/tools" },
      pullRequest: { id: 43, number: 43, title: "A draft", draft: true },
    });
    const appStore = useAppStore();
    appStore.payload = payload as unknown as StatePayload;
    return mount(InboxPane, {
      props: { workspaceId: "ws-github", provider: "github" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
  }

  test("closes the pull request preview when another tab is chosen", async () => {
    const wrapper = mountRealGitHub();
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text().startsWith(label))!;
    await button("Find pull request").trigger("click");
    expect(wrapper.find(".github-pr-lookup").exists()).toBe(true);
    await button("Issues").trigger("click");
    await flushPromises();
    expect(wrapper.find(".github-pr-lookup").exists()).toBe(false);
  });

  test("keeps the newest closure when GitHub history pages overlap", async () => {
    const appStore = useAppStore();
    const item = {
      repository: "acme/web",
      number: 42,
      webUrl: "https://github.com/acme/web/pull/42",
      title: "Current closure",
      closedAt: "2026-03-16T10:00:00Z",
      merged: true,
    };
    const listGitHubClosedPullRequests = vi
      .fn()
      .mockResolvedValueOnce({ items: [item], partial: false, nextPage: 2 })
      .mockResolvedValueOnce({
        items: [{ ...item, title: "Older closure", closedAt: "2026-03-15T10:00:00Z", merged: false }],
        partial: false,
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), listGitHubClosedPullRequests });
    const wrapper = mountRealGitHub();
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Recently closed").trigger("click");
    const history = wrapper.get('section[aria-label="Recently closed pull requests"]');
    await history.get("form").trigger("submit");
    await flushPromises();
    await button("Load more closed PRs").trigger("click");
    await flushPromises();
    expect(history.findAll("article")).toHaveLength(1);
    expect(history.get("article").text()).toContain("Current closure");
    expect(history.text()).toContain("Showing partial results.");
    wrapper.unmount();
  });

  test("uses the verified GitHub pull request when copying and opening lookup results", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const url = "https://github.com/mock-org/strideterm/pull/42";
    const lookupGitHubPullRequest = vi.fn().mockResolvedValue({
      prKey: "github:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Sample GitHub PR",
      state: "open",
      webUrl: url,
      pullRequestNodeId: "pr-node",
      pullRequestRestId: 701,
    });
    const openReview = vi.spyOn(appStore, "openGitHubPullRequest").mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest } as ReturnType<
      typeof appStore.getApi
    >);
    try {
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Find pull request")!
        .trigger("click");
      await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
      await wrapper.get(".github-pr-lookup__form").trigger("submit");
      await flushPromises();

      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Copy PR link")!
        .trigger("click");
      await flushPromises();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
      expect(wrapper.get('[role="status"]').text()).toBe("Link copied");
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Review in worktree")!
        .trigger("click");
      expect(openReview).toHaveBeenCalledExactlyOnceWith("github:42", "", {
        forceReview: true,
        expectedNodeId: "pr-node",
        expectedRestId: 701,
      });
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      wrapper.unmount();
    }
  });

  test("follows and unfollows the verified GitHub pull request from its preview", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const url = "https://github.com/mock-org/strideterm/pull/42";
    const lookupGitHubPullRequest = vi.fn().mockResolvedValue({
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Sample GitHub PR",
      state: "open",
      webUrl: url,
      followed: false,
    });
    const setGitHubPullRequestFollow = vi
      .fn()
      .mockResolvedValueOnce({ followed: true })
      .mockResolvedValueOnce({ followed: false });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
      setGitHubPullRequestFollow,
    } as ReturnType<typeof appStore.getApi>);
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();
    await button("Follow PR").trigger("click");
    await flushPromises();
    expect(button("Unfollow PR").attributes("aria-pressed")).toBe("true");
    await button("Unfollow PR").trigger("click");
    await flushPromises();
    expect(button("Follow PR").attributes("aria-pressed")).toBe("false");
    expect(setGitHubPullRequestFollow.mock.calls).toEqual([
      [{ connectionId: "gh-1", reference: url, follow: true }],
      [{ connectionId: "gh-1", reference: url, follow: false }],
    ]);
    wrapper.unmount();
  });

  test("shows the ordered GitHub stack and opens a verified layer in the same account", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const url = "https://github.com/mock-org/strideterm/pull/42";
    const nextUrl = "https://github.com/mock-org/strideterm/pull/43";
    const result = {
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Current PR",
      state: "open",
      webUrl: url,
      headSha: "a".repeat(40),
      baseSha: "c".repeat(40),
      sourceBranch: "feature",
      targetBranch: "main",
      pullRequestNodeId: "original-node",
      pullRequestRestId: 700,
      stack: {
        status: "member",
        number: 9,
        trunk: "main",
        mergeScope: { stackId: 50, target: 42, layers: [{ number: 42, headSha: "a".repeat(40), draft: false }] },
        layers: [
          { number: 42, title: "Current PR", webUrl: url, state: "open" },
          { number: 43, title: "Next PR", webUrl: nextUrl, state: "draft", nodeId: "next-node", restId: 702 },
        ],
      },
    };
    const changed = {
      ...result,
      headSha: "b".repeat(40),
      stack: {
        ...result.stack,
        mergeScope: { ...result.stack.mergeScope, layers: [{ number: 42, headSha: "b".repeat(40), draft: false }] },
      },
    };
    const rebasedLayer = {
      ...changed,
      stack: {
        ...changed.stack,
        mergeScope: {
          ...changed.stack.mergeScope,
          layers: changed.stack.mergeScope.layers.map((layer) => ({
            ...layer,
            baseSha: "d".repeat(40),
            sourceBranch: "feature",
            targetBranch: "main",
          })),
        },
      },
    };
    const retargeted = { ...rebasedLayer, targetBranch: "release" };
    const replacedLayer = {
      ...retargeted,
      stack: {
        ...retargeted.stack,
        mergeScope: {
          ...retargeted.stack.mergeScope,
          layers: retargeted.stack.mergeScope.layers.map((layer) => ({ ...layer, restId: 701 })),
        },
      },
    };
    const replaced = { ...retargeted, pullRequestRestId: 701 };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce(changed)
      .mockResolvedValueOnce(rebasedLayer)
      .mockResolvedValueOnce(retargeted)
      .mockResolvedValueOnce(replacedLayer)
      .mockResolvedValueOnce({ ...replaced, mergeQueue: "enqueued" })
      .mockResolvedValueOnce(replacedLayer)
      .mockResolvedValueOnce(replacedLayer)
      .mockResolvedValueOnce({
        ...retargeted,
        mergeRequest: {
          request: { status: "pending", action: "direct_merge", expectedHeadSha: retargeted.headSha },
          pullRequestState: "open",
          queue: "not-enqueued",
        },
      })
      .mockResolvedValueOnce({
        ...retargeted,
        sourceBranch: "replacement",
        mergeRequest: { request: { status: "unavailable" }, pullRequestState: "open", queue: "not-enqueued" },
      })
      .mockResolvedValueOnce({ ...retargeted, mergeQueue: "enqueued" })
      .mockResolvedValue({
        ...result,
        prKey: "gh-1:mock-org/strideterm:43",
        number: 43,
        webUrl: nextUrl,
        pullRequestNodeId: "next-node",
        pullRequestRestId: 702,
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(url);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    const stack = wrapper.get(".github-pr-lookup__stack");
    expect(stack.get("summary").text()).toBe("Stack #9 · main");
    expect(
      stack
        .get("ol")
        .findAll("button")
        .map((button) => button.text()),
    ).toEqual(["#42 · Current PR", "#43 · Next PR"]);
    expect(button("#42 · Current PR").attributes("aria-current")).toBe("true");
    const scope = stack.get(".github-pr-lookup__merge-scope");
    expect(scope.text()).toContain("Merge scope for #42 → main");
    expect(scope.findAll("li").map((layer) => layer.text())).toEqual(["#42 aaaaaaa"]);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.findAll("li").map((layer) => layer.text())).toEqual(["#42 bbbbbbb"]);
    expect(scope.find("a").exists()).toBe(false);

    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.find("a").exists()).toBe(false);
    expect(scope.text()).toContain("feature → main");
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.find("a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.find("a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("GitHub did not confirm the selected pull request");
    expect(wrapper.text()).not.toContain("In the GitHub merge queue");
    expect(scope.find("a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(scope.get("a").text()).toBe("Review merge on GitHub");
    expect(scope.get("a").attributes("href")).toBe(url);
    await button("Find pull request").trigger("click");
    await button("Find pull request").trigger("click");
    expect(wrapper.find(".github-pr-lookup__merge-scope a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.get(".github-pr-lookup__merge-scope a").attributes("href")).toBe(url);
    const inspector = wrapper.get(".github-pr-lookup__merge-request");
    await inspector.get("input").setValue("630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42");
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".github-pr-lookup__merge-scope a").exists()).toBe(false);
    expect(wrapper.text()).toContain("A merge request is pending for this revision.");
    expect(wrapper.text()).not.toContain("Recheck merge scope");
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.text()).toContain("Pull request state changed. Recheck the merge scope.");
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("In the GitHub merge queue");
    expect(wrapper.text()).not.toContain("Recheck merge scope");
    expect(wrapper.find(".github-pr-lookup__merge-scope a").exists()).toBe(false);
    expect(inspector.get("input").element.value).toBe("630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42");

    await button("#43 · Next PR").trigger("click");
    await flushPromises();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-1",
        reference: nextUrl,
        includeStack: true,
        expectedDiffNodeId: "next-node",
        expectedDiffRestId: 702,
      },
      expect.any(AbortSignal),
    );
    expect(wrapper.get(".github-pr-lookup__merge-scope").find("a").exists()).toBe(false);
    expect((wrapper.get(".github-pr-lookup__merge-request input").element as HTMLInputElement).value).toBe("");
    wrapper.unmount();
  });

  test("shows the async request result separately from the current pull request state", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const webUrl = "https://github.com/mock-org/strideterm/pull/42";
    const mergeRequestId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
    const preview = {
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      pullRequestNodeId: "pr-node",
      title: "PR",
      state: "open",
      webUrl,
    };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        ...preview,
        mergeRequest: { request: { status: "enqueued" }, pullRequestState: "merged", queue: "unknown" },
      })
      .mockResolvedValueOnce({
        ...preview,
        headSha: "b".repeat(40),
        mergeRequest: {
          request: { status: "pending", action: "direct_merge", expectedHeadSha: "a".repeat(40) },
          pullRequestState: "open",
          queue: "unknown",
        },
      })
      .mockResolvedValueOnce({
        ...preview,
        pullRequestNodeId: "replacement",
        mergeRequest: { request: { status: "enqueued" }, pullRequestState: "open", queue: "enqueued" },
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(webUrl);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    const inspector = wrapper.get(".github-pr-lookup__merge-request");
    expect(inspector.get("button").attributes("disabled")).toBeDefined();
    await inspector.get("input").setValue("invalid-uuid");
    expect(inspector.get("input").attributes("aria-invalid")).toBe("true");
    const hintId = inspector.get("input").attributes("aria-describedby");
    expect(inspector.get(`[id="${hintId}"]`).text()).toBe("Enter the complete request ID.");
    expect(inspector.get("button").attributes("disabled")).toBeDefined();
    await inspector.get("input").setValue(mergeRequestId);
    expect(inspector.get("input").attributes("aria-describedby")).toBeUndefined();
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      { connectionId: "gh-1", reference: webUrl, mergeRequestId, expectedDiffNodeId: "pr-node" },
      expect.any(AbortSignal),
    );
    expect(inspector.findAll("dd").map((item) => item.text())).toEqual(["Added to merge queue", "merged"]);
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(inspector.findAll("code").map((item) => item.text())).toEqual(["a".repeat(40), "b".repeat(40)]);
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(inspector.text()).toContain("Merge request status is unavailable for the selected pull request");
    expect(inspector.findAll("code").map((item) => item.text())).toEqual(["a".repeat(40), "b".repeat(40)]);
    const oldReceipt = {
      ...preview,
      mergeRequest: { request: { status: "enqueued" }, pullRequestState: "open", queue: "enqueued" },
    };
    let finishOldReceipt!: (value: typeof oldReceipt) => void;
    lookupGitHubPullRequest.mockReturnValueOnce(new Promise((resolve) => (finishOldReceipt = resolve)));
    await inspector.get("form").trigger("submit");
    const previousRead = lookupGitHubPullRequest.mock.calls.at(-1)?.[1] as AbortSignal;
    expect(previousRead.aborted).toBe(false);
    await inspector.get("input").setValue("02a2e3eb-26aa-4cae-865f-410f89ed451e");
    expect(previousRead.aborted).toBe(true);
    lookupGitHubPullRequest.mockResolvedValueOnce({
      ...preview,
      mergeRequest: { request: { status: "not-found" }, pullRequestState: "open", queue: "unknown" },
    });
    await inspector.get("form").trigger("submit");
    await flushPromises();
    finishOldReceipt(oldReceipt);
    await flushPromises();
    expect(inspector.text()).toContain("Result not found or expired");
    expect(inspector.text()).not.toContain("Added to merge queue");
    await inspector.get("input").setValue("");
    expect(inspector.find("dl").exists()).toBe(false);
    wrapper.unmount();
  });

  test("retries a pending GitHub stack registration from the existing PR preview", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const webUrl = "https://github.com/mock-org/strideterm/pull/42";
    const preview = {
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      pullRequestNodeId: "pr-node",
      pullRequestRestId: 700,
      title: "PR",
      state: "open",
      webUrl,
      stackRegistrationPending: true,
    };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        ...preview,
        stackRegistrationPending: false,
        stack: {
          status: "member",
          number: 9,
          trunk: "main",
          layers: [{ number: 42, title: "PR", webUrl, state: "open" }],
        },
      });
    const retryGitHubStackRegistration = vi.fn().mockResolvedValue({ status: "registered", stackNumber: 9 });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
      retryGitHubStackRegistration,
    });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
    await button("Find pull request")!.trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(webUrl);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    await button("Retry stack registration")!.trigger("click");
    await flushPromises();
    expect(retryGitHubStackRegistration).toHaveBeenCalledExactlyOnceWith({
      connectionId: "gh-1",
      reference: webUrl,
      expectedNodeId: "pr-node",
      expectedRestId: 700,
    });
    expect(wrapper.text()).toContain("Registered in stack #9.");
    expect(button("Retry stack registration")).toBeUndefined();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith({
      connectionId: "gh-1",
      reference: webUrl,
      includeStack: true,
    });
    expect(wrapper.get(".github-pr-lookup__stack summary").text()).toBe("Stack #9 · main");
    wrapper.unmount();
  });

  test("shows why a pending GitHub stack registration retry failed", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const webUrl = "https://github.com/mock-org/strideterm/pull/42";
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest: vi.fn().mockResolvedValue({
        prKey: "gh-1:mock-org/strideterm:42",
        repository: "mock-org/strideterm",
        number: 42,
        title: "PR",
        state: "open",
        webUrl,
        stackRegistrationPending: true,
      }),
      retryGitHubStackRegistration: vi.fn().mockRejectedValue(new Error("GitHub returned 403")),
    });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
    await button("Find pull request")!.trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(webUrl);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    await button("Retry stack registration")!.trigger("click");
    await flushPromises();
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Could not register the GitHub stack");
    expect(JSON.stringify(notifications.sessions[0].events[0])).toContain("GitHub returned 403");
    expect(wrapper.text()).not.toContain("Stack registration is still pending.");
    expect(button("Retry stack registration")!.attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  test("can stop following a GitHub pull request after an unsuccessful lookup", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const reference = "mock-org/strideterm#42";
    const setGitHubPullRequestFollow = vi.fn().mockResolvedValue({ followed: false });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest: vi.fn().mockRejectedValue(new Error("Pull request is unavailable")),
      setGitHubPullRequestFollow,
    } as ReturnType<typeof appStore.getApi>);
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(reference);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    await button("Unfollow this PR").trigger("click");
    await flushPromises();
    expect(setGitHubPullRequestFollow).toHaveBeenCalledExactlyOnceWith({
      connectionId: "gh-1",
      reference,
      follow: false,
    });
    expect(wrapper.text()).toContain("This PR is no longer followed.");
    wrapper.unmount();
  });

  test("discards pending pull request lookup results after the GitHub account scope changes", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const result = {
      prKey: "github:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Old account scope lookup",
      state: "open",
      webUrl: "https://github.com/mock-org/strideterm/pull/42",
    };
    let finishLookup!: (_result: typeof result) => void;
    const pending = new Promise<typeof result>((resolve) => {
      finishLookup = resolve;
    });
    const lookupGitHubPullRequest = vi.fn().mockReturnValueOnce(pending);
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
    } as ReturnType<typeof appStore.getApi>);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Find pull request")!
      .trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    expect(lookupGitHubPullRequest).toHaveBeenCalledOnce();
    const signal = lookupGitHubPullRequest.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    const state = appStore.payload as ReturnType<typeof buildGitHubPayload>;
    const updatedConnection = { ...state.github.connections[0], repositoryFilters: ["mock-org/other"] };
    appStore.payload = {
      ...state,
      github: {
        ...state.github,
        connections: [updatedConnection],
      },
    } as StatePayload;
    await flushPromises();
    expect(signal.aborted).toBe(true);
    finishLookup(result);
    await flushPromises();

    expect(wrapper.text()).not.toContain("Old account scope lookup");
    expect(wrapper.get(".github-pr-lookup__form button[type=submit]").text()).toBe("Look up");
    wrapper.unmount();
  });

  test("refreshes the PR preview when the files response has a different revision", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const result = {
      prKey: "github:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Sample GitHub PR",
      state: "open",
      webUrl: "https://github.com/mock-org/strideterm/pull/42",
      headSha: "head-1",
      baseSha: "base-1",
      pullRequestRestId: 700,
    };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ ...result, headSha: "head-2", files: [{ path: "unexpected.ts", status: "modified" }] })
      .mockResolvedValueOnce({ ...result, headSha: "head-2", title: "Updated GitHub PR" })
      .mockResolvedValueOnce({
        ...result,
        headSha: "head-2",
        files: [{ path: "app.ts", status: "modified" }],
        filesTruncated: true,
        filesNextPage: 4,
      })
      .mockResolvedValueOnce({
        ...result,
        headSha: "head-2",
        files: [
          { path: "app.ts", status: "modified" },
          { path: "more.ts", status: "added" },
        ],
      })
      .mockResolvedValueOnce({
        ...result,
        headSha: "head-2",
        patch: "@@ -1 +1 @@\n-old\n+new",
        patchAdditions: 1,
        patchDeletions: 1,
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
    } as ReturnType<typeof appStore.getApi>);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Find pull request")!
      .trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    const details = wrapper.get<HTMLDetailsElement>(".github-pr-lookup__files");
    details.element.open = true;
    await vi.waitFor(() => expect(wrapper.text()).toContain("The pull request revision changed"));
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-1",
        reference: result.webUrl,
        expectedHeadSha: "head-1",
        expectedBaseSha: "base-1",
        includeFiles: true,
        expectedDiffRestId: 700,
      },
      expect.any(AbortSignal),
    );
    expect(wrapper.text()).toContain("The pull request revision changed");
    expect(wrapper.find('[aria-label="Changed file"]').exists()).toBe(false);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Refresh PR preview")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Updated GitHub PR");
    expect(wrapper.text()).not.toContain("The pull request revision changed");
    wrapper.get<HTMLDetailsElement>(".github-pr-lookup__files").element.open = true;
    await vi.waitFor(() => expect(wrapper.find('[aria-label="Changed file"]').exists()).toBe(true));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more files")!
      .trigger("click");
    await flushPromises();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        includeFiles: true,
        fileListPage: 4,
        expectedHeadSha: "head-2",
        expectedBaseSha: "base-1",
      }),
      expect.any(AbortSignal),
    );
    expect(wrapper.text()).not.toContain("Load more files");
    await wrapper.get('button[aria-label="Changed file"]').trigger("click");
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.trim() === "app.ts",
    );
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();

    expect(wrapper.find('[aria-label="GitHub diff for app.ts"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("Comment on a range");
    expect(wrapper.find('button[aria-label^="Draft comment"]').exists()).toBe(false);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Split diff")!
      .trigger("click");
    expect(wrapper.find('[aria-label="Split GitHub diff for app.ts"]').exists()).toBe(true);
    const wrap = wrapper.findAll("button").find((button) => button.text() === "Wrap lines")!;
    expect(wrap.attributes("aria-pressed")).toBe("true");
    await wrap.trigger("click");
    expect(wrap.attributes("aria-pressed")).toBe("false");
    expect(wrapper.get('[aria-label="Split GitHub diff for app.ts"]').classes()).not.toContain(
      "github-review-patch--wrap",
    );
    const requestCount = lookupGitHubPullRequest.mock.calls.length;
    const findPr = wrapper.findAll("button").find((button) => button.text() === "Find pull request")!;
    await findPr.trigger("click");
    expect(wrapper.find(".github-pr-lookup__files").exists()).toBe(false);
    await findPr.trigger("click");
    await flushPromises();

    expect(wrapper.get<HTMLDetailsElement>(".github-pr-lookup__files").element.open).toBe(true);
    expect(wrapper.find('[aria-label="Split GitHub diff for app.ts"]').exists()).toBe(true);
    expect(lookupGitHubPullRequest).toHaveBeenCalledTimes(requestCount);
    wrapper.unmount();
  });

  test("renders owner/repo groups and chips with the shared filter bar, but no author filter", async () => {
    const wrapper = mountRealGitHub();
    await flushPromises();

    expect(wrapper.findAll(".azure-repo-group__project").map((t) => t.text())).toEqual(["mock-org /", "other-org /"]);
    expect(wrapper.findAll(".azure-repo-group__name").map((t) => t.text())).toEqual(["strideterm", "tools"]);
    expect(wrapper.text()).toContain("Sample GitHub PR");
    const chips = wrapper.get('[aria-label="Repository"]');
    expect(chips.findAll("button").map((b) => b.text())).toEqual([
      "All repos",
      "mock-org/strideterm",
      "other-org/tools",
    ]);
    expect(wrapper.find('[aria-label="Author"]').exists()).toBe(false);

    await chips.findAll("button")[2].trigger("click");
    expect(wrapper.findAll(".azure-pr-row")).toHaveLength(1);
  });

  test("Hide drafts honours the GitHub draft flag, and mark as read calls the GitHub store action", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    vi.spyOn(appStore, "markGitHubPrSeen").mockResolvedValue(undefined as never);
    await flushPromises();
    expect(wrapper.findAll(".azure-pr-row")).toHaveLength(2);

    await wrapper.get('input[type="checkbox"]').setValue(true);
    expect(wrapper.findAll(".azure-pr-row")).toHaveLength(1);

    await wrapper.get('button[aria-label="Mark #42 as read"]').trigger("click");
    expect(appStore.markGitHubPrSeen).toHaveBeenCalledWith("github:42");
  });
});

describe("InboxPane notification focus", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test.each([
    { provider: "azure" as const, workspaceId: "ws-azure", connectionId: "ado-1", prKey: "ado:1" },
    { provider: "github" as const, workspaceId: "ws-github", connectionId: "gh-1", prKey: "github:42" },
  ])("opens and highlights the exact $provider pull request in All", async (target) => {
    const appStore = useAppStore();
    const payload = (target.provider === "azure"
      ? buildAzurePayload()
      : buildGitHubPayload()) as unknown as MutableInboxFixture;
    const inbox = target.provider === "azure" ? payload.azureDevops!.inbox : payload.github!.inbox;
    const pr = inbox.recentlyUpdated[0];
    pr.connectionId = target.connectionId;
    if (target.provider === "azure") inbox.needsAttention = [];
    appStore.payload = payload as unknown as StatePayload;
    appStore.requestInboxPullRequestFocus({
      provider: target.provider === "github" ? "github" : "azure-devops",
      connectionId: target.connectionId,
      prKey: target.prKey,
      profileId: "default",
      workspaceId: target.workspaceId,
    });

    const wrapper = mount(InboxPane, {
      props: { workspaceId: target.workspaceId, provider: target.provider },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();

    expect(
      wrapper
        .findAll(".azure-tab")
        .find((tab) => tab.text().startsWith("All"))
        ?.classes(),
    ).toContain("azure-tab--active");
    const row = wrapper.get(`[data-pr-key="${target.prKey}"][data-connection-id="${target.connectionId}"]`);
    expect(row.classes()).toContain("azure-pr-row--focused");
    expect(row.classes()).toContain("azure-pr-row--expanded");
    expect(appStore.inboxPullRequestFocus).toBeNull();
    wrapper.unmount();
  });

  test("only the requested same-provider inbox consumes the focus request", async () => {
    const appStore = useAppStore();
    const payload = buildAzurePayload() as unknown as MutableInboxFixture;
    payload.appState.workspaces.push({ id: "ws-azure-secondary", name: "Second Inbox", kind: "azure", panels: [] });
    appStore.payload = payload as unknown as StatePayload;
    appStore.requestInboxPullRequestFocus({
      provider: "azure-devops",
      connectionId: "ado-1",
      prKey: "ado:1",
      profileId: "default",
      workspaceId: "ws-azure-secondary",
    });

    const first = mount(InboxPane, {
      props: { workspaceId: "ws-azure", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    const second = mount(InboxPane, {
      props: { workspaceId: "ws-azure-secondary", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();

    expect(appStore.inboxPullRequestFocus).toBeNull();
    expect(first.find(".azure-pr-row--focused").exists()).toBe(false);
    expect(second.find(".azure-pr-row--focused").exists()).toBe(true);
    first.unmount();
    second.unmount();
  });

  test("clears conflicting repo and author filters, then scrolls to the requested Azure PR", async () => {
    const appStore = useAppStore();
    const payload = buildAzurePayload() as unknown as MutableInboxFixture;
    const inbox = payload.azureDevops!.inbox;
    const target = inbox.recentlyUpdated[0];
    const other = structuredClone(target);
    other.prKey = "ado:2";
    other.pullRequest.id = 2;
    other.author = { id: "bob", displayName: "Bob", uniqueName: "bob@example.com" };
    const third = structuredClone(other);
    third.prKey = "ado:3";
    third.pullRequest.id = 3;
    third.repository.name = "other-repo";
    inbox.recentlyUpdated = [target, other, third];
    inbox.needsAttention = [target, other, third];
    appStore.payload = payload as unknown as StatePayload;
    const scrollIntoView = vi.fn();
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });

    try {
      const wrapper = mount(InboxPane, {
        props: { workspaceId: "ws-azure", provider: "azure" },
        global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
      });
      await flushPromises();
      await wrapper
        .get('[aria-label="Repository"]')
        .findAll("button")
        .find((button) => button.text().includes("platform-api"))!
        .trigger("click");
      await wrapper
        .get('[aria-label="Author"]')
        .findAll("button")
        .find((button) => button.text().startsWith("Bob"))!
        .trigger("click");

      appStore.requestInboxPullRequestFocus({
        provider: "azure-devops",
        connectionId: "ado-1",
        prKey: "ado:1",
        profileId: "default",
        workspaceId: "ws-azure",
      });
      await flushPromises();

      const row = wrapper.get('[data-pr-key="ado:1"][data-connection-id="ado-1"]');
      expect(row.classes()).toContain("azure-pr-row--focused");
      expect(row.classes()).toContain("azure-pr-row--expanded");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
      expect(
        wrapper
          .get('[aria-label="Repository"]')
          .findAll("button")
          .find((button) => button.text() === "All repos")
          ?.attributes("aria-pressed"),
      ).toBe("true");
      wrapper.unmount();
    } finally {
      if (originalDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalDescriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  test("keeps the remembered filters when they already show the requested PR", async () => {
    const appStore = useAppStore();
    const payload = buildAzurePayload() as unknown as MutableInboxFixture;
    const inbox = payload.azureDevops!.inbox;
    const target = inbox.recentlyUpdated[0];
    const other = structuredClone(target);
    other.prKey = "ado:2";
    other.pullRequest.id = 2;
    other.repository.name = "other-repo";
    inbox.recentlyUpdated = [target, other];
    inbox.needsAttention = [target, other];
    appStore.payload = payload as unknown as StatePayload;
    window.localStorage.setItem(
      "strideterm-inbox-filters-v1:ws-azure",
      JSON.stringify({ repos: [`MockProject/${target.repository.name}`] }),
    );
    appStore.requestInboxPullRequestFocus({
      provider: "azure-devops",
      connectionId: "ado-1",
      prKey: "ado:1",
      profileId: "default",
      workspaceId: "ws-azure",
    });

    const wrapper = mount(InboxPane, {
      props: { workspaceId: "ws-azure", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();

    expect(wrapper.get('[data-pr-key="ado:1"]').classes()).toContain("azure-pr-row--focused");
    expect(wrapper.find('[data-pr-key="ado:2"]').exists()).toBe(false);
    expect(JSON.parse(window.localStorage.getItem("strideterm-inbox-filters-v1:ws-azure") || "{}").repos).toHaveLength(
      1,
    );
    wrapper.unmount();
  });
});

describe("InboxPane (github) responsive chrome", () => {
  test("on desktop the inline chrome renders without popover triggers", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountGitHubPane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox__tabs-trigger").exists()).toBe(false);
    expect(wrapper.find(".azure-inbox__menu-trigger").exists()).toBe(false);
    expect(wrapper.find(".azure-inbox__tabs").exists()).toBe(true);
  });

  test("on mobile the popover triggers render", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountGitHubPane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox__tabs-trigger").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox__menu-trigger").exists()).toBe(true);
  });

  test("toggling the actions trigger flips the --menu-open class", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountGitHubPane();
    await flushPromises();

    await wrapper.find(".azure-inbox__menu-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(true);
    await wrapper.find(".azure-inbox__menu-backdrop").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(false);
  });

  test("toggling the tabs trigger flips the --tabs-menu-open class", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountGitHubPane();
    await flushPromises();

    await wrapper.find(".azure-inbox__tabs-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(true);
    await wrapper.find(".azure-inbox__menu-backdrop").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(false);
  });

  test("has no Pipelines tab and defaults to the All tab (no attention sub-bucketing)", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountGitHubPane();
    await flushPromises();

    const tabLabels = wrapper.findAll(".azure-tab").map((b) => b.text());
    expect(tabLabels.some((label) => label.startsWith("Pipelines"))).toBe(false);
    expect(tabLabels.some((label) => label.startsWith("All"))).toBe(true);
  });
});

/**
 * Regression coverage for review-code-quality-2026-07.md finding 1.3: the
 * toolbar Refresh and connection-delete handlers were try/finally with no
 * catch, so a failed call silently reset the busy flag with zero
 * user-visible feedback. Both now go through notifications.runWithToast.
 */
describe("InboxPane (github) — refresh and delete-connection surface failures instead of silently succeeding", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("handleRefresh: rejection is caught and surfaced as a toast, busy resets", async () => {
    const appStore = useAppStore();
    appStore.payload = buildGitHubPayload();
    vi.spyOn(appStore, "refreshGitHub").mockRejectedValue(new Error("network down"));
    const wrapper = mountGitHubPane();
    await flushPromises();

    const refreshBtn = wrapper.findAll("button").find((b) => b.text().includes("Refresh"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Refresh failed");
    expect(refreshBtn.text()).toBe("Refresh");
    expect(refreshBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleDeleteConnection: rejection is caught and surfaced as a toast, busy resets", async () => {
    const appStore = useAppStore();
    appStore.payload = buildGitHubPayload();
    vi.spyOn(appStore, "deleteGitHubConnection").mockRejectedValue(new Error("connection in use"));
    const wrapper = mountGitHubPane();
    await flushPromises();

    const connectionsTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Connections"))!;
    await connectionsTabBtn.trigger("click");

    const deleteBtn = wrapper.findAll("button").find((b) => b.text() === "Delete")!;
    await deleteBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Delete connection failed");
    expect(deleteBtn.attributes("disabled")).toBeUndefined();
  });
});

describe("InboxPane (gitlab)", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  const mr = (iid: number, path: string, extra: Record<string, unknown> = {}) => ({
    prKey: `gl-1:7:${iid}`,
    connectionId: "gl-1",
    provider: "gitlab",
    repository: { fullName: path, name: path.split("/").at(-1) },
    pullRequest: {
      id: iid,
      iid,
      title: `MR ${iid}`,
      draft: false,
      webUrl: `https://gitlab.example.com/${path}/-/merge_requests/${iid}`,
    },
    author: { login: "alice", displayName: "Alice" },
    role: "reviewer",
    hasAttention: true,
    attentionReason: "review requested",
    ...extra,
  });

  function buildGitLabPayload(connection: Record<string, unknown> = {}): StatePayload {
    const items = [
      mr(1, "platform/backend/services/api"),
      mr(2, "platform/backend/services/api", { author: { login: "bob", displayName: "Bob" }, role: "observer" }),
      mr(3, "tools/cli", { pullRequest: { id: 3, iid: 3, title: "Draft MR", draft: true } }),
    ];
    return {
      appState: {
        activeWorkspaceId: "ws-gitlab",
        activeProfileId: "default",
        workspaces: [{ id: "ws-gitlab", name: "GitLab Inbox", kind: "gitlab", panels: [] }],
        profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-gitlab"] }],
        settings: { integrations: { gitlab: { reviewRoot: "/reviews" } } },
      },
      gitlab: {
        connections: [
          {
            id: "gl-1",
            label: "Self-managed",
            hostUrl: "https://gitlab.example.com",
            currentUserLogin: "me",
            status: "ok",
            enabled: true,
            server: { version: "16.11.2", enterprise: true, checkedAt: "2026-01-01T00:00:00Z" },
            token: { scopes: ["read_api"], expiresAt: "2020-01-01T00:00:00Z", granular: false, checkedAt: "x" },
            ...connection,
          },
        ],
        inbox: { recentlyUpdated: items, needsAttention: items.slice(0, 2), needsMyReview: [], myPullRequests: [] },
      },
    } as unknown as StatePayload;
  }

  function mountGitLab(payload = buildGitLabPayload()) {
    const appStore = useAppStore();
    appStore.payload = payload;
    return mount(InboxPane, {
      props: { workspaceId: "ws-gitlab", provider: "gitlab" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
  }

  test("opens on Needs attention, has the author filter and no inbox Pipelines tab", async () => {
    const wrapper = mountGitLab();
    await flushPromises();
    const tabs = wrapper.findAll(".azure-tab").map((t) => t.text());
    expect(tabs.some((t) => t.startsWith("Needs attention"))).toBe(true);
    expect(tabs.some((t) => t.startsWith("Pipelines"))).toBe(false);
    expect(wrapper.get(".azure-tab--active").text()).toMatch(/^Needs attention/);
    expect(wrapper.find('[aria-label="Author"]').exists()).toBe(true);
    expect(wrapper.findComponent(AzurePipelinesTab).exists()).toBe(false);
  });

  test("groups by the full project path, keeping subgroups in the group heading", async () => {
    const wrapper = mountGitLab();
    await flushPromises();
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("All"))!
      .trigger("click");
    expect(wrapper.findAll(".azure-repo-group__project").map((t) => t.text())).toEqual([
      "platform/backend/services /",
      "tools /",
    ]);
    expect(wrapper.findAll(".azure-repo-group__name").map((t) => t.text())).toEqual(["api", "cli"]);
    expect(wrapper.text()).toContain("MR 1");
  });

  test("Connections tab shows host, login, server version, scopes, token expiry and warnings", async () => {
    const wrapper = mountGitLab();
    await flushPromises();
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("Connections"))!
      .trigger("click");
    const text = wrapper.text();
    expect(text).toContain("https://gitlab.example.com · me");
    expect(wrapper.get("[data-testid=gitlab-connection-facts]").text()).toContain("GitLab 16.11.2 (Enterprise)");
    expect(wrapper.get("[data-testid=gitlab-connection-facts]").text()).toContain("read_api");
    expect(text).toContain("(expired)");
    expect(text).toContain("older than the supported 17.0");
    expect(text).toContain("The access token has expired");
    expect(text).toContain("no api scope");
  });

  test("uses the GitLab store actions for refresh, mark as read and open", async () => {
    const appStore = useAppStore();
    const refresh = vi.spyOn(appStore, "refreshGitLab").mockResolvedValue(undefined as never);
    const seen = vi.spyOn(appStore, "markGitLabPrSeen").mockResolvedValue(undefined as never);
    const wrapper = mountGitLab();
    vi.spyOn(appStore, "refreshAzure");
    vi.spyOn(appStore, "refreshGitHub");
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Refresh"))!
      .trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalled();
    expect(appStore.refreshAzure).not.toHaveBeenCalled();
    expect(appStore.refreshGitHub).not.toHaveBeenCalled();
    await wrapper.get('button[aria-label="Mark !1 as read"]').trigger("click");
    expect(seen).toHaveBeenCalledWith("gl-1:7:1");
  });

  test("opens a merge request by link or reference and shows an error toast when it cannot be found", async () => {
    const appStore = useAppStore();
    const open = vi
      .spyOn(appStore, "gitlabOpenByReference")
      .mockRejectedValueOnce(new Error("Merge request not found"))
      .mockResolvedValueOnce(undefined as never);
    const wrapper = mountGitLab();
    await flushPromises();
    const input = wrapper.get(".azure-inbox__open-ref-input");
    await input.setValue("group/project!99");
    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith({ reference: "group/project!99", connectionId: "gl-1" });
    expect(wrapper.find("[data-testid=open-ref-connection]").exists()).toBe(false);
    const notifications = useNotificationStore();
    expect(notifications.sessions[0].events[0].title).toBe("Could not open the merge request");
    // the typed reference stays so it can be corrected
    expect((input.element as HTMLInputElement).value).toBe("group/project!99");

    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledTimes(2);
    expect((input.element as HTMLInputElement).value).toBe("");
  });

  test("follows a typed GitLab MR without opening a review worktree and only unfollows the resolved target", async () => {
    const appStore = useAppStore();
    const follow = vi
      .fn()
      .mockResolvedValueOnce({
        followed: true,
        prKey: "gl-1:7:99",
        projectId: 7,
        iid: 99,
        webUrl: "https://gitlab.example.com/group/project/-/merge_requests/99",
      })
      .mockResolvedValueOnce({ followed: false });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      setGitLabMergeRequestFollow: follow,
    } as ReturnType<typeof appStore.getApi>);
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const wrapper = mountGitLab();
    await flushPromises();
    const reference = "group/project!99";
    await wrapper.get(".azure-inbox__open-ref-input").setValue(reference);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Follow MR")!
      .trigger("click");
    await flushPromises();
    expect(follow).toHaveBeenNthCalledWith(1, { connectionId: "gl-1", reference, follow: true });
    expect(open).not.toHaveBeenCalled();
    expect(wrapper.findAll("button").some((button) => button.text() === "Unfollow MR")).toBe(true);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Unfollow MR")!
      .trigger("click");
    await flushPromises();
    expect(follow).toHaveBeenNthCalledWith(2, {
      connectionId: "gl-1",
      reference,
      prKey: "gl-1:7:99",
      expectedProjectId: 7,
      expectedIid: 99,
      follow: false,
    });
    expect(open).not.toHaveBeenCalled();
  });

  test("searches GitLab by title, previews a pinned hosted diff, and saves an account-scoped reference", async () => {
    const appStore = useAppStore();
    const payload = buildGitLabPayload();
    const searchGitLabMergeRequests = vi.fn().mockResolvedValue({
      items: [
        {
          prKey: "gl-1:42:7",
          projectId: 42,
          projectPath: "group/project",
          iid: 7,
          title: "A merge request",
          state: "open",
          draft: false,
          webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
          headSha: "head-7",
        },
      ],
      partial: false,
    });
    const lookupGitLabMergeRequest = vi.fn().mockResolvedValue({
      prKey: "gl-1:42:7",
      connectionId: "gl-1",
      projectId: 42,
      projectPath: "group/project",
      iid: 7,
      title: "A merge request",
      body: "Hosted description",
      state: "open",
      draft: false,
      webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "head-7",
      baseSha: "base-7",
      followed: false,
      files: [
        {
          path: "src/file.ts",
          status: "modified",
          patch: "@@ -1 +1 @@\n-old\n+new",
          additions: 1,
          deletions: 1,
          collapsed: false,
          tooLarge: false,
          binary: false,
        },
      ],
      partial: false,
    });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      searchGitLabMergeRequests,
      lookupGitLabMergeRequest,
    } as ReturnType<typeof appStore.getApi>);
    const wrapper = mountGitLab(payload);
    await flushPromises();
    await wrapper
      .get('button[title="Search GitLab merge requests or preview one by URL or project!iid"]')
      .trigger("click");
    await wrapper.get('input[aria-label="Merge request title keywords"]').setValue("merge request");
    await wrapper.get('input[aria-label="Merge request author"]').setValue("jdoe");
    await wrapper.get('input[aria-label="Merge request label"]').setValue("needs review");
    await wrapper.get('input[aria-label="Source branch"]').setValue("feature/export");
    await wrapper.get('input[aria-label="Target branch"]').setValue("main");
    await wrapper.get('button[title="Keep these search filters in the saved searches below"]').trigger("click");
    await wrapper.get("form.github-pr-lookup__form").trigger("submit");
    await flushPromises();
    expect(searchGitLabMergeRequests).toHaveBeenCalledWith({
      connectionId: "gl-1",
      query: "merge request",
      author: "jdoe",
      label: "needs review",
      head: "feature/export",
      base: "main",
    });
    expect(wrapper.text()).toContain("Saved searches");
    const savedPayload = appStore.payload!;
    const withOtherHost = {
      ...savedPayload,
      gitlab: {
        ...savedPayload.gitlab!,
        connections: savedPayload.gitlab!.connections.map((connection) => ({
          ...connection,
          hostUrl: "https://different-gitlab.example.com",
        })),
      },
    };
    appStore.payload = withOtherHost;
    await flushPromises();
    expect(wrapper.find('ul[aria-label="Saved GitLab searches"]').exists()).toBe(false);
    appStore.payload = savedPayload;
    await flushPromises();
    expect(wrapper.find('ul[aria-label="Saved GitLab searches"]').exists()).toBe(true);
    await wrapper.get('input[aria-label="Merge request title keywords"]').setValue("changed query");
    await wrapper.get('ul[aria-label="Saved GitLab searches"] .github-pr-lookup__item').trigger("click");
    await flushPromises();
    expect(searchGitLabMergeRequests).toHaveBeenCalledTimes(2);
    expect(searchGitLabMergeRequests).toHaveBeenLastCalledWith({
      connectionId: "gl-1",
      query: "merge request",
      author: "jdoe",
      label: "needs review",
      head: "feature/export",
      base: "main",
    });
    await wrapper.get('ul[aria-label="GitLab merge request search results"] .github-pr-lookup__item').trigger("click");
    await flushPromises();
    expect(lookupGitLabMergeRequest).toHaveBeenCalledWith({
      connectionId: "gl-1",
      reference: "https://gitlab.example.com/group/project/-/merge_requests/7",
      expectedProjectId: 42,
      expectedIid: 7,
      expectedHeadSha: "head-7",
    });
    expect(wrapper.text()).toContain("Hosted description");
    await wrapper.get('button[aria-label="Changed file"]').trigger("click");
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.trim() === "src/file.ts",
    );
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[aria-label="GitLab diff for src/file.ts"]').exists()).toBe(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Save MR")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Saved merge requests");
    const savedReference = JSON.parse(
      localStorage.getItem(
        Object.keys(localStorage).find((key) => key.startsWith("strideterm.gitlab-saved-mrs.")) || "",
      ) || "[]",
    )[0];
    expect(savedReference).toMatchObject({ projectId: 42, iid: 7, headSha: "head-7" });
  });

  test("previews a typed group/project!iid without opening a worktree and ignores a stale search response", async () => {
    const appStore = useAppStore();
    let finishOldSearch: ((value: { items: never[]; partial: false }) => void) | undefined;
    const oldSearch = new Promise<{ items: never[]; partial: false }>((resolve) => (finishOldSearch = resolve));
    const searchGitLabMergeRequests = vi
      .fn()
      .mockReturnValueOnce(oldSearch)
      .mockResolvedValueOnce({ items: [], partial: false });
    const lookupGitLabMergeRequest = vi.fn().mockResolvedValue({
      prKey: "gl-1:42:7",
      connectionId: "gl-1",
      projectId: 42,
      projectPath: "group/project",
      iid: 7,
      title: "A merge request",
      body: "",
      state: "open",
      draft: false,
      webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "head-7",
      baseSha: "base-7",
      followed: false,
      files: [],
      partial: false,
    });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      searchGitLabMergeRequests,
      lookupGitLabMergeRequest,
    } as ReturnType<typeof appStore.getApi>);
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const wrapper = mountGitLab();
    await flushPromises();
    await wrapper
      .get('button[title="Search GitLab merge requests or preview one by URL or project!iid"]')
      .trigger("click");
    const search = wrapper.get('input[aria-label="Merge request title keywords"]');
    await search.setValue("old search");
    const searchForm = wrapper.get("form.github-pr-lookup__form");
    await searchForm.trigger("submit");
    await search.setValue("new search");
    await flushPromises();
    expect(
      wrapper
        .findAll('button[type="submit"]')
        .find((button) => button.text() === "Search GitLab")
        ?.attributes("disabled"),
    ).toBeUndefined();
    await searchForm.trigger("submit");
    await flushPromises();
    finishOldSearch?.({ items: [], partial: false });
    await flushPromises();
    expect(searchGitLabMergeRequests).toHaveBeenNthCalledWith(2, { connectionId: "gl-1", query: "new search" });

    await wrapper.get('input[aria-label="Merge request reference to preview"]').setValue("group/project!7");
    await wrapper.findAll("form.github-pr-lookup__form")[1].trigger("submit");
    await flushPromises();
    expect(lookupGitLabMergeRequest).toHaveBeenCalledWith({ connectionId: "gl-1", reference: "group/project!7" });
    expect(open).not.toHaveBeenCalled();
  });

  test("a partial poll is announced per connection in the lists and on the connection card", async () => {
    const wrapper = mountGitLab(
      buildGitLabPayload({ partial: true, partialReason: "More merge requests than were read." }),
    );
    await flushPromises();
    expect(wrapper.get('[data-testid="inbox-partial"]').text()).toContain("More merge requests than were read.");
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("Connections"))!
      .trigger("click");
    expect(wrapper.get(".azure-connection-warnings").text()).toContain("More merge requests than were read.");
    const clean = mountGitLab();
    await flushPromises();
    expect(clean.find('[data-testid="inbox-partial"]').exists()).toBe(false);
  });

  test("the inbox subscribes to the registry's resource key and takes its accent from the registry", async () => {
    const appStore = useAppStore();
    appStore.isRemoteTransport = true;
    const addInterest = vi.spyOn(useRemoteDetailsStore(), "addInterest").mockImplementation(() => {});
    const wrapper = mountGitLab();
    await flushPromises();
    expect(addInterest).toHaveBeenCalledWith(REVIEW_PROVIDERS.gitlab.inboxResourceKey);
    expect(addInterest).toHaveBeenCalledWith("gitlab-inbox");
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("Connections"))!
      .trigger("click");
    // jsdom serialises #FC6D26 as rgb(252, 109, 38)
    expect(wrapper.html()).toContain("border-left: 3px solid rgb(252, 109, 38)");
    expect(REVIEW_PROVIDERS.gitlab.color.toLowerCase()).toBe("#fc6d26");
  });

  test("with several connections the open-by-reference form asks which one and sends its id", async () => {
    const appStore = useAppStore();
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const payload = buildGitLabPayload();
    (payload as unknown as { gitlab: { connections: unknown[] } }).gitlab.connections.push({
      id: "gl-2",
      label: "gitlab.com",
      hostUrl: "https://gitlab.com",
      currentUserLogin: "me",
      status: "ok",
      enabled: true,
    });
    const wrapper = mountGitLab(payload);
    await flushPromises();
    await wrapper.get(".azure-inbox__open-ref-input").setValue("group/project!5");
    const submit = wrapper.get("form.azure-inbox__open-ref button[type=submit]");
    expect(submit.attributes("disabled")).toBeDefined();
    (
      wrapper.getComponent("[data-testid=open-ref-connection]") as unknown as {
        vm: { $emit(e: string, v: string): void };
      }
    ).vm.$emit("update:modelValue", "gl-2");
    await flushPromises();
    expect(submit.attributes("disabled")).toBeUndefined();
    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith({ reference: "group/project!5", connectionId: "gl-2" });
  });

  test("with several connections a full link picks the connection whose host matches, and asks only when ambiguous", async () => {
    const appStore = useAppStore();
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const payload = buildGitLabPayload();
    const extra = (id: string, hostUrl: string) => ({
      id,
      label: id,
      hostUrl,
      currentUserLogin: "me",
      status: "ok",
      enabled: true,
    });
    (payload as unknown as { gitlab: { connections: unknown[] } }).gitlab.connections.push(
      extra("gl-2", "https://gitlab.com"),
      extra("gl-3", "https://gitlab.com"),
    );
    const wrapper = mountGitLab(payload);
    await flushPromises();
    const hostUrl = String(
      (payload as unknown as { gitlab: { connections: Array<{ hostUrl: string }> } }).gitlab.connections[0].hostUrl,
    );
    const submit = wrapper.get("form.azure-inbox__open-ref button[type=submit]");
    // Exactly one connection is on this host: no choice is needed.
    await wrapper.get(".azure-inbox__open-ref-input").setValue(`${hostUrl}/group/project/-/merge_requests/5`);
    expect(submit.attributes("disabled")).toBeUndefined();
    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith({
      reference: `${hostUrl}/group/project/-/merge_requests/5`,
      connectionId: "gl-1",
    });
    // Two connections share gitlab.com: the user has to choose.
    await wrapper.get(".azure-inbox__open-ref-input").setValue("https://gitlab.com/group/project/-/merge_requests/6");
    expect(submit.attributes("disabled")).toBeDefined();
    // A link to a host nobody connected is not guessed onto another connection.
    await wrapper.get(".azure-inbox__open-ref-input").setValue("https://elsewhere.example/g/p/-/merge_requests/7");
    expect(submit.attributes("disabled")).toBeDefined();
  });

  test("an unknown provider is an error state, never another provider's inbox", async () => {
    const appStore = useAppStore();
    appStore.payload = buildGitLabPayload();
    const wrapper = mount(InboxPane, {
      props: { workspaceId: "ws-x", provider: "bitbucket" as never },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();
    expect(wrapper.find("[data-testid=inbox-unknown-provider]").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox").exists()).toBe(false);
  });

  test("the registry capabilities describe what each inbox really shows", () => {
    expect(REVIEW_PROVIDERS["azure-devops"].capabilities).toEqual({
      hasAuthorFilter: true,
      hasSavedInboxViews: false,
      hasPipelinesTab: true,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: true,
      hasProjectLevel: true,
      hasOpenThreadCount: true,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    });
    expect(REVIEW_PROVIDERS.github.capabilities).toEqual({
      hasAuthorFilter: false,
      hasSavedInboxViews: true,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: false,
      hasProjectLevel: false,
      hasOpenThreadCount: false,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: false,
      hasWaitingOnMe: true,
    });
    expect(REVIEW_PROVIDERS.gitlab.capabilities).toEqual({
      hasAuthorFilter: true,
      hasSavedInboxViews: false,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: true,
      hasAttentionBuckets: true,
      hasProjectLevel: false,
      hasOpenThreadCount: true,
      hasServerRepoSearch: true,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    });
    expect(REVIEW_PROVIDERS.gitea.capabilities.hasSavedInboxViews).toBe(true);
  });

  test("Azure DevOps and GitHub keep their own tab sets (registry flags are not read inverted)", async () => {
    const azure = mountAzurePane();
    await flushPromises();
    expect(azure.findAll(".azure-tab").some((t) => t.text().startsWith("Pipelines"))).toBe(true);
    expect(azure.get(".azure-tab--active").text()).toMatch(/^Needs attention/);
    const github = mountGitHubPane();
    await flushPromises();
    expect(github.findAll(".azure-tab").some((t) => t.text().startsWith("Pipelines"))).toBe(false);
    expect(github.get(".azure-tab--active").text()).toMatch(/^All/);
  });
});

test("shows an issue handed over from quick search in the Issues tab", async () => {
  const issue = {
    provider: "github",
    connectionId: "gh-1",
    repository: "mock-org/strideterm",
    id: "200",
    number: 44,
    title: "Handle expired sessions",
    state: "open",
    url: "https://github.com/mock-org/strideterm/issues/44",
    updatedAt: "2026-03-01T00:00:00Z",
  } as const;
  const searchGitHubIssues = vi.fn(async (request: { includeBody?: boolean }) =>
    request.includeBody
      ? { exact: true, partial: false, issues: [{ ...issue, body: "Issue details" }] }
      : { exact: false, partial: false, issues: [] },
  );
  const appStore = useAppStore();
  vi.spyOn(appStore, "getApi").mockReturnValue({
    ...appStore.getApi(),
    searchGitHubIssues,
    listJiraConnections: vi.fn(),
  } as unknown as ReturnType<typeof appStore.getApi>);
  const wrapper = mountGitHubPane();
  try {
    await flushPromises();
    await useGitHubIssuesNavigation().open({ workspaceId: "ws-github", issue }, async () => undefined);
    await flushPromises();
    const pane = wrapper.get(".jira-header-search--standalone");
    expect(pane.text()).toContain("Handle expired sessions");
    expect(pane.text()).toContain("Issue details");
    expect(searchGitHubIssues).toHaveBeenCalledWith(
      expect.objectContaining({ query: "mock-org/strideterm#44", expectedIssueId: "200", includeBody: true }),
      expect.any(AbortSignal),
    );
    expect(useGitHubIssuesNavigation().request).toBeNull();
  } finally {
    wrapper.unmount();
  }
});

test("opens GitHub Issues inline and searches a repository without opening the header popover", async () => {
  const repository = "mock-org/strideterm";
  const issue = {
    provider: "github",
    connectionId: "gh-1",
    repository,
    id: "200",
    number: 44,
    title: "Handle expired sessions",
    state: "open",
    url: `https://github.com/${repository}/issues/44`,
  };
  const searchGitHubIssues = vi
    .fn()
    .mockResolvedValueOnce({ exact: false, partial: false, issues: [] })
    .mockResolvedValueOnce({ exact: false, partial: false, issues: [issue] })
    .mockResolvedValueOnce({ exact: true, partial: false, issues: [{ ...issue, body: "Issue details" }] });
  const listJiraConnections = vi.fn();
  const appStore = useAppStore();
  vi.spyOn(appStore, "getApi").mockReturnValue({
    ...appStore.getApi(),
    searchGitHubIssues,
    listJiraConnections,
  } as ReturnType<typeof appStore.getApi>);
  const wrapper = mountGitHubPane();
  try {
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Issues")!
      .trigger("click");
    await flushPromises();

    const pane = wrapper.get(".jira-header-search--standalone");
    expect(pane.find('[role="dialog"]').exists()).toBe(false);
    expect(pane.find('[role="region"]').exists()).toBe(true);
    expect(listJiraConnections).not.toHaveBeenCalled();
    // Entering the tab searches by itself: open issues, since nothing else narrows the search.
    expect(searchGitHubIssues).toHaveBeenNthCalledWith(
      1,
      { connectionId: "gh-1", pageSize: 50, cacheOnly: true, query: "", state: "open" },
      expect.any(AbortSignal),
    );
    expect(pane.text()).toContain("No issues match these filters");
    // The Issues tab has no Search button: a changed filter searches by itself once typing stops.
    expect(pane.findAll("button").some((button) => button.text().startsWith("Search"))).toBe(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await pane.get('input[aria-label="GitHub search repository"]').setValue(repository);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenNthCalledWith(
      2,
      { connectionId: "gh-1", pageSize: 50, cacheOnly: true, repository, query: "", state: "open" },
      expect.any(AbortSignal),
    );

    await pane.get(".jira-issue-row__main").trigger("click");
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenNthCalledWith(
      3,
      {
        connectionId: "gh-1",
        query: `${repository}#44`,
        expectedIssueId: "200",
        includeBody: true,
      },
      expect.any(AbortSignal),
    );
    expect(pane.text()).toContain("Issue details");
    await pane
      .findAll("button")
      .find((button) => button.text() === "Back to results")!
      .trigger("click");
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(pane.text()).toContain(issue.title);
  } finally {
    wrapper.unmount();
    window.localStorage.removeItem("strideterm.github-issue-filters.default:gh-1");
    vi.restoreAllMocks();
  }
});

test("opens both providers from the Waiting on me tab and restores a profile filter", async () => {
  vi.stubGlobal("strideterm", { startupFlags: { windowId: "waiting-window" } });
  const azure = buildAzurePayload();
  const github = buildGitHubPayload();
  const payload = {
    ...azure,
    appState: {
      ...azure.appState,
      windowSlots: [{ id: "waiting-window", profileId: "default", activeWorkspaceId: "ws-azure", activeSessionId: "" }],
    },
    github: github.github,
    reviewBridge: { pullRequests: { "ado:1": { draftCount: 1 } } },
  } as unknown as StatePayload;
  const store = useAppStore();
  const openGitHub = vi.spyOn(store, "openGitHubPullRequest").mockResolvedValue(undefined);
  const openAzure = vi.spyOn(store, "openAzurePullRequest").mockResolvedValue(undefined);
  async function waiting(wrapper: ReturnType<typeof mountAzurePane>) {
    const tab = wrapper.findAll("button").find((button) => button.text() === "Waiting on me");
    expect(tab).toBeDefined();
    await tab!.trigger("click");
    await flushPromises();
    return wrapper.get('[aria-label="Waiting on me"]');
  }
  const wrapper = mountAzurePane(payload);
  const view = await waiting(wrapper);
  expect(view.text()).toContain("Review requested");
  expect(view.text()).toContain("Draft to publish");
  const rows = view.findAll("li");
  expect(rows).toHaveLength(2);
  const gh = rows.find((row) => row.text().includes("GitHub"))!;
  const ado = rows.find((row) => row.text().includes("Azure DevOps"))!;
  expect(gh.get("a").attributes("href")).toBe("https://github.com/mock-org/strideterm/pull/42");
  await gh.get("button").trigger("click");
  await flushPromises();
  await ado.get("button").trigger("click");
  await flushPromises();
  expect(openGitHub).toHaveBeenCalledExactlyOnceWith("github:42", "", {
    forceReview: false,
    expectedNodeId: "pr-node",
    expectedRestId: 701,
  });
  expect(openAzure).toHaveBeenCalledExactlyOnceWith("ado:1", "", { forceReview: false });

  const providerFilter = wrapper
    .findAllComponents(CustomSelect)
    .find((select) => (select.props() as { ariaLabel?: string }).ariaLabel === "Filter by provider");
  expect(providerFilter).toBeDefined();
  providerFilter!.vm.$emit("update:modelValue", "github");
  await flushPromises();
  expect(view.findAll("li")).toHaveLength(1);
  wrapper.unmount();

  const reopened = mountAzurePane(payload);
  const restored = await waiting(reopened);
  expect(restored.findAll("li")).toHaveLength(1);
  expect(restored.text()).toContain("GitHub");
  reopened.unmount();
  vi.unstubAllGlobals();
});
