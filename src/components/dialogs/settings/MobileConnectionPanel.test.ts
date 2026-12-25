import { mount, flushPromises } from "@vue/test-utils";
import QRCode from "qrcode";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import MobileConnectionPanel from "./MobileConnectionPanel.vue";
import { useAppStore } from "../../../stores/app.js";
import { useAccountStore } from "../../../stores/account.js";
import {
  registerMobileConnectionPanelSuiteHooks,
  type AnyApi,
  mountTab,
  makePayload,
  makeTransport,
  SAMPLE_DEVICE,
} from "../../../../test/helpers/MobileConnectionPanel-harness.js";

describe("MobileConnectionPanel", () => {
  registerMobileConnectionPanelSuiteHooks();

  test("uses accessible tabs with wrapping keyboard navigation", async () => {
    const account = useAccountStore();
    account.attach({ getAccountState: async () => ({ phase: "ready", installationRegistered: true }) } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab({}, { enabled: true, devices: [] }, "overview");
    const tabs = wrapper.findAll('[role="tab"]');

    expect(tabs.map((tab) => tab.attributes("aria-selected"))).toEqual(["true", "false", "false"]);
    await tabs[0]!.trigger("keydown", { key: "ArrowLeft" });

    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Account");
    expect(wrapper.find('[role="tab"][aria-selected="true"]').attributes("tabindex")).toBe("0");
  });

  test("opens Phones by default when the hosted account surface is unavailable", async () => {
    const payload = makePayload({ enabled: true, devices: [] });
    const transport = makeTransport(payload);
    useAppStore().init(transport as AnyApi);
    const wrapper = mount(MobileConnectionPanel, { props: { profiles: [{ id: "default", name: "Default" }] } });
    await flushPromises();

    expect(wrapper.find('[role="tabpanel"]').attributes("id")).toContain("phones-panel");
    expect(wrapper.text()).toContain("Connect your first phone");
    expect(wrapper.text()).toContain("Turn on phone pairing");
    expect(wrapper.find(".mobile-store-link").exists()).toBe(false);
  });

  test("shows both stores and a device-aware download QR code before phone pairing", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL").mockImplementation(async () => "data:image/png;base64,AA==");
    onTestFinished(() => qr.mockRestore());
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        installationRegistered: true,
        entitlement: { state: "trial", source: "trial" },
      }),
    } as AnyApi);
    await account.refreshState();
    const { wrapper } = await mountTab({}, { enabled: true, devices: [] });
    expect(account.available).toBe(true);
    expect(account.entitlement?.source).toBe("trial");
    const notice = wrapper.find(".mobile-store-link");

    expect(qr).toHaveBeenCalledWith("https://strideterm.com/mobile/get/", expect.any(Object));
    expect(notice.get("img").attributes("alt")).toContain("iPhone, iPad or Android");
    const storeLinks = [
      "https://apps.apple.com/app/id6843077559",
      "https://play.google.com/store/apps/details?id=com.strideterm.mobile",
    ];
    expect(notice.findAll("a").map((link) => link.attributes("href"))).toEqual(storeLinks);
    expect(wrapper.find(".pairing-section__action").text()).toContain("Pair a phone");

    await wrapper
      .findAll('[role="tab"]')
      .find((tab) => tab.text() === "Overview")!
      .trigger("click");
    expect(wrapper.findAll(".mobile-store-link a").map((link) => link.attributes("href"))).toEqual(storeLinks);
    expect(wrapper.text()).toContain("Connect first phone");
  });

  test("Connect first phone enables pairing and opens the QR in one click", async () => {
    let finishInvitation!: (invitation: AnyApi) => void;
    const pendingInvitation = new Promise<AnyApi>((resolve) => {
      finishInvitation = resolve;
    });
    const account = useAccountStore();
    const entitlement = { state: "trial", source: "trial", notAfter: Date.now() + 14 * 86_400_000 };
    account.attach({
      getAccountState: async () => ({
        phase: "ready",
        busy: false,
        ownerEmail: "owner@example.test",
        installationRegistered: true,
        signInAvailable: true,
        entitlement,
        overview: {
          entitlement,
          offers: [],
          usage: {
            installations: { used: 1, limit: 5 },
            mobileDevices: { used: 0, limit: 5 },
            activeRelaySessions: { used: 0, limit: 8 },
          },
          installations: [],
          mobileDevices: [],
          notices: [],
        },
      }),
    } as AnyApi);
    await account.refreshState();

    const { wrapper, transport } = await mountTab(
      {
        setMobileEnabled: vi.fn(async () => makePayload({ enabled: true, devices: [] })),
        createMobilePairingInvitation: vi.fn(() => pendingInvitation),
      },
      { enabled: false, devices: [] },
      "overview",
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Connect first phone")!
      .trigger("click");
    await flushPromises();

    expect(transport.setMobileEnabled).toHaveBeenCalledWith(true);
    expect(transport.createMobilePairingInvitation).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Phones");
    expect(wrapper.find('[role="status"].pairing-progress').text()).toContain("Generating pairing QR code…");
    expect(wrapper.find(".pairing-progress__spinner").exists()).toBe(true);

    finishInvitation({
      protocolVersion: 1,
      pairingId: "pairing-1",
      secret: "s",
      desktopLabel: "Desktop",
      desktopFingerprint: "AB:CD",
      expiresAt: Date.now() + 120_000,
    });
    await flushPromises();

    expect(wrapper.find(".pairing-progress").exists()).toBe(false);
    expect(wrapper.find(".pairing-qr").exists()).toBe(true);
  });

  test("shows an active account confirmation while the Phones panel is selected", async () => {
    const account = useAccountStore();
    account.attach({
      getAccountState: async () => ({
        phase: "signing-in",
        installationRegistered: true,
        auth: {
          phase: "awaiting-confirmation",
          email: "owner@example.test",
          purpose: "reauth",
          expiresAt: Date.now() + 900_000,
          canResendAt: Date.now() - 1,
          manualOnly: false,
          sendsUsed: 1,
          sendOutcome: "sent",
        },
      }),
    } as AnyApi);
    await account.refreshState();

    const { wrapper } = await mountTab();

    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Phones");
    expect(wrapper.text()).toContain("Email confirmed — finish on this computer");
    expect(wrapper.find(".account-auth").isVisible()).toBe(true);
  });

  test("opens Phones immediately when a pairing confirmation already exists at mount", async () => {
    const account = useAccountStore();
    account.attach({ getAccountState: async () => ({ phase: "ready", installationRegistered: true }) } as AnyApi);
    await account.refreshState();
    const payload = makePayload({ enabled: true, devices: [] });
    const transport = makeTransport(payload, {
      listMobileDevicesAwaitingApproval: vi.fn(async () => [
        { deviceId: "phone-1", label: "Pixel", sasReady: true, state: "keyProven" },
      ]),
    });
    const appStore = useAppStore();
    appStore.init(transport as AnyApi);
    appStore.mobilePairingSas = { deviceId: "phone-1", label: "Pixel" };

    const wrapper = mount(MobileConnectionPanel, {
      props: { profiles: [{ id: "default", name: "Default" }], initialView: "overview" },
    });
    await flushPromises();

    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe("Phones");
    expect(wrapper.text()).toContain("Enter the code shown on the phone");
  });

  test("keeps navigation and revoke available while paused but blocks pairing and device mutations", async () => {
    const account = useAccountStore();
    account.attach({ getAccountState: async () => ({ phase: "ready", installationRegistered: true }) } as AnyApi);
    await account.refreshState();
    const { wrapper, appStore } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });
    appStore.payload = {
      ...appStore.payload!,
      appState: {
        ...appStore.payload!.appState,
        settings: { ...appStore.payload!.appState.settings, remoteAccess: { paused: true } },
      },
    } as AnyApi;
    await flushPromises();

    expect(wrapper.find('[role="tab"]').attributes("disabled")).toBeUndefined();
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text() === "Edit access")!
        .attributes("disabled"),
    ).toBeDefined();
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text() === "Test push")!
        .attributes("disabled"),
    ).toBeDefined();
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text() === "Revoke")!
        .attributes("disabled"),
    ).toBeUndefined();
    expect(wrapper.text()).toContain("Phone access is paused");
  });

  test("renders the device list with platform, fingerprint, last seen, profiles, and capabilities", async () => {
    const { wrapper } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });

    expect(wrapper.text()).toContain("Pixel 8");
    expect(wrapper.text()).toContain("android");
    expect(wrapper.text()).toContain("Control tasks");
    await wrapper.find(".mobile-device-card__details summary").trigger("click");
    expect(wrapper.text()).toContain("Profiles: all, except none");
    // Review 2 §P0.7: the list must name concrete INSTALLATIONS. A label is whatever the phone
    // typed and two phones may share one; the fingerprint is the digest of the key the pairing
    // actually pinned, and is what a user compares against their phone before revoking a row.
    expect(wrapper.text()).toContain("AB:CD");
  });

  test("a device holding a live session shows Connected instead of last seen; the others keep last seen", async () => {
    let statusHandler: ((payload: AnyApi) => void) | null = null;
    const { wrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [
        SAMPLE_DEVICE,
        { ...SAMPLE_DEVICE, deviceId: "mobile-2", label: "iPhone 15" },
      ]),
      onMobileStatus: (fn: (payload: AnyApi) => void) => {
        statusHandler = fn;
      },
    });
    expect(wrapper.find(".device-item__connected").exists()).toBe(false);
    expect(wrapper.text()).toContain("last seen");

    statusHandler!({
      connectedDevices: [
        {
          deviceId: "mobile-1",
          name: "Pixel 8",
          profileId: "default",
          startedAt: 5000,
          remoteUiConnected: false,
          lastForegroundAt: null,
        },
      ],
    });
    await flushPromises();

    const connected = wrapper.findAll(".device-item__connected");
    expect(connected).toHaveLength(1);
    expect(connected[0]!.text()).toBe("Session active");
    // Only the other phone still reports last seen.
    expect(wrapper.text().match(/last seen/g)).toHaveLength(1);
  });

  test("separates authenticated remote UI connection from recent renderer activity", async () => {
    let statusHandler: ((payload: AnyApi) => void) | null = null;
    const { wrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]),
      onMobileStatus: (fn: (payload: AnyApi) => void) => {
        statusHandler = fn;
      },
    });
    statusHandler!({
      connectedDevices: [
        {
          deviceId: "mobile-1",
          name: "Pixel 8",
          profileId: "default",
          startedAt: 5000,
          remoteUiConnected: true,
          lastForegroundAt: Date.now(),
        },
      ],
    });
    await flushPromises();
    expect(wrapper.text()).toContain("Remote UI recently active");

    statusHandler!({
      connectedDevices: [
        {
          deviceId: "mobile-1",
          name: "Pixel 8",
          profileId: "default",
          startedAt: 5000,
          remoteUiConnected: true,
          lastForegroundAt: Date.now() - 120_000,
        },
      ],
    });
    await flushPromises();
    expect(wrapper.text()).toContain("Remote UI connected");
    expect(wrapper.text()).not.toContain("Remote UI recently active");
  });

  test("shows paired phones first and Add phone goes straight to the QR code", async () => {
    const { wrapper, transport } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });

    expect(wrapper.text()).toContain("Pixel 8");
    expect(wrapper.text()).toContain("shows a single-use QR code straight away");
    expect(wrapper.findAll("button").some((button) => button.text() === "Pair a phone")).toBe(false);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add phone")!
      .trigger("click");
    await flushPromises();

    expect(transport.createMobilePairingInvitation).toHaveBeenCalledOnce();
    expect(wrapper.find(".pairing-qr").exists()).toBe(true);
    expect(wrapper.findAll("button").some((button) => button.text() === "Pair a phone")).toBe(false);
  });

  test("cancelling an Add phone QR code returns to the phone list", async () => {
    const { wrapper, transport } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add phone")!
      .trigger("click");
    await flushPromises();

    await wrapper.find(".pairing-qr button").trigger("click");
    await flushPromises();

    expect(transport.cancelMobilePairingInvitation).toHaveBeenCalledOnce();
    expect(wrapper.find(".pairing-qr").exists()).toBe(false);
    expect(wrapper.find(".pairing-section__action").exists()).toBe(false);
    expect(wrapper.findAll("button").some((button) => button.text() === "Add phone")).toBe(true);
  });

  test("Add phone with Mobile turned off turns it on and shows the QR code", async () => {
    const { wrapper, transport } = await mountTab(
      {
        listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]),
        setMobileEnabled: vi.fn(async () => makePayload({ enabled: true, devices: [SAMPLE_DEVICE] })),
      },
      { enabled: false, devices: [SAMPLE_DEVICE] },
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add phone")!
      .trigger("click");
    await flushPromises();

    expect(transport.setMobileEnabled).toHaveBeenCalledWith(true);
    expect(transport.createMobilePairingInvitation).toHaveBeenCalledOnce();
    expect(wrapper.find(".pairing-qr").exists()).toBe(true);
  });

  test("a failed Add phone keeps its error and a retry on screen", async () => {
    const { wrapper, transport } = await mountTab({
      listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]),
      createMobilePairingInvitation: vi.fn(async () => {
        throw new Error("network down");
      }),
    });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add phone")!
      .trigger("click");
    await flushPromises();

    expect(transport.createMobilePairingInvitation).toHaveBeenCalledOnce();
    expect(wrapper.find(".pairing-section .mobile-tab__error").exists()).toBe(true);
    expect(wrapper.find(".pairing-section__action").text()).toBe("Pair a phone");
  });

  test("an open pairing setup follows pause and resume state", async () => {
    const { wrapper, appStore } = await mountTab({
      listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]),
      createMobilePairingInvitation: vi.fn(async () => {
        throw new Error("network down");
      }),
    });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Add phone")!
      .trigger("click");
    await flushPromises();

    const setPaused = (paused: boolean) => {
      appStore.payload = {
        ...appStore.payload!,
        appState: {
          ...appStore.payload!.appState,
          settings: { ...appStore.payload!.appState.settings, remoteAccess: { paused } },
        },
      } as AnyApi;
    };

    setPaused(true);
    await flushPromises();
    const pairButton = wrapper.find(".pairing-section__action");
    expect(pairButton.attributes("disabled")).toBeDefined();
    expect(pairButton.attributes("title")).toContain("Remote access is paused");

    setPaused(false);
    await flushPromises();
    expect(wrapper.find(".pairing-section__action").attributes("disabled")).toBeUndefined();
  });

  test("Add phone button is primary with and without active phones", async () => {
    // With a revoked device, mobileDevices.length > 0 so the button shows, but activePhoneCount === 0
    const { wrapper: noActiveWrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [{ ...SAMPLE_DEVICE, revoked: true }]),
    });
    const noActiveButton = noActiveWrapper.findAll("button").find((b) => b.text() === "Add phone");
    expect(noActiveButton).toBeTruthy();
    expect(noActiveButton!.classes()).toContain("button--primary");
    expect(noActiveButton!.classes()).not.toContain("button--ghost");

    const { wrapper: activeWrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]),
    });
    const activeButton = activeWrapper.findAll("button").find((b) => b.text() === "Add phone");
    expect(activeButton).toBeTruthy();
    expect(activeButton!.classes()).toContain("button--primary");
    expect(activeButton!.classes()).not.toContain("button--ghost");
    expect(activeButton!.attributes("title")).toContain("single-use pairing QR code");
  });

  test("the device row renders an iOS device as ios", async () => {
    // The row prints device.platform verbatim, and the whole suite used to pair only Android
    // fixtures — so nothing held the desktop to being platform-agnostic about a client that is
    // built for both.
    const { wrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [
        { ...SAMPLE_DEVICE, deviceId: "mobile-2", label: "iPhone 15", platform: "ios" },
      ]),
    });

    expect(wrapper.text()).toContain("iPhone 15");
    expect(wrapper.text()).toContain("ios");
  });

  test("a device waiting for the human decision says WHICH step it is waiting on", async () => {
    // Claimed is not paired, and "proving key" and "awaiting your confirmation" are different states a
    // user can act on differently (review 3 §P0.1). Without this, either one is indistinguishable from
    // "notifications are broken" — the support ticket the badge exists to prevent.
    const proving = await mountTab({
      listMobileDevices: vi.fn(async () => [
        { ...SAMPLE_DEVICE, state: "claimed", verifiedAt: null, activatedAt: null },
      ]),
    });
    expect(proving.wrapper.text()).toContain("proving key");

    const awaiting = await mountTab({
      listMobileDevices: vi.fn(async () => [{ ...SAMPLE_DEVICE, state: "keyProven", activatedAt: null }]),
    });
    expect(awaiting.wrapper.text()).toContain("awaiting your confirmation");
  });

  test("Review pairing opens the code prompt for the selected pending phone", async () => {
    const pendingDevices = [
      { ...SAMPLE_DEVICE, deviceId: "phone-1", label: "First phone", state: "keyProven", activatedAt: null },
      { ...SAMPLE_DEVICE, deviceId: "phone-2", label: "Second phone", state: "keyProven", activatedAt: null },
    ];
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { deviceId: "phone-1", label: "First phone", sasReady: true, state: "keyProven" },
        { deviceId: "phone-2", label: "Second phone", sasReady: true, state: "keyProven" },
      ]);
    const { wrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => pendingDevices),
      listMobileDevicesAwaitingApproval: listPending,
    });

    const reviewButtons = wrapper.findAll("button").filter((button) => button.text() === "Review pairing");
    await reviewButtons[1]!.trigger("click");
    await flushPromises();

    const prompt = wrapper.find(".pairing-sas");
    expect(prompt.text()).toContain("Second phone");
    expect(prompt.text()).not.toContain("First phone");
  });

  test("Review pairing on a phone with no derivable code says so instead of opening a prompt", async () => {
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ deviceId: "phone-1", label: "First phone", sasReady: false, state: "keyProven" }]);
    const { wrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [
        { ...SAMPLE_DEVICE, deviceId: "phone-1", label: "First phone", state: "keyProven", activatedAt: null },
      ]),
      listMobileDevicesAwaitingApproval: listPending,
    });

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Review pairing")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.find(".pairing-sas").exists()).toBe(false);
    expect(wrapper.text()).toContain("The pairing code for this phone is no longer available");
  });

  test("an active device carries no pending badge, and a revoked one carries only ", async () => {
    const { wrapper } = await mountTab({
      listMobileDevices: vi.fn(async () => [
        SAMPLE_DEVICE,
        {
          ...SAMPLE_DEVICE,
          deviceId: "mobile-2",
          state: "revoked",
          verifiedAt: null,
          activatedAt: null,
          revoked: true,
          revokedAt: 4000,
        },
      ]),
    });

    // A revoked device's pairing progress is not the interesting fact about it, and stacking two badges
    // would bury the one that matters.
    expect(wrapper.text()).not.toContain("awaiting your confirmation");
    expect(wrapper.text()).not.toContain("proving key");
    expect(wrapper.text()).toContain("Revoked");
  });

  test("desktop can pause and resume remote UI without changing the pairing", async () => {
    const setRemoteUiPaused = vi.fn(async () => makePayload({ enabled: true, devices: [] }));
    const { wrapper } = await mountTab({
      setMobileDeviceRemoteUiPaused: setRemoteUiPaused,
      listMobileDevices: vi.fn(async () => [{ ...SAMPLE_DEVICE, remoteUiPaused: true }]),
    });

    expect(wrapper.text()).toContain("Device paused");
    const resume = wrapper.findAll("button").find((button) => button.text() === "Resume");
    expect(resume).toBeDefined();
    const testPush = wrapper.findAll("button").find((button) => button.text() === "Test push");
    expect(testPush?.attributes("disabled")).toBeDefined();
    await resume!.trigger("click");
    await flushPromises();

    expect(setRemoteUiPaused).toHaveBeenCalledWith({ deviceId: SAMPLE_DEVICE.deviceId, paused: false });
  });

  // The list only ever grew: nothing anywhere removed a row from it. The cross is housekeeping and
  // says so — it changes no permission, because a missing record is refused by the same predicate
  // that refuses a revoked one.
  test("only a revoked device offers the cross that clears its row", async () => {
    const forgetMobileDevice = vi.fn(async () => ({ ok: true }));
    const { wrapper } = await mountTab({
      forgetMobileDevice,
      listMobileDevices: vi.fn(async () => [
        SAMPLE_DEVICE,
        { ...SAMPLE_DEVICE, deviceId: "mobile-2", state: "revoked", revoked: true, revokedAt: 4000 },
      ]),
    });

    const crosses = wrapper.findAll(".device-item__forget");
    expect(crosses).toHaveLength(1);

    await crosses[0]!.trigger("click");
    await flushPromises();
    expect(forgetMobileDevice).toHaveBeenCalledWith("mobile-2");
  });

  // The gap between the scan and the SAS is real work, and the screen used to show an unchanged QR
  // for all of it — indistinguishable from a scan that did nothing, which is what made people scan
  // again.
  test("a claim in flight covers the QR with a spinner, and the code stays underneath", async () => {
    const { wrapper, appStore } = await mountTab();
    appStore.mobilePairingInvitation = { pairingId: "p-1", expiresAt: Date.now() + 120_000 };
    await flushPromises();
    expect(wrapper.find(".pairing-qr__working").exists()).toBe(false);

    appStore.mobilePairingClaimInFlight = true;
    await flushPromises();
    await flushPromises();

    expect(wrapper.find(".pairing-qr__working").exists()).toBe(true);
    expect(wrapper.text()).toContain("Verifying its key");
    // The code is still rendered: the claim can be REJECTED, and the next thing to do then is scan
    // the same code again.
    await vi.waitFor(() => expect(wrapper.find(".pairing-qr__img").exists()).toBe(true));
    expect(wrapper.text()).not.toContain("Expires in");
  });

  test("a refusal is shown beside the row rather than swallowed", async () => {
    const { wrapper } = await mountTab({
      forgetMobileDevice: vi.fn(async () => ({ ok: false, reason: "cloud-revoke-pending" })),
      listMobileDevices: vi.fn(async () => [
        { ...SAMPLE_DEVICE, deviceId: "mobile-2", state: "revoked", revoked: true, revokedAt: 4000 },
      ]),
    });

    await wrapper.find(".device-item__forget").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("The service is still processing this revoke");
  });

  // The access controls stay behind a disclosure —
  // were a question the screen had already answered for itself. Pairing hands out everything; the
  // boxes are behind a disclosure for whoever actually came to restrict something.
  test("pairing grants all capabilities by default, with the pickers behind a disclosure", async () => {
    const { wrapper, transport } = await mountTab({}, { enabled: true, devices: [] });

    // Stated in a sentence, not in a row of boxes.
    expect(wrapper.find(".pairing-section").text()).toContain("all profiles and everything a paired phone can do");
    expect(wrapper.find(".pairing-section").text()).not.toContain("starting PR reviews is off");
    const limits = wrapper.find("details.pairing-limits");
    expect(limits.exists()).toBe(true);
    expect(limits.attributes("open")).toBeUndefined();
    // The two questions are named, rather than being one flat list.
    expect(limits.text()).toContain("All current and future profiles are included");
    expect(limits.text()).toContain("What it may do");
    // Every picker lives inside it — nothing is asked before the button.
    expect(wrapper.findAll(".pairing-picker").length).toBe(limits.findAll(".pairing-picker").length);

    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("Pair a phone"))!
      .trigger("click");
    await flushPromises();

    const grant = transport.createMobilePairingInvitation.mock.calls[0][0];
    expect(grant.profileAllowlist).toEqual(["default"]);
    expect(grant.capabilities).toEqual([
      "notifications",
      "review.start",
      "status.read",
      "task.control",
      "task.destructive",
      "remote.request",
      "remote.webSession",
    ]);
  });

  test("allows PR review start to be excluded from the default grant", async () => {
    const { wrapper, transport } = await mountTab({}, { enabled: true, devices: [] });
    const reviewLabel = wrapper
      .findAll(".pairing-limits .pairing-picker label")
      .find((label) => label.text() === "Start PR reviews");
    expect(reviewLabel).toBeTruthy();
    expect((reviewLabel!.find("input").element as HTMLInputElement).checked).toBe(true);
    await reviewLabel!.find("input").setValue(false);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Pair a phone"))!
      .trigger("click");
    await flushPromises();

    expect(transport.createMobilePairingInvitation.mock.calls[0][0].capabilities).not.toContain("review.start");
  });

  test("shows useful copy for the Electron-wrapped active-plan pairing refusal", async () => {
    const { wrapper } = await mountTab({
      createMobilePairingInvitation: vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'mobile:pairing:create': MobileFirebaseCallableError: createPairingInvitation failed (PERMISSION_DENIED: entitlement-required)",
        );
      }),
    });

    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Pair a phone"))!
      .trigger("click");
    await flushPromises();

    const error = wrapper.find(".mobile-tab__error");
    expect(error.text()).toContain("Pairing a phone requires an active mobile plan");
    expect(error.text()).toContain("Account settings");
    expect(error.text()).toContain("if you are eligible");
    expect(error.text()).not.toContain("PERMISSION_DENIED");
  });

  // The sentence is derived, not hardcoded: somebody who opens the disclosure and unticks must not
  // be told they are handing out everything.
  test("Edit access stores exclusions instead of a fixed list of allowed profiles", async () => {
    const { wrapper, transport } = await mountTab({ listMobileDevices: vi.fn(async () => [SAMPLE_DEVICE]) });
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Edit access")!
      .trigger("click");
    const form = wrapper.find(".device-item__allowlist-form");
    const review = form
      .findAll(".pairing-picker")[1]
      .findAll("input")
      .find((input) => (input.element as HTMLInputElement).value === "review.start");
    expect(review).toBeTruthy();
    expect((review!.element as HTMLInputElement).checked).toBe(false);
    await review!.setValue(true);
    const profile = form.findAll(".pairing-picker")[0].find("input");
    expect((profile.element as HTMLInputElement).checked).toBe(false);
    await profile.setValue(true);
    await form.find("button").trigger("click");
    await flushPromises();
    expect(transport.updateMobileDeviceAllowlist).toHaveBeenCalledWith({
      deviceId: "mobile-1",
      capabilities: ["task.control", "review.start"],
      excludedProfileIds: ["default"],
    });
  });

  test("narrowing the grant is reflected in the sentence above the button", async () => {
    const { wrapper } = await mountTab({}, { enabled: true, devices: [] });

    const capabilityBoxes = wrapper.find("details.pairing-limits").findAll(".pairing-picker")[0].findAll("input");
    await capabilityBoxes[0].setValue(false);

    expect(wrapper.find(".pairing-section").text()).toContain("6 of 7 capabilities");
    expect(wrapper.find(".pairing-section").text()).not.toContain("everything a paired phone can do");
  });

  test("shows a QR/countdown section after starting pairing, and returns to the pair button on cancel", async () => {
    const { wrapper } = await mountTab();

    const pairButton = wrapper.findAll("button").find((b) => b.text().includes("Pair a phone"));
    expect(pairButton).toBeTruthy();

    await pairButton!.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Expires in");
    expect(wrapper.text()).toMatch(/\d+s/);

    const cancelButton = wrapper.findAll("button").find((b) => b.text() === "Cancel");
    await cancelButton!.trigger("click");
    await flushPromises();

    expect(wrapper.text()).not.toContain("Expires in");
    expect(wrapper.findAll("button").some((b) => b.text().includes("Pair a phone"))).toBe(true);
  });

  // Review 2 §P0.4: the key-pinning story leans on a person comparing two values derived from the same
  // transcript. Review 3 §3.6: a desktop that SHOWS its value beside an approve button turns that
  // comparison into a click, so the user types the phone's code instead and the backend compares.
  test("the pairing prompt asks for the phone's code and offers the two decisions it gates", async () => {
    // Review 3 §P0.1. This block used to have one button, "I compared them", which hid the code and did
    // nothing else — the device was already live by then, and a mismatch was answered by prose telling
    // the user to revoke afterwards. The two buttons ARE the gate now.
    const { wrapper, transport } = await mountTab();

    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();

    expect(wrapper.text()).toContain("Enter the code shown on the phone");
    expect(wrapper.text()).toContain("Pixel 8");
    const input = wrapper.find('[data-testid="pairing-sas-input"]');
    expect(input.exists()).toBe(true);
    expect(input.attributes("inputmode")).toBe("numeric");
    expect(input.attributes("autocomplete")).toBe("off");
    expect(wrapper.findAll("button").some((b) => b.text() === "Activate")).toBe(true);
    expect(wrapper.findAll("button").some((b) => b.text().includes("Mismatch"))).toBe(true);
  });

  // The whole point of §3.6: nothing on this screen is a code to glance at. Even a backend that (wrongly)
  // still sent one must not get it rendered — the store never keeps it.
  test("the expected code is never rendered, even if the event carried one", async () => {
    const { wrapper, transport } = await mountTab();

    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      sas: "1234 5678",
      pairingId: "pairing-1",
    });
    await flushPromises();

    expect(wrapper.find(".pairing-sas").exists()).toBe(true);
    expect(wrapper.html()).not.toContain("1234 5678");
    expect(wrapper.html()).not.toContain("12345678");
    expect(wrapper.find(".pairing-sas__code").exists()).toBe(false);
    expect((wrapper.find('[data-testid="pairing-sas-input"]').element as HTMLInputElement).value).toBe("");
    expect(useAppStore().mobilePairingSas).toEqual({
      deviceId: "mobile-1",
      label: "Pixel 8",
      state: "awaiting-approval",
    });
  });

  test("Activate stays disabled until all 8 digits are typed, and the field takes only digits and spaces", async () => {
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    const input = wrapper.get('[data-testid="pairing-sas-input"]');
    const activate = () => wrapper.findAll("button").find((b) => b.text() === "Activate")!;

    expect(activate().attributes("disabled")).toBeDefined();
    await input.setValue("1234 567");
    expect(activate().attributes("disabled")).toBeDefined();
    await input.setValue("1234 56a7-");
    expect((input.element as HTMLInputElement).value).toBe("1234 567");
    expect(activate().attributes("disabled")).toBeDefined();
    await input.setValue("1234 5678");
    expect(activate().attributes("disabled")).toBeUndefined();

    // Spaces alone are not digits.
    await input.setValue("         ");
    expect(activate().attributes("disabled")).toBeDefined();
    expect(transport.approveMobileDevice).not.toHaveBeenCalled();
  });

  test("the single code input keeps eight grouped positions visible without submitting while typing", async () => {
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    const input = wrapper.get('[data-testid="pairing-sas-input"]');
    const slots = wrapper.get('[data-testid="pairing-sas-slots"]');

    expect(wrapper.findAll(".pairing-sas input")).toHaveLength(1);
    expect(input.attributes("inputmode")).toBe("numeric");
    expect(input.attributes("pattern")).toBe("[0-9]{4} [0-9]{4}");
    expect(input.attributes("aria-label")).toContain("8-digit");
    expect(slots.attributes("aria-hidden")).toBe("true");
    expect(slots.element.textContent).toBe("____ ____");
    await input.setValue("82");
    expect((input.element as HTMLInputElement).value).toBe("82");
    expect(slots.element.textContent).toBe("  __ ____");
    await input.setValue("82654321");
    expect((input.element as HTMLInputElement).value).toBe("8265 4321");
    expect(slots.element.textContent).toBe("         ");
    expect(transport.approveMobileDevice).not.toHaveBeenCalled();
    await input.setValue("");
    expect(slots.element.textContent).toBe("____ ____");
  });

  test("pasted code accepts only the first eight digits and normalizes the grouping", async () => {
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    const input = wrapper.get('[data-testid="pairing-sas-input"]');
    await input.setValue("a1 b2\n34—5678 90!");
    expect((input.element as HTMLInputElement).value).toBe("1234 5678");
    expect(transport.approveMobileDevice).not.toHaveBeenCalled();
    await input.setValue("letters — !");
    expect((input.element as HTMLInputElement).value).toBe("");
  });

  test("code normalization preserves the native caret while editing and deleting near the group separator", async () => {
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "Pixel 8",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();
    const field = wrapper.get('[data-testid="pairing-sas-input"]');
    const input = field.element as HTMLInputElement;
    await field.setValue("1234 5678");

    input.value = "12a34 5678";
    input.setSelectionRange(3, 3);
    await field.trigger("input");
    expect(input.value).toBe("1234 5678");
    expect(input.selectionStart).toBe(2);

    input.value = "12a34 5678";
    input.setSelectionRange(2, 5, "backward");
    await field.trigger("input");
    expect(input.value).toBe("1234 5678");
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(4);
    expect(input.selectionDirection).toBe("backward");

    input.value = "12345678";
    input.setSelectionRange(4, 4);
    await field.trigger("input");
    expect(input.value).toBe("1234 5678");
    expect(input.selectionStart).toBe(4);

    input.value = "123 5678";
    input.setSelectionRange(3, 3);
    await field.trigger("input");
    expect(input.value).toBe("1235 678");
    expect(input.selectionStart).toBe(3);
    expect(wrapper.get('[data-testid="pairing-sas-slots"]').element.textContent).toBe("        _");
  });

  test("the claiming phone's label is shown as plain quoted text, never as emphasis or markup", async () => {
    // The label is whatever the device called itself, and a phone somebody else holds chooses it.
    const { wrapper, transport } = await mountTab();
    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-1",
      label: "<b>Your phone</b>",
      sasReady: true,
      pairingId: "pairing-1",
    });
    await flushPromises();

    const hint = wrapper.find(".pairing-sas__hint");
    expect(hint.text()).toContain("“<b>Your phone</b>”");
    expect(hint.text()).toContain("8-digit code");
    expect(hint.find("strong").exists()).toBe(false);
    expect(hint.find("b").exists()).toBe(false);
  });

  test("a code typed for one phone is not carried over to the next pending phone", async () => {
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

    transport._pairingProgress({
      status: "awaiting-approval",
      deviceId: "mobile-2",
      label: "Galaxy",
      sasReady: true,
      pairingId: "pairing-2",
    });
    await flushPromises();

    expect((wrapper.get('[data-testid="pairing-sas-input"]').element as HTMLInputElement).value).toBe("");
    expect(wrapper.find(".pairing-sas").text()).toContain("Galaxy");
  });
});
