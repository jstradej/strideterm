import { describe, expect, test, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

const showError = vi.fn();
vi.mock("../../../stores/notifications.js", () => ({ useNotificationStore: () => ({ showError }) }));
import GitLabPublishPanel from "./GitLabPublishPanel.vue";
import type { GitLabPublishOperationView } from "./gitlabReview.js";

const base = {
  headSha: "a".repeat(40),
  pendingCount: 2,
  capabilities: { requestChanges: "yes" as const },
  approvedByMe: false,
  isOwnMr: false,
  operation: null,
  recoverable: null,
  showForm: true,
  busy: false,
};

const done: GitLabPublishOperationView = {
  operationId: "op-1",
  kind: "send-as-review",
  state: "done",
  items: [{ commentKey: "k1", body: "One", state: "published", url: "https://gl.example/mr/1#note_5" }],
  bulk: { state: "published" },
};

const partial: GitLabPublishOperationView = {
  operationId: "op-2",
  kind: "send-as-review",
  state: "needs-attention",
  webUrl: "https://gl.example/mr/1",
  items: [
    { commentKey: "k1", body: "One", state: "needs-anchor", message: "Re-add it on the current diff." },
    {
      commentKey: "k2",
      body: "Two",
      state: "verify-on-gitlab",
      message: "Answer lost.",
      url: "https://gl.example/mr/1",
    },
  ],
  bulk: { state: "published" },
  approve: { state: "failed", message: "The approval was not recorded." },
};

describe("GitLabPublishPanel", () => {
  test("sends the review through the backend operation with the chosen decision and shows the closing state", async () => {
    const submit = vi.fn(async () => ({ review: done }));
    const wrapper = mount(GitLabPublishPanel, { props: { ...base, submit, recover: vi.fn() } });
    await wrapper.find('input[value="approve"]').setValue(true);
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(submit).toHaveBeenCalledWith({ decision: "approve", expectedSha: "a".repeat(40) });
    // Everything finished: the panel asks to close.
    expect(wrapper.emitted("close")).toBeTruthy();
  });

  test("stays open with a result per step (comments, publication, approval) when something did not finish", async () => {
    const submit = vi.fn(async () => ({ review: partial }));
    const wrapper = mount(GitLabPublishPanel, { props: { ...base, submit, recover: vi.fn() } });
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(wrapper.emitted("close")).toBeFalsy();
    const rows = wrapper.findAll(".gitlab-publish__step").map((row) => row.text());
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain("Needs a new anchor");
    expect(rows[1]).toContain("Verify on GitLab");
    expect(rows[2]).toContain("Published"); // the publication
    expect(rows[3]).toContain("The approval was not recorded.");
    expect(wrapper.find('a[href="https://gl.example/mr/1"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("may have reached GitLab");
  });

  test("a failed start shows the reason in the dialog and does not close", async () => {
    const submit = vi.fn(async () => {
      throw new Error("The merge request changed since you reviewed it.");
    });
    const wrapper = mount(GitLabPublishPanel, { props: { ...base, submit, recover: vi.fn() } });
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(wrapper.get('[data-testid="gitlab-publish-error"]').text()).toContain("changed since you reviewed");
    expect(wrapper.emitted("close")).toBeFalsy();
    // Also raised as an error toast, which is what writes it to strideterm.log.
    expect(showError).toHaveBeenCalledWith("Sending the review failed.", expect.any(Error));
  });

  test("an interrupted review is offered for finish or discard, never acted on by itself", async () => {
    const recover = vi.fn(async () => ({ review: done }));
    const recoverable: GitLabPublishOperationView = {
      ...partial,
      items: [{ commentKey: "k", state: "draft-created" }],
    };
    const wrapper = mount(GitLabPublishPanel, {
      props: { ...base, showForm: false, operation: recoverable, recoverable, submit: vi.fn(), recover },
    });
    expect(recover).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="gitlab-publish-recovery"]').exists()).toBe(true);
    await wrapper.get('[data-testid="gitlab-discard-review"]').trigger("click");
    await flushPromises();
    expect(recover).toHaveBeenCalledWith("discard", "op-2");
  });
});
