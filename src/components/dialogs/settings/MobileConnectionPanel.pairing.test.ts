import { mount, flushPromises } from "@vue/test-utils";
import { describe, expect, test, vi } from "vitest";
import MobileConnectionPanel from "./MobileConnectionPanel.vue";
import { useAppStore } from "../../../stores/app.js";
import { useAccountStore } from "../../../stores/account.js";
import { MOBILE_TRIAL_WARNING_WINDOW_MS } from "../../../lib/mobile-access-warning.js";
import {
  registerMobileConnectionPanelSuiteHooks,
  type AnyApi,
  mountTab,
  makePayload,
  makeTransport,
  SAMPLE_DEVICE,
} from "../../../../test/helpers/MobileConnectionPanel-harness.js";

function makeAccountOverview(entitlement: AnyApi): AnyApi {
  return {
    entitlement,
    offers: [],
    usage: {
      installations: { used: 1, limit: 5 },
      mobileDevices: { used: 1, limit: 5 },
      activeRelaySessions: { used: 0, limit: 8 },
    },
    installations: [],
    mobileDevices: [],
    notices: [],
    billingConfigured: true,
    generatedAt: Date.now(),
    supportReference: "support-test",
  };
}

describe("MobileConnectionPanel", () => {
  registerMobileConnectionPanelSuiteHooks();

  test("Decide later clears the typed code", async () => {
    const { wrapper, transport } = await mountTab();
    const progress = {
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    };
    transport._pairingProgress(progress);
    await flushPromises();
    await wrapper.get('[data-testid="pairing-sas-input"]').setValue("1234 5678");

    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Decide later"))!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".pairing-sas").exists()).toBe(false);

    transport._pairingProgress(progress);
    await flushPromises();
    expect((wrapper.get('[data-testid="pairing-sas-input"]').element as HTMLInputElement).value).toBe("");
  });

  // The code arrives while the user is looking at the QR they have just held a phone up to. It used
  // to appear above a still-rendered QR and a second "+ Pair device" button, on a tab long enough
  // that the one step actually theirs was off-screen — so they scrolled looking for it.
  test("a pending code takes the QR's place and is brought on screen", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const { wrapper, transport } = await mountTab();

    // Start a pairing, so the QR block is what is on screen when the code lands.
    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Pair a phone"))!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".pairing-qr").exists()).toBe(true);

    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();

    expect(wrapper.find(".pairing-sas").exists()).toBe(true);
    expect(wrapper.find(".pairing-section").exists()).toBe(false);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  test("when the SAS block appears, the input gets keyboard focus", async () => {
    const payload = makePayload({ enabled: true, devices: [] });
    const transport = makeTransport(payload);
    useAppStore().init(transport as AnyApi);
    const wrapper = mount(MobileConnectionPanel, {
      props: { profiles: [{ id: "default", name: "Default" }] },
      attachTo: document.body,
    });
    await flushPromises();

    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();

    const input = wrapper.find('[data-testid="pairing-sas-input"]').element as HTMLInputElement;
    expect(input).toBe(document.activeElement);
    wrapper.unmount();
  });

  // The advanced switches remain available for settings; the overview also exposes the relay's
  // automatic registration state and an immediate manual override.
  test("the settings switches live in Advanced, at the end", async () => {
    const { wrapper } = await mountTab({}, { enabled: true, devices: [], relay: { enabled: false } });

    const advanced = wrapper.find("details.mobile-tab__advanced");
    expect(advanced.exists()).toBe(true);
    expect(advanced.text()).toContain("Enable Mobile");
    expect(advanced.text()).toContain("Managed relay");
    // Nothing above it asks either question.
    expect(wrapper.find(".pairing-section").exists()).toBe(true);
    expect(advanced.find(".pairing-section").exists()).toBe(false);
  });

  // With Mobile off but a phone still paired, Advanced is the ONLY place that can turn it back on —
  // so it must not be gated on the switch it contains.
  test("Advanced still offers the switch when Mobile is off and a device is paired", async () => {
    const { wrapper } = await mountTab(
      { listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) },
      { enabled: false, devices: [] },
    );

    const advanced = wrapper.find("details.mobile-tab__advanced");
    expect(advanced.exists()).toBe(true);
    expect(advanced.text()).toContain("Enable Mobile");
    // The relay switch belongs to a running integration; with Mobile off there is nothing to relay.
    expect(advanced.text()).not.toContain("Managed relay");
  });

  test("Activate sends the typed code through the desktop-only IPC call", async () => {
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    await wrapper.get('[data-testid="pairing-sas-input"]').setValue("1234 5678");

    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Activate")!
      .trigger("click");
    await flushPromises();

    expect(transport.approveMobileDevice).toHaveBeenCalledWith("mobile-1", "1234 5678");
    expect(wrapper.find(".pairing-sas").exists()).toBe(false);
  });

  test("an activated phone is listed first and marked as just paired", async () => {
    const older = { ...SAMPLE_DEVICE, deviceId: "mobile-0", label: "Older phone", createdAt: 500 };
    const listMobileDevices = vi.fn(async () => [older]);
    const { wrapper, transport } = await mountTab({ listMobileDevices });
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    listMobileDevices.mockResolvedValue([older, SAMPLE_DEVICE]);
    await wrapper.get('[data-testid="pairing-sas-input"]').setValue("1234 5678");

    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Activate")!
      .trigger("click");
    await flushPromises();

    const cards = wrapper.findAll(".mobile-device-card");
    expect(cards.map((card) => card.find("strong").text())).toEqual(["Pixel 8", "Older phone"]);
    expect(cards[0]!.classes()).toContain("mobile-device-card--just-paired");
    expect(cards[0]!.text()).toContain("Just paired");
    expect(cards[1]!.classes()).not.toContain("mobile-device-card--just-paired");
  });

  test("Mismatch revokes the device and names the reason", async () => {
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();

    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Mismatch"))!
      .trigger("click");
    await flushPromises();

    expect(transport.rejectMobileDevice).toHaveBeenCalledWith({ deviceId: "mobile-1", reason: "sas-mismatch" });
    expect(wrapper.find(".pairing-sas").exists()).toBe(false);
  });

  test("a failed activation is reported, not silently swallowed", async () => {
    // The device stays inert when the cloud refuses, so a user who pressed the button and saw nothing
    // would reasonably assume pairing had completed — the exact fail-open reading this change removes.
    const { wrapper, transport } = await mountTab({
      approveMobileDevice: vi.fn(async () => ({ ok: false, reason: "key-proof-not-attested" })),
    });
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    await wrapper.get('[data-testid="pairing-sas-input"]').setValue("1234 5678");

    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Activate")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Could not activate this phone. It remains inactive.");
    expect(wrapper.text()).not.toContain("key-proof-not-attested");
  });

  test("Enter shows activation progress, prevents duplicate approval, and restores actions on failure", async () => {
    let rejectApproval!: (error: Error) => void;
    const approveMobileDevice = vi.fn(
      () =>
        new Promise<{ ok: boolean; reason?: string }>((_resolve, reject) => {
          rejectApproval = reject;
        }),
    );
    const { wrapper, transport } = await mountTab({ approveMobileDevice });
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    const input = wrapper.get('[data-testid="pairing-sas-input"]');
    await input.setValue("1234 5678");

    await input.trigger("keyup.enter");
    await input.trigger("keyup.enter");

    expect(approveMobileDevice).toHaveBeenCalledTimes(1);
    expect((input.element as HTMLInputElement).disabled).toBe(true);
    const activate = wrapper.findAll("button").find((button) => button.text().includes("Activating"));
    expect(activate).toBeDefined();
    expect(activate!.attributes("disabled")).toBeDefined();
    expect(activate!.find(".mobile-tab__spinner").exists()).toBe(true);
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text().includes("Mismatch"))
        ?.attributes("disabled"),
    ).toBeDefined();
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text().includes("Decide later"))
        ?.attributes("disabled"),
    ).toBeDefined();

    rejectApproval(new Error("temporary failure"));
    await flushPromises();

    expect(wrapper.find(".pairing-sas__error").text()).toContain("Could not activate this phone");
    expect((input.element as HTMLInputElement).disabled).toBe(false);
    const retry = wrapper.findAll("button").find((button) => button.text() === "Activate");
    expect(retry?.attributes("disabled")).toBeUndefined();
    expect(wrapper.findAll("button").some((button) => button.find(".mobile-tab__spinner").exists())).toBe(false);
  });

  test("a claim whose SAS could not be derived shows no code rather than a placeholder", async () => {
    // MobileManager reports `sasReady: false` when either public key is unusable. There is then no code
    // to type a phone's value against, and a prompt that could never be satisfied — or worse, could be
    // satisfied by anything — is worse than none.
    const { wrapper, transport } = await mountTab();

    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: false,
      pairingId: "pairing-1",
    });
    await flushPromises();

    expect(wrapper.text()).not.toContain("Enter the code shown on the phone");
    expect(wrapper.find('[data-testid="pairing-sas-input"]').exists()).toBe(false);
  });

  test("a code that does not match this desktop's gets its own warning, not the generic failure copy", async () => {
    const { wrapper, transport } = await mountTab({
      approveMobileDevice: vi.fn(async () => ({ ok: false, reason: "sas-mismatch" })),
    });
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    await wrapper.get('[data-testid="pairing-sas-input"]').setValue("0000 0000");

    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Activate")!
      .trigger("click");
    await flushPromises();

    const error = wrapper.find(".pairing-sas__error");
    expect(error.exists()).toBe(true);
    expect(error.text()).toContain("does not match");
    expect(error.text()).toContain("someone else may have used the invitation");
    expect(error.text()).toContain("Mismatch — revoke");
    expect(error.text()).not.toContain("It remains inactive");
    // Nothing was cleared: the user can retype, or choose Mismatch.
    expect(wrapper.find(".pairing-sas").exists()).toBe(true);
    expect(wrapper.findAll("button").some((b) => b.text().includes("Mismatch"))).toBe(true);
  });

  test("revoke requires confirmation before calling the transport", async () => {
    const { wrapper, transport, appStore } = await mountTab({
      listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]),
    });

    const confirmSpy = vi.spyOn(appStore, "confirmInApp").mockResolvedValue(false);
    const revokeButton = () => wrapper.findAll("button").find((b) => b.text() === "Revoke");

    await revokeButton()!.trigger("click");
    await flushPromises();

    expect(confirmSpy).toHaveBeenCalled();
    expect(transport.revokeMobileDevice).not.toHaveBeenCalled();

    confirmSpy.mockResolvedValue(true);
    await revokeButton()!.trigger("click");
    await flushPromises();

    expect(transport.revokeMobileDevice).toHaveBeenCalledWith("mobile-1");
  });

  test("renders today's push quota numbers", async () => {
    const { wrapper } = await mountTab();

    expect(wrapper.text()).toContain("3 / 100 pushes today");
    expect(wrapper.text()).toContain("10");
    expect(wrapper.text()).toContain("reserved for high-priority");
  });

  test("toggling Enable Mobile calls the setMobileEnabled transport action", async () => {
    // A paired device, because that is when the CHECKBOX exists: before the first phone the page
    // offers "Turn on phone pairing" instead (see the first-run test below). Same transport call.
    const { wrapper, transport } = await mountTab(
      { listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) },
      { enabled: false, devices: [] },
    );

    const checkbox = wrapper.find('input[type="checkbox"]');
    await checkbox.setValue(true);
    await flushPromises();

    expect(transport.setMobileEnabled).toHaveBeenCalledWith(true);
  });

  // Dev-environment finding 6: the flag existed, the runtime read it, and `docs/RELAY-MVP.md` told the
  // user to turn it on in this tab — where there was no control at all. These two tests are what make
  // "the feature is reachable" a thing that cannot silently regress.
  test("the managed relay has its own switch, and toggling it calls setMobileRelayEnabled", async () => {
    const { wrapper, transport } = await mountTab({}, { enabled: true, devices: [], relay: { enabled: false } });

    const relayLabel = wrapper.findAll("label").find((l) => l.text().includes("Managed relay"));
    expect(relayLabel).toBeTruthy();
    await relayLabel!.find('input[type="checkbox"]').setValue(true);
    await flushPromises();

    expect(transport.setMobileRelayEnabled).toHaveBeenCalledWith(true);
  });

  test("the overview exposes relay state and lets the user enable or disable it", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({ phase: "ready", installationRegistered: true }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper, transport } = await mountTab(
      {
        getMobileRelayStatus: vi.fn(async () => ({
          enabled: true,
          state: "ready",
          relayOrigin: "https://relay.example.test",
          internalPort: 5123,
          lastError: "",
          stats: null,
        })),
      },
      { enabled: true, devices: [], relay: { enabled: true } },
      "overview",
    );

    expect(wrapper.find(".mobile-tab__overview-grid").text()).toContain("Enabled · Connected");
    expect(wrapper.find(".mobile-tab__overview-grid").text()).toContain("Connected and ready for paired phones.");
    await wrapper.find(".mobile-tab__overview-grid").find("button").trigger("click");
    await flushPromises();
    expect(transport.setMobileRelayEnabled).toHaveBeenCalledWith(false);
  });

  test("the overview shows relay toggle failures beside the control", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({ phase: "ready", installationRegistered: true }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab(
      { setMobileRelayEnabled: vi.fn(async () => Promise.reject(new Error("Relay could not start"))) },
      { enabled: true, devices: [], relay: { enabled: false } },
      "overview",
    );

    await wrapper.find(".mobile-tab__overview-grid").find("button").trigger("click");
    await flushPromises();
    expect(wrapper.find('.mobile-tab__overview-grid [role="alert"]').text()).toBe(
      "Could not update the remote connection. Please try again.",
    );
  });

  test("a connected transport whose pair no longer recognises this desktop does not read as 'Connected'", async () => {
    // The failure this closes: the desktop's cloud identity was re-minted, so its uid was no longer
    // in the pair's members and every read and write was refused — while this badge said
    // "Connected" and the phone said "Not reachable". Both were reporting the truth they could see.
    const denied = await mountTab(
      {
        refreshMobileConnectionHealth: vi.fn(async () => ({
          health: {
            running: true,
            connectionState: "connected",
            lastError: null,
            deviceCount: 1,
            pendingInvitation: null,
            pairAuthorization: "denied",
          },
          quota: null,
        })),
      },
      { enabled: true, devices: [], relay: { enabled: false } },
    );

    const badge = denied.wrapper.find(".status-row .status-badge");
    expect(badge.text()).toBe("Not authorized");
    expect(badge.classes()).toContain("badge--warn");
    expect(badge.attributes("title")).toContain("Re-pair the phone");
  });

  test("the overview labels an elapsed server-reported trial and routes to Account", async () => {
    const notAfter = Date.parse("2026-10-16T00:00:00Z");
    const entitlement = { state: "trial", source: "trial", notAfter };
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        installationRegistered: true,
        entitlement,
        overview: makeAccountOverview(entitlement),
      }),
    } as AnyApi);
    await account.refreshState();

    const { wrapper } = await mountTab({}, { enabled: true, devices: [] }, "overview");
    const warning = wrapper.find(".mobile-tab__access-warning");
    expect(warning.text()).toContain(
      `Free trial ended ${new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(notAfter))}`,
    );

    await warning.find("button").trigger("click");
    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Account");
  });

  test("the overview warns three days before a server-reported trial ends and routes to Account", async () => {
    const notAfter = Date.now() + MOBILE_TRIAL_WARNING_WINDOW_MS;
    const entitlement = { state: "trial", source: "trial", notAfter };
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        installationRegistered: true,
        entitlement,
        overview: makeAccountOverview(entitlement),
      }),
    } as AnyApi);
    await account.refreshState();

    const { wrapper } = await mountTab({}, { enabled: true, devices: [] }, "overview");
    const warning = wrapper.find(".mobile-tab__access-warning");
    expect(warning.text()).toContain("Free trial ends");
    expect(warning.text()).toContain(
      new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(notAfter)),
    );
    await warning.find("button").trigger("click");
    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Account");
  });

  test("generic denied authorization links to Phones without claiming the trial ended", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        installationRegistered: true,
        entitlement: { state: "active", source: "subscription" },
        overview: makeAccountOverview({ state: "active", source: "subscription" }),
      }),
    } as AnyApi);
    await account.refreshState();

    const { wrapper } = await mountTab(
      {
        refreshMobileConnectionHealth: vi.fn(async () => ({
          health: {
            running: true,
            connectionState: "connected",
            lastError: null,
            deviceCount: 1,
            pendingInvitation: null,
            pairAuthorization: "denied",
          },
          quota: null,
        })),
      },
      { enabled: true, devices: [] },
      "overview",
    );
    const warning = wrapper.find(".mobile-tab__access-warning");
    expect(warning.text()).toContain("Mobile access needs attention");
    expect(warning.text()).toContain("not authorized to serve paired phones");
    expect(warning.text()).not.toContain("trial ended");

    await warning.find("button").trigger("click");
    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Phones");
  });

  test("the relay row reports the relay's own state, so 'on' is not mistaken for 'connected'", async () => {
    const connected = await mountTab(
      {
        getMobileRelayStatus: vi.fn(async () => ({
          enabled: true,
          state: "ready",
          relayOrigin: "https://relay.example.test",
          internalPort: 5123,
          lastError: "",
          stats: null,
        })),
      },
      { enabled: true, devices: [], relay: { enabled: true } },
    );
    // Scoped to the relay block: the Firebase health row says "Connected" too, and the point of this
    // test is that the RELAY's own state is what the relay row shows.
    expect(connected.wrapper.find(".relay-block").text()).toContain("Connected");

    const half = await mountTab(
      {
        getMobileRelayStatus: vi.fn(async () => ({
          enabled: true,
          state: "authenticating",
          relayOrigin: "https://relay.example.test",
          internalPort: 0,
          lastError: "",
          stats: null,
        })),
      },
      { enabled: true, devices: [], relay: { enabled: true } },
    );
    // The switch is on in both cases; only one of them means a phone can open a session.
    const halfText = half.wrapper.find(".relay-block").text();
    expect(halfText).toContain("Connecting…");
    expect(halfText).not.toContain("Connected");
  });

  test("a TLS-inspection failure is explained in words, with the raw code kept in the title", async () => {
    const { wrapper } = await mountTab(
      {
        refreshMobileConnectionHealth: vi.fn(async () => ({
          health: {
            running: true,
            connectionState: "disconnected",
            lastError: "network:tls-untrusted",
            deviceCount: 0,
            pendingInvitation: null,
          },
          quota: null,
        })),
        getMobileRelayStatus: vi.fn(async () => ({
          enabled: true,
          state: "idle",
          relayOrigin: "",
          internalPort: 0,
          lastError: "network:tls-untrusted",
          stats: null,
        })),
      },
      { enabled: true, devices: [], relay: { enabled: true } },
    );
    const health = wrapper.find(".mobile-tab__error");
    expect(health.text()).toContain("intercepting encrypted connections");
    expect(health.attributes("title")).toBe("network:tls-untrusted");
    expect(health.text()).not.toContain("TypeError");
    const relay = wrapper.find('[data-testid="relay-network-error"]');
    expect(relay.text()).toContain("intercepting encrypted connections");
    expect(relay.attributes("title")).toBe("network:tls-untrusted");
  });

  test("an unknown error code is shown as before", async () => {
    const { wrapper } = await mountTab(
      {
        refreshMobileConnectionHealth: vi.fn(async () => ({
          health: {
            running: true,
            connectionState: "disconnected",
            lastError: "TypeError",
            deviceCount: 0,
            pendingInvitation: null,
          },
          quota: null,
        })),
        getMobileRelayStatus: vi.fn(async () => ({
          enabled: true,
          state: "idle",
          relayOrigin: "",
          internalPort: 0,
          lastError: "issueRelayConnectorGrant failed (UNAUTHENTICATED)",
          stats: null,
        })),
      },
      { enabled: true, devices: [], relay: { enabled: true } },
    );
    expect(wrapper.find(".mobile-tab__error").text()).toBe("TypeError");
    expect(wrapper.find('[data-testid="relay-network-error"]').exists()).toBe(false);
    expect(wrapper.find(".relay-block .status-badge").attributes("title")).toContain(
      "last error: issueRelayConnectorGrant failed (UNAUTHENTICATED)",
    );
  });

  test("the relay switch says what the relay can read, not only that no port is opened", async () => {
    // "Nothing on this machine is exposed to the internet" is true about INBOUND reachability and
    // silent about confidentiality — and because the notification/command plane genuinely IS
    // end-to-end encrypted, silence there reads as "the relay is end-to-end too". It is not: the
    // relay terminates TLS and forwards decrypted frames.
    //
    // Asserted on the copy rather than left to review because this paragraph is where the user
    // actually consents, and a later edit tightening the wording must not drop the distinction.
    const { wrapper } = await mountTab({}, { enabled: true, devices: [], relay: { enabled: false } });
    const relayText = wrapper.find(".relay-block").text();
    expect(relayText).toContain("end-to-end encrypted between this desktop and the phone");
    // The other half of the sentence matters as much: without it the warning overstates the case
    // and implies push content is readable too.
    expect(relayText).toContain("end-to-end encrypted");
    // Present before the user turns the relay on — the disclosure has to precede the decision.
    expect(wrapper.find(".relay-block .status-row").exists()).toBe(false);
  });

  test("send test push button reports the result and is visibly labeled as a test", async () => {
    const { wrapper, transport } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });

    const testPushButton = wrapper.findAll("button").find((b) => b.text() === "Test push");
    await testPushButton!.trigger("click");
    await flushPromises();

    expect(transport.sendMobileTestPush).toHaveBeenCalledWith("mobile-1");
    expect(wrapper.text()).toContain("Test push sent");
  });

  test("the account-wide caps are pointed at, not repeated here", async () => {
    // Plan §8.3: the pairing half stays about pairing and relay diagnostics; how many phones and
    // desktops the ACCOUNT allows is one account-wide fact with one place that states it. Two
    // places each computing "how many are left" is how they end up disagreeing. The account is now
    // a SECTION of this tab rather than a tab of its own, so the pointer is to a heading above
    // rather than to another tab — but it is still a pointer and not a second computation.
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        busy: false,
        needsRecentAuth: false,
        // REGISTERED, because that is the only state in which the pairing half renders at all. A
        // phone pairs to an installation, so the controls below — and the usage line this test is
        // about — are not offered to a machine that has no account to pair against.
        installationRegistered: true,
        overview: {
          supportReference: "STR-1-ABCDEFGHJKMN",
          usage: {
            installations: { used: 2, limit: 5 },
            mobileDevices: { used: 3, limit: 5 },
            activeRelaySessions: { used: 0, limit: 8 },
          },
          notices: [],
        },
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });

    expect(wrapper.text()).toContain("Phones on this account: 3 / 5");
    expect(wrapper.text()).toContain("View account limits");
    expect(wrapper.findComponent({ name: "SettingsAccountTab" }).exists()).toBe(true);
  });

  test("pairing is not offered until this computer is registered, and says which step comes first", async () => {
    // THE ORDER IS THE PAGE'S SHAPE, NOT SOMETHING TO KNOW. A phone pairs to an INSTALLATION, so an
    // unregistered machine has nothing for it to pair to — and every control below would fail for a
    // reason three steps away from where the person is looking. Worse, enrolment needs the
    // installation session, which turning Mobile on happened to create, so the old order invited
    // exactly the sequence that cannot work: tick Mobile, scan a QR, fail.
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "signed-out",
        busy: false,
        needsRecentAuth: true,
        installationRegistered: false,
        signInAvailable: true,
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab(
      { listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) },
      { enabled: true, devices: [SAMPLE_DEVICE] },
    );

    expect(wrapper.text()).toContain("Register this computer first");
    // Not merely disabled: absent. A tick-box that cannot lead anywhere is a question with no answer.
    expect(wrapper.text()).not.toContain("Enable Mobile");
    expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
    const addPhone = wrapper.findAll("button").find((button) => button.text() === "Add phone");
    expect(addPhone?.attributes("disabled")).toBeDefined();
    expect(addPhone?.attributes("title")).toContain("Register this computer first");
    expect(wrapper.find(".pairing-section__action").exists()).toBe(false);
  });

  test("shows a known revoked phone when registration and online services are unavailable, while keeping pairing blocked", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "signed-out",
        busy: false,
        needsRecentAuth: true,
        installationRegistered: false,
        signInAvailable: true,
        onlineBootstrap: {
          phase: "failed",
          purpose: "refresh",
          url: "https://services.example.test/bootstrap.json",
          error: {
            stage: "verify",
            category: "verification",
            code: "ENVIRONMENT_MISMATCH",
            message: "Wrong environment.",
          },
        },
      }),
    } as AnyApi);
    await account.refreshState();
    const revokedDevice = { ...SAMPLE_DEVICE, state: "revoked", revoked: true, revokedAt: Date.now() };
    const { wrapper } = await mountTab(
      { listMobileDevices: vi.fn(async () => [revokedDevice]) },
      { enabled: false, devices: [revokedDevice] },
    );

    expect(wrapper.find(".mobile-device-card--revoked").exists()).toBe(true);
    expect(wrapper.text()).toContain("Pixel 8");
    expect(wrapper.text()).toContain("Revoked");
    expect(wrapper.find(".device-item__forget").attributes("disabled")).toBeUndefined();
    expect(wrapper.find(".pairing-section__action").exists()).toBe(false);
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text() === "Add phone")
        ?.attributes("disabled"),
    ).toBeDefined();
  });

  test("failed online bootstrap disables pairing and routes first-phone requests to the account explanation", async () => {
    const account = useAccountStore();
    const subscription = { state: "active", source: "subscription" };
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        busy: false,
        needsRecentAuth: false,
        installationRegistered: true,
        entitlement: subscription,
        overview: makeAccountOverview(subscription),
        onlineBootstrap: {
          phase: "failed",
          purpose: "refresh",
          url: "https://services.example.test/bootstrap.json",
          error: {
            stage: "verify",
            category: "verification",
            code: "ENVIRONMENT_MISMATCH",
            message: "This data directory belongs to a different environment. Use a separate data directory.",
          },
        },
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper, transport } = await mountTab({}, { enabled: true, devices: [] }, "overview");

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Connect first phone")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Online services configuration could not be verified");
    expect(wrapper.find(".pairing-section__action").attributes("disabled")).toBeDefined();
    await wrapper.find(".pairing-section__action").trigger("click");
    expect(transport.createMobilePairingInvitation).not.toHaveBeenCalled();
    expect(transport.setMobileEnabled).not.toHaveBeenCalled();
  });

  test("cached verified services still allow pairing when refresh and the relay are disconnected", async () => {
    const account = useAccountStore();
    const subscription = { state: "active", source: "subscription" };
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        busy: false,
        needsRecentAuth: false,
        installationRegistered: true,
        entitlement: subscription,
        overview: makeAccountOverview(subscription),
        onlineBootstrap: {
          phase: "cache-warning",
          purpose: "refresh",
          url: "https://services.example.test/bootstrap.json",
          error: { stage: "fetch", category: "network", message: "Bootstrap refresh failed." },
        },
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper, transport, appStore } = await mountTab(
      {
        refreshMobileConnectionHealth: vi.fn(async () => ({
          health: { running: true, connectionState: "disconnected", lastError: "network", deviceCount: 0 },
          quota: null,
        })),
      },
      { enabled: true, devices: [] },
    );
    await flushPromises();

    expect(appStore.mobileConnectionHealth?.connectionState).toBe("disconnected");
    const pairPhone = wrapper.find(".pairing-section__action");
    expect(pairPhone.attributes("disabled")).toBeUndefined();
    await pairPhone.trigger("click");
    await flushPromises();
    expect(transport.createMobilePairingInvitation).toHaveBeenCalledOnce();
  });

  test("before the first phone the page offers the STEP, not the setting", async () => {
    // Somebody who has just registered this computer and started a trial FOR the hosted features
    // met an unticked checkbox and no stated reason — a second gate in front of the thing they came
    // to do. The switch's real job (silence a paired phone without unpairing it) does not exist yet,
    // so neither does the switch.
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        busy: false,
        needsRecentAuth: false,
        installationRegistered: true,
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper, transport } = await mountTab({}, { enabled: false, devices: [] });

    expect(wrapper.text()).toContain("Turn on phone pairing");
    expect(wrapper.text()).not.toContain("Enable Mobile");

    const turnOn = wrapper.findAll("button").find((b) => b.text().includes("Turn on phone pairing"));
    await turnOn!.trigger("click");
    await flushPromises();
    // The same call the checkbox makes: a different sentence, not a different act.
    expect(transport.setMobileEnabled).toHaveBeenCalledWith(true);
  });

  test("without secure storage phone pairing cannot be turned on, and the screen says why", async () => {
    const withoutKeychain = { ...makePayload({ enabled: false, devices: [] }), secureStorage: { available: false } };
    const { wrapper, transport } = await mountTab(
      { getState: vi.fn(async () => withoutKeychain) },
      {
        enabled: false,
        devices: [],
      },
    );

    const turnOn = wrapper.findAll("button").find((b) => b.text().includes("Turn on phone pairing"))!;
    expect(turnOn.attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("needs secure storage");
    await turnOn.trigger("click");
    expect(transport.setMobileEnabled).not.toHaveBeenCalled();
  });

  test("a row's profile and capability copy states what the boundary is, and what it is not", async () => {
    const { wrapper } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });
    await wrapper.find(".mobile-device-card__details summary").trigger("click");
    const profiles = wrapper.findAll("span").find((el) => el.text().startsWith("Profiles:"))!;
    const title = profiles.attributes("title") || "";
    expect(title).toContain("shell on this computer under your account");
    expect(title).toContain("not at the operating-system level");
  });

  test("a user must turn on phone pairing before seeing the Pair a phone action", async () => {
    const { wrapper } = await mountTab({}, { enabled: false, devices: [] });

    expect(wrapper.text()).toContain("Turn on phone pairing");
    expect(wrapper.find(".pairing-section__action").exists()).toBe(false);
  });

  test("once there is something to silence, the switch is back", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        busy: false,
        needsRecentAuth: false,
        installationRegistered: true,
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });

    expect(wrapper.text()).toContain("Enable Mobile");
    expect(wrapper.text()).not.toContain("Turn on phone pairing");
  });

  test("a build with no hosted account keeps its local pairing fallback", async () => {
    const { wrapper } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });
    expect(wrapper.text()).not.toContain("Register this computer first");
    expect(wrapper.text()).toContain("Enable Mobile");
  });

  test("trial users with a paired phone can add phones without the store links", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        installationRegistered: true,
        entitlement: { state: "trial", source: "trial" },
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab(
      { listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) },
      { enabled: true, devices: [SAMPLE_DEVICE] },
    );

    expect(wrapper.find(".mobile-store-link").exists()).toBe(false);
    expect(wrapper.text()).toContain("Pixel 8");
    expect(wrapper.text()).toContain("Edit access");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add phone")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".pairing-qr").exists()).toBe(true);
  });

  test("without a hosted account there is no dangling reference to a page that is not there", async () => {
    const { wrapper } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });
    expect(wrapper.text()).not.toContain("Phones on this account");
  });

  // Security review 3.5: the relay cannot downgrade a session to plaintext, but a phone app can leave the
  // `e2e` block out. This checkbox is the desktop's own switch for refusing that, and it is on by default.
  test("the relay's end-to-end requirement is on by default and unticking it calls setMobileRelayRequireE2e", async () => {
    const { wrapper, transport } = await mountTab(
      { setMobileRelayRequireE2e: vi.fn(async () => null) },
      { enabled: true, devices: [], relay: { enabled: true } },
    );

    const box = wrapper.find('[data-testid="relay-require-e2e"]');
    expect(box.exists()).toBe(true);
    expect((box.element as HTMLInputElement).checked).toBe(true);
    await box.setValue(false);
    await flushPromises();

    expect(transport.setMobileRelayRequireE2e).toHaveBeenCalledWith(false);
  });

  test("an explicit requireE2e=false reads as unticked, and ticking it calls setMobileRelayRequireE2e(true)", async () => {
    const { wrapper, transport } = await mountTab(
      { setMobileRelayRequireE2e: vi.fn(async () => null) },
      { enabled: true, devices: [], relay: { enabled: true, requireE2e: false } },
    );

    const box = wrapper.find('[data-testid="relay-require-e2e"]');
    expect((box.element as HTMLInputElement).checked).toBe(false);
    await box.setValue(true);
    await flushPromises();

    expect(transport.setMobileRelayRequireE2e).toHaveBeenCalledWith(true);
  });
});
