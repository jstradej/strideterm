/**
 * ConnectionDialog.vue merges AzureConnectionDialog.vue and
 * GitHubConnectionDialog.vue into one component parametrized by a `provider`
 * prop (review 2026-07 §3.1 point 6). These tests cover both the shared
 * picker-rejection regression (previously duplicated per-dialog) and the
 * provider-specific field set / verification panel / save payload shape.
 */
import { describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import ConnectionDialog from "./ConnectionDialog.vue";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";

beforeEach(() => {
  setActivePinia(createPinia());
});

test("Escape keeps a changed provider connection until discard is confirmed", async () => {
  const confirm = vi.spyOn(useAppStore(), "confirmInApp").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const wrapper = mount(ConnectionDialog, { props: { provider: "github", connection: { id: "gh-1", label: "Team" } } });
  await wrapper.get("input[maxlength='60']").setValue("Work");
  const dialog = wrapper.vm as unknown as { requestClose: () => Promise<void> };
  await dialog.requestClose();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: "Keep editing" }));
  expect(wrapper.emitted("cancel")).toBeUndefined();
  await dialog.requestClose();
  expect(wrapper.emitted("cancel")).toHaveLength(1);
  wrapper.unmount();
});

describe("ConnectionDialog — browseReviewRoot", () => {
  test.each(["azure", "github"] as const)(
    "provider=%s: a rejecting browseDirectory shows an error notification instead of throwing",
    async (provider) => {
      const browseDirectory = vi.fn().mockRejectedValueOnce(new Error("picker crashed"));
      const wrapper = mount(ConnectionDialog, {
        props: { provider },
        global: { provide: { [apiKey]: { browseDirectory } } },
      });

      const browseBtn = wrapper.findAll("button").find((b) => b.text() === "Browse")!;
      await browseBtn.trigger("click");
      await flushPromises();

      expect(browseDirectory).toHaveBeenCalled();
      const notifications = useNotificationStore();
      expect(notifications.sessions).toHaveLength(1);
      expect(notifications.sessions[0].events[0].title).toBe("Failed to open picker");
    },
  );
});

describe("ConnectionDialog — provider=azure", () => {
  test("renders the Azure DevOps header, Organization URL, Login/UPN, and Project filters", () => {
    const wrapper = mount(ConnectionDialog, { props: { provider: "azure" } });
    expect(wrapper.find(".eyebrow").text()).toBe("Azure DevOps");
    expect(wrapper.text()).toContain("Organization URL");
    expect(wrapper.text()).toContain("Login / UPN");
    expect(wrapper.text()).toContain("Project filters");
    expect(wrapper.text()).not.toContain("Host URL");
    expect(wrapper.text()).not.toContain("Owner filters");
  });

  test("Label/PollSeconds and filter rows use the two-col grid class", () => {
    const wrapper = mount(ConnectionDialog, { props: { provider: "azure" } });
    expect(wrapper.find(".grid.grid--two-col").exists()).toBe(true);
  });

  test("Test connection calls verifyAzureConnection and renders the project-chip verification panel", async () => {
    const verifyAzureConnection = vi.fn().mockResolvedValue({ projectCount: 2, projects: [{ name: "Alpha" }] });
    const wrapper = mount(ConnectionDialog, {
      props: { provider: "azure" },
      global: { provide: { [apiKey]: { verifyAzureConnection } } },
    });

    await wrapper.find('input[placeholder="https://dev.azure.com/your-org"]').setValue("https://dev.azure.com/org");
    await wrapper.find('input[placeholder="me@company.com"]').setValue("me@company.com");
    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Test connection"))!
      .trigger("click");
    await flushPromises();

    expect(verifyAzureConnection).toHaveBeenCalled();
    expect(wrapper.text()).toContain("2 projects available");
    expect(wrapper.text()).toContain("Alpha");
  });

  test("submitting builds the Azure-shaped payload (orgUrl/login/projectFilters, no hostUrl/ownerFilters)", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const wrapper = mount(ConnectionDialog, { props: { provider: "azure", onSave } });

    await wrapper.find('input[placeholder="https://dev.azure.com/your-org"]').setValue("https://dev.azure.com/org");
    await wrapper.find('input[placeholder="me@company.com"]').setValue("me@company.com");
    await wrapper.find('input[placeholder="Platform, Mobile"]').setValue("Platform, Mobile");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        orgUrl: "https://dev.azure.com/org",
        login: "me@company.com",
        projectFilters: ["Platform", "Mobile"],
      }),
    );
    const payload = onSave.mock.calls[0][0];
    expect(payload).not.toHaveProperty("hostUrl");
    expect(payload).not.toHaveProperty("ownerFilters");
  });
});

describe("ConnectionDialog — provider=github", () => {
  function mountGitHub(props: Record<string, unknown> = {}, provide: Record<string, unknown> = {}) {
    return mount(ConnectionDialog, {
      props: { provider: "github", ...props },
      global: { provide },
    });
  }

  test("renders the GitHub header, Host URL (defaulted), Owner filters, and no Login/Organization fields", () => {
    const wrapper = mountGitHub();
    expect(wrapper.find(".eyebrow").text()).toBe("GitHub");
    expect(wrapper.text()).toContain("Host URL");
    expect(wrapper.text()).toContain("Owner filters");
    expect(wrapper.text()).not.toContain("Organization URL");
    expect(wrapper.text()).not.toContain("Login / UPN");
    expect(wrapper.text()).not.toContain("Project filters");
    expect((wrapper.find('input[placeholder="https://github.com"]').element as HTMLInputElement).value).toBe(
      "https://github.com",
    );
  });

  test("Label/PollSeconds and filter rows use the plain (non-two-col) grid class", () => {
    const wrapper = mountGitHub();
    expect(wrapper.findAll(".grid").every((el) => !el.classes().includes("grid--two-col"))).toBe(true);
  });

  test("does not render Azure-only tooltips on shared fields", () => {
    const wrapper = mountGitHub();
    const labelInput = wrapper.find('input[maxlength="60"]');
    expect(labelInput.attributes("title")).not.toContain("Azure");
  });

  test("shows GitHub-only reviewer-count-style inline reviewer badges are not applicable here — verification panel renders an identity sentence instead", async () => {
    const verifyGitHubConnection = vi.fn().mockResolvedValue({ login: "octocat", name: "The Octocat" });
    const wrapper = mountGitHub({}, { [apiKey]: { verifyGitHubConnection } });

    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Test connection"))!
      .trigger("click");
    await flushPromises();

    expect(verifyGitHubConnection).toHaveBeenCalled();
    expect(wrapper.text()).toContain("Authenticated as");
    expect(wrapper.text()).toContain("octocat");
    expect(wrapper.text()).toContain("The Octocat");
    expect(wrapper.text()).not.toContain("projects available");
  });

  test("submitting builds the GitHub-shaped payload (hostUrl/ownerFilters, no orgUrl/login/projectFilters)", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const wrapper = mountGitHub({ onSave });

    await wrapper.find('input[placeholder="my-org, my-user"]').setValue("my-org, my-user");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        hostUrl: "https://github.com",
        ownerFilters: ["my-org", "my-user"],
      }),
    );
    const payload = onSave.mock.calls[0][0];
    expect(payload).not.toHaveProperty("orgUrl");
    expect(payload).not.toHaveProperty("login");
    expect(payload).not.toHaveProperty("projectFilters");
  });
});

describe("ConnectionDialog — provider=gitlab", () => {
  function mountGitLab(props: Record<string, unknown> = {}, provide: Record<symbol, unknown> = {}) {
    return mount(ConnectionDialog, { props: { provider: "gitlab", ...props }, global: { provide } });
  }

  test("renders the GitLab fields with the https://gitlab.com default and the scope hints", () => {
    const wrapper = mountGitLab();
    expect(wrapper.find(".eyebrow").text()).toBe("GitLab");
    expect((wrapper.find('input[placeholder="https://gitlab.com"]').element as HTMLInputElement).value).toBe(
      "https://gitlab.com",
    );
    const text = wrapper.text();
    expect(text).toContain("self-managed");
    expect(text).toContain("https://host/gitlab");
    expect(text).toContain("read_api");
    expect(text).toContain("write_repository");
    expect(text).toContain("Project filters");
    expect(text).toContain("SSH host");
    expect(text).not.toContain("Login / UPN");
    expect(text).not.toContain("Owner filters");
    expect(text).not.toContain("Organization URL");
  });

  test("warns that a plain http: host sends the token in cleartext, and not for https", async () => {
    const wrapper = mountGitLab();
    expect(wrapper.find('[data-testid="gitlab-insecure-url"]').exists()).toBe(false);
    await wrapper.find('input[placeholder="https://gitlab.com"]').setValue("http://gitlab.lan");
    const warning = wrapper.get('[data-testid="gitlab-insecure-url"]');
    expect(warning.text()).toContain("plain http");
    expect(warning.text()).toContain("token");
    await wrapper.find('input[placeholder="https://gitlab.com"]').setValue("https://gitlab.lan");
    expect(wrapper.find('[data-testid="gitlab-insecure-url"]').exists()).toBe(false);
  });

  test("the token input is a password field and is never prefilled when editing", () => {
    const wrapper = mountGitLab({
      connection: { id: "gl-1", label: "Work", hostUrl: "https://git.example.com", pat: "glpat-secret" },
    });
    const pat = wrapper.find('input[type="password"]');
    expect((pat.element as HTMLInputElement).value).toBe("");
    expect(wrapper.text()).toContain("leave empty to keep current token");
  });

  test("Test connection calls verifyGitLabConnection and renders login, version, scopes, expiry and warnings", async () => {
    const verifyGitLabConnection = vi.fn().mockResolvedValue({
      login: "alice",
      name: "Alice A",
      isBot: true,
      server: { version: "17.4.1", plan: "premium" },
      tokenInfo: { scopes: ["read_api"], expiresAt: "2027-01-01" },
      warnings: ["The token lacks the api scope: comments and merges will be refused."],
    });
    const wrapper = mountGitLab({}, { [apiKey]: { verifyGitLabConnection } });

    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Test connection"))!
      .trigger("click");
    await flushPromises();

    expect(verifyGitLabConnection).toHaveBeenCalled();
    const text = wrapper.text();
    expect(text).toContain("alice");
    expect(text).toContain("Alice A");
    expect(text).toContain("GitLab 17.4.1");
    expect(text).toContain("read_api");
    expect(text).toContain("2027-01-01");
    expect(text).toContain("bot user");
    expect(text).toContain("lacks the api scope");
  });

  test("a failed verification shows the error inline", async () => {
    const verifyGitLabConnection = vi.fn().mockRejectedValue(new Error("401 Unauthorized"));
    const wrapper = mountGitLab({}, { [apiKey]: { verifyGitLabConnection } });

    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Test connection"))!
      .trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("401 Unauthorized");
  });

  test("submitting builds the strict GitLab payload (no apiBaseUrl/tokenRef/login/orgUrl/ownerFilters)", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const wrapper = mountGitLab({ onSave });

    await wrapper.find('input[placeholder="group/project, group/subgroup"]').setValue("acme/web, acme/api");
    await wrapper.find('input[placeholder="gitlab-ssh.example.com"]').setValue("ssh.example.com");
    await wrapper.find('input[type="password"]').setValue("glpat-token");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload).toMatchObject({
      hostUrl: "https://gitlab.com",
      sshHost: "ssh.example.com",
      projectFilters: ["acme/web", "acme/api"],
      pat: "glpat-token",
    });
    for (const key of ["apiBaseUrl", "tokenRef", "login", "orgUrl", "ownerFilters", "repositoryFilters"])
      expect(payload).not.toHaveProperty(key);
  });

  test("a rejecting save keeps the dialog open and shows the error", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("save failed"));
    const wrapper = mountGitLab({ onSave });

    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(wrapper.text()).toContain("save failed");
    expect(wrapper.find('button[type="submit"]').attributes("disabled")).toBeUndefined();
  });
});

describe("ConnectionDialog — unknown provider", () => {
  test("fails instead of falling back to Azure DevOps", () => {
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => mount(ConnectionDialog, { props: { provider: "bitbucket" as never } })).toThrow(
      /Unknown connection provider/,
    );
    quiet.mockRestore();
  });
});

describe("ConnectionDialog — use this connection", () => {
  test.each(["azure", "github"] as const)(
    "provider=%s: the switch comes first and an unused connection has no refresh interval to set",
    async (provider) => {
      const wrapper = mount(ConnectionDialog, {
        props: { provider },
        global: { provide: { [apiKey]: {} } },
      });
      const labels = wrapper.findAll("form label").map((label) => label.text());
      expect(labels[0]).toBe("Use this connection");
      const interval = wrapper.get('input[type="number"]');
      expect(interval.attributes("disabled")).toBeUndefined();
      await wrapper.get('input[type="checkbox"]').setValue(false);
      expect(interval.attributes("disabled")).toBeDefined();
    },
  );
});

describe("ConnectionDialog — provider=gitea", () => {
  test("verifies and saves a self-hosted connection with a proxy path and repository filters", async () => {
    const hostUrl = "https://forge.example.test:8443/git";
    const verifyGiteaConnection = vi.fn().mockResolvedValue({ login: "reviewer", version: "1.26.3" });
    const onSave = vi.fn().mockResolvedValue(undefined);
    const wrapper = mount(ConnectionDialog, {
      props: { provider: "gitea", onSave },
      global: { provide: { [apiKey]: { verifyGiteaConnection } } },
    });

    await wrapper.find('input[placeholder="https://gitea.example.com"]').setValue(hostUrl);
    await wrapper.find('input[type="password"]').setValue("fixture-token");
    await wrapper.find('input[placeholder="owner/repo, team/*"]').setValue("owner/repo, team/*");
    expect(wrapper.get("a").attributes("href")).toBe(`${hostUrl}/user/settings/applications`);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();

    const expected = { hostUrl, pat: "fixture-token", repositoryFilters: ["owner/repo", "team/*"] };
    expect(verifyGiteaConnection).toHaveBeenCalledWith(expect.objectContaining(expected));
    expect(wrapper.text()).toContain("reviewer");
    expect(wrapper.text()).toContain("Server Gitea 1.26.3");
    expect(onSave).not.toHaveBeenCalled();

    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining(expected));
    expect(onSave.mock.calls[0][0].id).toBeUndefined();
  });
});
