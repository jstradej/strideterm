import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, expect, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import GitLabProjectPipelinesPane from "./GitLabProjectPipelinesPane.vue";
import CustomSelect from "../common/CustomSelect.vue";

const rlog = vi.hoisted(() => vi.fn());
const peer = vi.hoisted(() => ({ value: false }));
const mobile = vi.hoisted(() => ({ active: false, projectJobLogs: false }));
vi.mock("../../lib/renderer-log.js", () => ({ rlog }));
const remote = vi.hoisted(() => ({ value: false, capable: false }));
vi.mock("../../window-backend.js", () => ({ isPeerWindow: () => peer.value }));
const api = vi.hoisted(() => ({
  listGitLabProjectPipelineProjects: vi.fn(),
  listGitLabProjectPipelines: vi.fn(),
  getGitLabProjectPipeline: vi.fn(),
  listGitLabProjectPipelineRefs: vi.fn(),
  readGitLabProjectJobLog: vi.fn(),
  runGitLabProjectPipeline: vi.fn(),
  retryGitLabProjectPipeline: vi.fn(),
  cancelGitLabProjectPipeline: vi.fn(),
}));
vi.mock("../../stores/app.js", () => ({
  useAppStore: () => ({
    getApi: () => ({ ...api, isRemote: remote.value }),
    myActiveProfileId: "profile-1",
    isMobileSession: () => mobile.active,
    payload: {
      meta: {
        capabilities: {
          mobileGitLabProjectJobLogs: mobile.projectJobLogs,
          mobileRepositoryActions: remote.capable,
        },
      },
    },
  }),
}));

const connection = { id: "gl-1", label: "GitLab work", hostUrl: "https://gitlab.example/prefix", enabled: true };
const project = {
  id: 7,
  name: "Ledger",
  fullName: "acme/ledger",
  webUrl: "https://gitlab.example/prefix/acme/ledger",
  defaultBranch: "main",
  canWrite: true,
};
const pipeline = {
  id: 50,
  status: "failed",
  ref: "feature/payments",
  sha: "a".repeat(40),
  web_url: "https://gitlab.example/prefix/acme/ledger/-/pipelines/50",
  updated_at: "2026-03-17T10:00:00Z",
};

beforeEach(() => {
  setActivePinia(createPinia());
  peer.value = false;
  mobile.active = false;
  mobile.projectJobLogs = false;
  remote.value = false;
  remote.capable = false;
  for (const mock of Object.values(api)) mock.mockReset();
  api.listGitLabProjectPipelineProjects.mockResolvedValue({ projects: [project], partial: false });
  api.listGitLabProjectPipelines.mockResolvedValue({
    project: { id: 7, path: project.fullName },
    items: [pipeline],
    partial: false,
  });
  api.getGitLabProjectPipeline.mockResolvedValue({
    pipeline,
    jobs: { items: [{ id: 55, name: "Unit tests", stage: "test", status: "failed" }], partial: false },
  });
  api.listGitLabProjectPipelineRefs.mockResolvedValue({
    refs: [
      { kind: "branch", name: "main", sha: "b".repeat(40) },
      { kind: "tag", name: "v1.0", sha: "c".repeat(40) },
    ],
    partial: false,
  });
  api.readGitLabProjectJobLog.mockResolvedValue({
    jobId: 55,
    projectId: 7,
    pipelineId: 50,
    text: "job failed",
    truncated: false,
    totalBytes: 10,
  });
  api.runGitLabProjectPipeline.mockResolvedValue({ pipeline: { id: 51, sha: "b".repeat(40) }, confirmedSha: true });
  api.retryGitLabProjectPipeline.mockResolvedValue({ pipeline: { ...pipeline, status: "pending" } });
  api.cancelGitLabProjectPipeline.mockResolvedValue({ pipeline: { ...pipeline, status: "canceled" } });
});

async function selectProject(wrapper: ReturnType<typeof mount>) {
  await wrapper.findAll("form")[0].trigger("submit");
  await flushPromises();
  wrapper.findAllComponents(CustomSelect)[1]!.vm.$emit("update:modelValue", "7");
  await flushPromises();
  await wrapper.findAll("form")[1]!.trigger("submit");
  await flushPromises();
}

test("browses project pipelines, displays verified links, details and a bounded job log", async () => {
  const wrapper = mount(GitLabProjectPipelinesPane, { props: { connections: [connection] } });
  await selectProject(wrapper);
  expect(api.listGitLabProjectPipelineProjects).toHaveBeenCalledWith({ connectionId: "gl-1" });
  expect(api.listGitLabProjectPipelines).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: 7 });
  expect(wrapper.text()).toContain("acme/ledger");
  expect(wrapper.find('a[title="Open this GitLab project in the browser"]').attributes("href")).toBe(project.webUrl);
  expect(wrapper.find('a[title="Open pipeline #50 on GitLab"]').attributes("href")).toBe(pipeline.web_url);

  await wrapper.get('button[title="Show jobs for pipeline #50"]').trigger("click");
  await flushPromises();
  expect(api.getGitLabProjectPipeline).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: 7, pipelineId: 50 });
  await wrapper.get('button[aria-label="Read log for Unit tests"]').trigger("click");
  await flushPromises();
  expect(wrapper.get('[aria-label="GitLab job log"]').text()).toBe("job failed");
  wrapper.unmount();
});

test.each([false, true])("reads project job logs on mobile when the host supports them (%s)", async (supported) => {
  mobile.active = true;
  mobile.projectJobLogs = supported;
  const wrapper = mount(GitLabProjectPipelinesPane, { props: { connections: [connection] } });
  try {
    await selectProject(wrapper);
    await wrapper.get('button[title="Show jobs for pipeline #50"]').trigger("click");
    await flushPromises();
    const readLog = wrapper.find('button[aria-label="Read log for Unit tests"]');
    expect(readLog.exists()).toBe(supported);
    if (supported) {
      await readLog.trigger("click");
      await flushPromises();
      expect(wrapper.get('[aria-label="GitLab job log"]').text()).toBe("job failed");
    } else {
      expect(api.readGitLabProjectJobLog).not.toHaveBeenCalled();
    }
  } finally {
    wrapper.unmount();
  }
});

test("requires explicit confirmation and carries project/ref/SHA identity for writes", async () => {
  const wrapper = mount(GitLabProjectPipelinesPane, { props: { connections: [connection] } });
  await selectProject(wrapper);
  await wrapper.get('button[title="Show jobs for pipeline #50"]').trigger("click");
  await flushPromises();
  await wrapper.get("button").trigger("click");
  const retry = wrapper.findAll("button").find((button) => button.text() === "Retry pipeline");
  expect(retry).toBeDefined();
  await retry!.trigger("click");
  expect(api.retryGitLabProjectPipeline).not.toHaveBeenCalled();
  expect(wrapper.text()).toContain(`feature/payments @ ${"a".repeat(40)}`);
  await wrapper.get("button").trigger("click");
  const confirm = wrapper.findAll("button").find((button) => button.text() === "Confirm retry");
  expect(confirm).toBeDefined();
  await confirm!.trigger("click");
  await flushPromises();
  expect(api.retryGitLabProjectPipeline).toHaveBeenCalledWith({
    connectionId: "gl-1",
    projectId: 7,
    pipelineId: 50,
    expectedRef: "feature/payments",
    expectedSha: "a".repeat(40),
  });
  wrapper.unmount();
});

test("does not render untrusted off-host project or pipeline links", async () => {
  api.listGitLabProjectPipelineProjects.mockResolvedValue({
    projects: [{ ...project, webUrl: "ftp://gitlab.example/prefix/acme/ledger" }],
    partial: false,
  });
  api.listGitLabProjectPipelines.mockResolvedValue({
    items: [{ ...pipeline, web_url: "https://attacker.example/pipeline" }],
    partial: false,
  });
  const wrapper = mount(GitLabProjectPipelinesPane, { props: { connections: [connection] } });
  await selectProject(wrapper);
  expect(wrapper.find('a[title="Open this GitLab project in the browser"]').exists()).toBe(false);
  expect(wrapper.find('a[title="Open pipeline #50 on GitLab"]').exists()).toBe(false);
  wrapper.unmount();
});

test("hides GitLab pipeline writes from a peer window", async () => {
  peer.value = true;
  const wrapper = mount(GitLabProjectPipelinesPane, { props: { connections: [connection] } });
  await selectProject(wrapper);
  await wrapper.get('button[title="Show jobs for pipeline #50"]').trigger("click");
  await flushPromises();
  expect(wrapper.find(".gitlab-project-pipelines__run").exists()).toBe(false);
  expect(wrapper.findAll("button").some((button) => button.text() === "Retry pipeline")).toBe(false);
  expect(api.retryGitLabProjectPipeline).not.toHaveBeenCalled();
  wrapper.unmount();
});

// Who is looking: the transport has the methods everywhere, the desktop answers them only for itself and a phone.
const clients = [
  ["a browser session", { remote: true, peer: false, mobile: false, capable: true }, false],
  ["a paired desktop", { remote: true, peer: true, mobile: false, capable: true }, false],
  ["a phone on an older desktop", { remote: true, peer: false, mobile: true, capable: false }, false],
  ["a paired phone", { remote: true, peer: false, mobile: true, capable: true }, true],
] as const;

async function openPipeline(who: { remote: boolean; peer: boolean; mobile: boolean; capable: boolean }) {
  remote.value = who.remote;
  remote.capable = who.capable;
  peer.value = who.peer;
  mobile.active = who.mobile;
  const wrapper = mount(GitLabProjectPipelinesPane, { props: { connections: [connection] } });
  await selectProject(wrapper);
  await wrapper
    .findAll("button")
    .find((button) => button.text().includes("#50"))!
    .trigger("click");
  await flushPromises();
  return wrapper;
}

test.each(clients)("offers retry to %s only where the desktop answers it", async (_name, who, offered) => {
  const wrapper = await openPipeline(who);
  expect(wrapper.findAll("button").some((button) => button.text() === "Retry pipeline")).toBe(offered);
  // Starting a pipeline stays on the desktop.
  expect(wrapper.find(".gitlab-project-pipelines__run").exists()).toBe(false);
  wrapper.unmount();
});

test("says a retry may have started when the phone lost the answer", async () => {
  const wrapper = await openPipeline(clients[3][1]);
  api.retryGitLabProjectPipeline.mockRejectedValue(
    Object.assign(new Error("Cannot reach the desktop right now."), {
      isRemoteTransport: true,
      kind: "network",
      statusCode: 0,
    }),
  );
  const press = async (label: string) => {
    await wrapper
      .findAll("button")
      .find((button) => button.text() === label)!
      .trigger("click");
    await flushPromises();
  };
  await press("Retry pipeline");
  const confirm = wrapper.get(".gitlab-project-pipelines__actions .pipeline-catalogue__confirm").text();
  for (const value of ["#50", "feature/payments", "A retry can repeat a deployment"]) expect(confirm).toContain(value);
  await press("Confirm retry");
  expect(wrapper.text()).toContain("The request may have reached GitLab. Check the pipeline before trying again.");
  expect(rlog).toHaveBeenCalled();
  wrapper.unmount();
});
