import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import SidebarPanel from "./SidebarPanel.vue";
import GitHubIssueDetailDialog from "../dialogs/GitHubIssueDetailDialog.vue";
import { useAppStore } from "../../stores/app.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import {
  registerSidebarPanelHooks,
  type AnyApi,
  makePayload,
  BASE_WORKSPACES,
  addWorkspaceRequests,
} from "../../../test/helpers/SidebarPanel-harness.js";

registerSidebarPanelHooks();

describe("SidebarPanel — linked GitHub pull request", () => {
  it("shows a verified fork association only for the current root and tracking remote", async () => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
    const store = useAppStore();
    const origin = "https://ghe.example";
    const link = {
      rootPath: "/a",
      repository: "acme/widgets",
      connectionId: "gh",
      origin,
      number: 44,
      sourceRepository: "contributor/widgets",
      sourceBranch: "feature",
      targetBranch: "main",
      draft: true,
      state: "open",
      checks: { passed: 1, failed: 1, pending: 0, incomplete: true },
    };
    store.payload = {
      ...makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], githubPullRequestLinks: [link] }] }),
      github: { connections: [{ id: "gh", hostUrl: origin, enabled: true }] },
      git: {
        workspaces: {
          "ws-A": {
            primaryRoot: "/a",
            roots: {
              "/a": {
                rootPath: "/a",
                available: true,
                upstream: "fork/feature",
                remotes: { fork: `${origin}/contributor/widgets.git`, upstream: `${origin}/acme/widgets.git` },
              },
              "/another": { rootPath: "/another", available: true, upstream: "fork/feature" },
            },
          },
        },
      },
    } as AnyApi;
    const sidebar = mount(SidebarPanel);
    const href = `${origin}/acme/widgets/pull/44`;
    const chip = sidebar.get(`a[href="${href}"]`);
    expect(chip.text()).toContain("Draft");
    expect(chip.text()).toContain("CI incomplete");
    expect(chip.attributes("aria-label")).toContain("contributor/widgets:feature → acme/widgets:main");
    expect(chip.attributes("aria-label")).toContain("1 failed");
    expect(chip.attributes("aria-label")).toContain("Incomplete");

    const payload = store.payload as AnyApi;
    const setRoot = (activeRootPath: string) => {
      store.payload = {
        ...payload,
        appState: {
          ...payload.appState,
          workspaces: [{ ...payload.appState.workspaces[0], activeRootPath }],
        },
      };
    };
    setRoot("/another");
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(false);
    setRoot("/a");
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(true);

    const snapshot = payload.git.workspaces["ws-A"].roots["/a"];
    snapshot.upstream = "fork/other";
    store.payload = { ...payload };
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(false);
    snapshot.upstream = "fork/feature";
    store.payload = { ...payload, github: { connections: [{ id: "gh", hostUrl: "https://other.example" }] } };
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(false);

    const remotePayload = {
      ...payload,
      git: {},
      remoteClient: { profileId: "default", activeWorkspaceId: "ws-A" },
      gitSummaries: { "ws-A": { available: true, verifiedGitHubPullRequestRoots: ["/a"] } },
    };
    store.isRemoteTransport = true;
    store.payload = remotePayload;
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(true);
    store.payload = {
      ...remotePayload,
      github: { connections: [{ id: "gh", hostUrl: origin, enabled: true, accessDenied: true }] },
    };
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(false);
    store.payload = { ...remotePayload, gitSummaries: { "ws-A": { available: true } } };
    await nextTick();
    expect(sidebar.find(`a[href="${href}"]`).exists()).toBe(false);
    sidebar.unmount();
  });
});

describe("SidebarPanel — linked GitHub issue detail", () => {
  const origin = "https://ghe.example";
  const issueRef = { connectionId: "gh", issueId: "67", repository: "acme/widgets", number: 44, origin };
  const url = `${origin}/acme/widgets/issues/44`;
  const connection = { id: "gh", hostUrl: origin, enabled: true };
  const detail = {
    connectionId: "gh",
    id: "67",
    repository: "acme/widgets",
    number: 44,
    title: "Handle expired sessions",
    state: "open",
    url,
    body: "Reproduce after session expiry",
  };
  function setup() {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
    const store = useAppStore();
    store.payload = {
      ...makePayload({
        workspaces: [
          {
            ...BASE_WORKSPACES[0],
            githubWorkItems: [{ ref: issueRef, summary: "Handle expired sessions", status: "open" }],
          },
        ],
      }),
      github: { connections: [{ ...connection }] },
    } as AnyApi;
    const searchGitHubIssues = vi.fn<(request: unknown, signal?: AbortSignal) => Promise<unknown>>();
    vi.spyOn(store, "getApi").mockReturnValue({ searchGitHubIssues } as AnyApi);
    return { store, searchGitHubIssues };
  }

  it("opens a read-only detail with a browser link using the linked account and exact URL", async () => {
    const { store, searchGitHubIssues } = setup();
    searchGitHubIssues.mockResolvedValue({ exact: true, issues: [detail] });
    const sidebar = mount(SidebarPanel);
    const chip = sidebar.get('[aria-label="Linked GitHub issues"] a');
    await chip.trigger("click", { ctrlKey: true });
    expect(store.overlay).toBeFalsy();
    await chip.trigger("click");
    expect(store.overlay).toBe("GitHubIssueDetailDialog");
    expect(store.overlayProps).toEqual({ workspaceId: "ws-A", issueRef });
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenCalledWith(
      {
        connectionId: "gh",
        query: url,
        expectedIssueId: issueRef.issueId,
        includeBody: true,
      },
      expect.any(AbortSignal),
    );
    expect(dialog.get("h2").text()).toBe(detail.title);
    expect(dialog.get("pre").text()).toBe(detail.body);
    expect(dialog.get("a").attributes("href")).toBe(url);
    dialog.unmount();
    sidebar.unmount();
  });

  it("opens the development composer from the verified linked issue on desktop", async () => {
    const { store, searchGitHubIssues } = setup();
    searchGitHubIssues.mockResolvedValue({ exact: true, issues: [detail] });
    const githubQuickFixCreate = vi.fn();
    vi.mocked(store.getApi).mockReturnValue({ searchGitHubIssues, githubQuickFixCreate } as AnyApi);
    const openDevelopment = vi.spyOn(store, "openGitHubIssueDevelopment").mockImplementation(() => {});
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    const startButton = () => dialog.findAll("button").find((button) => button.text() === "Start development");
    expect(startButton()).toBeUndefined();
    await flushPromises();

    await startButton()!.trigger("click");
    expect(openDevelopment).toHaveBeenCalledExactlyOnceWith(detail);
    expect(githubQuickFixCreate).not.toHaveBeenCalled();

    store.payload = {
      ...store.payload!,
      github: { ...store.payload!.github, connections: [{ ...connection, accessDenied: true }] },
    } as AnyApi;
    await nextTick();
    expect(startButton()).toBeUndefined();
    dialog.unmount();
  });

  it("discards a late response when the linked connection changes server", async () => {
    const { store, searchGitHubIssues } = setup();
    let finish!: (value: unknown) => void;
    searchGitHubIssues.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    store.payload = {
      ...store.payload!,
      github: { ...store.payload!.github, connections: [{ ...connection, hostUrl: "https://other.example" }] },
    } as AnyApi;
    await nextTick();
    finish({ exact: true, issues: [detail] });
    await flushPromises();
    expect(dialog.text()).toContain("different GitHub server");
    expect(dialog.text()).not.toContain(detail.body);
    expect(dialog.find("a").exists()).toBe(false);
    dialog.unmount();
  });

  it("reopens the issue against the new connection revision and aborts the old read", async () => {
    const { store, searchGitHubIssues } = setup();
    let finishOldRead!: (value: unknown) => void;
    searchGitHubIssues
      .mockReturnValueOnce(new Promise((resolve) => (finishOldRead = resolve)))
      .mockResolvedValueOnce({ exact: true, issues: [{ ...detail, body: "Current detail" }] });
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    const previousSignal = searchGitHubIssues.mock.calls[0][1] as AbortSignal;
    store.payload = {
      ...store.payload!,
      github: { ...store.payload!.github, connections: [{ ...connection, connectionScopeRevision: 2 }] },
    } as AnyApi;
    await flushPromises();
    expect(previousSignal.aborted).toBe(true);
    finishOldRead({ exact: true, issues: [detail] });
    await flushPromises();
    expect(dialog.get("pre").text()).toBe("Current detail");
    dialog.unmount();
  });

  it("shows a load failure as a warning with Retry and logs it", async () => {
    const { searchGitHubIssues } = setup();
    searchGitHubIssues
      .mockRejectedValueOnce(new Error("GitHub request failed (403): Rate limited (secondary limit)."))
      .mockResolvedValueOnce({ exact: true, issues: [detail] });
    const logRenderer = vi.fn();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" }, logRenderer };
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    await flushPromises();
    const callout = dialog.get('[data-testid="github-failure-callout"]');
    expect(callout.text()).toContain("temporarily limiting requests");
    expect(callout.text()).not.toContain("GitHub request failed (403)");
    expect(logRenderer).toHaveBeenCalledWith(
      "warn",
      "[github-issue] linked issue could not be loaded",
      expect.objectContaining({ number: issueRef.number }),
    );
    await dialog
      .findAll("button")
      .find((button) => button.text() === "Retry")!
      .trigger("click");
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
    expect(dialog.get("h2").text()).toBe(detail.title);
    dialog.unmount();
  });

  it("names the connection when it is turned off, not the link", async () => {
    const { store, searchGitHubIssues } = setup();
    store.payload = {
      ...store.payload!,
      github: { ...store.payload!.github, connections: [{ ...connection, enabled: false }] },
    } as AnyApi;
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    await flushPromises();
    expect(dialog.text()).toContain("turned off or lost access");
    expect(dialog.text()).toContain("GitHub workspace");
    expect(dialog.text()).toContain("Connections → Edit");
    expect(searchGitHubIssues).not.toHaveBeenCalled();
    dialog.unmount();
  });

  it("rejects an exact lookup result for a different issue ID", async () => {
    const { searchGitHubIssues } = setup();
    searchGitHubIssues.mockResolvedValue({ exact: true, issues: [{ ...detail, id: "other" }] });
    const dialog = mount(GitHubIssueDetailDialog, { props: { workspaceId: "ws-A", issueRef } });
    await flushPromises();
    expect(dialog.text()).toContain("GitHub did not return this issue");
    expect(dialog.find("pre").exists()).toBe(false);
    dialog.unmount();
  });
});

describe("SidebarPanel — ghost rendering for grid workspaces", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("opens the selected workspace's Checks view from its failed status", async () => {
    const store = useAppStore();
    const payload = makePayload({
      workspaces: [
        { ...BASE_WORKSPACES[0], review: { provider: "github", prKey: "gh:pr1" } },
        ...BASE_WORKSPACES.slice(1),
      ],
    });
    store.payload = {
      ...payload,
      github: { pullRequests: { "gh:pr1": { checks: { failedCount: 1 } } } },
    } as AnyApi;
    const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
    const activateView = vi.spyOn(store, "activateView").mockResolvedValue();
    const wrapper = mount(SidebarPanel);

    await wrapper
      .get('[data-workspace-id="ws-A"] button[aria-label="Open failed pull request checks"]')
      .trigger("click");
    await flushPromises();

    expect(activateWorkspace).toHaveBeenCalledExactlyOnceWith("ws-A");
    expect(activateView).toHaveBeenCalledExactlyOnceWith("review:ws-A");
    expect(useGitUiStore().get("ws-A").activeReviewTab).toBe("pipelines");
  });

  it("opens the profile-owned Jira inbox workspace from the sidebar shortcut", async () => {
    const store = useAppStore();
    store.payload = makePayload();
    const ensureJiraWorkspace = vi.fn().mockResolvedValue({ id: "jira-profile-inbox" });
    vi.spyOn(store, "getApi").mockReturnValue({ ensureJiraWorkspace } as AnyApi);
    const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
    const wrapper = mount(SidebarPanel);

    await wrapper.find(".workspace-new-tile--jira").trigger("click");
    await flushPromises();

    expect(ensureJiraWorkspace).toHaveBeenCalledOnce();
    expect(activateWorkspace).toHaveBeenCalledWith("jira-profile-inbox");
  });

  it("disables the Jira inbox tile while it opens and ignores a second click", async () => {
    const store = useAppStore();
    store.payload = makePayload();
    let finish!: (value: unknown) => void;
    const ensureJiraWorkspace = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.spyOn(store, "getApi").mockReturnValue({ ensureJiraWorkspace } as AnyApi);
    vi.spyOn(store, "activateWorkspace").mockResolvedValue();
    const wrapper = mount(SidebarPanel);
    const tile = () => wrapper.get(".workspace-new-tile--jira");

    await tile().trigger("click");
    await tile().trigger("click");
    expect(ensureJiraWorkspace).toHaveBeenCalledOnce();
    expect(tile().attributes("disabled")).toBeDefined();
    expect(tile().attributes("aria-busy")).toBe("true");

    finish({ id: "jira-profile-inbox" });
    await flushPromises();
    expect(tile().attributes("disabled")).toBeUndefined();
    expect(tile().attributes("aria-busy")).toBe("false");
  });

  it("reports a failed Jira inbox open as an error and re-enables the tile", async () => {
    const store = useAppStore();
    store.payload = makePayload();
    const ensureJiraWorkspace = vi
      .fn()
      .mockRejectedValue(new Error("Error invoking remote method 'jira:ensure-workspace': Error: no connection"));
    vi.spyOn(store, "getApi").mockReturnValue({ ensureJiraWorkspace } as AnyApi);
    const showError = vi.spyOn(useNotificationStore(), "showError");
    const wrapper = mount(SidebarPanel);

    await wrapper.get(".workspace-new-tile--jira").trigger("click");
    await flushPromises();

    expect(showError).toHaveBeenCalledWith("Open Jira inbox failed", "no connection");
    expect(wrapper.get(".workspace-new-tile--jira").attributes("disabled")).toBeUndefined();
  });

  it("opens an existing Jira inbox without asking the runtime to ensure it", async () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [
        ...BASE_WORKSPACES,
        {
          id: "jira-inbox",
          name: "Jira",
          cwd: "/j",
          kind: "jira",
          panels: [],
          icon: "J",
          color: "#fff",
          profileId: "default",
        },
      ],
    });
    const ensureJiraWorkspace = vi.fn();
    vi.spyOn(store, "getApi").mockReturnValue({ ensureJiraWorkspace } as AnyApi);
    vi.spyOn(store, "isMobileSession").mockReturnValue(true);
    const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
    const wrapper = mount(SidebarPanel);

    await wrapper.get(".workspace-new-tile--jira").trigger("click");
    await flushPromises();

    expect(ensureJiraWorkspace).not.toHaveBeenCalled();
    expect(activateWorkspace).toHaveBeenCalledWith("jira-inbox");
  });

  it("initializes the Jira inbox on a mobile session when the host supports it", async () => {
    const store = useAppStore();
    store.payload = { ...makePayload(), meta: { capabilities: { mobileJiraInboxCreation: true } } } as AnyApi;
    const ensureJiraWorkspace = vi.fn().mockResolvedValue({ workspaceId: "jira-profile-inbox" });
    vi.spyOn(store, "getApi").mockReturnValue({ ensureJiraWorkspace } as AnyApi);
    vi.spyOn(store, "isMobileSession").mockReturnValue(true);
    const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
    const wrapper = mount(SidebarPanel);

    try {
      await wrapper.get(".workspace-new-tile--jira").trigger("click");
      await flushPromises();

      expect(ensureJiraWorkspace).toHaveBeenCalledExactlyOnceWith();
      expect(activateWorkspace).toHaveBeenCalledExactlyOnceWith("jira-profile-inbox");
    } finally {
      wrapper.unmount();
    }
  });

  it("gives a mobile session instructions when an older host cannot create its Jira inbox", async () => {
    const store = useAppStore();
    store.payload = makePayload();
    const ensureJiraWorkspace = vi.fn();
    vi.spyOn(store, "getApi").mockReturnValue({ ensureJiraWorkspace } as AnyApi);
    vi.spyOn(store, "isMobileSession").mockReturnValue(true);
    const showError = vi.spyOn(useNotificationStore(), "showError");
    const wrapper = mount(SidebarPanel);

    await wrapper.get(".workspace-new-tile--jira").trigger("click");
    await flushPromises();

    expect(ensureJiraWorkspace).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(
      "Open Jira inbox failed",
      "The Jira inbox does not exist in this profile yet. Create it on the desktop first.",
    );
  });

  describe("Jira chip on a workspace card", () => {
    const ref = { provider: "jira", connectionId: "c1", issueId: "1", issueKey: "ENG-1" };
    const connections = [
      {
        id: "c1",
        profileId: "default",
        enabled: true,
        label: "Jira",
        webUrl: "https://jira.example/jira",
        issueKeyPrefixes: [],
      },
    ];
    function setup(withJiraWorkspace: boolean, apiExtras: AnyApi = {}) {
      const store = useAppStore();
      const workspaces: AnyApi[] = [
        { ...BASE_WORKSPACES[0], workItems: [{ ref, summary: "Fix", status: "Open" }] },
        ...(withJiraWorkspace
          ? [
              {
                id: "jira-inbox",
                name: "Jira",
                cwd: "",
                panels: [],
                icon: "J",
                color: "#fff",
                profileId: "default",
                kind: "jira",
              },
            ]
          : []),
      ];
      store.payload = makePayload({ workspaces });
      vi.spyOn(store, "getApi").mockReturnValue({
        listJiraConnections: vi.fn().mockResolvedValue(connections),
        ...apiExtras,
      } as AnyApi);
      const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
      return { store, activateWorkspace };
    }

    it("opens the issue in the profile's Jira pane instead of the browser", async () => {
      const openExternal = vi.fn();
      const { store, activateWorkspace } = setup(true, { openExternal });
      const wrapper = mount(SidebarPanel);
      await flushPromises();

      await wrapper.find(".workspace-card__jira-chip").trigger("click");
      await flushPromises();

      expect(store.jiraIssueOpenRequest).toMatchObject({
        workspaceId: "jira-inbox",
        ref: { connectionId: "c1", issueId: "1", issueKey: "ENG-1" },
      });
      expect(activateWorkspace).toHaveBeenCalledWith("jira-inbox");
      expect(openExternal).not.toHaveBeenCalled();
    });

    it("falls back to the browser only when no Jira pane exists", async () => {
      const openExternal = vi.fn().mockResolvedValue(undefined);
      const { store } = setup(false, { openExternal });
      const wrapper = mount(SidebarPanel);
      await flushPromises();

      await wrapper.find(".workspace-card__jira-chip").trigger("click");
      await flushPromises();

      expect(openExternal).toHaveBeenCalledWith("https://jira.example/jira/browse/ENG-1");
      expect(store.jiraIssueOpenRequest).toBeNull();
    });

    it("reports a browser failure to the user", async () => {
      const openExternal = vi.fn().mockRejectedValue(new Error("blocked"));
      setup(false, { openExternal });
      const showError = vi.spyOn(useNotificationStore(), "showError");
      const wrapper = mount(SidebarPanel);
      await flushPromises();

      await wrapper.find(".workspace-card__jira-chip").trigger("click");
      await flushPromises();

      expect(showError).toHaveBeenCalledWith("Could not open the Jira issue", "blocked");
    });
  });

  it("renders all workspaces in tree when grid is empty (no ghosts)", () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaceGrid: null });

    const wrapper = mount(SidebarPanel);
    const ghosts = wrapper.findAll(".workspace-card--in-grid");
    expect(ghosts.length).toBe(0);

    // All four workspaces visible in the tree.
    const cards = wrapper.findAll("[data-workspace-id]");
    expect(cards.length).toBe(4);
  });
  it("updates workspace isolation immediately even when an existing agent is still isolated", async () => {
    const store = useAppStore();
    const payload = makePayload({
      workspaces: BASE_WORKSPACES.map((workspace) => ({ ...workspace, sandboxEnabled: true })),
    });
    (payload as AnyApi).attention = { isolation: { "ws-A:agent": true } };
    store.payload = payload;
    const wrapper = mount(SidebarPanel);
    const card = () => wrapper.get('[data-workspace-id="ws-A"]');
    expect(card().find('[data-testid="workspace-isolated"]').exists()).toBe(true);
    store.payload = {
      ...payload,
      appState: {
        ...payload.appState,
        workspaces: payload.appState.workspaces.map((workspace) =>
          workspace.id === "ws-A" ? { ...workspace, sandboxEnabled: false } : workspace,
        ),
      },
    };
    await nextTick();
    expect(card().find('[data-testid="workspace-isolated"]').exists()).toBe(false);
    expect((store.payload as AnyApi).attention.isolation["ws-A:agent"]).toBe(true);
    wrapper.unmount();
  });

  it("keeps a grid workspace visible in the tree as a dimmed ghost (preserves parent/child)", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-A", "ws-B"] },
      activeWorkspaceId: "ws-A",
    });

    const wrapper = mount(SidebarPanel);

    // Tree (the second WorkspaceCard for ws-A and ws-B, after the split-group).
    // ws-A and ws-B should appear inside the regular tree with --in-grid class,
    // not be filtered out — the whole point of the ghost design.
    const tree = wrapper.find('[data-role="workspace-list"]');
    const treeGhosts = tree.findAll(
      ".workspace-card--in-grid:not(.workspace-list__split-group .workspace-card--in-grid)",
    );
    // jsdom doesn't always honour the :not() with descendant — fall back to
    // counting cards by data attribute + class manually.
    const allInGrid = wrapper.findAll(".workspace-card--in-grid");
    // Two grid workspaces × two render sites (split-group + tree ghost) = 4 cards
    // with the in-grid class.
    expect(allInGrid.length).toBe(4);

    // The split-group section is rendered.
    expect(wrapper.find(".workspace-list__split-group").exists()).toBe(true);

    // Sanity: treeGhosts is informational; the absolute count above already
    // verifies presence in tree.
    void treeGhosts;
  });

  it("ghost in tree carries the correct slot index", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaceGrid: { layout: "grid", cellWorkspaceIds: ["ws-A", "ws-B", "ws-C", "ws-D"] },
      activeWorkspaceId: "ws-A",
    });

    const wrapper = mount(SidebarPanel);

    const slotBadges = wrapper.findAll(".workspace-card__slot");
    // Each grid workspace renders twice (split-group + tree ghost) and each
    // instance shows the slot index, so 4 grid workspaces → 8 slot badges.
    expect(slotBadges.length).toBe(8);

    // The slot index numerals across all instances should cover 1..4.
    const numerals = slotBadges.map((b) => b.text()).sort();
    expect(numerals).toEqual(["1", "1", "2", "2", "3", "3", "4", "4"]);
  });

  it("workspaces not in grid have no in-grid class and no slot index", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-A", "ws-B"] },
      activeWorkspaceId: "ws-A",
    });

    const wrapper = mount(SidebarPanel);

    // ws-C and ws-D are not in any grid cell. They render once each in the
    // tree (no split-group entry) and have neither --in-grid class nor a
    // slot badge.
    const cardsC = wrapper.findAll('[data-workspace-id="ws-C"]');
    const cardsD = wrapper.findAll('[data-workspace-id="ws-D"]');
    expect(cardsC.length).toBe(1);
    expect(cardsD.length).toBe(1);
    expect(cardsC[0].classes()).not.toContain("workspace-card--in-grid");
    expect(cardsD[0].classes()).not.toContain("workspace-card--in-grid");
    expect(cardsC[0].find(".workspace-card__slot").exists()).toBe(false);
  });

  it("renders split-group cards without inherited child indentation", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [BASE_WORKSPACES[0], { ...BASE_WORKSPACES[1], name: "Alpha / branch", notes: "Worktree of Alpha" }],
      workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-A", "ws-B"] },
      activeWorkspaceId: "ws-A",
    });

    const wrapper = mount(SidebarPanel);

    const splitChild = wrapper.find('.workspace-list__split-group [data-workspace-id="ws-B"]');
    const treeChild = wrapper.find('[data-role="workspace-list"] > [data-workspace-id="ws-B"]');
    expect(splitChild.classes()).not.toContain("workspace-card--sub");
    expect(treeChild.classes()).toContain("workspace-card--sub");
  });
});

describe("SidebarPanel — workspace name filter", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("keeps only workspaces whose name contains the query (case-insensitive substring)", () => {
    const store = useAppStore();
    store.payload = makePayload();
    store.workspaceSearchQuery = "ET";

    const wrapper = mount(SidebarPanel);
    const cards = wrapper.findAll("[data-workspace-id]");
    // "Beta" matches mid-name and case-insensitively; Alpha / Gamma / Delta do not.
    expect(cards.map((card) => card.attributes("data-workspace-id"))).toEqual(["ws-B"]);
  });

  it("keeps the parent visible when only a child matches", () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [
        ...BASE_WORKSPACES,
        {
          id: "ws-E",
          name: "Mobile task",
          cwd: "/e",
          panels: [],
          icon: "E",
          color: "#fff",
          profileId: "default",
          task: { parentWorkspaceId: "ws-A" },
        },
      ],
    });
    store.workspaceSearchQuery = "mobile";

    const wrapper = mount(SidebarPanel);
    const cards = wrapper.findAll("[data-workspace-id]");
    expect(cards.map((card) => card.attributes("data-workspace-id"))).toEqual(["ws-A", "ws-E"]);
  });

  it("shows a no-match hint when nothing matches", () => {
    const store = useAppStore();
    store.payload = makePayload();
    store.workspaceSearchQuery = "zzz";

    const wrapper = mount(SidebarPanel);
    expect(wrapper.findAll("[data-workspace-id]").length).toBe(0);
    expect(wrapper.find(".workspace-list__no-match").exists()).toBe(true);
  });

  it("renders every workspace again once the query is cleared", async () => {
    const store = useAppStore();
    store.payload = makePayload();
    store.workspaceSearchQuery = "alpha";

    const wrapper = mount(SidebarPanel);
    expect(wrapper.findAll("[data-workspace-id]").length).toBe(1);

    store.workspaceSearchQuery = "";
    await nextTick();
    expect(wrapper.findAll("[data-workspace-id]").length).toBe(4);
  });
});

describe("SidebarPanel — multi-window active state", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-a" } };
  });

  it("highlights this window's slot workspace instead of the global last-active workspace", () => {
    const store = useAppStore();
    store.payload = makePayload({
      activeWorkspaceId: "ws-B",
      windowSlots: [
        { id: "win-a", profileId: "default", activeWorkspaceId: "ws-A" },
        { id: "win-b", profileId: "default", activeWorkspaceId: "ws-B" },
      ],
    });

    const wrapper = mount(SidebarPanel);

    expect(wrapper.find('[data-workspace-id="ws-A"]').classes()).toContain("workspace-card--active");
    expect(wrapper.find('[data-workspace-id="ws-B"]').classes()).not.toContain("workspace-card--active");
  });
});

describe("SidebarPanel — workspace activate emits immediately (mobile sidebar close)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("emits 'activate' before store.activateWorkspace resolves", async () => {
    const store = useAppStore();
    store.payload = makePayload();

    // Never-resolving promise so we can check ordering synchronously.
    let activateStarted = false;
    vi.spyOn(store, "activateWorkspace").mockImplementation(async () => {
      activateStarted = true;
      await new Promise(() => {}); // never resolves
    });

    const wrapper = mount(SidebarPanel, { attachTo: document.body });

    // Click on workspace ws-B (not the active one) to trigger onActivate.
    await wrapper.find('[data-workspace-id="ws-B"]').trigger("click");

    // The 'activate' event must have been emitted even though activateWorkspace is still pending.
    expect(activateStarted).toBe(true);
    const emitted = wrapper.emitted("activate");
    expect(emitted).toBeTruthy();
    expect(emitted![0]).toEqual(["ws-B"]);

    // Unmount to clean up Teleport content from document.body.
    wrapper.unmount();
  });
});

describe("SidebarPanel — workspace activate loading overlay", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("shows loading overlay while activateWorkspace is pending, hides it after resolve", async () => {
    const store = useAppStore();
    store.payload = makePayload();

    let resolveActivate!: () => void;
    vi.spyOn(store, "activateWorkspace").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveActivate = resolve;
        }),
    );

    const wrapper = mount(SidebarPanel, { attachTo: document.body });

    await wrapper.find('[data-workspace-id="ws-B"]').trigger("click");

    // Overlay must be present in the document while activation is pending.
    expect(document.querySelector(".ws-activate-overlay")).not.toBeNull();

    // Resolve activation — overlay must disappear after the promise chain settles.
    resolveActivate();
    await flushPromises();
    await nextTick();
    expect(document.querySelector(".ws-activate-overlay")).toBeNull();

    wrapper.unmount();
  });
});

describe("SidebarPanel — workspace activate failure surfaces a toast", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("shows an error toast and clears the loading overlay when activateWorkspace rejects", async () => {
    const store = useAppStore();
    store.payload = makePayload();
    vi.spyOn(store, "activateWorkspace").mockRejectedValueOnce(new Error("workspace missing"));

    const wrapper = mount(SidebarPanel, { attachTo: document.body });

    await wrapper.find('[data-workspace-id="ws-B"]').trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Activate workspace failed");
    expect(notifications.sessions[0].events[0].body).toBe("workspace missing");

    // Loading overlay must clear even though activation failed.
    expect(document.querySelector(".ws-activate-overlay")).toBeNull();

    wrapper.unmount();
  });
});

describe("SidebarPanel — detach from PR review menu entry", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  function menuItemLabels(): string[] {
    return [...document.querySelectorAll(".context-menu .context-menu__item")].map((el) =>
      (el.textContent || "").trim(),
    );
  }

  async function openMenuFor(wrapper: AnyApi, workspaceId: string): Promise<void> {
    await wrapper.find(`[data-workspace-id="${workspaceId}"] .workspace-card__action--menu`).trigger("click");
    await nextTick();
  }

  it("offers detach for a PR-linked workspace and hides it for a plain one", async () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [
        // Attached to a PR as the author — GitPane treats author links as
        // unlocked, so the Git tab shows no detach banner for this one.
        {
          ...BASE_WORKSPACES[0],
          review: {
            provider: "azure-devops",
            prKey: "ado-main:repo-1:29456",
            role: "author",
            checkout: { mode: "linked-existing-workspace", rootPath: "/a", cacheRepoPath: "" },
          },
        },
        BASE_WORKSPACES[1],
      ],
    });

    const wrapper = mount(SidebarPanel, { attachTo: document.body });

    await openMenuFor(wrapper, "ws-A");
    expect(menuItemLabels()).toContain("🔗 Detach from PR review");

    // "✎ Edit" is unconditional, so asserting on it proves the menu really
    // reopened for ws-B rather than the detach entry being absent because the
    // whole menu was dismissed.
    await openMenuFor(wrapper, "ws-B");
    expect(menuItemLabels()).toContain("✎ Edit");
    expect(menuItemLabels()).not.toContain("🔗 Detach from PR review");

    wrapper.unmount();
  });

  it("detaches only after the confirm is accepted", async () => {
    const store = useAppStore();
    store.payload = makePayload({
      workspaces: [
        { ...BASE_WORKSPACES[0], review: { provider: "azure-devops", prKey: "ado-main:repo-1:29456" } },
        BASE_WORKSPACES[1],
      ],
    });
    const detach = vi.spyOn(store, "detachWorkspaceReview").mockResolvedValue(undefined);
    const confirm = vi.spyOn(store, "confirmInApp").mockResolvedValue(false);

    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await openMenuFor(wrapper, "ws-A");

    const detachButton = [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
      (el.textContent || "").includes("Detach from PR review"),
    ) as HTMLElement;
    detachButton.click();
    await flushPromises();

    expect(confirm).toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();

    // Accepting the confirm goes through to the store action.
    confirm.mockResolvedValue(true);
    await openMenuFor(wrapper, "ws-A");
    (
      [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
        (el.textContent || "").includes("Detach from PR review"),
      ) as HTMLElement
    ).click();
    await flushPromises();

    expect(detach).toHaveBeenCalledWith("ws-A");

    wrapper.unmount();
  });
});

it("previews a GitHub worktree and sends its confirmation only after approval", async () => {
  setActivePinia(createPinia());
  const cleanup = vi.fn().mockResolvedValue({ path: "/reviews/pr-42", confirmation: "verified-preview" });
  (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" }, cleanupGitHubReviewWorktree: cleanup };
  const store = useAppStore();
  vi.spyOn(store, "getApi").mockReturnValue({ ...store.getApi(), cleanupGitHubReviewWorktree: cleanup });
  store.payload = makePayload({
    workspaces: [
      {
        ...BASE_WORKSPACES[0],
        review: { provider: "github", prKey: "gh:acme/web:42", checkout: { mode: "managed-worktree" } },
      },
      BASE_WORKSPACES[1],
    ],
  });
  const confirm = vi.spyOn(store, "confirmInApp").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const wrapper = mount(SidebarPanel, { attachTo: document.body });
  const invoke = async () => {
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    const button = [...document.querySelectorAll(".context-menu .context-menu__item")].find((item) =>
      item.textContent?.includes("Clean up closed GitHub review"),
    ) as HTMLElement;
    button.click();
    await flushPromises();
  };

  await invoke();
  expect(cleanup.mock.calls).toEqual([["ws-A"]]);
  expect(confirm.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining("/reviews/pr-42"), danger: true });
  await invoke();
  expect(cleanup.mock.calls).toEqual([["ws-A"], ["ws-A"], ["ws-A", "verified-preview"]]);
  wrapper.unmount();
});

describe("SidebarPanel — Azure closed PR cleanup", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("shows one destructive confirmation and starts the cleanup; the summary waits for the finished event", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "azure" }, BASE_WORKSPACES[1]] });
    const confirm = vi.spyOn(store, "confirmInApp").mockResolvedValue(true);
    const cleanup = vi.spyOn(store, "cleanupAzureClosedPullRequests").mockResolvedValue({ started: true });
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    const button = [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
      (el.textContent || "").includes("Delete closed PR workspaces"),
    ) as HTMLElement;
    button.click();
    await flushPromises();

    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0][0]).toMatchObject({ danger: true, confirmLabel: "Delete closed PRs" });
    expect(confirm.mock.calls[0][0].message).toContain("External or unmanaged checkout directories will be skipped");
    expect(confirm.mock.calls[0][0].message).toContain("uncommitted changes, unpushed commits or other workspaces");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledWith("ws-A");
    expect(useNotificationStore().persistentToasts).toEqual([]);
    wrapper.unmount();
  });

  it("reports a start the backend refuses as an error toast that says it did not start", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "azure" }] });
    vi.spyOn(store, "confirmInApp").mockResolvedValue(true);
    vi.spyOn(store, "cleanupAzureClosedPullRequests").mockRejectedValue(
      new Error("Closed Azure DevOps PR cleanup is already running for this workspace."),
    );
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    (
      [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
        (el.textContent || "").includes("Delete closed PR workspaces"),
      ) as HTMLElement
    ).click();
    await flushPromises();

    expect(useNotificationStore().persistentToasts).toEqual([
      expect.objectContaining({
        title: "Closed PR cleanup could not start",
        kind: "error",
        body: "Closed Azure DevOps PR cleanup is already running for this workspace.",
      }),
    ]);
    wrapper.unmount();
  });

  it("GitLab inbox: offers the cleanup with merge request wording and starts it", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "gitlab" }, BASE_WORKSPACES[1]] });
    const confirm = vi.spyOn(store, "confirmInApp").mockResolvedValue(true);
    const cleanup = vi.spyOn(store, "cleanupAzureClosedPullRequests").mockResolvedValue({ started: true });
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    const button = [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
      (el.textContent || "").includes("Delete closed MR workspaces"),
    ) as HTMLElement;
    button.click();
    await flushPromises();

    expect(confirm.mock.calls[0][0]).toMatchObject({
      title: "Delete closed MR workspaces?",
      danger: true,
      confirmLabel: "Delete closed MRs",
    });
    expect(confirm.mock.calls[0][0].message).toContain("merged or closed GitLab merge request");
    expect(cleanup).toHaveBeenCalledWith("ws-A");
    wrapper.unmount();
  });

  it("GitLab inbox: a refused start is an error toast, and the spinner follows the payload", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "gitlab" }] });
    vi.spyOn(store, "confirmInApp").mockResolvedValue(true);
    vi.spyOn(store, "cleanupAzureClosedPullRequests").mockRejectedValue(new Error("GitLab refused."));
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    (
      [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
        (el.textContent || "").includes("Delete closed MR workspaces"),
      ) as HTMLElement
    ).click();
    await flushPromises();
    expect(useNotificationStore().persistentToasts).toEqual([
      expect.objectContaining({ title: "Closed MR cleanup could not start", kind: "error", body: "GitLab refused." }),
    ]);
    wrapper.unmount();

    store.payload = {
      ...makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "gitlab" }] }),
      azureClosedPrCleanup: { parentWorkspaceIds: ["ws-A"], lastRuns: [] },
    } as AnyApi;
    const busy = mount(SidebarPanel, { attachTo: document.body });
    expect(busy.find('[data-workspace-id="ws-A"] .workspace-card__cleanup-spinner').attributes("aria-label")).toContain(
      "Cleaning closed GitLab merge request",
    );
    busy.unmount();
  });

  it("GitHub inbox has no closed PR cleanup item", async () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "github" }] });
    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    expect((document.querySelector(".context-menu")?.textContent || "").includes("Delete closed")).toBe(false);
    wrapper.unmount();
  });

  it("shows a parent spinner and disables the cleanup menu item while the payload reports it running", async () => {
    const store = useAppStore();
    // The runtime-only field runtime.ts getPayload() broadcasts while a cleanup runs.
    store.payload = {
      ...makePayload({ workspaces: [{ ...BASE_WORKSPACES[0], kind: "azure" }] }),
      azureClosedPrCleanup: { parentWorkspaceIds: ["ws-A"], lastRuns: [] },
    } as AnyApi;
    const wrapper = mount(SidebarPanel, { attachTo: document.body });

    expect(
      wrapper.find('[data-workspace-id="ws-A"] .workspace-card__cleanup-spinner').attributes("aria-label"),
    ).toContain("Cleaning closed Azure DevOps");
    await wrapper.find('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    const button = [...document.querySelectorAll(".context-menu .context-menu__item")].find((el) =>
      (el.textContent || "").includes("Cleaning closed PRs"),
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    wrapper.unmount();
  });
});

describe("SidebarPanel — remote profile fallback", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "" } };
  });

  it("renders first real profile workspaces when remoteClient profile id is stale", async () => {
    const store = useAppStore();
    const payload = makePayload({
      profiles: [
        { id: "default", name: "Default 2" },
        { id: "profile-asdf", name: "asdf" },
      ],
      workspaces: [
        {
          id: "ws-default-1",
          name: "temp",
          cwd: "/tmp",
          panels: [{ id: "p1", title: "Shell" }],
          icon: "PR",
          color: "#fff",
          profileId: "default",
        },
        {
          id: "ws-default-2",
          name: "GitHub",
          cwd: "/tmp/gh",
          panels: [],
          icon: "GH",
          color: "#fff",
          profileId: "default",
          kind: "github",
        },
        {
          id: "ws-asdf-1",
          name: "test",
          cwd: "/tmp/test",
          panels: [],
          icon: "T",
          color: "#fff",
          profileId: "profile-asdf",
        },
      ],
      windowSlots: [{ id: "desktop-win", profileId: "default", activeWorkspaceId: "ws-default-1" }],
    }) as AnyApi;
    payload.remoteClient = {
      id: "mobile-session",
      profileId: "deleted-profile",
      activeWorkspaceId: "",
      activeSessionId: "",
    };
    const transport = {
      isRemote: true,
      getState: vi.fn(() => Promise.resolve(payload)),
      onStateUpdated: vi.fn(),
      onConnectionState: vi.fn(),
      activateWorkspace: vi.fn(() => Promise.resolve(payload)),
      activateProfile: vi.fn(() => Promise.resolve(payload)),
      activateSession: vi.fn(() => Promise.resolve(payload)),
    };
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    const wrapper = mount(SidebarPanel);

    const cards = wrapper.findAll("[data-workspace-id]");
    expect(cards.map((card) => card.attributes("data-workspace-id"))).toEqual(["ws-default-1", "ws-default-2"]);
    expect(wrapper.text()).toContain("temp");
    expect(wrapper.text()).toContain("GitHub");
    expect(wrapper.text()).not.toContain("test");
  });

  it("clears stale starred-only filter immediately when the active profile has no starred workspaces", async () => {
    const store = useAppStore();
    const payload = makePayload({
      profiles: [{ id: "default", name: "Default 2" }],
      workspaces: [
        { id: "ws-default-1", name: "temp", cwd: "/tmp", panels: [], icon: "PR", color: "#fff", profileId: "default" },
        {
          id: "ws-default-2",
          name: "GitHub",
          cwd: "/tmp/gh",
          panels: [],
          icon: "GH",
          color: "#fff",
          profileId: "default",
        },
      ],
      windowSlots: [{ id: "desktop-win", profileId: "default", activeWorkspaceId: "ws-default-1" }],
    }) as AnyApi;
    payload.remoteClient = {
      id: "mobile-session",
      profileId: "default",
      activeWorkspaceId: "ws-default-1",
      activeSessionId: "",
    };
    const transport = {
      isRemote: true,
      getState: vi.fn(() => Promise.resolve(payload)),
      onStateUpdated: vi.fn(),
      onConnectionState: vi.fn(),
      activateWorkspace: vi.fn(() => Promise.resolve(payload)),
      activateProfile: vi.fn(() => Promise.resolve(payload)),
      activateSession: vi.fn(() => Promise.resolve(payload)),
    };
    store.starFilterActive = true;
    store.init(transport as AnyApi);
    await Promise.resolve();
    await Promise.resolve();

    const wrapper = mount(SidebarPanel);

    expect(store.starFilterActive).toBe(false);
    expect(wrapper.findAll("[data-workspace-id]").map((card) => card.attributes("data-workspace-id"))).toEqual([
      "ws-default-1",
      "ws-default-2",
    ]);
  });
});

// V2 plan, Fáze 5 — the sidebar's recent mode is now "compact shortcuts on
// top of the untouched canonical tree", not a separate, time-bucketed
// replacement for it. Tree mode is unchanged; recent mode ADDS a section.
describe("SidebarPanel — recently worked shortcuts", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  const MINUTE = 60 * 1000;

  function recentPayload(overrides: AnyApi = {}): StatePayload {
    return makePayload({
      profiles: [{ id: "default", name: "Default", sidebarWorkspaceViewMode: "recent" }],
      ...overrides,
    });
  }

  /** BASE_WORKSPACES with a `lastWorkedAt` on the first `count` of them. */
  function workedWorkspaces(count: number, now = Date.now()): AnyApi[] {
    return BASE_WORKSPACES.map((ws, i) =>
      i < count ? { ...ws, lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString() } : { ...ws },
    );
  }

  /** N synthetic workspaces, each worked in one minute further back. */
  function manyWorked(count: number, now = Date.now()): AnyApi[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `ws-${i}`,
      name: `Workspace ${i}`,
      cwd: `/w${i}`,
      panels: [],
      icon: "W",
      color: "#fff",
      profileId: "default",
      lastWorkedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
    }));
  }

  /** Minimal DataTransfer stand-in that actually round-trips setData/getData. */
  function makeDataTransfer(): AnyApi {
    const store = new Map<string, string>();
    return {
      effectAllowed: "",
      dropEffect: "",
      setData: (key: string, value: string) => store.set(key, value),
      getData: (key: string) => store.get(key) || "",
    };
  }

  function recentIds(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('.recent-shortcuts [data-role="activity-node-row"]')
      .map((row: AnyApi) => row.attributes("data-workspace-id"));
  }

  function treeIds(wrapper: AnyApi): string[] {
    return wrapper
      .findAll('[data-role="workspace-list"] > .workspace-card[data-workspace-id]')
      .map((card: AnyApi) => card.attributes("data-workspace-id"));
  }

  it("tree mode is unchanged: no shortcut section, canonical order preserved", () => {
    const store = useAppStore();
    store.payload = makePayload({ workspaces: workedWorkspaces(4) });
    const wrapper = mount(SidebarPanel);

    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    expect(treeIds(wrapper)).toEqual(["ws-A", "ws-B", "ws-C", "ws-D"]);
  });

  it("recent mode shows the shortcuts AND the complete tree, recent workspaces included", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { id: "ws-root", name: "Root", cwd: "/r", panels: [], icon: "R", color: "#fff", profileId: "default" },
        {
          id: "ws-child",
          name: "Child",
          cwd: "/c",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          task: { parentWorkspaceId: "ws-root" },
          lastWorkedAt: new Date(now - 5 * MINUTE).toISOString(),
        },
      ],
    });

    const wrapper = mount(SidebarPanel);

    // The shortcut, inside its cluster, under a clickable parent context row.
    expect(recentIds(wrapper)).toEqual(["ws-child"]);
    expect(wrapper.get('.recent-shortcuts [data-role="activity-context-row"]').get(".activity-row__label").text()).toBe(
      "Root",
    );
    // …and the canonical tree still holds BOTH the parent and the child.
    expect(treeIds(wrapper)).toEqual(["ws-root", "ws-child"]);
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("Recently worked · 24h (1)");
    expect(wrapper.get(".recent-shortcuts__all-title").text()).toContain("All workspaces (2)");
  });

  it("the tree keeps its manual order and depth after work and after activation", () => {
    const store = useAppStore();
    const now = Date.now();
    // ws-D is the most recently worked one, ws-A the least.
    store.payload = recentPayload({
      workspaces: BASE_WORKSPACES.map((ws, i) => ({
        ...ws,
        lastWorkedAt: new Date(now - (4 - i) * MINUTE).toISOString(),
      })),
      activeWorkspaceId: "ws-D",
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-D" }],
    });

    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toEqual(["ws-D", "ws-C", "ws-B", "ws-A"]);
    // The tree below is NOT reordered by time.
    expect(treeIds(wrapper)).toEqual(["ws-A", "ws-B", "ws-C", "ws-D"]);
  });

  it("search renders exactly one result set — the canonical tree, with no shortcuts", () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(4) });
    store.workspaceSearchQuery = "alpha";

    const wrapper = mount(SidebarPanel);

    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    expect(treeIds(wrapper)).toEqual(["ws-A"]);
    // The stored mode itself is untouched by searching.
    expect(store.activeProfile.sidebarWorkspaceViewMode).toBe("recent");
  });

  it("the star filter narrows both surfaces with the same set", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        {
          id: "ws-star",
          name: "Starred",
          cwd: "/s",
          panels: [],
          icon: "S",
          color: "#fff",
          profileId: "default",
          starred: true,
          lastWorkedAt: new Date(now - MINUTE).toISOString(),
        },
        {
          id: "ws-plain",
          name: "Plain",
          cwd: "/p",
          panels: [],
          icon: "P",
          color: "#fff",
          profileId: "default",
          lastWorkedAt: new Date(now - 2 * MINUTE).toISOString(),
        },
      ],
    });
    store.starFilterActive = true;

    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toEqual(["ws-star"]);
    expect(treeIds(wrapper)).toEqual(["ws-star"]);
  });

  it("collapsing the section hides the rows but never the tree, and the data is unchanged", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(2) });
    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toEqual(["ws-A", "ws-B"]);

    await wrapper.get(".recent-shortcuts__toggle").trigger("click");
    expect(recentIds(wrapper)).toEqual([]);
    // Header count still reports the full set, and ALL WORKSPACES is intact.
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(2)");
    expect(treeIds(wrapper)).toEqual(["ws-A", "ws-B", "ws-C", "ws-D"]);

    await wrapper.get(".recent-shortcuts__toggle").trigger("click");
    expect(recentIds(wrapper)).toEqual(["ws-A", "ws-B"]);
  });

  it("shows no 'Show more' at seven items or fewer", () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: manyWorked(7) });
    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toHaveLength(7);
    expect(wrapper.find('[data-role="recent-shortcuts-more"]').exists()).toBe(false);
  });

  it("at eight items shows seven plus 'Show 1 more', expands to all eight, and 'Show less' returns exactly seven", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: manyWorked(8) });
    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toHaveLength(7);
    expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(8)");
    const more = wrapper.get('[data-role="recent-shortcuts-more"]');
    expect(more.text()).toBe("Show 1 more");

    await more.trigger("click");
    expect(recentIds(wrapper)).toHaveLength(8);
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show less");

    await wrapper.get('[data-role="recent-shortcuts-more"]').trigger("click");
    expect(recentIds(wrapper)).toHaveLength(7);
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show 1 more");
  });

  it("a newer arrival re-slices the first seven while collapsed to the limit", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({ workspaces: manyWorked(8, now) });
    const wrapper = mount(SidebarPanel);

    expect(recentIds(wrapper)).toEqual(["ws-0", "ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"]);

    // The oldest workspace is worked in again and becomes the newest.
    const bumped = manyWorked(8, now).map((ws) =>
      ws.id === "ws-7" ? { ...ws, lastWorkedAt: new Date(now).toISOString() } : ws,
    );
    store.payload = recentPayload({ workspaces: bumped });
    await nextTick();

    expect(recentIds(wrapper)).toEqual(["ws-7", "ws-0", "ws-1", "ws-2", "ws-3", "ws-4", "ws-5"]);
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show 1 more");
  });

  it("a newer arrival shows up without re-collapsing a fully expanded list", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({ workspaces: manyWorked(8, now) });
    const wrapper = mount(SidebarPanel);
    await wrapper.get('[data-role="recent-shortcuts-more"]').trigger("click");
    expect(recentIds(wrapper)).toHaveLength(8);

    const bumped = manyWorked(9, now);
    store.payload = recentPayload({ workspaces: bumped });
    await nextTick();

    expect(recentIds(wrapper)).toHaveLength(9);
    expect(wrapper.get('[data-role="recent-shortcuts-more"]').text()).toBe("Show less");
  });

  it("the collapsed icon strip shows the tree's icons only — no duplicates", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(4) });
    const wrapper = mount(SidebarPanel);
    expect(recentIds(wrapper)).toHaveLength(4);

    store.sidebarCollapsed = true;
    await nextTick();

    expect(wrapper.find('[data-role="recent-shortcuts"]').exists()).toBe(false);
    expect(recentIds(wrapper)).toEqual([]);
    // Every workspace appears exactly once, from the canonical tree.
    const ids = wrapper
      .findAll(".workspace-card[data-workspace-id]")
      .map((c: AnyApi) => c.attributes("data-workspace-id"));
    expect(ids).toEqual(["ws-A", "ws-B", "ws-C", "ws-D"]);
  });

  it("drag-and-drop reorders the canonical tree in recent mode", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(4) });
    const reorder = vi.spyOn(store, "reorderWorkspaces").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    const cards = wrapper.findAll('[data-role="workspace-list"] > .workspace-card');
    const dataTransfer = makeDataTransfer();

    await cards[0].trigger("dragstart", { dataTransfer });
    await cards[2].trigger("dragover", { dataTransfer, clientY: 0 });
    await cards[2].trigger("drop", { dataTransfer, clientY: 0 });
    await flushPromises();

    expect(reorder).toHaveBeenCalled();
  });

  it("a recent shortcut is neither a drag source nor a drop target", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(4) });
    const reorder = vi.spyOn(store, "reorderWorkspaces").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    const row = wrapper.get('.recent-shortcuts [data-role="activity-node-row"]');
    expect(row.attributes("draggable")).toBeUndefined();

    const dataTransfer = makeDataTransfer();
    await row.trigger("dragstart", { dataTransfer });
    await row.trigger("dragover", { dataTransfer, clientY: 0 });
    await row.trigger("drop", { dataTransfer, clientY: 0 });
    await flushPromises();

    expect(reorder).not.toHaveBeenCalled();
  });

  it("the shared minute clock retires a row at the 24h boundary without a reload", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const store = useAppStore();
      store.payload = recentPayload({
        workspaces: [
          { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - 23 * 60 * MINUTE - 59 * MINUTE).toISOString() },
          { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
        ],
      });

      const wrapper = mount(SidebarPanel);
      expect(recentIds(wrapper)).toEqual(["ws-B", "ws-A"]);

      // Two minutes of wall clock: ws-A crosses 24h, nothing else changes.
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      await nextTick();

      expect(recentIds(wrapper)).toEqual(["ws-B"]);
      expect(wrapper.get(".recent-shortcuts__title").text()).toContain("(1)");
      // The canonical tree is untouched by the row dropping out.
      expect(treeIds(wrapper)).toEqual(["ws-A", "ws-B"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ten passes through different workspaces change neither membership nor order", async () => {
    const store = useAppStore();
    const now = Date.now();
    // Only ws-A and ws-B were ever worked in.
    store.payload = recentPayload({
      workspaces: [
        { ...BASE_WORKSPACES[0], lastWorkedAt: new Date(now - 2 * MINUTE).toISOString() },
        { ...BASE_WORKSPACES[1], lastWorkedAt: new Date(now - MINUTE).toISOString() },
        { ...BASE_WORKSPACES[2] },
        { ...BASE_WORKSPACES[3] },
      ],
    });
    vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    const before = { recent: recentIds(wrapper), tree: treeIds(wrapper) };
    expect(before.recent).toEqual(["ws-B", "ws-A"]);

    // Click through every workspace — including the two that were never
    // worked in — ten times over. Activation is not work, so nothing moves.
    const cards = wrapper.findAll('[data-role="workspace-list"] > .workspace-card');
    for (let pass = 0; pass < 10; pass++) {
      for (const card of cards) {
        await card.trigger("click");
      }
    }
    await flushPromises();

    expect({ recent: recentIds(wrapper), tree: treeIds(wrapper) }).toEqual(before);
  });

  it("clicking a shortcut activates the workspace through the usual chain", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(2) });
    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    await wrapper.get('.recent-shortcuts [data-role="activity-node-row"]').trigger("click");
    await flushPromises();

    expect(wrapper.emitted("activate")?.[0]).toEqual(["ws-A"]);
    expect(activate).toHaveBeenCalledWith("ws-A");
  });

  it("opens the recent workspace menu for that workspace without activating its row", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(2) });
    const activate = vi.spyOn(store, "activateWorkspace").mockResolvedValue(undefined);

    const wrapper = mount(SidebarPanel);
    await wrapper.get('.recent-shortcuts [data-role="activity-node-row"] + .activity-row__menu').trigger("click");
    await flushPromises();

    expect(activate).not.toHaveBeenCalled();
    expect(
      [...document.querySelectorAll(".context-menu .context-menu__item")].some((item) =>
        item.textContent?.includes("Edit"),
      ),
    ).toBe(true);
    expect(wrapper.find('.recent-shortcuts [data-role="activity-node-row"]').attributes("data-workspace-id")).toBe(
      "ws-A",
    );
    const editButton = [...document.querySelectorAll<HTMLButtonElement>(".context-menu .context-menu__item")].find(
      (item) => item.textContent?.includes("Edit"),
    );
    editButton?.click();
    await flushPromises();
    expect(wrapper.emitted("edit-workspace")?.[0]).toEqual(["ws-A"]);
    wrapper.unmount();
  });

  it("offers the same menu from a recent row as from the tree card (New worktree included)", async () => {
    const store = useAppStore();
    store.payload = recentPayload({ workspaces: workedWorkspaces(2) });
    vi.spyOn(store, "getGitSummary").mockImplementation((id: string) =>
      id === "ws-A" ? ({ available: true } as AnyApi) : null,
    );
    const menuItems = () =>
      [...document.querySelectorAll(".context-menu .context-menu__item")].map((el) => el.textContent?.trim());

    const wrapper = mount(SidebarPanel, { attachTo: document.body });
    await wrapper.get('.recent-shortcuts [data-role="activity-node-row"] + .activity-row__menu').trigger("click");
    await flushPromises();
    const fromRecent = menuItems();
    document.body.click();
    await flushPromises();

    await wrapper.get('[data-workspace-id="ws-A"] .workspace-card__action--menu').trigger("click");
    await flushPromises();
    const fromTree = menuItems();

    expect(fromRecent.some((t) => t?.includes("New worktree"))).toBe(true);
    expect(fromRecent).toEqual(fromTree);
    wrapper.unmount();
  });

  it("offers the menu for a real context workspace in the recent hierarchy", async () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = recentPayload({
      workspaces: [
        { id: "ws-root", name: "Root", cwd: "/root", panels: [], icon: "R", color: "#fff", profileId: "default" },
        {
          id: "ws-child",
          name: "Child",
          cwd: "/root/child",
          panels: [],
          icon: "C",
          color: "#fff",
          profileId: "default",
          quickfix: { parentWorkspaceId: "ws-root" },
          lastWorkedAt: new Date(now).toISOString(),
        },
      ],
    });
    const wrapper = mount(SidebarPanel);

    await wrapper.get('.recent-shortcuts [data-role="activity-context-row"] + .activity-row__menu').trigger("click");
    const editButton = [...document.querySelectorAll<HTMLButtonElement>(".context-menu .context-menu__item")].find(
      (item) => item.textContent?.includes("Edit"),
    );
    editButton?.click();
    await flushPromises();

    expect(wrapper.emitted("edit-workspace")?.[0]).toEqual(["ws-root"]);
    wrapper.unmount();
  });

  it("active, grid and attention state tint a row without changing membership or order", () => {
    const store = useAppStore();
    const now = Date.now();
    store.payload = {
      ...recentPayload({
        workspaces: workedWorkspaces(3, now),
        activeWorkspaceId: "ws-B",
        windowSlots: [
          {
            id: "win-test",
            profileId: "default",
            activeWorkspaceId: "ws-B",
            workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-C", null] },
          },
        ],
      }),
      attention: {
        sessions: {},
        byWorkspace: { "ws-A": { count: 2, latestAt: new Date(now).toISOString(), alerts: [{}, {}] } },
      },
    } as AnyApi;

    addWorkspaceRequests("ws-A", 2);
    const wrapper = mount(SidebarPanel);

    // Membership and order are still purely lastWorkedAt-driven.
    expect(recentIds(wrapper)).toEqual(["ws-A", "ws-B", "ws-C"]);
    const rows = wrapper.findAll('.recent-shortcuts [data-role="activity-node-row"]');
    expect(rows[0].find(".activity-row__attention-count").text()).toBe("2");
    expect(rows[1].classes()).toContain("activity-row--active");
    expect(rows[2].classes()).toContain("activity-row--in-grid");
    expect(rows[2].get(".activity-row__slot").text()).toBe("1");
  });
});
