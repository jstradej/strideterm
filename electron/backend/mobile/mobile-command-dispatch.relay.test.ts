import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { createMobileCommandDispatcher } from "./mobile-command-dispatch.js";
import { createMobileIdempotencyStore } from "./mobile-idempotency-store.js";
import { createMobileAuditLogStore } from "./mobile-audit-log-store.js";
import { createMobileWebSessionTicketStore } from "./mobile-web-session-ticket-store.js";
import { createMobileNotificationOriginStore } from "./mobile-notification-origin-store.js";
import {
  deriveRelayE2eKeys,
  exportRawPublicKey,
  generateX25519KeyPair,
  openRelayE2eFrame,
  relayE2eInfo,
  relayE2eSalt,
  sealRelayE2eFrame,
  type RelayE2eDesktopOffer,
  type RelayE2ePhoneAcceptance,
} from "./mobile-crypto.js";
import { createRelayE2eOfferStore } from "./mobile-relay-e2e-offer-store.js";
import { createRelayE2eSessionStore } from "./mobile-relay-e2e-session-store.js";
import { RELAY_MOBILE_SESSION_IDLE_TTL_MS, RELAY_PROTOCOL_VERSION } from "./mobile-relay-protocol.js";
import { RemoteWebSessionTicketSchema, type Command, type MobileDeviceRecord } from "./mobile-schemas.js";
import { createStore } from "../store.js";
import { createCredentialStore } from "../shared/credential-store.js";
import type { AppState } from "../../shared/types/state.js";
import {
  registerMobileCommandDispatchHooks,
  createFixture,
  makeCommand,
  makeDevice,
  MASTER_TOKEN,
  tempDirs,
  openStores,
  createFakeRuntime,
  TICKET_CONTEXT,
} from "../../../test/helpers/mobile-command-dispatch-harness.js";

registerMobileCommandDispatchHooks();

const RELAY_TICKET_CONTEXT = { transport: "relay" as const, origins: ["https://relay.test.invalid"] };

function setRequireE2e(state: AppState, requireE2e: boolean) {
  (state.settings.integrations.mobile.relay as { requireE2e: boolean }).requireE2e = requireE2e;
}

describe("the managed relay as a third transport", () => {
  const RELAY_ORIGIN = "https://relay.test.invalid";
  const READY_RELAY = { enabled: true, state: "ready", relayOrigin: RELAY_ORIGIN };
  const RELAY_TUNNEL_ORIGIN = "https://example.trycloudflare.com"; // matches createFakeRuntime's getPayload()

  test("remote.endpoint.request answers with the relay, and opens no tunnel to do it", async () => {
    const { dispatcher, runtime } = await createFixture({}, READY_RELAY);
    const command = makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ transport: "managedRelay", host: RELAY_ORIGIN, tunnelKind: "managedRelay" });
    // The relay is a different transport with its own approval. Answering it must not start a
    // Cloudflare tunnel the user did not ask for.
    expect(runtime.calls).not.toContain("createCloudflareTunnel");
  });

  test("endpoint response carries only the verified local package descriptor when available", async () => {
    const uiPackage = {
      schemaVersion: 1 as const,
      manifestPath: "/ui-package/manifest-" + "a".repeat(64) + ".json",
      manifestSha256: "a".repeat(64),
    };
    const { dispatcher } = await createFixture({}, READY_RELAY, null, {
      getUiPackageDescriptor: async () => uiPackage,
    });
    const result = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } }),
      makeDevice({ capabilities: ["remote.request"] }),
    );
    expect(result.data).toMatchObject({ transport: "managedRelay", uiPackage });
  });

  test("with no relay, remote.endpoint.request reuses the connected Cloudflare tunnel", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ transport: "cloudflare" });
    expect(runtime.calls).not.toContain("createCloudflareTunnel");
  });

  test("with no live tunnel, remote.endpoint.request reconnects Cloudflare", async () => {
    const { dispatcher, runtime } = await createFixture();
    runtime.setTunnelState("idle");
    const command = makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } });

    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));

    expect(result.status).toBe("succeeded");
    expect(runtime.calls).toContain("createCloudflareTunnel");
  });

  test("a relay that is enabled but not yet attached is not offered", async () => {
    // An enabled flag is not a transport: a ticket for a relay this desktop has not attached to
    // would send the phone to an origin that answers 503.
    const { dispatcher, runtime } = await createFixture(
      {},
      { enabled: true, state: "connecting", relayOrigin: RELAY_ORIGIN },
    );
    const command = makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));

    expect(result.data).toMatchObject({ transport: "cloudflare" });
    expect(runtime.calls).not.toContain("createCloudflareTunnel");
  });

  describe("fixed codes instead of an unusable endpoint", () => {
    const TUNNEL_OFF = {
      settings: {
        remoteAccess: {
          enabled: false,
          host: "0.0.0.0",
          port: 4756,
          token: MASTER_TOKEN,
          customPublicUrl: "",
          cloudflaredPath: "",
          autoTunnel: true,
        },
      } as AppState["settings"],
    };
    const endpointRequest = () => makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } });
    const device = () => makeDevice({ capabilities: ["remote.request"] });

    test("relay enabled but connecting, tunnel not approved → relay-unavailable", async () => {
      const { dispatcher, runtime } = await createFixture(TUNNEL_OFF, {
        enabled: true,
        state: "connecting",
        relayOrigin: RELAY_ORIGIN,
      });
      const result = await dispatcher.dispatch(endpointRequest(), device());
      expect(result).toMatchObject({ status: "failed", errorCode: "relay-unavailable" });
      expect(runtime.calls).not.toContain("createCloudflareTunnel");
    });

    test("relay disabled, tunnel not approved → tunnel-not-approved (unchanged)", async () => {
      const { dispatcher } = await createFixture(TUNNEL_OFF, { enabled: false, state: "off", relayOrigin: "" });
      const result = await dispatcher.dispatch(endpointRequest(), device());
      expect(result).toMatchObject({ status: "failed", errorCode: "tunnel-not-approved" });
    });

    test("relay ready → managedRelay answer (unchanged), even with the tunnel not approved", async () => {
      const { dispatcher } = await createFixture(TUNNEL_OFF, READY_RELAY);
      const result = await dispatcher.dispatch(endpointRequest(), device());
      expect(result.status).toBe("succeeded");
      expect(result.data).toMatchObject({ transport: "managedRelay", host: RELAY_ORIGIN });
    });

    test("tunnel approved but createCloudflareTunnel ends without a publicUrl → tunnel-unavailable, no 0.0.0.0", async () => {
      const { dispatcher, runtime } = await createFixture();
      runtime.setTunnelState("idle");
      runtime.createCloudflareTunnel = async () => {
        runtime.calls.push("createCloudflareTunnel");
        runtime.setTunnelState("error", "");
      };
      const result = await dispatcher.dispatch(endpointRequest(), device());
      expect(result).toMatchObject({ status: "failed", errorCode: "tunnel-unavailable" });
      expect(runtime.calls).toContain("createCloudflareTunnel");
      expect(JSON.stringify(result)).not.toContain("0.0.0.0");
    });

    test("createCloudflareTunnel throws → tunnel-unavailable and the error text never reaches the phone", async () => {
      const { dispatcher, runtime } = await createFixture();
      runtime.setTunnelState("idle");
      runtime.createCloudflareTunnel = async () => {
        throw new Error("spawn cloudflared ENOENT C:\\Users\\someone\\bin\\cloudflared.exe");
      };
      const result = await dispatcher.dispatch(endpointRequest(), device());
      expect(result.errorCode).toBe("tunnel-unavailable");
      expect(result.status).toBe("failed");
      const text = JSON.stringify(result);
      expect(text).not.toContain("ENOENT");
      expect(text).not.toContain("Users");
    });

    test("tunnel connected → cloudflare answer with the tunnel host (unchanged)", async () => {
      const { dispatcher } = await createFixture();
      const result = await dispatcher.dispatch(endpointRequest(), device());
      expect(result.status).toBe("succeeded");
      expect(result.data).toMatchObject({ transport: "cloudflare", host: "example.trycloudflare.com" });
    });
  });

  test("remote.tunnel.reconnect stays relay-unaware: reconnecting the tunnel means the tunnel", async () => {
    const { dispatcher, runtime } = await createFixture({}, READY_RELAY);
    const command = makeCommand({
      type: "remote.tunnel.reconnect",
      payload: { workspaceId: "ws-1", tunnelId: "tunnel-1" },
    });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));

    expect(result.status).toBe("succeeded");
    expect(runtime.calls).toContain("createCloudflareTunnel");
  });

  test("a webSession ticket is issued for the relay origin, without the tunnel gate", async () => {
    const { dispatcher, ticketStore } = await createFixture(
      {
        settings: {
          // Remote access off entirely: the relay's gate is the user's relay setting, not this one.
          remoteAccess: {
            enabled: false,
            host: "0.0.0.0",
            port: 4756,
            token: MASTER_TOKEN,
            customPublicUrl: "",
            cloudflaredPath: "",
          },
        } as AppState["settings"],
      },
      READY_RELAY,
    );
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: RELAY_ORIGIN },
    });
    const result = await dispatcher.dispatch(command, device);

    expect(result.status).toBe("succeeded");
    const data = result.data as {
      ticketId: string;
      ticketSecret: string;
      allowedOrigin: string;
      transport: string;
      requiredCapability: string;
    };
    expect(data.allowedOrigin).toBe(RELAY_ORIGIN);
    // The ticket says which server it is for, and the phone reads the same field.
    expect(data.transport).toBe("relay");
    expect(data.requiredCapability).toBe("remote.webSession");
    // And it is redeemable at the RELAY instance only — the legacy server refuses it, which is the
    // cross-transport case the store's own suite covers in both directions.
    expect(ticketStore.consumeTicket(data.ticketId, data.ticketSecret, RELAY_TICKET_CONTEXT)).toMatchObject({
      allowedOrigin: RELAY_ORIGIN,
      transport: "relay",
    });
  });

  test("which transport a ticket is for is the desktop's answer, never the request's", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY);
    const device = makeDevice({ capabilities: ["remote.webSession"] });

    // A phone that names the tunnel origin while the desktop is on the relay gets nothing: the
    // desktop compares against what it is actually running.
    const namedTunnel = await dispatcher.dispatch(
      makeCommand({
        type: "remote.webSession.issue",
        payload: { workspaceId: "ws-1", allowedOrigin: RELAY_TUNNEL_ORIGIN },
      }),
      device,
    );
    expect(namedTunnel).toMatchObject({ status: "failed", errorCode: "origin-mismatch" });

    // And the mirror image: with no relay, naming a relay origin gets nothing either.
    const { dispatcher: noRelay } = await createFixture();
    const namedRelay = await noRelay.dispatch(
      makeCommand({
        type: "remote.webSession.issue",
        payload: { workspaceId: "ws-1", allowedOrigin: RELAY_ORIGIN },
      }),
      device,
    );
    expect(namedRelay).toMatchObject({ status: "failed", errorCode: "origin-mismatch" });
  });

  test("the ticket carries every field the protocol defines, so the phone can parse it", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY);
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const result = await dispatcher.dispatch(
      makeCommand({
        type: "remote.webSession.issue",
        payload: { workspaceId: "ws-1", allowedOrigin: RELAY_ORIGIN },
      }),
      device,
    );
    const data = result.data as Record<string, unknown>;
    for (const field of [
      "ticketId",
      "ticketSecret",
      "deviceId",
      "pairId",
      "profileId",
      "allowedOrigin",
      "transport",
      "requiredCapability",
      "issuedAt",
      "expiresAt",
    ]) {
      expect(data[field]).toBeDefined();
    }
    // And the field that used to be here is gone rather than additionally present: `capabilities` was
    // a copy of the device's grant list masquerading as a statement about the session.
    expect(data["capabilities"]).toBeUndefined();
  });

  test("the endpoint answer carries every field the protocol defines", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY);
    const result = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: { workspaceId: "ws-1" } }),
      makeDevice({ capabilities: ["remote.request"] }),
    );
    const data = result.data as Record<string, unknown>;
    for (const field of ["host", "tunnelKind", "transport", "issuedAt", "expiresAt"]) {
      expect(data[field]).toBeDefined();
    }
    expect(data.expiresAt as number).toBeGreaterThan(data.issuedAt as number);
  });
});

describe("workspace.status.get carries the name the phone cannot otherwise learn", () => {
  test("answers with the desktop's own display name, not just the id", async () => {
    const { dispatcher } = await createFixture();
    const result = await dispatcher.dispatch(
      makeCommand({ type: "workspace.status.get", payload: { workspaceId: "ws-1" } }),
      makeDevice(),
    );

    expect(result.status).toBe("succeeded");
    // A workspace id is `workspace-<uuid>`, and the name never travels with a notification event —
    // its sealed payload has no field for one and cannot grow one without breaking older clients.
    // This is the only route by which the phone's notification list can say "Fix the parser #3"
    // instead of a database key.
    expect(result.data).toMatchObject({ kind: "task", taskState: "paused", name: "Fix the parser #3" });
  });

  test("says null rather than inventing a name for a workspace that has none", async () => {
    const { dispatcher } = await createFixture();
    const result = await dispatcher.dispatch(
      // `ws-other-profile` carries no `name` — an existing fixture rather than a new one, because
      // adding a workspace under `default` silently changes a profile's workspaceCount in the
      // catalog test two describes up.
      makeCommand({
        type: "workspace.status.get",
        payload: { workspaceId: "ws-other-profile" },
        profileId: "other",
      }),
      makeDevice({ profileAllowlist: ["default", "other"] }),
    );

    expect(result.status).toBe("succeeded");
    // The phone falls back to its own wording for this. An empty string dressed up as a name would
    // render as a blank subtitle, which reads as a bug rather than as an absence.
    expect((result.data as { name: unknown }).name).toBeNull();
  });
});

describe("review.start", () => {
  test("requires the review capability and returns a preparing operation", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({
      type: "review.start",
      commandId: "review-command-1",
      payload: { provider: "github", prKey: "org/repo#42" },
    });
    const denied = await dispatcher.dispatch(command, makeDevice({ capabilities: ["task.control"] }));
    expect(denied).toMatchObject({ status: "failed", errorCode: "missing-capability" });
    const accepted = await dispatcher.dispatch(command, makeDevice({ capabilities: ["review.start"] }));
    expect(accepted).toMatchObject({
      status: "succeeded",
      data: {
        operationId: "op-review-1",
        provider: "github",
        prKey: "org/repo#42",
        state: "preparing",
      },
    });
    expect(runtime.calls).toContain("startPullRequestReview:github:org/repo#42:default");
  });

  test("review.start for GitLab needs the device to have announced review-provider-gitlab-v1", async () => {
    // The dispatcher re-reads the device record before executing, so the feature is set on that record.
    let device = makeDevice({ capabilities: ["review.start"] });
    const { dispatcher, runtime } = await createFixture({}, null, null, { currentDevice: () => device });
    const command = makeCommand({
      type: "review.start",
      commandId: "review-command-gitlab",
      payload: { provider: "gitlab", prKey: "conn:42:7" },
    });
    const old = await dispatcher.dispatch(command, device);
    expect(old).toMatchObject({ status: "failed", errorCode: "review-provider-unsupported", data: null });
    expect(runtime.calls).not.toContain("startPullRequestReview:gitlab:conn:42:7:default");
    device = makeDevice({ capabilities: ["review.start"], notificationFeatures: ["review-provider-gitlab-v1"] });
    // A new command id: a failed command id is replayed from the idempotency store, not re-run.
    const current = await dispatcher.dispatch(
      { ...command, commandId: "review-command-gitlab-2", idempotencyKey: "idem-gitlab-2" },
      device,
    );
    expect(current).toMatchObject({ status: "succeeded", data: { provider: "gitlab", prKey: "conn:42:7" } });
    expect(runtime.calls).toContain("startPullRequestReview:gitlab:conn:42:7:default");
  });

  test("a successful terminal replay is returned as launched", async () => {
    const { dispatcher, runtime } = await createFixture();
    runtime.setReviewOutcome({
      operationId: "op-review-replay",
      kind: "review.start",
      profileId: "default",
      finishedAt: new Date().toISOString(),
      result: { provider: "github", prKey: "org/repo#42", agent: "Claude Code", launched: true },
    });
    const result = await dispatcher.dispatch(
      makeCommand({
        type: "review.start",
        commandId: "review-command-replay-succeeded",
        payload: { provider: "github", prKey: "org/repo#42" },
      }),
      makeDevice({ capabilities: ["review.start"] }),
    );
    expect(result).toMatchObject({
      status: "succeeded",
      data: { state: "launched", outcome: { result: { launched: true } } },
    });
  });

  test("a failed terminal replay is returned as failed, not preparing", async () => {
    const { dispatcher, runtime } = await createFixture();
    runtime.setReviewOutcome({
      operationId: "op-review-replay-failed",
      kind: "review.start",
      profileId: "default",
      finishedAt: new Date().toISOString(),
      error: { code: "agent-unavailable", message: "No review agent is available." },
    });
    const result = await dispatcher.dispatch(
      makeCommand({
        type: "review.start",
        commandId: "review-command-replay-failed",
        payload: { provider: "github", prKey: "org/repo#42" },
      }),
      makeDevice({ capabilities: ["review.start"] }),
    );
    expect(result).toMatchObject({
      status: "succeeded",
      data: { state: "failed", outcome: { error: { code: "agent-unavailable" } } },
    });
  });

  test("does not fall back to a stale device when the authorized record disappears", async () => {
    const { dispatcher, runtime } = await createFixture({}, null, null, { currentDevice: () => null });
    const command = makeCommand({
      type: "review.start",
      commandId: "review-command-revoked",
      payload: { provider: "azure-devops", prKey: "org/project/repo/42" },
    });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["review.start"] }));
    expect(result).toMatchObject({ status: "failed", errorCode: "device-not-active", data: null });
    expect(runtime.calls).not.toContain("startPullRequestReview:azure-devops:org/project/repo/42:default");
  });
});

describe("notification.acknowledge clears the alert it names", () => {
  /**
   * The phone's "Got it" is two halves. The local one (marking the row read) happens on the device
   * and is not this repo's; this suite is the desktop half, which used to be a pure echo — so a
   * reader who acknowledged on the phone came back to a desktop still badging the same event.
   *
   * The command payload is only `{eventId}` and its schema is a mirrored `additionalProperties:
   * false` copy, so the link back to an alert is a recording made when the event was SENT — see
   * mobile-notification-origin-store.ts.
   */
  function ackCommand(eventId: string, overrides: Partial<Command> = {}): Command {
    return makeCommand({ ...overrides, type: "notification.acknowledge", payload: { eventId } });
  }

  test("clears the recorded alert, as engagement rather than a dismissal", async () => {
    const { dispatcher, runtime, notificationOrigins } = await createFixture();
    notificationOrigins.record("evt-1", {
      profileId: "default",
      workspaceId: "ws-1",
      panelId: "panel-a",
      alertId: "alert-panel-a",
      sessionId: "ws-1:panel-a",
    });

    const result = await dispatcher.dispatch(ackCommand("evt-1"), makeDevice());

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ eventId: "evt-1", cleared: true });
    expect(runtime.calls).toContain("clearAlertForSession:ws-1:panel-a:expected=alert-panel-a");
  });

  test("a stale phone acknowledgement reports that the newer alert was left alone", async () => {
    const { dispatcher, runtime, notificationOrigins } = await createFixture();
    notificationOrigins.record("evt-old", {
      profileId: "default",
      workspaceId: "ws-1",
      panelId: "panel-a",
      sessionId: "ws-1:panel-a",
      alertId: "old",
    });
    runtime.clearAlertForSession = vi.fn(() => false);
    const result = await dispatcher.dispatch(ackCommand("evt-old"), makeDevice());
    expect(runtime.clearAlertForSession).toHaveBeenCalledWith("ws-1:panel-a", { expectedAlertId: "old" });
    expect(result.data).toMatchObject({ eventId: "evt-old", cleared: false });
  });

  test("an event with no session falls back to the workspace:panel key", async () => {
    const { dispatcher, runtime, notificationOrigins } = await createFixture();
    notificationOrigins.record("evt-2", {
      profileId: "default",
      workspaceId: "ws-1",
      panelId: "panel-b",
      alertId: "alert-panel-b",
      sessionId: "",
    });

    await dispatcher.dispatch(ackCommand("evt-2"), makeDevice());

    expect(runtime.calls).toContain("clearAlertForSession:ws-1:panel-b:expected=alert-panel-b");
  });

  test("an unknown event id succeeds and clears nothing", async () => {
    // Events that never raised an alert (the PR-review and pipeline forwards) and events older than
    // the store's window both land here. The phone has already done its local half, so refusing the
    // command would turn a handled notification into a visible error for no gain.
    const { dispatcher, runtime } = await createFixture();

    const result = await dispatcher.dispatch(ackCommand("evt-never-seen"), makeDevice());

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ eventId: "evt-never-seen", cleared: false });
    expect(runtime.calls.some((c) => c.startsWith("clearAlertForSession"))).toBe(false);
  });

  test("never clears an alert in a profile the command was not authorised for", async () => {
    // The workspace was moved to another profile while the event sat unread on the phone. The
    // recording still says "default", so trusting it would clear an alert in profile `other`.
    const { dispatcher, runtime, notificationOrigins } = await createFixture();
    notificationOrigins.record("evt-3", {
      profileId: "default",
      workspaceId: "ws-other-profile",
      panelId: "panel-c",
      alertId: "alert-panel-c",
      sessionId: "ws-other-profile:panel-c",
    });

    const result = await dispatcher.dispatch(ackCommand("evt-3"), makeDevice());

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ cleared: false });
    expect(runtime.calls.some((c) => c.startsWith("clearAlertForSession"))).toBe(false);
  });

  test("a replayed acknowledgement does not clear twice", async () => {
    // `notification.acknowledge` is idempotent in COMMAND_POLICY, so a phone that retries after a
    // dropped result must get the recorded answer back rather than a second clear — which would
    // reset the session signal and count as engagement all over again.
    const { dispatcher, runtime, notificationOrigins } = await createFixture();
    notificationOrigins.record("evt-4", {
      profileId: "default",
      workspaceId: "ws-1",
      panelId: "panel-d",
      alertId: "alert-panel-d",
      sessionId: "ws-1:panel-d",
    });

    const first = await dispatcher.dispatch(ackCommand("evt-4"), makeDevice());
    const replay = await dispatcher.dispatch(ackCommand("evt-4", { commandId: "cmd-replay" }), makeDevice());

    expect(first.status).toBe("succeeded");
    expect(replay.status).toBe("succeeded");
    expect(runtime.calls.filter((c) => c.startsWith("clearAlertForSession"))).toHaveLength(1);
  });

  test("a device without the notifications capability cannot clear anything", async () => {
    const { dispatcher, runtime, notificationOrigins } = await createFixture();
    notificationOrigins.record("evt-5", {
      profileId: "default",
      workspaceId: "ws-1",
      panelId: "panel-e",
      alertId: "alert-panel-e",
      sessionId: "ws-1:panel-e",
    });

    const result = await dispatcher.dispatch(ackCommand("evt-5"), makeDevice({ capabilities: ["status.read"] }));

    expect(result.status).toBe("failed");
    expect(runtime.calls.some((c) => c.startsWith("clearAlertForSession"))).toBe(false);
  });
});

describe("relay end-to-end encryption key exchange (plan 2026-09-23)", () => {
  const RELAY_ORIGIN = "https://relay.test.invalid";
  const READY_RELAY = { enabled: true, state: "ready", relayOrigin: RELAY_ORIGIN };

  function makeE2eDeps() {
    const ownPrivateKey = generateX25519KeyPair().privateKey;
    return { ownPrivateKey, offerStore: createRelayE2eOfferStore(), sessionStore: createRelayE2eSessionStore() };
  }

  function makeE2eDevice() {
    const phonePairing = generateX25519KeyPair();
    return {
      device: makeDevice({
        capabilities: ["remote.request", "remote.webSession"],
        publicKey: exportRawPublicKey(phonePairing.publicKey).toString("base64"),
      }),
      phonePairingPrivateKey: phonePairing.privateKey,
    };
  }

  test("remote.endpoint.request offers no e2e block when this build has no e2eOfferStore wired", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY, null);
    const command = makeCommand({ type: "remote.endpoint.request", payload: {} });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));
    expect(result.status).toBe("succeeded");
    expect(result.data).not.toHaveProperty("e2e");
  });

  test("remote.endpoint.request offers a fresh e2e block on every call when wired", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY, makeE2eDeps());
    const command = makeCommand({ type: "remote.endpoint.request", payload: {} });
    const first = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }));
    const second = await dispatcher.dispatch(
      { ...command, commandId: "cmd-2", idempotencyKey: "idem-2" } as Command,
      makeDevice({ capabilities: ["remote.request"] }),
    );
    expect(first.data).toMatchObject({ e2e: { v: 1 } });
    expect(second.data).toMatchObject({ e2e: { v: 1 } });
    const firstE2e = (first.data as { e2e: { keyId: string; desktopEphemeralPub: string } }).e2e;
    const secondE2e = (second.data as { e2e: { keyId: string; desktopEphemeralPub: string } }).e2e;
    expect(firstE2e.keyId).not.toBe(secondE2e.keyId);
    expect(firstE2e.desktopEphemeralPub).not.toBe(secondE2e.desktopEphemeralPub);
  });

  test("compatibility: no e2e offered and none accepted issues today's ticket unchanged", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY, makeE2eDeps());
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { allowedOrigin: RELAY_ORIGIN },
    });
    const result = await dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.webSession"] }));
    expect(result.status).toBe("succeeded");
    expect(result.data).not.toHaveProperty("e2e");
    expect(result.data).toMatchObject({ transport: "relay" });
  });

  test("an e2e acceptance naming an unknown keyId refuses the whole ticket", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY, makeE2eDeps());
    const { device } = makeE2eDevice();
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: {
        allowedOrigin: RELAY_ORIGIN,
        e2e: {
          v: 1,
          keyId: "no-such-offer",
          phoneEphemeralPub: exportRawPublicKey(generateX25519KeyPair().publicKey).toString("base64"),
        },
      },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-key-mismatch" });
  });

  test("an e2e acceptance on a build with no e2eOfferStore wired refuses the ticket rather than silently downgrading", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY, null);
    const { device } = makeE2eDevice();
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: {
        allowedOrigin: RELAY_ORIGIN,
        e2e: {
          v: 1,
          keyId: "kid-1",
          phoneEphemeralPub: exportRawPublicKey(generateX25519KeyPair().publicKey).toString("base64"),
        },
      },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-key-mismatch" });
  });

  test("a malformed phoneEphemeralPub refuses the ticket instead of falling back to plaintext", async () => {
    const e2e = makeE2eDeps();
    const { dispatcher } = await createFixture({}, READY_RELAY, e2e);
    const { device } = makeE2eDevice();
    const endpointResult = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: {} }),
      device,
    );
    const keyId = (endpointResult.data as { e2e: { keyId: string } }).e2e.keyId;
    const command = makeCommand({
      commandId: "cmd-2",
      idempotencyKey: "idem-2",
      type: "remote.webSession.issue",
      payload: { allowedOrigin: RELAY_ORIGIN, e2e: { v: 1, keyId, phoneEphemeralPub: "not-a-valid-key" } },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-key-mismatch" });
  });

  test("a matching e2e acceptance derives directional keys the phone can independently reproduce, stored by deviceId", async () => {
    const e2e = makeE2eDeps();
    const { dispatcher } = await createFixture({}, READY_RELAY, e2e);
    const { device, phonePairingPrivateKey } = makeE2eDevice();

    const endpointResult = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: {} }),
      device,
    );
    expect(endpointResult.status).toBe("succeeded");
    const desktopOffer = (endpointResult.data as { e2e: RelayE2eDesktopOffer }).e2e;

    const phoneEphemeral = generateX25519KeyPair();
    const phoneAcceptance: RelayE2ePhoneAcceptance = {
      v: 1,
      keyId: desktopOffer.keyId,
      phoneEphemeralPub: exportRawPublicKey(phoneEphemeral.publicKey).toString("base64"),
    };
    const issueResult = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-2",
        idempotencyKey: "idem-2",
        type: "remote.webSession.issue",
        payload: { allowedOrigin: RELAY_ORIGIN, e2e: phoneAcceptance },
      }),
      device,
    );
    expect(issueResult.status).toBe("succeeded");
    const ticketId = (issueResult.data as { ticketId: string }).ticketId;

    const storedKeys = e2e.sessionStore.get(device.deviceId);
    expect(storedKeys).not.toBeNull();

    // The phone independently derives the SAME keys from its own key material plus the two public
    // wire values it already has (the desktop's ephemeral pub from the endpoint answer, and its own
    // long-term view of the desktop's pairing public key) — proving the desktop's derivation is
    // something a real phone (with no access to this process's memory) could reproduce, not merely
    // self-consistent with itself.
    const { publicKeyFromRaw, decodeCanonicalPublicKey } = await import("./mobile-crypto.js");
    const { createPublicKey } = await import("node:crypto");
    const desktopPairingPublicKey = createPublicKey(e2e.ownPrivateKey);
    const salt = relayE2eSalt(desktopOffer, phoneAcceptance);
    const info = relayE2eInfo(device.pairId, device.deviceId, ticketId);
    const phoneDerivedKeys = deriveRelayE2eKeys(
      phoneEphemeral.privateKey,
      publicKeyFromRaw(decodeCanonicalPublicKey(desktopOffer.desktopEphemeralPub)),
      phonePairingPrivateKey,
      desktopPairingPublicKey,
      salt,
      info,
    );
    expect(storedKeys?.desktopToPhone.toString("hex")).toBe(phoneDerivedKeys.desktopToPhone.toString("hex"));
    expect(storedKeys?.phoneToDesktop.toString("hex")).toBe(phoneDerivedKeys.phoneToDesktop.toString("hex"));
  });

  test("a second issuance for the same device overwrites its stored session key with a fresh one", async () => {
    const e2e = makeE2eDeps();
    const { dispatcher } = await createFixture({}, READY_RELAY, e2e);
    const { device } = makeE2eDevice();

    async function issueOnce(commandId: string) {
      const endpointResult = await dispatcher.dispatch(
        makeCommand({ commandId, idempotencyKey: `${commandId}-idem`, type: "remote.endpoint.request", payload: {} }),
        device,
      );
      const desktopOffer = (endpointResult.data as { e2e: RelayE2eDesktopOffer }).e2e;
      const phoneEphemeral = generateX25519KeyPair();
      await dispatcher.dispatch(
        makeCommand({
          commandId: `${commandId}-issue`,
          idempotencyKey: `${commandId}-issue-idem`,
          type: "remote.webSession.issue",
          payload: {
            allowedOrigin: RELAY_ORIGIN,
            e2e: {
              v: 1,
              keyId: desktopOffer.keyId,
              phoneEphemeralPub: exportRawPublicKey(phoneEphemeral.publicKey).toString("base64"),
            },
          },
        }),
        device,
      );
    }

    await issueOnce("cmd-a");
    const firstKeys = e2e.sessionStore.get(device.deviceId);
    expect(firstKeys).not.toBeNull();

    await issueOnce("cmd-b");
    const secondKeys = e2e.sessionStore.get(device.deviceId);
    expect(secondKeys).not.toBeNull();
    expect(secondKeys?.desktopToPhone.toString("hex")).not.toBe(firstKeys?.desktopToPhone.toString("hex"));
  });

  test("a session key never reaches the persisted state", async () => {
    const e2e = makeE2eDeps();
    const { dispatcher, state } = await createFixture({}, READY_RELAY, e2e);
    const { device } = makeE2eDevice();
    const endpointResult = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: {} }),
      device,
    );
    const desktopOffer = (endpointResult.data as { e2e: RelayE2eDesktopOffer }).e2e;
    const phoneEphemeral = generateX25519KeyPair();
    const issueResult = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-2",
        idempotencyKey: "idem-2",
        type: "remote.webSession.issue",
        payload: {
          allowedOrigin: RELAY_ORIGIN,
          e2e: {
            v: 1,
            keyId: desktopOffer.keyId,
            phoneEphemeralPub: exportRawPublicKey(phoneEphemeral.publicKey).toString("base64"),
          },
        },
      }),
      device,
    );
    expect(issueResult.status).toBe("succeeded");
    // The state object this dispatcher was given is never mutated by any of this — the session-key
    // store is a wholly separate, desktop-memory-only structure.
    expect(JSON.stringify(state)).not.toContain((issueResult.data as { ticketId: string }).ticketId);
  });

  test("a full e2e session leaves credentials.json and the persisted state file byte-for-byte unchanged (plan P3)", async () => {
    // Unlike the in-memory `state` object above, this wires REAL disk-backed stores — the same
    // ones production uses (../store.js, ../shared/credential-store.js) — so the claim is about
    // actual files on disk, not just an object this test happens to control. A decoy secret is
    // added to the credential store first so the file is non-empty and a would-be leak has
    // somewhere plausible to land.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-mobile-e2e-persistence-"));
    tempDirs.push(dir);

    const statePath = path.join(dir, "state.json");
    const store = await createStore(statePath);
    // Seed the one precondition `remote.endpoint.request` needs (a workspace in the device's
    // profile) BEFORE snapshotting — the snapshot is the state a real session would actually run
    // against, not an empty-store edge case the dispatcher would refuse before touching anything.
    await store.mutate("seed-fixture-workspace", (draft) => {
      draft.workspaces = [
        { id: "ws-1", profileId: "default", kind: "task", name: "Fix the parser", task: { taskId: "task-1" } },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any;
      return draft;
    });
    const stateBefore = await fs.readFile(statePath);

    const credentialsPath = path.join(dir, "credentials.json");
    const credentialStore = await createCredentialStore(credentialsPath);
    await credentialStore.setSecret("ssh:key:decoy", "not-a-real-secret", { forcePlaintext: true });
    const credentialsBefore = await fs.readFile(credentialsPath);

    const idempotencyStore = createMobileIdempotencyStore(path.join(dir, "idempotency.db"));
    const auditLogStore = createMobileAuditLogStore(path.join(dir, "audit.db"));
    openStores.push(idempotencyStore, auditLogStore);
    const runtime = createFakeRuntime();
    const ticketStore = createMobileWebSessionTicketStore();
    const notificationOrigins = createMobileNotificationOriginStore();
    const e2e = makeE2eDeps();
    const dispatcher = createMobileCommandDispatcher({
      getState: () => store.getState(),
      runtime,
      idempotencyStore,
      auditLogStore,
      ticketIssuer: ticketStore,
      notificationOrigins,
      relay: { status: () => READY_RELAY },
      ownPrivateKey: e2e.ownPrivateKey,
      e2eOfferStore: e2e.offerStore,
      e2eSessionStore: e2e.sessionStore,
    });
    const { device } = makeE2eDevice();

    const endpointResult = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: {} }),
      device,
    );
    const desktopOffer = (endpointResult.data as { e2e: RelayE2eDesktopOffer }).e2e;
    const phoneEphemeral = generateX25519KeyPair();
    const issueResult = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-2",
        idempotencyKey: "idem-2",
        type: "remote.webSession.issue",
        payload: {
          allowedOrigin: RELAY_ORIGIN,
          e2e: {
            v: 1,
            keyId: desktopOffer.keyId,
            phoneEphemeralPub: exportRawPublicKey(phoneEphemeral.publicKey).toString("base64"),
          },
        },
      }),
      device,
    );
    expect(issueResult.status).toBe("succeeded");
    const derivedKeys = e2e.sessionStore.get(device.deviceId);
    expect(derivedKeys).not.toBeNull();

    // Actually use the derived keys the way a live relay session would — seal and open a frame —
    // rather than only deriving and discarding them, so "a session" means more than a handshake.
    const aad = Buffer.from(
      JSON.stringify({
        v: RELAY_PROTOCOL_VERSION,
        t: "e2e.data",
        src: "connector",
        dst: "viewer",
        s: "s-1",
        id: "id-1",
        q: 0,
      }),
      "utf8",
    );
    const sealed = sealRelayE2eFrame(Buffer.from("hello from a live session"), derivedKeys!.desktopToPhone, 0n, aad);
    const opened = openRelayE2eFrame(sealed, derivedKeys!.desktopToPhone, aad);
    expect(opened.toString("utf8")).toBe("hello from a live session");

    const stateAfter = await fs.readFile(statePath);
    const credentialsAfter = await fs.readFile(credentialsPath);
    expect(stateAfter.equals(stateBefore)).toBe(true);
    expect(credentialsAfter.equals(credentialsBefore)).toBe(true);

    // Not just "nothing changed yet, by luck": the derived key material itself never appears in
    // either file's bytes, base64-encoded or raw.
    for (const key of [derivedKeys!.desktopToPhone, derivedKeys!.phoneToDesktop]) {
      expect(stateAfter.toString("latin1")).not.toContain(key.toString("base64"));
      expect(credentialsAfter.toString("latin1")).not.toContain(key.toString("base64"));
      expect(stateAfter.includes(key)).toBe(false);
      expect(credentialsAfter.includes(key)).toBe(false);
    }
  });
});

// Security review 3.5. The relay cannot downgrade a session to plaintext (pinned above and in
// relay-e2e-source-shape.test.mts), but a modified phone app can: it simply leaves the `e2e` block out,
// and the desktop used to mint a relay ticket for it anyway and remember nothing.
describe("relay end-to-end encryption is required, not merely offered", () => {
  const RELAY_ORIGIN = "https://relay.test.invalid";
  const TUNNEL_ORIGIN = "https://example.trycloudflare.com"; // createFakeRuntime's getPayload()
  const READY_RELAY = { enabled: true, state: "ready", relayOrigin: RELAY_ORIGIN };

  function makeE2eDeps() {
    const ownPrivateKey = generateX25519KeyPair().privateKey;
    return { ownPrivateKey, offerStore: createRelayE2eOfferStore(), sessionStore: createRelayE2eSessionStore() };
  }

  function makeRealPhoneDevice(overrides: Partial<MobileDeviceRecord> = {}) {
    return makeDevice({
      capabilities: ["remote.request", "remote.webSession"],
      publicKey: exportRawPublicKey(generateX25519KeyPair().publicKey).toString("base64"),
      ...overrides,
    });
  }

  /** A ticket issuer that records what it was asked to mint, so "no ticket" is an observation. */
  function makeSpyIssuer() {
    const issueTicket = vi.fn(() => ({ ticketId: "t-1", secret: "s-1", expiresAt: Date.now() + 60_000 }));
    return { issueTicket };
  }

  const noE2eCommand = () => makeCommand({ type: "remote.webSession.issue", payload: { allowedOrigin: RELAY_ORIGIN } });

  /** The endpoint request (the desktop's offer) and then the ticket request carrying the phone's acceptance. */
  async function issueWithAcceptance(
    dispatcher: ReturnType<typeof createMobileCommandDispatcher>,
    device: MobileDeviceRecord,
    phoneEphemeralPub = exportRawPublicKey(generateX25519KeyPair().publicKey).toString("base64"),
  ) {
    const endpointResult = await dispatcher.dispatch(
      makeCommand({ type: "remote.endpoint.request", payload: {} }),
      device,
    );
    const keyId = (endpointResult.data as { e2e: RelayE2eDesktopOffer }).e2e.keyId;
    return dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-2",
        idempotencyKey: "idem-2",
        type: "remote.webSession.issue",
        payload: { allowedOrigin: RELAY_ORIGIN, e2e: { v: 1, keyId, phoneEphemeralPub } },
      }),
      device,
    );
  }

  test("requireE2e on: a relay ticket request with no e2e block is refused and mints nothing", async () => {
    const ticketIssuer = makeSpyIssuer();
    const markRelayE2eSeen = vi.fn();
    const { dispatcher, state } = await createFixture({}, READY_RELAY, makeE2eDeps(), {
      ticketIssuer,
      markRelayE2eSeen,
    });
    setRequireE2e(state, true);

    const result = await dispatcher.dispatch(noE2eCommand(), makeRealPhoneDevice());

    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-required" });
    expect(ticketIssuer.issueTicket).not.toHaveBeenCalled();
    expect(markRelayE2eSeen).not.toHaveBeenCalled();
  });

  test("a state with no requireE2e setting at all is treated as required", async () => {
    const { dispatcher, state } = await createFixture({}, READY_RELAY, makeE2eDeps());
    delete (state.settings.integrations.mobile.relay as { requireE2e?: boolean }).requireE2e;

    const result = await dispatcher.dispatch(noE2eCommand(), makeRealPhoneDevice());

    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-required" });
  });

  test("requireE2e off, but the device has done e2e before: still refused — the latch holds without the setting", async () => {
    const ticketIssuer = makeSpyIssuer();
    const { dispatcher, state } = await createFixture({}, READY_RELAY, makeE2eDeps(), { ticketIssuer });
    setRequireE2e(state, false);

    const result = await dispatcher.dispatch(noE2eCommand(), makeRealPhoneDevice({ relayE2eSeenAt: 5000 }));

    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-required" });
    expect(ticketIssuer.issueTicket).not.toHaveBeenCalled();
  });

  test("the latch is read from the re-read record, not the one the command was authorised against", async () => {
    const { dispatcher, state } = await createFixture({}, READY_RELAY, makeE2eDeps(), {
      currentDevice: (deviceId) => makeRealPhoneDevice({ deviceId, relayE2eSeenAt: 5000 }),
    });
    setRequireE2e(state, false);

    const result = await dispatcher.dispatch(noE2eCommand(), makeRealPhoneDevice());

    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-required" });
  });

  test("requireE2e off and the device never did e2e: the compatibility path still issues a plain relay ticket", async () => {
    const markRelayE2eSeen = vi.fn();
    const { dispatcher, state } = await createFixture({}, READY_RELAY, makeE2eDeps(), { markRelayE2eSeen });
    setRequireE2e(state, false);

    const result = await dispatcher.dispatch(noE2eCommand(), makeRealPhoneDevice());

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ transport: "relay" });
    expect(result.data).not.toHaveProperty("e2e");
    // Nothing was proven, so nothing is latched.
    expect(markRelayE2eSeen).not.toHaveBeenCalled();
  });

  test("a valid e2e acceptance succeeds with the requirement on, and latches the device", async () => {
    const e2e = makeE2eDeps();
    const markRelayE2eSeen = vi.fn();
    const { dispatcher, state } = await createFixture({}, READY_RELAY, e2e, { markRelayE2eSeen });
    setRequireE2e(state, true);
    const device = makeRealPhoneDevice();

    const result = await issueWithAcceptance(dispatcher, device);

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ transport: "relay" });
    expect(e2e.sessionStore.get(device.deviceId)).not.toBeNull();
    expect(markRelayE2eSeen).toHaveBeenCalledTimes(1);
    expect(markRelayE2eSeen).toHaveBeenCalledWith(device.deviceId);
  });

  test("an acceptance whose key derivation fails does not latch the device", async () => {
    const markRelayE2eSeen = vi.fn();
    const { dispatcher } = await createFixture({}, READY_RELAY, makeE2eDeps(), { markRelayE2eSeen });

    const result = await issueWithAcceptance(dispatcher, makeRealPhoneDevice(), "not-a-valid-key");

    expect(result).toMatchObject({ status: "failed", errorCode: "relay-e2e-key-mismatch" });
    expect(markRelayE2eSeen).not.toHaveBeenCalled();
  });

  test("a failed latch write does not fail an already-encrypted session", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY, makeE2eDeps(), {
      markRelayE2eSeen: () => Promise.reject(new Error("disk full")),
    });

    const result = await issueWithAcceptance(dispatcher, makeRealPhoneDevice());

    expect(result.status).toBe("succeeded");
  });

  test("legacy (tunnel) transport is untouched by the requirement, latched device or not", async () => {
    const markRelayE2eSeen = vi.fn();
    const { dispatcher, state } = await createFixture({}, null, null, { markRelayE2eSeen });
    setRequireE2e(state, true);

    const result = await dispatcher.dispatch(
      makeCommand({ type: "remote.webSession.issue", payload: { allowedOrigin: TUNNEL_ORIGIN } }),
      makeRealPhoneDevice({ relayE2eSeenAt: 5000 }),
    );

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ transport: "legacy" });
    expect(markRelayE2eSeen).not.toHaveBeenCalled();
  });
});

// ADR 0041. The ticket tells the phone the idle TTL its session WILL have, so the phone can tell a
// session that has certainly idle-expired from one worth resuming. The value is the control plane's
// policy for a relay ticket, bound at issuance, and the desktop's own fallback otherwise.
describe("remote.webSession.issue binds and reports the session idle TTL", () => {
  const RELAY_ORIGIN = "https://relay.test.invalid";
  const TUNNEL_ORIGIN = "https://example.trycloudflare.com"; // matches createFakeRuntime's getPayload()
  const READY_RELAY = { enabled: true, state: "ready", relayOrigin: RELAY_ORIGIN };
  const NINETY_MINUTES = 90 * 60_000;
  const FOUR_HOURS = 4 * 60 * 60_000;

  /** A dispatcher whose relay reports [policy] through `mobileSessionIdleTtlMs` (a getter, read per call). */
  async function relayWithPolicy(policy: () => number | null, relay = READY_RELAY) {
    return createFixture({}, null, null, {
      relay: { status: () => relay, mobileSessionIdleTtlMs: policy },
    });
  }

  function issue(allowedOrigin: string, n = 1) {
    return makeCommand({
      type: "remote.webSession.issue",
      commandId: `cmd-idle-${n}`,
      idempotencyKey: `idem-idle-${n}`,
      payload: { workspaceId: "ws-1", allowedOrigin },
    });
  }

  const device = () => makeDevice({ capabilities: ["remote.webSession"] });

  test("a relay ticket carries the policy, and the record the server redeems carries the same value", async () => {
    const { dispatcher, ticketStore } = await relayWithPolicy(() => NINETY_MINUTES);
    const result = await dispatcher.dispatch(issue(RELAY_ORIGIN), device());

    expect(result.status).toBe("succeeded");
    const data = result.data as { ticketId: string; ticketSecret: string; sessionIdleTtlMs: number };
    expect(data.sessionIdleTtlMs).toBe(NINETY_MINUTES);
    const record = ticketStore.consumeTicket(data.ticketId, data.ticketSecret, RELAY_TICKET_CONTEXT);
    expect(record?.sessionIdleTtlMs).toBe(NINETY_MINUTES);
  });

  test("with no policy, a relay ticket reports the desktop's fallback and binds nothing", async () => {
    const { dispatcher, ticketStore } = await relayWithPolicy(() => null);
    const result = await dispatcher.dispatch(issue(RELAY_ORIGIN), device());

    const data = result.data as { ticketId: string; ticketSecret: string; sessionIdleTtlMs: number };
    expect(data.sessionIdleTtlMs).toBe(RELAY_MOBILE_SESSION_IDLE_TTL_MS);
    expect(data.sessionIdleTtlMs).toBe(1_800_000);
    const record = ticketStore.consumeTicket(data.ticketId, data.ticketSecret, RELAY_TICKET_CONTEXT);
    expect(record).not.toBeNull();
    expect(record).not.toHaveProperty("sessionIdleTtlMs");
  });

  test("a relay that cannot state a policy at all (an older wiring) is the same as no policy", async () => {
    const { dispatcher } = await createFixture({}, READY_RELAY);
    const result = await dispatcher.dispatch(issue(RELAY_ORIGIN), device());
    expect(result.data).toMatchObject({ transport: "relay", sessionIdleTtlMs: RELAY_MOBILE_SESSION_IDLE_TTL_MS });
  });

  test("a LEGACY ticket ignores the policy: a cookie alone opens that session, so it keeps the fallback", async () => {
    // The relay is not attached, so the dispatcher falls back to the tunnel even though a policy exists.
    const { dispatcher, ticketStore } = await relayWithPolicy(() => NINETY_MINUTES, {
      enabled: true,
      state: "connecting",
      relayOrigin: RELAY_ORIGIN,
    });
    const result = await dispatcher.dispatch(issue(TUNNEL_ORIGIN), device());

    expect(result.status).toBe("succeeded");
    const data = result.data as {
      ticketId: string;
      ticketSecret: string;
      transport: string;
      sessionIdleTtlMs: number;
    };
    expect(data.transport).toBe("legacy");
    expect(data.sessionIdleTtlMs).toBe(RELAY_MOBILE_SESSION_IDLE_TTL_MS);
    expect(ticketStore.consumeTicket(data.ticketId, data.ticketSecret, TICKET_CONTEXT)).not.toHaveProperty(
      "sessionIdleTtlMs",
    );
  });

  test("the value is read at mint time and bound per ticket: a later policy change leaves an issued ticket alone", async () => {
    let policy: number | null = NINETY_MINUTES;
    const { dispatcher, ticketStore } = await relayWithPolicy(() => policy);

    const first = (await dispatcher.dispatch(issue(RELAY_ORIGIN, 1), device())).data as {
      ticketId: string;
      ticketSecret: string;
      sessionIdleTtlMs: number;
    };
    policy = FOUR_HOURS;
    const second = (await dispatcher.dispatch(issue(RELAY_ORIGIN, 2), device())).data as {
      ticketId: string;
      ticketSecret: string;
      sessionIdleTtlMs: number;
    };

    expect(first.sessionIdleTtlMs).toBe(NINETY_MINUTES);
    expect(second.sessionIdleTtlMs).toBe(FOUR_HOURS);
    expect(ticketStore.consumeTicket(first.ticketId, first.ticketSecret, RELAY_TICKET_CONTEXT)?.sessionIdleTtlMs).toBe(
      NINETY_MINUTES,
    );
  });

  test("the result is a valid protocol ticket, so the phone's generated parser reads the new field", async () => {
    const { dispatcher } = await relayWithPolicy(() => NINETY_MINUTES);
    const result = await dispatcher.dispatch(issue(RELAY_ORIGIN), device());
    const parsed = RemoteWebSessionTicketSchema.safeParse(result.data);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.sessionIdleTtlMs).toBe(NINETY_MINUTES);
  });
});
