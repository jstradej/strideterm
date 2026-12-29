import { mobileSessionInfo } from "../../shared/panel-presentation.js";
import type { WorkspaceState, PanelState } from "../../shared/types/state.js";
import { describe, expect, test, vi } from "vitest";
import { classifyMobileAttention, continuityPhoneIdentity, MobileContinuity } from "./mobile-continuity.js";
import { openCombinedBase64 } from "./mobile-crypto.js";
import { createInMemoryMobileFirebaseTransport } from "./mobile-firebase-transport.js";
import type { MobileContinuityActivity } from "./mobile-firebase-transport.js";
import { makeLocalDevice } from "./mobile-test-fixtures.js";
import { buildExternalNotificationEvent } from "../notifications/external-notification-event.js";

const PAIR_ID = "desktop-1";
const NOW = 1_755_302_400_000;
const KEY = Buffer.alloc(32, 9);
const TARGET = { profileId: "work", workspaceId: "ws-1", panelId: "panel-1" };
const event = buildExternalNotificationEvent({
  eventId: "event-id",
  alertId: "alert-id",
  kind: "question",
  urgency: "urgent",
  title: "Need input",
  createdAt: NOW,
  ...TARGET,
});

function setup() {
  let now = NOW;
  const phone = makeLocalDevice({
    profileAllowlist: ["work"],
    capabilities: ["notifications", "remote.request", "remote.webSession"],
  });
  const devices = [phone];
  const transport = {
    ...createInMemoryMobileFirebaseTransport(),
    cachedServerClockOffset: () => 400,
    getContinuityPrefs: vi.fn(async (_pairId: string, _deviceId: string): Promise<unknown> => ({ v: 1, mute: true })),
    updateContinuity: vi.fn(
      async (_pairId: string, _activities: Record<string, MobileContinuityActivity>, _refreshPresence?: boolean) => {},
    ),
    resolveContinuityEvent: vi.fn(async (_pairId: string, _deviceId: string, _eventId: string, _at: number) => {}),
  };
  const continuity = new MobileContinuity({
    transport,
    pairId: () => PAIR_ID,
    devices: () => devices,
    sessionKeyFor: () => KEY,
    now: () => now,
  });
  return {
    continuity,
    transport,
    phone,
    devices,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function decrypt(sample: MobileContinuityActivity, deviceId: string) {
  const aad = Buffer.from(JSON.stringify(["continuity-v1", PAIR_ID, deviceId, 1, sample.at]));
  return JSON.parse(openCombinedBase64(sample.hint, KEY, aad).toString());
}

describe("desktop continuity", () => {
  test("a return hint shares only the role and known provider of a custom-named panel", async () => {
    const { continuity, transport, phone } = setup();
    const workspace = {
      kind: "task",
      task: { workerPanelId: "panel-1", workerProviderConfig: { providerId: "claude" } },
    } as WorkspaceState;
    const panel = { id: "panel-1", title: "Private project", command: "claude --model private" } as PanelState;
    const sessionInfo = mobileSessionInfo(workspace, panel);
    expect(continuity.recordInput("local", { ...TARGET, sessionInfo })).toBe(true);
    await continuity.publish();
    const activities = transport.updateContinuity.mock.calls[0]![1];
    expect(decrypt(activities[phone.deviceId]!, phone.deviceId)).toEqual({
      ...TARGET,
      sessionInfo: { kind: "worker", provider: "claude" },
    });
    expect(mobileSessionInfo({ kind: "automation" } as WorkspaceState, panel)).toEqual({
      kind: "automation",
      provider: "claude",
    });
    expect(mobileSessionInfo({} as WorkspaceState, { ...panel, launch: { kind: "ssh" } } as PanelState)).toEqual({
      kind: "ssh",
      provider: "claude",
    });
    expect(mobileSessionInfo({} as WorkspaceState, { id: "p" } as PanelState, { topicAgent: "custom" })).toEqual({
      kind: "terminal",
    });
  });

  test("publishes real input time, merges repeated input into presence, and reuses the hint at lock", async () => {
    const { continuity, transport, phone, advance } = setup();
    expect(continuity.recordInput("local", TARGET)).toBe(true);
    await continuity.publish();
    const [pairId, activities, presence] = transport.updateContinuity.mock.calls[0]!;
    expect(pairId).toBe(PAIR_ID);
    expect(presence).toBe(false);
    const first = activities[phone.deviceId]!;
    expect(first).toMatchObject({ at: NOW + 400, locked: false });
    expect(decrypt(first, phone.deviceId)).toEqual(TARGET);

    advance(20_000);
    expect(continuity.recordInput("local", { ...TARGET })).toBe(false);
    advance(40_000);
    expect(await continuity.publish(true)).toBe(true);
    const second = transport.updateContinuity.mock.calls[1]![1][phone.deviceId]!;
    expect(second.at).toBe(NOW + 20_400);
    expect(transport.updateContinuity.mock.calls[1]![2]).toBe(true);
    expect(continuity.lock("local")).toBe(true);
    await continuity.publish();
    expect(transport.updateContinuity.mock.calls[2]![1][phone.deviceId]).toEqual({ ...second, locked: true });

    advance(121_000);
    expect(await continuity.publish(true)).toBe(false);
    expect(transport.updateContinuity).toHaveBeenCalledTimes(3);
    expect(continuity.recordInput("local", TARGET)).toBe(true);
  });

  test("filters peer recipients, out-of-scope phones, paused phones and old preferences", async () => {
    const { continuity, transport, phone, devices } = setup();
    devices.push(
      makeLocalDevice({ ...phone, deviceId: "other", publicKey: "other" }),
      makeLocalDevice({ ...phone, deviceId: "paused", remoteUiPaused: true }),
      makeLocalDevice({ ...phone, deviceId: "space", profileAllowlist: ["home"] }),
      makeLocalDevice({ ...phone, deviceId: "old" }),
      makeLocalDevice({ ...phone, deviceId: "notifications", capabilities: ["notifications"] }),
    );
    transport.getContinuityPrefs.mockImplementation(async (_pairId, deviceId) =>
      deviceId === "old" ? null : { v: 1, mute: false },
    );
    continuity.recordInput("peer", TARGET, NOW, new Set([continuityPhoneIdentity(phone)]));
    await continuity.publish();
    const activities = transport.updateContinuity.mock.calls[0]![1];
    expect(Object.keys(activities)).toEqual([phone.deviceId, "notifications"]);
    expect(decrypt(activities.notifications!, "notifications")).toEqual({});
    expect(transport.getContinuityPrefs.mock.calls.map((call) => call[1])).toEqual([
      phone.deviceId,
      "old",
      "notifications",
    ]);
  });

  test("retries a source resolution that raced with admission without resolving a replacement alert", async () => {
    const { continuity, transport, phone, advance } = setup();
    transport.resolveContinuityEvent.mockRejectedValueOnce(new Error("offline"));
    continuity.track(event, NOW + 1_000);
    advance(150);
    continuity.resolve("alert-id");
    continuity.enqueueSucceeded("alert-id", "replacement", phone.deviceId);
    expect(transport.resolveContinuityEvent).not.toHaveBeenCalled();
    continuity.enqueueSucceeded("alert-id", event.eventId, phone.deviceId);
    await vi.waitFor(() => expect(transport.resolveContinuityEvent).toHaveBeenCalledTimes(1));
    await continuity.flushResolutions();
    await continuity.flushResolutions();
    expect(transport.resolveContinuityEvent).toHaveBeenCalledTimes(2);
    expect(transport.resolveContinuityEvent).toHaveBeenLastCalledWith(
      PAIR_ID,
      phone.deviceId,
      event.eventId,
      NOW + 550,
    );
  });

  test("a completion fading from the desktop does not resolve its mobile review item", async () => {
    const { continuity, transport, phone } = setup();
    continuity.track({ ...event, kind: "completed" }, NOW + 1_000);
    continuity.enqueueSucceeded("alert-id", event.eventId, phone.deviceId);
    continuity.resolve("alert-id");
    await continuity.flushResolutions();
    expect(transport.resolveContinuityEvent).not.toHaveBeenCalled();
  });

  test("questions keep their own class while deadline alerts and manual tests bypass quiet mode", () => {
    expect(classifyMobileAttention(event, false)).toBe("question");
    expect(classifyMobileAttention({ ...event, alertId: undefined }, false)).toBe("urgent");
    expect(classifyMobileAttention({ ...event, timeCritical: true }, false)).toBe("urgent");
    expect(classifyMobileAttention(event, true)).toBe("urgent");
    expect(classifyMobileAttention({ ...event, kind: "completed" }, false)).toBe("result");
  });
});
