import { describe, expect, test, vi } from "vitest";
import { reactive } from "vue";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pane, Splitpanes } from "splitpanes";
import GitBranchesTab from "./GitBranchesTab.vue";
import GitChangeTree from "./GitChangeTree.vue";
import CustomSelect from "../../common/CustomSelect.vue";
import BranchSelectPopover from "./BranchSelectPopover.vue";
import GitHistoryFilters from "./GitHistoryFilters.vue";
import {
  registerGitBranchesTabHooks,
  mobileViewport,
  mountedWrappers,
  mountTab,
  gitLoadGraph,
  historySelection,
  getHistorySelection,
  historySelections,
  historySelectionKey,
  fakeApi,
  toggleGitHistoryFavorite,
  gitCheckoutBranch,
  gitCheckoutRemoteBranch,
  gitCreateBranch,
  gitRenameBranch,
  gitDeleteBranch,
  gitDeleteRemoteBranch,
  gitCreateTag,
  gitRemoveWorktree,
  gitFetch,
  gitPush,
} from "../../../../test/helpers/GitBranchesTab-harness.js";

vi.mock("../../shared/MonacoDiffPanel.vue", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockMonacoDiffPanel(),
);
vi.mock("../../../stores/app.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockAppStore(),
);
vi.mock("../../../stores/git-ui.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockGitUiStore(),
);
vi.mock("../../../stores/notifications.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockNotificationsStore(),
);
vi.mock("../../../composables/useIsNarrow.js", async () =>
  (await import("../../../../test/helpers/GitBranchesTab-mocks.js")).mockIsNarrow(),
);

registerGitBranchesTabHooks();

const menuItems = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'));
const optionRows = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'));

async function addCompactPath(path: string) {
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Add path filter"]')!;
  input.value = path;
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flushPromises();
}

async function chooseHistoryRef(button: { trigger: (event: string) => Promise<void> }, name: string) {
  await button.trigger("click");
  const direct = menuItems().find((item) =>
    name === "All branches and tags"
      ? item.textContent?.trim() === name
      : item.textContent?.trim().endsWith("HEAD") && name === "HEAD",
  );
  if (direct) {
    direct.click();
    await flushPromises();
    return;
  }
  menuItems()
    .find((item) => item.textContent?.trim() === "Select…")!
    .click();
  await flushPromises();
  const input = document.body.querySelector<HTMLInputElement>('[aria-label="Search history references"]')!;
  input.value = name;
  input.dispatchEvent(new Event("input"));
  await flushPromises();
  const row = optionRows().find((candidate) => candidate.textContent?.trim().replace(/^[★☆]/, "") === name);
  if (!row) throw new Error(`No History range option "${name}"`);
  row.click();
  await flushPromises();
}

describe("GitBranchesTab compact history picker", () => {
  test("measures branch labels when the desktop panes mount after a mobile layout", async () => {
    const originalRangeMethod = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    let measuredLabels = 0;
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        measuredLabels++;
        return { width: 300 };
      },
    });
    let observed = false;
    class ResizeObserverMock {
      constructor(private callback: ResizeObserverCallback) {}
      observe() {
        observed = true;
        this.callback([{ contentRect: { width: 1200 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    try {
      mobileViewport.isNarrow.value = true;
      mobileViewport.isMobile.value = true;
      const picker = mount(GitBranchesTab, {
        props: {
          workspaceId: "ws-mobile-to-desktop",
          activeRootPath: "/repo",
          snapshot: { dirty: false, branch: "main" },
          gitUi: {
            branchList: { current: "main", local: [{ name: "feature/example" }], remotes: [] },
            graph: { commits: [], head: "", refs: {} },
          },
        },
      });
      mountedWrappers.push(picker);
      await flushPromises();
      expect(picker.find(".git-branches__panes").exists()).toBe(false);

      mobileViewport.isNarrow.value = false;
      mobileViewport.isMobile.value = false;
      await flushPromises();
      expect(observed).toBe(true);
      expect(measuredLabels).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
      if (originalRangeMethod) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalRangeMethod);
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  test("keeps manual pane sizes across branch updates and view switches", async () => {
    const picker = mountTab();
    const splitpanes = picker.getComponent(Splitpanes);
    const outerPaneSizes = () =>
      picker
        .findAllComponents(Pane)
        .filter((pane) => pane.element.parentElement === splitpanes.element)
        .map((pane) => pane.props("size"));
    splitpanes.vm.$emit("resize", { panes: [{ size: 22 }, { size: 48 }, { size: 30 }] });
    await flushPromises();

    await picker.setProps({
      gitUi: {
        ...(picker.props() as { gitUi: Record<string, unknown> }).gitUi,
        branchList: {
          current: "main",
          local: [{ name: "feature/a-branch-name-longer-than-before" }],
          remotes: [],
          defaultBranch: "main",
          defaultRemote: "origin",
        },
      },
    } as never);
    await flushPromises();
    expect(outerPaneSizes()).toEqual([22, 48, 30]);

    await picker.setProps({ compactHistory: true } as never);
    await flushPromises();
    const historySplitpanes = picker.getComponent(Splitpanes);
    historySplitpanes.vm.$emit("resize", { panes: [{ size: 35 }, { size: 65 }] });
    await picker.setProps({ compactHistory: false } as never);
    await flushPromises();
    expect(outerPaneSizes()).toEqual([22, 48, 30]);
  });

  test("keeps the diff pane full while pointer dragging across the combined minimum boundary", async () => {
    const picker = mountTab();
    await flushPromises();
    const panes = picker.get(".git-branches__panes");
    Object.defineProperty(panes.element, "clientWidth", { value: 1000 });
    const splitter = picker.findAll(".git-branches__panes > .splitpanes__splitter")[1];
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    try {
      await splitter.trigger("mousedown", { clientX: 0 });
      for (const clientX of [460, 459, 450, 300, 459, 460]) {
        document.dispatchEvent(new MouseEvent("mousemove", { clientX, bubbles: true }));
        frames.splice(0).forEach((callback) => callback(0));
        await flushPromises();

        const sizes = picker
          .findAll(".git-branches__panes > .splitpanes__pane")
          .map((pane) => parseFloat((pane.element as HTMLElement).style.width));
        expect(sizes).toEqual([18, 28, 54]);
      }
    } finally {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      requestFrame.mockRestore();
      await new Promise((resolve) => setTimeout(resolve, 110));
    }
  });

  test("keeps the diff pane filling the remaining width when commits and branches reach their minimum", async () => {
    const picker = mountTab();
    await flushPromises();
    const splitter = picker.findAll(".git-branches__panes > .splitpanes__splitter")[1];

    for (let step = 0; step < 8; step++) {
      await splitter.trigger("keydown", { key: "ArrowLeft" });
      await flushPromises();
    }

    const sizes = () =>
      picker
        .findAll(".git-branches__panes > .splitpanes__pane")
        .map((pane) => parseFloat((pane.element as HTMLElement).style.width));
    expect(sizes()).toEqual([18, 28, 54]);

    for (let step = 0; step < 4; step++) {
      await splitter.trigger("keydown", { key: "ArrowRight" });
    }
    expect(sizes()).toEqual([18, 48, 34]);

    for (let step = 0; step < 8; step++) {
      await splitter.trigger("keydown", { key: "ArrowLeft" });
    }
    expect(sizes()).toEqual([18, 28, 54]);
  });

  test("applies a relative path filter to the History graph query", async () => {
    vi.useFakeTimers();
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", locals: [], remotes: [], defaultBranch: "", defaultRemote: "" },
          graph: { commits: [], head: "", refs: {} },
          selectedCommit: "",
        },
        activeRootPath: "/repo",
        compactHistory: true,
      },
      attachTo: document.body,
    });
    mountedWrappers.push(picker);
    await picker.get(".git-branches__paths-button").trigger("click");
    await addCompactPath("src/app.ts");
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();

    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws1", expect.objectContaining({ paths: ["src/app.ts"] }));
    expect(document.body.textContent).toContain("src/app.ts");
    picker.unmount();
    vi.useRealTimers();
  });

  test("applies custom date bounds and the selected result limit to the History query", async () => {
    vi.useFakeTimers();
    const picker = mountTab();
    const filterRow = picker.get(".git-branches__filters");
    const selects = filterRow.findAllComponents(CustomSelect);
    const dateSelect = selects.find((select: VueWrapper) => select.classes().includes("git-branches__cselect--date"));
    expect(dateSelect).toBeTruthy();
    dateSelect!.vm.$emit("update:modelValue", "custom");
    await flushPromises();

    await picker.get('input[title="Show commits on or after this date"]').setValue("2026-02-01");
    await picker.get('input[title="Show commits on or before this date"]').setValue("2026-02-28");
    const limitSelect = selects.find((select: VueWrapper) => select.classes().includes("git-branches__cselect--limit"));
    expect(limitSelect).toBeTruthy();
    limitSelect!.vm.$emit("update:modelValue", 500);
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();

    expect(gitLoadGraph).toHaveBeenLastCalledWith(
      "ws1",
      expect.objectContaining({ sinceDate: "2026-02-01", untilDate: "2026-02-28", limit: 500 }),
    );
    picker.unmount();
    vi.useRealTimers();
  });

  test("queries the selected base range and includes base updates only when requested", async () => {
    vi.useFakeTimers();
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-compare-filter",
        snapshot: { dirty: false, branch: "topic" },
        gitUi: {
          branchList: {
            current: "topic",
            local: [{ name: "topic", isCurrent: true }],
            remotes: [],
            defaultBranch: "main",
            defaultRemote: "origin",
          },
          graph: { commits: [], head: "", refs: {} },
          selectedCommit: "",
        },
        activeRootPath: "/repo",
        compactHistory: true,
        baseBranchOptions: ["main", "develop"],
      },
    });
    mountedWrappers.push(picker);
    const comparePicker = picker.findComponent(BranchSelectPopover);
    expect(comparePicker.exists()).toBe(true);
    await picker.get(".git-branches__cselect--compare .branch-picker__button").trigger("click");
    await flushPromises();
    const mainOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((row) =>
      row.textContent?.includes("main"),
    );
    expect(mainOption).toBeTruthy();
    mainOption!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith(
      "ws-compare-filter",
      expect.objectContaining({ branch: "main..topic" }),
    );
    expect(picker.text()).toContain("main … HEAD");

    await picker.get('button[title^="Switch to walking base..."]').trigger("click");
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith(
      "ws-compare-filter",
      expect.objectContaining({ branch: "main...topic" }),
    );

    await picker.get(".git-branches__cselect--compare .branch-picker__button").trigger("click");
    await flushPromises();
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    options
      .find((row) => row.textContent?.includes("develop"))
      ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(picker.find('input[type="checkbox"]').exists()).toBe(true);
    expect((picker.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith(
      "ws-compare-filter",
      expect.objectContaining({ branch: "develop..topic" }),
    );

    await picker.get(".git-branches__cselect--compare .branch-picker__button").trigger("click");
    await flushPromises();
    const offOption = Array.from(document.body.querySelectorAll(".branch-picker__row")).find((row) =>
      row.textContent?.includes("Compare: off"),
    );
    offOption?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(picker.find('input[type="checkbox"]').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws-compare-filter", expect.objectContaining({ branch: "" }));
    picker.unmount();
    vi.useRealTimers();
  });

  test("compact History keeps the commits pane visible", async () => {
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-compact-panes",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: {
            commits: [
              {
                hash: "abc123456789",
                shortHash: "abc1234",
                parents: [],
                subject: "A commit",
                author: "Ada Example",
                relativeDate: "today",
                isoDate: "2026-10-21T00:00:00.000Z",
                refs: [],
              },
            ],
            head: "abc123456789",
            refs: {},
          },
          selectedCommit: "",
        },
        activeRootPath: "/repo",
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    const panes = picker.findAll(".git-branches__panes > .splitpanes__pane");
    expect(panes).toHaveLength(2);
    expect(panes[0].findComponent({ name: "GitTreeGraph" }).exists()).toBe(true);
    for (const graph of picker.findAllComponents({ name: "GitTreeGraph" })) {
      expect(graph.props("history")).toBe(true);
    }
    // Every component and stylesheet of the folder: the parts split out of GitBranchesTab.vue live beside it.
    const folder = resolve(process.cwd(), "src/components/workspace/git");
    const sources = readdirSync(folder).filter((name) => /\.(vue|css)$/.test(name));
    expect(sources).toContain("GitBranchesTab.vue");
    for (const name of sources) {
      expect(readFileSync(resolve(folder, name), "utf8"), name).not.toContain("splitpanes__pane:first-child");
    }
  });

  test("legacy Branches view does not use history rows", async () => {
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-legacy-rows",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: {
            commits: [
              {
                hash: "abc123456789",
                shortHash: "abc1234",
                parents: [],
                subject: "A commit",
                author: "Ada Example",
                relativeDate: "today",
                isoDate: "2026-10-21T00:00:00.000Z",
                refs: [],
              },
            ],
            head: "abc123456789",
            refs: {},
          },
          selectedCommit: "",
        },
        activeRootPath: "/repo",
        compactHistory: false,
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    const graphs = picker.findAllComponents({ name: "GitTreeGraph" });
    expect(graphs.length).toBeGreaterThan(0);
    for (const graph of graphs) expect(graph.props("history")).toBe(false);
  });

  test("sends the selected commit author as a graph filter", async () => {
    vi.useFakeTimers();
    const gitUi = reactive({
      branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
      graph: { commits: [] as Array<Record<string, unknown>>, head: "", refs: {} },
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-author-filter",
        snapshot: { dirty: false, branch: "main" },
        gitUi,
        activeRootPath: "/repo",
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    gitUi.graph.commits = [
      {
        hash: "abc123456789",
        shortHash: "abc1234",
        parents: [],
        subject: "A commit",
        author: "Ada Example",
        relativeDate: "today",
        isoDate: "2026-10-21T00:00:00.000Z",
        refs: [],
      },
    ];
    await flushPromises();
    await picker.get(".git-branches__user-button").trigger("click");
    const menuRows = () => Array.from(document.body.querySelectorAll<HTMLElement>(".git-history-menu__row"));
    menuRows()
      .find((r) => r.textContent?.includes("Select…"))!
      .click();
    await flushPromises();
    const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Search authors"]')!;
    search.value = "Ada";
    search.dispatchEvent(new Event("input"));
    await flushPromises();
    menuRows()
      .find((r) => r.textContent?.includes("Ada Example"))!
      .click();
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith(
      "ws-author-filter",
      expect.objectContaining({ author: "Ada Example" }),
    );
    picker.unmount();
    vi.useRealTimers();
  });

  test("forwards the topological ordering toggle to the graph query", async () => {
    vi.useFakeTimers();
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-topo-filter",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
        },
        activeRootPath: "/repo",
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await picker.get('button[title^="Date order"]').trigger("click");
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws-topo-filter", expect.objectContaining({ topoOrder: true }));
    picker.unmount();
    vi.useRealTimers();
  });

  test("clears an active History path filter and reloads the unfiltered graph", async () => {
    vi.useFakeTimers();
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-clear-history-filter",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
        },
        activeRootPath: "/repo",
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await picker.get(".git-branches__paths-button").trigger("click");
    await addCompactPath("src/feature.ts");
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith(
      "ws-clear-history-filter",
      expect.objectContaining({ paths: ["src/feature.ts"] }),
    );

    await picker.get('button[title="Clear the search, branch and all commit filters"]').trigger("click");
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws-clear-history-filter", expect.objectContaining({ paths: [] }));
    expect(picker.find('button[title="Clear the search, branch and all commit filters"]').exists()).toBe(false);
    picker.unmount();
    vi.useRealTimers();
  });

  test("surfaces tag read failures in History", async () => {
    const picker = mountTab({ tagsError: "Could not load tags." });
    expect(picker.get('[role="alert"]').text()).toBe("Could not load tags.");
  });

  test("preserves a selected tag when tag reads fail during branch refresh", async () => {
    Object.assign(historySelection, { ref: "v1.2.3", commitSearch: "" });
    const gitUi = reactive({
      branchList: {
        current: "main",
        local: [{ name: "main", isCurrent: true }],
        remotes: [],
        defaultBranch: "main",
        defaultRemote: "",
      },
      graph: { commits: [], head: "", refs: {} },
      tags: [],
      tagsLoading: false,
      tagsError: "Tag list unavailable.",
      branchesLoading: false,
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-tag-read-error",
        snapshot: { dirty: false, branch: "main" },
        gitUi,
        compactHistory: true,
      },
    });
    gitUi.branchList.local.push({ name: "another-branch", isCurrent: false });
    await flushPromises();
    expect(historySelection.ref).toBe("v1.2.3");
    expect(picker.get('[role="alert"]').text()).toContain("Tag list unavailable.");
  });

  test("reads History selection scoped to the active profile, workspace, and root", async () => {
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-scoped-history",
        activeRootPath: "/repo/scoped",
        profileId: "profile-scoped",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [], remotes: [], defaultBranch: "", defaultRemote: "" },
          graph: { commits: [], head: "", refs: {} },
          tags: [],
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    expect(getHistorySelection).toHaveBeenCalledWith("ws-scoped-history", "/repo/scoped", "profile-scoped");
    expect(picker.find('[aria-label="History reference"]').exists()).toBe(true);
  });

  test("keeps the History ref picker natively keyboard-focusable", async () => {
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-keyboard-history",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: { commits: [], head: "", refs: {} },
          tags: [],
        },
        compactHistory: true,
      },
      attachTo: document.body,
    });
    const select = picker.get<HTMLButtonElement>('[aria-label="History reference"]');
    expect(select.element.tabIndex).toBe(0);
    select.element.focus();
    expect(document.activeElement).toBe(select.element);
    expect(select.attributes("aria-label")).toBe("History reference");
    picker.unmount();
  });

  test("restores the visible History selection when switching roots and profiles", async () => {
    historySelections.set(historySelectionKey("ws-scope-switch", "/repo/a", "profile-a"), {
      ...historySelection,
      ref: "feature/a",
      commitSearch: "alpha",
      dateFilter: "custom",
      customSince: "2026-01-01",
      customUntil: "2026-02-01",
      pathsFilter: ["src/a.ts"],
      topoOrder: true,
      graphLimit: 1000,
      viewMode: "flat",
    });
    historySelections.set(historySelectionKey("ws-scope-switch", "/repo/b", "profile-a"), {
      ...historySelection,
      ref: "feature/b",
      commitSearch: "beta",
      dateFilter: "all",
      customSince: "",
      customUntil: "",
      pathsFilter: [],
      topoOrder: false,
      graphLimit: 300,
      viewMode: "graph",
    });
    historySelections.set(historySelectionKey("ws-scope-switch", "/repo/a", "profile-b"), {
      ...historySelection,
      ref: "release/a",
      commitSearch: "release",
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-scope-switch",
        activeRootPath: "/repo/a",
        profileId: "profile-a",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: {
            current: "main",
            local: [{ name: "main" }, { name: "feature/a" }, { name: "feature/b" }, { name: "release/a" }],
            remotes: [],
            defaultBranch: "main",
            defaultRemote: "",
          },
          graph: { commits: [], head: "", refs: {} },
          tags: [],
        },
        baseBranchOptions: ["origin/main"],
        compactHistory: true,
      },
    });
    const select = () => ({ value: picker.get('[aria-label="History reference"]').attributes("data-value") });
    expect(select().value).toBe("feature/a");
    expect(picker.findAll<HTMLInputElement>('input[type="date"]').map((input) => input.element.value)).toEqual([
      "2026-01-01",
      "2026-02-01",
    ]);
    expect(picker.get(".git-branches__paths-button").text()).toContain("Paths: 1");
    await picker.get(".git-branches__paths-button").trigger("click");
    expect(document.body.querySelector(".git-history-menu__row--static")!.textContent).toContain("src/a.ts");
    expect(picker.text()).toContain("Sort: Topo");
    expect(picker.text()).toContain("View: Flat");

    await picker.setProps({ activeRootPath: "/repo/b" } as never);
    expect(select().value).toBe("feature/b");
    expect(picker.findAll('input[type="date"]')).toHaveLength(0);
    expect(document.body.querySelector(".git-history-menu__row--static")).toBeNull();
    expect(picker.get(".git-branches__paths-button").text()).toBe("Paths");
    expect(picker.text()).toContain("Sort: Date");
    expect(picker.text()).toContain("View: Graph");
    await picker.setProps({ activeRootPath: "/repo/a", profileId: "profile-b" } as never);
    expect(select().value).toBe("release/a");
    await picker.setProps({ profileId: "profile-a" } as never);
    expect(select().value).toBe("feature/a");
    expect(picker.get<HTMLInputElement>('input[type="date"]').element.value).toBe("2026-01-01");
  });

  test("History keeps its structure while loading, the legacy view keeps the cold-start block", async () => {
    mobileViewport.isNarrow.value = false;
    const mountLoading = (compactHistory: boolean, id: string) => {
      const wrapper = mount(GitBranchesTab, {
        props: {
          workspaceId: id,
          snapshot: { dirty: false, branch: "main" },
          gitUi: { graph: { commits: [], head: "", refs: {} }, branchesLoading: true, tagsLoading: true },
          compactHistory,
        },
      });
      mountedWrappers.push(wrapper);
      return wrapper;
    };
    const history = mountLoading(true, "ws-history-loading");
    await flushPromises();
    expect(history.find(".git-branches__loading").exists()).toBe(false);
    expect(history.find(".git-branches__body").exists()).toBe(true);
    const legacy = mountLoading(false, "ws-legacy-loading");
    await flushPromises();
    expect(legacy.find(".git-branches__loading").exists()).toBe(true);
  });

  test("History toolbar has no visible captions but keeps accessible names", async () => {
    mobileViewport.isNarrow.value = false;
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-history-captions",
        snapshot: { dirty: false, branch: "main" },
        gitUi: { graph: { commits: [], head: "", refs: {} } },
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    const text = picker.get(".git-history-picker").text();
    for (const caption of ["Find reference", "History range", "Find commits"]) {
      expect(text).not.toContain(caption);
    }
    expect(picker.find('[aria-label="Search history references"]').exists()).toBe(false);
    expect(picker.find('[aria-label="History reference"]').exists()).toBe(true);
    expect(picker.find('[aria-label="Search commits"]').exists()).toBe(true);
    expect(
      picker
        .get(".git-history-picker")
        .element.firstElementChild?.querySelector("[aria-label]")
        ?.getAttribute("aria-label"),
    ).toBe("Search commits");
    await picker.get('[aria-label="History reference"]').trigger("click");
    expect(menuItems().map((item) => item.textContent?.trim())).toContain("Select…");
    menuItems()
      .find((item) => item.textContent?.trim() === "Select…")!
      .click();
    await flushPromises();
    expect(document.body.querySelector('[aria-label="Search history references"]')).not.toBeNull();
  });

  test("keeps a persisted ref selection while branch and tag reads are pending", async () => {
    Object.assign(historySelection, { ref: "origin/topic", commitSearch: "" });
    mobileViewport.isNarrow.value = false;
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-pending-ref",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [], remotes: [], defaultBranch: "", defaultRemote: "" },
          graph: { commits: [], head: "", refs: {} },
          branchesLoading: true,
          tagsLoading: true,
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    expect(historySelection.ref).toBe("origin/topic");
    expect(picker.get('[aria-label="History reference"]').attributes("data-value")).toBe("origin/topic");
  });

  test("prunes a missing ref when successful loading finishes with empty ref lists", async () => {
    Object.assign(historySelection, { ref: "gone/branch", commitSearch: "" });
    const gitUi = reactive({
      branchList: { current: "", local: [], remotes: [], defaultBranch: "", defaultRemote: "" },
      graph: { commits: [], head: "", refs: {} },
      tags: [],
      branchesLoading: true,
      tagsLoading: true,
      tagsError: "",
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-empty-ref-load",
        snapshot: { dirty: false, branch: "" },
        gitUi,
        compactHistory: true,
      },
    });
    expect(historySelection.ref).toBe("gone/branch");
    gitUi.branchesLoading = false;
    gitUi.tagsLoading = false;
    await flushPromises();
    expect(historySelection.ref).toBe("");
    expect(picker.get('[role="status"]').text()).toContain("Reference “gone/branch” is no longer available");
  });

  test("explains when a selected ref disappears after successful reads", async () => {
    Object.assign(historySelection, { ref: "origin/topic", commitSearch: "" });
    const gitUi = reactive({
      branchList: {
        current: "main",
        local: [],
        remotes: [{ name: "origin/topic" }],
        defaultBranch: "",
        defaultRemote: "",
      },
      graph: { commits: [], head: "", refs: {} },
      tags: [],
      branchesLoading: true,
      tagsLoading: true,
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-deleted-ref",
        snapshot: { dirty: false, branch: "main" },
        gitUi,
        compactHistory: true,
      },
    });
    gitUi.branchList.remotes = [];
    gitUi.branchesLoading = false;
    gitUi.tagsLoading = false;
    await flushPromises();
    expect(historySelection.ref).toBe("");
    expect(picker.get('[role="status"]').text()).toContain("Reference “origin/topic” is no longer available");
  });

  test("compact History skips the hidden branch-tree step on narrow layouts", async () => {
    mobileViewport.isNarrow.value = true;
    mobileViewport.isMobile.value = true;
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-mobile-history",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
          graph: {
            commits: [{ hash: "abc123456789", shortHash: "abc1234", message: "History entry" }],
            head: "abc123456789",
            refs: {},
          },
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    expect(picker.get('[role="tablist"]').attributes("aria-label")).toBe("History view");
    const tabs = picker.findAll('[role="tablist"] button').map((b) => b.text());
    expect(tabs).toEqual(["Commits", "Diff"]);
    expect(picker.get('[role="tablist"] button').attributes("disabled")).toBeUndefined();
    expect(picker.find(".git-branches__commits-pane").exists()).toBe(true);
    expect(picker.find(".git-branches__mobile-back").exists()).toBe(false);
    expect(picker.find(".git-branches__diff-pane--mobile").exists()).toBe(false);
    expect(picker.findComponent(GitHistoryFilters).exists()).toBe(false);
    expect(picker.find(".git-history-picker__search input").exists()).toBe(true);
    await picker.get(".git-history-picker__toggle").trigger("click");
    expect(picker.findComponent(GitHistoryFilters).exists()).toBe(true);
    await picker.get(".git-history-picker__toggle").trigger("click");
    expect(picker.findComponent(GitHistoryFilters).exists()).toBe(false);
    expect(historySelection.ref).toBe("");
    expect(picker.find(".git-history-picker__toggle-count").exists()).toBe(false);
    historySelection.ref = "main";
    await flushPromises();
    expect(picker.find(".git-history-picker__toggle-count").exists()).toBe(false);
    historySelection.ref = "topic";
    await flushPromises();
    expect(picker.get(".git-history-picker__toggle-count").text()).toBe("1");
    historySelection.ref = "";
    picker.unmount();
    mobileViewport.isNarrow.value = false;
    mobileViewport.isMobile.value = false;
  });

  describe("History diff on a phone", () => {
    const innerWidth = window.innerWidth;
    const mountHistory = async (shortWide: boolean) => {
      Object.defineProperty(window, "innerWidth", { value: shortWide ? 667 : 360, configurable: true });
      window.matchMedia = ((query: string) => ({
        matches: shortWide && query.includes("max-height"),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })) as unknown as typeof window.matchMedia;
      mobileViewport.isNarrow.value = true;
      mobileViewport.isMobile.value = true;
      fakeApi.fileCommitFiles = vi.fn().mockResolvedValue({ files: [{ path: "src/foo.ts", code: "M" }] });
      fakeApi.fileCommitDiff = vi.fn().mockResolvedValue({ original: "a", modified: "b" });
      const picker = mount(GitBranchesTab, {
        props: {
          workspaceId: "ws-phone-diff",
          activeRootPath: "/repo",
          snapshot: { dirty: false, branch: "main" },
          gitUi: {
            branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
            graph: {
              commits: [{ hash: "abc1234abc1234", shortHash: "abc1234", message: "History entry" }],
              head: "abc1234abc1234",
              refs: {},
            },
            selectedCommit: "abc1234abc1234",
          },
          compactHistory: true,
        },
        attachTo: document.body,
      });
      mountedWrappers.push(picker);
      await flushPromises();
      return picker;
    };
    const restoreViewport = () => {
      Object.defineProperty(window, "innerWidth", { value: innerWidth, configurable: true });
      mobileViewport.isNarrow.value = false;
      mobileViewport.isMobile.value = false;
      // @ts-expect-error test cleanup
      delete window.matchMedia;
    };

    test("opens a narrow diff inline, and an open file in landscape hides the commit list until the back button", async () => {
      const picker = await mountHistory(true);
      expect(picker.find(".git-branches__commits-pane").exists()).toBe(true);
      expect(picker.find(".git-branches__diff-pane--mobile").exists()).toBe(true);
      expect(picker.find(".mdp-stub").exists()).toBe(false);
      picker.findComponent(GitChangeTree).vm.$emit("select", "src/foo.ts");
      await flushPromises();
      expect(picker.find(".git-branches__commits-pane").exists()).toBe(false);
      expect(picker.find(".mdp-stub").exists()).toBe(true);
      expect(picker.findComponent({ name: "MonacoDiffPanel" }).props("initialInline")).toBe(true);
      await picker.get(".git-branches__mobile-back").trigger("click");
      expect(picker.find(".git-branches__commits-pane").exists()).toBe(true);
      expect(picker.find(".mdp-stub").exists()).toBe(false);
      restoreViewport();
    });

    test("portrait stacks the file and the diff and also starts inline", async () => {
      const picker = await mountHistory(false);
      await picker.findAll('[role="tablist"] button')[1].trigger("click");
      picker.findComponent(GitChangeTree).vm.$emit("select", "src/foo.ts");
      await flushPromises();
      expect(picker.findComponent({ name: "MonacoDiffPanel" }).props("initialInline")).toBe(true);
      restoreViewport();
    });
  });

  test("shows detached HEAD and an empty-history state in a repository without commits", async () => {
    mobileViewport.isNarrow.value = false;
    mobileViewport.isMobile.value = false;
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-empty-history",
        snapshot: { dirty: false, branch: "" },
        gitUi: {
          branchList: { current: "", local: [], remotes: [], defaultBranch: "", defaultRemote: "" },
          graph: { commits: [], head: "", refs: {} },
          tags: [],
          busyAction: "fetch",
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    await picker.get('[aria-label="History reference"]').trigger("click");
    expect(menuItems().map((item) => item.textContent?.trim())).toContain("★HEAD");
    expect(picker.findAll(".git-tree__placeholder").some((node) => node.text() === "No commits found.")).toBe(true);
    expect(picker.find('[data-testid="operation-card"]').exists()).toBe(true);
  });

  test("toggles a History favourite through the menu star and has no toolbar star button", async () => {
    mobileViewport.isNarrow.value = false;
    mobileViewport.isMobile.value = false;
    toggleGitHistoryFavorite.mockClear();
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-favorite",
        activeRootPath: "/repo",
        profileId: "p1",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: {
            current: "main",
            local: [{ name: "main", isCurrent: true }],
            remotes: [],
            defaultBranch: "",
            defaultRemote: "",
          },
          graph: { commits: [], head: "", refs: {} },
          tags: [],
        },
        compactHistory: true,
      },
    });
    mountedWrappers.push(picker);
    await flushPromises();
    expect(picker.find('[aria-label="Favorite history reference"]').exists()).toBe(false);
    expect(picker.find('[aria-label="Remove history favorite"]').exists()).toBe(false);
    await picker.get('[aria-label="History reference"]').trigger("click");
    menuItems()
      .find((item) => item.textContent?.trim().startsWith("Local"))!
      .click();
    await flushPromises();
    const row = menuItems().find((item) => item.textContent?.trim().replace(/^[★☆]/, "") === "main (working branch)")!;
    row.dispatchEvent(new MouseEvent("mouseenter"));
    await flushPromises();
    row.querySelector<HTMLElement>(".history-range-picker__star")!.click();
    await flushPromises();
    expect(toggleGitHistoryFavorite).toHaveBeenCalledWith("ws-favorite", "main", "/repo", "p1");
  });

  test("renders and filters a large History ref list", async () => {
    mobileViewport.isNarrow.value = false;
    mobileViewport.isMobile.value = false;
    const branches = Array.from({ length: 400 }, (_, index) => ({
      name: `feature/topic-${String(index).padStart(3, "0")}`,
      isCurrent: index === 0,
    }));
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-large-history",
        snapshot: { dirty: false, branch: branches[0]!.name },
        gitUi: {
          branchList: {
            current: branches[0]!.name,
            local: branches,
            remotes: [],
            defaultBranch: "",
            defaultRemote: "",
          },
          graph: { commits: [], head: "", refs: {} },
          tags: [],
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    const select = picker.get('[aria-label="History reference"]');
    await select.trigger("click");
    menuItems()
      .find((item) => item.textContent?.trim() === "Select…")!
      .click();
    await flushPromises();
    const optionTexts = () =>
      Array.from(document.body.querySelectorAll('[role="option"]')).map((option) => option.textContent || "");
    expect(optionTexts().some((text) => text.includes("feature/topic-399"))).toBe(true);
    const refSearch = document.body.querySelector<HTMLInputElement>('[aria-label="Search history references"]')!;
    refSearch.value = "feature/topic-399";
    refSearch.dispatchEvent(new Event("input"));
    await flushPromises();
    expect(optionTexts().filter((text) => text.includes("feature/topic-")).length).toBeLessThan(5);
    expect(optionTexts().some((text) => text.includes("feature/topic-399"))).toBe(true);
  });

  test("distinguishes an empty commit search from a history query error", async () => {
    const gitUi = reactive({
      branchList: { current: "main", local: [{ name: "main", isCurrent: true }], remotes: [] },
      graph: {
        commits: [{ hash: "abc123456789", shortHash: "abc1234", message: "A real commit" }],
        head: "abc123456789",
        refs: {},
      },
      graphError: "",
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-history-search-error",
        snapshot: { dirty: false, branch: "main" },
        gitUi,
        compactHistory: true,
      },
    });
    const search = picker.get('[aria-label="Search commits"]');
    await search.setValue("no such commit");
    expect(picker.text()).toContain("No commits match “no such commit”.");
    expect(picker.find(".git-branches__pane-error").exists()).toBe(false);

    gitUi.graphError = "History query failed.";
    await flushPromises();
    expect(picker.text()).not.toContain("No commits match “no such commit”.");
    expect(picker.find(".git-branches__pane-error").text()).toContain("History query failed.");
  });

  test("selecting a named reference only changes the graph query", async () => {
    vi.useFakeTimers();
    mobileViewport.isMobile.value = false;
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: {
            current: "main",
            upstream: "origin/main",
            local: [
              { name: "main", isCurrent: true },
              { name: "feature/topic", isCurrent: false },
            ],
            remotes: [{ name: "origin/main", shortName: "main", remote: "origin" }],
            defaultBranch: "main",
            defaultRemote: "origin",
          },
          graph: { commits: [], head: "", refs: {} },
          tags: [{ name: "v1.0.0" }],
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    const select = picker.get('[aria-label="History reference"]');
    await chooseHistoryRef(select, "origin/main");
    expect(historySelection.ref).toBe("origin/main");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(picker.find('[aria-label="Search history references"]').exists()).toBe(false);
    expect(picker.find('[aria-label="History reference"]').element).toBe(select.element);
    expect(gitLoadGraph).toHaveBeenCalledWith("ws1", expect.objectContaining({ branch: "origin/main" }));
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(gitCheckoutRemoteBranch).not.toHaveBeenCalled();
    expect(gitCreateBranch).not.toHaveBeenCalled();
    expect(gitRenameBranch).not.toHaveBeenCalled();
    expect(gitDeleteBranch).not.toHaveBeenCalled();
    expect(gitDeleteRemoteBranch).not.toHaveBeenCalled();
    expect(gitCreateTag).not.toHaveBeenCalled();
    expect(gitRemoveWorktree).not.toHaveBeenCalled();
    expect(gitFetch).not.toHaveBeenCalled();
    expect(gitPush).not.toHaveBeenCalled();
    picker.unmount();
    vi.useRealTimers();
  });

  test("restores the selected History reference after the History pane remounts", async () => {
    vi.useFakeTimers();
    mobileViewport.isMobile.value = false;
    const props = {
      workspaceId: "ws-history-remount",
      snapshot: { dirty: false, branch: "main" },
      gitUi: {
        branchList: {
          current: "main",
          local: [{ name: "main", isCurrent: true }],
          remotes: [{ name: "origin/release", shortName: "release", remote: "origin" }],
          defaultBranch: "main",
          defaultRemote: "origin",
        },
        graph: { commits: [], head: "", refs: {} },
        tags: [],
      },
      compactHistory: true,
    };
    const first = mount(GitBranchesTab, { props });
    mountedWrappers.push(first);
    await flushPromises();
    await chooseHistoryRef(first.get('[aria-label="History reference"]'), "origin/release");
    expect(historySelection.ref).toBe("origin/release");
    first.unmount();

    const second = mount(GitBranchesTab, { props });
    mountedWrappers.push(second);
    await flushPromises();
    expect(second.get('[aria-label="History reference"]').attributes("data-value")).toBe("origin/release");
    second.unmount();
    vi.useRealTimers();
  });

  test("HEAD and all references issue distinct graph queries", async () => {
    vi.useFakeTimers();
    mobileViewport.isMobile.value = false;
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-head-scope",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: {
            current: "main",
            local: [{ name: "main", isCurrent: true }],
            remotes: [],
            defaultBranch: "main",
            defaultRemote: "",
          },
          graph: { commits: [], head: "", refs: {} },
        },
        compactHistory: true,
      },
    });
    await flushPromises();
    const select = picker.get('[aria-label="History reference"]');

    await chooseHistoryRef(select, "HEAD");
    await flushPromises();
    expect(historySelection.ref).toBe("HEAD");
    expect(picker.get('[aria-label="History reference"]').text()).toContain("Branch: HEAD");
    await vi.advanceTimersByTimeAsync(300);
    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws-head-scope", expect.objectContaining({ branch: "HEAD" }));

    await chooseHistoryRef(select, "All branches and tags");
    await flushPromises();
    expect(historySelection.ref).toBe("");
    await vi.advanceTimersByTimeAsync(300);
    expect(gitLoadGraph).toHaveBeenLastCalledWith("ws-head-scope", expect.objectContaining({ branch: "" }));

    picker.unmount();
    vi.useRealTimers();
  });

  test("reloads the selected history query when the root changes but its ref is the same", async () => {
    vi.useFakeTimers();
    historySelections.set(historySelectionKey("ws-root-history", "/repo-b", "default"), {
      ...historySelection,
      ref: "topic-b",
      commitSearch: "",
    });
    const picker = mount(GitBranchesTab, {
      props: {
        workspaceId: "ws-root-history",
        snapshot: { dirty: false, branch: "main" },
        gitUi: {
          branchList: {
            current: "main",
            local: [
              { name: "main", isCurrent: true },
              { name: "topic-b", isCurrent: false },
            ],
            remotes: [],
            defaultBranch: "main",
            defaultRemote: "",
          },
          graph: { commits: [], head: "", refs: {} },
        },
        activeRootPath: "/repo-a",
        compactHistory: true,
      },
    });
    await flushPromises();
    gitLoadGraph.mockClear();

    await picker.setProps({ activeRootPath: "/repo-b" } as never);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);

    expect(gitLoadGraph).toHaveBeenCalledWith("ws-root-history", expect.objectContaining({ branch: "topic-b" }));
    picker.unmount();
    vi.useRealTimers();
  });
});
