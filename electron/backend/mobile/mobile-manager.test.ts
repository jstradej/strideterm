import { describe, expect, test, vi } from "vitest";
import { notificationKindFor } from "./mobile-manager.js";
import { buildExternalNotificationEvent } from "../notifications/external-notification-event.js";
import { buildNotificationBody, recentTerminalExcerpt } from "../notifications/notification-context.js";
import {
  exportRawPublicKey,
  generateX25519KeyPair,
  openCombinedBase64,
  openEnvelope,
  buildRoutingAad,
  sealEnvelope,
} from "./mobile-crypto.js";
import { MAX_EVENT_ENVELOPE_BYTES, NotificationPayloadSchema } from "./mobile-schemas.js";
import type { EncryptedEnvelope } from "./mobile-schemas.js";
import type { ExternalNotificationEvent } from "../../shared/types/notifications.js";
import {
  registerMobileManagerHooks,
  createFixture,
  addMobileDevice,
  OWN_DEVICE_ID,
  sessionKeyFor,
  buildCommandEnvelope,
  makePauseCommand,
  flush,
} from "../../../test/helpers/mobile-manager-harness.js";

registerMobileManagerHooks();

test("questions use the native waiting-for-input notification channel", () => {
  expect(notificationKindFor("question")).toBe("waiting");
});

test("system channel device resolver exposes only an active pairing key and live allowlist", async () => {
  const fixture = await createFixture();
  const { deviceId, keyPair } = await addMobileDevice(fixture.deviceStore, {
    profileAllowlist: ["work"],
    verified: false,
  });
  expect(fixture.manager.getSystemChannelDevice(deviceId)).toBeNull();

  await fixture.deviceStore.markActive(deviceId, 2000);
  const resolved = fixture.manager.getSystemChannelDevice(deviceId);
  expect(resolved).toMatchObject({ deviceId, pairId: OWN_DEVICE_ID, profileAllowlist: ["work"] });
  // The channel enforces status.read itself, so the resolver must carry the live grant set.
  expect(resolved?.capabilities).toContain("status.read");
  expect(resolved?.sessionKey).toEqual(sessionKeyFor(keyPair.privateKey, fixture.desktopKeyPair.publicKey));

  await fixture.deviceStore.revokeDevice(deviceId, 3000);
  expect(fixture.manager.getSystemChannelDevice(deviceId)).toBeNull();
});

describe("MobileManager inbox: command envelope -> decrypt -> dispatch -> encrypted result", () => {
  test("a valid command envelope from a known device is decrypted, dispatched, and results in an encrypted result envelope", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, runtime } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);
    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);

    manager.start();
    const envelope = buildCommandEnvelope({
      messageId: "msg-1",
      senderDeviceId: deviceId,
      sessionKey,
      command: makePauseCommand(),
    });
    transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expect(runtime.calls).toContain("pauseTask:ws-1");
    const results = transport.getSentResultEnvelopes(OWN_DEVICE_ID);
    expect(results).toHaveLength(1);
    expect(results[0].messageType).toBe("commandResult");

    // Decrypt the result envelope the same way the mobile app would, to
    // confirm it actually round-trips end to end.
    const resultAad = Buffer.from(results[0].aad, "base64");
    const decryptedResult = JSON.parse(
      openEnvelope(
        Buffer.from(results[0].ciphertext, "base64"),
        Buffer.from(results[0].nonce, "base64"),
        sessionKey,
        resultAad,
      ).toString("utf8"),
    );
    // The result is filed under the ENVELOPE messageId, which the receiver now requires the inner
    // commandId to equal — so there is only one identity for this exchange, not two.
    expect(decryptedResult).toMatchObject({ commandId: "msg-1", status: "succeeded" });
    manager.stop();
  });

  test("an envelope from an unknown or revoked device is rejected without dispatching", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, runtime } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);
    await deviceStore.revokeDevice(deviceId, 2000);
    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);

    manager.start();
    const envelope = buildCommandEnvelope({
      messageId: "msg-1",
      senderDeviceId: deviceId,
      sessionKey,
      command: makePauseCommand(),
    });
    transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expect(runtime.calls).not.toContain("pauseTask:ws-1");
    expect(transport.getSentResultEnvelopes(OWN_DEVICE_ID)).toHaveLength(0);
    manager.stop();
  });

  test("an envelope that decrypts fine but fails Command schema validation is rejected without dispatching", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, runtime, auditLogStore } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);
    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);

    manager.start();
    const messageId = "msg-bad-schema";
    // Current timestamps: the receiver checks the envelope window BEFORE it decrypts (review 3 §P0.4), so
    // a 1970 envelope would be refused as expired and never reach the schema check this test is about.
    const envelopeCreatedAt = Date.now();
    const envelopeExpiresAt = envelopeCreatedAt + 60_000;
    const aad = buildRoutingAad({
      protocolVersion: 2,
      pairId: OWN_DEVICE_ID,
      sourceDeviceId: deviceId,
      targetDeviceId: OWN_DEVICE_ID,
      messageId,
      messageType: "command",
      sessionKeyVersion: 1,
      createdAt: envelopeCreatedAt,
      expiresAt: envelopeExpiresAt,
    });
    // Valid ciphertext (decrypts fine), but the plaintext is not a valid
    // Command — missing every required commandEnvelopeFields property and
    // using a `type` outside CommandSchema's discriminated union.
    const sealed = sealEnvelope(Buffer.from(JSON.stringify({ type: "not.a.real.command" })), sessionKey, aad);
    const envelope: EncryptedEnvelope = {
      protocolVersion: 2,
      pairId: OWN_DEVICE_ID,
      senderDeviceId: deviceId,
      targetDeviceId: OWN_DEVICE_ID,
      messageId,
      messageType: "command",
      nonce: sealed.nonce.toString("base64"),
      createdAt: envelopeCreatedAt,
      expiresAt: envelopeExpiresAt,
      ciphertext: sealed.ciphertext.toString("base64"),
      aad: aad.toString("base64"),
      sessionKeyVersion: 1,
    };
    transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expect(runtime.calls).toHaveLength(0);
    expect(transport.getSentResultEnvelopes(OWN_DEVICE_ID)).toHaveLength(0);
    const { entries } = auditLogStore.query({ deviceId, action: "command.rejected" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "failure", detail: "decrypt-or-schema-failed" });
    manager.stop();
  });

  test("a duplicate delivery of the same command envelope is ignored (no double dispatch, no second result)", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, runtime } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);
    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);

    manager.start();
    const envelope = buildCommandEnvelope({
      messageId: "msg-1",
      senderDeviceId: deviceId,
      sessionKey,
      command: makePauseCommand(),
    });
    transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();
    // Redelivered — e.g. transport offline-queue replay after a reconnect.
    transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expect(runtime.calls.filter((c) => c === "pauseTask:ws-1")).toHaveLength(1);
    expect(transport.getSentResultEnvelopes(OWN_DEVICE_ID)).toHaveLength(1);
    manager.stop();
  });

  test("commands delivered out of order both run, each answering under its own commandId", async () => {
    // Review §P1.6 asks for reordered delivery alongside duplicates. RTDB's child stream gives no
    // ordering guarantee across a reconnect resync, so the later command can genuinely arrive
    // first. Nothing may be dropped as "stale" and no result may be filed against the wrong id —
    // the mobile watcher subscribes to one specific commandId and would otherwise hang forever, or
    // worse, read someone else's answer.
    const { manager, transport, deviceStore, desktopKeyPair, runtime } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);
    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);

    manager.start();
    const first = buildCommandEnvelope({
      messageId: "cmd-first",
      senderDeviceId: deviceId,
      sessionKey,
      command: makePauseCommand({
        commandId: "cmd-first",
        idempotencyKey: "idem-first",
        payload: { workspaceId: "ws-1", taskId: "task-1" },
      }),
    });
    const second = buildCommandEnvelope({
      messageId: "cmd-second",
      senderDeviceId: deviceId,
      sessionKey,
      command: makePauseCommand({
        commandId: "cmd-second",
        idempotencyKey: "idem-second",
        payload: { workspaceId: "ws-2", taskId: "task-2" },
      }),
    });

    // Backwards: sequence 2 lands before sequence 1.
    transport.pushCommandEnvelope(OWN_DEVICE_ID, second);
    await flush();
    transport.pushCommandEnvelope(OWN_DEVICE_ID, first);
    await flush();

    expect(runtime.calls).toContain("pauseTask:ws-1");
    expect(runtime.calls).toContain("pauseTask:ws-2");

    const results = transport.getSentResultEnvelopes(OWN_DEVICE_ID);
    expect(results).toHaveLength(2);
    // The envelope id is the commandId, and each decrypted result names the command it answers.
    const answered = new Map(
      results.map((envelope) => {
        const plaintext = JSON.parse(
          openEnvelope(
            Buffer.from(envelope.ciphertext, "base64"),
            Buffer.from(envelope.nonce, "base64"),
            sessionKey,
            Buffer.from(envelope.aad, "base64"),
          ).toString("utf8"),
        );
        return [envelope.messageId, plaintext.commandId as string];
      }),
    );
    expect(answered.get("cmd-first")).toBe("cmd-first");
    expect(answered.get("cmd-second")).toBe("cmd-second");

    // And a resync that replays the older one afterwards still changes nothing.
    transport.pushCommandEnvelope(OWN_DEVICE_ID, first);
    await flush();
    expect(runtime.calls.filter((c) => c === "pauseTask:ws-1")).toHaveLength(1);
    expect(transport.getSentResultEnvelopes(OWN_DEVICE_ID)).toHaveLength(2);
    manager.stop();
  });

  test("commands queued while disconnected are processed exactly once after reconnect", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, runtime } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);
    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);

    manager.start();
    transport.simulateDisconnect();
    const envelope = buildCommandEnvelope({
      messageId: "msg-1",
      senderDeviceId: deviceId,
      sessionKey,
      command: makePauseCommand(),
    });
    transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope); // queued, not delivered yet
    await flush();
    expect(runtime.calls).not.toContain("pauseTask:ws-1");

    transport.simulateReconnect();
    await flush();
    expect(runtime.calls.filter((c) => c === "pauseTask:ws-1")).toHaveLength(1);
    manager.stop();
  });
});

// ---------------------------------------------------------------------------
// Review 2 §P0.2 — the multi-computer target-confusion scenario.
//
// One phone, two desktops. Because `pairId := desktopDeviceId`, pairing with both produces two
// separate pair records and two separate session keys, and the phone holds both. It can therefore
// produce an envelope that is *perfectly authentic* to desktop A — right pair, right sender, right
// key, valid AEAD — while naming desktop B inside the plaintext it sealed.
//
// Under v1 desktop A decrypted that, saw a valid Command, and executed it. AEAD authenticity
// answers "did someone holding this key write this?"; nothing in the pipeline answered "was this
// addressed to me". These tests are the answer, and each of them asserts the same two things: no
// side effect, and no claim — because claiming is itself observable (it consumes the command so no
// other desktop can run it).
// ---------------------------------------------------------------------------
describe("MobileManager inbox: identity invariants (review 2 §P0.2)", () => {
  /** Everything an adversarial-routing test needs: a running manager and a mobile that can seal for it. */
  async function twoDesktopFixture() {
    const fixture = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(fixture.deviceStore);
    const sessionKey = sessionKeyFor(keyPair.privateKey, fixture.desktopKeyPair.publicKey);
    fixture.manager.start();
    return { ...fixture, deviceId, sessionKey };
  }

  /** No dispatch, no claim, and a fixed reason code in the audit trail. */
  function expectRefused(fixture: Awaited<ReturnType<typeof twoDesktopFixture>>, reason: string): void {
    expect(fixture.runtime.calls).not.toContain("pauseTask:ws-1");
    expect(fixture.transport.getSentResultEnvelopes(OWN_DEVICE_ID)).toHaveLength(0);
    const rejections = fixture.auditLogStore.query({ action: "command.rejected", limit: 20 });
    expect(rejections.entries.map((e) => e.detail)).toContain(reason);
  }

  test("a command authentic for THIS desktop but addressed to another is not executed", async () => {
    // The headline case. The envelope is sealed with the real session key for pair A and lands on
    // A's watcher; only the inner `targetDeviceId` says B.
    const fixture = await twoDesktopFixture();
    const envelope = buildCommandEnvelope({
      messageId: "cmd-for-b",
      senderDeviceId: fixture.deviceId,
      sessionKey: fixture.sessionKey,
      command: makePauseCommand({ targetDeviceId: "desktop-B" }),
    });
    fixture.transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expectRefused(fixture, "command-target-mismatch");
    fixture.manager.stop();
  });

  test("an envelope whose OUTER target is another desktop is refused before it is even decrypted", async () => {
    // Belt and braces with the check above: the header is what the cloud and the rules can see, and
    // rejecting there means a misrouted envelope costs no decrypt at all.
    const fixture = await twoDesktopFixture();
    const envelope = buildCommandEnvelope({
      messageId: "cmd-outer-b",
      senderDeviceId: fixture.deviceId,
      sessionKey: fixture.sessionKey,
      command: makePauseCommand(),
      targetDeviceId: "desktop-B",
    });
    fixture.transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expectRefused(fixture, "foreign-target");
    fixture.manager.stop();
  });

  test("an envelope naming a different pair is refused even when it arrives on this watcher", async () => {
    const fixture = await twoDesktopFixture();
    const envelope = buildCommandEnvelope({
      messageId: "cmd-other-pair",
      senderDeviceId: fixture.deviceId,
      sessionKey: fixture.sessionKey,
      command: makePauseCommand(),
      pairId: "desktop-B",
    });
    fixture.transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expectRefused(fixture, "foreign-pair");
    fixture.manager.stop();
  });

  test("an inner commandId that differs from the envelope's messageId is refused", async () => {
    // The node key, the AAD and the result path bind to the OUTER id; the claim, the idempotency
    // ledger and the audit trail key off the INNER one. If the two may differ, a command can be
    // claimed under one identity and answered under another — and the phone's watcher, subscribed
    // to the outer id, would never see the result it was waiting for.
    const fixture = await twoDesktopFixture();
    const envelope = buildCommandEnvelope({
      messageId: "cmd-outer",
      innerCommandId: "cmd-inner-different",
      senderDeviceId: fixture.deviceId,
      sessionKey: fixture.sessionKey,
      command: makePauseCommand(),
    });
    fixture.transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expectRefused(fixture, "command-id-mismatch");
    fixture.manager.stop();
  });

  test("the refusal audits a fixed reason code and nothing the sender wrote", async () => {
    // An audit line is read by a human during an incident. Echoing attacker-chosen text at them is
    // exactly what review 2 §P0.2 means by "obecný reason code bez obsahu".
    const fixture = await twoDesktopFixture();
    const envelope = buildCommandEnvelope({
      messageId: "cmd-for-b",
      senderDeviceId: fixture.deviceId,
      sessionKey: fixture.sessionKey,
      command: makePauseCommand({ targetDeviceId: "desktop-B--<script>alert(1)</script>" }),
    });
    fixture.transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    const serialized = JSON.stringify(fixture.auditLogStore.query({ limit: 50 }).entries);
    expect(serialized).not.toContain("script");
    expect(serialized).toContain("command-target-mismatch");
    fixture.manager.stop();
  });

  test("a correctly-addressed command from the same device still runs", async () => {
    // The control: the four checks above reject what they should and nothing else. Without this the
    // suite would pass just as well if the receiver refused everything.
    const fixture = await twoDesktopFixture();
    const envelope = buildCommandEnvelope({
      messageId: "cmd-ok",
      senderDeviceId: fixture.deviceId,
      sessionKey: fixture.sessionKey,
      command: makePauseCommand(),
    });
    fixture.transport.pushCommandEnvelope(OWN_DEVICE_ID, envelope);
    await flush();

    expect(fixture.runtime.calls).toContain("pauseTask:ws-1");
    expect(fixture.transport.getSentResultEnvelopes(OWN_DEVICE_ID)).toHaveLength(1);
    fixture.manager.stop();
  });

  test("a device record belonging to a different pair cannot drive this desktop", async () => {
    // Reachable if a state file is edited or merged across installations. Acting on it would mean
    // running a command from a device this desktop never paired with.
    const fixture = await createFixture();
    const keyPair = generateX25519KeyPair();
    await fixture.deviceStore.addDevice({
      deviceId: "mobile-from-elsewhere",
      uid: "uid-elsewhere",
      pairId: "desktop-B",
      platform: "android",
      label: "Pixel",
      fingerprint: "AB:CD",
      pairingId: "pairing-1",
      grantCommitment: "grant-commitment",
      keyProof: "k".repeat(43),
      state: "keyProven",
      publicKey: exportRawPublicKey(keyPair.publicKey).toString("base64"),
      sessionKeyVersion: 1,
      capabilities: ["task.control"],
      profileAllowlist: ["default"],
      now: 1000,
    });
    await fixture.deviceStore.markActive("mobile-from-elsewhere", 1000);
    fixture.manager.start();

    const sessionKey = sessionKeyFor(keyPair.privateKey, fixture.desktopKeyPair.publicKey);
    fixture.transport.pushCommandEnvelope(
      OWN_DEVICE_ID,
      buildCommandEnvelope({
        messageId: "cmd-elsewhere",
        senderDeviceId: "mobile-from-elsewhere",
        sessionKey,
        command: makePauseCommand(),
      }),
    );
    await flush();

    expect(fixture.runtime.calls).not.toContain("pauseTask:ws-1");
    const rejections = fixture.auditLogStore.query({ action: "command.rejected", limit: 20 });
    expect(rejections.entries.map((e) => e.detail)).toContain("device-pair-mismatch");
    fixture.manager.stop();
  });
});

describe("MobileManager outbox: ExternalNotificationEvent -> encrypted per-device NotificationEvent", () => {
  function makeExternalEvent(overrides: Partial<ExternalNotificationEvent> = {}): ExternalNotificationEvent {
    return {
      eventId: "evt-1",
      profileId: "default",
      workspaceId: "ws-1",
      sessionId: "ws-1:shell",
      panelId: "shell",
      kind: "waiting",
      priority: "high",
      title: "Waiting for input",
      detail: "hook:Notification:idle_prompt",
      dedupeKey: "ws-1:ws-1:shell:waiting",
      collapseKey: null,
      createdAt: 1000,
      actions: ["task.sendInstruction", "task.pause", "notification.acknowledge"],
      ...overrides,
    };
  }

  test("skips a passive wait only for a phone that advertises continuity", async () => {
    const { manager, deviceStore, transport, externalNotificationEvents } = await createFixture();
    await addMobileDevice(deviceStore, { deviceId: "modern" });
    await addMobileDevice(deviceStore, { deviceId: "legacy" });
    transport.getContinuityPrefs = async (_pairId, deviceId) => (deviceId === "modern" ? { v: 1, mute: true } : null);
    manager.start();
    try {
      externalNotificationEvents.emit(
        "event",
        makeExternalEvent({ alertId: "passive-alert", passiveTerminalWait: true }),
      );
      await vi.waitFor(() => expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(1));
      expect(transport.getSentEvents(OWN_DEVICE_ID).map((event) => event.targetDeviceId)).toEqual(["legacy"]);

      externalNotificationEvents.emit(
        "event",
        makeExternalEvent({ eventId: "question", alertId: "question-alert", detail: "explicit-input" }),
      );
      await vi.waitFor(() => expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(3));
      expect(
        transport
          .getSentEvents(OWN_DEVICE_ID)
          .filter((event) => event.eventId === "question")
          .map((event) => event.targetDeviceId),
      ).toEqual(["modern", "legacy"]);
    } finally {
      await manager.stop();
    }
  });

  /**
   * Recorded on the way OUT so the acknowledgement can find its alert on the way back: the ack
   * payload is `{eventId}` only, and its schema is a mirrored `additionalProperties: false` copy, so
   * the desktop remembering what it sent is the whole mechanism (see
   * mobile-notification-origin-store.ts and the ack suite in mobile-command-dispatch.test.ts).
   */
  test("an alert-backed event records where it came from, once, whatever the device count", async () => {
    const { manager, deviceStore, externalNotificationEvents, notificationOrigins } = await createFixture();
    await addMobileDevice(deviceStore, { profileAllowlist: ["default"], minPriority: "low" });
    // A second phone on the same pairing receives the SAME eventId, so the recording must not
    // become one entry per device.
    await addMobileDevice(deviceStore, {
      deviceId: "dev-2",
      profileAllowlist: ["default"],
      minPriority: "low",
    });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent({ alertId: "alert-1" }));
    await flush();

    expect(notificationOrigins.get("evt-1")).toEqual({
      profileId: "default",
      alertId: "alert-1",
      workspaceId: "ws-1",
      panelId: "shell",
      sessionId: "ws-1:shell",
    });
    expect(notificationOrigins.size()).toBe(1);
  });

  test("an event that never raised an alert records nothing", async () => {
    // The PR-review and pipeline forwards emit an ExternalNotificationEvent with a workspace but no
    // panel or session, because no attention alert was ever raised — so there is nothing an
    // acknowledgement could clear, and an entry would only be misleading state.
    const { manager, deviceStore, externalNotificationEvents, notificationOrigins } = await createFixture();
    await addMobileDevice(deviceStore, { profileAllowlist: ["default"], minPriority: "low" });

    manager.start();
    externalNotificationEvents.emit(
      "event",
      makeExternalEvent({ eventId: "evt-review", kind: "review", sessionId: null, panelId: null }),
    );
    await flush();

    externalNotificationEvents.emit("event", makeExternalEvent({ eventId: "evt-no-id" }));
    await flush();
    expect(notificationOrigins.get("evt-no-id")).toBeNull();
    expect(notificationOrigins.get("evt-review")).toBeNull();
    expect(notificationOrigins.size()).toBe(0);
  });

  test("a derived review ID stays aligned across origin lookup, routing AAD, and encrypted delivery", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents, notificationOrigins } =
      await createFixture();
    const { keyPair } = await addMobileDevice(deviceStore, { profileAllowlist: ["default"], minPriority: "low" });
    const sourceId = "azure:org/project:repo:pull-request:42:pr-new:2026-10-19T12:34:56.789Z";
    const event = buildExternalNotificationEvent({
      eventId: sourceId,
      profileId: "default",
      alertId: "review-alert-42",
      workspaceId: "ws-1",
      sessionId: "ws-1:review-panel",
      panelId: "review-panel",
      kind: "review",
      title: "Review ready",
      detail: "A new review is ready",
      provider: "azure-devops",
      prKey: "org/project#42",
      draftState: "ready",
      createdAt: 10_000,
    });

    manager.start();
    externalNotificationEvents.emit("event", event);
    await flush();
    manager.stop();

    expect(event.eventId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(event.eventId).not.toBe(sourceId);
    expect(notificationOrigins.get(event.eventId)).toEqual({
      profileId: "default",
      alertId: "review-alert-42",
      workspaceId: "ws-1",
      panelId: "review-panel",
      sessionId: "ws-1:review-panel",
    });
    expect(notificationOrigins.get(sourceId)).toBeNull();

    const sentEvents = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sentEvents).toHaveLength(1);
    const [sent] = sentEvents;
    expect(sent.eventId).toBe(event.eventId);
    const expectedAad = buildRoutingAad({
      protocolVersion: sent.protocolVersion,
      pairId: sent.pairId,
      sourceDeviceId: sent.sourceDeviceId,
      targetDeviceId: sent.targetDeviceId,
      messageId: sent.eventId,
      messageType: "notificationEvent",
      sessionKeyVersion: sent.sessionKeyVersion,
      createdAt: sent.createdAt,
      expiresAt: sent.expiresAt,
    });
    expect(Buffer.from(sent.aad, "base64")).toEqual(expectedAad);
    const plaintext = JSON.parse(
      openCombinedBase64(
        sent.ciphertext,
        sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey),
        expectedAad,
      ).toString("utf8"),
    );
    expect(plaintext).toMatchObject({
      title: "Review ready",
      body: "A new review is ready",
      provider: "azure-devops",
      prKey: "org/project#42",
      draftState: "ready",
      actions: ["review.start", "notification.acknowledge"],
    });
  });

  test.each([
    { provider: "github", kind: "github-issue-comment" },
    { provider: "gitea", kind: "gitea-issue-comment" },
    { provider: "gitea", kind: "gitea-review-comment" },
  ] as const)("sends $kind routing only to devices that negotiated the feature", async ({ provider, kind }) => {
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents } = await createFixture();
    const legacy = await addMobileDevice(deviceStore, { deviceId: "legacy-device", profileAllowlist: ["default"] });
    const compatible = await addMobileDevice(deviceStore, {
      deviceId: "compatible-device",
      profileAllowlist: ["default"],
    });
    if (provider === "gitea") {
      // Gitea provider support originally allowed review activity without precise comment targets.
      await deviceStore.updateNotificationFeatures(legacy.deviceId, [
        "review-comment-target-v1",
        "review-provider-gitea-v1",
      ]);
      await deviceStore.updateNotificationFeatures(compatible.deviceId, [
        "review-comment-target-v1",
        "review-provider-gitea-v1",
        "review-comment-target-gitea-v1",
      ]);
    } else {
      await deviceStore.updateNotificationFeatures(compatible.deviceId, ["review-comment-target-v1"]);
    }
    const event = buildExternalNotificationEvent({
      eventId: "evt-comment-routing",
      profileId: "default",
      workspaceId: "inbox-ws",
      kind: "review",
      title: "New pull request comment",
      detail: "A comment was added",
      provider,
      connectionId: "gh-1",
      prKey: "owner/repo#42",
      reviewWorkspaceId: "review-ws",
      commentTarget: { kind, commentId: "9001" },
      createdAt: 11_000,
    });

    manager.start();
    externalNotificationEvents.emit("event", event);
    await flush();
    manager.stop();

    const sentEvents = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sentEvents).toHaveLength(2);
    const payloadFor = (deviceId: string, privateKey: ReturnType<typeof generateX25519KeyPair>["privateKey"]) => {
      const sent = sentEvents.find((item) => item.targetDeviceId === deviceId)!;
      return JSON.parse(
        openCombinedBase64(
          sent.ciphertext,
          sessionKeyFor(privateKey, desktopKeyPair.publicKey),
          Buffer.from(sent.aad, "base64"),
        ).toString("utf8"),
      ) as Record<string, unknown>;
    };
    const oldPayload = payloadFor(legacy.deviceId, legacy.keyPair.privateKey);
    const compatiblePayload = payloadFor(compatible.deviceId, compatible.keyPair.privateKey);
    expect(oldPayload).toMatchObject({ provider, prKey: "owner/repo#42" });
    expect(oldPayload).not.toHaveProperty("connectionId");
    expect(oldPayload).not.toHaveProperty("reviewWorkspaceId");
    expect(oldPayload).not.toHaveProperty("commentTarget");
    expect(compatiblePayload).toMatchObject({
      connectionId: "gh-1",
      reviewWorkspaceId: "review-ws",
      commentTarget: { kind, commentId: "9001" },
    });
  });

  test("a GitLab event goes only to a device that announced review-provider-gitlab-v1; older phones get nothing", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents } = await createFixture();
    const legacy = await addMobileDevice(deviceStore, { deviceId: "legacy-gl", profileAllowlist: ["default"] });
    const current = await addMobileDevice(deviceStore, { deviceId: "current-gl", profileAllowlist: ["default"] });
    await deviceStore.updateNotificationFeatures(current.deviceId, [
      "review-comment-target-v1",
      "review-provider-gitlab-v1",
    ]);
    const gitlabEvent = buildExternalNotificationEvent({
      eventId: "evt-gitlab",
      profileId: "default",
      workspaceId: "inbox-ws",
      kind: "review",
      title: "New merge request comment",
      detail: "A comment was added",
      provider: "gitlab",
      connectionId: "gl-1",
      prKey: "gl-1:42:7",
      reviewWorkspaceId: "review-ws",
      commentTarget: { kind: "gitlab-discussion-note", discussionId: "d1", noteId: "9" },
      createdAt: 12_000,
    });

    manager.start();
    externalNotificationEvents.emit("event", gitlabEvent);
    await flush();
    manager.stop();

    const sent = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sent.map((item) => item.targetDeviceId)).toEqual([current.deviceId]);
    const payload = JSON.parse(
      openCombinedBase64(
        sent[0].ciphertext,
        sessionKeyFor(current.keyPair.privateKey, desktopKeyPair.publicKey),
        Buffer.from(sent[0].aad, "base64"),
      ).toString("utf8"),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({
      provider: "gitlab",
      commentTarget: { kind: "gitlab-discussion-note", discussionId: "d1", noteId: "9" },
    });
    expect(legacy.deviceId).not.toBe(current.deviceId);
  });

  test("an event is sent to a device whose profile allowlist and notification filter both allow it", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    const { deviceId } = await addMobileDevice(deviceStore, { profileAllowlist: ["default"], minPriority: "low" });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent());
    await flush();

    const sent = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ eventId: "evt-1", severity: "high", profileId: "default" });
    manager.stop();
  });

  test("a paused device receives no external notifications until resumed", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    const { deviceId } = await addMobileDevice(deviceStore, { profileAllowlist: ["default"], minPriority: "low" });

    await manager.setRemoteUiPaused(deviceId, true);
    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent());
    await flush();
    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(0);

    await manager.setRemoteUiPaused(deviceId, false);
    externalNotificationEvents.emit("event", makeExternalEvent({ eventId: "evt-after-resume" }));
    await flush();
    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(1);
    manager.stop();
  });

  test("an event's title/detail are only recoverable by decrypting with the target device's own session key", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents } = await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);

    manager.start();
    externalNotificationEvents.emit(
      "event",
      makeExternalEvent({
        title: "Secret alert title",
        detail: "Approve deployment?\n\nRecent terminal output:\npassed ✅",
        workspaceName: "api-gateway",
        taskId: "task-42",
        panelId: "panel-codex",
        tab: "Claude Code",
        activity: "pnpm test",
        exitCode: 0,
        durationMs: 12_345,
      }),
    );
    await flush();
    manager.stop();

    const [sent] = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sent.ciphertext).not.toContain("Secret alert title");

    const sessionKey = sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey);
    const aad = Buffer.from(sent.aad, "base64");
    const plaintext = JSON.parse(openCombinedBase64(sent.ciphertext, sessionKey, aad).toString("utf8"));
    expect(plaintext.title).toBe("Secret alert title");
    expect(plaintext).toMatchObject({
      body: "Approve deployment?\n\nRecent terminal output:\npassed ✅",
      workspaceName: "api-gateway",
      taskId: "task-42",
      panelId: "panel-codex",
      tab: "Claude Code",
      activity: "pnpm test",
      exitCode: 0,
      durationMs: 12_345,
    });
    for (const field of ["body", "workspaceName", "taskId", "panelId", "tab", "activity", "exitCode", "durationMs"]) {
      expect(sent).not.toHaveProperty(field);
    }
    expect(Buffer.byteLength(JSON.stringify(sent), "utf8")).toBeLessThanOrEqual(MAX_EVENT_ENVELOPE_BYTES);
    void deviceId;
  });

  test("rich multilingual content survives encryption within the event envelope limit", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents } = await createFixture();
    const { keyPair } = await addMobileDevice(deviceStore);
    const event = buildExternalNotificationEvent({
      eventId: "evt-context-budget",
      profileId: "default",
      workspaceId: "ws-1",
      kind: "waiting",
      title: "界".repeat(300),
      detail: buildNotificationBody({
        kind: "waiting",
        message: "🧪".repeat(400),
        recentOutput: recentTerminalExcerpt(`${"界".repeat(1200)}\nFINAL RESULT`),
      }),
      workspaceName: "界".repeat(200),
      tab: "界".repeat(200),
      activity: "界".repeat(300),
      prompt: "界".repeat(500),
      exitCode: 0,
    });
    manager.start();
    externalNotificationEvents.emit("event", event);
    await flush();
    manager.stop();
    const sentEvents = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sentEvents).toHaveLength(1);
    const sent = sentEvents[0];
    expect(Buffer.byteLength(JSON.stringify(sent), "utf8")).toBeLessThanOrEqual(MAX_EVENT_ENVELOPE_BYTES);
    const plaintext = JSON.parse(
      openCombinedBase64(
        sent.ciphertext,
        sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey),
        Buffer.from(sent.aad, "base64"),
      ).toString("utf8"),
    );
    expect(NotificationPayloadSchema.safeParse(plaintext).success).toBe(true);
    expect(plaintext.body).toMatch(/FINAL RESULT$/);
    expect(plaintext.tab).toBe(event.tab);
    expect(plaintext.workspaceName).toBe(event.workspaceName);
    expect(plaintext.activity).toBe(event.activity);
    expect(plaintext.prompt).toBe(event.prompt);
  });

  test("bounds long Unicode PR display metadata to the shared protocol limits", async () => {
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents } = await createFixture();
    const { keyPair } = await addMobileDevice(deviceStore);
    const event = buildExternalNotificationEvent({
      eventId: "evt-pr-bounds",
      profileId: "default",
      workspaceId: "ws-1",
      kind: "review",
      title: "Review agent started",
      detail: "Claude Code",
      provider: "github",
      prKey: "org/repo#42",
      draftState: "ready",
      pullRequestTitle: "界".repeat(600),
      pullRequestNumber: 42,
      repositoryName: "界".repeat(300),
      reviewStatus: "started",
      agentName: "🧪".repeat(60),
      operationId: "op-".repeat(90),
    });
    manager.start();
    externalNotificationEvents.emit("event", event);
    await flush();
    manager.stop();
    const [sent] = transport.getSentEvents(OWN_DEVICE_ID);
    const plaintext = JSON.parse(
      openCombinedBase64(
        sent.ciphertext,
        sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey),
        Buffer.from(sent.aad, "base64"),
      ).toString("utf8"),
    );
    expect(NotificationPayloadSchema.safeParse(plaintext).success).toBe(true);
    expect(plaintext.pullRequestTitle).toBe("界".repeat(500));
    expect(plaintext.repositoryName).toBe("界".repeat(200));
    expect(plaintext.operationId).toBe("op-".repeat(66) + "op");
  });

  test("a device NOT in the event's profile allowlist does not receive it", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    await addMobileDevice(deviceStore, { profileAllowlist: ["other-profile"] });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent({ profileId: "default" }));
    await flush();

    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(0);
    manager.stop();
  });

  test("a device that muted this event's kind does not receive it", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    await addMobileDevice(deviceStore, { mutedKinds: ["waiting"] });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent({ kind: "waiting" }));
    await flush();

    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(0);
    manager.stop();
  });

  test("a device whose minPriority floor is above the event's priority does not receive it", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    await addMobileDevice(deviceStore, { minPriority: "high" });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent({ priority: "low" }));
    await flush();

    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(0);
    manager.stop();
  });

  test("multiple eligible devices each get their own independently-encrypted copy", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    const first = await addMobileDevice(deviceStore, { deviceId: "mobile-a" });
    const second = await addMobileDevice(deviceStore, { deviceId: "mobile-b" });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent());
    await flush();

    const sent = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sent.map((e) => e.eventId).sort()).toEqual(["evt-1", "evt-1"].sort());
    manager.stop();
  });

  test("each copy is addressed to exactly one phone, and neither can open the other's", async () => {
    // Review 2 §P0.1's recipient isolation, from the desktop side: one desktop, two phones, one
    // alert. Two separately addressed, separately sealed records — never one broadcast the rules
    // then try to filter, which they cannot do (a `.read` on a parent reaches every child).
    //
    // The v1 shape of this scenario put both copies in one mailbox, distinguished only by an
    // eventId suffix; phone B could read A's record and its metadata even though it could not open
    // the plaintext. Here the assertion is stronger than "the ciphertexts differ": B's own session
    // key is used against A's record, and it must fail.
    const { manager, transport, deviceStore, desktopKeyPair, externalNotificationEvents } = await createFixture();
    const phoneA = await addMobileDevice(deviceStore, { deviceId: "mobile-a" });
    const phoneB = await addMobileDevice(deviceStore, { deviceId: "mobile-b" });

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent({ title: "Only for A" }));
    await flush();
    manager.stop();

    const sent = transport.getSentEvents(OWN_DEVICE_ID);
    expect(sent).toHaveLength(2);
    const forA = sent.find((e) => e.targetDeviceId === phoneA.deviceId)!;
    const forB = sent.find((e) => e.targetDeviceId === phoneB.deviceId)!;
    expect(forA).toBeDefined();
    expect(forB).toBeDefined();
    expect(forA.ciphertext).not.toBe(forB.ciphertext);

    const keyA = sessionKeyFor(phoneA.keyPair.privateKey, desktopKeyPair.publicKey);
    const keyB = sessionKeyFor(phoneB.keyPair.privateKey, desktopKeyPair.publicKey);
    const aadFor = (event: (typeof sent)[number]) =>
      buildRoutingAad({
        protocolVersion: event.protocolVersion,
        pairId: event.pairId,
        sourceDeviceId: event.sourceDeviceId,
        targetDeviceId: event.targetDeviceId,
        messageId: event.eventId,
        messageType: "notificationEvent",
        sessionKeyVersion: event.sessionKeyVersion,
        createdAt: event.createdAt,
        expiresAt: event.expiresAt,
      });

    // A opens its own copy.
    expect(openCombinedBase64(forA.ciphertext, keyA, aadFor(forA)).toString("utf8")).toContain("Only for A");
    // B cannot open A's, under either its own key or A's AAD.
    expect(() => openCombinedBase64(forA.ciphertext, keyB, aadFor(forA))).toThrow();
    // And A's ciphertext re-filed under B's address fails too, because the target is in the AAD —
    // so moving a record between mailboxes is not merely a misplacement.
    expect(() =>
      openCombinedBase64(forA.ciphertext, keyA, aadFor({ ...forA, targetDeviceId: forB.targetDeviceId })),
    ).toThrow();
  });

  test("a rotated device key is used immediately, not shadowed by the cached one", async () => {
    // Review 2 §P1 "Key lifecycle a rotace". The session-key cache is keyed by device AND
    // sessionKeyVersion; with only the device id, the first key derived for a device would keep being used
    // for the life of the process, and every message after a rotation would fail its AEAD with
    // nothing naming the cause.
    const { manager, transport, deviceStore, mutateDevices, desktopKeyPair, externalNotificationEvents } =
      await createFixture();
    const { deviceId, keyPair } = await addMobileDevice(deviceStore);

    manager.start();
    externalNotificationEvents.emit("event", makeExternalEvent());
    await flush();
    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(1);

    // The device record's key moves to a new generation.
    const rotated = generateX25519KeyPair();
    await mutateDevices((devices) =>
      devices.map((d) =>
        d.deviceId === deviceId
          ? { ...d, publicKey: exportRawPublicKey(rotated.publicKey).toString("base64"), sessionKeyVersion: 2 }
          : d,
      ),
    );

    externalNotificationEvents.emit("event", makeExternalEvent({ eventId: "evt-2", dedupeKey: "d2" }));
    await flush();
    manager.stop();

    const second = transport.getSentEvents(OWN_DEVICE_ID).at(-1)!;
    expect(second.sessionKeyVersion).toBe(2);
    const aad = buildRoutingAad({
      protocolVersion: second.protocolVersion,
      pairId: second.pairId,
      sourceDeviceId: second.sourceDeviceId,
      targetDeviceId: second.targetDeviceId,
      messageId: second.eventId,
      messageType: "notificationEvent",
      sessionKeyVersion: second.sessionKeyVersion,
      createdAt: second.createdAt,
      expiresAt: second.expiresAt,
    });
    // Opens under the NEW key…
    expect(() =>
      openCombinedBase64(second.ciphertext, sessionKeyFor(rotated.privateKey, desktopKeyPair.publicKey), aad),
    ).not.toThrow();
    // …and not under the old one.
    expect(() =>
      openCombinedBase64(second.ciphertext, sessionKeyFor(keyPair.privateKey, desktopKeyPair.publicKey), aad),
    ).toThrow();
  });
});

describe("MobileManager lifecycle", () => {
  test("stop() detaches the external-notification listener — no event is sent after stop", async () => {
    const { manager, transport, deviceStore, externalNotificationEvents } = await createFixture();
    await addMobileDevice(deviceStore);

    manager.start();
    manager.stop();
    externalNotificationEvents.emit("event", {
      eventId: "evt-after-stop",
      profileId: "default",
      workspaceId: "ws-1",
      sessionId: null,
      panelId: null,
      kind: "waiting",
      priority: "high",
      title: "x",
      detail: "",
      dedupeKey: "k",
      collapseKey: null,
      createdAt: 1000,
      actions: [],
    } satisfies ExternalNotificationEvent);
    await flush();

    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(0);
  });

  test("calling start() twice does not double-register the external-notification listener", async () => {
    const { manager, deviceStore, externalNotificationEvents, transport } = await createFixture();
    await addMobileDevice(deviceStore, { profileAllowlist: ["default"] });

    manager.start();
    manager.start();
    expect(externalNotificationEvents.listenerCount("event")).toBe(1);

    externalNotificationEvents.emit("event", {
      eventId: "evt-once",
      profileId: "default",
      workspaceId: "ws-1",
      sessionId: null,
      panelId: null,
      kind: "waiting",
      priority: "high",
      title: "x",
      detail: "",
      dedupeKey: "k",
      collapseKey: null,
      createdAt: 1000,
      actions: [],
    } satisfies ExternalNotificationEvent);
    await flush();
    expect(transport.getSentEvents(OWN_DEVICE_ID)).toHaveLength(1);
    manager.stop();
  });
});
