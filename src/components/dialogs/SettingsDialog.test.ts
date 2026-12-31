import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import SettingsDialog from "./SettingsDialog.vue";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";

type AnySettings = Record<string, unknown>;

beforeEach(() => setActivePinia(createPinia()));

async function mountDialog(
  settings: AnySettings = {},
  apiOverrides: AnySettings = {},
  options: {
    initialTab?: string;
    mountGitTab?: boolean;
    mountSshTab?: boolean;
    mountTemplatesTab?: boolean;
    tabTemplates?: Array<Record<string, unknown>>;
    persistSettings?: (patch: AnySettings) => Promise<void>;
  } = {},
) {
  vi.spyOn(useAppStore(), "persistSettings").mockImplementation(options.persistSettings ?? (async () => {}));
  const wrapper = mount(SettingsDialog, {
    props: { settings, initialTab: options.initialTab, tabTemplates: options.tabTemplates },
    global: {
      provide: {
        [apiKey]: {
          getAgentNotifyHookStatus: async () => ({}),
          getAgentNotifyHookMetrics: async () => null,
          ...apiOverrides,
        },
      },
      stubs: {
        SettingsHookProviderSection: true,
        CustomSelect: true,
        SettingsTemplatesTab: options.mountTemplatesTab ? false : true,
        SettingsGitTab: options.mountGitTab ? false : true,
        SettingsSshTab: !options.mountSshTab,
        SettingsTelegramTab: true,
        SettingsAboutTab: true,
        JiraInboxPane: true,
      },
    },
  });
  await wrapper.vm.$nextTick();
  return wrapper;
}

function mountNotificationSettings(settings: AnySettings) {
  return mountDialog(settings, {}, { initialTab: "notifications" });
}

function mountAgentSettings(settings: AnySettings, api: AnySettings = {}) {
  return mountDialog(settings, api, { initialTab: "agents" });
}

function findAgentsOnlyCheckbox(wrapper: VueWrapper) {
  const labels = wrapper.findAll("label.settings-check__row");
  const target = labels.find((label) => label.text().includes("Notify only from AI agents"));
  if (!target) throw new Error("Agents-only checkbox not found");
  return target.find('input[type="checkbox"]');
}

function persistMock() {
  return vi.mocked(useAppStore().persistSettings);
}
async function waitForSave() {
  await vi.waitFor(() => expect(persistMock()).toHaveBeenCalled());
  await flushPromises();
}
function lastSavedPayload() {
  return persistMock().mock.lastCall![0];
}
function lastSavedNotifications() {
  return lastSavedPayload().notifications as Record<string, unknown>;
}

describe("SettingsDialog — notifications.agentsOnly", () => {
  test.each([undefined, true, false])("OSC 7501 program status defaults on and persists %s", async (initial) => {
    const wrapper = await mountNotificationSettings({ notifications: { programStatus: initial } });
    const checkbox = wrapper.get<HTMLInputElement>('input[aria-describedby="program-status-help"]');
    expect(checkbox.element.checked).toBe(initial !== false);
    expect(wrapper.text()).toContain("separate from agent hooks");
    await checkbox.setValue(initial === false);
    await waitForSave();
    expect(lastSavedNotifications().programStatus).toBe(initial === false);
    wrapper.unmount();
  });

  test.each([undefined, true, false])("the agent topic setting defaults on and persists %s", async (initial) => {
    const wrapper = await mountNotificationSettings({ notifications: { agentTopic: initial } });
    const checkbox = wrapper.get<HTMLInputElement>('input[aria-describedby="agent-topic-help"]');
    expect(checkbox.element.checked).toBe(initial !== false);
    await checkbox.setValue(initial === false);
    await waitForSave();
    expect(lastSavedNotifications().agentTopic).toBe(initial === false);
    wrapper.unmount();
  });

  test("invalid timers name the field without offering a pointless retry and cooldown accepts zero", async () => {
    const wrapper = await mountNotificationSettings({});
    const fields = wrapper.findAll('input[type="number"]');
    await fields[0].setValue("0");
    await wrapper.findAll(".settings-tab-btn")[0].trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("Prompt quiet");
    expect(wrapper.find(".settings-save-error button").exists()).toBe(false);
    expect(persistMock()).not.toHaveBeenCalled();
    await fields[0].setValue("500");
    await fields[3].setValue("0");
    await wrapper.findAll(".settings-tab-btn")[0].trigger("click");
    await flushPromises();
    expect(lastSavedNotifications()).toEqual({ promptQuietMs: 500, alertCooldownMs: 0 });
    expect(wrapper.get(".settings-save-status").text()).toBe("Changes save automatically");
    wrapper.unmount();
  });

  test.each(["granted", "denied"] as const)(
    "requests browser permission only after a click and explains %s",
    async (result) => {
      const requestPermission = vi.fn().mockResolvedValue(result);
      vi.stubGlobal("Notification", { permission: "default", requestPermission });
      try {
        const wrapper = await mountNotificationSettings({});
        const enable = wrapper.findAll("button").find((button) => button.text() === "Enable browser notifications")!;
        expect(requestPermission).not.toHaveBeenCalled();
        await enable.trigger("click");
        await flushPromises();
        expect(requestPermission).toHaveBeenCalledOnce();
        expect(wrapper.text()).toContain(
          result === "granted" ? "This browser can show notifications" : "this site's permissions",
        );
        wrapper.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  test.each([undefined, true])("saves the background activity preference from %s", async (initial) => {
    const wrapper = await mountNotificationSettings({ notifications: { notifyOnActivity: initial } });
    const checkbox = wrapper.get<HTMLInputElement>('input[aria-describedby="notify-activity-help"]');
    expect(checkbox.element.checked).toBe(initial === true);
    await checkbox.setValue(initial !== true);
    await waitForSave();
    expect(lastSavedNotifications().notifyOnActivity).toBe(initial !== true);
    wrapper.unmount();
  });

  test("checkbox reflects initial value true", async () => {
    const wrapper = await mountNotificationSettings({ notifications: { agentsOnly: true } });
    const checkbox = findAgentsOnlyCheckbox(wrapper);
    expect((checkbox.element as HTMLInputElement).checked).toBe(true);
  });

  test("checkbox reflects initial value false", async () => {
    const wrapper = await mountNotificationSettings({ notifications: { agentsOnly: false } });
    const checkbox = findAgentsOnlyCheckbox(wrapper);
    expect((checkbox.element as HTMLInputElement).checked).toBe(false);
  });

  test("checkbox defaults to checked when settings omit agentsOnly", async () => {
    const wrapper = await mountNotificationSettings({ notifications: {} });
    const checkbox = findAgentsOnlyCheckbox(wrapper);
    expect((checkbox.element as HTMLInputElement).checked).toBe(true);
  });

  test("toggling the checkbox round-trips through autosave (false -> true)", async () => {
    const wrapper = await mountNotificationSettings({ notifications: { agentsOnly: false } });
    const checkbox = findAgentsOnlyCheckbox(wrapper);
    await checkbox.setValue(true);
    await waitForSave();
    expect(lastSavedNotifications().agentsOnly).toBe(true);
  });

  test("toggling the checkbox round-trips through autosave (true -> false)", async () => {
    const wrapper = await mountNotificationSettings({ notifications: { agentsOnly: true } });
    const checkbox = findAgentsOnlyCheckbox(wrapper);
    await checkbox.setValue(false);
    await waitForSave();
    expect(lastSavedNotifications().agentsOnly).toBe(false);
  });

  test("sends only the changed preference so other clients keep their notification choices", async () => {
    const wrapper = await mountDialog(
      { notifications: { promptQuietMs: 1200, agentsOnly: true } },
      {},
      { initialTab: "notifications" },
    );
    await findAgentsOnlyCheckbox(wrapper).setValue(false);
    await waitForSave();
    expect(lastSavedPayload()).toEqual({ notifications: { agentsOnly: false } });
  });
});

describe("SettingsDialog — Git preferences", () => {
  test("saves Git action preferences without the retired shell toggle", async () => {
    const wrapper = await mountDialog(
      { git: { ui: { newView: false, showAllActions: true } } },
      {},
      { initialTab: "git", mountGitTab: true },
    );
    const checkbox = wrapper.find('input[type="checkbox"]');
    expect((checkbox.element as HTMLInputElement).checked).toBe(true);
    await checkbox.setValue(false);
    await waitForSave();

    const git = lastSavedPayload().git as { ui: { showAllActions: boolean } };
    expect(git.ui).toEqual({ showAllActions: false });
  });
});

describe("SettingsDialog — concurrent preference edits", () => {
  test("writes only the changed path-opener field after a concurrent settings snapshot", async () => {
    const wrapper = await mountDialog(
      { externalPathOpener: { mode: "command", command: "" } },
      { isRemote: false },
      { initialTab: "terminal-links" },
    );
    const command = wrapper.get(".path-opener-command input");
    await command.setValue("nvim ${path}");

    useAppStore().payload = {
      appState: { settings: { externalPathOpener: { mode: "internal", command: "" } } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    await flushPromises();
    await waitForSave();

    expect(lastSavedPayload().externalPathOpener).toEqual({ command: "nvim ${path}" });
  });

  test("sends an acknowledged template base so the backend can preserve concurrent edits", async () => {
    const base = [
      { id: "one", title: "One", command: "one", icon: "1" },
      { id: "two", title: "Two", command: "two", icon: "2" },
    ];
    const remote = [
      { ...base[0], icon: "remote" },
      base[1],
      { id: "three", title: "Three remote", command: "three", icon: "3" },
    ];
    const canonical = [{ ...remote[0], title: "One local" }, ...remote.slice(1)];
    const wrapper = await mountDialog(
      {},
      {},
      {
        initialTab: "templates",
        mountTemplatesTab: true,
        tabTemplates: base,
        persistSettings: async () => {
          useAppStore().payload = {
            appState: { settings: {}, tabTemplates: canonical },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any;
        },
      },
    );
    await wrapper.get('input[placeholder="Title"]').setValue("One local");
    useAppStore().payload = {
      appState: { settings: {}, tabTemplates: remote },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    await flushPromises();
    await waitForSave();

    expect(lastSavedPayload().tabTemplates).toMatchObject([{ id: "one", title: "One local" }, base[1]]);
    expect(lastSavedPayload().tabTemplatesBase).toEqual(base);
    expect(wrapper.findAll(".template-row")).toHaveLength(3);
    expect((wrapper.findAll('input[placeholder="Title"]')[0].element as HTMLInputElement).value).toBe("One local");
    expect(wrapper.findAll(".template-icon")[0].text()).toBe("remote");
    wrapper.unmount();
  });

  test("keeps a second edit and adopts the merged snapshot after the first write finishes", async () => {
    const base = [
      { id: "one", title: "One", command: "one", icon: "1" },
      { id: "two", title: "Two", command: "two", icon: "2" },
    ];
    const mergedFirst = [
      { ...base[0], title: "One local" },
      base[1],
      { id: "three", title: "Three remote", command: "three", icon: "3" },
    ];
    const mergedSecond = [{ ...mergedFirst[0], command: "one second edit" }, ...mergedFirst.slice(1)];
    let finishFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => (finishFirst = resolve));
    let calls = 0;
    const persistSettings = vi.fn(async () => {
      calls++;
      if (calls === 1) await firstWrite;
      useAppStore().payload = {
        appState: { settings: {}, tabTemplates: calls === 1 ? mergedFirst : mergedSecond },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any;
    });
    const wrapper = await mountDialog(
      {},
      {},
      {
        initialTab: "templates",
        mountTemplatesTab: true,
        tabTemplates: base,
        persistSettings,
      },
    );
    await wrapper.get('input[placeholder="Title"]').setValue("One local");
    await vi.waitFor(() => expect(persistMock()).toHaveBeenCalledTimes(1));
    await wrapper.get('input[placeholder="Command"]').setValue("one second edit");
    finishFirst();
    await vi.waitFor(() => expect(persistMock()).toHaveBeenCalledTimes(2));
    await flushPromises();

    expect(wrapper.findAll(".template-row")).toHaveLength(3);
    expect((wrapper.findAll('input[placeholder="Title"]')[0].element as HTMLInputElement).value).toBe("One local");
    expect((wrapper.findAll('input[placeholder="Command"]')[0].element as HTMLInputElement).value).toBe(
      "one second edit",
    );
    expect(wrapper.findAll(".template-icon")[0].text()).toBe("1");
    wrapper.unmount();
  });
});

describe("SettingsDialog — section navigation", () => {
  test("a section selected during a slow write supersedes an earlier Back action", async () => {
    let acknowledge!: () => void;
    const wrapper = await mountDialog(
      { palette: "forest" },
      {},
      {
        persistSettings: () =>
          new Promise<void>((done) => {
            acknowledge = done;
          }),
      },
    );
    await wrapper.get('[data-palette-option="winter"]').trigger("click");
    await wrapper.get(".settings-sidebar__back").trigger("click");
    await wrapper
      .findAll(".settings-tab-btn")
      .find((tab) => tab.text() === "Terminal")!
      .trigger("click");
    acknowledge();
    await flushPromises();
    expect(wrapper.get("h1").text()).toBe("Terminal font size");
    expect(wrapper.emitted("cancel")).toBeUndefined();
    wrapper.unmount();
  });

  test("a phone can inspect hook status without any installation or approval controls", async () => {
    vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(true);
    const getClaudeHookStatus = vi.fn().mockResolvedValue({ status: "configured" });
    const wrapper = await mountAgentSettings(
      { notifications: { agentHook: false } },
      { isRemote: true, getClaudeHookStatus },
    );
    await flushPromises();
    expect(getClaudeHookStatus).toHaveBeenCalledOnce();
    expect(wrapper.findAll(".hook-status-badge")).toHaveLength(5);
    expect(wrapper.get(".hook-status-badge").text()).toBe("Configured");
    expect(wrapper.find(".settings-page-body input").exists()).toBe(false);
    expect(wrapper.find(".settings-page-body button").exists()).toBe(false);
    wrapper.unmount();
  });

  test("a phone saves only the Git preference it edits", async () => {
    vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(true);
    const wrapper = await mountDialog({}, { isRemote: true }, { initialTab: "git", mountGitTab: true });
    await wrapper.get(".settings-page-body input[type=checkbox]").setValue(true);
    await waitForSave();
    expect(lastSavedPayload()).toEqual({ git: { ui: { showAllActions: true } } });
    wrapper.unmount();
  });

  test("phone appearance survives reopen and writes no host settings", async () => {
    vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(true);
    const hook = vi.fn();
    const api = { isRemote: true, getAgentNotifyHookStatus: hook, setAutomationsPaused: vi.fn() };
    const settings = { palette: "forest", theme: "dark" };
    const wrapper = await mountDialog(settings, api, { initialTab: "credentials" });
    expect(wrapper.get("h1").text()).toBe("Appearance");
    expect(wrapper.findAll(".settings-tab-btn").map((tab) => tab.text())).toEqual([
      "Appearance",
      "Terminal",
      "Git",
      "Tab templates",
      "Notifications",
      "Agent hooks",
      "Automations",
      "About",
    ]);
    await wrapper.get('[data-palette-option="winter"]').trigger("click");
    await wrapper.get(".settings-sidebar__back").trigger("click");
    await flushPromises();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(persistMock()).not.toHaveBeenCalled();
    wrapper.unmount();
    const reopened = await mountDialog({ theme: "light", palette: "soft" }, api);
    expect(reopened.get('[data-palette-option="winter"]').attributes("aria-pressed")).toBe("true");
    expect(
      reopened
        .findAll(".theme-control__option")
        .find((button) => button.text() === "Light")!
        .attributes("aria-pressed"),
    ).toBe("true");
    expect(hook).not.toHaveBeenCalled();
    reopened.unmount();
    window.localStorage.removeItem("strideterm:mobileAppearance");
    document.documentElement.removeAttribute("data-palette");
    document.documentElement.removeAttribute("data-theme");
  });

  test("marks the current page in the section navigation", async () => {
    const wrapper = await mountDialog({}, { isRemote: false, listRemoteSessions: vi.fn(async () => []) });
    const tabs = wrapper.findAll(".settings-tab-btn");
    expect(tabs.map((tab) => tab.text().trim()).sort()).toEqual(
      [
        "Appearance",
        "Terminal",
        "Agent hooks",
        "Isolation",
        "Notifications",
        "Diagnostics",
        "Tab templates",
        "Git",
        "Jira",
        "GitHub",
        "GitLab",
        "Gitea",
        "Azure DevOps",
        "SSH",
        "Telegram",
        "Remote access",
        "About",
      ].sort(),
    );
    expect(tabs.find((tab) => tab.text().trim() === "Appearance")?.attributes("aria-current")).toBe("page");

    await tabs.find((tab) => tab.text().trim() === "SSH")!.trigger("click");
    await flushPromises();
    expect(tabs.find((tab) => tab.text().trim() === "SSH")?.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get('[aria-current="page"]').text()).toBe("Settings");
    expect(tabs.find((tab) => tab.text().trim() === "Appearance")?.attributes("aria-current")).toBeUndefined();
  });

  test("keeps an expanded section open while the user moves to another section", async () => {
    const wrapper = await mountDialog({}, { isRemote: false, listRemoteSessions: vi.fn(async () => []) });
    const tab = (label: string) =>
      wrapper.findAll(".settings-tab-btn").find((button) => button.text().trim() === label)!;

    await tab("SSH").trigger("click");
    await flushPromises();
    expect(tab("SSH").attributes("aria-expanded")).toBe("true");

    await tab("Git").trigger("click");
    await flushPromises();
    expect(tab("SSH").attributes("aria-expanded")).toBe("true");
    expect(tab("SSH").classes()).not.toContain("settings-tab-btn--current");
    expect(tab("Git").attributes("aria-current")).toBe("page");

    await tab("SSH").trigger("click");
    await flushPromises();
    expect(wrapper.get('[aria-current="page"]').text()).toBe("Settings");
    expect(tab("SSH").attributes("aria-expanded")).toBe("true");
    expect(tab("SSH").classes()).toContain("settings-tab-btn--current");

    await tab("SSH").trigger("click");
    await flushPromises();
    expect(tab("SSH").attributes("aria-expanded")).toBe("false");
    expect(tab("SSH").attributes("aria-current")).toBe("page");
  });

  test("the hooks hint on Notifications opens Agent hooks", async () => {
    const wrapper = await mountDialog({}, {}, { initialTab: "notifications" });
    await wrapper.get(".notifications-hooks-hint__link").trigger("click");
    await flushPromises();
    expect(wrapper.get('[aria-current="page"]').text()).toBe("Agent hooks");
  });
});

test.each([
  ["github", "GitHub", "openGitHubConnectionDialog", "deleteGitHubConnection"],
  ["gitlab", "GitLab", "openGitLabConnectionDialog", "deleteGitLabConnection"],
  ["gitea", "Gitea", "openGiteaConnectionDialog", "deleteGiteaConnection"],
  ["azure", "Azure DevOps", "openAzureConnectionDialog", "deleteAzureConnection"],
] as const)("manages %s connections only for the current profile", async (kind, label, openMethod, deleteMethod) => {
  const app = useAppStore();
  const open = vi.spyOn(app, openMethod).mockImplementation(() => undefined);
  const remove = vi.spyOn(app, deleteMethod).mockResolvedValue(undefined);
  const state = vi.spyOn(app, "providerState").mockReturnValue({
    connections: [
      { id: "local", label: "My account" },
      { id: "other", label: "Other account", profileId: "other" },
    ],
  });
  const wrapper = await mountDialog();
  await wrapper
    .findAll(".settings-tab-btn")
    .find((button) => button.text() === label)!
    .trigger("click");
  await flushPromises();
  expect(state).toHaveBeenCalledWith(kind);
  const panel = wrapper.get(".provider-connections");
  expect(panel.text()).toContain("My account");
  expect(panel.text()).not.toContain("Other account");
  for (const button of panel.findAll("button")) {
    await button.trigger("click");
    await flushPromises();
  }
  expect(open.mock.calls).toEqual([[""], ["local"]]);
  expect(remove).toHaveBeenCalledWith("local");
  wrapper.unmount();
});

describe("SettingsDialog — Jira connections", () => {
  test("opens the shared connection manager directly without requiring a Jira workspace", async () => {
    const wrapper = await mountDialog({}, {}, { initialTab: "jira" });
    expect(wrapper.get('[data-testid="jira-settings-connections"]').text()).not.toContain("No Jira workspace exists");
    expect(wrapper.get('[data-testid="jira-settings-connections"]').html()).toContain('connectionsonly="true"');
  });

  test("shows comment attribution on its own page", async () => {
    const wrapper = await mountDialog(
      { integrations: { jira: { commentAttribution: { enabled: true, text: "Hi {user}", position: "before" } } } },
      { isRemote: false, setJiraCommentAttribution: vi.fn() },
      { initialTab: "jira-comments" },
    );
    expect(wrapper.find('[data-testid="jira-settings-connections"]').exists()).toBe(false);
    const section = wrapper.get('[data-testid="jira-comment-attribution"]');
    expect(section.text()).toContain("Comment attribution for technical accounts");
    expect((section.get("textarea").element as HTMLTextAreaElement).value).toBe("Hi {user}");
  });
});

describe("SettingsDialog — remote access overview", () => {
  const mismatchHost = {
    id: "host-mac-1",
    label: "macmini.local",
    address: "macmini.local",
    port: 43444,
    hostPublicKey: "",
    pairedAt: 1,
    state: "version-mismatch",
    hostAppVersion: "2.4.1",
    localAppVersion: "2.4.2",
    profiles: [],
    checkedAt: 1,
  };
  const onlineHost = { ...mismatchHost, id: "host-nas-1", label: "nas.local", state: "online" };

  function seedStore(remoteAccess: Record<string, unknown> = {}) {
    const store = useAppStore();
    store.payload = {
      appState: { settings: { remoteAccess: { enabled: true, ...remoteAccess } } },
      remoteAccess: { enabled: true, urls: [], tunnel: {} },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    return store;
  }

  function overviewApi(overrides: AnySettings = {}) {
    return {
      isRemote: false,
      listRemoteSessions: vi.fn(async () => [{}, {}]),
      getPeerHostState: vi.fn(async () => ({
        hosting: { enabled: false, port: 43444 },
        instanceId: "x",
        hostName: "this",
        encryptionAvailable: true,
        listener: {},
        devices: [{ id: "d1" }],
        pending: [],
      })),
      ...overrides,
    };
  }

  afterEach(() => {
    delete (window as unknown as { strideterm?: unknown }).strideterm;
  });

  test("replaces the Mobile and Remote access tabs with one Remote access tab", async () => {
    const wrapper = await mountDialog({}, overviewApi({ createMobilePairingInvitation: vi.fn() }));
    const labels = wrapper.findAll(".settings-tab-btn").map((tab) => tab.text().trim());
    expect(labels.filter((label) => label === "Remote access")).toHaveLength(1);
    expect(labels).not.toContain("Mobile");
    wrapper.unmount();
  });

  test("is absent on a remote client, and Save never sends the session length", async () => {
    const wrapper = await mountDialog(
      { remoteAccess: { sessionIdleTtlMinutes: 777, sessionAbsoluteTtlMinutes: 9999 } },
      { isRemote: true },
    );
    expect(wrapper.findAll(".settings-tab-btn").some((tab) => tab.text().includes("Remote access"))).toBe(false);
    await wrapper.get('[data-palette-option="winter"]').trigger("click");
    await waitForSave();
    expect(lastSavedPayload()).not.toHaveProperty("remoteAccess");
    wrapper.unmount();
  });

  test("Save on the desktop no longer carries the session length", async () => {
    const wrapper = await mountDialog({ remoteAccess: { sessionIdleTtlMinutes: 600 } }, overviewApi());
    await wrapper.get('[data-palette-option="winter"]').trigger("click");
    await waitForSave();
    expect(lastSavedPayload()).not.toHaveProperty("remoteAccess");
    wrapper.unmount();
  });

  test("shows channel status, warnings on top and one row per attached host", async () => {
    seedStore({ paused: true });
    (window as unknown as { strideterm: unknown }).strideterm = {
      listPeerHosts: vi.fn(async () => [mismatchHost, onlineHost]),
    };
    const wrapper = await mountDialog({}, overviewApi(), { initialTab: "remote-access" });
    await flushPromises();
    const text = wrapper.get('[data-testid="remote-overview"]').text();
    expect(text).toContain("All remote access is paused.");
    expect(text).toContain("Hosting is off, but 1 desktop is paired.");
    expect(wrapper.get('[data-testid="remote-row-hosting"]').text()).toContain("Off · 1 paired desktop");
    expect(wrapper.get('[data-testid="remote-row-browser"]').text()).toContain("Sharing on · LAN · 2 active sessions");
    expect(wrapper.get('[data-testid="remote-row-host-host-mac-1"]').text()).toContain(
      "macmini.local · version mismatch (host 2.4.1, here 2.4.2)",
    );
    expect(wrapper.get('[data-testid="remote-row-host-host-nas-1"]').text()).toContain("nas.local · online");
    expect(wrapper.findAll(".remote-overview__warning").map((w) => w.text())).toEqual(
      expect.arrayContaining([expect.stringContaining("macmini.local: version mismatch (host 2.4.1, here 2.4.2)")]),
    );
    wrapper.unmount();
  });

  test("refreshes every attached host's link state when it opens", async () => {
    seedStore();
    const refreshPeerHost = vi.fn(async (hostId: string) => ({
      ...mismatchHost,
      id: hostId,
      state: "version-mismatch",
    }));
    (window as unknown as { strideterm: unknown }).strideterm = {
      listPeerHosts: vi.fn(async () => [mismatchHost, onlineHost]),
      refreshPeerHost,
    };
    const wrapper = await mountDialog({}, overviewApi(), { initialTab: "remote-access" });
    await flushPromises();
    expect(refreshPeerHost.mock.calls.map((call) => call[0]).sort()).toEqual(["host-mac-1", "host-nas-1"]);
    wrapper.unmount();
  });

  test("Open goes to the right tab as a layer over Settings, and back returns to Settings", async () => {
    const store = seedStore();
    store.openSettingsDialog();
    const wrapper = await mountDialog({}, overviewApi(), { initialTab: "remote-access" });
    await flushPromises();

    await wrapper
      .get('[data-testid="remote-row-hosting"]')
      .findAll("button")
      .find((button) => button.text() === "Open")!
      .trigger("click");
    expect(store.dialogLayers.map((layer) => layer.name)).toEqual(["SettingsDialog", "RemoteAccessDialog"]);
    expect(store.dialogLayers.at(-1)!.props).toMatchObject({ initialMode: "desktops" });
    (store.dialogLayers.at(-1)!.props.onClose as () => void)();
    expect(store.dialogLayers.map((layer) => layer.name)).toEqual(["SettingsDialog"]);

    await wrapper.get('[data-testid="remote-open-sessions"]').trigger("click");
    expect(store.dialogLayers.at(-1)!.props).toMatchObject({ initialMode: "lan", focusSessions: true });
    wrapper.unmount();
  });
});

describe("SettingsDialog — notifications.subagentCompletion", () => {
  function findSubagentCheckbox(wrapper: VueWrapper) {
    const labels = wrapper.findAll("label.settings-check__row");
    const target = labels.find((label) => label.text().includes("Notify on sub-agent completion"));
    if (!target) throw new Error("Sub-agent completion checkbox not found");
    return target.find('input[type="checkbox"]');
  }

  test("checkbox defaults to unchecked when settings omit subagentCompletion (opt-in)", async () => {
    const wrapper = await mountNotificationSettings({ notifications: {} });
    const checkbox = findSubagentCheckbox(wrapper);
    expect((checkbox.element as HTMLInputElement).checked).toBe(false);
  });

  test("checkbox reflects initial value true", async () => {
    const wrapper = await mountNotificationSettings({ notifications: { subagentCompletion: true } });
    const checkbox = findSubagentCheckbox(wrapper);
    expect((checkbox.element as HTMLInputElement).checked).toBe(true);
  });

  test("toggling the checkbox round-trips through autosave (false -> true)", async () => {
    const wrapper = await mountNotificationSettings({ notifications: { subagentCompletion: false } });
    const checkbox = findSubagentCheckbox(wrapper);
    await checkbox.setValue(true);
    await waitForSave();
    expect(lastSavedNotifications().subagentCompletion).toBe(true);
  });
});

describe("SettingsDialog — externalEditor", () => {
  test("input updates round-trip through autosave", async () => {
    const wrapper = await mountDialog({ externalEditor: "" }, {}, { initialTab: "terminal-links" });
    const input = wrapper.find('input[placeholder^="e.g. code, notepad++"]');
    expect(input.exists()).toBe(true);
    await input.setValue('"C:\\Program Files\\App\\app.exe"');
    await waitForSave();
    expect(lastSavedPayload().externalEditor).toBe('"C:\\Program Files\\App\\app.exe"');
  });
});

describe("SettingsDialog — untouched preferences", () => {
  test("shows the SSH storage migration notice without writing it back as a preference", async () => {
    const wrapper = await mountDialog(
      { ssh: { storagePolicyMigrationNotice: true, defaultLaunchVia: "ssh2" } },
      {},
      { initialTab: "ssh", mountSshTab: true },
    );
    expect(wrapper.text()).toContain("require encrypted storage by default");
    await wrapper.get(".ssh-advanced input[type=checkbox]").setValue(false);
    await wrapper.get(".settings-sidebar__back").trigger("click");
    await flushPromises();
    expect(lastSavedPayload()).toEqual({ ssh: { requireEncryptedStorage: false } });
    wrapper.unmount();
  });

  test("opening a page and returning leaves existing settings untouched", async () => {
    const wrapper = await mountDialog({ ssh: { allowSystemSshFallback: true, preferAgent: false } });
    await wrapper.get(".settings-sidebar__back").trigger("click");
    await flushPromises();
    expect(persistMock()).not.toHaveBeenCalled();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });
});

describe("SettingsDialog — terminalFontSize", () => {
  test("desktop: form initializes from terminalFontSizeLocal", async () => {
    const wrapper = await mountDialog({ terminalFontSizeLocal: 18 }, { isRemote: false }, { initialTab: "terminal" });
    const input = wrapper.find(".settings-input--narrow");
    expect((input.element as HTMLInputElement).value).toBe("18");
  });

  test("remote: form initializes from terminalFontSizeRemote", async () => {
    const wrapper = await mountDialog({ terminalFontSizeRemote: 20 }, { isRemote: true }, { initialTab: "terminal" });
    const input = wrapper.find(".settings-input--narrow");
    expect((input.element as HTMLInputElement).value).toBe("20");
  });

  test("desktop: Save emits terminalFontSizeLocal and not terminalFontSizeRemote", async () => {
    const wrapper = await mountDialog({ terminalFontSizeLocal: 16 }, { isRemote: false }, { initialTab: "terminal" });
    await wrapper.get(".settings-input--narrow").setValue("19");
    await waitForSave();
    const saved = lastSavedPayload();
    expect(saved).toHaveProperty("terminalFontSizeLocal", 19);
    expect(saved).not.toHaveProperty("terminalFontSizeRemote");
  });

  test("remote: Save emits terminalFontSizeRemote and not terminalFontSizeLocal", async () => {
    const wrapper = await mountDialog({ terminalFontSizeRemote: 22 }, { isRemote: true }, { initialTab: "terminal" });
    await wrapper.get(".settings-input--narrow").setValue("19");
    await waitForSave();
    const saved = lastSavedPayload();
    expect(saved).toHaveProperty("terminalFontSizeRemote", 19);
    expect(saved).not.toHaveProperty("terminalFontSizeLocal");
  });
});

describe("SettingsDialog — isolateNewWorkspaces", () => {
  const box = '[data-testid="isolate-new-workspaces"]';

  test("desktop: shows the stored value and saves a change", async () => {
    const wrapper = await mountDialog({ isolateNewWorkspaces: true }, { isRemote: false }, { initialTab: "isolation" });
    expect((wrapper.get(box).element as HTMLInputElement).checked).toBe(true);
    await wrapper.get(box).setValue(false);
    await waitForSave();
    expect(lastSavedPayload()).toHaveProperty("isolateNewWorkspaces", false);
  });

  test("desktop: defaults to off", async () => {
    const wrapper = await mountDialog({}, { isRemote: false }, { initialTab: "isolation" });
    expect((wrapper.get(box).element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.find('[role="group"][aria-label="Isolation"]').exists()).toBe(false);
  });

  test("a registry credential opens its editor under Isolation", async () => {
    const connection = {
      id: "maven-1",
      label: "Private Maven",
      kind: "maven",
      url: "https://registry.example.test/maven/",
      mode: "mirror",
      authKind: "basic",
    };
    const wrapper = await mountDialog(
      { integrations: { registry: { connections: [connection] } } },
      {
        listCredentials: vi.fn(async () => ({ rows: [], encryptionAvailable: true })),
        saveRegistryConnection: vi.fn(),
      },
      { initialTab: "credentials" },
    );
    wrapper.findComponent({ name: "SettingsCredentialsTab" }).vm.$emit("change", {
      system: "registry",
      ownerId: connection.id,
    });
    await flushPromises();
    expect(wrapper.get('[aria-expanded="true"].settings-tab-btn').text()).toBe("Isolation");
    expect(wrapper.get('[aria-current="page"]').text()).toBe("Registries");
    expect(wrapper.get<HTMLInputElement>('[data-testid="registry-label"]').element.value).toBe(connection.label);
    expect(wrapper.find(box).exists()).toBe(false);
    expect(wrapper.find(".settings-save-status").exists()).toBe(false);
    wrapper.unmount();
  });

  test("remote: no checkbox, and a save never carries the key", async () => {
    const wrapper = await mountAgentSettings({ isolateNewWorkspaces: true }, { isRemote: true });
    expect(wrapper.find(box).exists()).toBe(false);
    expect(wrapper.find(".settings-sidebar__nav").text()).not.toContain("Isolation");
    await wrapper
      .findAll(".settings-tab-btn")
      .find((tab) => tab.text() === "Terminal")!
      .trigger("click");
    await flushPromises();
    await wrapper.get("#terminal-font-size").setValue("19");
    await waitForSave();
    expect(lastSavedPayload()).not.toHaveProperty("isolateNewWorkspaces");
  });
});

describe("SettingsDialog — notifications.autoApprovePermissions", () => {
  // The checkbox only does anything when the notify listener is on AND the
  // Claude Code hooks are actually registered, so an "available" mount has to
  // report both.
  const CLAUDE_CONFIGURED = { getClaudeHookStatus: async () => ({ status: "configured" }) };

  function findAutoApproveRow(wrapper: VueWrapper) {
    const labels = wrapper.findAll("label.settings-check__row");
    const target = labels.find((label) => label.text().includes("Auto-approve permission prompts"));
    if (!target) throw new Error("Auto-approve checkbox not found");
    return target;
  }

  function findAutoApproveCheckbox(wrapper: VueWrapper) {
    return findAutoApproveRow(wrapper).find('input[type="checkbox"]');
  }

  test("defaults to unchecked — the bypass is never armed by omission", async () => {
    const wrapper = await mountAgentSettings({ notifications: {} }, CLAUDE_CONFIGURED);
    expect((findAutoApproveCheckbox(wrapper).element as HTMLInputElement).checked).toBe(false);
  });

  test("reflects an explicitly enabled value", async () => {
    const wrapper = await mountAgentSettings(
      { notifications: { agentHook: true, autoApprovePermissions: true } },
      CLAUDE_CONFIGURED,
    );
    expect((findAutoApproveCheckbox(wrapper).element as HTMLInputElement).checked).toBe(true);
  });

  test("toggling round-trips through autosave", async () => {
    const wrapper = await mountAgentSettings({ notifications: { agentHook: true } }, CLAUDE_CONFIGURED);
    await findAutoApproveCheckbox(wrapper).setValue(true);
    await waitForSave();
    expect(lastSavedNotifications().autoApprovePermissions).toBe(true);
  });

  test("is disabled with a hint when the agent notification hook is off", async () => {
    const wrapper = await mountAgentSettings({ notifications: { agentHook: false } }, CLAUDE_CONFIGURED);
    expect((findAutoApproveCheckbox(wrapper).element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.text()).toContain("Needs Agent notification hook");
  });

  test("is disabled with a hint when the Claude Code hooks are not configured", async () => {
    // Ticking it would change nothing: the decision travels over the
    // PermissionRequest hook, which isn't registered yet.
    const wrapper = await mountAgentSettings(
      { notifications: { agentHook: true } },
      { getClaudeHookStatus: async () => ({ status: "partial" }) },
    );
    expect((findAutoApproveCheckbox(wrapper).element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.text()).toContain("Needs the Claude Code hooks configured");
  });

  test("the label spells out that this is a bypass", async () => {
    const wrapper = await mountAgentSettings({ notifications: { agentHook: true } }, CLAUDE_CONFIGURED);
    const text = wrapper.text();
    expect(text).toContain("Equivalent to running without permission prompts");
    expect(text).toContain("AskUserQuestion");
    expect(text).toContain("ExitPlanMode");
  });
});

describe("SettingsDialog — auto-approve is desktop-only in the UI too", () => {
  test("a remote client sees the checkbox disabled with a reason, not a Save that does nothing", async () => {
    // The field is dropped by sanitizeSettingsFromRemote, so a tickable box on
    // remote would promise something the server refuses to do.
    const wrapper = await mountAgentSettings(
      { notifications: { agentHook: true } },
      { isRemote: true, getClaudeHookStatus: async () => ({ status: "configured" }) },
    );
    const label = wrapper
      .findAll("label.settings-check__row")
      .find((l) => l.text().includes("Auto-approve permission prompts"));
    const checkbox = label!.find('input[type="checkbox"]');
    expect((checkbox.element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.text()).toContain("Desktop only");
  });
});

describe("SettingsDialog — credentials tab", () => {
  const tabLabels = (wrapper: VueWrapper) => wrapper.findAll(".settings-tab-btn").map((tab) => tab.text().trim());

  test("appears only when the transport can list credentials, so a remote client never sees it", async () => {
    expect(tabLabels(await mountDialog({}, {}))).not.toContain("Credentials");
    expect(
      tabLabels(
        await mountDialog({}, { listCredentials: vi.fn(async () => ({ rows: [], encryptionAvailable: true })) }),
      ),
    ).toContain("Credentials");
  });

  test("Change on a Jira credential switches to the Jira tab", async () => {
    const wrapper = await mountDialog(
      {},
      { listCredentials: vi.fn(async () => ({ rows: [], encryptionAvailable: true })) },
      { initialTab: "credentials" },
    );
    wrapper.findComponent({ name: "SettingsCredentialsTab" }).vm.$emit("change", { system: "jira", ownerId: "j1" });
    await flushPromises();
    expect(wrapper.find('[data-testid="jira-settings-connections"]').exists()).toBe(true);
  });

  test.each([
    ["ssh-password", "Hosts"],
    ["ssh-key-passphrase", "Keys"],
  ])("Change on %s opens the matching SSH page", async (kind, page) => {
    const wrapper = await mountDialog(
      {},
      { listCredentials: vi.fn(async () => ({ rows: [], encryptionAvailable: true })) },
      { initialTab: "credentials" },
    );
    wrapper.findComponent({ name: "SettingsCredentialsTab" }).vm.$emit("change", { system: "ssh", kind });
    await flushPromises();
    expect(wrapper.get('[aria-expanded="true"].settings-tab-btn').text()).toBe("SSH");
    expect(wrapper.get('[aria-current="page"]').text()).toBe(page);
    wrapper.unmount();
  });

  test("Change on an Azure connection opens its dialog, after pending preferences are saved", async () => {
    const wrapper = await mountDialog(
      {},
      { listCredentials: vi.fn(async () => ({ rows: [], encryptionAvailable: true })) },
      { initialTab: "credentials" },
    );
    const app = useAppStore();
    const open = vi.spyOn(app, "openAzureConnectionDialog").mockImplementation(() => undefined);
    const tab = wrapper.findComponent({ name: "SettingsCredentialsTab" });
    tab.vm.$emit("change", { system: "azure", ownerId: "ado-1" });
    await flushPromises();
    expect(open).toHaveBeenCalledWith("ado-1");

    open.mockClear();
    (wrapper.vm as unknown as { $: { setupState: { form: { theme: string } } } }).$.setupState.form.theme = "light";
    tab.vm.$emit("change", { system: "azure", ownerId: "ado-1" });
    await flushPromises();
    expect(lastSavedPayload()).toEqual({ theme: "light" });
    expect(open).toHaveBeenCalledWith("ado-1");
  });
});

describe.each([
  ["gitlab", "openGitLabConnectionDialog"],
  ["gitea", "openGiteaConnectionDialog"],
] as const)("SettingsDialog — credentials tab, %s", (system, action) => {
  test("Change opens the matching provider dialog", async () => {
    const wrapper = await mountDialog(
      {},
      { listCredentials: vi.fn(async () => ({ rows: [], encryptionAvailable: true })) },
      { initialTab: "credentials" },
    );
    const app = useAppStore();
    const open = vi.spyOn(app, action).mockImplementation(() => undefined);
    const github = vi.spyOn(app, "openGitHubConnectionDialog").mockImplementation(() => undefined);
    const azure = vi.spyOn(app, "openAzureConnectionDialog").mockImplementation(() => undefined);
    wrapper.findComponent({ name: "SettingsCredentialsTab" }).vm.$emit("change", { system, ownerId: "conn-1" });
    await flushPromises();
    expect(open).toHaveBeenCalledWith("conn-1");
    expect(github).not.toHaveBeenCalled();
    expect(azure).not.toHaveBeenCalled();
  });
});

describe("palette", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-palette");
    document.documentElement.removeAttribute("data-theme");
  });

  test("previews a picked palette and theme at once and saves the palette", async () => {
    const wrapper = await mountDialog({ theme: "dark", palette: "autumn" });
    expect(wrapper.get('[data-palette-option="autumn"]').attributes("aria-pressed")).toBe("true");

    await wrapper.get('[data-palette-option="winter"]').trigger("click");
    expect(document.documentElement.getAttribute("data-palette")).toBe("winter");
    const light = wrapper.findAll(".theme-control__option").find((button) => button.text() === "Light");
    await light!.trigger("click");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

    await waitForSave();
    const saved = lastSavedPayload();
    expect(saved).toMatchObject({ palette: "winter", theme: "light" });
  });

  test("a failed write keeps the edit available, and leaving explicitly restores the saved appearance", async () => {
    const wrapper = await mountDialog(
      { theme: "dark", palette: "forest" },
      {},
      {
        persistSettings: vi.fn().mockRejectedValue(new Error("Disk full")),
      },
    );
    await wrapper.get('[data-palette-option="autumn"]').trigger("click");
    await wrapper.get(".settings-sidebar__back").trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alertdialog"]').text()).toContain("Disk full");
    expect(document.documentElement.getAttribute("data-palette")).toBe("autumn");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Leave without saving")!
      .trigger("click");
    expect(document.documentElement.getAttribute("data-palette")).toBe("forest");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.unmount();
  });

  test("an unknown stored palette is treated as the default", async () => {
    const wrapper = await mountDialog({ palette: "neon" });
    expect(wrapper.get('[data-palette-option="default"]').attributes("aria-pressed")).toBe("true");
  });
});
