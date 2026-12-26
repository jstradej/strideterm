import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useAppStore } from "../../stores/app.js";
import { useSshStore } from "../../stores/ssh.js";
import SshHostsDialog from "./SshHostsDialog.vue";
import { flushPromises } from "@vue/test-utils";

vi.mock("../workspace/TerminalPane.vue", () => ({ default: { template: "<div class='terminal-pane-stub' />" } }));

function createTestTransport(
  start: () => Promise<{ sessionId: string; mode: "ssh2" | "system-ssh"; status: "authenticated" | "process-running" }>,
  savedHosts: unknown[] = [],
) {
  return {
    isRemote: false,
    sshHostsList: vi.fn(async () => savedHosts),
    sshKeysList: vi.fn(async () => []),
    sshCertsList: vi.fn(async () => []),
    sshCapabilitiesGet: vi.fn(async () => ({ permissions: { canManageHosts: true }, systemSsh: true })),
    sshTestStart: vi.fn(start),
    sshTestStop: vi.fn(async () => ({ ok: true })),
    onSshTestState: vi.fn(),
    onSshState: vi.fn(),
    onSshConnectionState: vi.fn(),
    onSshAuthPrompt: vi.fn(),
    onSshAuthPromptCancel: vi.fn(),
    onSshHostKeyChange: vi.fn(),
    sshHostsCreate: vi.fn(),
    sshHostsUpdate: vi.fn(),
  };
}

const hosts = [
  { id: "host-1", name: "Production", host: "prod.example.com", auth: { methods: ["agent"] }, advanced: {} },
  { id: "host-2", name: "Staging", host: "staging.example.com", auth: { methods: ["agent"] }, advanced: {} },
];

describe("SshHostsDialog", () => {
  beforeEach(() => setActivePinia(createPinia()));

  test("imports only after preview and invalidates the preview when the path changes", async () => {
    const ssh = useSshStore();
    const read = vi
      .spyOn(ssh, "importKnownHosts")
      .mockResolvedValueOnce({
        path: "/known",
        digest: "reviewed",
        entries: [{ host: "test.example", port: 22, fingerprint: "SHA256:sample", keyType: "ssh-ed25519", line: 1 }],
        skipped: 0,
        conflicts: 0,
        alreadyTrusted: 0,
      })
      .mockResolvedValueOnce({
        path: "/known",
        digest: "reviewed",
        imported: 1,
        skipped: 0,
        conflicts: 0,
        alreadyTrusted: 0,
      });
    const wrapper = mount(SshHostsDialog);
    const button = (text: string) => wrapper.findAll("button").find((b) => b.text() === text);
    await button("Import known_hosts…")!.trigger("click");
    expect(read).not.toHaveBeenCalled();
    await button("Preview")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("SHA256:sample");
    expect(wrapper.text()).toContain("before adding them to Built-in SSH");
    expect(wrapper.text()).toContain("The OpenSSH file stays unchanged");
    expect(button("Import 1 reviewed entry")).toBeTruthy();
    expect(wrapper.text()).toContain("(line 1)");
    await button("Import 1 reviewed entry")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("1 entry added to Built-in SSH");
    await wrapper.get(".ssh-known-hosts-import__path input").setValue("/changed");
    expect(button("Import 1 reviewed entry")).toBeUndefined();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  test("lets the user choose the key of a server listed with several types", async () => {
    const options = [
      { keyType: "ssh-ed25519", fingerprint: "SHA256:new", line: 2 },
      { keyType: "ssh-rsa", fingerprint: "SHA256:old", line: 1 },
    ];
    const counts = { path: "/known", digest: "reviewed", skipped: 0, conflicts: 0, alreadyTrusted: 0 };
    const read = vi
      .spyOn(useSshStore(), "importKnownHosts")
      .mockResolvedValueOnce({
        ...counts,
        entries: [
          { host: "many.example", port: 22, ...options[0], options },
          { host: "one.example", port: 22, keyType: "ssh-rsa", fingerprint: "SHA256:only", line: 3 },
        ],
      })
      .mockResolvedValueOnce({ ...counts, imported: 2 });
    const wrapper = mount(SshHostsDialog);
    const button = (text: string) => wrapper.findAll("button").find((b) => b.text() === text);
    await button("Import known_hosts…")!.trigger("click");
    await button("Preview")!.trigger("click");
    await flushPromises();
    const select = wrapper.get('[aria-label="Key to save for many.example:22"]');
    expect(select.text()).toContain("SHA256:new");
    expect(wrapper.findAll(".ssh-known-hosts-import__list .custom-select")).toHaveLength(1);
    await select.trigger("click");
    const old = [...document.querySelectorAll(".custom-select__option")].find((o) =>
      o.textContent?.includes("SHA256:old"),
    );
    old!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    await button("Import 2 reviewed entries")!.trigger("click");
    await flushPromises();
    expect(read).toHaveBeenLastCalledWith({
      path: "/known",
      digest: "reviewed",
      action: "confirm",
      choices: [{ host: "many.example", port: 22, fingerprint: "SHA256:old" }],
    });
    wrapper.unmount();
  });

  test("editing the path invalidates approval before import", async () => {
    const read = vi.spyOn(useSshStore(), "importKnownHosts").mockResolvedValueOnce({
      path: "/known",
      digest: "reviewed",
      entries: [{ host: "test.example", port: 22, fingerprint: "SHA256:sample", keyType: "ssh-ed25519", line: 1 }],
      skipped: 0,
      conflicts: 0,
      alreadyTrusted: 0,
    });
    const wrapper = mount(SshHostsDialog);
    const button = (text: string) => wrapper.findAll("button").find((b) => b.text() === text);
    await button("Import known_hosts…")!.trigger("click");
    await button("Preview")!.trigger("click");
    await flushPromises();
    expect(button("Import 1 reviewed entry")).toBeTruthy();
    await wrapper.get(".ssh-known-hosts-import__path input").setValue("/changed");
    expect(button("Import 1 reviewed entry")).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  test("explains unsupported records and prevents confirming an empty preview", async () => {
    const ssh = useSshStore();
    vi.spyOn(ssh, "importKnownHosts").mockResolvedValue({
      path: "/known",
      digest: "empty",
      entries: [],
      skipped: 2,
      conflicts: 1,
      alreadyTrusted: 0,
    });
    const wrapper = mount(SshHostsDialog);
    const button = (text: string) => wrapper.findAll("button").find((b) => b.text() === text);
    await button("Import known_hosts…")!.trigger("click");
    await button("Preview")!.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Hashed hostnames, patterns and revoked keys are skipped");
    expect(wrapper.text()).toContain("2 skipped · 1 conflict");
    expect(wrapper.text()).toContain("No new entries are available to import.");
    expect(wrapper.text()).toContain("one key per address and port");
    expect(button("Import 0 reviewed entries")).toBeUndefined();
    wrapper.unmount();
  });

  test("embedded host book header aligns title, help, search and compact Add Host action", async () => {
    const ssh = useSshStore();
    ssh.hosts = [
      { id: "host-1", name: "Production", host: "prod.example.com" },
      { id: "host-2", name: "Staging", host: "stage.example.com" },
    ] as never;
    ssh.capabilities = { permissions: { canManageHosts: true } } as never;
    const wrapper = mount(SshHostsDialog, { props: { embedded: true } });

    expect(wrapper.get(".ssh-hosts-dialog__toolbar-title h3").text()).toBe("Saved hosts");
    expect(wrapper.find('[aria-label="Saved host book help"]').exists()).toBe(true);
    expect(wrapper.get('[aria-label="Search saved hosts"]').attributes("placeholder")).toBe("Search hosts…");
    expect(wrapper.get(".ssh-hosts-dialog__toolbar-actions .button").classes()).toContain("button--small");
    await wrapper.get('[aria-label="Search saved hosts"]').setValue("prod");
    expect(wrapper.findAll(".ssh-host-card")).toHaveLength(1);
    expect(wrapper.get(".ssh-host-card").text()).toContain("prod.example.com");
    wrapper.unmount();
  });

  test("standalone host management retains its own heading and hides embedded heading", () => {
    const wrapper = mount(SshHostsDialog);
    expect(wrapper.get(".dialog__header h2").text()).toBe("Manage Hosts");
    expect(wrapper.find(".ssh-hosts-dialog__toolbar-title").exists()).toBe(false);
    wrapper.unmount();
  });

  test("canceling the in-app host deletion confirmation leaves the host untouched", async () => {
    const app = useAppStore();
    const confirmInApp = vi.spyOn(app, "confirmInApp").mockResolvedValue(false);
    const nativeConfirm = vi.spyOn(window, "confirm");
    const ssh = useSshStore();
    ssh.capabilities = { permissions: { canManageHosts: true } } as never;
    ssh.hosts = [{ id: "host-1", name: "Production", host: "prod.example.com" } as never];
    const deleteHost = vi.spyOn(ssh, "deleteHost");
    const wrapper = mount(SshHostsDialog);

    await wrapper.get(".ssh-host-card__actions .button--danger").trigger("click");

    expect(confirmInApp).toHaveBeenCalledWith(
      expect.objectContaining({ cancelLabel: "Cancel", confirmLabel: "Delete host", danger: true }),
    );
    expect(deleteHost).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(ssh.hosts).toHaveLength(1);
    wrapper.unmount();
  });

  test("Add Host stops an inline transfer first and stays on the list if stopping fails", async () => {
    const app = useAppStore();
    app.payload = { appState: { settings: { ssh: { defaultLaunchVia: "ssh2" } } } } as never;
    const ssh = useSshStore();
    ssh.capabilities = { permissions: { canManageHosts: true } } as never;
    ssh.hosts = [
      {
        id: "host-1",
        name: "Build",
        host: "build.example.com",
        username: "builder",
        auth: { methods: ["publickey"], keyRef: "key-1" },
        advanced: { launchVia: "ssh2" },
      } as never,
    ];
    ssh.keys = [{ id: "key-1", label: "Build key", publicKey: "ssh-ed25519 AAAA" } as never];
    vi.spyOn(ssh, "startKeyTransfer").mockImplementation(async () => {
      ssh.keyTransferStates = {
        transfer: { operationId: "transfer", hostId: "host-1", keyId: "key-1", status: "connecting" },
      };
      return { operationId: "transfer", status: "connecting" };
    });
    const stop = vi.spyOn(ssh, "stopKeyTransfer").mockRejectedValue(new Error("stop rejected"));
    const wrapper = mount(SshHostsDialog);

    await wrapper
      .findAll(".ssh-host-card__actions button")
      .find((button) => button.text().includes("Transfer public key"))!
      .trigger("click");
    await wrapper.get(".ssh-key-transfer-dialog__footer button.button:not(.button--ghost)").trigger("click");
    await flushPromises();
    await wrapper.get(".ssh-hosts-dialog__toolbar .button").trigger("click");
    await flushPromises();

    expect(stop).toHaveBeenCalledWith("transfer");
    expect(wrapper.find(".ssh-host-editor").exists()).toBe(false);
    expect(wrapper.find(".ssh-key-transfer-dialog--inline").exists()).toBe(true);
    expect(wrapper.text()).toContain("Could not stop the key transfer: stop rejected");
    wrapper.unmount();
  });

  test("tests only the selected host inline and keeps OpenSSH process status neutral", async () => {
    let finishStart!: (result: { sessionId: string; mode: "system-ssh"; status: "process-running" }) => void;
    const api = createTestTransport(
      () =>
        new Promise((resolve) => (finishStart = resolve)) as Promise<{
          sessionId: string;
          mode: "system-ssh";
          status: "process-running";
        }>,
      hosts,
    );
    const app = useAppStore();
    const quickAdd = vi.spyOn(app, "quickAddTemplateTab");
    const ssh = useSshStore();
    ssh.init(api as never);
    ssh.bindEvents();
    ssh.hosts = hosts as never;
    ssh.capabilities = { permissions: { canManageHosts: true }, systemSsh: true } as never;
    const wrapper = mount(SshHostsDialog);
    await flushPromises();

    const cards = wrapper.findAll(".ssh-host-card");
    const firstTest = cards[0].findAll("button").find((button) => button.text().includes("Test connection"))!;
    await firstTest.trigger("click");
    await flushPromises();
    expect(cards[0].text()).toContain("Testing…");
    expect(cards[0].findComponent({ name: "Spinner" }).exists()).toBe(true);
    expect(
      cards[1]
        .findAll("button")
        .find((button) => button.text().includes("Test connection"))
        ?.attributes("disabled"),
    ).toBeDefined();
    expect(cards[1].findComponent({ name: "Spinner" }).exists()).toBe(false);

    finishStart({ sessionId: "ssh-test:row", mode: "system-ssh", status: "process-running" });
    await flushPromises();
    expect(cards[0].text()).toContain("verification is pending");
    expect(cards[0].find(".terminal-pane-stub").exists()).toBe(true);
    expect(cards[0].find(".success").exists()).toBe(false);
    await cards[0]
      .findAll("button")
      .find((button) => button.text() === "Stop test")!
      .trigger("click");
    await flushPromises();

    expect(api.sshTestStop).toHaveBeenCalledWith({ sessionId: "ssh-test:row" });
    expect(cards[0].text()).toContain("SSH process started; authentication was not confirmed.");
    expect(api.sshHostsCreate).not.toHaveBeenCalled();
    expect(api.sshHostsUpdate).not.toHaveBeenCalled();
    expect(quickAdd).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("reports Built-in authentication success directly on its row after cleanup", async () => {
    const api = createTestTransport(
      async () => ({
        sessionId: "ssh-test:builtin-row",
        mode: "ssh2",
        status: "authenticated",
      }),
      [hosts[0]],
    );
    const ssh = useSshStore();
    ssh.init(api as never);
    ssh.hosts = [hosts[0]] as never;
    ssh.capabilities = { permissions: { canManageHosts: true } } as never;
    const wrapper = mount(SshHostsDialog);
    await wrapper
      .findAll(".ssh-host-card button")
      .find((button) => button.text().includes("Test connection"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("Authentication succeeded."));

    expect(api.sshTestStop).toHaveBeenCalledWith({ sessionId: "ssh-test:builtin-row" });
    expect(wrapper.find(".ssh-host-card .ssh-connection-test").exists()).toBe(false);
    expect(wrapper.get(".ssh-host-card__test-result--success").text()).toBe("Authentication succeeded.");
    wrapper.unmount();
  });

  test("reports OpenSSH sign-in success without claiming host-key verification", async () => {
    const api = createTestTransport(
      async () => ({ sessionId: "ssh-test:openssh-row", mode: "system-ssh", status: "authenticated" }),
      [hosts[0]],
    );
    const ssh = useSshStore();
    ssh.init(api as never);
    ssh.hosts = [hosts[0]] as never;
    ssh.capabilities = { permissions: { canManageHosts: true }, systemSsh: true } as never;
    const wrapper = mount(SshHostsDialog);

    await wrapper
      .findAll(".ssh-host-card button")
      .find((button) => button.text().includes("Test connection"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("OpenSSH sign-in succeeded."));

    expect(wrapper.get(".ssh-host-card__test-result--success").text()).toBe("OpenSSH sign-in succeeded.");
    wrapper.unmount();
  });

  test("keeps a failed test on its host row and retries the same host", async () => {
    const api = createTestTransport(
      async () => ({
        sessionId: "ssh-test:retry-row",
        mode: "ssh2",
        status: "authenticated",
      }),
      [hosts[0]],
    );
    api.sshTestStart.mockRejectedValueOnce(new Error("Connection refused"));
    const ssh = useSshStore();
    ssh.init(api as never);
    ssh.hosts = [hosts[0]] as never;
    ssh.capabilities = { permissions: { canManageHosts: true } } as never;
    const wrapper = mount(SshHostsDialog);

    await wrapper
      .findAll(".ssh-host-card button")
      .find((button) => button.text().includes("Test connection"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("Connection refused"));
    expect(wrapper.find(".ssh-host-card__test-result--error").exists()).toBe(true);
    await wrapper
      .findAll(".ssh-host-card button")
      .find((button) => button.text().includes("Test again"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("Authentication succeeded."));

    expect(api.sshTestStart).toHaveBeenCalledTimes(2);
    expect(api.sshTestStop).toHaveBeenCalledWith({ sessionId: "ssh-test:retry-row" });
    wrapper.unmount();
  });

  test("waits for automatic Built-in cleanup already in progress before closing Manage Hosts", async () => {
    const api = createTestTransport(
      async () => ({
        sessionId: "ssh-test-close-parent",
        mode: "ssh2",
        status: "authenticated",
      }),
      [hosts[0]],
    );
    let finishStop!: (result: { ok: true }) => void;
    api.sshTestStop.mockImplementation(() => new Promise((resolve) => (finishStop = resolve)) as Promise<{ ok: true }>);
    const ssh = useSshStore();
    ssh.init(api as never);
    ssh.hosts = [hosts[0]] as never;
    ssh.capabilities = { permissions: { canManageHosts: true } } as never;
    const wrapper = mount(SshHostsDialog);
    await wrapper
      .findAll(".ssh-host-card button")
      .find((button) => button.text().includes("Test connection"))!
      .trigger("click");
    await flushPromises();

    await vi.waitFor(() => expect(api.sshTestStop).toHaveBeenCalled());
    expect(wrapper.find(".dialog__header button").exists()).toBe(false);
    await wrapper.get(".ssh-hosts-dialog__footer button").trigger("click");
    await flushPromises();
    expect(wrapper.emitted("cancel")).toBeFalsy();
    finishStop({ ok: true });
    await vi.waitFor(() => expect(wrapper.emitted("cancel")).toBeTruthy());

    wrapper.unmount();
  });
});
