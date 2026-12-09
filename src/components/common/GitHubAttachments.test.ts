import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h } from "vue";

const api: Record<string, ReturnType<typeof vi.fn> | undefined> = {};
const payload: { operations?: unknown } = {};
vi.mock("../../stores/app.js", () => ({ useAppStore: () => ({ getApi: () => api, payload }) }));
const rlog = vi.fn();
vi.mock("../../lib/renderer-log.js", () => ({ rlog: (...args: unknown[]) => rlog(...args) }));
const showError = vi.fn();
vi.mock("../../stores/notifications.js", () => ({ useNotificationStore: () => ({ showError }) }));

import GitHubAttachmentsCard from "./GitHubAttachmentsCard.vue";
import GitHubIssueAttachmentStrip from "./GitHubIssueAttachmentStrip.vue";
import { useGitHubAttachmentDraft, type GitHubAttachmentDraft } from "../../composables/useGitHubAttachmentDraft.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const png = (name: string) => new File([PNG], name, { type: "image/png", lastModified: 1 });
const okStatus = {
  ok: true,
  reason: "ok",
  platform: "darwin",
  host: "github.com",
  minVersion: "2.99.0",
  version: "2.103.3",
  ghLogin: "me",
  connectionLogin: "me",
};
const target = { repository: "acme/web", issueNumber: 7 };
let finished: ((o: unknown) => void)[] = [];

beforeEach(() => {
  setActivePinia(createPinia());
  finished = [];
  rlog.mockReset();
  showError.mockReset();
  payload.operations = undefined;
  api.getGitHubCliStatus = vi.fn().mockResolvedValue(okStatus);
  api.addGitHubIssueAttachments = vi.fn().mockResolvedValue({ operationId: "op-1" });
  api.onOperationFinished = vi.fn((handler: (o: unknown) => void) => {
    finished.push(handler);
    return () => undefined;
  });
});
const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mountCard(props: Record<string, unknown> = {}, options: Parameters<typeof useGitHubAttachmentDraft>[1] = {}) {
  let draft!: GitHubAttachmentDraft;
  const wrapper = mount(
    defineComponent({
      setup() {
        draft = useGitHubAttachmentDraft(() => "gh-1", options);
        return () => h(GitHubAttachmentsCard, { draft, open: true, ...props });
      },
    }),
    { attachTo: document.body },
  );
  mounted.push(wrapper);
  return { wrapper, draft };
}

function finish(files: unknown[]) {
  for (const handler of finished)
    handler({ operationId: "op-1", kind: "github-issue-attachments", profileId: "p", result: { files } });
}

describe("attachments draft and card", () => {
  test("is absent where the transport has no gh methods (remote clients)", () => {
    api.getGitHubCliStatus = undefined;
    const { wrapper } = mountCard();
    expect(wrapper.find('[data-testid="gh-attachments"]').exists()).toBe(false);
  });

  test("on an existing issue the text does not talk about creating the issue", async () => {
    const { wrapper } = mountCard({ mode: "existing", target: { repository: "acme/widgets", issueNumber: 7 } });
    await flushPromises();
    const text = wrapper.get('[data-testid="gh-attachments"]').text();
    expect(text).toContain("Uploaded to this issue through the GitHub CLI");
    expect(text).not.toContain("after the issue is created");
    expect(text).not.toContain("not part of the form above");
    const create = mountCard();
    await flushPromises();
    expect(create.wrapper.get('[data-testid="gh-attachments"]').text()).toContain("after the issue is created");
  });

  test("probes as soon as the card is visible, through the cached status, and shows a checking line", async () => {
    let resolve!: (value: unknown) => void;
    api.getGitHubCliStatus!.mockReturnValue(new Promise((r) => (resolve = r)));
    const { wrapper } = mountCard({ open: false });
    await wrapper.vm.$nextTick();
    expect(api.getGitHubCliStatus).toHaveBeenCalledTimes(1);
    expect(api.getGitHubCliStatus).toHaveBeenCalledWith({ connectionId: "gh-1" });
    expect(wrapper.find('[data-testid="gh-attachments-status"]').text()).toContain("Checking GitHub CLI…");
    expect(wrapper.find(".gh-attach__toggle").attributes("disabled")).toBeDefined();
    resolve(okStatus);
    await flushPromises();
    expect(api.getGitHubCliStatus).toHaveBeenCalledTimes(1);
  });

  test("ready: names the version, account and host, and enables adding", async () => {
    const { wrapper } = mountCard({ open: false });
    await flushPromises();
    const status = wrapper.find('[data-testid="gh-attachments-status"]');
    // One short line, so the form does not jump when the check ends; the full sentence is the tooltip.
    expect(status.text()).toContain("gh 2.103.3 · me · ready for images and videos");
    expect(status.find(".gh-attach__status-text").attributes("title")).toContain(
      "GitHub CLI 2.103.3, signed in as me on github.com",
    );
    expect(wrapper.find(".gh-attach__toggle").attributes("disabled")).toBeUndefined();
    expect(wrapper.find(".gh-attach__help").exists()).toBe(false);
    expect(wrapper.text()).toContain("Check again");
  });

  const notReady: Array<[string, Record<string, unknown>, string[], string[]]> = [
    [
      "missing on macOS",
      { reason: "missing", platform: "darwin" },
      ["not installed", "brew install gh", "gh auth login --hostname github.com"],
      ["winget"],
    ],
    [
      "missing on Windows",
      { reason: "missing", platform: "win32" },
      ["not installed", "winget install --id GitHub.cli", "gh auth login --hostname github.com"],
      ["brew"],
    ],
    [
      "missing on Linux",
      { reason: "missing", platform: "linux" },
      ["not installed", "https://github.com/cli/cli#installation"],
      ["brew", "winget"],
    ],
    [
      "too old on macOS",
      { reason: "too-old", platform: "darwin", version: "2.80.1" },
      ["2.80.1 is too old", "2.99.0", "brew upgrade gh"],
      ["winget"],
    ],
    [
      "too old on Windows",
      { reason: "too-old", platform: "win32", version: "2.80.1" },
      ["2.80.1 is too old", "winget upgrade --id GitHub.cli"],
      ["brew"],
    ],
    [
      "too old on Linux",
      { reason: "too-old", platform: "linux", version: "2.80.1" },
      ["2.80.1 is too old", "https://github.com/cli/cli#installation"],
      ["brew", "winget"],
    ],
    [
      "not signed in",
      { reason: "not-logged-in" },
      ["not signed in to github.com", "gh auth login --hostname github.com"],
      [],
    ],
    [
      "signed in as another account",
      { reason: "wrong-account", ghLogin: "other", connectionLogin: "me" },
      [
        "signed in as other",
        "this connection uses me",
        "gh auth switch --hostname github.com --user me",
        "gh auth login --hostname github.com",
      ],
      [],
    ],
    [
      "GitHub Enterprise Server",
      { reason: "unsupported-host", host: "ghe.example.com" },
      ["not available on this GitHub host", "github.com only"],
      ["brew", "winget", "gh auth login"],
    ],
    [
      "probe failed",
      { reason: "check-failed", detail: "gh did not answer in time." },
      ["could not be checked", "gh did not answer in time."],
      [],
    ],
  ];
  test.each(notReady)("%s: explains it, offers the fix and disables adding", async (_name, extra, shown, hidden) => {
    api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, ...extra });
    const { wrapper } = mountCard({ open: false });
    await flushPromises();
    const text = `${wrapper.find('[data-testid="gh-attachments-status"]').text()} ${wrapper.find(".gh-attach__help").text()}`;
    for (const part of shown) expect(text).toContain(part);
    for (const part of hidden) expect(text).not.toContain(part);
    const toggle = wrapper.find(".gh-attach__toggle");
    expect(toggle.attributes("disabled")).toBeDefined();
    expect(toggle.attributes("title")).toContain("created without them");
    expect(wrapper.find(".gh-attach__help-actions button").text()).toBe("Check again");
    // Commands can be copied.
    if (shown.some((part) => part.startsWith("gh auth") || part.startsWith("brew") || part.startsWith("winget")))
      expect(wrapper.find(".gh-attach__copy").exists()).toBe(true);
  });

  test("drop and paste are ignored while gh is not ready", async () => {
    api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, reason: "missing" });
    const { wrapper, draft } = mountCard({ open: true });
    await flushPromises();
    expect(wrapper.find(".gh-attach__drop").exists()).toBe(false);
    await wrapper
      .find('[data-testid="gh-attachments"]')
      .trigger("drop", { dataTransfer: { files: [png("a.png")], types: ["Files"] } });
    await wrapper.find('[data-testid="gh-attachments"]').trigger("paste", { clipboardData: { files: [png("b.png")] } });
    await flushPromises();
    expect(draft.files.value).toHaveLength(0);
  });

  test("a dropped text file is still offered for the issue text while gh is not ready; other files are not taken", async () => {
    api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, reason: "missing" });
    const offerTextFiles = vi.fn();
    const { wrapper, draft } = mountCard({ open: true }, { offerTextFiles });
    await flushPromises();
    await wrapper.find('[data-testid="gh-attachments"]').trigger("drop", {
      dataTransfer: { files: [png("a.png"), new File(["notes"], "notes.md")], types: ["Files"] },
    });
    await flushPromises();
    expect(offerTextFiles).toHaveBeenCalledExactlyOnceWith([{ name: "notes.md", text: "notes" }]);
    expect(draft.files.value).toHaveLength(0);
  });

  test("a probe that throws shows the reason inline with Check again and never raises a toast", async () => {
    api.getGitHubCliStatus!.mockRejectedValueOnce(new Error("boom"));
    const { wrapper } = mountCard({ open: false });
    await flushPromises();
    expect(wrapper.find('[data-testid="gh-attachments-status"]').text()).toContain("boom");
    expect(showError).not.toHaveBeenCalled();
    api.getGitHubCliStatus!.mockRejectedValueOnce(new Error("boom"));
    await wrapper.find('[data-testid="gh-attachments-status"] button').trigger("click");
    await flushPromises();
    expect(api.getGitHubCliStatus).toHaveBeenLastCalledWith({ connectionId: "gh-1", refresh: true });
    // One surface: the card shows the failure inline, whether the check was a click or a focus re-check.
    expect(showError).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="gh-attachments-status"]').text()).toContain("boom");
  });

  describe("window focus", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    test("re-probes (bypassing the cache, debounced) when the last state was not ready", async () => {
      api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, reason: "missing" });
      mountCard({ open: false });
      await vi.advanceTimersByTimeAsync(10);
      expect(api.getGitHubCliStatus).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2500);
      for (let i = 0; i < 3; i++) window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(600);
      expect(api.getGitHubCliStatus).toHaveBeenCalledTimes(2);
      expect(api.getGitHubCliStatus).toHaveBeenLastCalledWith({ connectionId: "gh-1", refresh: true });
    });

    test("does not re-probe when gh is ready", async () => {
      mountCard({ open: false });
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(2500);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(600);
      expect(api.getGitHubCliStatus).toHaveBeenCalledTimes(1);
    });
  });

  test("lists problems per file and keeps valid ones", async () => {
    const { draft } = mountCard();
    await draft.addFiles([png("a.png"), new File(["x"], "notes.txt"), new File(["not a png"], "fake.png")]);
    expect(draft.files.value.map((f) => !!f.problem)).toEqual([false, true, true]);
    expect(draft.toSend.value).toHaveLength(1);
  });

  test("offers text files as text and lists other unattachable files for GitHub's web page", async () => {
    const offerTextFiles = vi.fn();
    const { wrapper, draft } = mountCard({}, { offerTextFiles });
    await flushPromises();
    await draft.addFiles([
      png("a.png"),
      new File(["# Setup\n"], "SETUP.md"),
      new File(["a,b\n"], "data.csv"),
      new File([new Uint8Array([0x41, 0x00])], "dump.txt"),
      new File(["%PDF-1.4"], "report.pdf"),
    ]);
    await flushPromises();
    expect(offerTextFiles).toHaveBeenCalledExactlyOnceWith([
      { name: "SETUP.md", text: "# Setup\n" },
      { name: "data.csv", text: "a,b\n" },
    ]);
    expect(draft.files.value.map(({ name, addOnGitHub }) => [name, !!addOnGitHub])).toEqual([
      ["a.png", false],
      ["dump.txt", true],
      ["report.pdf", true],
    ]);
    expect(draft.toSend.value.map(({ name }) => name)).toEqual(["a.png"]);
    expect(wrapper.text()).toContain("The file is not plain text.");
    expect(wrapper.text()).toContain("Add it there once the issue is created.");
    expect(wrapper.find("a.gh-attach__external").exists()).toBe(false);
  });

  test("links a file gh does not attach to the issue on GitHub once the issue exists", async () => {
    const { wrapper, draft } = mountCard({
      mode: "existing",
      target,
      issueUrl: "https://github.com/acme/web/issues/7",
    });
    await flushPromises();
    await draft.addFiles([new File(["%PDF-1.4"], "report.pdf")]);
    await flushPromises();
    const link = wrapper.get("a.gh-attach__external");
    expect(link.text()).toBe("Open on GitHub");
    expect(link.attributes("href")).toBe("https://github.com/acme/web/issues/7");
    expect(wrapper.text()).not.toContain("Upload 1 file");
  });

  test("shows the install help for the desktop platform when gh is missing and notes the skip", async () => {
    api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, reason: "missing", platform: "win32" });
    const { wrapper, draft } = mountCard();
    await draft.addFiles([png("a.png")]);
    await flushPromises();
    expect(wrapper.find(".gh-attach__help").text()).toContain("winget install --id GitHub.cli");
    expect(wrapper.find('[data-testid="gh-attachments-skip-note"]').text()).toContain("created without this file");
  });

  test("wrong account explains the switch", async () => {
    api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, reason: "wrong-account", ghLogin: "other" });
    const { wrapper, draft } = mountCard();
    await draft.addFiles([png("a.png")]);
    await flushPromises();
    expect(wrapper.find(".gh-attach__help").text()).toContain("gh auth switch --hostname github.com");
  });

  test("Check again asks for a refresh", async () => {
    api.getGitHubCliStatus!.mockResolvedValue({ ...okStatus, ok: false, reason: "missing" });
    const { wrapper, draft } = mountCard();
    await draft.addFiles([png("a.png")]);
    await flushPromises();
    await wrapper.find(".gh-attach__help-actions button").trigger("click");
    expect(api.getGitHubCliStatus).toHaveBeenLastCalledWith({ connectionId: "gh-1", refresh: true });
  });

  test("uploads with the target, marks per-file results, and retries only the failed one", async () => {
    const { draft } = mountCard();
    await draft.addFiles([png("a.png"), png("b #2.png")]);
    const first = draft.upload(target);
    await flushPromises();
    const sent = api.addGitHubIssueAttachments!.mock.calls[0]![0];
    expect(sent).toMatchObject({ connectionId: "gh-1", repository: "acme/web", issueNumber: 7 });
    expect(sent.files.map((f: { name: string }) => f.name)).toEqual(["a.png", "b #2.png"]);
    finish([
      { name: "a.png", state: "uploaded" },
      { name: "b #2.png", state: "failed", message: "HTTP 422" },
    ]);
    await first;
    expect(draft.files.value.map((f) => f.state)).toEqual(["uploaded", "failed"]);
    expect(draft.toSend.value.map((f) => f.name)).toEqual(["b #2.png"]);
    const retry = draft.upload(target);
    await flushPromises();
    expect(api.addGitHubIssueAttachments!.mock.calls[1]![0].files.map((f: { name: string }) => f.name)).toEqual([
      "b #2.png",
    ]);
    finish([{ name: "b #2.png", state: "uncertain", message: "timed out" }]);
    await retry;
    expect(draft.files.value[1]!.state).toBe("uncertain");
    expect(draft.toSend.value).toHaveLength(0);
  });

  test("a start failure marks every file and logs once, without a toast", async () => {
    api.addGitHubIssueAttachments!.mockRejectedValue(new Error("boom"));
    const { draft } = mountCard();
    await draft.addFiles([png("a.png")]);
    await draft.upload(target);
    expect(draft.files.value[0]!.state).toBe("failed");
    expect(showError).not.toHaveBeenCalled();
    expect(rlog).toHaveBeenCalledWith("warn", expect.stringContaining("upload could not start"), expect.anything());
  });
});

describe("attachment strip", () => {
  const uuid = "0a1b2c3d-1111-4222-8333-444455556666";
  const text = `![shot](https://github.com/user-attachments/assets/${uuid})`;

  test("shows a thumbnail for a fetched image and revokes the blob URL on unmount", async () => {
    const create = vi.fn(() => "blob:x");
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    api.getGitHubIssueAttachment = vi
      .fn()
      .mockResolvedValue({ state: "ok", contentType: "image/png", size: 12, data: btoa(String.fromCharCode(...PNG)) });
    const wrapper = mount(GitHubIssueAttachmentStrip, {
      props: { connectionId: "gh-1", repository: "acme/web", issueNumber: 7, text, host: "github.com" },
      attachTo: document.body,
    });
    await flushPromises();
    expect(wrapper.findAll(".gh-strip__thumb img")).toHaveLength(1);
    wrapper.unmount();
    expect(revoke).toHaveBeenCalledWith("blob:x");
  });

  test("a failed fetch becomes an Open on GitHub link", async () => {
    api.getGitHubIssueAttachment = vi.fn().mockResolvedValue({ state: "error", code: "not-image", message: "no" });
    const wrapper = mount(GitHubIssueAttachmentStrip, {
      props: { connectionId: "gh-1", repository: "acme/web", issueNumber: 7, text, host: "github.com" },
      attachTo: document.body,
    });
    await flushPromises();
    expect(wrapper.find("a.gh-strip__link").text()).toContain("Open on GitHub");
  });
});
