import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { normalizeState } from "./default-state.js";
import { createInMemoryMobileFirebaseTransport } from "./mobile/mobile-firebase-transport.js";
import { createFirebaseMobileTransport } from "./mobile/mobile-firebase-transport-rest.js";
import {
  computeGrantCommitment,
  computeKeyProof,
  computePairingSas,
  decodeCanonicalPublicKey,
  deriveSessionKey,
  exportRawPublicKey,
  generateX25519KeyPair,
  publicKeyFromRaw,
} from "./mobile/mobile-crypto.js";
import { PROTOCOL_VERSION, SESSION_KEY_HKDF_INFO } from "./mobile/mobile-schemas.js";
import {
  registerRuntimeCleanup,
  createFixture,
  fixtures,
  configureInMemoryMobileRuntime,
  ENCRYPTING_SAFE_STORAGE,
} from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

describe("runtime integration", () => {
  // ---------------------------------------------------------------------------
  // Plan § 6: Critical scenario regression tests.
  //
  // These enforce the invariants the notifications redesign is built on.
  // Each failure corresponds to a user-visible regression; don't ship red.
  // ---------------------------------------------------------------------------

  async function createTwoWorkspaceFixture() {
    return createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            cwd: "/tmp/frontend",
            activePanelId: "claude",
            panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
          },
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
  }

  test("(Gap 2 regression) permission_prompt during idle cooldown fires urgent alert", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      // Put backend session off-screen so alerts land.
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      // First alert: normal idle_prompt.
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend.alerts[0]).toMatchObject({
        urgency: "normal",
        detail: "hook:Notification:idle_prompt",
      });

      // Inside the 15s standard cooldown window (5s elapsed) — a second
      // idle_prompt would be suppressed, but permission_prompt is urgent and
      // MUST reach the user even inside cooldown.
      await vi.advanceTimersByTimeAsync(5_000);
      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");

      const alerts = fixture.runtime.getPayload().attention.byProject.backend.alerts;
      expect(alerts[0]).toMatchObject({
        urgency: "urgent",
        detail: "hook:Notification:permission_prompt",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("(Gap 2 regression) urgent alert still respects its own 3s short cooldown", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      // Two permission_prompts within 3s — second is coalesced.
      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");
      const firstAt = fixture.runtime.getPayload().attention.byProject.backend.alerts[0].at;

      await vi.advanceTimersByTimeAsync(1_000);
      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");
      const stillFirst = fixture.runtime.getPayload().attention.byProject.backend.alerts[0].at;
      expect(stillFirst).toBe(firstAt);

      // After 3s urgent cooldown expires, next urgent alert lands.
      await vi.advanceTimersByTimeAsync(3_500);
      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");
      const newer = fixture.runtime.getPayload().attention.byProject.backend.alerts[0].at;
      expect(newer).not.toBe(firstAt);
    } finally {
      vi.useRealTimers();
    }
  });

  // ---------------------------------------------------------------------------
  // Plan §10.1/§10.7: ExternalNotificationEvent must be transport-neutral —
  // adding Mobile as a second subscriber of the shared event source must NOT
  // cause Telegram to send a duplicate or altered message. raiseAlert() calls
  // telegramManager.forwardAlert() directly (unchanged) AND separately emits
  // on the runtime's internal `externalNotificationEvents` EventEmitter; these
  // tests prove those two things stay independent.
  // ---------------------------------------------------------------------------
  describe("ExternalNotificationEvent — Mobile listener does not affect Telegram", () => {
    test("a passive wait rejected behind a result reaches neither Telegram nor mobile", async () => {
      vi.useFakeTimers();
      try {
        const fixture = await createTwoWorkspaceFixture();
        fixtures.push(fixture);
        const { runtime } = fixture;
        const telegram = vi.spyOn(runtime._telegramManagerForTest(), "forwardAlert").mockResolvedValue(undefined);
        const mobile = vi.fn();
        runtime._externalNotificationEventsForTest().on("event", mobile);
        await runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
        const sessionId = "backend:shell";
        fixture.sessionManager.emit("terminal:data", { sessionId, data: "$ " });
        await vi.advanceTimersByTimeAsync(16_000);
        runtime.writeToSession(sessionId, "claude\r");
        runtime.notifyAgentHook(sessionId, "", "Stop");
        const result = runtime.getPayload().attention.byWorkspace.backend.alerts[0];
        expect(result.kind).toBe("completed");

        // A fresh prompt gets past the repeat-idle guard. The earlier result is still unreviewed.
        await vi.advanceTimersByTimeAsync(60_000);
        runtime.notifyAgentHook(sessionId, "", "UserPromptSubmit");
        runtime.notifyAgentHook(sessionId, "idle_prompt");
        expect(runtime.getPayload().attention.byWorkspace.backend.alerts).toEqual([result]);
        expect(telegram).toHaveBeenCalledTimes(1);
        expect(mobile).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    test("attaching a second (Mobile-equivalent) listener does not duplicate Telegram's send, and both adapters observe the same event data", async () => {
      vi.useFakeTimers();
      try {
        const fixture = await createTwoWorkspaceFixture();
        fixtures.push(fixture);

        const telegramManager = fixture.runtime._telegramManagerForTest();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const forwardAlertCalls: any[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (telegramManager as any).forwardAlert = vi.fn(async (payload: any) => {
          forwardAlertCalls.push(payload);
        });

        const externalEvents = fixture.runtime._externalNotificationEventsForTest();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mobileReceived: any[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mobileListener = (event: any) => mobileReceived.push(event);
        externalEvents.on("event", mobileListener);

        await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
        await vi.advanceTimersByTimeAsync(16_000);
        fixture.runtime.writeToSession("backend:shell", "claude\r");
        fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");

        // Telegram received exactly one forwardAlert call for this one alert —
        // the added listener did not cause a duplicate send.
        expect(forwardAlertCalls).toHaveLength(1);
        // The second (Mobile) listener observed exactly one event too, built
        // from the same local data — not a second, independently-derived copy.
        expect(mobileReceived).toHaveLength(1);
        const { alertId } = fixture.runtime.getPayload().attention.byWorkspace.backend.alerts[0];
        expect(alertId).toBeTruthy();
        expect(mobileReceived[0].alertId).toBe(alertId);
        expect(forwardAlertCalls[0].alertId).toBe(alertId);
        expect(mobileReceived[0].workspaceId).toBe(forwardAlertCalls[0].workspaceId);
        // The phone title names where it happened ("<workspace> · <tab>"); what happened is the detail.
        expect(mobileReceived[0].title).toBe("Backend · Shell");
        expect(mobileReceived[0].detail).toBe("Waiting for input");
        expect(mobileReceived[0].tab).toBe(forwardAlertCalls[0].title);
        expect(mobileReceived[0].kind).toBe(forwardAlertCalls[0].kind);

        externalEvents.off("event", mobileListener);
      } finally {
        vi.useRealTimers();
      }
    });

    test("mouse reports do not enter the activity preview, while original input still reaches the PTY", async () => {
      vi.useFakeTimers();
      try {
        const fixture = await createTwoWorkspaceFixture();
        fixtures.push(fixture);
        const externalEvents = fixture.runtime._externalNotificationEventsForTest();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const received: any[] = [];
        const listener = (event: unknown) => received.push(event);
        externalEvents.on("event", listener);

        await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
        await vi.advanceTimersByTimeAsync(16_000);
        fixture.runtime.writeToSession("backend:shell", "claude\r");

        const firstReportChunk = "\u001b[<35;52;";
        const secondReportChunk = `28M${"\u001b[<35;52;28M".repeat(40)}git status\r`;
        fixture.runtime.writeToSession("backend:shell", firstReportChunk);
        fixture.runtime.writeToSession("backend:shell", secondReportChunk);
        fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");

        expect(received).toHaveLength(1);
        expect(received[0].activity).toBe("git status");
        expect(fixture.sessionManager.writeCalls.slice(-2)).toEqual([
          { sessionId: "backend:shell", data: firstReportChunk },
          { sessionId: "backend:shell", data: secondReportChunk },
        ]);
        externalEvents.off("event", listener);
      } finally {
        vi.useRealTimers();
      }
    });

    test("Telegram's forwardAlert call count and payload are identical whether or not a Mobile listener is attached", async () => {
      vi.useFakeTimers();
      try {
        async function fireOneAlertAndCaptureTelegramCalls(attachMobileListener: boolean) {
          const fixture = await createTwoWorkspaceFixture();
          fixtures.push(fixture);
          const telegramManager = fixture.runtime._telegramManagerForTest();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const calls: any[] = [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (telegramManager as any).forwardAlert = vi.fn(async (payload: any) => {
            calls.push(payload);
          });
          if (attachMobileListener) {
            fixture.runtime._externalNotificationEventsForTest().on("event", () => {});
          }
          await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
          fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
          await vi.advanceTimersByTimeAsync(16_000);
          fixture.runtime.writeToSession("backend:shell", "claude\r");
          fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
          return calls;
        }

        const withoutMobile = await fireOneAlertAndCaptureTelegramCalls(false);
        const withMobile = await fireOneAlertAndCaptureTelegramCalls(true);

        expect(withoutMobile).toHaveLength(1);
        expect(withMobile).toHaveLength(1);
        // Each runtime produced its own alert instance.
        expect(withMobile[0]).toEqual({ ...withoutMobile[0], alertId: expect.any(String) });
      } finally {
        vi.useRealTimers();
      }
    });

    // Plan §7/§10.7: a quota-exceeded mobile push must be suppressed (no per-
    // event desktop notification, rolled into a once-a-day summary) WITHOUT
    // touching Telegram's send for the same underlying alert.
    test("a quota-exceeded mobile push is suppressed (once-a-day summary only) while Telegram's forwardAlert for the same alert is unaffected", async () => {
      configureInMemoryMobileRuntime();
      vi.useFakeTimers();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let capturedTransport: any = null;
        const fixture = await createFixture({
          initialState: {
            activeProjectId: "frontend",
            projects: [
              {
                id: "frontend",
                name: "Frontend",
                kind: "terminal",
                cwd: "/tmp/frontend",
                activePanelId: "claude",
                panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
              },
              {
                id: "backend",
                name: "Backend",
                kind: "terminal",
                cwd: "/tmp/backend",
                activePanelId: "shell",
                panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
              },
            ],
          },
          dependencies: {
            safeStorage: ENCRYPTING_SAFE_STORAGE,
            createMobileFirebaseTransport: () => {
              capturedTransport = createInMemoryMobileFirebaseTransport();
              return capturedTransport;
            },
          },
        });
        fixtures.push(fixture);

        const telegramManager = fixture.runtime._telegramManagerForTest();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const forwardAlertCalls: any[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (telegramManager as any).forwardAlert = vi.fn(async (payload: any) => {
          forwardAlertCalls.push(payload);
        });

        await fixture.runtime.setMobileEnabled(true);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const manager = fixture.runtime._mobileManagerForTest() as any;
        const ownDeviceId = manager.ownDeviceId as string;

        const qr = (await fixture.runtime.createMobilePairingInvitation({
          profileAllowlist: ["default"],
          capabilities: ["task.control"],
        })) as import("./mobile/mobile-pairing.js").QrPairingPayload;
        const deviceKeyPair = generateX25519KeyPair();
        const devicePublicKeyBase64 = exportRawPublicKey(deviceKeyPair.publicKey).toString("base64");
        const deviceSessionKey = deriveSessionKey(
          deviceKeyPair.privateKey,
          publicKeyFromRaw(decodeCanonicalPublicKey(qr.desktopPublicKey)),
          Buffer.from(ownDeviceId),
          Buffer.from(SESSION_KEY_HKDF_INFO),
        );
        capturedTransport.simulateClaim(ownDeviceId, {
          deviceId: "mobile-1",
          uid: "uid-1",
          pairId: ownDeviceId,
          pairingId: qr.pairingId,
          state: "claimed",
          grantCommitment: computeGrantCommitment({
            protocolVersion: PROTOCOL_VERSION,
            pairId: ownDeviceId,
            pairingId: qr.pairingId,
            mobileDeviceId: "mobile-1",
            capabilities: ["task.control"],
            profileAllowlist: ["default"],
          }),
          keyProof: computeKeyProof(deviceSessionKey, {
            protocolVersion: PROTOCOL_VERSION,
            pairId: ownDeviceId,
            pairingId: qr.pairingId,
            desktopDeviceId: ownDeviceId,
            desktopPublicKeyBase64: qr.desktopPublicKey,
            mobileDeviceId: "mobile-1",
            mobilePublicKeyBase64: devicePublicKeyBase64,
            challengeBase64Url: qr.keyProofChallenge,
          }),
          keyProvenAt: null,
          activatedAt: null,
          platform: "android",
          label: "Pixel",
          publicKey: devicePublicKeyBase64,
          sessionKeyVersion: 1,
          capabilities: ["task.control"],
          profileAllowlist: ["default"],
          createdAt: Date.now(),
          lastSeenAt: Date.now(),
          revoked: false,
          revokedAt: null,
        });
        await fixture.store.flush();
        // A claimed device receives nothing at all now (review 3 §P0.1), so a test about the QUOTA has
        // to get the device to `active` first — otherwise it would be asserting the approval gate by
        // accident and would still pass if the quota check were removed entirely.
        // The code is typed from the phone (review 3 §3.6), so it is derived here from the phone's own
        // side of the transcript — the desktop hands the renderer nothing to read it back from.
        const phoneSas = computePairingSas({
          protocolVersion: PROTOCOL_VERSION,
          pairId: ownDeviceId,
          pairingId: qr.pairingId,
          desktopDeviceId: ownDeviceId,
          desktopPublicKeyBase64: qr.desktopPublicKey,
          mobileDeviceId: "mobile-1",
          mobilePublicKeyBase64: devicePublicKeyBase64,
        });
        expect((await fixture.runtime.approveMobileDevice("mobile-1", phoneSas)).ok).toBe(true);
        await fixture.store.flush();
        capturedTransport.setQuotaExceeded(ownDeviceId, true);

        const statusSpy = vi.fn();
        manager.on("mobile:status", statusSpy);

        await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
        await vi.advanceTimersByTimeAsync(16_000);
        fixture.runtime.writeToSession("backend:shell", "claude\r");
        fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
        // MobileManager's ExternalNotificationEvent handling is async
        // (handleExternalEvent, not awaited by the emitter) — flush microtasks.
        for (let i = 0; i < 10; i++) await Promise.resolve();

        // Telegram sent its normal single alert for this event, untouched by
        // Mobile's quota rejection.
        expect(forwardAlertCalls).toHaveLength(1);
        // Mobile did NOT send the event (quota exceeded)...
        expect(capturedTransport.getSentEvents(ownDeviceId)).toHaveLength(0);
        // ...but raised exactly one push-limit summary, not a per-event alert.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const limitCalls = statusSpy.mock.calls.filter(([payload]: any[]) => payload?.pushLimitReached);
        expect(limitCalls).toHaveLength(1);
        expect(limitCalls[0][0]).toMatchObject({ pushLimitReached: true, suppressedCount: 1 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Plan §10.5: the new mobile pairing/device-management runtime methods,
  // wired directly onto the runtime object next to the existing Telegram
  // handlers. Uses the in-memory Firebase transport fake (mobile-firebase-
  // transport.ts) — the default fixture gets the real Firebase-backed
  // transport (mobile-firebase-transport-rest.ts) with no Firebase config in
  // the environment, so connect() would report MobileFirebaseNotConfiguredError.
  // That is fine for tests that never call connect()/createInvitation(), but
  // pairing needs a working fake.
  // ---------------------------------------------------------------------------
  describe("Mobile runtime methods (plan §10.5)", () => {
    test("runtime startup completes when Mobile is persisted as enabled but Firebase is not configured", async () => {
      const initialState = normalizeState();
      initialState.settings.integrations.mobile.enabled = true;
      const fixture = await createFixture({
        initialState,
        dependencies: {
          safeStorage: ENCRYPTING_SAFE_STORAGE,
          createMobileFirebaseTransport: () =>
            createFirebaseMobileTransport({
              config: null,
              missingConfig: ["STRIDETERM_MOBILE_FIREBASE_PROJECT_ID"],
              createClient: () => {
                throw new Error("an unconfigured transport must not construct a Firebase client");
              },
            }),
        },
      });
      fixtures.push(fixture);

      // connect() reports through a promise because MobileManager.start() intentionally remains
      // synchronous. Let that health update settle before checking the stable public status.
      for (let i = 0; i < 8; i++) await Promise.resolve();

      expect(fixture.runtime._mobileManagerForTest().getConnectionHealth()).toMatchObject({
        running: false,
        connectionState: "disconnected",
        lastError: null,
      });
      expect(fixture.runtime.getAccountState().onlineBootstrap).toMatchObject({ phase: "failed" });
    });

    async function createMobileFixture() {
      configureInMemoryMobileRuntime();
      let capturedTransport: ReturnType<typeof createInMemoryMobileFirebaseTransport> | null = null;
      const fixture = await createFixture({
        dependencies: {
          safeStorage: ENCRYPTING_SAFE_STORAGE,
          createMobileFirebaseTransport: () => {
            capturedTransport = createInMemoryMobileFirebaseTransport();
            return capturedTransport;
          },
        },
      });
      return { ...fixture, getTransport: () => capturedTransport! };
    }

    describe("which phones are connected right now", () => {
      type Sessions = {
        deviceId: string;
        profileId: string;
        startedAt: number;
        remoteUiConnected: boolean;
        lastForegroundAt: number | null;
      }[];
      const inactive = { remoteUiConnected: false, lastForegroundAt: null };

      async function createConnectedFixture() {
        const initialState = normalizeState();
        initialState.settings.integrations.mobile.devices = [
          { deviceId: "dev-1", label: "Pixel 8" },
          { deviceId: "dev-2", label: "  " },
        ] as never;
        const fixture = await createFixture({ initialState });
        fixtures.push(fixture);
        const profileId = fixture.store.getState().profiles[0].id as string;
        const statuses: unknown[] = [];
        const started: unknown[] = [];
        fixture.runtime.on("mobile:status", (payload: unknown) => statuses.push(payload));
        fixture.runtime.on("mobile:session-started", (payload: unknown) => started.push(payload));
        const connectedDevices = () =>
          (statuses.at(-1) as { connectedDevices: unknown[] } | undefined)?.connectedDevices;
        return { fixture, profileId, statuses, started, connectedDevices };
      }

      test("mobile:status carries the connected devices with their resolved names, and the getter agrees", async () => {
        const { fixture, profileId, connectedDevices } = await createConnectedFixture();
        const sessions: Sessions = [
          { deviceId: "dev-1", profileId, startedAt: 1000, ...inactive },
          { deviceId: "dev-2", profileId, startedAt: 2000, ...inactive },
        ];
        fixture.runtime.onMobileSessionsChanged(sessions);

        expect(connectedDevices()).toEqual([
          { deviceId: "dev-1", name: "Pixel 8", profileId, startedAt: 1000, ...inactive },
          // A blank label falls back to a shortened id, never an empty name.
          { deviceId: "dev-2", name: "Phone dev-2", profileId, startedAt: 2000, ...inactive },
        ]);
        expect(fixture.runtime.getMobileRelayStatus().connectedDevices).toEqual(connectedDevices());

        fixture.runtime.onMobileSessionsChanged([]);
        expect(connectedDevices()).toEqual([]);
        expect(fixture.runtime.getMobileRelayStatus().connectedDevices).toEqual([]);
      });

      test("an unknown device is still listed, under a shortened id", async () => {
        const { fixture, profileId, connectedDevices } = await createConnectedFixture();
        fixture.runtime.onMobileSessionsChanged([
          { deviceId: "0123456789abcdef", profileId, startedAt: 5, ...inactive },
        ]);
        expect(connectedDevices()).toEqual([
          { deviceId: "0123456789abcdef", name: "Phone 01234567", profileId, startedAt: 5, ...inactive },
        ]);
      });

      test("mobile:session-started fires once per newly connected device, not on repeats", async () => {
        const { fixture, profileId, started } = await createConnectedFixture();
        const profileName = fixture.store.getState().profiles[0].name as string;

        fixture.runtime.onMobileSessionsChanged([{ deviceId: "dev-1", profileId, startedAt: 1000, ...inactive }]);
        expect(started).toEqual([
          { deviceId: "dev-1", name: "Pixel 8", profileId, profileName, startedAt: 1000, ...inactive },
        ]);

        // The same device again (a second session), and an unrelated re-push: no new phone appeared.
        fixture.runtime.onMobileSessionsChanged([
          { deviceId: "dev-1", profileId, startedAt: 1000, ...inactive },
          { deviceId: "dev-1", profileId, startedAt: 1500, ...inactive },
        ]);
        fixture.runtime.onMobileSessionsChanged([{ deviceId: "dev-1", profileId, startedAt: 1000, ...inactive }]);
        expect(started).toHaveLength(1);

        // A second phone is news; so is the first one coming back after it had gone.
        fixture.runtime.onMobileSessionsChanged([
          { deviceId: "dev-1", profileId, startedAt: 1000, ...inactive },
          { deviceId: "dev-2", profileId, startedAt: 2000, ...inactive },
        ]);
        expect(started).toHaveLength(2);
        fixture.runtime.onMobileSessionsChanged([]);
        fixture.runtime.onMobileSessionsChanged([{ deviceId: "dev-1", profileId, startedAt: 3000, ...inactive }]);
        expect(started).toHaveLength(3);
      });

      test("the direct and relay-origin servers are merged, not overwritten, and a device on both is one phone", async () => {
        const { fixture, profileId, started, connectedDevices } = await createConnectedFixture();
        fixture.runtime.onMobileSessionsChanged(
          [
            {
              deviceId: "dev-1",
              profileId: "direct-profile",
              startedAt: 1000,
              remoteUiConnected: true,
              lastForegroundAt: 5000,
            },
          ],
          "direct",
        );
        fixture.runtime.onMobileSessionsChanged(
          [
            { deviceId: "dev-1", profileId: "relay-profile", startedAt: 900, ...inactive },
            { deviceId: "dev-2", profileId, startedAt: 2000, ...inactive },
          ],
          "relay",
        );
        expect(connectedDevices()).toEqual([
          {
            deviceId: "dev-1",
            name: "Pixel 8",
            profileId: "relay-profile",
            startedAt: 900,
            remoteUiConnected: true,
            lastForegroundAt: 5000,
          },
          { deviceId: "dev-2", name: "Phone dev-2", profileId, startedAt: 2000, ...inactive },
        ]);
        expect(started).toHaveLength(2);

        // The relay going away leaves what the direct server still holds.
        fixture.runtime.onMobileSessionsChanged([], "relay");
        expect(connectedDevices()).toEqual([
          {
            deviceId: "dev-1",
            name: "Pixel 8",
            profileId: "direct-profile",
            startedAt: 1000,
            remoteUiConnected: true,
            lastForegroundAt: 5000,
          },
        ]);
      });

      test("neither event carries a session id or pair id", async () => {
        const { fixture, profileId, statuses, started } = await createConnectedFixture();
        fixture.runtime.onMobileSessionsChanged([{ deviceId: "dev-1", profileId, startedAt: 1, ...inactive }]);
        const serialized = JSON.stringify([statuses, started]);
        expect(serialized).not.toContain("sessionId");
        expect(serialized).not.toContain("pairId");
      });
    });

    test("global remote pause stops mobile and preserves the enabled configuration for resume", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      await fixture.runtime.setMobileEnabled(true);
      await fixture.runtime.setMobileRelayEnabled(true);
      const before = fixture.store.getState().settings.integrations.mobile;
      const manager = fixture.runtime._mobileManagerForTest();
      expect(manager.isRunning()).toBe(true);
      await fixture.runtime.updateSettings({ remoteAccess: { paused: true } });
      expect(manager.isRunning()).toBe(false);
      expect(fixture.store.getState().settings.integrations.mobile).toEqual(before);
      await fixture.runtime.setMobileEnabled(true);
      expect(manager.isRunning()).toBe(false);
      await expect(fixture.runtime.createCloudflareTunnel()).rejects.toThrow("paused");
      await fixture.runtime.updateSettings({ remoteAccess: { paused: false } });
      expect(manager.isRunning()).toBe(true);
      expect(fixture.store.getState().settings.integrations.mobile).toEqual(before);
    });

    test("setMobileEnabled(true) starts the manager; setMobileEnabled(false) stops it the same way an explicit stop() would", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      const manager = fixture.runtime._mobileManagerForTest();

      expect(manager.isRunning()).toBe(false);
      await fixture.runtime.setMobileEnabled(true);
      expect(manager.isRunning()).toBe(true);
      expect(fixture.store.getState().settings.integrations.mobile.enabled).toBe(true);

      await fixture.runtime.setMobileEnabled(false);
      expect(manager.isRunning()).toBe(false);
      expect(fixture.store.getState().settings.integrations.mobile.enabled).toBe(false);
    });

    describe("without secure storage (E2E 3.11)", () => {
      async function createKeyringlessFixture(initialState?: ReturnType<typeof normalizeState>) {
        configureInMemoryMobileRuntime();
        // No `safeStorage`: the credential store has no OS keychain, like a Linux box without libsecret.
        return createFixture({
          initialState,
          dependencies: { createMobileFirebaseTransport: () => createInMemoryMobileFirebaseTransport() },
        });
      }

      test("Mobile cannot be turned on, by the dedicated action or by a settings write", async () => {
        const fixture = await createKeyringlessFixture();
        fixtures.push(fixture);
        const manager = fixture.runtime._mobileManagerForTest();

        await expect(fixture.runtime.setMobileEnabled(true)).rejects.toThrow(/secure storage/);
        await expect(
          fixture.runtime.updateSettings({
            integrations: { ...fixture.store.getState().settings.integrations, mobile: { enabled: true } },
          }),
        ).rejects.toThrow(/secure storage/);

        expect(fixture.store.getState().settings.integrations.mobile.enabled).toBe(false);
        expect(manager.isRunning()).toBe(false);
      });

      test("the runtime still starts, and never writes the desktop's X25519 key as plaintext", async () => {
        const fixture = await createKeyringlessFixture();
        fixtures.push(fixture);
        const credentials = await fs.readFile(path.join(fixture.userDataPath, "credentials.json"), "utf8");
        expect(credentials).not.toContain("desktop-device-private-key");
        expect(credentials).not.toContain("relay-installation-private-key");
        expect(credentials).not.toContain("firebase-refresh-token");
      });

      test("Mobile persisted as enabled by an earlier run does not start", async () => {
        const initialState = normalizeState();
        initialState.settings.integrations.mobile.enabled = true;
        const fixture = await createKeyringlessFixture(initialState);
        fixtures.push(fixture);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(fixture.runtime._mobileManagerForTest().isRunning()).toBe(false);
      });
    });

    test("runtime shutdown waits for the mobile offline write before disconnecting", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      await fixture.runtime.setMobileEnabled(true);
      const transport = fixture.getTransport();
      await vi.waitFor(() => expect(transport.getPresenceUpdates().length).toBeGreaterThan(0));

      let finishOffline!: () => void;
      const offlinePending = new Promise<void>((resolve) => {
        finishOffline = resolve;
      });
      vi.spyOn(transport, "updatePresence").mockImplementation((_pairId, _deviceId, status) =>
        status === "offline" ? offlinePending : Promise.resolve(),
      );
      const disconnect = vi.spyOn(transport, "disconnect");

      const stopping = fixture.runtime.stop();
      await Promise.resolve();
      expect(disconnect).not.toHaveBeenCalled();
      finishOffline();
      await stopping;
      expect(disconnect).toHaveBeenCalledTimes(1);
    });

    // Dev-environment finding 6: the relay flag had no way in. The runtime action is that way in, and
    // it is a SECOND decision — `setMobileEnabled` must not imply it, and it must not imply
    // `setMobileEnabled`, because one is a control plane and the other is an outbound connector.
    test("setMobileRelayEnabled flips only the relay flag, in both directions, and reports the relay's state", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);

      expect(fixture.store.getState().settings.integrations.mobile.relay.enabled).toBe(false);

      await fixture.runtime.setMobileRelayEnabled(true);
      expect(fixture.store.getState().settings.integrations.mobile.relay.enabled).toBe(true);
      // Turning the relay on is not turning the mobile integration on.
      expect(fixture.store.getState().settings.integrations.mobile.enabled).toBe(false);

      await fixture.runtime.setMobileEnabled(true);
      expect(fixture.store.getState().settings.integrations.mobile.relay.enabled).toBe(true);

      await fixture.runtime.setMobileRelayEnabled(false);
      expect(fixture.store.getState().settings.integrations.mobile.relay.enabled).toBe(false);
      // ...and turning the relay off leaves the mobile integration alone.
      expect(fixture.store.getState().settings.integrations.mobile.enabled).toBe(true);

      // The status has the same shape whether this build wired a relay or not (this fixture wires no
      // `startRelayOrigin`, so there is no manager at all) — a UI reading it never has to know which
      // kind of build it is talking to. What the relay itself does on each flag change is
      // mobile-relay-manager.test.ts's subject.
      expect(fixture.runtime.getMobileRelayStatus()).toMatchObject({
        enabled: false,
        state: "off",
        relayOrigin: "",
        internalPort: 0,
      });
    });

    test("createMobilePairingInvitation/cancelMobilePairingInvitation delegate to MobileManager and refreshMobileConnectionHealth reports the pending invitation", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      await fixture.runtime.setMobileEnabled(true);

      const invitation = (await fixture.runtime.createMobilePairingInvitation({
        profileAllowlist: ["default"],
        capabilities: ["task.control"],
      })) as import("./mobile/mobile-pairing.js").QrPairingPayload;
      expect(invitation).toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
        pairingId: expect.any(String),
        // v2 QR: the desktop's own id and its canonical public key travel in the code, so the
        // phone can recompute the fingerprint itself and pin the key it will actually use
        // (review 2 §P0.4).
        desktopDeviceId: expect.any(String),
        desktopPublicKey: expect.any(String),
      });

      const healthWithPending = await fixture.runtime.refreshMobileConnectionHealth();
      expect(healthWithPending.health.pendingInvitation?.pairingId).toBe(invitation.pairingId);
      expect(healthWithPending.quota).toMatchObject({ limit: 100, reservedHighPriorityRemaining: 10 });

      await fixture.runtime.cancelMobilePairingInvitation();
      const healthAfterCancel = await fixture.runtime.refreshMobileConnectionHealth();
      expect(healthAfterCancel.health.pendingInvitation).toBeNull();
    });

    test("listMobileDevices/renameMobileDevice/updateMobileDeviceAllowlist/revokeMobileDevice manage a claimed device end to end", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      await fixture.runtime.setMobileEnabled(true);
      const manager = fixture.runtime._mobileManagerForTest();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only reach into a private field, mirrors this file's existing (telegramManager as any).forwardAlert pattern
      const ownDeviceId = (manager as any).ownDeviceId as string;

      const qr = (await fixture.runtime.createMobilePairingInvitation({
        profileAllowlist: ["default"],
        capabilities: ["task.control"],
      })) as import("./mobile/mobile-pairing.js").QrPairingPayload;
      // A claim built exactly as a phone builds one (review 3 §P0.1): the pairingId it consumed, the
      // server-computed grant commitment over the ticked grants, and a real key proof derived from the
      // QR public key and the QR challenge. A stub proof would be refused here — which is the point.
      const phoneKeyPair = generateX25519KeyPair();
      const phonePublicKeyBase64 = exportRawPublicKey(phoneKeyPair.publicKey).toString("base64");
      const phoneSessionKey = deriveSessionKey(
        phoneKeyPair.privateKey,
        publicKeyFromRaw(decodeCanonicalPublicKey(qr.desktopPublicKey)),
        Buffer.from(ownDeviceId),
        Buffer.from(SESSION_KEY_HKDF_INFO),
      );
      fixture.getTransport().simulateClaim(ownDeviceId, {
        deviceId: "mobile-1",
        uid: "uid-1",
        pairId: ownDeviceId,
        pairingId: qr.pairingId,
        state: "claimed",
        grantCommitment: computeGrantCommitment({
          protocolVersion: PROTOCOL_VERSION,
          pairId: ownDeviceId,
          pairingId: qr.pairingId,
          mobileDeviceId: "mobile-1",
          capabilities: ["task.control"],
          profileAllowlist: ["default"],
        }),
        keyProof: computeKeyProof(phoneSessionKey, {
          protocolVersion: PROTOCOL_VERSION,
          pairId: ownDeviceId,
          pairingId: qr.pairingId,
          desktopDeviceId: ownDeviceId,
          desktopPublicKeyBase64: qr.desktopPublicKey,
          mobileDeviceId: "mobile-1",
          mobilePublicKeyBase64: phonePublicKeyBase64,
          challengeBase64Url: qr.keyProofChallenge,
        }),
        keyProvenAt: null,
        activatedAt: null,
        platform: "android",
        label: "Pixel",
        publicKey: phonePublicKeyBase64,
        sessionKeyVersion: 1,
        capabilities: ["task.control"],
        profileAllowlist: ["default"],
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
        revoked: false,
        revokedAt: null,
      });
      // processNewDevice() is async (awaits deviceStore.addDevice, which queues
      // a store.mutate) — flush the store's operation queue so it's settled.
      await fixture.store.flush();

      const devices = await fixture.runtime.listMobileDevices();
      expect(devices).toHaveLength(1);
      expect(devices[0].deviceId).toBe("mobile-1");
      // Adopted but NOT usable: the human decision is a separate IPC call, and the device is listed as
      // awaiting it with the pairing code recomputed from the transcript.
      expect(devices[0].state).toBe("keyProven");
      const awaiting = fixture.runtime.listMobileDevicesAwaitingApproval();
      expect(awaiting.map((d: { deviceId: string }) => d.deviceId)).toEqual(["mobile-1"]);
      // The renderer learns THAT a code exists, never what it is (review 3 §3.6).
      expect(awaiting[0].sasReady).toBe(true);
      expect(awaiting[0]).not.toHaveProperty("sas");
      const phoneSas = computePairingSas({
        protocolVersion: PROTOCOL_VERSION,
        pairId: ownDeviceId,
        pairingId: qr.pairingId,
        desktopDeviceId: ownDeviceId,
        desktopPublicKeyBase64: qr.desktopPublicKey,
        mobileDeviceId: "mobile-1",
        mobilePublicKeyBase64: phonePublicKeyBase64,
      });
      expect(JSON.stringify(awaiting).replace(/\s+/g, "")).not.toContain(phoneSas.replace(/\s+/g, ""));
      expect((await fixture.runtime.approveMobileDevice("mobile-1", "0000 0000")).reason).toBe("sas-mismatch");
      const approved = await fixture.runtime.approveMobileDevice("mobile-1", phoneSas);
      expect(approved.ok).toBe(true);
      expect(manager.listDevices().find((d: { deviceId: string }) => d.deviceId === "mobile-1")?.state).toBe("active");

      await fixture.runtime.renameMobileDevice("mobile-1", "My Pixel");
      expect(manager.listDevices().find((d: { deviceId: string }) => d.deviceId === "mobile-1")?.label).toBe(
        "My Pixel",
      );

      await fixture.runtime.updateMobileDeviceAllowlist("mobile-1", { profileAllowlist: ["default"] });
      expect(
        manager.listDevices().find((d: { deviceId: string }) => d.deviceId === "mobile-1")?.profileAllowlist,
      ).toEqual(["default"]);

      const auditBeforeRevoke = await fixture.runtime.queryMobileAuditLog({ deviceId: "mobile-1" });
      expect(auditBeforeRevoke.total).toBeGreaterThan(0);

      await fixture.runtime.revokeMobileDevice("mobile-1");
      expect(manager.listDevices().find((d: { deviceId: string }) => d.deviceId === "mobile-1")?.revoked).toBe(true);
    });

    test("sendMobileTestPush rejects a nonexistent device cleanly and does not throw", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      await fixture.runtime.setMobileEnabled(true);

      const result = await fixture.runtime.sendMobileTestPush("no-such-device");
      expect(result).toEqual({ ok: false, reason: "device-not-found" });
    });

    test("sendMobileTestPush is rejected while all remote access is paused", async () => {
      const fixture = await createMobileFixture();
      fixtures.push(fixture);
      await fixture.runtime.setMobileEnabled(true);
      await fixture.runtime.updateSettings({ remoteAccess: { paused: true } });

      const result = await fixture.runtime.sendMobileTestPush("mobile-1");

      expect(result).toEqual({ ok: false, reason: "temporarily-paused" });
    });
  });

  test("completion-hook-capable agent session does NOT raise T3 silence alert", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      // Prime the session as agent-like with user input
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "do a thing\r");

      // A completion hook fires once — now signal.completionHookCapable = true. We clear the
      // alert (simulates user ack'ing) so the next detector cycle starts fresh.
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });

      // Simulate a long burst of output + long silence. Without completion hook
      // gating this would trigger a T3 silence alert; with it, nothing fires.
      for (let i = 0; i < 20; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `line ${i}\n` });
      }
      // Well past agentQuietMs (45s) and agentQuietFastMs (25s).
      await vi.advanceTimersByTimeAsync(120_000);

      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("completion-hook-capable agent session ignores BEL while still running", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "do a thing\r");

      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });

      // Some agent TUIs emit BEL while redrawing or thinking. With hooks
      // proven, BEL must not become a user-visible "waiting" alert.
      await vi.advanceTimersByTimeAsync(6_000);
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "still working\u0007\n" });

      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("hook-primary mode never raises silence-fallback waiting alert", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "openai codex\n" });
      fixture.runtime.writeToSession("backend:shell", "do a thing\r");

      // With the notify server running, hooks are the only user-facing alert
      // source. Even if completion hooks never arrive (e.g. Stop blocked by
      // Codex /hooks review, or an idle prompt while a background agent is
      // still working), silence must NOT produce a "waiting" alert.
      fixture.runtime.notifyAgentHook("backend:shell", "", "UserPromptSubmit");
      await vi.advanceTimersByTimeAsync(16_000);

      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "working\n" });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "> " });
      await vi.advanceTimersByTimeAsync(120_000);

      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("agentLike demotes when OSC 133;D shows a strict shell prompt, re-promotes on next agent output", async () => {
    const fixture = await createTwoWorkspaceFixture();
    fixtures.push(fixture);
    const agentLike = () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime.getPayload().attention.sessions["backend:shell"] as any)?.agentLike;

    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
    expect(agentLike()).toBe(true);

    // Agent exits back to the host shell: shell integration emits OSC 133;D
    // and an unambiguous shell prompt repaints.
    fixture.sessionManager.emit("terminal:data", {
      sessionId: "backend:shell",
      data: "\u001b]133;D;0\u0007PS C:\\backend> ",
    });
    expect(agentLike()).toBe(false);

    // Ambiguous ❯ prompts must NOT demote (agent TUI status lines use them):
    // re-promote via agent output, then feed an OSC chunk ending in ❯.
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
    expect(agentLike()).toBe(true);
    fixture.sessionManager.emit("terminal:data", {
      sessionId: "backend:shell",
      data: "\u001b]133;D;0\u0007❯ ",
    });
    expect(agentLike()).toBe(true);
  });

  test("notify server restart re-registers notify URLs for live sessions", async () => {
    const fixture = await createTwoWorkspaceFixture();
    fixtures.push(fixture);

    // A live PTY session known to the session manager.
    fixture.sessionManager.sessions.set("backend:shell", { status: "running" });

    // Toggle the agentHook setting off and back on — the server restarts on
    // a new port; without the refresh, hooks for the live session would keep
    // POSTing to the dead old port until the session respawned.
    await fixture.runtime.updateSettings({ notifications: { agentHook: false } });
    await fixture.runtime.updateSettings({ notifications: { agentHook: true } });

    const urlsPath = path.join(fixture.userDataPath, "hooks", "notify-urls.json");
    const data = JSON.parse(await fs.readFile(urlsPath, "utf8"));
    const entries: Array<{ url: string; instanceId: string; sid: string }> = data["/tmp/backend"] || [];
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some((entry) => entry.url.includes("sid=backend%3Ashell"))).toBe(true);
    // Instance identity, so two installations that restored the same
    // workspace/panel ids cannot evict each other's entry.
    expect(entries.every((entry) => Boolean(entry.instanceId))).toBe(true);
  });

  test("closing a session removes its notify URL from the registry", async () => {
    const fixture = await createTwoWorkspaceFixture();
    fixtures.push(fixture);

    fixture.sessionManager.sessions.set("backend:shell", { status: "running" });
    await fixture.runtime.updateSettings({ notifications: { agentHook: false } });
    await fixture.runtime.updateSettings({ notifications: { agentHook: true } });

    const urlsPath = path.join(fixture.userDataPath, "hooks", "notify-urls.json");
    const readEntries = async () => {
      const data = JSON.parse(await fs.readFile(urlsPath, "utf8"));
      return (data["/tmp/backend"] || []) as Array<{ url: string; sid: string }>;
    };
    expect((await readEntries()).some((entry) => entry.sid === "backend:shell")).toBe(true);

    // A stale URL for a panel the user closed would let a hook re-create its
    // signal — and, with auto-approve armed, offer to answer for it.
    fixture.runtime.closeSession("backend:shell");
    expect((await readEntries()).some((entry) => entry.sid === "backend:shell")).toBe(false);
  });

  test("repeat idle_prompt with no new activity does NOT re-alert (real-world repeat bug)", async () => {
    vi.useFakeTimers();
    try {
      // Real-world scenario from user report: Claude fired idle_prompt once,
      // user jumped to the session, navigated away, Claude fired idle_prompt
      // AGAIN for the same waiting state → spurious second notification.
      //
      // Expected behavior: repeat hooks without new output bursts or a
      // UserPromptSubmit in between are coalesced silently.
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      // Backend tab off-screen; prime as agent-like via AGENT_OUTPUT_RE match.
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "fix bug\r");

      // Claude finishes a response — emit some output bursts so the first
      // idle_prompt looks like a real turn completion.
      for (let i = 0; i < 5; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `line ${i}\n` });
      }

      // First idle_prompt → alert fires.
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

      // User views the session (Jump equivalent): clearAlertForSession with
      // dismissed=false. This resets signal.waitingRaised/busy/outputBursts.
      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });
      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();

      // User navigates away (backend panel no longer visible).
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      await vi.advanceTimersByTimeAsync(20_000); // past cooldown

      // Claude fires idle_prompt AGAIN for the same waiting state — no new
      // output bursts happened since reset.
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");

      // No re-alert: the repeat idle_prompt is suppressed.
      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("idle_prompt AFTER UserPromptSubmit DOES re-alert (legit turn)", async () => {
    vi.useFakeTimers();
    try {
      // Counter-test to the repeat-idle suppression: if the user sent a new
      // prompt (UserPromptSubmit hook) after the previous alert, the next
      // idle_prompt is a legit "Claude finished the new turn" and must fire.
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "fix bug\r");

      // Claude emits enough output to look like a real turn, then alerts.
      for (let i = 0; i < 12; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `first ${i}\n` });
      }
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

      // User views and acks — signal reset zeros outputBursts.
      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      await vi.advanceTimersByTimeAsync(20_000);

      // User types a new message — UserPromptSubmit hook fires. This is the
      // authoritative "user gave Claude new work" signal.
      fixture.runtime.notifyAgentHook("backend:shell", "", "UserPromptSubmit");

      // Claude works, then idle again.
      for (let i = 0; i < 12; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `second ${i}\n` });
      }
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("idle_prompt AFTER substantial output (fallback without UserPromptSubmit) DOES re-alert", async () => {
    vi.useFakeTimers();
    try {
      // Defense for stale config: if UserPromptSubmit hook isn't registered
      // (old ~/.claude/settings.json without Phase 0 upgrade), we fall back
      // to output-burst threshold. 10+ bursts after reset = real turn.
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "fix bug\r");

      for (let i = 0; i < 12; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `first ${i}\n` });
      }
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      await vi.advanceTimersByTimeAsync(20_000);

      // No UserPromptSubmit (stale config), but Claude produces 12+ bursts.
      for (let i = 0; i < 12; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `second ${i}\n` });
      }

      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("small heartbeat bursts (< threshold) without UserPromptSubmit DO suppress", async () => {
    vi.useFakeTimers();
    try {
      // Statusline redraws / cursor positioning might emit 1-3 output chunks
      // without representing real new work. Those must NOT defeat the repeat
      // idle_prompt suppression.
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "claude code v1.0\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "fix bug\r");

      for (let i = 0; i < 12; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `first ${i}\n` });
      }
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      await vi.advanceTimersByTimeAsync(20_000);

      // A few heartbeat bursts — well under the 10-burst threshold.
      for (let i = 0; i < 3; i += 1) {
        fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: `tick ${i}\n` });
      }

      // Repeat idle_prompt, no user prompt, only 3 bursts → suppress.
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("permission_prompt is NEVER suppressed by repeat-idle guard (urgent bypass)", async () => {
    vi.useFakeTimers();
    try {
      // Regression guard: urgent permission_prompt must reach the user even
      // when the session's lastAlertAt is set and outputBursts is 0 — the
      // suppression rule is idle_prompt only.
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: false });
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      await vi.advanceTimersByTimeAsync(20_000);

      // Permission prompt with zero intervening output — urgent, must alert.
      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");

      expect(fixture.runtime.getPayload().attention.byProject.backend.alerts[0]).toMatchObject({
        urgency: "urgent",
        detail: "hook:Notification:permission_prompt",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("idle task workspace does NOT fire spurious user alerts from auto-spawned Claude", async () => {
    vi.useFakeTimers();
    try {
      // Real-world bug report: user created task workspace but never pressed
      // Start. Worker and Judge panels auto-spawn Claude (default startup).
      // Both Claudes sit idle and fire Notification:idle_prompt hooks. The
      // task runner must consume them — the user shouldn't see "Worker
      // waiting for input" notifications for a task they never initiated.
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
          ],
          workspaces: [
            {
              id: "idletask",
              name: "Not started yet",
              kind: "task",
              cwd: "/tmp/idletask",
              activePanelId: "worker",
              panels: [
                { id: "worker", title: "Worker", command: "claude", shell: true, startup: "default" },
                { id: "judge", title: "Judge", command: "claude", shell: true, startup: "default" },
              ],
              task: {
                taskId: "t1",
                state: "idle",
                promptSent: false,
                currentRound: 0,
                workerPanelId: "worker",
                judgePanelId: "judge",
              },
            },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      // Both panels go through normal priming (input received, some output).
      fixture.sessionManager.emit("terminal:data", { sessionId: "idletask:worker", data: "$ " });
      fixture.sessionManager.emit("terminal:data", { sessionId: "idletask:judge", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("idletask:worker", "claude\r");
      fixture.runtime.writeToSession("idletask:judge", "claude\r");

      // Auto-spawned Claude on both panels hits idle → fires Notification hook.
      fixture.runtime.notifyAgentHook("idletask:worker", "idle_prompt");
      fixture.runtime.notifyAgentHook("idletask:judge", "idle_prompt");

      // NEITHER should reach the user — task runner consumes both.
      expect(fixture.runtime.getPayload().attention.byProject.idletask).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("(Gap 1 regression) Stop hook in paused task falls through to user pipeline", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
          ],
          workspaces: [
            {
              id: "mytask",
              name: "My task",
              kind: "task",
              cwd: "/tmp/mytask",
              activePanelId: "worker",
              panels: [
                { id: "worker", title: "Worker", command: "claude", shell: true, startup: "default" },
                { id: "judge", title: "Judge", command: "claude", shell: true, startup: "default" },
              ],
              task: {
                taskId: "t1",
                state: "paused",
                workerPanelId: "worker",
                judgePanelId: "judge",
                currentRound: 1,
              },
            },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "mytask:worker", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("mytask:worker", "go\r");

      // Task paused → task runner returns false → user pipeline sees the event.
      fixture.runtime.notifyAgentHook("mytask:worker", "idle_prompt");

      const alerts = fixture.runtime.getPayload().attention.byProject.mytask?.alerts || [];
      expect(alerts[0]).toMatchObject({
        detail: "hook:Notification:idle_prompt",
        tier: 1,
        urgency: "normal",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("clearAlertForSession removes the attention entry and resets signal", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

      const payload = fixture.runtime.clearAlertForSession("backend:shell");
      expect(payload.attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("clearAlertForSession({dismissed:true}) feeds adaptive suppression", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);
      const baseline = fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction;

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      // Dismiss 3 alerts in a row — adaptive multiplier should kick in (×2).
      for (let i = 0; i < 3; i += 1) {
        fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
        const alertId = fixture.runtime.getPayload().attention.byProject.backend.alerts[0]?.alertId;
        fixture.runtime.clearAlertForSession("backend:shell", { dismissed: true, expectedAlertId: alertId! });
        await vi.advanceTimersByTimeAsync(16_000);
      }

      expect(fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction).toBe(baseline + 3);

      // One more dismissal should keep metrics incrementing.
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      fixture.runtime.clearAlertForSession("backend:shell", { dismissed: true });
      expect(fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction).toBe(baseline + 4);
    } finally {
      vi.useRealTimers();
    }
  });

  test("clearAlertForSession without dismissed flag does NOT increment dismissal metric", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);
      const baseline = fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction;

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      // Jump equivalent — clears without dismissed flag
      fixture.runtime.clearAlertForSession("backend:shell");

      expect(fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction).toBe(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  test("notification metrics track hooks, alerts, tier and urgency", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");
      await vi.advanceTimersByTimeAsync(20_000);
      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");

      const m = fixture.runtime.getNotificationMetrics();
      expect(m.hooksReceived).toBeGreaterThanOrEqual(2);
      expect(m.alertsTotal).toBeGreaterThanOrEqual(2);
      expect(m.alertsByUrgency.urgent).toBeGreaterThanOrEqual(1);
      expect(m.alertsByTier[1]).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("stale busy latch resets after 5× agentQuietMs silence", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoWorkspaceFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "building...\n" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "npm run build\r");
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "compiling...\n" });

      // Wait 5× agentQuietMs (default 45s) + a buffer so the stale-busy reset
      // fires when the next chunk arrives. Using the shipped default directly
      // — if it changes, the assertion still holds because we overshoot.
      const staleMs = 45_000 * 5 + 5_000;
      await vi.advanceTimersByTimeAsync(staleMs);

      // Emit a fresh burst — the stale-busy guard should reset outputBursts
      // and busy before processing this chunk, so no alert piggy-backs on the
      // now-stale busy latch.
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "compiled.\n" });

      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
