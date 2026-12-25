/**
 * Component-level tests for InboxPane — the provider-parametrized merge of
 * the former AzureInboxPane.vue / GitHubInboxPane.vue (review §3.1 point 6).
 *
 * These run under jsdom (no dev server, no playwright) — they prove the
 * Vue conditional rendering for the popover triggers tracks `isMobile`
 * correctly, regardless of which dev server the e2e suite happens to
 * pick up. The matchMedia polyfill in test/vitest-setup.ts is overridden
 * per test via `setMatchMediaResult` so we can flip into desktop or
 * mobile mode without touching the viewport.
 */
import { describe, expect, test, beforeEach, vi, onTestFinished } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import InboxPane from "./InboxPane.vue";
import CustomSelect from "../common/CustomSelect.vue";
import AzurePipelinesTab from "./azure/AzurePipelinesTab.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useRemoteDetailsStore } from "../../stores/remote-details.js";
import { REVIEW_PROVIDERS } from "../../../electron/shared/review-providers.js";
import { useGitHubIssuesNavigation } from "../../stores/github-issues-navigation.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import {
  registerInboxPaneHooks,
  mountAzurePane,
  mountGitHubPane,
  buildAzurePayload,
  buildGitHubPayload,
} from "../../../test/helpers/InboxPane-harness.js";

declare const setMatchMediaResult: (query: string, matches: boolean) => void;

registerInboxPaneHooks();

describe("InboxPane (gitlab)", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  const mr = (iid: number, path: string, extra: Record<string, unknown> = {}) => ({
    prKey: `gl-1:7:${iid}`,
    connectionId: "gl-1",
    provider: "gitlab",
    repository: { fullName: path, name: path.split("/").at(-1) },
    pullRequest: {
      id: iid,
      iid,
      title: `MR ${iid}`,
      draft: false,
      webUrl: `https://gitlab.example.com/${path}/-/merge_requests/${iid}`,
    },
    author: { login: "alice", displayName: "Alice" },
    role: "reviewer",
    hasAttention: true,
    attentionReason: "review requested",
    ...extra,
  });

  function buildGitLabPayload(connection: Record<string, unknown> = {}): StatePayload {
    const items = [
      mr(1, "platform/backend/services/api"),
      mr(2, "platform/backend/services/api", { author: { login: "bob", displayName: "Bob" }, role: "observer" }),
      mr(3, "tools/cli", { pullRequest: { id: 3, iid: 3, title: "Draft MR", draft: true } }),
    ];
    return {
      appState: {
        activeWorkspaceId: "ws-gitlab",
        activeProfileId: "default",
        workspaces: [{ id: "ws-gitlab", name: "GitLab Inbox", kind: "gitlab", panels: [] }],
        profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-gitlab"] }],
        settings: { integrations: { gitlab: { reviewRoot: "/reviews" } } },
      },
      gitlab: {
        connections: [
          {
            id: "gl-1",
            label: "Self-managed",
            hostUrl: "https://gitlab.example.com",
            currentUserLogin: "me",
            status: "ok",
            enabled: true,
            server: { version: "16.11.2", enterprise: true, checkedAt: "2026-01-01T00:00:00Z" },
            token: { scopes: ["read_api"], expiresAt: "2020-01-01T00:00:00Z", granular: false, checkedAt: "x" },
            ...connection,
          },
        ],
        inbox: { recentlyUpdated: items, needsAttention: items.slice(0, 2), needsMyReview: [], myPullRequests: [] },
      },
    } as unknown as StatePayload;
  }

  function mountGitLab(payload = buildGitLabPayload()) {
    const appStore = useAppStore();
    appStore.payload = payload;
    return mount(InboxPane, {
      props: { workspaceId: "ws-gitlab", provider: "gitlab" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
  }

  test.each([
    ["a browser session", false, true, false],
    ["a phone on an older desktop", true, false, false],
    ["a paired phone", true, true, true],
  ])("offers following a merge request to %s", async (_name, mobile, capable, offered) => {
    if (mobile) vi.stubGlobal("StridetermHost", { postMessage: vi.fn() });
    onTestFinished(() => void vi.unstubAllGlobals());
    const appStore = useAppStore();
    appStore.isRemoteTransport = true;
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      isRemote: true,
      setGitLabMergeRequestFollow: vi.fn(),
    } as ReturnType<typeof appStore.getApi>);
    const payload = buildGitLabPayload();
    const wrapper = mountGitLab({ ...payload, meta: { capabilities: { mobileRepositoryActions: capable } } } as never);
    await flushPromises();
    expect(wrapper.findAll("button").some((button) => button.text() === "Follow MR")).toBe(offered);
  });

  test("opens on Needs attention, has the author filter and no inbox Pipelines tab", async () => {
    const wrapper = mountGitLab();
    await flushPromises();
    const tabs = wrapper.findAll(".azure-tab").map((t) => t.text());
    expect(tabs.some((t) => t.startsWith("Needs attention"))).toBe(true);
    expect(tabs.some((t) => t.startsWith("Pipelines"))).toBe(false);
    expect(wrapper.get(".azure-tab--active").text()).toMatch(/^Needs attention/);
    expect(wrapper.find('[aria-label="Author"]').exists()).toBe(true);
    expect(wrapper.findComponent(AzurePipelinesTab).exists()).toBe(false);
  });

  test("groups by the full project path, keeping subgroups in the group heading", async () => {
    const wrapper = mountGitLab();
    await flushPromises();
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("All"))!
      .trigger("click");
    expect(wrapper.findAll(".azure-repo-group__project").map((t) => t.text())).toEqual([
      "platform/backend/services /",
      "tools /",
    ]);
    expect(wrapper.findAll(".azure-repo-group__name").map((t) => t.text())).toEqual(["api", "cli"]);
    expect(wrapper.text()).toContain("MR 1");
  });

  test("Connections tab shows host, login, server version, scopes, token expiry and warnings", async () => {
    const wrapper = mountGitLab();
    await flushPromises();
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("Connections"))!
      .trigger("click");
    const text = wrapper.text();
    expect(text).toContain("https://gitlab.example.com · me");
    expect(wrapper.get("[data-testid=gitlab-connection-facts]").text()).toContain("GitLab 16.11.2 (Enterprise)");
    expect(wrapper.get("[data-testid=gitlab-connection-facts]").text()).toContain("read_api");
    expect(text).toContain("(expired)");
    expect(text).toContain("older than the supported 17.0");
    expect(text).toContain("The access token has expired");
    expect(text).toContain("no api scope");
  });

  test("uses the GitLab store actions for refresh, mark as read and open", async () => {
    const appStore = useAppStore();
    const refresh = vi.spyOn(appStore, "refreshGitLab").mockResolvedValue(undefined as never);
    const seen = vi.spyOn(appStore, "markGitLabPrSeen").mockResolvedValue(undefined as never);
    const wrapper = mountGitLab();
    vi.spyOn(appStore, "refreshAzure");
    vi.spyOn(appStore, "refreshGitHub");
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Refresh"))!
      .trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalled();
    expect(appStore.refreshAzure).not.toHaveBeenCalled();
    expect(appStore.refreshGitHub).not.toHaveBeenCalled();
    await wrapper.get('button[aria-label="Mark !1 as read"]').trigger("click");
    expect(seen).toHaveBeenCalledWith("gl-1:7:1");
  });

  test("opens a merge request by link or reference and shows an error toast when it cannot be found", async () => {
    const appStore = useAppStore();
    const open = vi
      .spyOn(appStore, "gitlabOpenByReference")
      .mockRejectedValueOnce(new Error("Merge request not found"))
      .mockResolvedValueOnce(undefined as never);
    const wrapper = mountGitLab();
    await flushPromises();
    const input = wrapper.get(".azure-inbox__open-ref-input");
    await input.setValue("group/project!99");
    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith({ reference: "group/project!99", connectionId: "gl-1" });
    expect(wrapper.find("[data-testid=open-ref-connection]").exists()).toBe(false);
    const notifications = useNotificationStore();
    expect(notifications.sessions[0].events[0].title).toBe("Could not open the merge request");
    // the typed reference stays so it can be corrected
    expect((input.element as HTMLInputElement).value).toBe("group/project!99");

    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledTimes(2);
    expect((input.element as HTMLInputElement).value).toBe("");
  });

  test("follows a typed GitLab MR without opening a review worktree and only unfollows the resolved target", async () => {
    const appStore = useAppStore();
    const follow = vi
      .fn()
      .mockResolvedValueOnce({
        followed: true,
        prKey: "gl-1:7:99",
        projectId: 7,
        iid: 99,
        webUrl: "https://gitlab.example.com/group/project/-/merge_requests/99",
      })
      .mockResolvedValueOnce({ followed: false });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      setGitLabMergeRequestFollow: follow,
    } as ReturnType<typeof appStore.getApi>);
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const wrapper = mountGitLab();
    await flushPromises();
    const reference = "group/project!99";
    await wrapper.get(".azure-inbox__open-ref-input").setValue(reference);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Follow MR")!
      .trigger("click");
    await flushPromises();
    expect(follow).toHaveBeenNthCalledWith(1, { connectionId: "gl-1", reference, follow: true });
    expect(open).not.toHaveBeenCalled();
    expect(wrapper.findAll("button").some((button) => button.text() === "Unfollow MR")).toBe(true);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Unfollow MR")!
      .trigger("click");
    await flushPromises();
    expect(follow).toHaveBeenNthCalledWith(2, {
      connectionId: "gl-1",
      reference,
      prKey: "gl-1:7:99",
      expectedProjectId: 7,
      expectedIid: 99,
      follow: false,
    });
    expect(open).not.toHaveBeenCalled();
  });

  test("searches GitLab by title, previews a pinned hosted diff, and saves an account-scoped reference", async () => {
    const appStore = useAppStore();
    const payload = buildGitLabPayload();
    const searchGitLabMergeRequests = vi.fn().mockResolvedValue({
      items: [
        {
          prKey: "gl-1:42:7",
          projectId: 42,
          projectPath: "group/project",
          iid: 7,
          title: "A merge request",
          state: "open",
          draft: false,
          webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
          headSha: "head-7",
        },
      ],
      partial: false,
    });
    const lookupGitLabMergeRequest = vi.fn().mockResolvedValue({
      prKey: "gl-1:42:7",
      connectionId: "gl-1",
      projectId: 42,
      projectPath: "group/project",
      iid: 7,
      title: "A merge request",
      body: "Hosted description",
      state: "open",
      draft: false,
      webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "head-7",
      baseSha: "base-7",
      followed: false,
      files: [
        {
          path: "src/file.ts",
          status: "modified",
          patch: "@@ -1 +1 @@\n-old\n+new",
          additions: 1,
          deletions: 1,
          collapsed: false,
          tooLarge: false,
          binary: false,
        },
      ],
      partial: false,
    });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      searchGitLabMergeRequests,
      lookupGitLabMergeRequest,
    } as ReturnType<typeof appStore.getApi>);
    const wrapper = mountGitLab(payload);
    await flushPromises();
    await wrapper
      .get('button[title="Search GitLab merge requests or preview one by URL or project!iid"]')
      .trigger("click");
    await wrapper.get('input[aria-label="Merge request title keywords"]').setValue("merge request");
    await wrapper.get('input[aria-label="Merge request author"]').setValue("jdoe");
    await wrapper.get('input[aria-label="Merge request label"]').setValue("needs review");
    await wrapper.get('input[aria-label="Source branch"]').setValue("feature/export");
    await wrapper.get('input[aria-label="Target branch"]').setValue("main");
    await wrapper.get('button[title="Keep these search filters in the saved searches below"]').trigger("click");
    await wrapper.get("form.github-pr-lookup__form").trigger("submit");
    await flushPromises();
    expect(searchGitLabMergeRequests).toHaveBeenCalledWith({
      connectionId: "gl-1",
      query: "merge request",
      author: "jdoe",
      label: "needs review",
      head: "feature/export",
      base: "main",
    });
    expect(wrapper.text()).toContain("Saved searches");
    const savedPayload = appStore.payload!;
    const withOtherHost = {
      ...savedPayload,
      gitlab: {
        ...savedPayload.gitlab!,
        connections: savedPayload.gitlab!.connections.map((connection) => ({
          ...connection,
          hostUrl: "https://different-gitlab.example.com",
        })),
      },
    };
    appStore.payload = withOtherHost;
    await flushPromises();
    expect(wrapper.find('ul[aria-label="Saved GitLab searches"]').exists()).toBe(false);
    appStore.payload = savedPayload;
    await flushPromises();
    expect(wrapper.find('ul[aria-label="Saved GitLab searches"]').exists()).toBe(true);
    await wrapper.get('input[aria-label="Merge request title keywords"]').setValue("changed query");
    await wrapper.get('ul[aria-label="Saved GitLab searches"] .github-pr-lookup__item').trigger("click");
    await flushPromises();
    expect(searchGitLabMergeRequests).toHaveBeenCalledTimes(2);
    expect(searchGitLabMergeRequests).toHaveBeenLastCalledWith({
      connectionId: "gl-1",
      query: "merge request",
      author: "jdoe",
      label: "needs review",
      head: "feature/export",
      base: "main",
    });
    await wrapper.get('ul[aria-label="GitLab merge request search results"] .github-pr-lookup__item').trigger("click");
    await flushPromises();
    expect(lookupGitLabMergeRequest).toHaveBeenCalledWith({
      connectionId: "gl-1",
      reference: "https://gitlab.example.com/group/project/-/merge_requests/7",
      expectedProjectId: 42,
      expectedIid: 7,
      expectedHeadSha: "head-7",
    });
    expect(wrapper.text()).toContain("Hosted description");
    await wrapper.get('button[aria-label="Changed file"]').trigger("click");
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.trim() === "src/file.ts",
    );
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[aria-label="GitLab diff for src/file.ts"]').exists()).toBe(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Save MR")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Saved merge requests");
    const savedReference = JSON.parse(
      localStorage.getItem(
        Object.keys(localStorage).find((key) => key.startsWith("strideterm.gitlab-saved-mrs.")) || "",
      ) || "[]",
    )[0];
    expect(savedReference).toMatchObject({ projectId: 42, iid: 7, headSha: "head-7" });
  });

  test("previews a typed group/project!iid without opening a worktree and ignores a stale search response", async () => {
    const appStore = useAppStore();
    let finishOldSearch: ((value: { items: never[]; partial: false }) => void) | undefined;
    const oldSearch = new Promise<{ items: never[]; partial: false }>((resolve) => (finishOldSearch = resolve));
    const searchGitLabMergeRequests = vi
      .fn()
      .mockReturnValueOnce(oldSearch)
      .mockResolvedValueOnce({ items: [], partial: false });
    const lookupGitLabMergeRequest = vi.fn().mockResolvedValue({
      prKey: "gl-1:42:7",
      connectionId: "gl-1",
      projectId: 42,
      projectPath: "group/project",
      iid: 7,
      title: "A merge request",
      body: "",
      state: "open",
      draft: false,
      webUrl: "https://gitlab.example.com/group/project/-/merge_requests/7",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "head-7",
      baseSha: "base-7",
      followed: false,
      files: [],
      partial: false,
    });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      searchGitLabMergeRequests,
      lookupGitLabMergeRequest,
    } as ReturnType<typeof appStore.getApi>);
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const wrapper = mountGitLab();
    await flushPromises();
    await wrapper
      .get('button[title="Search GitLab merge requests or preview one by URL or project!iid"]')
      .trigger("click");
    const search = wrapper.get('input[aria-label="Merge request title keywords"]');
    await search.setValue("old search");
    const searchForm = wrapper.get("form.github-pr-lookup__form");
    await searchForm.trigger("submit");
    await search.setValue("new search");
    await flushPromises();
    expect(
      wrapper
        .findAll('button[type="submit"]')
        .find((button) => button.text() === "Search GitLab")
        ?.attributes("disabled"),
    ).toBeUndefined();
    await searchForm.trigger("submit");
    await flushPromises();
    finishOldSearch?.({ items: [], partial: false });
    await flushPromises();
    expect(searchGitLabMergeRequests).toHaveBeenNthCalledWith(2, { connectionId: "gl-1", query: "new search" });

    await wrapper.get('input[aria-label="Merge request reference to preview"]').setValue("group/project!7");
    await wrapper.findAll("form.github-pr-lookup__form")[1].trigger("submit");
    await flushPromises();
    expect(lookupGitLabMergeRequest).toHaveBeenCalledWith({ connectionId: "gl-1", reference: "group/project!7" });
    expect(open).not.toHaveBeenCalled();
  });

  test("a partial poll is announced per connection in the lists and on the connection card", async () => {
    const wrapper = mountGitLab(
      buildGitLabPayload({ partial: true, partialReason: "More merge requests than were read." }),
    );
    await flushPromises();
    expect(wrapper.get('[data-testid="inbox-partial"]').text()).toContain("More merge requests than were read.");
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("Connections"))!
      .trigger("click");
    expect(wrapper.get(".azure-connection-warnings").text()).toContain("More merge requests than were read.");
    const clean = mountGitLab();
    await flushPromises();
    expect(clean.find('[data-testid="inbox-partial"]').exists()).toBe(false);
  });

  test("the inbox subscribes to the registry's resource key and takes its accent from the registry", async () => {
    const appStore = useAppStore();
    appStore.isRemoteTransport = true;
    const addInterest = vi.spyOn(useRemoteDetailsStore(), "addInterest").mockImplementation(() => {});
    const wrapper = mountGitLab();
    await flushPromises();
    expect(addInterest).toHaveBeenCalledWith(REVIEW_PROVIDERS.gitlab.inboxResourceKey);
    expect(addInterest).toHaveBeenCalledWith("gitlab-inbox");
    await wrapper
      .findAll(".azure-tab")
      .find((t) => t.text().startsWith("Connections"))!
      .trigger("click");
    // jsdom serialises #FC6D26 as rgb(252, 109, 38)
    expect(wrapper.html()).toContain("border-left: 3px solid rgb(252, 109, 38)");
    expect(REVIEW_PROVIDERS.gitlab.color.toLowerCase()).toBe("#fc6d26");
  });

  test("with several connections the open-by-reference form asks which one and sends its id", async () => {
    const appStore = useAppStore();
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const payload = buildGitLabPayload();
    (payload as unknown as { gitlab: { connections: unknown[] } }).gitlab.connections.push({
      id: "gl-2",
      label: "gitlab.com",
      hostUrl: "https://gitlab.com",
      currentUserLogin: "me",
      status: "ok",
      enabled: true,
    });
    const wrapper = mountGitLab(payload);
    await flushPromises();
    await wrapper.get(".azure-inbox__open-ref-input").setValue("group/project!5");
    const submit = wrapper.get("form.azure-inbox__open-ref button[type=submit]");
    expect(submit.attributes("disabled")).toBeDefined();
    (
      wrapper.getComponent("[data-testid=open-ref-connection]") as unknown as {
        vm: { $emit(e: string, v: string): void };
      }
    ).vm.$emit("update:modelValue", "gl-2");
    await flushPromises();
    expect(submit.attributes("disabled")).toBeUndefined();
    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith({ reference: "group/project!5", connectionId: "gl-2" });
  });

  test("with several connections a full link picks the connection whose host matches, and asks only when ambiguous", async () => {
    const appStore = useAppStore();
    const open = vi.spyOn(appStore, "gitlabOpenByReference").mockResolvedValue(undefined as never);
    const payload = buildGitLabPayload();
    const extra = (id: string, hostUrl: string) => ({
      id,
      label: id,
      hostUrl,
      currentUserLogin: "me",
      status: "ok",
      enabled: true,
    });
    (payload as unknown as { gitlab: { connections: unknown[] } }).gitlab.connections.push(
      extra("gl-2", "https://gitlab.com"),
      extra("gl-3", "https://gitlab.com"),
    );
    const wrapper = mountGitLab(payload);
    await flushPromises();
    const hostUrl = String(
      (payload as unknown as { gitlab: { connections: Array<{ hostUrl: string }> } }).gitlab.connections[0].hostUrl,
    );
    const submit = wrapper.get("form.azure-inbox__open-ref button[type=submit]");
    // Exactly one connection is on this host: no choice is needed.
    await wrapper.get(".azure-inbox__open-ref-input").setValue(`${hostUrl}/group/project/-/merge_requests/5`);
    expect(submit.attributes("disabled")).toBeUndefined();
    await wrapper.get("form.azure-inbox__open-ref").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith({
      reference: `${hostUrl}/group/project/-/merge_requests/5`,
      connectionId: "gl-1",
    });
    // Two connections share gitlab.com: the user has to choose.
    await wrapper.get(".azure-inbox__open-ref-input").setValue("https://gitlab.com/group/project/-/merge_requests/6");
    expect(submit.attributes("disabled")).toBeDefined();
    // A link to a host nobody connected is not guessed onto another connection.
    await wrapper.get(".azure-inbox__open-ref-input").setValue("https://elsewhere.example/g/p/-/merge_requests/7");
    expect(submit.attributes("disabled")).toBeDefined();
  });

  test("an unknown provider is an error state, never another provider's inbox", async () => {
    const appStore = useAppStore();
    appStore.payload = buildGitLabPayload();
    const wrapper = mount(InboxPane, {
      props: { workspaceId: "ws-x", provider: "bitbucket" as never },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();
    expect(wrapper.find("[data-testid=inbox-unknown-provider]").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox").exists()).toBe(false);
  });

  test("the registry capabilities describe what each inbox really shows", () => {
    expect(REVIEW_PROVIDERS["azure-devops"].capabilities).toEqual({
      hasAuthorFilter: true,
      hasSavedInboxViews: false,
      hasPipelinesTab: true,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: true,
      hasProjectLevel: true,
      hasOpenThreadCount: true,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    });
    expect(REVIEW_PROVIDERS.github.capabilities).toEqual({
      hasAuthorFilter: false,
      hasSavedInboxViews: true,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: false,
      hasProjectLevel: false,
      hasOpenThreadCount: false,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: false,
      hasWaitingOnMe: true,
    });
    expect(REVIEW_PROVIDERS.gitlab.capabilities).toEqual({
      hasAuthorFilter: true,
      hasSavedInboxViews: false,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: true,
      hasAttentionBuckets: true,
      hasProjectLevel: false,
      hasOpenThreadCount: true,
      hasServerRepoSearch: true,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    });
    expect(REVIEW_PROVIDERS.gitea.capabilities.hasSavedInboxViews).toBe(true);
  });

  test("Azure DevOps and GitHub keep their own tab sets (registry flags are not read inverted)", async () => {
    const azure = mountAzurePane();
    await flushPromises();
    expect(azure.findAll(".azure-tab").some((t) => t.text().startsWith("Pipelines"))).toBe(true);
    expect(azure.get(".azure-tab--active").text()).toMatch(/^Needs attention/);
    const github = mountGitHubPane();
    await flushPromises();
    expect(github.findAll(".azure-tab").some((t) => t.text().startsWith("Pipelines"))).toBe(false);
    expect(github.get(".azure-tab--active").text()).toMatch(/^All/);
  });
});

test("shows an issue handed over from quick search in the Issues tab", async () => {
  const issue = {
    provider: "github",
    connectionId: "gh-1",
    repository: "mock-org/strideterm",
    id: "200",
    number: 44,
    title: "Handle expired sessions",
    state: "open",
    url: "https://github.com/mock-org/strideterm/issues/44",
    updatedAt: "2026-03-01T00:00:00Z",
  } as const;
  const searchGitHubIssues = vi.fn(async (request: { includeBody?: boolean }) =>
    request.includeBody
      ? { exact: true, partial: false, issues: [{ ...issue, body: "Issue details" }] }
      : { exact: false, partial: false, issues: [] },
  );
  const appStore = useAppStore();
  vi.spyOn(appStore, "getApi").mockReturnValue({
    ...appStore.getApi(),
    searchGitHubIssues,
    listJiraConnections: vi.fn(),
  } as unknown as ReturnType<typeof appStore.getApi>);
  const wrapper = mountGitHubPane();
  try {
    await flushPromises();
    await useGitHubIssuesNavigation().open({ workspaceId: "ws-github", issue }, async () => undefined);
    await flushPromises();
    const pane = wrapper.get(".jira-header-search--standalone");
    expect(pane.text()).toContain("Handle expired sessions");
    expect(pane.text()).toContain("Issue details");
    expect(searchGitHubIssues).toHaveBeenCalledWith(
      expect.objectContaining({ query: "mock-org/strideterm#44", expectedIssueId: "200", includeBody: true }),
      expect.any(AbortSignal),
    );
    expect(useGitHubIssuesNavigation().request).toBeNull();
  } finally {
    wrapper.unmount();
  }
});

test("opens GitHub Issues inline and searches a repository without opening the header popover", async () => {
  const repository = "mock-org/strideterm";
  const issue = {
    provider: "github",
    connectionId: "gh-1",
    repository,
    id: "200",
    number: 44,
    title: "Handle expired sessions",
    state: "open",
    url: `https://github.com/${repository}/issues/44`,
  };
  const searchGitHubIssues = vi
    .fn()
    .mockResolvedValueOnce({ exact: false, partial: false, issues: [] })
    .mockResolvedValueOnce({ exact: false, partial: false, issues: [issue] })
    .mockResolvedValueOnce({ exact: true, partial: false, issues: [{ ...issue, body: "Issue details" }] });
  const listJiraConnections = vi.fn();
  const appStore = useAppStore();
  vi.spyOn(appStore, "getApi").mockReturnValue({
    ...appStore.getApi(),
    searchGitHubIssues,
    listJiraConnections,
  } as ReturnType<typeof appStore.getApi>);
  const wrapper = mountGitHubPane();
  try {
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Issues")!
      .trigger("click");
    await flushPromises();

    const pane = wrapper.get(".jira-header-search--standalone");
    expect(pane.find('[role="dialog"]').exists()).toBe(false);
    expect(pane.find('[role="region"]').exists()).toBe(true);
    expect(listJiraConnections).not.toHaveBeenCalled();
    // Entering the tab searches by itself: open issues, since nothing else narrows the search.
    expect(searchGitHubIssues).toHaveBeenNthCalledWith(
      1,
      { connectionId: "gh-1", pageSize: 50, cacheOnly: true, query: "", state: "open" },
      expect.any(AbortSignal),
    );
    expect(pane.text()).toContain("No issues match these filters");
    // The Issues tab has no Search button: a changed filter searches by itself once typing stops.
    expect(pane.findAll("button").some((button) => button.text().startsWith("Search"))).toBe(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await pane.get('input[aria-label="GitHub search repository"]').setValue(repository);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenNthCalledWith(
      2,
      { connectionId: "gh-1", pageSize: 50, cacheOnly: true, repository, query: "", state: "open" },
      expect.any(AbortSignal),
    );

    await pane.get(".jira-issue-row__main").trigger("click");
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenNthCalledWith(
      3,
      {
        connectionId: "gh-1",
        query: `${repository}#44`,
        expectedIssueId: "200",
        includeBody: true,
      },
      expect.any(AbortSignal),
    );
    expect(pane.text()).toContain("Issue details");
    await pane
      .findAll("button")
      .find((button) => button.text() === "Back to results")!
      .trigger("click");
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(pane.text()).toContain(issue.title);
  } finally {
    wrapper.unmount();
    window.localStorage.removeItem("strideterm.github-issue-filters.default:gh-1");
    vi.restoreAllMocks();
  }
});

test("opens both providers from the Waiting on me tab and restores a profile filter", async () => {
  vi.stubGlobal("strideterm", { startupFlags: { windowId: "waiting-window" } });
  const azure = buildAzurePayload();
  const github = buildGitHubPayload();
  const payload = {
    ...azure,
    appState: {
      ...azure.appState,
      windowSlots: [{ id: "waiting-window", profileId: "default", activeWorkspaceId: "ws-azure", activeSessionId: "" }],
    },
    github: github.github,
    reviewBridge: { pullRequests: { "ado:1": { draftCount: 1 } } },
  } as unknown as StatePayload;
  const store = useAppStore();
  const openGitHub = vi.spyOn(store, "openGitHubPullRequest").mockResolvedValue(undefined);
  const openAzure = vi.spyOn(store, "openAzurePullRequest").mockResolvedValue(undefined);
  async function waiting(wrapper: ReturnType<typeof mountAzurePane>) {
    const tab = wrapper.findAll("button").find((button) => button.text() === "Waiting on me");
    expect(tab).toBeDefined();
    await tab!.trigger("click");
    await flushPromises();
    return wrapper.get('[aria-label="Waiting on me"]');
  }
  const wrapper = mountAzurePane(payload);
  const view = await waiting(wrapper);
  expect(view.text()).toContain("Review requested");
  expect(view.text()).toContain("Draft to publish");
  const rows = view.findAll("li");
  expect(rows).toHaveLength(2);
  const gh = rows.find((row) => row.text().includes("GitHub"))!;
  const ado = rows.find((row) => row.text().includes("Azure DevOps"))!;
  expect(gh.get("a").attributes("href")).toBe("https://github.com/mock-org/strideterm/pull/42");
  await gh.get("button").trigger("click");
  await flushPromises();
  await ado.get("button").trigger("click");
  await flushPromises();
  expect(openGitHub).toHaveBeenCalledExactlyOnceWith("github:42", "", {
    forceReview: false,
    expectedNodeId: "pr-node",
    expectedRestId: 701,
  });
  expect(openAzure).toHaveBeenCalledExactlyOnceWith("ado:1", "", { forceReview: false });

  const providerFilter = wrapper
    .findAllComponents(CustomSelect)
    .find((select) => (select.props() as { ariaLabel?: string }).ariaLabel === "Filter by provider");
  expect(providerFilter).toBeDefined();
  providerFilter!.vm.$emit("update:modelValue", "github");
  await flushPromises();
  expect(view.findAll("li")).toHaveLength(1);
  wrapper.unmount();

  const reopened = mountAzurePane(payload);
  const restored = await waiting(reopened);
  expect(restored.findAll("li")).toHaveLength(1);
  expect(restored.text()).toContain("GitHub");
  reopened.unmount();
  vi.unstubAllGlobals();
});
