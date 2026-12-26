import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import AgentHandoffDialog from "./AgentHandoffDialog.vue";
import CustomSelect from "../common/CustomSelect.vue";
import ModelCombobox from "../common/ModelCombobox.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { apiKey } from "../../types/keys.js";
import {
  startAgentHandoffSchema,
  type AgentHandoffOptions,
  type StartAgentHandoffInput,
} from "../../../electron/shared/agent-handoff.js";
import type { UsageLimitWarning } from "../../../electron/shared/usage-limit-warning.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";

const { ensureFilesTab, openPathInFilesTab } = vi.hoisted(() => ({
  ensureFilesTab: vi.fn(),
  openPathInFilesTab: vi.fn(),
}));
vi.mock("../../app/ensure-files-tab.js", () => ({ ensureFilesTab }));
vi.mock("../../app/open-in-files-tab.js", () => ({ openPathInFilesTab }));

const getAgentHandoffOptions = vi.fn();
const startAgentHandoff = vi.fn();
let showError: ReturnType<typeof vi.spyOn>;

function options(patch: Partial<AgentHandoffOptions> = {}): AgentHandoffOptions {
  return {
    sessionId: "ws:a",
    provider: "claude",
    ownAccount: false,
    canAsk: true,
    working: false,
    installed: ["claude", "codex", "gemini"],
    openTabs: [],
    ...patch,
  };
}

const warning: UsageLimitWarning = {
  id: "w1",
  profileId: "default",
  provider: "claude",
  level: "near",
  windowLabel: "5-hour",
  usedPercent: 94,
  since: "2026-11-20T10:00:00.000Z",
  sessions: [{ sessionId: "ws:a", workspaceId: "ws", snapshot: ".strideterm/handoffs/snap" }],
  managedSessions: 0,
  alternatives: [{ provider: "codex", usedPercent: 10 }],
};

function payload(panels: string[], extra: Record<string, unknown> = {}): StatePayload {
  return {
    appState: {
      activeProfileId: "default",
      workspaces: [{ id: "ws", name: "Web", panels: panels.map((id) => ({ id, title: `Tab ${id}` })) }],
    },
    usageWarnings: { active: [] },
    operations: { running: [], lastResults: [] },
    ...extra,
  } as unknown as StatePayload;
}

async function open(sourceSessionIds = ["ws:a"]) {
  const wrapper = mount(AgentHandoffDialog, {
    props: { sourceSessionIds },
    global: { provide: { [apiKey as symbol]: { getAgentHandoffOptions, startAgentHandoff } } },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

const sent = () => startAgentHandoff.mock.calls.map(([input]) => input as StartAgentHandoffInput);
const submit = async (wrapper: Awaited<ReturnType<typeof open>>) => {
  await wrapper.get("form").trigger("submit");
  await flushPromises();
};

beforeEach(() => {
  setActivePinia(createPinia());
  window.localStorage.clear();
  getAgentHandoffOptions
    .mockReset()
    .mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve(options({ sessionId })));
  startAgentHandoff.mockReset().mockResolvedValue({ started: true, operationId: "op-1", replayed: false });
  showError = vi.spyOn(useNotificationStore(), "showError").mockImplementation(() => undefined as never);
  useAppStore().payload = payload(["a", "b"]);
});

describe("AgentHandoffDialog", () => {
  it("never preselects a warned agent, takes the alternative and names a saved snapshot", async () => {
    useAppStore().payload = payload(["a"], { usageWarnings: { active: [warning] } });
    // Without the warning's alternative the first agent other than the source would be Gemini.
    getAgentHandoffOptions.mockResolvedValue(options({ installed: ["claude", "gemini", "codex"] }));
    const wrapper = await open();
    const select = wrapper.getComponent(CustomSelect).props() as {
      modelValue: string;
      options: Array<{ label: string }>;
    };
    expect(select.modelValue).toBe("codex");
    expect(select.options[0]!.label).toBe("Claude Code (same limit, 94% used)");
    expect(wrapper.get('[data-testid="handoff-snapshot-note"]').text()).toContain(".strideterm/handoffs/snap");
    expect(wrapper.text()).toContain("strIDEterm sends one message to the agent");
  });

  it("sends the chosen model and effort, and drops them with another agent", async () => {
    const wrapper = await open();
    const select = (label: string) =>
      wrapper
        .findAllComponents(CustomSelect)
        .find((item) => (item.props() as { ariaLabel?: string }).ariaLabel === label);
    const model = wrapper.getComponent(ModelCombobox);
    model.vm.$emit("update:modelValue", "gpt-6.1-sol");
    select("Effort")!.vm.$emit("update:modelValue", "ultra");
    await nextTick();
    select("Agent for the new tab")!.vm.$emit("update:modelValue", "gemini");
    await nextTick();
    expect(model.props()).toMatchObject({ modelValue: "" });
    expect(select("Effort")).toBeUndefined();

    select("Agent for the new tab")!.vm.$emit("update:modelValue", "codex");
    await nextTick();
    model.vm.$emit("update:modelValue", "not a model");
    await nextTick();
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
    model.vm.$emit("update:modelValue", "gpt-6.1-sol");
    select("Effort")!.vm.$emit("update:modelValue", "high");
    await nextTick();
    await submit(wrapper);
    expect(() => startAgentHandoffSchema.parse(sent()[0])).not.toThrow();
    expect(sent()[0]!.target).toEqual({ kind: "new-tab", provider: "codex", model: "gpt-6.1-sol", effort: "high" });
  });

  it("offers another account of the same agent without the limit of the default one", async () => {
    useAppStore().payload = payload(["a", "b", "c"], { usageWarnings: { active: [warning] } });
    const tab = (id: string, ownAccount: boolean) =>
      ({ sessionId: `ws:${id}`, title: `Tab ${id}`, provider: "claude", ownAccount }) as const;
    getAgentHandoffOptions.mockResolvedValue(options({ openTabs: [tab("b", false), tab("c", true)] }));
    const wrapper = await open();
    await wrapper.get('input[value="open-tab"]').setValue();
    const select = wrapper.getComponent(CustomSelect).props() as {
      modelValue: string;
      options: Array<{ label: string }>;
    };
    expect(select.modelValue).toBe("ws:c");
    expect(select.options.map((option) => option.label)).toEqual([
      "Tab b · Claude Code (same limit, 94% used)",
      "Tab c · Claude Code (own account)",
    ]);
  });

  it("says when the limit of the tab comes back, but not a limit of other tabs", async () => {
    const other = { ...warning, id: "w2", windowLabel: "weekly", sessions: [{ sessionId: "ws:b", workspaceId: "ws" }] };
    const resetsAt = Date.now() + 2 * 60 * 60_000;
    useAppStore().payload = payload(["a", "b"], { usageWarnings: { active: [{ ...warning, resetsAt }, other] } });
    const wrapper = await open();
    const lines = wrapper.findAll('[data-testid="handoff-limit"]').map((line) => line.text());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Claude 5-hour limit 94% used\. Resets .+/u);
  });

  it("names the model of a scoped limit and still does not preselect that agent", async () => {
    useAppStore().payload = payload(["a"], {
      usageWarnings: { active: [{ ...warning, provider: "codex", scope: "Spark", usedPercent: 100 }] },
    });
    getAgentHandoffOptions.mockResolvedValue(options({ installed: ["codex"] }));
    const wrapper = await open();
    const select = wrapper.getComponent(CustomSelect).props() as {
      modelValue: string;
      options: Array<{ label: string }>;
    };
    expect(select.modelValue).toBe("");
    expect(select.options[0]!.label).toBe("Codex CLI (limit for Spark, 100% used)");
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
  });

  it("sends a valid request and then follows the run until the outcome", async () => {
    const wrapper = await open();
    await wrapper.get("textarea").setValue("  Finish it  ");
    await submit(wrapper);
    expect(() => startAgentHandoffSchema.parse(sent()[0])).not.toThrow();
    expect(sent()[0]).toMatchObject({ mode: "ask", target: { kind: "new-tab", provider: "codex" }, note: "Finish it" });
    expect(wrapper.emitted("cancel")).toBeUndefined();
    expect(wrapper.text()).toContain("Starting…");

    useAppStore().payload = payload(["b"], {
      operations: {
        running: [{ operationId: "op-1", step: "waiting-permission" }],
        lastResults: [],
      },
    });
    await nextTick();
    // The source tab closed meanwhile: its row stays, under the title it had.
    expect(wrapper.text()).toContain("Tab a · Web");
    expect(wrapper.text()).toContain("The agent asks for permission.");

    await wrapper.get(".agent-handoff__skip").trigger("click");
    await flushPromises();
    expect(sent()[1]).toMatchObject({ mode: "snapshot", target: sent()[0]!.target, note: "Finish it" });
    expect(sent()[1]!.idempotencyKey).toBe(sent()[0]!.idempotencyKey);
    expect(wrapper.find(".agent-handoff__skip").exists()).toBe(false);

    useAppStore().reportOperationFinished({
      operationId: "op-1",
      kind: "agent.handoff",
      profileId: "default",
      finishedAt: "2026-11-20T10:05:00.000Z",
      error: { code: "failed", message: "The new tab could not be started." },
    });
    await nextTick();
    expect(wrapper.text()).toContain("The new tab could not be started.");
  });

  async function finishedHandoff() {
    const wrapper = await open();
    await submit(wrapper);
    expect(wrapper.find('[data-testid="handoff-running-note"]').exists()).toBe(true);
    expect(wrapper.find(".agent-handoff__open").exists()).toBe(false);
    await finish();
    return wrapper;
  }

  async function finish() {
    useAppStore().reportOperationFinished({
      operationId: "op-1",
      kind: "agent.handoff",
      profileId: "default",
      finishedAt: "2026-11-20T10:05:00.000Z",
      result: {
        sourceSessionId: "ws:a",
        sourceProvider: "claude",
        directory: ".strideterm/handoffs/one",
        summary: true,
        target: "new-tab",
        targetSessionId: "ws:b",
        targetProvider: "codex",
      },
    });
    await flushPromises();
  }

  it("follows the work to the new tab by itself when no summary was asked for", async () => {
    const store = useAppStore();
    vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue(undefined);
    const activate = vi.spyOn(store, "activateView").mockResolvedValue(undefined);
    const wrapper = await open();
    await wrapper.get(".agent-handoff__ask").setValue(false);
    await submit(wrapper);
    expect(wrapper.emitted("cancel")).toBeUndefined();
    await finish();
    expect(activate).toHaveBeenCalledExactlyOnceWith("ws:b");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.unmount();
  });

  it("does not move a user who closed the dialog before the new tab started", async () => {
    const activate = vi.spyOn(useAppStore(), "activateView").mockResolvedValue(undefined);
    const wrapper = await open();
    await wrapper.get(".agent-handoff__ask").setValue(false);
    await submit(wrapper);
    wrapper.unmount();
    await finish();
    expect(activate).not.toHaveBeenCalled();
  });

  it("does not move the user by itself after a summary", async () => {
    const activate = vi.spyOn(useAppStore(), "activateView").mockResolvedValue(undefined);
    const wrapper = await finishedHandoff();
    expect(activate).not.toHaveBeenCalled();
    expect(wrapper.emitted("cancel")).toBeUndefined();
    wrapper.unmount();
  });

  it("leads to the new tab once the handoff is done", async () => {
    const store = useAppStore();
    const workspace = vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue(undefined);
    const activate = vi.spyOn(store, "activateView").mockResolvedValue(undefined);
    const wrapper = await finishedHandoff();
    expect(wrapper.get("h2").text()).toBe("Handed over to Codex CLI");
    expect(wrapper.find('[data-testid="handoff-running-note"]').exists()).toBe(false);
    const button = wrapper.get(".agent-handoff__open");
    expect(document.activeElement).toBe(button.element);
    await button.trigger("click");
    await flushPromises();
    expect(workspace).toHaveBeenCalledWith("ws");
    expect(activate).toHaveBeenCalledWith("ws:b");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.unmount();
  });

  it("says why the new tab could not be opened, and hides the button once that tab is closed", async () => {
    const store = useAppStore();
    vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue(undefined);
    vi.spyOn(store, "activateView").mockRejectedValue(new Error("The tab is gone."));
    const wrapper = await finishedHandoff();
    await wrapper.get(".agent-handoff__open").trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("The tab is gone.");
    expect(showError).toHaveBeenCalledWith("Could not open the Codex CLI tab", expect.any(Error), {
      workspaceId: "ws",
    });
    expect(wrapper.emitted("cancel")).toBeUndefined();
    store.payload = payload(["a"]);
    await nextTick();
    expect(wrapper.find(".agent-handoff__open").exists()).toBe(false);
    wrapper.unmount();
  });

  it("opens on the running step when it is reopened", async () => {
    const first = await open();
    await submit(first);
    first.unmount();
    useAppStore().payload = payload(["a"], {
      operations: { running: [{ operationId: "op-1", step: "waiting-turn" }], lastResults: [] },
    });
    getAgentHandoffOptions.mockClear();
    const second = await open();
    expect(second.text()).toContain("Waiting for the agent to finish its turn…");
    expect(getAgentHandoffOptions).not.toHaveBeenCalled();
  });

  it("closes at once when several tabs are handed over without a summary", async () => {
    const wrapper = await open(["ws:a", "ws:b"]);
    await wrapper.get(".agent-handoff__ask").setValue(false);
    await submit(wrapper);
    expect(sent()).toHaveLength(2);
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });

  async function savedFiles(summary: boolean, tabFolder?: string) {
    const store = useAppStore();
    const state = payload(["a"]);
    state.appState.workspaces[0]!.cwd = "/work/my web/";
    if (tabFolder) state.appState.workspaces[0]!.panels[0]!.cwd = tabFolder;
    store.payload = state;
    const wrapper = await open();
    await wrapper.get('input[value="files"]').setValue();
    await wrapper.get(".agent-handoff__ask").setValue(summary);
    await submit(wrapper);
    expect(sent()[0]).toMatchObject({ mode: summary ? "ask" : "snapshot", target: { kind: "files" } });
    store.reportOperationFinished({
      operationId: "op-1",
      kind: "agent.handoff",
      profileId: "default",
      finishedAt: "2026-11-20T10:05:00.000Z",
      result: {
        sourceSessionId: "ws:a",
        sourceProvider: "claude",
        directory: ".strideterm/handoffs/one",
        summary,
        target: "files",
      },
    });
    await flushPromises();
    return wrapper;
  }

  it("offers the message for the next agent once the files are saved", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    try {
      const wrapper = await savedFiles(true);
      expect(wrapper.text()).toContain("The files are ready.");
      const copy = wrapper.get(".agent-handoff__copy");
      expect(document.activeElement).toBe(copy.element);
      await copy.trigger("click");
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toBe("The message could not be copied.");
      expect(showError).toHaveBeenCalled();
      await copy.trigger("click");
      await flushPromises();
      expect(copy.text()).toBe("Copied");
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      const directory = '"/work/my web/.strideterm/handoffs/one"';
      expect(writeText.mock.lastCall![0]).toContain(`Read ${directory}/SNAPSHOT.md and ${directory}/HANDOFF.md first.`);
      wrapper.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["/work/my web/packages/api", true],
    ["/work/my web-other", false],
    ["~/elsewhere", false],
  ])("offers to open the file of a tab in %s: %s", async (folder, offered) => {
    const wrapper = await savedFiles(true, folder);
    expect(wrapper.find(".agent-handoff__file").exists()).toBe(offered);
    expect(wrapper.find(".agent-handoff__copy").exists()).toBe(true);
    wrapper.unmount();
  });

  it("opens the saved file in the Files tab and stays open when that fails", async () => {
    vi.spyOn(useAppStore(), "activateWorkspaceInGrid").mockResolvedValue(undefined);
    ensureFilesTab.mockResolvedValue(undefined);
    openPathInFilesTab.mockResolvedValueOnce("outside").mockResolvedValue("opened");
    const wrapper = await savedFiles(false);
    const button = wrapper.get(".agent-handoff__file");
    expect(button.text()).toBe("Open SNAPSHOT.md");
    await button.trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("cannot show");
    expect(wrapper.emitted("cancel")).toBeUndefined();
    await button.trigger("click");
    await flushPromises();
    expect(openPathInFilesTab).toHaveBeenLastCalledWith("ws", "/work/my web/.strideterm/handoffs/one/SNAPSHOT.md", {
      line: 1,
    });
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.unmount();
  });

  it("keeps the dialog open for the failed ones and does not restart the others", async () => {
    startAgentHandoff.mockImplementation((input: StartAgentHandoffInput) =>
      input.sessionId === "ws:b"
        ? Promise.reject(new Error("Error invoking remote method 'agent-handoff:start': Error: Tab is not running."))
        : Promise.resolve({ started: true, operationId: "op-a", replayed: false }),
    );
    const wrapper = await open(["ws:a", "ws:b"]);
    expect(wrapper.find('input[value="open-tab"]').exists()).toBe(false);
    await submit(wrapper);
    expect(wrapper.text()).toContain("Not started: Tab b · Web.");
    expect(wrapper.text()).toContain("Tab is not running.");
    expect(showError).toHaveBeenCalledWith("Could not hand over Tab b · Web", expect.any(Error), { workspaceId: "ws" });
    expect(wrapper.emitted("cancel")).toBeUndefined();

    await submit(wrapper);
    expect(sent().map((input) => input.sessionId)).toEqual(["ws:a", "ws:b", "ws:b"]);
    expect(sent()[2]!.idempotencyKey).toBe(sent()[1]!.idempotencyKey);
  });

  it("leaves out a source that closes while the dialog is open", async () => {
    const wrapper = await open(["ws:a", "ws:b"]);
    useAppStore().payload = payload(["a"]);
    await nextTick();
    expect(wrapper.text()).toContain("This tab was closed.");
    await submit(wrapper);
    expect(sent().map((input) => input.sessionId)).toEqual(["ws:a"]);
  });

  it("disables asking with the reason and warns that the agent keeps working", async () => {
    getAgentHandoffOptions.mockResolvedValue(
      options({ canAsk: false, askUnavailable: "Turn on Claude hooks in Settings.", working: true }),
    );
    const wrapper = await open();
    expect(wrapper.get(".agent-handoff__ask").attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("Turn on Claude hooks in Settings.");
    expect(wrapper.text()).toContain("will keep working in the same folder");
  });

  it("reports options that cannot be loaded and offers no submit", async () => {
    getAgentHandoffOptions.mockRejectedValue(new Error("This tab is not running."));
    const wrapper = await open();
    expect(wrapper.text()).toContain("This tab is not running.");
    expect(showError).toHaveBeenCalled();
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
  });
});
