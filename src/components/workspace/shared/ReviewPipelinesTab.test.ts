import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

const confirmInApp = vi.fn();
const attention = { sessions: {} as Record<string, unknown> };
vi.mock("../../../stores/app.js", () => ({
  useAppStore: () => ({ confirmInApp, payload: { attention } }),
}));
const showError = vi.fn();
vi.mock("../../../stores/notifications.js", () => ({ useNotificationStore: () => ({ showError }) }));
const pasteToTerminal = vi.fn();
const isBracketedPasteEnabled = vi.fn();
vi.mock("../../../stores/terminal.js", () => ({
  useTerminalStore: () => ({ pasteToTerminal, isBracketedPasteEnabled }),
}));
import { normalizeGitLabCheckItem } from "../azure/gitlabReview.js";
import ReviewPipelinesTab from "./ReviewPipelinesTab.vue";
import { apiKey } from "../../../types/keys.js";
import { heartbeatTargetCount, resetHeartbeatForTests } from "../../../app/status-heartbeat.js";

/**
 * Only the per-list `auto ●` summary beats. A pull request can carry dozens of
 * pending checks and one target per row would defeat the point of a shared,
 * bounded registry — the summary already says polling is running, and each
 * row's amber icon says that row is pending.
 */

function checks(pendingCount: number) {
  return {
    pendingCount,
    failedCount: 0,
    passedCount: 1,
    items: [
      { id: "a", name: "build", state: "pending", stateLabel: "Running" },
      { id: "b", name: "lint", state: "pending", stateLabel: "Running" },
      { id: "c", name: "test", state: "succeeded", stateLabel: "Passed" },
    ],
  };
}

function mountTab(pendingCount: number) {
  return mount(ReviewPipelinesTab, {
    props: { checks: checks(pendingCount) },
    global: { provide: { [apiKey]: {} } },
  });
}

it("shows an unavailable state and offers refresh when no checks could be loaded", async () => {
  const wrapper = mount(ReviewPipelinesTab, {
    props: { checks: { items: [], incomplete: true }, refreshable: true },
    global: { provide: { [apiKey]: {} } },
  });
  expect(wrapper.text()).toContain("Checks could not be loaded.");
  expect(wrapper.text()).not.toContain("No checks configured");
  await wrapper.get('button[title^="Refresh the pipeline"]').trigger("click");
  expect(wrapper.emitted("refresh")).toHaveLength(1);
});

it("opens a check link through openExternal without navigating the window", () => {
  const openExternal = vi.fn();
  const url = "https://example.test/build/1";
  const wrapper = mount(ReviewPipelinesTab, {
    props: { checks: { items: [{ id: "a", name: "build", state: "succeeded", url }] } },
    global: { provide: { [apiKey]: { openExternal } } },
  });
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  wrapper.get("a.pipeline-item__link").element.dispatchEvent(click);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
  expect(click.defaultPrevented).toBe(true);
  wrapper.unmount();
});

describe("ReviewPipelinesTab — only the polling summary beats", () => {
  beforeEach(() => {
    resetHeartbeatForTests();
  });

  afterEach(() => {
    resetHeartbeatForTests();
  });

  it("registers exactly one target while polling, never one per pending row", () => {
    const wrapper = mountTab(2);

    const summary = wrapper.get(".pipelines-summary__polling");
    expect(summary.text()).toContain("auto");
    expect(wrapper.findAll(".pipeline-item__icon--pending")).toHaveLength(2);
    expect(heartbeatTargetCount()).toBe(1);

    wrapper.unmount();
    expect(heartbeatTargetCount()).toBe(0);
  });

  it("registers nothing when no check is pending", () => {
    const wrapper = mountTab(0);

    expect(wrapper.find(".pipelines-summary__polling").exists()).toBe(false);
    expect(heartbeatTargetCount()).toBe(0);

    wrapper.unmount();
  });
});

describe("ReviewPipelinesTab — GitLab", () => {
  const raw = [
    {
      kind: "pipeline",
      name: "Pipeline #9",
      rawStatus: "failed",
      state: "failure",
      pipelineId: 9,
      projectId: 7,
      sha: "abcdef1234567",
    },
    {
      kind: "job",
      name: "unit",
      stage: "test",
      rawStatus: "failed",
      state: "failure",
      jobId: 101,
      pipelineId: 9,
      projectId: 7,
    },
    {
      kind: "job",
      name: "e2e",
      stage: "test",
      rawStatus: "running",
      state: "pending",
      jobId: 102,
      pipelineId: 9,
      projectId: 7,
    },
    {
      kind: "job",
      name: "deploy",
      stage: "deploy",
      rawStatus: "manual",
      state: "pending",
      jobId: 103,
      pipelineId: 9,
      projectId: 7,
    },
    {
      kind: "job",
      name: "flaky",
      stage: "test",
      rawStatus: "failed",
      state: "failure",
      allowFailure: true,
      jobId: 104,
      pipelineId: 9,
      projectId: 7,
    },
  ];
  const items = raw.map((i) => normalizeGitLabCheckItem(i));
  const api = {
    rerunGitLabCheck: vi.fn(),
    cancelGitLabCheck: vi.fn(),
    readGitLabJobLog: vi.fn(),
    openExternal: vi.fn(),
  };

  function mountGl(provider = "gitlab") {
    return mount(ReviewPipelinesTab, {
      props: {
        provider,
        prKey: "c:7:42",
        projectLabel: "grp/proj",
        checks: { pendingCount: 1, failedCount: 2, passedCount: 0, items },
      },
      global: { provide: { [apiKey]: api } },
    });
  }

  beforeEach(() => {
    resetHeartbeatForTests();
    confirmInApp.mockReset();
    for (const f of Object.values(api)) f.mockReset();
  });

  it("groups jobs by stage and lists manual / allowed-to-fail jobs apart, not as failures", () => {
    const wrapper = mountGl();
    const keys = wrapper.findAll("[data-section]").map((n) => n.attributes("data-section"));
    expect(keys).toEqual(["pipelines", "stage:test", "other"]);
    expect(wrapper.get('[data-section="other"]').text()).toContain("deploy");
    expect(wrapper.get('[data-section="other"]').text()).toContain("flaky");
    expect(wrapper.get('[data-testid="gitlab-other-count"]').text()).toContain("2 not counted");
    wrapper.unmount();
  });

  it("offers retry only for finished rows and cancel only for running ones", () => {
    const wrapper = mountGl();
    expect(wrapper.find('button[aria-label="Cancel e2e"]').exists()).toBe(true);
    expect(wrapper.find('button[aria-label="Cancel unit"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("retry asks for confirmation naming the job, and sends nothing when declined", async () => {
    confirmInApp.mockResolvedValue(false);
    const wrapper = mountGl();
    await wrapper
      .findAll(".pipeline-item__rerun")
      .find((b) => b.text() === "↻")!
      .trigger("click");
    await flushPromises();
    expect(confirmInApp).toHaveBeenCalledTimes(1);
    expect(api.rerunGitLabCheck).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("a confirmed retry sends the ids GitLab needs (no fabricated string id), then refreshes", async () => {
    confirmInApp.mockResolvedValue(true);
    api.rerunGitLabCheck.mockResolvedValue(undefined);
    const wrapper = mountGl();
    const rerunButtons = wrapper.findAll(".pipeline-item__rerun").filter((b) => b.text() === "↻");
    await rerunButtons[0].trigger("click");
    await flushPromises();
    expect(api.rerunGitLabCheck).toHaveBeenCalledTimes(1);
    const [prKey, payload] = api.rerunGitLabCheck.mock.calls[0];
    expect(prKey).toBe("c:7:42");
    expect(payload).toMatchObject({ kind: "pipeline", pipelineId: 9, projectId: 7 });
    expect(payload).not.toHaveProperty("id"); // no fabricated id: GitLab identifies a check by kind + numeric ids
    expect(wrapper.emitted("refresh")).toBeTruthy();
    wrapper.unmount();
  });

  it("cancel asks for confirmation naming the job, and sends nothing when declined", async () => {
    confirmInApp.mockResolvedValue(false);
    const wrapper = mountGl();
    await wrapper.get('button[aria-label="Cancel e2e"]').trigger("click");
    await flushPromises();
    expect(confirmInApp).toHaveBeenCalledTimes(1);
    expect(confirmInApp.mock.calls[0][0].message).toContain("e2e");
    expect(api.cancelGitLabCheck).not.toHaveBeenCalled();
    expect(wrapper.emitted("refresh")).toBeFalsy();
    expect(wrapper.find(".pipelines-error").exists()).toBe(false);
    wrapper.unmount();
  });

  describe("Fix failing checks", () => {
    const writeText = vi.fn();
    beforeEach(() => {
      writeText.mockReset();
      Object.defineProperty(window.navigator, "clipboard", { value: { writeText }, configurable: true });
    });

    const open = async (wrapper: ReturnType<typeof mountGl>) => {
      await wrapper.get('[data-testid="fix-failing"] button').trigger("click");
    };

    it("lists only failed, counted checks with nothing preselected and nothing sent on open", async () => {
      const wrapper = mountGl();
      await open(wrapper);
      const labels = wrapper.findAll(".pipelines-fix__row").map((r) => r.text());
      expect(labels.some((l) => l.includes("unit"))).toBe(true);
      expect(labels.some((l) => l.includes("e2e") || l.includes("deploy") || l.includes("flaky"))).toBe(false);
      expect(wrapper.findAll(".pipelines-fix__row input:checked")).toHaveLength(0);
      expect(wrapper.get('[data-testid="fix-prepare"]').attributes("disabled")).toBeDefined();
      expect(api.readGitLabJobLog).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it("previews names, URL and the trimmed ANSI-free log of the selected job, copies it and sends nothing else", async () => {
      api.readGitLabJobLog.mockResolvedValue({
        text: "\u001b[31mError: boom\u001b[0m\nexit 1",
        truncated: true,
        totalBytes: 900_000,
        webUrl: "https://gitlab.example.com/g/p/-/jobs/101",
      });
      const wrapper = mountGl();
      await open(wrapper);
      await wrapper.get('input[aria-label="Include unit"]').setValue(true);
      await wrapper.get('[data-testid="fix-prepare"]').trigger("click");
      await flushPromises();

      expect(api.readGitLabJobLog).toHaveBeenCalledTimes(1);
      expect(api.readGitLabJobLog.mock.calls[0][0]).toMatchObject({ prKey: "c:7:42", jobId: 101, projectId: 7 });
      const preview = wrapper.get('[data-testid="fix-preview"]').text();
      expect(preview).toContain("External data from GitLab");
      expect(preview).toContain("job: unit");
      expect(preview).toContain("Error: boom");
      expect(preview).not.toContain("\u001b");
      expect(preview).not.toContain("e2e");
      expect(wrapper.get('[data-testid="fix-trim-note"]').text()).toContain("last 80 lines");

      await wrapper.get('[data-testid="fix-copy"]').trigger("click");
      await flushPromises();
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("job: unit"));
      expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("nothing was sent");
      expect(api.rerunGitLabCheck).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it("changing the selection drops a stale preview, and a log that cannot be read is reported in it", async () => {
      api.readGitLabJobLog.mockRejectedValue(new Error("403"));
      const wrapper = mountGl();
      await open(wrapper);
      await wrapper.get('input[aria-label="Include unit"]').setValue(true);
      await wrapper.get('[data-testid="fix-prepare"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-testid="fix-preview"]').text()).toContain("could not be read (403)");
      expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("unit: 403");

      await wrapper.get('input[aria-label="Include unit"]').setValue(false);
      expect(wrapper.find('[data-testid="fix-preview"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it("a failed clipboard write is reported, not swallowed", async () => {
      api.readGitLabJobLog.mockResolvedValue({ text: "x", truncated: false, totalBytes: 1, webUrl: "" });
      writeText.mockRejectedValue(new Error("denied"));
      const wrapper = mountGl();
      await open(wrapper);
      await wrapper.get('input[aria-label="Include unit"]').setValue(true);
      await wrapper.get('[data-testid="fix-prepare"]').trigger("click");
      await flushPromises();
      await wrapper.get('[data-testid="fix-copy"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("Could not copy: denied");
      expect(showError).toHaveBeenCalledWith("Copy to clipboard failed", expect.any(Error), expect.anything());
      wrapper.unmount();
    });

    describe("paste into the workspace's agent", () => {
      const prepared = async (workspaceId: string) => {
        api.readGitLabJobLog.mockResolvedValue({ text: "boom", truncated: false, totalBytes: 4, webUrl: "" });
        const wrapper = mount(ReviewPipelinesTab, {
          props: {
            provider: "gitlab",
            prKey: "c:7:42",
            workspaceId,
            checks: { pendingCount: 0, failedCount: 1, passedCount: 0, items },
          },
          global: { provide: { [apiKey]: api } },
        });
        await open(wrapper as unknown as ReturnType<typeof mountGl>);
        await wrapper.get('input[aria-label="Include unit"]').setValue(true);
        await wrapper.get('[data-testid="fix-prepare"]').trigger("click");
        await flushPromises();
        return wrapper;
      };

      beforeEach(() => {
        pasteToTerminal.mockReset();
        isBracketedPasteEnabled.mockReset();
        isBracketedPasteEnabled.mockReturnValue(true);
        showError.mockReset();
        attention.sessions = {};
      });

      it("has no paste button without a workspace", async () => {
        const wrapper = await prepared("");
        expect(wrapper.find('[data-testid="fix-send"]').exists()).toBe(false);
        wrapper.unmount();
      });

      it("pastes the previewed text into the agent session of this workspace, never submitting it", async () => {
        attention.sessions = {
          "ws-other:p1": { workspaceId: "ws-other", agentLike: true },
          "ws-1:shell": { workspaceId: "ws-1", agentLike: false },
          "ws-1:agent": { workspaceId: "ws-1", agentLike: true },
        };
        pasteToTerminal.mockReturnValue(true);
        const wrapper = await prepared("ws-1");
        await wrapper.get('[data-testid="fix-send"]').trigger("click");
        expect(pasteToTerminal).toHaveBeenCalledTimes(1);
        expect(pasteToTerminal.mock.calls[0][0]).toBe("ws-1:agent");
        expect(pasteToTerminal.mock.calls[0][1]).toContain("unit");
        expect(pasteToTerminal.mock.calls[0][1]).not.toMatch(/\r|\n$/);
        expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("nothing was submitted");
        expect(showError).not.toHaveBeenCalled();
        wrapper.unmount();
      });

      it("refuses to paste when the agent prompt is not in bracketed-paste mode (a newline would press Enter)", async () => {
        attention.sessions = { "ws-1:agent": { workspaceId: "ws-1", agentLike: true } };
        isBracketedPasteEnabled.mockReturnValue(false);
        pasteToTerminal.mockReturnValue(true);
        const wrapper = await prepared("ws-1");
        await wrapper.get('[data-testid="fix-send"]').trigger("click");
        expect(pasteToTerminal).not.toHaveBeenCalled();
        expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("Use Copy for agent");
        expect(showError).toHaveBeenCalledWith("Send to agent refused", expect.any(Error), expect.anything());
        wrapper.unmount();
      });

      it("reports (and logs through the error toast) when no agent session or terminal view exists", async () => {
        const wrapper = await prepared("ws-1");
        await wrapper.get('[data-testid="fix-send"]').trigger("click");
        expect(pasteToTerminal).not.toHaveBeenCalled();
        expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("No agent session");
        expect(showError).toHaveBeenCalledWith("Send to agent failed", expect.any(Error), expect.anything());

        attention.sessions = { "ws-1:agent": { workspaceId: "ws-1", agentLike: true } };
        pasteToTerminal.mockReturnValue(false);
        await wrapper.get('[data-testid="fix-send"]').trigger("click");
        expect(wrapper.get('[data-testid="fix-note"]').text()).toContain("not open in this window");
        expect(showError).toHaveBeenCalledTimes(2);
        wrapper.unmount();
      });
    });
  });

  it("a failed cancel is shown to the user", async () => {
    confirmInApp.mockResolvedValue(true);
    api.cancelGitLabCheck.mockRejectedValue(new Error("403 Forbidden"));
    const wrapper = mountGl();
    await wrapper.get('button[aria-label="Cancel e2e"]').trigger("click");
    await flushPromises();
    expect(wrapper.get(".pipelines-error").text()).toContain("Cancel failed: 403 Forbidden");
    wrapper.unmount();
  });

  it("an unknown provider cannot re-run and says so instead of silently succeeding", async () => {
    const wrapper = mountGl("bitbucket");
    const btn = wrapper.findAll(".pipeline-item__rerun")[0];
    if (btn) {
      await btn.trigger("click");
      await flushPromises();
      expect(wrapper.get(".pipelines-error").text()).toContain("cannot be re-run");
    }
    wrapper.unmount();
  });

  async function openLog(wrapper: ReturnType<typeof mountGl>) {
    const row = wrapper.findAll(".pipeline-item").find((r) => r.text().includes("unit"))!;
    await row.trigger("click");
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Show job log")!
      .trigger("click");
  }

  it("shows the job log as plain text with an incomplete-excerpt note", async () => {
    api.readGitLabJobLog.mockResolvedValue({
      text: "<b>boom</b>\n\u001b[31mred",
      truncated: true,
      totalBytes: 5 * 1024 * 1024,
      webUrl: "https://gitlab.example.com/grp/proj/-/jobs/101",
    });
    const wrapper = mountGl();
    await openLog(wrapper);
    await flushPromises();
    expect(api.readGitLabJobLog.mock.calls[0][0]).toMatchObject({ prKey: "c:7:42", jobId: 101, projectId: 7 });
    expect(wrapper.get(".pipeline-log__text").text()).toContain("<b>boom</b>");
    expect(wrapper.find(".pipeline-log__text b").exists()).toBe(false);
    expect(wrapper.get('[data-testid="gitlab-log-truncated"]').text()).toContain("Incomplete excerpt");
    expect(wrapper.text()).toContain("Open the original log on GitLab");
    wrapper.unmount();
  });

  it("drops a log response that arrives after the log was hidden", async () => {
    let resolve!: (v: unknown) => void;
    api.readGitLabJobLog.mockReturnValue(new Promise((r) => (resolve = r)));
    const wrapper = mountGl();
    await openLog(wrapper);
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Show job log")
      ?.trigger("click");
    await (wrapper as unknown as { setProps(props: Record<string, unknown>): Promise<void> }).setProps({
      prKey: "c:7:43",
    });
    resolve({ text: "late", truncated: false });
    await flushPromises();
    expect(wrapper.text()).not.toContain("late");
    wrapper.unmount();
  });

  it("reports a failed log read", async () => {
    api.readGitLabJobLog.mockRejectedValue(new Error("timeout"));
    const wrapper = mountGl();
    await openLog(wrapper);
    await flushPromises();
    expect(wrapper.get('[data-testid="gitlab-log-error"]').text()).toContain("timeout");
    wrapper.unmount();
  });
});

it("prepares only selected failed GitHub checks and clears selection when the revision changes", async () => {
  const wrapper = mount(ReviewPipelinesTab, {
    props: {
      provider: "github",
      prKey: "gh:pr1",
      expectedHeadSha: "head-1",
      checks: {
        items: [
          { id: "check:1", state: "failed", name: "Build", url: "https://example.test/build?token=example" },
          { id: "check:2", state: "failed", name: "Lint" },
          { id: "check:3", state: "succeeded", name: "Test" },
        ],
      },
    },
  });
  const action = wrapper.findAll("button").find((button) => button.text() === "Fix failing checks")!;
  expect(action.attributes("disabled")).toBeDefined();
  expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2);
  await wrapper.get('input[aria-label="Include Build in agent context"]').setValue(true);
  await action.trigger("click");
  expect(wrapper.emitted("prepare-fix-context")).toEqual([[[{ name: "Build", url: "https://example.test/build" }]]]);
  await wrapper.setProps({ expectedHeadSha: "head-2" } as Parameters<typeof wrapper.setProps>[0]);
  expect(action.attributes("disabled")).toBeDefined();
});

it("discards pending check details after the base changes with the same head", async () => {
  let finishOldRead!: (value: unknown) => void;
  const getGitHubCheckDetail = vi
    .fn<(request: unknown, signal?: AbortSignal) => Promise<unknown>>()
    .mockReturnValueOnce(new Promise((resolve) => (finishOldRead = resolve)))
    .mockResolvedValueOnce({ output: { source: "github-actions", title: "Current output" }, job: null, log: null });
  const wrapper = mount(ReviewPipelinesTab, {
    props: {
      provider: "github",
      prKey: "gh:pr1",
      expectedHeadSha: "head-1",
      expectedBaseSha: "base-1",
      checks: { items: [{ id: "check:1", state: "failed", name: "Build" }] },
    },
    global: { provide: { [apiKey]: { getGitHubCheckDetail } } },
  });
  await wrapper.get(".pipeline-item").trigger("click");
  const oldSignal = getGitHubCheckDetail.mock.calls[0][1];
  await wrapper.setProps({ expectedBaseSha: "base-2" } as Parameters<typeof wrapper.setProps>[0]);
  expect(oldSignal?.aborted).toBe(true);
  finishOldRead({ output: { source: "github-actions", title: "Old output" }, job: null, log: null });
  await flushPromises();
  expect(getGitHubCheckDetail).toHaveBeenCalledTimes(2);
  expect(wrapper.text()).toContain("Current output");
  expect(wrapper.text()).not.toContain("Old output");
  wrapper.unmount();
});

it("appends annotations to the selected check without replacing its job", async () => {
  const first = { path: "src/a.ts", startLine: 1, endLine: 1, level: "notice", message: "First annotation" };
  const getGitHubCheckDetail = vi
    .fn()
    .mockResolvedValueOnce({
      output: { source: "github-actions" },
      job: { id: 8, runId: 7, attempt: 2, sha: "head-1", steps: [] },
      log: null,
      annotations: { items: [first], total: 2, state: "partial", nextPage: 2 },
    })
    .mockResolvedValueOnce({
      output: { source: "github-actions" },
      job: null,
      log: null,
      annotations: { items: [{ ...first, message: "Invalid page" }], total: 2, state: "partial", nextPage: 2 },
    })
    .mockResolvedValueOnce({
      output: { source: "github-actions" },
      job: null,
      log: null,
      annotations: { items: [{ ...first, message: "Second annotation" }], total: 2, state: "complete" },
    });
  const wrapper = mount(ReviewPipelinesTab, {
    props: {
      provider: "github",
      prKey: "gh:pr1",
      expectedHeadSha: "head-1",
      checks: { items: [{ id: "check:1", state: "failed", name: "Build" }] },
    },
    global: { provide: { [apiKey]: { getGitHubCheckDetail } } },
  });
  await wrapper.get(".pipeline-item").trigger("click");
  await flushPromises();
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more annotations")!
    .trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("The GitHub check annotations changed");
  expect(wrapper.text()).not.toContain("Invalid page");
  expect(wrapper.text()).toContain("First annotation");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more annotations")!
    .trigger("click");
  await flushPromises();
  expect(getGitHubCheckDetail.mock.calls.at(-1)?.[0]).toMatchObject({
    annotationPage: { page: 2, total: 2 },
    checkRunId: 1,
    expectedHeadSha: "head-1",
  });
  expect(wrapper.text()).toContain("First annotation");
  expect(wrapper.text()).toContain("Second annotation");
  expect(wrapper.text()).toContain("Run 7");
  expect(wrapper.text()).not.toContain("Load more annotations");
  wrapper.unmount();
});

it("includes only an explicitly chosen bounded log excerpt from the selected check and head", async () => {
  const log = { text: "prefix".repeat(500) + "last line", truncated: false, capped: false };
  const getGitHubCheckDetail = vi.fn(async ({ includeLog }: { includeLog: boolean }) => ({
    output: { source: "github-actions" },
    job: { id: 8, runId: 7, attempt: 2, sha: "head-1", steps: [] },
    log: includeLog ? log : null,
  }));
  const wrapper = mount(ReviewPipelinesTab, {
    props: {
      provider: "github",
      prKey: "gh:pr1",
      expectedHeadSha: "head-1",
      checks: { items: [{ id: "check:1", state: "failed", name: "Build" }] },
    },
    global: { provide: { [apiKey]: { getGitHubCheckDetail } } },
  });
  const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label)!;
  await wrapper.get('input[aria-label="Include Build in agent context"]').setValue(true);
  await wrapper.get(".pipeline-item").trigger("click");
  await flushPromises();
  await button("Load job log").trigger("click");
  await flushPromises();
  await button("Fix failing checks").trigger("click");
  expect(wrapper.emitted("prepare-fix-context")?.at(-1)).toEqual([[{ name: "Build" }]]);

  await wrapper.get(".github-check-detail input[type=checkbox]").setValue(true);
  await button("Fix failing checks").trigger("click");
  expect(wrapper.emitted("prepare-fix-context")?.at(-1)).toEqual([
    [{ name: "Build", logExcerpt: { jobId: 8, runId: 7, attempt: 2, text: log.text.slice(-2000), truncated: true } }],
  ]);

  await wrapper.setProps({ expectedHeadSha: "head-2" } as Parameters<typeof wrapper.setProps>[0]);
  expect(button("Fix failing checks").attributes("disabled")).toBeDefined();
});

it("cancels the desktop request when the expanded check closes", async () => {
  vi.stubGlobal("strideterm", {});
  try {
    let finish!: (_detail: unknown) => void;
    const getGitHubCheckDetail = vi.fn(
      (_payload: { requestId?: string }) =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const cancelGitHubCheckDetail = vi.fn(async () => finish(null));
    const wrapper = mount(ReviewPipelinesTab, {
      props: {
        provider: "github",
        prKey: "gh:pr1",
        expectedHeadSha: "head-1",
        checks: { items: [{ id: "check:1", state: "failed", name: "Build" }] },
      },
      global: { provide: { [apiKey]: { getGitHubCheckDetail, cancelGitHubCheckDetail } } },
    });

    await wrapper.get(".pipeline-item").trigger("click");
    const requestId = getGitHubCheckDetail.mock.calls[0]?.[0].requestId;
    expect(requestId).toBeTruthy();
    await wrapper.get(".pipeline-item").trigger("click");

    expect(cancelGitHubCheckDetail).toHaveBeenCalledExactlyOnceWith(requestId);
    await flushPromises();
    wrapper.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("loads and displays both job lists only when the user requests comparison", async () => {
  const openExternal = vi.fn();
  const jobComparison = {
    runId: 7,
    previous: { attempt: 1, jobId: 6, outcome: "failure" },
    current: { attempt: 2, jobId: 8, outcome: "success" },
  };
  const previousUrl = "https://github.com/acme/widgets/actions/runs/7/attempts/1";
  const getGitHubCheckDetail = vi.fn(async ({ comparePrevious }: { comparePrevious?: boolean }) => ({
    output: { source: "github-actions" },
    job: { id: 8, runId: 7, attempt: 2, sha: "head-1", steps: [] },
    log: null,
    ...(comparePrevious && {
      comparison: {
        state: "available",
        previous: {
          attempt: 1,
          url: previousUrl,
          sha: "head-1",
          outcome: "failure",
          partial: false,
          jobs: [
            { id: 6, name: "Lint", conclusion: "failure", supersededByAttempt: 2 },
            { id: 9, name: "Integration", conclusion: "success", unmatched: true },
          ],
        },
        current: { attempt: 2, partial: false, jobs: [{ id: 8, name: "Lint", conclusion: "success" }] },
        selectedJob: jobComparison,
        jobChanges: [{ name: "Lint", previous: "failure", current: "success" }],
        selectedJobStepChanges: [{ name: "Run lint", previous: "failure", current: "success" }],
        unmatchedSelectedJobSteps: [{ attempt: 1, number: 3, name: "Cleanup", outcome: "skipped" }],
      },
    }),
  }));
  const wrapper = mount(ReviewPipelinesTab, {
    props: {
      provider: "github",
      prKey: "gh:pr1",
      expectedHeadSha: "head-1",
      checks: { items: [{ id: "check:1", state: "failed", name: "Build" }] },
    },
    global: { provide: { [apiKey]: { getGitHubCheckDetail, openExternal } } },
  });
  await wrapper.get(".pipeline-item").trigger("click");
  await flushPromises();
  expect(getGitHubCheckDetail.mock.calls[0]?.[0]).not.toHaveProperty("comparePrevious");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Compare with previous attempt")!
    .trigger("click");
  await flushPromises();
  expect(getGitHubCheckDetail.mock.calls[1]?.[0]).toMatchObject({ comparePrevious: true, includeLog: false });
  await wrapper.get(`a[href="${previousUrl}"]`).trigger("click");
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(previousUrl);
  expect(wrapper.text()).toContain("head-1 · failure");
  expect(wrapper.text()).toContain("Job log not loaded");
  expect(wrapper.text()).toContain("Lint · failure");
  expect(wrapper.text()).toContain("Lint · success");
  expect(wrapper.text()).toContain("Lint · failure → success");
  expect(wrapper.text()).toContain("Run lint · failure → success");
  expect(wrapper.text()).toContain("Superseded by attempt 2");
  expect(wrapper.text()).toContain("No confirmed match");
  expect(wrapper.text()).toContain("Attempt 1 · Step 3 · Cleanup · skipped");

  await wrapper.get('input[aria-label="Include Build in agent context"]').setValue(true);
  const action = wrapper.findAll("button").find((button) => button.text() === "Fix failing checks")!;
  await action.trigger("click");
  expect(wrapper.emitted("prepare-fix-context")?.at(-1)).toEqual([[{ name: "Build" }]]);
  await wrapper.get("label input[type=checkbox]").setValue(true);
  await action.trigger("click");
  expect(wrapper.emitted("prepare-fix-context")?.at(-1)).toEqual([[{ name: "Build", jobComparison }]]);
  await wrapper.setProps({ expectedHeadSha: "head-2" } as Parameters<typeof wrapper.setProps>[0]);
  expect(action.attributes("disabled")).toBeDefined();
});

it("shows an unconfirmed GitHub rerun and refreshes checks without resending the request", async () => {
  const message =
    "GitHub did not confirm the rerun. Open the check on GitHub to verify its status before trying again.";
  const rerunGitHubCheck = vi
    .fn<(prKey: string, item: { requestId: string }) => Promise<unknown>>()
    .mockRejectedValue(new Error(message));
  const item = { id: "check:8", kind: "check", checkSuiteId: 98, name: "Build", state: "failed" };
  const wrapper = mount(ReviewPipelinesTab, {
    props: {
      checks: { items: [item] },
      prKey: "github:pr",
      provider: "github",
      expectedHeadSha: "head-1",
      expectedBaseSha: "base-1",
      expectedGithubConnectionId: "gh-1",
      expectedGithubPullRequestNodeId: "node-42",
      expectedGithubPullRequestRestId: 700,
      expectedGithubConnectionRevision: 7,
    },
    global: { provide: { [apiKey]: { rerunGitHubCheck } } },
  });

  await wrapper.get(".pipeline-item__rerun").trigger("click");
  expect(rerunGitHubCheck).not.toHaveBeenCalled();
  await wrapper.setProps({ expectedBaseSha: "base-2" } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.find(".pipeline-item__detail button").exists()).toBe(false);
  await wrapper.get(".pipeline-item__rerun").trigger("click");
  await wrapper.setProps({ expectedGithubConnectionRevision: 8 } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.find(".pipeline-item__detail button").exists()).toBe(false);
  expect(rerunGitHubCheck).not.toHaveBeenCalled();
  await wrapper.get(".pipeline-item__rerun").trigger("click");
  await wrapper.setProps({ expectedGithubPullRequestRestId: 701 } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.find(".pipeline-item__detail button").exists()).toBe(false);
  await wrapper.get(".pipeline-item__rerun").trigger("click");
  await wrapper
    .findAll(".pipeline-item__detail button")
    .find((button) => button.text() === "Request rerun")!
    .trigger("click");
  await flushPromises();

  expect(wrapper.get(".pipelines-error").text()).toContain(message);
  expect(wrapper.get(".pipelines-error").text()).not.toContain("Rerun failed");
  expect(wrapper.emitted("refresh")).toHaveLength(1);
  expect(rerunGitHubCheck).toHaveBeenCalledExactlyOnceWith("github:pr", {
    ...item,
    expectedHeadSha: "head-1",
    expectedBaseSha: "base-2",
    expectedConnectionId: "gh-1",
    expectedPullRequestNodeId: "node-42",
    expectedPullRequestRestId: 701,
    expectedConnectionRevision: 8,
    requestId: expect.any(String),
  });
  await wrapper.get(".pipelines-error").trigger("click");
  await wrapper.get(".pipeline-item__rerun").trigger("click");
  expect(wrapper.get(".pipeline-item__detail [role='status']").text()).toBe(message);
  const confirmRetry = wrapper.findAll(".pipeline-item__detail button").find((b) => b.text() === "Request rerun")!;
  expect(confirmRetry.attributes("disabled")).toBeDefined();
  await confirmRetry.trigger("click");
  expect(rerunGitHubCheck).toHaveBeenCalledOnce();
  await wrapper.get(".pipeline-item__detail input[type='checkbox']").setValue(true);
  await confirmRetry.trigger("click");
  await flushPromises();
  expect(rerunGitHubCheck).toHaveBeenCalledTimes(2);
  expect(rerunGitHubCheck).toHaveBeenLastCalledWith("github:pr", expect.objectContaining({ verifiedPriorRerun: true }));
  expect(rerunGitHubCheck.mock.calls[1]?.[1].requestId).not.toBe(rerunGitHubCheck.mock.calls[0]?.[1].requestId);
  wrapper.unmount();
});

it("keeps an old GitHub rerun result out of the active PR", async () => {
  let rejectOld!: (reason: Error) => void;
  let finishNew!: () => void;
  const rerunGitHubCheck = vi
    .fn()
    .mockReturnValueOnce(new Promise<void>((_, reject) => (rejectOld = reject)))
    .mockReturnValueOnce(new Promise<void>((resolve) => (finishNew = resolve)));
  const item = { id: "check:8", kind: "check", checkSuiteId: 98, name: "Build", state: "failed" };
  const wrapper = mount(ReviewPipelinesTab, {
    props: { checks: { items: [item] }, prKey: "github:old", provider: "github", expectedHeadSha: "head-1" },
    global: { provide: { [apiKey]: { rerunGitHubCheck } } },
  });
  const confirm = async () => {
    await wrapper.get(".pipeline-item__rerun").trigger("click");
    await wrapper
      .findAll(".pipeline-item__detail button")
      .find((button) => button.text() === "Request rerun")!
      .trigger("click");
  };
  await confirm();
  await wrapper.setProps({ prKey: "github:new" } as Parameters<typeof wrapper.setProps>[0]);
  await confirm();
  rejectOld(new Error("Old request failed"));
  await flushPromises();

  expect(wrapper.find(".pipelines-error").exists()).toBe(false);
  expect(wrapper.get(".pipeline-item__rerun").attributes("disabled")).toBeDefined();
  expect(wrapper.emitted("refresh")).toBeUndefined();
  expect(rerunGitHubCheck.mock.calls.map(([key]) => key)).toEqual(["github:old", "github:new"]);

  finishNew();
  await flushPromises();
  expect(wrapper.get(".pipeline-item__rerun").attributes("disabled")).toBeUndefined();
  expect(wrapper.emitted("refresh")).toHaveLength(1);
  wrapper.unmount();
});
