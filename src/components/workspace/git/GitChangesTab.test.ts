import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { reactive, ref, type ComponentPublicInstance } from "vue";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";

const { ensureFilesTab, openPathInFilesTab } = vi.hoisted(() => ({
  ensureFilesTab: vi.fn(),
  openPathInFilesTab: vi.fn().mockResolvedValue("opened"),
}));
vi.mock("../../../app/ensure-files-tab.js", () => ({ ensureFilesTab }));
vi.mock("../../../app/open-in-files-tab.js", () => ({ openPathInFilesTab }));

const { monacoPayloads } = vi.hoisted(() => ({ monacoPayloads: vi.fn() }));

vi.mock("../../shared/MonacoDiffPanel.vue", async () => {
  const { defineComponent, h, watch } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "MonacoDiffPanel",
      props: ["payload"],
      setup(props) {
        watch(
          () => props.payload,
          (payload) => monacoPayloads(payload),
          { immediate: true, deep: true },
        );
        return () => h("div", { class: "monaco-test-panel" });
      },
    }),
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fakeApi: Record<string, any> = {};
let jiraWorkItems: Array<{ ref: { provider: "jira"; connectionId: string; issueId: string; issueKey: string } }> = [];
const refreshGit = vi.fn(async () => {});
const gitClearSelectedDiff = vi.fn();
const gitSelectDiff = vi.fn();
const openConflictDialog = vi.fn();
const gitSwitchTab = vi.fn();
const gitCommitAll = vi.fn(async () => true);
const gitCommitStaged = vi.fn(async () => true);
const gitStageFile = vi.fn(async () => true);
const gitUnstageFile = vi.fn(async () => true);
const classicMessages = new Map<string, string>();
const classicPaths = new Map<string, string[]>();
const stagedMessages = new Map<string, string>();
const classicStateRevision = ref(0);
const showError = vi.fn();
const pushEphemeralToast = vi.fn();
let observedWidth = 390;

class ResizeObserverMock {
  constructor(private callback: ResizeObserverCallback) {}
  observe() {
    this.callback(
      [{ contentRect: { width: observedWidth } } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  disconnect() {}
  unobserve() {}
}

vi.mock("../../../stores/app.js", () => ({
  useAppStore: () => ({
    getApi: () => fakeApi,
    myActiveProfileId: "default",
    payload: { appState: { workspaces: [{ id: "ws1", profileId: "default", workItems: jiraWorkItems }] } },
  }),
}));
vi.mock("../../../stores/git-ui.js", () => ({
  useGitUiStore: () => ({
    refreshGit,
    gitClearSelectedDiff,
    gitSelectDiff,
    openConflictDialog,
    gitSwitchTab,
    gitCreateBranch: vi.fn(),
    gitCommitAll,
    gitCommitStaged,
    gitStageFile,
    gitUnstageFile,
    getClassicCommitMessage: (workspaceId: string, rootPath: string) => {
      classicStateRevision.value;
      return classicMessages.get(`${workspaceId}:${rootPath}`) || "";
    },
    setClassicCommitMessage: (workspaceId: string, rootPath: string, message: string) => (
      classicMessages.set(`${workspaceId}:${rootPath}`, message),
      classicStateRevision.value++
    ),
    getClassicSelectedPaths: (workspaceId: string, rootPath: string) => {
      classicStateRevision.value;
      return classicPaths.get(`${workspaceId}:${rootPath}`) || [];
    },
    setClassicSelectedPaths: (workspaceId: string, rootPath: string, paths: string[]) => (
      classicPaths.set(`${workspaceId}:${rootPath}`, paths),
      classicStateRevision.value++
    ),
    getStagedCommitMessage: (workspaceId: string, rootPath: string) => {
      classicStateRevision.value;
      return stagedMessages.get(`${workspaceId}:${rootPath}`) || "";
    },
    setStagedCommitMessage: (workspaceId: string, rootPath: string, message: string) => (
      stagedMessages.set(`${workspaceId}:${rootPath}`, message),
      classicStateRevision.value++
    ),
  }),
}));
vi.mock("../../../stores/git-stash.js", () => ({
  useGitStashStore: () => ({
    get: () => ({ busyAction: "", includeUntrackedNext: false }),
    setIncludeUntrackedNext: vi.fn(),
    createStash: vi.fn(async () => ({ ok: true, needsInitialCommit: false })),
  }),
}));
vi.mock("../../../stores/notifications.js", () => ({
  useNotificationStore: () => ({ showError, pushEphemeralToast }),
}));
vi.mock("../../../composables/useIsNarrow.js", () => ({
  useIsNarrow: () => ({ isNarrow: ref(false), isMobile: ref(false) }),
}));

import GitChangesTab from "./GitChangesTab.vue";
import GitChangeTree from "./GitChangeTree.vue";

type GitChangesTabTestProps = {
  workspaceId: string;
  snapshot: Record<string, unknown>;
  gitUi: Record<string, unknown>;
  operation: Record<string, unknown>;
  activeRootPath?: string;
};
type GitChangesTabTestWrapper = VueWrapper<
  InstanceType<typeof GitChangesTab>,
  ComponentPublicInstance<GitChangesTabTestProps>
>;

const mountedWrappers: GitChangesTabTestWrapper[] = [];

function mountTab(overrides: Record<string, unknown> = {}): GitChangesTabTestWrapper {
  const wrapper = mount(GitChangesTab, {
    props: {
      workspaceId: "ws1",
      snapshot: {
        dirty: false,
        staged: [],
        unstaged: [
          { path: "a.txt", code: "M", scope: "unstaged" },
          { path: "b.txt", code: "M", scope: "unstaged" },
        ],
        untracked: [],
        diffStat: null,
      },
      gitUi: {},
      operation: { inProgress: false, conflicts: [] },
      activeRootPath: "/repo",
      ...overrides,
    },
    attachTo: document.body,
  }) as unknown as GitChangesTabTestWrapper;
  mountedWrappers.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  observedWidth = 390;
  jiraWorkItems = [];
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  setActivePinia(createPinia());
  for (const k of Object.keys(fakeApi)) delete fakeApi[k];
  fakeApi.fileDelete = vi.fn(async () => ({ ok: true }));
  fakeApi.fileGitIgnore = vi.fn(async () => ({ ok: true }));
  refreshGit.mockClear();
  gitClearSelectedDiff.mockClear();
  gitSelectDiff.mockReset();
  openConflictDialog.mockReset();
  gitSwitchTab.mockReset();
  gitCommitAll.mockReset();
  gitCommitAll.mockResolvedValue(true);
  gitCommitStaged.mockReset();
  gitCommitStaged.mockResolvedValue(true);
  gitStageFile.mockReset();
  gitUnstageFile.mockReset();
  showError.mockClear();
  classicMessages.clear();
  classicPaths.clear();
  stagedMessages.clear();
  classicStateRevision.value++;
  monacoPayloads.mockReset();
  document.body.innerHTML = "";
});

// Unmount after every test to stop the component's document click/keydown
// listeners from firing (and touching a torn-down mock) in later tests.
afterEach(async () => {
  for (const w of mountedWrappers) w.unmount();
  mountedWrappers.length = 0;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  await flushPromises();
});

describe("GitChangesTab", () => {
  test("keeps the diff statistics visible beside the file list", async () => {
    observedWidth = 900;
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [],
        untracked: [],
        diffStat: { files: 2, insertions: 12, deletions: 4 },
      },
    });
    await flushPromises();
    expect(wrapper.find(".git-stat-row").exists()).toBe(true);
    expect(wrapper.text()).toContain("12");
    expect(wrapper.text()).toContain("4");
  });

  test("adds a user-triggered commit prefix from the single linked Jira issue", async () => {
    observedWidth = 1200;
    jiraWorkItems = [{ ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" } }];
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "a.txt", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("ENG-1:");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add prefix")!
      .trigger("click");
    expect((wrapper.find('input[name="commit-message"]').element as HTMLInputElement).value).toBe("ENG-1: ");
  });

  test("retains the staged commit message when the backend rejects the commit", async () => {
    observedWidth = 900;
    gitCommitStaged.mockResolvedValue(false);
    const wrapper = mountTab({
      newView: true,
      snapshot: {
        dirty: true,
        staged: [{ path: "ready.txt", code: "M", scope: "staged" }],
        unstaged: [],
        untracked: [],
      },
    });
    await flushPromises();

    const message = wrapper.get('input[name="commit-staged-message"]');
    await message.setValue("keep this staged draft");
    await wrapper.get(".git-commit-form button").trigger("click");
    await flushPromises();

    expect(gitCommitStaged).toHaveBeenCalledWith("ws1", "keep this staged draft");
    expect((message.element as HTMLInputElement).value).toBe("keep this staged draft");
    expect(stagedMessages.get("ws1:/repo")).toBe("keep this staged draft");
  });

  test("keeps the shared operation status visible while Changes is active", async () => {
    const pane = mountTab({ gitUi: { busyAction: "fetch", busyPhase: "Fetching…" } });
    await flushPromises();
    expect(pane.get('[data-testid="operation-card"]').text()).toContain("Fetching…");
  });

  test("keeps the classic commit draft when the Changes view remounts", async () => {
    observedWidth = 800;
    const first = mountTab({ snapshot: { dirty: true, unstaged: [{ path: "a.txt", code: "M", scope: "unstaged" }] } });
    await flushPromises();
    const message = first.find('input[name="commit-message"]');
    await message.setValue("keep this draft");
    first.findComponent(GitChangeTree).vm.$emit("toggle-select", "a.txt");
    expect(classicMessages.get("ws1:/repo")).toBe("keep this draft");
    expect(classicPaths.get("ws1:/repo")).toEqual(["a.txt"]);
    first.unmount();

    const second = mountTab({ snapshot: { dirty: true, unstaged: [{ path: "a.txt", code: "M", scope: "unstaged" }] } });
    await flushPromises();
    expect((second.find('input[name="commit-message"]').element as HTMLInputElement).value).toBe("keep this draft");
    expect((second.findComponent(GitChangeTree).props() as Record<string, unknown>).selectedSet).toEqual(
      new Set(["a.txt"]),
    );
  });

  test("scopes classic commit text and selected paths by repository root", async () => {
    observedWidth = 800;
    const files = [{ path: "a.txt", code: "M", scope: "unstaged" }];
    const first = mountTab({ activeRootPath: "/repo/a", snapshot: { dirty: true, unstaged: files } });
    await flushPromises();
    await first.get('input[name="commit-message"]').setValue("repo A draft");
    first.findComponent(GitChangeTree).vm.$emit("toggle-select", "a.txt");
    first.unmount();

    const otherRoot = mountTab({ activeRootPath: "/repo/b", snapshot: { dirty: true, unstaged: files } });
    await flushPromises();
    expect((otherRoot.get('input[name="commit-message"]').element as HTMLInputElement).value).toBe("");
    expect((otherRoot.findComponent(GitChangeTree).props() as Record<string, unknown>).selectedSet).toEqual(new Set());
    otherRoot.unmount();

    const restored = mountTab({ activeRootPath: "/repo/a", snapshot: { dirty: true, unstaged: files } });
    await flushPromises();
    expect((restored.get('input[name="commit-message"]').element as HTMLInputElement).value).toBe("repo A draft");
    expect((restored.findComponent(GitChangeTree).props() as Record<string, unknown>).selectedSet).toEqual(
      new Set(["a.txt"]),
    );
  });

  test("shows staging controls and layer label in the narrow new-view diff", async () => {
    fakeApi.gitDiffPreview = vi.fn(async () => ({
      ok: true,
      diffHeader: "diff --git a/a.txt b/a.txt\n",
      diff: "@@ -1 +1 @@\n-old\n+new\n",
      diffToken: "a".repeat(64),
    }));
    const wrapper = mountTab({
      newView: true,
      gitUi: { selectedDiff: { path: "a.txt", scope: "unstaged" } },
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "a.txt", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();
    expect(wrapper.find(".git-changes__mobile-staging").text()).toContain("Index → Working tree");
    expect(wrapper.find(".git-changes__mobile-staging").text()).toContain("Stage file");
    expect(wrapper.find(".git-changes__mobile-staging").text()).toContain("Stage hunk 1");
    expect(wrapper.find(".git-changes__mobile-staging").text()).toContain("Commit staged");
  });

  test("opens a file diff from the mobile list and returns to the list", async () => {
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        branch: "main",
        staged: [],
        unstaged: [{ path: "src/a.ts", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();

    expect(wrapper.attributes("data-mode")).toBe("list");
    wrapper.findComponent(GitChangeTree).vm.$emit("select", "src/a.ts", "unstaged");
    await wrapper.setProps({ gitUi: { selectedDiff: { path: "src/a.ts", scope: "unstaged" } } });
    await flushPromises();
    expect(gitSelectDiff).toHaveBeenCalledWith("ws1", "src/a.ts", "unstaged");
    expect(wrapper.attributes("data-mode")).toBe("diff");

    await wrapper.get(".git-changes__mobile-head button").trigger("click");
    expect(wrapper.attributes("data-mode")).toBe("list");
  });

  test("branch header opens the Branches tab", async () => {
    const wrapper = mountTab({ snapshot: { dirty: false, branch: "main", staged: [], unstaged: [], untracked: [] } });
    await flushPromises();

    await wrapper.get(".git-changes__mobile-branch").trigger("click");
    expect(gitSwitchTab).toHaveBeenCalledWith("ws1", "branches");
    expect(gitCommitAll).not.toHaveBeenCalled();
  });

  test("preserves backend diff contents when no unified patch is returned", async () => {
    fakeApi.gitDiffPreview = vi.fn(async () => ({
      ok: true,
      leftContent: "// before: file.ts\nexport const value = 'old';\n",
      rightContent: "// after: file.ts\nexport const value = 'new';\n",
      leftLabel: "HEAD",
      rightLabel: "Working tree",
    }));
    mountTab({
      gitUi: { selectedDiff: { path: "file.ts", scope: "unstaged" } },
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "file.ts", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();

    expect(
      monacoPayloads.mock.calls.some(
        ([payload]) => payload?.leftContent.includes("before:") && payload?.rightContent.includes("after:"),
      ),
    ).toBe(true);
  });

  test("replaces actual NUL-byte diff content with the binary notice before rendering Monaco", async () => {
    fakeApi.gitDiffPreview = vi.fn(async () => ({
      diff: "",
      ok: true,
      leftContent: "source\0binary-data",
      rightContent: "changed\0binary-data",
      leftLabel: "HEAD",
      rightLabel: "Working tree",
    }));
    mountTab({
      gitUi: { selectedDiff: { path: "image.bin", scope: "unstaged" } },
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "image.bin", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();

    expect(fakeApi.gitDiffPreview).toHaveBeenCalledWith({
      workspaceId: "ws1",
      rootPath: "/repo",
      path: "image.bin",
      scope: "unstaged",
    });
    expect(
      monacoPayloads.mock.calls.some(
        ([payload]) =>
          payload?.ok === false &&
          payload.leftContent === "" &&
          payload.rightContent === "" &&
          payload.leftError === "Binary file; text diff is unavailable.",
      ),
    ).toBe(true);
    expect(monacoPayloads.mock.calls.flat().some((payload) => JSON.stringify(payload).includes("\u0000"))).toBe(false);
  });

  test("next file navigation skips a duplicate staged/unstaged path", async () => {
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [{ path: "same.ts", code: "M" }],
        unstaged: [
          { path: "same.ts", code: "M" },
          { path: "next.ts", code: "M" },
        ],
        untracked: [],
        diffStat: null,
      },
      gitUi: {},
    });
    await flushPromises();
    await wrapper.setProps({ gitUi: { selectedDiff: { path: "same.ts", scope: "staged" } } });
    await flushPromises();

    await wrapper.get('[aria-label="Next file"]').trigger("click");
    expect(gitSelectDiff).toHaveBeenLastCalledWith("ws1", "next.ts", "unstaged");
  });

  test("shows the whole file when the preview carries both sides, not only the first hunk", async () => {
    observedWidth = 900;
    fakeApi.gitDiffPreview = vi.fn(async () => ({
      ok: true,
      diff: "@@ -1 +1 @@\n-a\n+A\n@@ -40 +40,2 @@\n z\n+appended\n",
      leftContent: "a\n…\nz\n",
      rightContent: "A\n…\nz\nappended\n",
    }));
    mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "long.txt", code: "M" }],
        untracked: [],
        diffStat: null,
      },
      gitUi: { selectedDiff: { path: "long.txt", scope: "unstaged" } },
    });
    await flushPromises();

    expect(monacoPayloads).toHaveBeenLastCalledWith(
      expect.objectContaining({ leftContent: "a\n…\nz\n", rightContent: "A\n…\nz\nappended\n" }),
    );
  });

  test("reloads the selected diff on Refresh even though the selection did not change", async () => {
    observedWidth = 900;
    fakeApi.gitDiffPreview = vi.fn(async () => ({ ok: true, diff: "", leftContent: "", rightContent: "" }));
    // The store hands the tab one long-lived reactive gitUi object.
    const gitUi = reactive<Record<string, unknown>>({ selectedDiff: { path: "a.txt", scope: "unstaged" } });
    mountTab({ gitUi });
    await flushPromises();
    expect(fakeApi.gitDiffPreview).toHaveBeenCalledTimes(1);

    gitUi.historyRefreshToken = 1;
    await flushPromises();
    expect(fakeApi.gitDiffPreview).toHaveBeenCalledTimes(2);
  });

  test("filters desktop files by path and extension and steps through matching diffs", async () => {
    observedWidth = 900;
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [{ path: "backend/app.ts", code: "M" }],
        unstaged: [{ path: "backend/index.vue", code: "M" }],
        untracked: [{ path: "ui/App.vue", code: "??" }],
      },
      gitUi: { selectedDiff: { path: "backend/app.ts", scope: "staged" } },
    });
    await flushPromises();
    const list = wrapper.get(".git-section__files--split");
    const names = () => list.findAll(".gct-node__name").map((row) => row.text());
    const filter = list.get<HTMLInputElement>('input[type="search"]');
    await filter.setValue("BACKEND/");
    expect(names()).toContain("app.ts");
    expect(names()).not.toContain("App.vue");
    await filter.setValue(".vue");
    expect(names()).not.toContain("app.ts");
    expect(names()).toContain("App.vue");
    await filter.setValue("app.");
    await wrapper.get('[aria-label="Next file"]').trigger("click");
    expect(gitSelectDiff).toHaveBeenLastCalledWith("ws1", "ui/App.vue", "untracked");
    await filter.setValue("missing");
    expect(names()).toHaveLength(0);
    expect(list.text()).toContain("No files match the filters.");
    await filter.trigger("keydown", { key: "Escape" });
    expect(names()).toContain("index.vue");
    expect(filter.element.value).toBe("");
    await filter.setValue("ui/");
    await wrapper.setProps({ activeRootPath: "/another" });
    expect(filter.element.value).toBe("");
  });

  test("counts a checked path once even when both staged and unstaged entries are filtered out", async () => {
    observedWidth = 900;
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [{ path: "lib/a.ts", code: "M" }],
        unstaged: [
          { path: "lib/a.ts", code: "M" },
          { path: "lib/b.ts", code: "M" },
        ],
        untracked: [],
      },
    });
    await flushPromises();
    const list = wrapper.get(".git-section__files--split");
    const filter = list.get('input[type="search"]');
    for (const path of ["lib/a.ts", "lib/b.ts"]) {
      await list.get(`[aria-label="Select ${path} for commit and stash"]`).setValue(true);
    }
    await filter.setValue("b.ts");
    expect(list.get(".git-changes__hidden-selection").text()).toBe("2 selected · 1 hidden by filter");
    await filter.setValue("missing");
    expect(list.get(".git-changes__hidden-selection").text()).toBe("2 selected · 2 hidden by filter");
    await filter.setValue("");
    expect(list.find(".git-changes__hidden-selection").exists()).toBe(false);
  });

  test("intersects mobile scope and path filters without changing the commit selection", async () => {
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [{ path: "lib/a.ts", code: "M" }],
        unstaged: [
          { path: "lib/b.ts", code: "M" },
          { path: "config.json", code: "M" },
        ],
        untracked: [],
      },
    });
    await flushPromises();
    const list = wrapper.get(".git-changes__mobile-list");
    const filters = wrapper.findAll(".git-changes__filters button");
    await list.get('[aria-label="Select lib/a.ts for commit and stash"]').setValue(true);
    await list.get('input[type="search"]').setValue("lib/");
    await filters.find((btn) => btn.text().startsWith("Unstaged"))!.trigger("click");
    expect(list.findAll(".gct-node__name").map((row) => row.text())).toEqual(["b.ts"]);
    expect(wrapper.get(".git-changes__mobile-dock").text()).toContain("1 selected · 1 hidden by filter");
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    expect(wrapper.get(".git-changes__commit-screen").text()).toContain("1 selected · 1 hidden by filter");
    await wrapper.get(".git-changes__commit-screen textarea").setValue("selected only");
    await wrapper.findAll(".git-changes__mobile-dock .button").at(-1)!.trigger("click");
    await flushPromises();
    expect(gitCommitAll).toHaveBeenCalledWith("ws1", "selected only", ["lib/a.ts"], undefined);
  });

  test("desktop previous/next steps through files in tree order and wraps", async () => {
    observedWidth = 900;
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [{ path: "z.ts", code: "M" }],
        unstaged: [{ path: "src/b.ts", code: "M" }],
        untracked: [{ path: "src/a.ts", code: "??" }],
        diffStat: null,
      },
      gitUi: { selectedDiff: { path: "src/a.ts", scope: "untracked" } },
    });
    await flushPromises();

    await wrapper.get('[aria-label="Next file"]').trigger("click");
    expect(gitSelectDiff).toHaveBeenLastCalledWith("ws1", "src/b.ts", "unstaged");

    await wrapper.setProps({ gitUi: { selectedDiff: { path: "z.ts", scope: "staged" } } });
    await wrapper.get('[aria-label="Next file"]').trigger("click");
    expect(gitSelectDiff).toHaveBeenLastCalledWith("ws1", "src/a.ts", "untracked");

    await wrapper.get('[aria-label="Previous file"]').trigger("click");
    expect(gitSelectDiff).toHaveBeenLastCalledWith("ws1", "src/b.ts", "unstaged");
  });

  test("opens conflicted files in Conflict Center instead of selecting a diff", async () => {
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "conflict.txt", code: "UU", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
      operation: { inProgress: false, conflicts: ["conflict.txt"] },
    });
    await flushPromises();

    wrapper.findComponent(GitChangeTree).vm.$emit("select", "conflict.txt", "unstaged");
    expect(openConflictDialog).toHaveBeenCalledWith("ws1", "/repo");
    expect(gitSwitchTab).toHaveBeenCalledWith("ws1", "conflicts");
    expect(gitSelectDiff).not.toHaveBeenCalled();
  });

  test("the tab takes no review, read-only or writable input, and commits whatever the checkout holds", async () => {
    const declared = Object.keys((GitChangesTab as unknown as { props?: Record<string, unknown> }).props || {});
    expect(declared.filter((name) => /review|read-?only|writable|locked/i.test(name))).toEqual([]);

    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "review.txt", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();
    wrapper.findComponent(GitChangeTree).vm.$emit("toggle-select", "review.txt");
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    await wrapper.get(".git-changes__commit-screen textarea").setValue("address review");
    await wrapper.findAll(".git-changes__mobile-dock .button").at(-1)!.trigger("click");
    await flushPromises();

    expect(gitCommitAll).toHaveBeenCalledWith("ws1", "address review", ["review.txt"], undefined);
  });

  test("commits a selected rename once with its old path, even when the path has two scopes", async () => {
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [{ path: "new-name.ts", previousPath: "old-name.ts", code: "R", stagedStatus: "R" }],
        unstaged: [{ path: "new-name.ts", previousPath: "old-name.ts", code: "M", unstagedStatus: "M" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();
    wrapper.findComponent(GitChangeTree).vm.$emit("toggle-select", "new-name.ts");
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    await wrapper.get(".git-changes__commit-screen textarea").setValue("rename module");
    await wrapper.findAll(".git-changes__mobile-dock .button").at(-1)!.trigger("click");
    await flushPromises();

    expect(gitCommitAll).toHaveBeenCalledWith("ws1", "rename module", ["new-name.ts"], ["old-name.ts"]);
  });

  test("keeps mobile commit text and screen after a failed result, then clears on success", async () => {
    let resolveCommit: (() => void) | undefined;
    gitCommitAll.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCommit = () => resolve(false);
        }),
    );
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "a.txt", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
      gitUi: { lastResult: { ok: false } },
    });
    await flushPromises();
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    await wrapper.get(".git-changes__commit-screen textarea").setValue("keep this message");
    await wrapper.findAll(".git-changes__mobile-dock .button").at(-1)!.trigger("click");
    resolveCommit?.();
    await flushPromises();

    expect(wrapper.attributes("data-mode")).toBe("commit");
    expect((wrapper.get(".git-changes__commit-screen textarea").element as HTMLTextAreaElement).value).toBe(
      "keep this message",
    );

    await wrapper.setProps({ gitUi: { lastResult: { ok: true } } });
    gitCommitAll.mockResolvedValueOnce(true);
    await wrapper.findAll(".git-changes__mobile-dock .button").at(-1)!.trigger("click");
    await flushPromises();
    expect(wrapper.attributes("data-mode")).toBe("list");
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    expect((wrapper.get(".git-changes__commit-screen textarea").element as HTMLTextAreaElement).value).toBe("");
  });

  test("clears path selection and commit draft when the active root changes", async () => {
    const wrapper = mountTab({
      snapshot: {
        dirty: true,
        staged: [],
        unstaged: [{ path: "a.txt", code: "M", scope: "unstaged" }],
        untracked: [],
        diffStat: null,
      },
    });
    await flushPromises();
    wrapper.findComponent(GitChangeTree).vm.$emit("toggle-select", "a.txt");
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    await wrapper.get(".git-changes__commit-screen textarea").setValue("draft");

    await wrapper.setProps({ activeRootPath: "/other-repo" });
    await flushPromises();
    expect(wrapper.attributes("data-mode")).toBe("list");
    expect(wrapper.text()).not.toContain("1 selected");
    await wrapper.get(".git-changes__mobile-dock .button").trigger("click");
    expect((wrapper.get(".git-changes__commit-screen textarea").element as HTMLTextAreaElement).value).toBe("");
  });

  describe("confirmDelete — batch delete", () => {
    test("one failing delete does not abort the rest of the batch, and fires a single error notification", async () => {
      const wrapper = mountTab();
      await flushPromises();

      // Select both files, then right-click one of them — since it's part of
      // a multi-selection, the context menu targets the whole batch.
      const tree = wrapper.findComponent(GitChangeTree);
      tree.vm.$emit("toggle-select", "a.txt");
      tree.vm.$emit("toggle-select", "b.txt");
      await flushPromises();
      tree.vm.$emit("context-menu", { path: "a.txt", name: "a.txt", kind: "file", x: 10, y: 10 });
      await flushPromises();

      // a.txt is locked/permission-denied; b.txt should still go through.
      fakeApi.fileDelete = vi.fn(async ({ relativePath }: { relativePath: string }) => {
        if (relativePath === "a.txt") throw new Error("EBUSY: resource locked");
        return { ok: true };
      });

      const deleteMenuBtn = document.body.querySelector(".context-menu__item--danger") as HTMLButtonElement;
      expect(deleteMenuBtn).toBeTruthy();
      deleteMenuBtn.click();
      await flushPromises();

      const confirmBtn = document.body.querySelector(
        ".fm-dialog__actions .button:not(.button--ghost)",
      ) as HTMLButtonElement;
      expect(confirmBtn).toBeTruthy();
      confirmBtn.click();
      await flushPromises();

      // Both deletes were attempted — the failing one didn't abort the loop.
      expect(fakeApi.fileDelete).toHaveBeenCalledWith({ rootPath: "/repo", relativePath: "a.txt" });
      expect(fakeApi.fileDelete).toHaveBeenCalledWith({ rootPath: "/repo", relativePath: "b.txt" });

      // One aggregate error notification, not one per failed file.
      expect(showError).toHaveBeenCalledTimes(1);
      expect(showError.mock.calls[0][0]).toBe("Some files could not be deleted");
      expect(showError.mock.calls[0][1]).toContain("1 of 2");

      // The batch still refreshes afterward.
      expect(refreshGit).toHaveBeenCalledWith("ws1");
    });

    test("all deletes succeeding does not fire an error notification", async () => {
      const wrapper = mountTab();
      await flushPromises();

      const tree = wrapper.findComponent(GitChangeTree);
      tree.vm.$emit("toggle-select", "a.txt");
      tree.vm.$emit("toggle-select", "b.txt");
      await flushPromises();
      tree.vm.$emit("context-menu", { path: "a.txt", name: "a.txt", kind: "file", x: 10, y: 10 });
      await flushPromises();

      const deleteMenuBtn = document.body.querySelector(".context-menu__item--danger") as HTMLButtonElement;
      deleteMenuBtn.click();
      await flushPromises();
      const confirmBtn = document.body.querySelector(
        ".fm-dialog__actions .button:not(.button--ghost)",
      ) as HTMLButtonElement;
      confirmBtn.click();
      await flushPromises();

      expect(fakeApi.fileDelete).toHaveBeenCalledTimes(2);
      expect(showError).not.toHaveBeenCalled();
      expect(refreshGit).toHaveBeenCalledWith("ws1");
    });
  });

  test("opens the clicked rename destination in the Files editor under the active root", async () => {
    const path = "src/new name.ts";
    const wrapper = mountTab({
      activeRootPath: "/repo/sub/",
      snapshot: {
        staged: [{ path, previousPath: "src/old.ts", code: "R" }],
      },
    });
    wrapper
      .findComponent(GitChangeTree)
      .vm.$emit("context-menu", { path, name: "new name.ts", kind: "file", x: 10, y: 10 });
    await flushPromises();
    const open = Array.from(document.querySelectorAll<HTMLButtonElement>(".context-menu__item")).find((button) =>
      button.textContent?.includes("Open in Files"),
    );
    expect(open).toBeTruthy();
    open!.click();
    await flushPromises();
    expect(ensureFilesTab).toHaveBeenCalledWith("ws1");
    expect(openPathInFilesTab).toHaveBeenCalledWith("ws1", "/repo/sub/src/new name.ts", { line: 1 });
    expect(document.querySelector(".context-menu")).toBeNull();
  });

  test.each(["file", "dir"])("omits Open in Files for a missing %s", async (kind) => {
    const wrapper = mountTab({
      snapshot: {
        staged: [{ path: "a.txt", code: "M" }],
        unstaged: [{ path: "a.txt", code: "D" }],
      },
    });
    const path = kind === "file" ? "a.txt" : "src";
    wrapper.findComponent(GitChangeTree).vm.$emit("context-menu", { path, name: path, kind, x: 10, y: 10 });
    await flushPromises();
    expect(document.querySelector(".context-menu")!.textContent).not.toContain("Open in Files");
  });

  describe("onMenuIgnore", () => {
    test("a failing gitignore update fires an error notification instead of throwing silently", async () => {
      const wrapper = mountTab();
      await flushPromises();

      const tree = wrapper.findComponent(GitChangeTree);
      tree.vm.$emit("context-menu", { path: "a.txt", name: "a.txt", kind: "file", x: 10, y: 10 });
      await flushPromises();

      fakeApi.fileGitIgnore = vi.fn(async () => {
        throw new Error("EACCES: permission denied");
      });

      const ignoreBtn = document.body.querySelector('.context-menu__item[title*=".gitignore"]') as HTMLButtonElement;
      expect(ignoreBtn).toBeTruthy();
      ignoreBtn.click();
      await flushPromises();

      expect(fakeApi.fileGitIgnore).toHaveBeenCalled();
      expect(showError).toHaveBeenCalledTimes(1);
      expect(showError.mock.calls[0][0]).toBe("Failed to update .gitignore");
      expect(refreshGit).not.toHaveBeenCalled();
    });
  });
});

describe("Git Changes path copying", () => {
  test.each([true, false])("copies only the clicked relative path with clipboard access %s", async (allowed) => {
    const writeText = vi.fn();
    if (!allowed) writeText.mockRejectedValue(new Error("Access denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const path = "src/český název.ts";
    const wrapper = mountTab({ snapshot: { staged: [{ path, previousPath: "src/old.ts", code: "R" }] } });
    wrapper
      .findComponent(GitChangeTree)
      .vm.$emit("context-menu", { path, name: "český název.ts", kind: "file", x: 10, y: 10 });
    await flushPromises();
    const copy = Array.from(document.querySelectorAll<HTMLButtonElement>(".context-menu__item")).find((button) =>
      button.textContent?.includes("Copy Relative Path"),
    );
    expect(copy).toBeTruthy();
    copy!.click();
    await flushPromises();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
    expect(document.querySelector(".context-menu")).toBeNull();
    if (allowed) {
      expect(pushEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ body: path, kind: "success" }));
      expect(showError).not.toHaveBeenCalled();
    } else {
      expect(showError).toHaveBeenCalledOnce();
    }
  });
});
