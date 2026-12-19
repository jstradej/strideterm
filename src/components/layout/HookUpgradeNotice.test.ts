import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transport } from "../../transport.js";
import HookUpgradeNotice from "./HookUpgradeNotice.vue";

const partial = { status: "partial", registered: ["Stop"], missingHooks: ["SessionStart", "Interrupt"] };
const wrappers: Array<{ unmount: () => void }> = [];
async function render(api: Partial<Transport>) {
  const wrapper = mount(HookUpgradeNotice, { props: { api: api as Transport } });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  localStorage.clear();
});
describe("hook upgrade notice", () => {
  it("only offers upgrades to existing local installations and never changes configuration", async () => {
    const configure = vi.fn();
    const api = {
      getCodexHookStatus: vi.fn().mockResolvedValue(partial),
      configureCodexHook: configure,
      getClaudeHookStatus: vi.fn().mockResolvedValue({ status: "configured" }),
      getGeminiHookStatus: vi.fn().mockRejectedValue(new Error("unavailable")),
      getCopilotHookStatus: vi.fn().mockResolvedValue({ status: "not-configured" }),
    };
    expect((await render({ ...api, isRemote: true })).text()).toBe("");
    expect(api.getCodexHookStatus).not.toHaveBeenCalled();
    const wrapper = await render(api);
    expect(wrapper.text()).toContain("Codex CLI");
    expect(wrapper.text()).not.toContain("Claude Code");
    expect(wrapper.text()).toContain("2 missing hooks");
    await wrapper.get(".hook-upgrade__open").trigger("click");
    expect(wrapper.emitted("review")).toHaveLength(1);
    expect(configure).not.toHaveBeenCalled();
    expect((await render(api)).text()).toBe("");
  });

  it("respects dismissal across windows until the required event set changes", async () => {
    const status = vi.fn().mockResolvedValue(partial);
    const api = { getClaudeHookStatus: status };
    const first = await render(api);
    const second = await render(api);
    await first.get(".hook-upgrade__dismiss").trigger("click");
    window.dispatchEvent(new StorageEvent("storage"));
    await flushPromises();
    expect(second.text()).toBe("");
    expect(first.emitted("review")).toBeUndefined();
    status.mockResolvedValue({ ...partial, registered: ["Stop", "Interrupt"], missingHooks: ["SessionStart"] });
    expect((await render(api)).text()).toBe("");
    status.mockResolvedValue({ ...partial, missingHooks: ["SessionStart", "Interrupt", "TaskCreated"] });
    expect((await render(api)).text()).toContain("Claude Code");
  });
});
