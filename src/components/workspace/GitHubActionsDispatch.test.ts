import { flushPromises, mount } from "@vue/test-utils";
import { expect, test, vi } from "vitest";
import GitHubActionsDispatch from "./GitHubActionsDispatch.vue";

const send = vi.hoisted(() => vi.fn());
const showError = vi.hoisted(() => vi.fn());
const pushEphemeralToast = vi.hoisted(() => vi.fn());
const rlog = vi.hoisted(() => vi.fn());
vi.mock("../../stores/app.js", () => ({ useAppStore: () => ({ getApi: () => ({ runGitHubActionsCommand: send }) }) }));
vi.mock("../../stores/notifications.js", () => ({ useNotificationStore: () => ({ showError, pushEphemeralToast }) }));
vi.mock("../../lib/renderer-log.js", () => ({ rlog }));

test.each([
  [{ kind: "accepted", runId: 501 }, "/actions/runs/501"],
  [{ kind: "accepted", runId: -1 }, "/actions"],
  [{ kind: "accepted" }, "/actions"],
  [{ kind: "uncertain" }, "/actions"],
  [{ kind: "accepted", runId: 501 }, null, "https://github.com/acme/other/actions"],
])(
  "dispatch requires confirmation and only links to a run identified in the receipt (%j)",
  async (...[outcome, path, actionsUrl]) => {
    const request = {
      connectionId: "gh",
      repository: "acme/widgets",
      workflowId: 16,
      action: "dispatch",
      ref: "main",
      inputs: { verbose: true },
    };
    const confirmation = "35cffc7e-e134-41f0-bf33-3c941fb4529f";
    send
      .mockReset()
      .mockResolvedValueOnce({
        kind: "preview",
        confirmation,
        target: { ...request, ref: "refs/heads/another-branch", inputNames: ["verbose"] },
      })
      .mockResolvedValueOnce({
        kind: "preview",
        confirmation,
        target: {
          ...request,
          ref: "refs/heads/main",
          host: "api.github.com",
          headSha: "a".repeat(40),
          account: "operator",
          workflow: "CI",
          actionsUrl: actionsUrl ?? "https://github.com/acme/widgets/actions",
          inputNames: ["verbose"],
        },
      })
      .mockResolvedValueOnce(outcome);
    const wrapper = mount(GitHubActionsDispatch, {
      props: {
        connectionId: request.connectionId,
        repository: request.repository,
        workflowId: request.workflowId,
        workflowName: "CI",
      },
    });
    await wrapper.get("button").trigger("click");
    await wrapper.get("input").setValue("main");
    await wrapper.get("textarea").setValue('{"verbose": true}');
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(send).toHaveBeenCalledExactlyOnceWith(request);
    expect(wrapper.text()).toContain("The Actions confirmation did not match the selected workflow.");
    expect(wrapper.find('[aria-label="Confirm workflow dispatch"]').exists()).toBe(false);
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    const preview = wrapper.get('[aria-label="Confirm workflow dispatch"]');
    expect(preview.text()).toContain("refs/heads/main");
    expect(preview.text()).toContain("verbose");
    expect(preview.text()).not.toContain("true");
    expect(wrapper.get("fieldset").attributes()).toHaveProperty("disabled");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(send).toHaveBeenNthCalledWith(3, { ...request, confirmation });
    if (path === null) expect(wrapper.find("a").exists()).toBe(false);
    else expect(wrapper.get("a").attributes("href")).toBe(`https://github.com/acme/widgets${path}`);
    wrapper.unmount();
  },
);

const dispatchRequest = {
  connectionId: "gh",
  repository: "acme/widgets",
  workflowId: 16,
  action: "dispatch",
  ref: "main",
  inputs: {},
};
const dispatchProps = { connectionId: "gh", repository: "acme/widgets", workflowId: 16, workflowName: "CI" };
const previewResult = {
  kind: "preview",
  confirmation: "35cffc7e-e134-41f0-bf33-3c941fb4529f",
  target: {
    ...dispatchRequest,
    ref: "refs/heads/main",
    host: "api.github.com",
    headSha: "a".repeat(40),
    account: "operator",
    workflow: "CI",
    actionsUrl: "https://github.com/acme/widgets/actions",
    inputNames: [],
  },
};

async function openAndConfirm(wrapper: ReturnType<typeof mount>) {
  await wrapper.get("button").trigger("click");
  await wrapper.get("input").setValue("main");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  await wrapper.get("form").trigger("submit");
}

test("a rejected run is a warning with the trigger hint, is logged and cannot be sent again", async () => {
  rlog.mockReset();
  send.mockReset().mockResolvedValueOnce(previewResult).mockResolvedValueOnce({ kind: "rejected" });
  const wrapper = mount(GitHubActionsDispatch, { props: dispatchProps });
  await openAndConfirm(wrapper);
  await flushPromises();
  const callout = wrapper.get('[data-testid="github-failure-callout"]');
  expect(callout.text()).toContain("GitHub rejected the run request.");
  expect(callout.text()).toContain("workflow_dispatch trigger");
  expect(wrapper.find('button[type="submit"]').exists()).toBe(false);
  expect(rlog).toHaveBeenCalledWith(
    "warn",
    expect.any(String),
    expect.objectContaining({ action: "dispatch", repository: "acme/widgets", kind: "rejected" }),
  );
  wrapper.unmount();
});

test("tells the pane it is busy while the request runs, and releases it when the card goes away", async () => {
  let finish!: (value: unknown) => void;
  send
    .mockReset()
    .mockResolvedValueOnce(previewResult)
    .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const wrapper = mount(GitHubActionsDispatch, { props: dispatchProps });
  await openAndConfirm(wrapper);
  await flushPromises();
  expect(wrapper.emitted("busy")?.at(-1)).toEqual([true]);
  const submit = wrapper.get('button[type="submit"]');
  expect(submit.text()).toBe("Starting…");
  expect(submit.classes()).toContain("button--busy");
  expect(submit.attributes("disabled")).toBeDefined();
  finish({ kind: "uncertain" });
  await flushPromises();
  expect(wrapper.emitted("busy")?.at(-1)).toEqual([false]);
  wrapper.unmount();
});

test("an outcome that arrives after the card was removed is reported in a toast", async () => {
  showError.mockReset();
  pushEphemeralToast.mockReset();
  let finish!: (value: unknown) => void;
  send
    .mockReset()
    .mockResolvedValueOnce(previewResult)
    .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const wrapper = mount(GitHubActionsDispatch, { props: dispatchProps });
  await openAndConfirm(wrapper);
  await flushPromises();
  wrapper.unmount();
  finish({ kind: "accepted" });
  await flushPromises();
  expect(pushEphemeralToast).toHaveBeenCalledWith(
    expect.objectContaining({ body: "GitHub accepted the workflow run." }),
  );
});
