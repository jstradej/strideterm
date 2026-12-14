import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import GitHubActionsPane from "./GitHubActionsPane.vue";
import { useNotificationStore } from "../../stores/notifications.js";
import { resetGitHubRepositoryCacheForTests } from "../common/combobox-options.js";
import GitHubActionsDispatch from "./GitHubActionsDispatch.vue";

const rlog = vi.hoisted(() => vi.fn());
vi.mock("../../lib/renderer-log.js", () => ({ rlog }));

const api = vi.hoisted(() => ({
  getGitHubActionsCatalog: vi.fn(),
  getGitHubActionsJobLog: vi.fn(),
  runGitHubActionsCommand: vi.fn(),
  githubQuickFixListRepos: vi.fn(),
}));
vi.mock("../../stores/app.js", () => ({ useAppStore: () => ({ getApi: () => api }) }));
vi.mock("../../window-backend.js", () => ({ isPeerWindow: () => false }));

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

test.each([
  ["rerun-failed-jobs", "failure", "Rerun failed jobs"],
  ["rerun-all-jobs", "success", "Rerun all jobs"],
  ["rerun-job", "failure", "Rerun job"],
  ["cancel-run", "in_progress", "Cancel workflow run"],
])("%s shows the verified scope and writes only after explicit confirmation", async (action, state, label) => {
  api.getGitHubActionsCatalog.mockReset();
  api.runGitHubActionsCommand.mockReset();
  const job = { id: 55, name: "Unit tests", status: "completed", conclusion: "failure", steps: [] };
  const request = {
    connectionId: "gh",
    repository: "acme/widgets",
    runId: 50,
    attempt: 2,
    action,
    ...(action === "rerun-job" && { jobId: job.id }),
    headSha: "a".repeat(40),
  };
  const run = {
    id: request.runId,
    workflowId: 16,
    name: "Build",
    branch: "feature/x",
    headSha: request.headSha,
    event: "pull_request",
    state,
    createdAt: "2026-03-17T10:00:00Z",
    attempt: request.attempt,
    url: "https://github.com/acme/widgets/actions/runs/50",
    pullRequestUrls: [],
  };
  api.getGitHubActionsCatalog
    .mockResolvedValueOnce({ kind: "workflows", items: [], partial: false, repositoryWriteAccess: "confirmed" })
    .mockResolvedValueOnce({ kind: "runs", items: [run], partial: false, repositoryWriteAccess: "confirmed" })
    .mockResolvedValueOnce({
      kind: "attempt",
      run,
      attempt: run.attempt,
      state,
      partial: false,
      repositoryWriteAccess: "confirmed",
      jobs: [job],
    });
  api.runGitHubActionsCommand
    .mockResolvedValueOnce({ kind: "preview", target: { ...request, runId: 99 }, confirmation: "wrong-preview" })
    .mockResolvedValueOnce({
      kind: "preview",
      target: {
        ...request,
        ...(action === "rerun-job" && { job: { id: job.id, name: job.name } }),
        account: "operator",
        host: "api.github.com",
        workflow: "CI",
        workflowId: run.workflowId,
        headRepository: "someone/fork",
        branch: run.branch,
        event: run.event,
        actor: "original-author",
      },
      confirmation: "preview-token",
    })
    .mockResolvedValueOnce({ kind: "observed" });
  const wrapper = mount(GitHubActionsPane, {
    props: { connections: [{ id: "gh", repositoryFilters: [request.repository] }] },
  });
  const click = async (label: string) => {
    const button = wrapper.findAll("button").find((item) => item.text() === label);
    expect(button, label).toBeDefined();
    await button!.trigger("click");
    await flushPromises();
  };

  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  await click("Build");
  await click(label);
  expect(api.runGitHubActionsCommand).toHaveBeenCalledExactlyOnceWith(request);
  expect(wrapper.text()).toContain("The Actions confirmation did not match the selected command.");
  expect(wrapper.find('[aria-label="Confirm GitHub Actions command"]').exists()).toBe(false);
  await click(label);
  const preview = wrapper.get('[aria-label="Confirm GitHub Actions command"]');
  for (const value of ["operator", "acme/widgets", "someone/fork", "CI (#16)", "original-author", request.headSha]) {
    expect(preview.text()).toContain(value);
  }
  if (action === "rerun-job") expect(preview.text()).toContain("Unit tests (#55) and its dependent jobs");
  await click(action === "cancel-run" ? "Confirm cancellation" : "Confirm rerun");
  expect(api.runGitHubActionsCommand).toHaveBeenNthCalledWith(3, { ...request, confirmation: "preview-token" });
  expect(wrapper.text()).toContain(
    action === "cancel-run" ? "GitHub shows this attempt as cancelled" : "GitHub shows a newer attempt",
  );
  wrapper.unmount();
});

test.each([
  {
    access: { repositoryWriteAccess: "denied" },
    message: "Your GitHub account has read-only Actions access to this repository.",
  },
  { access: { repositoryWriteAccess: "unknown" }, message: "GitHub could not verify write access to this repository." },
])("keeps browsing available while Actions writes are unavailable ($message)", async ({ access, message }) => {
  api.getGitHubActionsCatalog.mockReset();
  api.runGitHubActionsCommand.mockReset();
  const run = {
    id: 50,
    workflowId: 16,
    name: "Build",
    branch: "main",
    headSha: "a".repeat(40),
    event: "push",
    state: "failure",
    createdAt: "2026-03-17T10:00:00Z",
    attempt: 2,
    url: "https://github.com/acme/widgets/actions/runs/50",
    pullRequestUrls: [],
  };
  api.getGitHubActionsCatalog
    .mockResolvedValueOnce({ kind: "workflows", items: [], partial: false, ...access })
    .mockResolvedValueOnce({ kind: "runs", items: [run], partial: false, ...access })
    .mockResolvedValueOnce({
      kind: "attempt",
      run,
      attempt: 2,
      state: "failure",
      jobs: [],
      partial: false,
      ...access,
    });
  const wrapper = mount(GitHubActionsPane, {
    props: { connections: [{ id: "gh", repositoryFilters: ["acme/widgets"] }] },
  });

  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  const runButton = wrapper.findAll("button").find((button) => button.text() === "Build");
  expect(runButton).toBeDefined();
  await runButton!.trigger("click");
  await flushPromises();

  expect(api.getGitHubActionsCatalog).toHaveBeenCalledTimes(3);
  expect(wrapper.text()).toContain(message);
  expect(wrapper.text()).not.toContain("Rerun all jobs");
  expect(wrapper.text()).not.toContain("Rerun failed jobs");
  expect(api.runGitHubActionsCommand).not.toHaveBeenCalled();
  wrapper.unmount();
});

test("closes cached Actions results when the provider marks the account denied", async () => {
  const account = { id: "gh", repositoryFilters: ["acme/widgets"] };
  const run = {
    id: 50,
    workflowId: 16,
    name: "Restricted build",
    branch: "main",
    headSha: "a".repeat(40),
    event: "push",
    state: "success",
    createdAt: "2026-03-17T10:00:00Z",
    attempt: 2,
    url: "https://github.com/acme/widgets/actions/runs/50",
    pullRequestUrls: [],
  };
  api.getGitHubActionsCatalog
    .mockResolvedValueOnce({ kind: "workflows", items: [], partial: false })
    .mockResolvedValueOnce({ kind: "runs", items: [run], partial: false });
  const wrapper = mount(GitHubActionsPane, { props: { connections: [account] } });
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  expect(wrapper.text()).toContain("Restricted build");

  await wrapper.setProps({
    connections: [{ ...account, accessDenied: true }],
  } as Parameters<typeof wrapper.setProps>[0]);
  await flushPromises();
  expect(wrapper.text()).not.toContain("Restricted build");
  wrapper.unmount();
});

test.each([false, true])("scopes job logs to the current connection (phone: %s)", async (mobile) => {
  if (mobile) {
    vi.stubGlobal("StridetermHost", { postMessage: vi.fn() });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
  }
  const account = { id: "gh", repositoryFilters: ["acme/widgets"], connectionScopeRevision: 1 };
  const run = {
    id: 50,
    workflowId: 16,
    name: "Restricted build",
    branch: "main",
    headSha: "a".repeat(40),
    event: "push",
    state: "success",
    createdAt: "2026-03-17T10:00:00Z",
    attempt: 2,
    url: "https://github.com/acme/widgets/actions/runs/50",
    pullRequestUrls: [],
  };
  const job = { id: 55, name: "Unit tests", status: "completed", conclusion: "success", steps: [] };
  api.getGitHubActionsCatalog
    .mockReset()
    .mockResolvedValueOnce({ kind: "workflows", items: [], partial: false })
    .mockResolvedValueOnce({ kind: "runs", items: [run], partial: false })
    .mockResolvedValueOnce({ kind: "attempt", run: { ...run, id: 99 }, attempt: 2, jobs: [job] })
    .mockResolvedValueOnce({ kind: "attempt", run, attempt: 2, state: "success", partial: false, jobs: [job] });
  let finishLog!: (value: unknown) => void;
  api.getGitHubActionsJobLog.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      finishLog = resolve;
    }),
  );
  const wrapper = mount(GitHubActionsPane, { props: { connections: [account] } });
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  const openRun = () => wrapper.findAll("button").find((button) => button.text() === "Restricted build")!;
  await openRun().trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("The returned Actions details did not match the request.");
  expect(wrapper.text()).not.toContain("Load job log");
  await openRun().trigger("click");
  await flushPromises();
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load job log")!
    .trigger("click");
  const signal = api.getGitHubActionsJobLog.mock.calls[0][1] as AbortSignal;
  expect(signal.aborted).toBe(false);

  await wrapper.setProps({
    connections: [{ ...account, connectionScopeRevision: 2 }],
  } as Parameters<typeof wrapper.setProps>[0]);
  expect(signal.aborted).toBe(true);
  finishLog({ runId: run.id, attempt: 2, headSha: run.headSha, jobId: job.id, text: "Old account log" });
  await flushPromises();
  expect(wrapper.text()).not.toContain("Old account log");
  expect(wrapper.text()).not.toContain("Restricted build");
  wrapper.unmount();
});

test("holds the view while a confirmed command runs and reports an outcome that arrives after the view moved on", async () => {
  api.getGitHubActionsCatalog.mockReset();
  api.runGitHubActionsCommand.mockReset();
  const headSha = "b".repeat(40);
  const run = {
    id: 50,
    workflowId: 16,
    name: "Build",
    branch: "main",
    headSha,
    event: "push",
    state: "success",
    createdAt: "2026-03-17T10:00:00Z",
    attempt: 1,
    url: "https://github.com/acme/widgets/actions/runs/50",
    pullRequestUrls: [],
  };
  api.getGitHubActionsCatalog
    .mockResolvedValueOnce({ kind: "workflows", items: [], partial: false, repositoryWriteAccess: "confirmed" })
    .mockResolvedValueOnce({ kind: "runs", items: [run], partial: false, repositoryWriteAccess: "confirmed" })
    .mockResolvedValueOnce({
      kind: "attempt",
      run,
      attempt: 1,
      state: "success",
      partial: false,
      repositoryWriteAccess: "confirmed",
      jobs: [],
    });
  let finish: (_value: unknown) => void = () => undefined;
  api.runGitHubActionsCommand
    .mockResolvedValueOnce({
      kind: "preview",
      target: {
        action: "rerun-all-jobs",
        repository: "acme/widgets",
        runId: run.id,
        attempt: 1,
        headSha,
        account: "operator",
        host: "api.github.com",
        workflow: "CI",
        workflowId: run.workflowId,
        headRepository: "acme/widgets",
        branch: run.branch,
        event: run.event,
        actor: "author",
      },
      confirmation: "preview-token",
    })
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const account = { id: "gh", repositoryFilters: ["acme/widgets"], connectionScopeRevision: 1 };
  const wrapper = mount(GitHubActionsPane, { props: { connections: [account] } });
  const button = (label: string) => wrapper.findAll("button").find((item) => item.text() === label);
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  await button("Build")!.trigger("click");
  await flushPromises();
  await button("Rerun all jobs")!.trigger("click");
  await flushPromises();
  await button("Confirm rerun")!.trigger("click");
  await flushPromises();
  expect(api.runGitHubActionsCommand).toHaveBeenCalledTimes(2);

  for (const label of ["Load workflows", "Find runs", "Build", "Rerunning…"]) {
    expect(button(label)?.attributes("disabled"), label).toBeDefined();
  }
  expect(button("Rerunning…")?.classes()).toContain("button--busy");
  expect(wrapper.get('[aria-label="Workflow branch"]').attributes("disabled")).toBeDefined();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  expect(api.getGitHubActionsCatalog).toHaveBeenCalledTimes(3);
  expect(wrapper.find('[aria-label="Confirm GitHub Actions command"]').exists()).toBe(true);

  // The provider changes the account scope under the command; its outcome must not vanish with the view.
  await wrapper.setProps({ connections: [{ ...account, connectionScopeRevision: 2 }] } as Parameters<
    typeof wrapper.setProps
  >[0]);
  expect(wrapper.find('[aria-label="Workflow run detail"]').exists()).toBe(false);
  finish({ kind: "uncertain" });
  await flushPromises();
  const toast = useNotificationStore().persistentToasts.find(
    (entry) => entry.title === "Rerun all jobs failed for acme/widgets run #50",
  );
  expect(toast?.body).toBe(
    "The request outcome could not be confirmed. Check the run on GitHub before taking further action.",
  );
  expect(button("Load workflows")?.attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

test("without configured repositories the repository field suggests the account's repositories and accepts free text", async () => {
  resetGitHubRepositoryCacheForTests();
  api.getGitHubActionsCatalog.mockReset();
  api.getGitHubActionsCatalog.mockResolvedValue({ kind: "workflows", items: [], partial: false });
  api.githubQuickFixListRepos.mockReset();
  api.githubQuickFixListRepos.mockResolvedValue({
    repositories: [{ id: 1, name: "web", fullName: "acme/web", owner: "acme", remoteUrl: "", defaultBranch: "main" }],
  });
  const wrapper = mount(GitHubActionsPane, {
    props: { connections: [{ id: "gh", repositoryFilters: [] }] },
    attachTo: document.body,
  });
  const field = wrapper.get('input[aria-label="Actions repository"]');
  expect(field.attributes()).toMatchObject({ role: "combobox", required: "", placeholder: "owner/repository" });
  expect(field.attributes("modelmodifiers")).toBeUndefined();

  await field.trigger("focus");
  await flushPromises();
  expect(api.githubQuickFixListRepos).toHaveBeenCalledExactlyOnceWith({ connectionId: "gh" }, { quiet: true });
  document.body.querySelector('[role="option"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await flushPromises();
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(api.getGitHubActionsCatalog).toHaveBeenLastCalledWith(
    expect.objectContaining({ connectionId: "gh", repository: "acme/web", kind: "workflows" }),
  );

  await field.setValue("  someone/private ");
  await field.trigger("blur");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(api.getGitHubActionsCatalog).toHaveBeenLastCalledWith(
    expect.objectContaining({ repository: "someone/private", kind: "workflows" }),
  );
  wrapper.unmount();
  document.body.innerHTML = "";
});

const headSha = "c".repeat(40);
const sampleRun = {
  id: 60,
  workflowId: 16,
  name: "Build",
  branch: "main",
  headSha,
  event: "push",
  state: "timed_out",
  createdAt: "2026-03-17T10:00:00Z",
  attempt: 1,
  url: "https://github.com/acme/widgets/actions/runs/60",
  pullRequestUrls: [],
};
const account = { id: "gh", repositoryFilters: ["acme/widgets"], connectionScopeRevision: 1 };

test("a rejected rerun is a warning, is logged without bodies, and run states read as words", async () => {
  api.getGitHubActionsCatalog.mockReset();
  api.runGitHubActionsCommand.mockReset();
  rlog.mockReset();
  api.getGitHubActionsCatalog
    .mockResolvedValueOnce({ kind: "workflows", items: [], partial: false, repositoryWriteAccess: "confirmed" })
    .mockResolvedValueOnce({ kind: "runs", items: [sampleRun], partial: false, repositoryWriteAccess: "confirmed" })
    .mockResolvedValueOnce({
      kind: "attempt",
      run: sampleRun,
      attempt: 1,
      state: "timed_out",
      partial: false,
      repositoryWriteAccess: "confirmed",
      jobs: [],
    });
  api.runGitHubActionsCommand
    .mockResolvedValueOnce({
      kind: "preview",
      target: {
        action: "rerun-all-jobs",
        repository: "acme/widgets",
        runId: sampleRun.id,
        attempt: 1,
        headSha,
        account: "operator",
        host: "api.github.com",
        workflow: "CI",
        workflowId: sampleRun.workflowId,
        headRepository: "acme/widgets",
        branch: sampleRun.branch,
        event: sampleRun.event,
        actor: "author",
      },
      confirmation: "preview-token",
    })
    .mockResolvedValueOnce({ kind: "rejected" });
  const wrapper = mount(GitHubActionsPane, { props: { connections: [account] } });
  const button = (label: string) => wrapper.findAll("button").find((item) => item.text() === label);
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.findAll("form")[1].trigger("submit");
  await flushPromises();
  expect(wrapper.text()).toContain("Timed out");
  expect(wrapper.text()).not.toContain("timed_out");
  await button("Build")!.trigger("click");
  await flushPromises();
  await button("Rerun all jobs")!.trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("Source repository");
  await button("Confirm rerun")!.trigger("click");
  await flushPromises();
  expect(wrapper.get('[data-testid="github-failure-callout"]').text()).toContain("GitHub rejected the request");
  expect(rlog).toHaveBeenCalledWith("warn", expect.any(String), {
    action: "rerun-all-jobs",
    repository: "acme/widgets",
    runId: 60,
    kind: "rejected",
  });
  wrapper.unmount();
});

test("the workflow and repository controls are held while a workflow run request is in flight", async () => {
  api.getGitHubActionsCatalog.mockReset();
  api.getGitHubActionsCatalog.mockResolvedValueOnce({
    kind: "workflows",
    items: [{ id: 16, name: "CI", state: "active", path: ".github/workflows/ci.yml" }],
    partial: false,
    repositoryWriteAccess: "confirmed",
  });
  const wrapper = mount(GitHubActionsPane, { props: { connections: [account] } });
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  (wrapper.vm as unknown as { workflowId: number }).workflowId = 16;
  await flushPromises();
  const dispatch = wrapper.findComponent(GitHubActionsDispatch);
  expect(dispatch.exists()).toBe(true);
  const loadWorkflows = () => wrapper.findAll("button").find((item) => item.text() === "Load workflows")!;
  expect(loadWorkflows().attributes("disabled")).toBeUndefined();
  dispatch.vm.$emit("busy", true);
  await flushPromises();
  expect(loadWorkflows().attributes("disabled")).toBeDefined();
  dispatch.vm.$emit("busy", false);
  await flushPromises();
  expect(loadWorkflows().attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});
