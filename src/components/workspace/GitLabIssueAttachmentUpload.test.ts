import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { setWindowBackend } from "../../window-backend.js";

const api: Record<string, unknown> = {};
vi.mock("../../stores/app.js", () => ({ useAppStore: () => ({ getApi: () => api }) }));
const rlog = vi.fn();
vi.mock("../../lib/renderer-log.js", () => ({ rlog: (...args: unknown[]) => rlog(...args) }));

import GitLabIssueAttachmentUpload from "./GitLabIssueAttachmentUpload.vue";

const scope = {
  connectionId: "gl-1",
  scopeKey: "profile-1:account-42",
  hostUrl: "https://gitlab.example.test/prefix",
  projectId: 101,
  projectPath: "acme/payments",
  iid: 5,
  expectedUpdatedAt: "2026-03-17T10:05:00Z",
};
const markdown =
  "[read me](https://gitlab.example.test/prefix/-/project/101/uploads/0123456789abcdef0123456789abcdef/read%20%231%20%28x%29.txt)";

function png(name = "read #1 (x).txt") {
  const file = new File([new Uint8Array([0x41, 0x42, 0x43])], name, { type: "text/plain", lastModified: 1 });
  Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([0x41, 0x42, 0x43]).buffer });
  return file;
}

async function chooseFile(wrapper: ReturnType<typeof mount>, file: File) {
  const input = wrapper.get('input[type="file"]');
  Object.defineProperty(input.element, "files", { configurable: true, value: [file] });
  await input.trigger("change");
}
async function clickUpload(wrapper: ReturnType<typeof mount>) {
  const button = wrapper.findAll("button").find((candidate) => candidate.text().includes("Upload"));
  if (!button) throw new Error("Upload button was not rendered");
  await button.trigger("click");
}

beforeEach(() => {
  setWindowBackend({ kind: "local" });
  for (const key of Object.keys(api)) delete api[key];
  rlog.mockReset();
});
afterEach(() => {
  setWindowBackend({ kind: "local" });
  vi.restoreAllMocks();
});

describe("GitLab issue attachment uploader", () => {
  it("uploads to the pinned issue and adds only a canonical Markdown link to the draft", async () => {
    api.isRemote = false;
    api.uploadGitLabIssueAttachment = vi.fn().mockResolvedValue({
      markdown,
      url: "https://gitlab.example.test/prefix/-/project/101/uploads/0123456789abcdef0123456789abcdef/read%20%231%20%28x%29.txt",
      fileName: "read #1 (x).txt",
    });
    const wrapper = mount(GitLabIssueAttachmentUpload, {
      props: { ...scope, modelValue: "Existing note", "onUpdate:modelValue": vi.fn() },
    });
    expect(wrapper.find(".gitlab-issue-attachments").exists()).toBe(true);
    await chooseFile(wrapper, png());
    await clickUpload(wrapper);
    await flushPromises();
    expect(api.uploadGitLabIssueAttachment).toHaveBeenCalledWith({
      connectionId: "gl-1",
      projectId: 101,
      iid: 5,
      expectedUpdatedAt: scope.expectedUpdatedAt,
      fileName: "read #1 (x).txt",
      mediaType: "text/plain",
      dataBase64: "QUJD",
    });
    expect(wrapper.emitted("update:modelValue")?.at(-1)?.[0]).toBe(`Existing note\n\n${markdown}`);
    expect(wrapper.text()).toContain("Uploaded · Markdown added");
  });

  it("does not expose project uploads in remote or peer windows", async () => {
    api.isRemote = true;
    api.uploadGitLabIssueAttachment = vi.fn();
    const remote = mount(GitLabIssueAttachmentUpload, { props: scope });
    expect(remote.find(".gitlab-issue-attachments").exists()).toBe(false);
    remote.unmount();
    api.isRemote = false;
    setWindowBackend({
      kind: "peer",
      hostId: "host-1",
      hostLabel: "Host",
      remoteProfileId: "profile-1",
      clientId: "client-1",
      terminalFontSize: 13,
    });
    const peer = mount(GitLabIssueAttachmentUpload, { props: scope });
    expect(peer.find(".gitlab-issue-attachments").exists()).toBe(false);
    expect(api.uploadGitLabIssueAttachment).not.toHaveBeenCalled();
  });

  it("does not offer retry or add draft text when GitLab may have accepted an upload", async () => {
    api.isRemote = false;
    api.uploadGitLabIssueAttachment = vi
      .fn()
      .mockRejectedValue(new Error("GitLab may have accepted the attachment upload"));
    const update = vi.fn();
    const wrapper = mount(GitLabIssueAttachmentUpload, {
      props: { ...scope, modelValue: "", "onUpdate:modelValue": update },
    });
    await chooseFile(wrapper, png());
    await clickUpload(wrapper);
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("Check the project upload");
    expect(wrapper.find('button[aria-label^="Retry"]').exists()).toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(api.uploadGitLabIssueAttachment).toHaveBeenCalledTimes(1);
    expect(rlog).toHaveBeenCalled();
  });
});
