import type { MobileSessionInfo } from "../../shared/panel-presentation.js";
import { createHash } from "node:crypto";
import type { MobileDeviceRecord } from "../../shared/types/state.js";
import type { ExternalNotificationEvent } from "../../shared/types/notifications.js";
import { sealToCombinedBase64 } from "./mobile-crypto.js";
import { isDeviceUsable } from "./mobile-device-store.js";
import type {
  MobileAttention,
  MobileContinuityActivity,
  MobileFirebaseTransport,
} from "./mobile-firebase-transport.js";

export const DESKTOP_ACTIVITY_TTL_MS = 120_000;
export const PEER_DESKTOP_ACTIVITY_PATH = "/api/desktop-activity";

/** A peer can only contribute to an installation approved on both desktops. */
export function continuityPhoneIdentity(device: MobileDeviceRecord): string {
  return createHash("sha256")
    .update(JSON.stringify([device.uid, device.publicKey]))
    .digest("base64url");
}
const PREFS_REFRESH_MS = 5 * 60_000;
const NOT_YET_ADVERTISED_REFRESH_MS = 60_000;
const PREFS_EVENT_WAIT_MS = 150;
const MAX_TRACKED_ALERTS = 1_000;

export function canShareDesktopTarget(device: MobileDeviceRecord): boolean {
  return device.capabilities.includes("remote.request") && device.capabilities.includes("remote.webSession");
}

export function canShareDesktopActivity(device: MobileDeviceRecord): boolean {
  return (
    isDeviceUsable(device) &&
    (device.platform === "android" || device.platform === "ios") &&
    !device.remoteUiPaused &&
    (device.capabilities.includes("notifications") || canShareDesktopTarget(device))
  );
}
const MISSING_PREFS_REFRESH_MS = 15 * 60_000;

export interface DesktopActivityTarget {
  profileId: string;
  workspaceId: string;
  panelId?: string;
  sessionInfo?: MobileSessionInfo;
}
interface DesktopActivity {
  target: DesktopActivityTarget;
  at: number;
  locked: boolean;
  phones?: ReadonlySet<string>;
}

interface Resolution {
  eventId: string;
  profileId: string;
  expiresAt: number;
  devices: Set<string>;
  at?: number;
}

function isQuestionKind(kind: string): boolean {
  return ["question", "waiting", "user-action-required"].includes(kind);
}

function sameTarget(left: DesktopActivityTarget, right: DesktopActivityTarget): boolean {
  return left.profileId === right.profileId && left.workspaceId === right.workspaceId && left.panelId === right.panelId;
}

export function classifyMobileAttention(event: ExternalNotificationEvent, isTest: boolean): MobileAttention {
  if (isTest || event.kind === "test" || event.timeCritical) return "urgent";
  if (["question", "waiting", "user-action-required"].includes(event.kind))
    return event.alertId ? "question" : "urgent";
  if (["completed", "done", "error", "failed", "subagent_done", "pipeline"].includes(event.kind)) return "result";
  if (event.priority === "high") return "urgent";
  return "activity";
}

interface ContinuityDependencies {
  transport: MobileFirebaseTransport;
  pairId: () => string;
  devices: () => MobileDeviceRecord[];
  sessionKeyFor: (device: MobileDeviceRecord) => Buffer;
  now: () => number;
}

export class MobileContinuity {
  private activities = new Map<string, DesktopActivity>();
  private published = new Map<string, { sample: DesktopActivity; wire: MobileContinuityActivity }>();
  private prefs = new Map<string, { enabled: boolean; expiresAt: number }>();
  private readingPrefs = new Map<string, Promise<void>>();
  private resolutions = new Map<string, Resolution>();
  private writes = new Map<Resolution, Set<string>>();
  private publishing: Promise<boolean> | undefined;
  private publishRequested = false;

  constructor(private readonly deps: ContinuityDependencies) {}

  recordInput(
    source: string,
    target: DesktopActivityTarget,
    at = this.deps.now(),
    phones?: ReadonlySet<string>,
  ): boolean {
    const current = this.activities.get(source);
    const now = this.deps.now();
    if (!Number.isSafeInteger(at) || at > now || now - at >= DESKTOP_ACTIVITY_TTL_MS || (current && at < current.at))
      return false;
    const immediate =
      !current || current.locked || at - current.at >= DESKTOP_ACTIVITY_TTL_MS || !sameTarget(current.target, target);
    for (const [id, sample] of this.activities) {
      if (now - sample.at >= DESKTOP_ACTIVITY_TTL_MS) this.activities.delete(id);
    }
    this.activities.set(source, { target, at, locked: false, phones });
    return immediate;
  }

  lock(source: string): boolean {
    const sample = this.activities.get(source);
    if (!sample || sample.locked) return false;
    this.activities.set(source, { ...sample, locked: true });
    return true;
  }

  dropDevice(deviceId: string): void {
    for (const key of this.prefs.keys()) if (key.startsWith(`${deviceId}:`)) this.prefs.delete(key);
    for (const key of this.readingPrefs.keys()) if (key.startsWith(`${deviceId}:`)) this.readingPrefs.delete(key);
    for (const key of this.published.keys()) if (key.startsWith(`${deviceId}:`)) this.published.delete(key);
    for (const resolution of this.resolutions.values()) resolution.devices.delete(deviceId);
  }

  reset(): void {
    this.activities.clear();
    this.prefs.clear();
    this.published.clear();
    this.readingPrefs.clear();
    this.resolutions.clear();
  }

  private key(device: MobileDeviceRecord): string {
    return `${device.deviceId}:${device.sessionKeyVersion}`;
  }

  private eligible(device: MobileDeviceRecord, profileId: string): boolean {
    return (
      canShareDesktopActivity(device) &&
      device.pairId === this.deps.pairId() &&
      device.profileAllowlist.includes(profileId)
    );
  }

  private refreshPrefs(device: MobileDeviceRecord): Promise<void> {
    const read = this.deps.transport.getContinuityPrefs;
    if (!read) return Promise.resolve();
    const key = this.key(device);
    if ((this.prefs.get(key)?.expiresAt ?? 0) > this.deps.now()) return Promise.resolve();
    const pending = this.readingPrefs.get(key);
    if (pending) return pending;
    const pairId = this.deps.pairId();
    const operation = read
      .call(this.deps.transport, pairId, device.deviceId)
      .then(
        (value) => {
          if (this.readingPrefs.get(key) !== operation) return;
          const enabled =
            typeof value === "object" &&
            value !== null &&
            "v" in value &&
            value.v === 1 &&
            "mute" in value &&
            typeof value.mute === "boolean";
          this.prefs.set(key, {
            enabled,
            expiresAt: this.deps.now() + (enabled ? PREFS_REFRESH_MS : NOT_YET_ADVERTISED_REFRESH_MS),
          });
        },
        () => {
          if (this.readingPrefs.get(key) === operation) {
            this.prefs.set(key, { enabled: false, expiresAt: this.deps.now() + MISSING_PREFS_REFRESH_MS });
          }
        },
      )
      .finally(() => {
        if (this.readingPrefs.get(key) === operation) this.readingPrefs.delete(key);
      });
    this.readingPrefs.set(key, operation);
    return operation;
  }

  primePrefs(): void {
    for (const device of this.deps.devices()) {
      if (device.profileAllowlist.length && canShareDesktopActivity(device)) void this.refreshPrefs(device);
    }
  }

  isAdvertised(device: MobileDeviceRecord): boolean {
    const cached = this.prefs.get(this.key(device));
    return !!cached?.enabled && cached.expiresAt > this.deps.now();
  }

  async supportsAttention(device: MobileDeviceRecord, profileId: string, urgent: boolean): Promise<boolean> {
    if (!device.capabilities.includes("notifications") || !this.eligible(device, profileId)) return false;
    const key = this.key(device);
    const probe = this.refreshPrefs(device);
    const cached = this.prefs.get(key);
    if (cached && cached.expiresAt > this.deps.now()) return cached.enabled;
    if (urgent || !this.deps.transport.getContinuityPrefs) return false;

    // A cold preference probe gets a short head start. Ordinary delivery remains available
    // when the database is slow or the deployment/phone predates continuity.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        probe,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, PREFS_EVENT_WAIT_MS);
          timeout.unref?.();
        }),
      ]);
      return this.isAdvertised(device);
    } finally {
      clearTimeout(timeout);
    }
  }

  publish(refreshPresence = false): Promise<boolean> {
    if (this.publishing) {
      this.publishRequested = true;
      // The heartbeat must always write online, even if an activity-only request owns this slot.
      return Promise.resolve(false);
    }
    const publishing = this.publishOnce(refreshPresence).finally(() => {
      this.publishing = undefined;
      if (this.publishRequested) {
        this.publishRequested = false;
        void this.publish().catch(() => undefined);
      }
    });
    this.publishing = publishing;
    return publishing;
  }

  private async publishOnce(refreshPresence: boolean): Promise<boolean> {
    const update = this.deps.transport.updateContinuity;
    if (!update || !this.activities.size) return false;
    const pairId = this.deps.pairId();
    const sampleFor = (device: MobileDeviceRecord): DesktopActivity | undefined => {
      let latest: DesktopActivity | undefined;
      const now = this.deps.now();
      for (const activity of this.activities.values()) {
        if (now - activity.at >= DESKTOP_ACTIVITY_TTL_MS || !this.eligible(device, activity.target.profileId)) continue;
        if (activity.phones && !activity.phones.has(continuityPhoneIdentity(device))) continue;
        if (!latest || activity.at > latest.at || (activity.at === latest.at && activity.locked)) latest = activity;
      }
      return latest;
    };
    const probes = Promise.all(
      this.deps
        .devices()
        .filter(sampleFor)
        .map((device) => this.refreshPrefs(device)),
    );
    if (!refreshPresence) await probes;
    if (pairId !== this.deps.pairId()) return false;

    const updates: Record<string, MobileContinuityActivity> = {};
    const sent = new Map<string, { sample: DesktopActivity; wire: MobileContinuityActivity }>();
    for (const device of this.deps.devices()) {
      const key = this.key(device);
      const old = this.published.get(key);
      const activity = sampleFor(device);
      const oldIsNewer = old && (!activity || old.sample.at > activity.at);
      const sample = oldIsNewer ? { ...old.sample, locked: true } : activity;
      if (!sample || !this.eligible(device, sample.target.profileId) || !this.prefs.get(key)?.enabled) continue;
      if (this.deps.now() - sample.at >= DESKTOP_ACTIVITY_TTL_MS) continue;
      if (old?.sample === sample || (old?.sample.locked && oldIsNewer)) continue;
      const reuse = old && old.sample.at === sample.at && sameTarget(old.sample.target, sample.target);
      const at = reuse ? old.wire.at : Math.round(sample.at + (this.deps.transport.cachedServerClockOffset?.() ?? 0));
      const lockPrevious =
        old &&
        at <= old.wire.at &&
        sample.locked &&
        !old.wire.locked &&
        this.eligible(device, old.sample.target.profileId);
      if (old && at <= old.wire.at && !lockPrevious) continue;
      // A lock on the same input preserves the authenticated timestamp and ciphertext.
      const wire = {
        at: lockPrevious ? old.wire.at : at,
        locked: sample.locked,
        hint: lockPrevious
          ? old.wire.hint
          : sealToCombinedBase64(
              Buffer.from(JSON.stringify(canShareDesktopTarget(device) ? sample.target : {})),
              this.deps.sessionKeyFor(device),
              Buffer.from(JSON.stringify(["continuity-v1", pairId, device.deviceId, device.sessionKeyVersion, at])),
            ),
      };
      updates[device.deviceId] = wire;
      sent.set(key, { sample: lockPrevious ? { ...old.sample, locked: true } : sample, wire });
    }
    if (!sent.size) return false;
    await update.call(this.deps.transport, pairId, updates, refreshPresence);
    if (pairId === this.deps.pairId()) {
      for (const [key, entry] of sent) this.published.set(key, entry);
    }
    return refreshPresence;
  }

  track(event: ExternalNotificationEvent, expiresAt: number): void {
    if (
      !event.alertId ||
      event.passiveTerminalWait ||
      !isQuestionKind(event.kind) ||
      !this.deps.transport.resolveContinuityEvent
    )
      return;
    if (!this.resolutions.has(event.alertId)) {
      if (this.resolutions.size >= MAX_TRACKED_ALERTS) {
        const oldest = this.resolutions.keys().next().value;
        if (oldest !== undefined) this.resolutions.delete(oldest);
      }
      this.resolutions.set(event.alertId, {
        eventId: event.eventId,
        profileId: event.profileId,
        expiresAt,
        devices: new Set(),
      });
    }
  }

  enqueueSucceeded(alertId: string, eventId: string, deviceId: string): void {
    const resolution = this.resolutions.get(alertId);
    if (resolution?.eventId !== eventId) return;
    resolution.devices.add(deviceId);
    if (resolution.at) void this.flushResolutions();
  }

  resolve(alertId: string): void {
    const resolution = this.resolutions.get(alertId);
    if (!resolution || resolution.at) return;
    resolution.at = Math.round(this.deps.now() + (this.deps.transport.cachedServerClockOffset?.() ?? 0));
    void this.flushResolutions();
  }

  async flushResolutions(): Promise<void> {
    const write = this.deps.transport.resolveContinuityEvent;
    if (!write) return;
    const pairId = this.deps.pairId();
    const devices = this.deps.devices();
    const now = this.deps.now();
    const pending: Promise<void>[] = [];
    for (const [alertId, resolution] of this.resolutions) {
      if (resolution.expiresAt <= now) {
        this.resolutions.delete(alertId);
        continue;
      }
      const at = resolution.at;
      if (!at) continue;
      const inFlight = this.writes.get(resolution) ?? new Set<string>();
      this.writes.set(resolution, inFlight);
      for (const deviceId of resolution.devices) {
        const device = devices.find((candidate) => candidate.deviceId === deviceId);
        if (!device || !this.eligible(device, resolution.profileId) || inFlight.has(deviceId)) continue;
        inFlight.add(deviceId);
        pending.push(
          write
            .call(this.deps.transport, pairId, deviceId, resolution.eventId, at)
            .then(
              () => {
                resolution.devices.delete(deviceId);
              },
              () => {
                /* Retry with the presence heartbeat until expiry. */
              },
            )
            .finally(() => {
              inFlight.delete(deviceId);
              if (!inFlight.size) this.writes.delete(resolution);
            }),
        );
      }
      if (!inFlight.size) this.writes.delete(resolution);
    }
    await Promise.all(pending);
  }
}
