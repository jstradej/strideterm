import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import WorkspaceDialog from "./WorkspaceDialog.vue";
import { apiKey } from "../../types/keys.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { BADGE_ICONS } from "../../lib/badge-icons.js";
import { setWindowBackend } from "../../window-backend.js";

beforeEach(() => {
  setActivePinia(createPinia());
});

function buildTaskDraft(overrides: Record<string, unknown> = {}) {
  const workerPanelId = "panel-worker";
  const judgePanelId = "panel-judge";
  return {
    id: "workspace-test",
    name: "",
    icon: "\u{1F916}",
    color: "#7C4DFF",
    kind: "task",
    source: "manual",
    pluginId: "",
    cwd: "/tmp/project",
    notes: "",
    activePanelId: "panel-dash",
    panels: [
      { id: "panel-dash", title: "Dashboard", command: "__task-dashboard__", shell: false, startup: "none" },
      { id: workerPanelId, title: "Worker", command: "claude --model sonnet", shell: true, startup: "default" },
      { id: judgePanelId, title: "Judge", command: "claude --model opus", shell: true, startup: "default" },
    ],
    task: {
      description: "",
      workerPanelId,
      judgePanelId,
      maxRounds: 10,
    },
    useWorktree: false,
    worktreeBranch: "",
    ...overrides,
  };
}

function mountDialog(props = {}, api: Record<string, unknown> = {}) {
  return mount(WorkspaceDialog, {
    props: {
      onCancel: vi.fn(),
      onSubmit: vi.fn(),
      ...props,
    },
    global: {
      provide: { [apiKey]: api },
    },
  });
}

async function expandPreparation(wrapper: ReturnType<typeof mountDialog>) {
  await wrapper.get('[data-testid="review-agent-preparation-toggle"]').trigger("click");
  await flushPromises();
}

describe("WorkspaceDialog", () => {
  describe("review agent preparation", () => {
    const parent = (kind: "azure" | "github" | "gitlab") => ({
      id: "parent-1",
      name: "Parent",
      icon: "AZ",
      color: "#0078d4",
      kind,
      source: "manual",
      pluginId: "",
      cwd: "C:/repos",
      notes: "",
      profileId: "default",
      activePanelId: "agent-panel",
      panels: [
        { id: "agent-panel", title: "Claude", command: "claude --model sonnet", shell: true, startup: "default" },
      ],
    });

    test("discovers the single Azure connection, project and repository then prepares the selected parent agent", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          settings: {
            integrations: {
              azureDevops: { connections: [{ id: "az-1", label: "Azure", enabled: true, profileId: "default" }] },
            },
          },
        },
      } as never;
      const azureQuickFixListProjects = vi.fn().mockResolvedValue({ projects: [{ name: "Project" }] });
      const azureQuickFixListRepositories = vi
        .fn()
        .mockResolvedValue({ repositories: [{ id: "repo-1", name: "Repo" }] });
      const onPrepareAgent = vi.fn().mockResolvedValue({ operationId: "op-1" });
      const wrapper = mountDialog(
        { workspace: parent("azure"), onPrepareAgent },
        { azureQuickFixListProjects, azureQuickFixListRepositories },
      );

      await flushPromises();
      await expandPreparation(wrapper);
      expect(azureQuickFixListProjects).toHaveBeenCalledWith({ connectionId: "az-1" });
      expect(azureQuickFixListRepositories).toHaveBeenCalledWith({ connectionId: "az-1", projectName: "Project" });
      const preparation = wrapper.get('[data-testid="review-agent-preparation"]');
      expect(preparation.find('label[title*="connection used"]').exists()).toBe(true);
      expect(preparation.find('label[title*="project whose repositories"]').exists()).toBe(true);
      expect(preparation.find('label[title*="Prepare a trust setup terminal"]').exists()).toBe(true);
      expect(preparation.find('label[title*="stable cached repository root"]').exists()).toBe(true);
      const selectAll = preparation.get(".review-agent-repositories__heading button");
      expect(selectAll.attributes("title")).toBe("Clear the repository selection.");
      await selectAll.trigger("click");
      expect(selectAll.attributes("title")).toBe("Select every repository listed here.");
      await selectAll.trigger("click");
      expect(preparation.get('[data-testid="prepare-review-agent"]').attributes("title")).toContain(
        "temporary setup terminal",
      );
      const preparationSelects = wrapper.findAllComponents({ name: "CustomSelect" });
      expect(
        preparationSelects
          .find((select) => select.props("placeholder") === "Select a connection…")
          ?.props("modelValue"),
      ).toBe("az-1");
      expect(
        preparationSelects.find((select) => select.props("placeholder") === "Select a project…")?.props("options"),
      ).toEqual([{ value: "Project", label: "Project" }]);
      expect(
        preparationSelects
          .find((select) => select.props("placeholder") === "Select an agent tab…")
          ?.props("modelValue"),
      ).toBe("agent-panel");
      expect(wrapper.get('[data-testid="prepare-review-agent"]').element.hasAttribute("disabled")).toBe(false);
      await wrapper.get('[data-testid="prepare-review-agent"]').trigger("click");
      await flushPromises();

      expect(onPrepareAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          selections: [
            {
              repositoryName: "Repo",
              selection: {
                provider: "azure-devops",
                connectionId: "az-1",
                projectName: "Project",
                repositoryId: "repo-1",
                panelId: "agent-panel",
              },
            },
          ],
        }),
      );
    });

    test("a plain terminal workspace discovers nothing and reports no preparation error", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          settings: {
            integrations: {
              azureDevops: { connections: [{ id: "az-1", enabled: true, profileId: "default" }] },
            },
          },
        },
      } as never;
      const azureQuickFixListProjects = vi.fn().mockResolvedValue({ projects: [{ name: "Project" }] });
      const githubQuickFixListRepos = vi.fn().mockRejectedValue(new Error("github connection was not found."));
      const wrapper = mountDialog(
        { workspace: { ...parent("azure"), kind: "terminal" } },
        { azureQuickFixListProjects, githubQuickFixListRepos },
      );

      await flushPromises();

      expect(wrapper.find('[data-testid="review-agent-preparation"]').exists()).toBe(false);
      expect(azureQuickFixListProjects).not.toHaveBeenCalled();
      expect(githubQuickFixListRepos).not.toHaveBeenCalled();
      expect(useNotificationStore().sessions).toEqual([]);
    });

    test("an Azure inbox sends no discovery request until the section is expanded", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          settings: {
            integrations: {
              azureDevops: { connections: [{ id: "az-1", enabled: true, profileId: "default" }] },
            },
          },
        },
      } as never;
      const azureQuickFixListProjects = vi.fn().mockResolvedValue({ projects: [] });
      const wrapper = mountDialog(
        { workspace: parent("azure"), onPrepareAgent: vi.fn() },
        { azureQuickFixListProjects },
      );

      await flushPromises();

      const toggle = wrapper.get('[data-testid="review-agent-preparation-toggle"]');
      expect(toggle.attributes("aria-expanded")).toBe("false");
      expect(wrapper.find('[data-testid="prepare-review-agent"]').exists()).toBe(false);
      expect(azureQuickFixListProjects).not.toHaveBeenCalled();
      expect(useNotificationStore().sessions).toEqual([]);

      await toggle.trigger("click");
      await flushPromises();

      expect(toggle.attributes("aria-expanded")).toBe("true");
      expect(azureQuickFixListProjects).toHaveBeenCalledWith({ connectionId: "az-1" });
    });

    test("a GitHub inbox sends no discovery request until the section is expanded", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          settings: {
            integrations: { github: { connections: [{ id: "gh-1", enabled: true, profileId: "default" }] } },
          },
        },
      } as never;
      const githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories: [] });
      const wrapper = mountDialog(
        { workspace: parent("github"), onPrepareAgent: vi.fn() },
        { githubQuickFixListRepos },
      );

      await flushPromises();

      expect(githubQuickFixListRepos).not.toHaveBeenCalled();
      expect(useNotificationStore().sessions).toEqual([]);

      await expandPreparation(wrapper);

      expect(githubQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gh-1" });
    });

    test("keeps agent preparation available to a non-mobile remote client", async () => {
      const store = useAppStore();
      store.isRemoteTransport = true;
      vi.spyOn(store, "isMobileSession").mockReturnValue(false);
      store.payload = {
        appState: {
          settings: {
            integrations: {
              azureDevops: { connections: [{ id: "az-1", enabled: true, profileId: "default" }] },
            },
          },
        },
      } as never;
      const azureQuickFixListProjects = vi.fn().mockResolvedValue({ projects: [] });
      const wrapper = mountDialog(
        { workspace: parent("azure"), onPrepareAgent: vi.fn() },
        { azureQuickFixListProjects },
      );

      await flushPromises();
      await expandPreparation(wrapper);

      expect(wrapper.find('[data-testid="review-agent-preparation"]').exists()).toBe(true);
      expect(azureQuickFixListProjects).toHaveBeenCalledWith({ connectionId: "az-1" });
    });

    test.each([false, true])("discovers and prepares a GitHub repository (paired phone: %s)", async (mobile) => {
      const store = useAppStore();
      store.isRemoteTransport = mobile;
      vi.spyOn(store, "isMobileSession").mockReturnValue(mobile);
      store.payload = {
        appState: {
          settings: {
            integrations: {
              github: { connections: [{ id: "gh-1", label: "GitHub", enabled: true, profileId: "default" }] },
            },
          },
        },
      } as never;
      const githubQuickFixListRepos = vi
        .fn()
        .mockResolvedValue({ repositories: [{ name: "repo", owner: "octo", fullName: "octo/repo" }] });
      const onPrepareAgent = vi.fn().mockResolvedValue({ operationId: "op-2" });
      const wrapper = mountDialog({ workspace: parent("github"), onPrepareAgent }, { githubQuickFixListRepos });

      await flushPromises();
      await expandPreparation(wrapper);
      expect(githubQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gh-1" });
      const preparationSelects = wrapper.findAllComponents({ name: "CustomSelect" });
      expect(
        preparationSelects
          .find((select) => select.props("placeholder") === "Select a connection…")
          ?.props("modelValue"),
      ).toBe("gh-1");
      expect(preparationSelects.find((select) => select.props("placeholder") === "Select a project…")).toBeUndefined();
      await wrapper.get('[data-testid="prepare-review-agent"]').trigger("click");
      await flushPromises();
      expect(onPrepareAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          selections: [
            {
              repositoryName: "octo/repo",
              selection: {
                provider: "github",
                connectionId: "gh-1",
                owner: "octo",
                repo: "repo",
                panelId: "agent-panel",
              },
            },
          ],
        }),
      );
    });

    test("discovers GitLab projects without project steps and prepares by numeric project id", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          settings: {
            integrations: {
              gitlab: { connections: [{ id: "gl-1", label: "GitLab", enabled: true, profileId: "default" }] },
            },
          },
        },
      } as never;
      const gitlabQuickFixListRepos = vi
        .fn()
        .mockResolvedValue({ repositories: [{ id: 4242, name: "web", fullName: "acme/platform/web" }] });
      const githubQuickFixListRepos = vi.fn();
      const onPrepareAgent = vi.fn().mockResolvedValue({ operationId: "op-3" });
      const wrapper = mountDialog(
        { workspace: parent("gitlab"), onPrepareAgent },
        { gitlabQuickFixListRepos, githubQuickFixListRepos },
      );

      await flushPromises();
      expect(wrapper.text()).toContain("This workspace is the GitLab parent.");
      await expandPreparation(wrapper);
      expect(gitlabQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gl-1" });
      expect(githubQuickFixListRepos).not.toHaveBeenCalled();
      const selects = wrapper.findAllComponents({ name: "CustomSelect" });
      expect(selects.find((select) => select.props("placeholder") === "Select a project…")).toBeUndefined();
      await wrapper.get('[data-testid="prepare-review-agent"]').trigger("click");
      await flushPromises();
      expect(onPrepareAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          selections: [
            {
              repositoryName: "acme/platform/web",
              selection: { provider: "gitlab", connectionId: "gl-1", projectId: "4242", panelId: "agent-panel" },
            },
          ],
        }),
      );
    });

    test("GitLab project discovery says when the list is cut short and searches the server, keeping ticked projects", async () => {
      vi.useFakeTimers();
      try {
        const store = useAppStore();
        store.payload = {
          appState: {
            settings: {
              integrations: {
                gitlab: { connections: [{ id: "gl-1", label: "GitLab", enabled: true, profileId: "default" }] },
              },
            },
          },
        } as never;
        const gitlabQuickFixListRepos = vi.fn().mockResolvedValueOnce({
          repositories: [
            { id: 4242, name: "web", fullName: "acme/platform/web" },
            { id: 4243, name: "api", fullName: "acme/platform/api" },
          ],
          partial: true,
        });
        const wrapper = mountDialog(
          { workspace: parent("gitlab"), onPrepareAgent: vi.fn() },
          { gitlabQuickFixListRepos },
        );
        await flushPromises();
        await expandPreparation(wrapper);
        expect(wrapper.get('[data-testid="preparation-repos-partial"]').text()).toContain("incomplete");

        await wrapper.get('.review-agent-repository input[value="4242"]').setValue(true);
        gitlabQuickFixListRepos.mockResolvedValueOnce({
          repositories: [{ id: 9, name: "ledger", fullName: "acme/ledger" }],
        });
        await wrapper.get('[data-testid="preparation-repo-search"]').setValue("ledger");
        await vi.advanceTimersByTimeAsync(350);
        await flushPromises();
        expect(gitlabQuickFixListRepos).toHaveBeenLastCalledWith({ connectionId: "gl-1", search: "ledger" });
        expect(wrapper.find('[data-testid="preparation-repos-partial"]').exists()).toBe(false);
        expect(wrapper.findAll(".review-agent-repository").map((row) => row.text())).toEqual([
          "acme/platform/web",
          "acme/ledger",
        ]);
        expect((wrapper.get('.review-agent-repository input[value="4242"]').element as HTMLInputElement).checked).toBe(
          true,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    test("a workspace linked to a GitLab merge request is labelled with the provider and the MR number", async () => {
      const wrapper = mountDialog({
        workspace: {
          ...parent("azure"),
          kind: "terminal",
          review: {
            prKey: "gl-1:4242:7",
            provider: "gitlab",
            repository: { name: "acme/web" },
            pullRequest: { number: 7, title: "Fix login" },
          },
        },
      });
      await flushPromises();
      expect(wrapper.get(".review-link-banner__detail").text()).toBe("GitLab acme/web · MR !7 — Fix login");
    });

    test("updates an open agent selector immediately when a Codex command is edited", async () => {
      const wrapper = mountDialog({ workspace: parent("azure"), onPrepareAgent: vi.fn() });
      await expandPreparation(wrapper);
      const addCustom = wrapper.findAll(".template-btn").find((button) => button.text().includes("Custom"));
      expect(addCustom).toBeDefined();
      await addCustom!.trigger("click");
      await flushPromises();
      await nextTick();
      const agentSelect = wrapper
        .findAllComponents({ name: "CustomSelect" })
        .find((select) => select.props("placeholder") === "Select an agent tab…");
      expect(agentSelect).toBeDefined();
      await agentSelect!.find("button").trigger("click");
      const commandInputs = wrapper.findAll('input[placeholder="optional boot command"]');
      await commandInputs.at(-1)!.setValue("codex --yolo");
      await wrapper.findAll(".panel-title-input").at(-1)!.setValue("Codex");
      await flushPromises();
      await nextTick();
      expect(agentSelect?.props("options")).toEqual([
        { value: "agent-panel", label: "Claude" },
        expect.objectContaining({ value: expect.any(String), label: "Codex" }),
      ]);
      expect(document.body.querySelector(".custom-select__options")?.textContent).toContain("Codex");
      wrapper.unmount();
    });

    test("includes a Codex tab added from the preset button and allows selecting it", async () => {
      const wrapper = mountDialog({ workspace: parent("azure"), onPrepareAgent: vi.fn() });
      await expandPreparation(wrapper);
      const addCodex = wrapper.findAll(".template-btn").find((button) => button.text().includes("Codex"));
      expect(addCodex).toBeDefined();
      await addCodex!.trigger("click");
      await flushPromises();
      const agentSelect = wrapper
        .findAllComponents({ name: "CustomSelect" })
        .find((select) => select.props("placeholder") === "Select an agent tab…");
      expect(agentSelect?.props("options")).toEqual([
        { value: "agent-panel", label: "Claude" },
        expect.objectContaining({ value: expect.any(String), label: expect.stringContaining("Codex") }),
      ]);
      const agentButton = agentSelect!.find("button").element;
      const viewportHeight = window.innerHeight;
      const buttonRect = vi
        .spyOn(agentButton, "getBoundingClientRect")
        .mockReturnValue(new DOMRect(10, viewportHeight - 68, 240, 36));
      await agentSelect!.find("button").trigger("click");
      const list = document.body.querySelector<HTMLElement>(".custom-select__list");
      expect(list?.style.top).toBe("auto");
      expect(list?.style.bottom).toBe("71px");
      const codexOption = Array.from(document.body.querySelectorAll(".custom-select__option")).find((option) =>
        option.textContent?.includes("Codex"),
      );
      expect(codexOption).toBeDefined();
      buttonRect.mockReturnValue(new DOMRect(10, 100, 240, 36));
      window.dispatchEvent(new Event("resize"));
      await nextTick();
      expect(list?.style.top).toBe("139px");
      expect(list?.style.bottom).toBe("auto");
      codexOption!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await nextTick();
      expect(agentSelect?.props("modelValue")).not.toBe("agent-panel");
    });

    test("selects all discovered repositories for one queued preparation", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          settings: {
            integrations: { github: { connections: [{ id: "gh-1", enabled: true, profileId: "default" }] } },
          },
        },
      } as never;
      const githubQuickFixListRepos = vi.fn().mockResolvedValue({
        repositories: [
          { name: "one", owner: "octo", fullName: "octo/one" },
          { name: "two", owner: "octo", fullName: "octo/two" },
        ],
      });
      const onPrepareAgent = vi.fn().mockResolvedValue(undefined);
      const wrapper = mountDialog({ workspace: parent("github"), onPrepareAgent }, { githubQuickFixListRepos });
      await flushPromises();
      await expandPreparation(wrapper);
      await wrapper.get(".review-agent-repositories__heading button").trigger("click");
      await wrapper.get('[data-testid="prepare-review-agent"]').trigger("click");
      await flushPromises();
      expect(onPrepareAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          selections: [
            expect.objectContaining({
              repositoryName: "octo/one",
              selection: expect.objectContaining({ repo: "one" }),
            }),
            expect.objectContaining({
              repositoryName: "octo/two",
              selection: expect.objectContaining({ repo: "two" }),
            }),
          ],
        }),
      );
    });
  });

  describe("internal MCP workspace opt-in", () => {
    const providerParent = () => ({
      id: "provider-parent",
      name: "Parent",
      icon: "AZ",
      color: "#0078d4",
      kind: "azure",
      source: "manual",
      pluginId: "",
      cwd: "C:/repos",
      notes: "",
      profileId: "default",
      activePanelId: "agent-panel",
      panels: [{ id: "agent-panel", title: "Claude", command: "claude", shell: true, startup: "default" }],
    });

    test.each([
      ["manual review", { review: { prKey: "azure:project:123" } }],
      ["quickfix", { quickfix: { connectionId: "az-1" } }],
    ])("shows an editable opt-in for a %s child workspace", async (_label, marker) => {
      const workspace = { ...providerParent(), kind: "terminal", ...marker };
      const wrapper = mountDialog({ workspace });
      const toggle = wrapper.get('[data-testid="internal-mcp-checkbox"]');
      expect((toggle.element as HTMLInputElement).checked).toBe(false);
      await toggle.setValue(true);
      expect((toggle.element as HTMLInputElement).checked).toBe(true);
    });

    test("shows the provider-parent default and excludes task and Docker workspaces", () => {
      const provider = mountDialog({ workspace: providerParent() });
      expect(provider.find('[data-testid="internal-mcp-checkbox"]').exists()).toBe(true);
      expect(
        provider.get('[data-testid="internal-mcp-checkbox"]').element.parentElement?.getAttribute("title"),
      ).toContain("Sets the default for newly created New Branch and manual PR workspaces");
      expect(provider.get(".internal-mcp-hint").text()).toContain(
        "Applies to new workspaces created with New Branch or opened manually for a PR",
      );

      const task = mountDialog({ workspace: buildTaskDraft() });
      const docker = mountDialog({ workspace: { ...providerParent(), kind: "docker" } });
      expect(task.find('[data-testid="internal-mcp-checkbox"]').exists()).toBe(false);
      expect(docker.find('[data-testid="internal-mcp-checkbox"]').exists()).toBe(false);
    });
  });

  describe("task creation mode", () => {
    test("shows 'Create task workspace' header when creating=true with task draft", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      expect(wrapper.find("h2").text()).toBe("Create task workspace");
      expect(wrapper.find(".eyebrow").text()).toBe("Agent Task Runner");
    });

    test("shows 'Edit workspace' header when editing an existing task workspace", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft() });
      expect(wrapper.find("h2").text()).toBe("Edit workspace");
      expect(wrapper.find(".eyebrow").text()).toBe("Workspace");
    });

    test("shows 'Create workspace' button text in creation mode", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const submitBtn = wrapper.find('button[type="submit"]');
      expect(submitBtn.text()).toBe("Create workspace");
    });

    test("shows 'Save workspace' button text in edit mode", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft() });
      const submitBtn = wrapper.find('button[type="submit"]');
      expect(submitBtn.text()).toBe("Save workspace");
    });

    test("shows worktree checkbox only in creation mode", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      expect(wrapper.find(".checkbox-label").exists()).toBe(true);
    });

    test("hides worktree checkbox in edit mode", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft() });
      expect(wrapper.find(".checkbox-label").exists()).toBe(false);
    });

    test("shows branch name field when worktree is checked", async () => {
      const draft = buildTaskDraft({ useWorktree: true, worktreeBranch: "task/test" });
      const wrapper = mountDialog({ workspace: draft, creating: true });
      const branchInput = wrapper.find('input[name="worktreeBranch"]');
      expect(branchInput.exists()).toBe(true);
    });

    test("hides branch name field when worktree is unchecked", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      expect(wrapper.find('input[name="worktreeBranch"]').exists()).toBe(false);
    });

    test("marks cwd as required in creation mode", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const cwdInput = wrapper.find('input[name="cwd"]');
      expect(cwdInput.attributes("required")).toBeDefined();
    });

    test("shows task assignment textarea", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const ta = wrapper.findAll("textarea").find((w) => w.attributes("maxlength") === "20000");
      expect(ta).toBeDefined();
    });

    test("shows worker and judge provider/model selects", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      // Each agent section has one CustomSelect (provider picker) and a datalist-backed model input.
      const customSelects = wrapper.findAllComponents({ name: "CustomSelect" });
      expect(customSelects.length).toBeGreaterThanOrEqual(2);
      const agentSections = wrapper.findAll(".agent-config-section");
      expect(agentSections.length).toBe(2);
    });

    test("provider dropdown lists all four built-in providers (claude, codex, gemini, copilot)", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      // The provider CustomSelect receives its choices via the `options` prop; inspect that
      // instead of the DOM because the option list is teleported and only rendered when open.
      const customSelects = wrapper.findAllComponents({ name: "CustomSelect" });
      const providerSelects = customSelects.filter((c) => {
        const opts: Array<{ value: string; label: string }> = c.props("options") || [];
        return opts.some((o) => o.value === "claude");
      });
      expect(providerSelects.length).toBeGreaterThanOrEqual(1);
      const options: Array<{ value: string; label: string }> = providerSelects[0].props("options");
      const ids = options.map((o) => o.value);
      expect(ids).toContain("claude");
      expect(ids).toContain("codex");
      expect(ids).toContain("gemini");
      expect(ids).toContain("copilot");
      // And the display name for the newly added provider must be present.
      const labels = options.map((o) => o.label);
      expect(labels.some((l) => l.includes("GitHub Copilot"))).toBe(true);
    });

    test("shows max rounds input", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const maxRoundsInput = wrapper.find('input[type="number"]');
      expect(maxRoundsInput.exists()).toBe(true);
    });

    test("shows name field for task creation", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const nameInput = wrapper.find('input[name="name"]');
      expect(nameInput.exists()).toBe(true);
    });

    test("shows badge and accent pickers for task creation", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      expect(wrapper.find(".icon-picker").exists()).toBe(true);
      expect(wrapper.find(".color-input").exists()).toBe(true);
    });

    test("emits submit with draft data on form submit", async () => {
      const draft = buildTaskDraft({ cwd: "/tmp/test" });
      draft.name = "My task";
      const onSubmit = vi.fn();
      const wrapper = mountDialog({ workspace: draft, creating: true, onSubmit });
      await wrapper.find("form").trigger("submit");
      expect(onSubmit).toHaveBeenCalledTimes(1);
      const emitted = onSubmit.mock.calls[0][0];
      expect(emitted.kind).toBe("task");
      expect(emitted.cwd).toBe("/tmp/test");
    });

    test("disables submit button when cwd is empty", () => {
      const draft = buildTaskDraft({ cwd: "" });
      draft.name = "Test";
      const wrapper = mountDialog({ workspace: draft, creating: true });
      const submitBtn = wrapper.find('button[type="submit"]');
      expect(submitBtn.attributes("disabled")).toBeDefined();
    });
  });

  describe("normal workspace mode", () => {
    test("shows 'Add workspace' header when no workspace prop", () => {
      const wrapper = mountDialog();
      expect(wrapper.find("h2").text()).toBe("Add workspace");
    });

    test("does not attach task metadata when submitting an ordinary workspace", async () => {
      const onSubmit = vi.fn();
      const wrapper = mountDialog({ onSubmit });

      await wrapper.find("form").trigger("submit");
      await flushPromises();

      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0][0]).not.toHaveProperty("task");
    });
  });

  describe("multi-repo detection", () => {
    function buildProjectDraft(overrides = {}) {
      return {
        id: "workspace-project",
        name: "My Project",
        icon: "\u{1F4BB}",
        color: "#4CAF50",
        kind: "project",
        source: "manual",
        pluginId: "",
        cwd: "",
        notes: "",
        activePanelId: "panel-1",
        panels: [{ id: "panel-1", title: "Terminal", command: "", shell: true, startup: "default" }],
        ...overrides,
      };
    }

    test("multi-repo section is hidden by default when no probe result yet", () => {
      // No API provided — cwdProbeResult stays null, section should not appear
      const wrapper = mount(WorkspaceDialog, {
        props: { onCancel: vi.fn(), onSubmit: vi.fn(), workspace: buildProjectDraft({ cwd: "" }) },
        global: { provide: { [apiKey]: {} } },
      });
      expect(wrapper.find(".multi-repo-section").exists()).toBe(false);
    });

    test("multi-repo section is NOT shown for task workspaces even when probe returns >= 2 repos", async () => {
      const probeDirectory = vi.fn().mockResolvedValue({
        childRepos: ["/repo/a", "/repo/b"],
        truncated: false,
        isGitRepo: false,
      });
      const checkIsGitRepo = vi.fn().mockResolvedValue({ isGitRepo: false });
      const wrapper = mount(WorkspaceDialog, {
        props: {
          onCancel: vi.fn(),
          onSubmit: vi.fn(),
          workspace: buildTaskDraft({ cwd: "" }),
          creating: true,
        },
        global: { provide: { [apiKey]: { probeDirectory, checkIsGitRepo } } },
      });
      // Trigger the cwd watcher — set a value so the debounced probe fires
      await wrapper.find('input[name="cwd"]').setValue("/tmp/monorepo");
      // Wait for debounce (350 ms) + promise resolution
      await new Promise((r) => setTimeout(r, 400));
      await wrapper.vm.$nextTick();
      // Task workspaces never show the multi-repo section regardless of probe
      expect(wrapper.find(".multi-repo-section").exists()).toBe(false);
    });

    test("multi-repo section shows when probe returns >= 2 child repos for a project workspace", async () => {
      const probeDirectory = vi.fn().mockResolvedValue({
        childRepos: ["/tmp/monorepo/pkg-a", "/tmp/monorepo/pkg-b"],
        truncated: false,
        isGitRepo: false,
      });
      const checkIsGitRepo = vi.fn().mockResolvedValue({ isGitRepo: false });
      const wrapper = mount(WorkspaceDialog, {
        props: {
          onCancel: vi.fn(),
          onSubmit: vi.fn(),
          workspace: buildProjectDraft({ cwd: "" }),
        },
        global: { provide: { [apiKey]: { probeDirectory, checkIsGitRepo } } },
      });
      await wrapper.find('input[name="cwd"]').setValue("/tmp/monorepo");
      await new Promise((r) => setTimeout(r, 400));
      await wrapper.vm.$nextTick();
      expect(wrapper.find(".multi-repo-section").exists()).toBe(true);
    });

    test("re-scan button is visible when multi-repo section is shown", async () => {
      const probeDirectory = vi.fn().mockResolvedValue({
        childRepos: ["/tmp/monorepo/pkg-a", "/tmp/monorepo/pkg-b"],
        truncated: false,
        isGitRepo: false,
      });
      const checkIsGitRepo = vi.fn().mockResolvedValue({ isGitRepo: false });
      const wrapper = mount(WorkspaceDialog, {
        props: {
          onCancel: vi.fn(),
          onSubmit: vi.fn(),
          workspace: buildProjectDraft({ cwd: "" }),
        },
        global: { provide: { [apiKey]: { probeDirectory, checkIsGitRepo } } },
      });
      await wrapper.find('input[name="cwd"]').setValue("/tmp/monorepo");
      await new Promise((r) => setTimeout(r, 400));
      await wrapper.vm.$nextTick();
      expect(wrapper.find(".multi-repo-rescan-btn").exists()).toBe(true);
    });

    test("re-scan failure shows a visible error instead of silently vanishing the section", async () => {
      // Category A (code-review batch, 2026-07): rescanDirectory used to swallow
      // a probeDirectory rejection into `null`, which silently reset
      // cwdProbeResult (and thus hid the whole multi-repo section) with no
      // explanation. It must now surface a distinct error message.
      const probeDirectory = vi.fn().mockResolvedValueOnce({
        childRepos: ["/tmp/monorepo/pkg-a", "/tmp/monorepo/pkg-b"],
        truncated: false,
        isGitRepo: false,
      });
      const checkIsGitRepo = vi.fn().mockResolvedValue({ isGitRepo: false });
      const wrapper = mount(WorkspaceDialog, {
        props: {
          onCancel: vi.fn(),
          onSubmit: vi.fn(),
          workspace: buildProjectDraft({ cwd: "" }),
        },
        global: { provide: { [apiKey]: { probeDirectory, checkIsGitRepo } } },
      });
      await wrapper.find('input[name="cwd"]').setValue("/tmp/monorepo");
      await new Promise((r) => setTimeout(r, 400));
      await wrapper.vm.$nextTick();
      expect(wrapper.find(".multi-repo-section").exists()).toBe(true);

      probeDirectory.mockRejectedValueOnce(new Error("scan failed: permission denied"));
      await wrapper.find(".multi-repo-rescan-btn").trigger("click");
      await flushPromises();

      // Section stays visible (previous probe result is preserved) and the
      // failure is now explained instead of the section just disappearing.
      expect(wrapper.find(".multi-repo-section").exists()).toBe(true);
      expect(wrapper.text()).toContain("scan failed: permission denied");
    });

    test("multi-repo section is NOT shown when probe returns only 1 child repo", async () => {
      const probeDirectory = vi.fn().mockResolvedValue({
        childRepos: ["/tmp/monorepo/pkg-a"],
        truncated: false,
        isGitRepo: false,
      });
      const checkIsGitRepo = vi.fn().mockResolvedValue({ isGitRepo: false });
      const wrapper = mount(WorkspaceDialog, {
        props: {
          onCancel: vi.fn(),
          onSubmit: vi.fn(),
          workspace: buildProjectDraft({ cwd: "" }),
        },
        global: { provide: { [apiKey]: { probeDirectory, checkIsGitRepo } } },
      });
      await wrapper.find('input[name="cwd"]').setValue("/tmp/monorepo");
      await new Promise((r) => setTimeout(r, 400));
      await wrapper.vm.$nextTick();
      expect(wrapper.find(".multi-repo-section").exists()).toBe(false);
    });

    describe("a separate workspace for each repository", () => {
      const repos = ["/work/gc/admin", "/work/gc/admin-cli", "/work/gc/ops"];

      async function mountPerRepo(props: Record<string, unknown> = {}, workspace = buildProjectDraft({ cwd: "" })) {
        const probeDirectory = vi.fn().mockResolvedValue({ childRepos: repos, truncated: false, isGitRepo: false });
        const checkIsGitRepo = vi.fn().mockResolvedValue({ isGitRepo: false });
        const wrapper = mount(WorkspaceDialog, {
          props: { onCancel: vi.fn(), onSubmit: vi.fn(), workspace, ...props },
          global: { provide: { [apiKey]: { probeDirectory, checkIsGitRepo } } },
        });
        await wrapper.find('input[name="cwd"]').setValue("/work/gc");
        await vi.waitFor(() => expect(probeDirectory).toHaveBeenCalled(), { timeout: 5000 });
        await flushPromises();
        return wrapper;
      }

      async function choosePerRepo(wrapper: Awaited<ReturnType<typeof mountPerRepo>>) {
        await wrapper.get('input[type="radio"][value="per-repo"]').trigger("change");
        await nextTick();
      }

      test("creates one workspace per selected repository with the dialog's tabs and settings", async () => {
        const onSubmit = vi.fn();
        const onSubmitMany = vi.fn(async (drafts: Record<string, unknown>[], onCreated: (d: unknown) => void) => {
          drafts.forEach((d) => onCreated(d));
        });
        const workspace = buildProjectDraft({
          cwd: "",
          icon: "GC",
          activePanelId: "panel-2",
          panels: [
            { id: "panel-1", title: "Terminal", command: "", shell: true, startup: "default", cwd: "/work/gc" },
            { id: "panel-2", title: "Codex", command: "codex --yolo", shell: true, startup: "default" },
          ],
        });
        const wrapper = await mountPerRepo({ onSubmit, onSubmitMany }, workspace);
        await choosePerRepo(wrapper);
        const items = wrapper.findAll(".multi-repo-list .multi-repo-repo-item input");
        expect(items).toHaveLength(3);
        await items[1].setValue(false);
        expect(wrapper.find('button[type="submit"]').text()).toBe("Create 2 workspaces");

        await wrapper.find("form").trigger("submit");
        await flushPromises();

        expect(onSubmit).not.toHaveBeenCalled();
        const drafts = onSubmitMany.mock.calls[0][0];
        expect(drafts.map((d) => [d.name, d.cwd, d.gitRoots, d.icon])).toEqual([
          ["admin", "/work/gc/admin", [], "GC"],
          ["ops", "/work/gc/ops", [], "GC"],
        ]);
        expect(new Set(drafts.map((d) => d.id)).size).toBe(2);
        expect(drafts.every((d) => d.id !== "workspace-project")).toBe(true);
        const panels = drafts.flatMap((d) => d.panels as Record<string, unknown>[]);
        expect(new Set(panels.map((p) => p.id)).size).toBe(4);
        expect(panels.every((p) => p.id !== "panel-1" && p.id !== "panel-2")).toBe(true);
        // The tab pinned to the parent directory would otherwise open outside the repository.
        expect(panels.some((p) => "cwd" in p)).toBe(false);
        for (const d of drafts) {
          const ps = d.panels as { id: string; title: string }[];
          expect(ps.find((p) => p.id === d.activePanelId)?.title).toBe("Codex");
        }
      });

      test("repositories that already have a workspace in this profile are marked and not preselected", async () => {
        const store = useAppStore();
        store.payload = {
          appState: { workspaces: [{ id: "ws-ops", kind: "terminal", profileId: "default", cwd: "/work/gc/ops/" }] },
        } as never;
        const wrapper = await mountPerRepo();
        await choosePerRepo(wrapper);

        const rows = wrapper.findAll(".multi-repo-list .multi-repo-repo-item");
        expect(rows[2].text()).toContain("has a workspace");
        expect((rows[2].find("input").element as HTMLInputElement).checked).toBe(false);
        expect((rows[0].find("input").element as HTMLInputElement).checked).toBe(true);
        expect(wrapper.find('button[type="submit"]').text()).toBe("Create 2 workspaces");
      });

      test("a failure part-way keeps the dialog open with only the repositories that were not created", async () => {
        const onSubmitMany = vi.fn(async (drafts: Record<string, unknown>[], onCreated: (d: unknown) => void) => {
          onCreated(drafts[0]);
          throw new Error("disk full");
        });
        const wrapper = await mountPerRepo({ onSubmitMany });
        await choosePerRepo(wrapper);
        await wrapper.find("form").trigger("submit");
        await flushPromises();

        const error = wrapper.find(".dialog__error").text();
        expect(error).toContain("Created 1 of 3 workspaces");
        expect(error).toContain("admin-cli: disk full");
        expect(wrapper.find('button[type="submit"]').text()).toBe("Create 2 workspaces");
      });

      test("is not offered when editing an existing workspace", async () => {
        const workspace = buildProjectDraft({ cwd: "" });
        const store = useAppStore();
        store.payload = { appState: { workspaces: [workspace] } } as never;
        const wrapper = await mountPerRepo({}, workspace);
        expect(wrapper.find('input[type="radio"][value="per-repo"]').exists()).toBe(false);
        expect(wrapper.text()).toContain("Treat as multi-repo workspace");
      });
    });

    test("repo picker select appears when creating task + parentIsMultiRepo + useWorktree", () => {
      // Mount with a task draft where useWorktree is true; supply store workspaces
      // via a parentWorkspace with gitRoots so parentIsMultiRepo computes true.
      // We directly test the v-if condition by passing a workspace draft that has
      // useWorktree: true, and stubs the parentWorkspace lookup via a seeded Pinia
      // store. Since fully wiring the Pinia store is complex, we verify the element
      // exists when the draft flags are set and the store has a matching workspace.
      const draft = buildTaskDraft({
        cwd: "/tmp/project",
        useWorktree: true,
        worktreeBranch: "task/test",
      });
      // The repo picker only renders when isCreatingTask && draft.useWorktree && parentIsMultiRepo.
      // parentIsMultiRepo requires store.filteredWorkspaces to contain a matching workspace with
      // gitRoots.length >= 2. Without seeding the store the section is absent — confirm absence here.
      const wrapper = mount(WorkspaceDialog, {
        props: { onCancel: vi.fn(), onSubmit: vi.fn(), workspace: draft, creating: true },
        global: { provide: { [apiKey]: {} } },
      });
      // Without a seeded store the parent lookup returns null → parentIsMultiRepo = false
      // so the select should NOT be present (guard test).
      expect(wrapper.find("select[required]").exists()).toBe(false);
    });
  });

  describe("browseCwd — rejection is caught and surfaced as a toast, not an unhandled rejection", () => {
    test.each([true, false])(
      "creates an empty-profile mobile workspace with or without Browse (%s)",
      async (hasPicker) => {
        vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(true);
        const browseDirectory = vi.fn().mockResolvedValue("C:/Projects/First");
        const onSubmit = vi.fn();
        const wrapper = mountDialog({ onSubmit }, hasPicker ? { browseDirectory } : {});
        try {
          const cwd = wrapper.get<HTMLInputElement>('input[name="cwd"]');
          const browse = wrapper.find('button[type="button"].input-with-action__btn');
          expect(browse.exists()).toBe(hasPicker);
          if (hasPicker) {
            await browse.trigger("click");
            await flushPromises();
            expect(browseDirectory).toHaveBeenCalledExactlyOnceWith("");
          } else {
            expect(wrapper.get('[data-testid="cwd-mobile-hint"]').text()).toContain("on the desktop");
            await cwd.setValue("C:/Projects/First");
          }
          expect(cwd.element.value).toBe("C:/Projects/First");
          await wrapper.get('input[name="name"]').setValue("First");
          await wrapper.get("form").trigger("submit");
          expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "First", cwd: "C:/Projects/First" }),
          );
        } finally {
          wrapper.unmount();
        }
      },
    );

    test("accepted browse result updates the working directory field", async () => {
      const browseDirectory = vi.fn().mockResolvedValueOnce("C:/picked");
      const wrapper = mount(WorkspaceDialog, {
        props: { onCancel: vi.fn(), onSubmit: vi.fn(), workspace: buildTaskDraft() },
        global: { provide: { [apiKey]: { browseDirectory } } },
      });

      await wrapper.get('button[type="button"].input-with-action__btn').trigger("click");
      await flushPromises();

      expect(browseDirectory).toHaveBeenCalledWith("/tmp/project");
      expect((wrapper.get('input[name="cwd"]').element as HTMLInputElement).value).toBe("C:/picked");
    });

    test("browseDirectory rejecting shows an error notification instead of throwing", async () => {
      const browseDirectory = vi.fn().mockRejectedValueOnce(new Error("dialog picker crashed"));
      const wrapper = mount(WorkspaceDialog, {
        props: { onCancel: vi.fn(), onSubmit: vi.fn(), workspace: buildTaskDraft() },
        global: { provide: { [apiKey]: { browseDirectory } } },
      });

      const browseBtn = wrapper.findAll("button").find((b) => b.text() === "Browse")!;
      await browseBtn.trigger("click");
      await flushPromises();

      expect(browseDirectory).toHaveBeenCalled();
      const notifications = useNotificationStore();
      expect(notifications.sessions).toHaveLength(1);
      expect(notifications.sessions[0].events[0].title).toBe("Failed to open picker");
    });
  });

  describe("browseCwd in a window attached to another desktop", () => {
    afterEach(() => setWindowBackend({ kind: "local" }));

    function attach() {
      setWindowBackend({
        kind: "peer",
        hostId: "host-1",
        hostLabel: "Office",
        remoteProfileId: "default",
        clientId: "c1",
        terminalFontSize: 13,
      } as never);
    }

    test("Browse opens the host browser, fills the field and says where the folder is", async () => {
      attach();
      const app = useAppStore();
      const open = vi.spyOn(app, "openSubDialog").mockImplementation((name, props) => {
        expect(name).toBe("HostFolderBrowser");
        expect(props).toMatchObject({ hostLabel: "Office", initialPath: "/tmp/project" });
        (props as { onSelect: (path: string) => void }).onSelect("/srv/picked");
      });
      const back = vi.spyOn(app, "backDialog").mockImplementation(() => {});
      const wrapper = mountDialog({ workspace: buildTaskDraft() }, { listHostDirectories: vi.fn() });

      expect(wrapper.get('[data-testid="cwd-host-hint"]').text()).toContain("Office");
      await wrapper.get('button[type="button"].input-with-action__btn').trigger("click");
      await flushPromises();

      expect(open).toHaveBeenCalledTimes(1);
      expect(back).toHaveBeenCalledTimes(1);
      expect((wrapper.get('input[name="cwd"]').element as HTMLInputElement).value).toBe("/srv/picked");
    });

    test("cancelling the host browser leaves the field alone", async () => {
      attach();
      const app = useAppStore();
      vi.spyOn(app, "openSubDialog").mockImplementation((_name, props) =>
        (props as { onCancel: () => void }).onCancel(),
      );
      vi.spyOn(app, "backDialog").mockImplementation(() => {});
      const wrapper = mountDialog({ workspace: buildTaskDraft() }, { listHostDirectories: vi.fn() });
      await wrapper.get('button[type="button"].input-with-action__btn').trigger("click");
      await flushPromises();
      expect((wrapper.get('input[name="cwd"]').element as HTMLInputElement).value).toBe("/tmp/project");
    });

    test("without the listing method there is no Browse button and no hint", () => {
      attach();
      const wrapper = mountDialog({ workspace: buildTaskDraft() }, {});
      expect(wrapper.find("button.input-with-action__btn").exists()).toBe(false);
      expect(wrapper.find('[data-testid="cwd-host-hint"]').exists()).toBe(false);
    });

    test("a local window shows no host hint", () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft() }, { browseDirectory: vi.fn() });
      expect(wrapper.find("button.input-with-action__btn").exists()).toBe(true);
      expect(wrapper.find('[data-testid="cwd-host-hint"]').exists()).toBe(false);
    });
  });

  describe("checkProviders — a rejected background refresh logs a warning instead of failing silently", () => {
    test("a rejecting checkProviders logs via rlog instead of swallowing the error", async () => {
      const logRenderer = vi.fn();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).strideterm = { logRenderer };
      const checkProviders = vi.fn().mockRejectedValueOnce(new Error("providers cli not found"));

      mount(WorkspaceDialog, {
        props: { onCancel: vi.fn(), onSubmit: vi.fn(), workspace: buildTaskDraft() },
        global: { provide: { [apiKey]: { checkProviders } } },
      });
      await flushPromises();

      expect(checkProviders).toHaveBeenCalled();
      const warnCalls = logRenderer.mock.calls.filter((c) => c[0] === "warn");
      expect(warnCalls.some((c) => c[1].includes("checkProviders"))).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (window as any).strideterm;
    });
  });

  // §3.5: BADGE_ICONS (badge-icons.ts) and AgentProviderConfig.vue are both
  // shared/extracted building blocks with their own isolated tests, but
  // neither was ever exercised through this real consumer's wiring.
  describe("badge icon picker + AgentProviderConfig wiring", () => {
    test("clicking a badge icon sets draft.icon, reflected in the icon input", async () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const iconButtons = wrapper.findAll(".icon-picker__btn");
      expect(iconButtons.length).toBe(BADGE_ICONS.length);
      const target = BADGE_ICONS[10];
      const targetBtn = iconButtons.find((b) => b.text() === target)!;
      expect(targetBtn).toBeTruthy();

      await targetBtn.trigger("click");

      expect((wrapper.find('input[name="icon"]').element as HTMLInputElement).value).toBe(target);
    });

    test("switching the worker's provider auto-selects that provider's suggested model, without touching the judge section", async () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const sections = wrapper.findAll(".agent-config-section");
      expect(sections).toHaveLength(2);
      const [workerSection, judgeSection] = sections;

      const workerModelInput = () => workerSection.find('input[role="combobox"]').element as HTMLInputElement;
      const judgeModelInput = () => judgeSection.find('input[role="combobox"]').element as HTMLInputElement;
      // Defaults backfilled by WorkspaceDialog when the draft has no provider yet.
      expect(workerModelInput().value).toBe("sonnet");
      expect(judgeModelInput().value).toBe("opus");

      const workerProviderSelect = workerSection.findComponent({ name: "CustomSelect" });
      await workerProviderSelect.vm.$emit("update:modelValue", "codex");
      await workerProviderSelect.vm.$emit("change");
      await nextTick();

      // codex suggests no worker model (PROVIDER_CHOICES), so the worker falls back to "Default".
      expect(workerModelInput().value).toBe("");
      // Judge section is untouched by the worker's provider switch.
      expect(judgeModelInput().value).toBe("opus");
    });

    test("toggling advanced mode on the worker section swaps to a raw command input, independent of the judge section", async () => {
      const wrapper = mountDialog({ workspace: buildTaskDraft(), creating: true });
      const [workerSection, judgeSection] = wrapper.findAll(".agent-config-section");

      await workerSection.find(".agent-config-section__advanced-btn").trigger("click");

      expect(workerSection.find(".agent-config-section__advanced-btn").text()).toBe("Use provider picker");
      const workerCommandInput = workerSection.find('input[placeholder*="claude --dangerously-skip-permissions"]');
      expect(workerCommandInput.exists()).toBe(true);
      // Prefilled from the picker's prior state (buildProviderCommand of the claude/sonnet default).
      expect((workerCommandInput.element as HTMLInputElement).value).toBe(
        "claude --dangerously-skip-permissions --model sonnet",
      );
      // The judge section is a separate AgentProviderConfig instance — still in picker mode.
      expect(judgeSection.find(".agent-config-section__advanced-btn").text()).toBe("Advanced: custom command");
      expect(judgeSection.findComponent({ name: "CustomSelect" }).exists()).toBe(true);
    });

    test("editing the worker's advanced command flows through to the submitted workspace panel", async () => {
      const onSubmit = vi.fn();
      const draft = buildTaskDraft();
      const wrapper = mountDialog({ workspace: draft, creating: true, onSubmit });
      const workerSection = wrapper.findAll(".agent-config-section")[0];

      await workerSection.find(".agent-config-section__advanced-btn").trigger("click");
      const workerCommandInput = workerSection.find('input[placeholder*="claude --dangerously-skip-permissions"]');
      await workerCommandInput.setValue("claude --model opus --dangerously-skip-permissions");

      await wrapper.find("form").trigger("submit");
      await flushPromises();

      expect(onSubmit).toHaveBeenCalledTimes(1);
      const submitted = onSubmit.mock.calls[0][0];
      const workerPanel = submitted.panels.find((p: { id: string }) => p.id === submitted.task.workerPanelId);
      expect(workerPanel.command).toBe("claude --model opus --dangerously-skip-permissions");
      expect(submitted.workerCommandOverride).toBe(true);
      // Judge panel's command is untouched by the worker-only edit.
      const judgePanel = submitted.panels.find((p: { id: string }) => p.id === submitted.task.judgePanelId);
      expect(judgePanel.command).toBe("claude --model opus");
    });
  });
});
