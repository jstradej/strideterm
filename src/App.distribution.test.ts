import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import App from "./App.vue";
import SettingsDialog from "./components/dialogs/SettingsDialog.vue";
import { useAppStore } from "./stores/app.js";
import { useNotificationStore } from "./stores/notifications.js";
import { apiKey, appUpdateStatusKey } from "./types/keys.js";
import { APP_CONFIG } from "../config/app-config.js";
import { createUpdateCheckerForDistribution } from "../electron/backend/version-checker.js";
import type { AppDistribution } from "../electron/shared/app-distribution.js";
import type { AppUpdateStatus } from "../electron/shared/app-update.js";
import type { MetaState } from "../electron/shared/types/state.js";
import type { Transport } from "./transport.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

const tempDirs: string[] = [];

/**
 * The update checker runtime.ts builds for `distribution`, the real one, answering a GitHub releases
 * API that lists v3.0.8 and v3.0.7 (or, for `upToDate`, only the running v3.0.6). Its cached result
 * is what getPayload() puts in `meta.versionCheck`; its manual result is what `app:check-for-updates`
 * returns.
 */
async function realUpdateChecker(distribution: AppDistribution, { upToDate = false, offline = false } = {}) {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-distribution-ui-"));
  tempDirs.push(userDataPath);
  const tags = upToDate ? ["v3.0.6"] : ["v3.0.8", "v3.0.7", "v3.0.6"];
  const githubRequests: string[] = [];
  const checker = createUpdateCheckerForDistribution({
    distribution,
    microsoftStoreUrl: APP_CONFIG.app.microsoftStoreUrl,
    currentVersion: "3.0.6",
    repositoryUrl: APP_CONFIG.app.repositoryUrl,
    userDataPath,
    fetchImpl: async (url: string) => {
      githubRequests.push(url);
      // What Node's fetch throws when the host cannot be reached.
      if (offline) throw new TypeError("fetch failed");
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name === "etag" ? 'W/"releases"' : null) },
        json: async () =>
          tags.map((tag) => ({
            tag_name: tag,
            html_url: `${APP_CONFIG.app.repositoryUrl}/releases/tag/${tag}`,
            published_at: "2026-10-01T10:00:00Z",
            prerelease: false,
            draft: false,
          })),
      };
    },
  });
  await checker.checkForUpdates();
  return { checker, githubRequests };
}

/** `meta` with the keys and sources runtime.ts getPayload() uses. */
function payloadMeta(distribution: AppDistribution, versionCheck: MetaState["versionCheck"]): MetaState {
  return {
    appVersion: "3.0.6",
    repositoryUrl: APP_CONFIG.app.repositoryUrl,
    distribution,
    microsoftStoreUrl: APP_CONFIG.app.microsoftStoreUrl,
    versionCheck,
    platform: "win32",
    recoveryCandidates: [],
  };
}

const APP_STATE = {
  workspaces: [{ id: "ws-A", name: "Alpha", cwd: "/a", panels: [], icon: "A", color: "#fff", profileId: "default" }],
  activeWorkspaceId: "ws-A",
  activeProfileId: "default",
  profiles: [{ id: "default", name: "Default" }],
  workspaceGrid: null,
  windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-A" }],
  settings: {},
  tabTemplates: [],
};

beforeEach(() => {
  setActivePinia(createPinia());
  (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
});

afterEach(async () => {
  delete (window as AnyApi).strideterm;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("sidebar footer — the distribution and where its updates come from", () => {
  function stubApi(openExternal: ReturnType<typeof vi.fn>, overrides?: Partial<Transport>): AnyApi {
    return new Proxy({ isRemote: false, openExternal, ...overrides } as AnyApi, {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        return () => undefined;
      },
      has: () => true,
    });
  }

  /** Mount on the bootstrap payload (no version check yet), then deliver the runtime's payload. */
  async function mountFooter(meta: MetaState, overrides?: Partial<Transport>) {
    const openExternal = vi.fn();
    const store = useAppStore();
    // main.ts loadBootstrapPayload()'s meta: everything but the version check.
    const bootstrapMeta = {
      appVersion: meta.appVersion,
      repositoryUrl: meta.repositoryUrl,
      distribution: meta.distribution,
      microsoftStoreUrl: meta.microsoftStoreUrl,
      bootstrap: true,
      platform: meta.platform,
    };
    store.payload = { meta: bootstrapMeta, appState: APP_STATE } as AnyApi;
    const wrapper = mount(App, {
      shallow: true,
      global: { provide: { [apiKey as symbol]: stubApi(openExternal, overrides) } },
    });
    store.payload = { meta, appState: APP_STATE } as AnyApi;
    await flushPromises();
    const footer = wrapper.get("[data-role='sidebar-footer']");
    const button = (label: string) => footer.findAll("button").find((b) => b.text() === label);
    return { wrapper, footer, button, openExternal, toast: useNotificationStore().latestToast };
  }

  test("Microsoft Store: labelled, a Store button, and no GitHub update count or toast", async () => {
    const { checker, githubRequests } = await realUpdateChecker("microsoft-store");
    const { footer, button, openExternal, toast } = await mountFooter(
      payloadMeta("microsoft-store", checker.getCachedResult()),
    );

    expect(githubRequests).toEqual([]);
    expect(footer.get(".sidebar-footer__version").text().replace(/\s+/g, " ")).toBe("v3.0.6 · Microsoft Store");
    expect(footer.get(".sidebar-footer__version").attributes("title")).toContain("Microsoft Store");
    expect(footer.find(".sidebar-footer__update-hint").exists()).toBe(false);
    expect(toast).toBeNull();

    await button("Microsoft Store")!.trigger("click");
    expect(openExternal).toHaveBeenCalledWith("https://apps.microsoft.com/detail/9PBP826FCHF7");
    expect(button("GitHub repo")).toBeDefined();
  });

  test("Installer: labelled, GitHub's update count and toast, no Store button", async () => {
    const { checker } = await realUpdateChecker("windows-installer");
    const { footer, button, openExternal, toast } = await mountFooter(
      payloadMeta("windows-installer", checker.getCachedResult()),
    );

    expect(footer.get(".sidebar-footer__version").text().replace(/\s+/g, " ")).toBe("v3.0.6 · Installer");
    const hint = footer.get(".sidebar-footer__update-hint");
    expect(hint.text()).toBe("2 updates behind");
    expect(toast).toMatchObject({ title: "Update available", body: "You are 2 versions behind (latest: v3.0.8)." });
    expect(button("Microsoft Store")).toBeUndefined();

    await hint.trigger("click");
    expect(openExternal).toHaveBeenCalledWith(`${APP_CONFIG.app.repositoryUrl}/releases/latest`);
  });

  test("Portable: labelled, and nothing announced when GitHub has nothing newer", async () => {
    const { checker } = await realUpdateChecker("portable", { upToDate: true });
    const { footer, button, toast } = await mountFooter(payloadMeta("portable", checker.getCachedResult()));

    expect(footer.get(".sidebar-footer__version").text().replace(/\s+/g, " ")).toBe("v3.0.6 · Portable");
    expect(footer.find(".sidebar-footer__update-hint").exists()).toBe(false);
    expect(toast).toBeNull();
    expect(button("Microsoft Store")).toBeUndefined();
    expect(button("GitHub repo")).toBeDefined();
  });

  test("an updater-enabled installer opens About and keeps a ready download visible in the sidebar", async () => {
    const { checker } = await realUpdateChecker("windows-installer");
    const unsubscribe = vi.fn();
    let changeStatus: ((status: AppUpdateStatus) => void) | undefined;
    const { wrapper, footer, openExternal } = await mountFooter(
      payloadMeta("windows-installer", checker.getCachedResult()),
      {
        getAppUpdateStatus: async () => ({ phase: "idle" }),
        onAppUpdateStatus: (handler) => {
          changeStatus = handler;
          return unsubscribe;
        },
      },
    );

    const hint = footer.get(".sidebar-footer__update-hint");
    await hint.trigger("click");
    expect(openExternal).not.toHaveBeenCalled();
    expect(useAppStore().dialogLayers.at(-1)?.props.initialTab).toBe("about");

    useAppStore().closeDialog();
    changeStatus?.({ phase: "ready", version: "3.0.8" });
    await flushPromises();
    expect(hint.text()).toBe("Update ready");
    await hint.trigger("click");
    expect(useAppStore().dialogLayers.at(-1)?.props.initialTab).toBe("about");

    wrapper.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("Settings → About — update status by distribution", () => {
  /**
   * SettingsDialog with the props openSettingsDialog() builds from the payload, on the About tab.
   * Without `checkForUpdates` the transport is the remote one, which has no such method.
   */
  async function mountAbout(
    meta: MetaState,
    checkForUpdates?: () => Promise<unknown>,
    inApp?: { status: ReturnType<typeof ref<AppUpdateStatus>>; actions: Partial<Transport> },
  ) {
    const logRenderer = vi.fn();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" }, logRenderer };
    const store = useAppStore();
    store.payload = { meta, appState: APP_STATE } as AnyApi;
    store.openSettingsDialog({ initialTab: "about" });
    const props = store.dialogLayers[0].props;
    const openExternal = vi.fn();
    const wrapper = mount(SettingsDialog, {
      props,
      global: {
        provide: {
          [apiKey as symbol]: {
            isRemote: !checkForUpdates,
            getAgentNotifyHookStatus: async () => ({}),
            getAgentNotifyHookMetrics: async () => null,
            openExternal,
            ...(checkForUpdates ? { checkForUpdates } : {}),
            ...inApp?.actions,
          },
          ...(inApp ? { [appUpdateStatusKey as symbol]: inApp.status } : {}),
        },
        stubs: { SettingsHookProviderSection: true, CustomSelect: true },
      },
    });
    await flushPromises();
    const banner = () => wrapper.find(".update-banner");
    const checkButton = () => wrapper.findAll("button").find((b) => b.text() === "Check for updates");
    const toast = () => useNotificationStore().latestToast;
    return { wrapper, banner, checkButton, openExternal, logRenderer, toast };
  }

  const STORE_STATUS_TEXT =
    "Updates are delivered through the Microsoft Store, automatically unless app updates are turned off in the Store's settings.";
  const STORE_ANSWER_TEXT =
    "Updates for this copy come only through the Microsoft Store, which strIDEterm cannot query. Open its Store page to see whether one is waiting.";

  test("About shows the app logo, build details and resources for this repository", async () => {
    const meta = payloadMeta("portable", null);
    const { wrapper } = await mountAbout({ ...meta, repositoryUrl: meta.repositoryUrl + "/" }, vi.fn());
    const about = wrapper.get(".about-content");
    expect(about.get("img").attributes("src")).toBeTruthy();
    expect(about.get(".about-version").text()).toContain("Version 3.0.6");
    expect(about.get(".about-platform").text()).toBe("Windows · Portable");
    const links = about.findAll("a").map((link) => link.attributes("href"));
    expect(links).toContain(meta.repositoryUrl);
    expect(links).toContain(meta.repositoryUrl + "/releases");
    expect(links).toContain(meta.repositoryUrl + "#keyboard-shortcuts");
    expect(links).toContain(meta.repositoryUrl + "/issues/new");
    wrapper.unmount();
  });

  test("copy version details includes only the version, platform and distribution", async () => {
    const writeText = vi.fn(async () => {});
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const { wrapper } = await mountAbout(payloadMeta("windows-installer", null), vi.fn());
      await wrapper.get('[aria-label="Copy version details"]').trigger("click");
      await flushPromises();
      expect(writeText).toHaveBeenCalledWith("strIDEterm 3.0.6 · Windows · Installer");
      expect(wrapper.get(".about-copy").attributes("aria-label")).toBe("Copied");
      wrapper.unmount();
    } finally {
      if (previous) Object.defineProperty(navigator, "clipboard", previous);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("supported copies show the download, progress, restart and release fallback", async () => {
    const { checker } = await realUpdateChecker("appimage");
    const status = ref<AppUpdateStatus>({ phase: "idle" });
    const actions = {
      downloadAppUpdate: vi.fn(async () => {}),
      restartForAppUpdate: vi.fn(async () => {}),
      openAppUpdateRelease: vi.fn(async () => {}),
    };
    const { wrapper, banner } = await mountAbout(payloadMeta("appimage", checker.getCachedResult()), vi.fn(), {
      status,
      actions,
    });

    const button = (label: string) => wrapper.findAll("button").find((candidate) => candidate.text() === label);
    await button("Download update")!.trigger("click");
    expect(actions.downloadAppUpdate).toHaveBeenCalledOnce();

    status.value = { phase: "downloading", version: "3.0.8", percent: 42 };
    await flushPromises();
    expect(banner().get("progress").attributes("value")).toBe("42");
    expect(button("Restart and install")).toBeUndefined();

    status.value = { phase: "ready", version: "3.0.8" };
    await flushPromises();
    await button("Restart and install")!.trigger("click");
    expect(actions.restartForAppUpdate).toHaveBeenCalledOnce();

    status.value = { phase: "failed", message: "Download failed. Try again.", retryable: true };
    await flushPromises();
    expect(banner().text()).toContain(status.value.message);
    await banner().get("a").trigger("click");
    expect(actions.openAppUpdateRelease).toHaveBeenCalledOnce();
    expect(button("Try again")).toBeDefined();
  });

  test("Microsoft Store: Check for updates answers that the Store delivers them, with the link, never asking GitHub", async () => {
    const { checker, githubRequests } = await realUpdateChecker("microsoft-store");
    const { wrapper, banner, checkButton, openExternal, toast } = await mountAbout(
      payloadMeta("microsoft-store", checker.getCachedResult()),
      () => checker.checkForUpdates(true),
    );

    expect(banner().get(".update-banner__text").text()).toBe(STORE_STATUS_TEXT);
    expect(wrapper.find('.about-content a[href$="/releases"]').exists()).toBe(false);
    expect(banner().get("a").text()).toBe("Open in Microsoft Store");

    await checkButton()!.trigger("click");
    await flushPromises();
    expect(banner().get(".update-banner__text").text()).toBe(STORE_ANSWER_TEXT);
    await banner().get("a").trigger("click");
    expect(openExternal).toHaveBeenCalledWith("https://apps.microsoft.com/detail/9PBP826FCHF7");
    expect(githubRequests).toEqual([]);
    expect(toast()).toBeNull();
  });

  test("Microsoft Store on a remote client: Check for updates still answers, without the desktop", async () => {
    const { checker } = await realUpdateChecker("microsoft-store");
    const { banner, checkButton } = await mountAbout(payloadMeta("microsoft-store", checker.getCachedResult()));

    await checkButton()!.trigger("click");
    await flushPromises();
    expect(banner().get(".update-banner__text").text()).toBe(STORE_ANSWER_TEXT);
  });

  test("a remote client of a GitHub build offers no check it cannot run, and still shows the desktop's result", async () => {
    const { checker } = await realUpdateChecker("windows-installer");
    const { banner, checkButton } = await mountAbout(payloadMeta("windows-installer", checker.getCachedResult()));

    expect(checkButton()).toBeUndefined();
    expect(banner().get(".update-banner__text").text()).toBe("You are 2 versions behind. Latest: v3.0.8");
  });

  test("Installer: how far behind GitHub's latest release, with the release link", async () => {
    const { checker } = await realUpdateChecker("windows-installer");
    const { banner } = await mountAbout(payloadMeta("windows-installer", checker.getCachedResult()), () =>
      checker.checkForUpdates(true),
    );

    expect(banner().get(".update-banner__text").text()).toBe("You are 2 versions behind. Latest: v3.0.8");
    expect(banner().get("a").text()).toBe("View release");
    expect(banner().text()).not.toContain("Microsoft Store");
  });

  test("Portable: up to date with GitHub, and a manual check asks GitHub again", async () => {
    const { checker, githubRequests } = await realUpdateChecker("portable", { upToDate: true });
    // The real checker reads and writes its cache file, which flushPromises() cannot wait for.
    let check: Promise<unknown> | undefined;
    const { banner, checkButton } = await mountAbout(
      payloadMeta("portable", checker.getCachedResult()),
      () => (check = checker.checkForUpdates(true)),
    );

    expect(banner().get(".update-banner__text").text()).toBe("You are on the latest version.");
    await checkButton()!.trigger("click");
    await check;
    await flushPromises();
    expect(githubRequests).toHaveLength(2);
    expect(banner().get(".update-banner__text").text()).toBe("You are on the latest version.");
  });

  test("a check that fails over IPC tells the user why and lands in strideterm.log", async () => {
    const { checker } = await realUpdateChecker("windows-installer", { upToDate: true });
    // How ipcRenderer.invoke rejects when the main-process handler throws.
    const ipcFailure = new Error(
      "Error invoking remote method 'app:check-for-updates': Error: EACCES: permission denied, open 'version-check.json'",
    );
    const { checkButton, logRenderer } = await mountAbout(
      payloadMeta("windows-installer", checker.getCachedResult()),
      () => Promise.reject(ipcFailure),
    );

    await checkButton()!.trigger("click");
    await flushPromises();
    expect(useNotificationStore().persistentToasts.at(-1)).toMatchObject({
      title: "Update check failed",
      body: "EACCES: permission denied, open 'version-check.json'",
      kind: "error",
    });
    expect(logRenderer).toHaveBeenCalledWith("warn", "[toast] Update check failed", { message: ipcFailure.message });
  });

  test("a check GitHub never answered, with nothing cached, tells the user instead of showing nothing", async () => {
    const { checker, githubRequests } = await realUpdateChecker("portable", { offline: true });
    // The real checker reads its cache file, which flushPromises() cannot wait for.
    let check: Promise<unknown> | undefined;
    const { banner, checkButton, logRenderer } = await mountAbout(
      payloadMeta("portable", checker.getCachedResult()),
      () => (check = checker.checkForUpdates(true)),
    );
    expect(banner().exists()).toBe(false);

    await checkButton()!.trigger("click");
    await check;
    await flushPromises();
    expect(githubRequests).toHaveLength(2);
    expect(useNotificationStore().persistentToasts.at(-1)).toMatchObject({
      title: "Update check failed",
      body: "GitHub did not return the release list, and there is no earlier result. Check the network connection and try again.",
      kind: "error",
    });
    expect(logRenderer).toHaveBeenCalledWith("warn", "[toast] Update check failed", expect.anything());
  });
});
