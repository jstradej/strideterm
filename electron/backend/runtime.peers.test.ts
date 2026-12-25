import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { execFileText } from "./process-utils.js";
import { peerWindowClientId } from "./runtime-peers.js";
import { readFileSync } from "node:fs";
import { sanitizeSettingsFromRemote } from "./remote-server.js";
import { normalizeCwd } from "./notify-url-registry.js";
import { type LogCall, logCallCapture } from "../../test/helpers/runtime-mocks.js";
import {
  registerRuntimeCleanup,
  ENCRYPTING_SAFE_STORAGE,
  createFixture,
  fixtures,
  makeProfileSwitchState,
  tempPaths,
} from "../../test/helpers/runtime-harness.js";
import { readSourceFamily } from "../../test/helpers/source-family.js";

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
  describe("attaching profiles between desktops (host side)", () => {
    const encrypted = () => ({ dependencies: { safeStorage: ENCRYPTING_SAFE_STORAGE } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: shared runtime test fixture
    const collect = (fixture: { runtime: any }, channel: string) => {
      const seen: unknown[] = [];
      fixture.runtime.on(channel, (payload: unknown) => seen.push(payload));
      return seen;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: shared runtime test fixture
    async function pendingPairing(fixture: { runtime: any }) {
      const { randomBytes } = await import("node:crypto");
      const { exportRawPublicKey, generateX25519KeyPair } = await import("./mobile/mobile-crypto.js");
      const { computePeerCommitment } = await import("./peers/peer-crypto.js");
      const publicKey = exportRawPublicKey(generateX25519KeyPair().publicKey).toString("base64");
      const nonce = randomBytes(32).toString("base64");
      const deviceId = "device-0001";
      const begun = await fixture.runtime.peerHost.beginPairing(
        {
          protocolVersion: 1,
          deviceId,
          name: "Laptop",
          platform: "win32",
          appVersion: "1.0.0",
          commitment: computePeerCommitment({ deviceId, publicKey, nonce }),
        },
        "192.168.1.9",
      );
      fixture.runtime.peerHost.revealPairing({ pairingId: begun.pairingId, publicKey, nonce });
      return { begun, publicKey, nonce };
    }

    test("setPeerHosting enables and disables, emits once per change and is a no-op when nothing changes", async () => {
      const fixture = await createFixture(encrypted());
      fixtures.push(fixture);
      const changes = collect(fixture, "peers:hosting-changed");

      await fixture.runtime.setPeerHosting({ enabled: false, port: 43124 });
      expect(changes).toEqual([]);

      const on = await fixture.runtime.setPeerHosting({ enabled: true, port: 43124 });
      expect(on.hosting).toEqual({ enabled: true, port: 43124 });
      expect(on.instanceId).not.toBe("");
      expect(fixture.store.getState().settings.integrations.peers.hosting.enabled).toBe(true);
      expect(changes).toHaveLength(1);

      await fixture.runtime.setPeerHosting({ enabled: true, port: 43124 });
      expect(changes).toHaveLength(1);

      const moved = await fixture.runtime.setPeerHosting({ enabled: true, port: 43999 });
      expect(moved.hosting.port).toBe(43999);
      expect(changes).toHaveLength(2);

      const off = await fixture.runtime.setPeerHosting({ enabled: false, port: 43999 });
      expect(off.hosting.enabled).toBe(false);
      expect(changes).toHaveLength(3);
    });

    test("enabling without secure storage rejects with its message and leaves hosting off", async () => {
      const fixture = await createFixture();
      fixtures.push(fixture);
      const changes = collect(fixture, "peers:hosting-changed");

      await expect(fixture.runtime.setPeerHosting({ enabled: true, port: 43124 })).rejects.toThrow(/Secure storage/);

      expect(fixture.store.getState().settings.integrations.peers.hosting.enabled).toBe(false);
      expect(fixture.runtime.getPeerHostState().hosting.enabled).toBe(false);
      expect(changes).toEqual([]);
    });

    test("updateSettings cannot change integrations.peers, from any caller", async () => {
      const fixture = await createFixture(encrypted());
      fixtures.push(fixture);
      await fixture.runtime.setPeerHosting({ enabled: true, port: 43124 });
      const before = structuredClone(fixture.store.getState().settings.integrations.peers);

      await fixture.runtime.updateSettings({
        integrations: {
          telegram: { defaultPollSeconds: 91 },
          peers: {
            instanceId: "attacker-instance",
            hosting: { enabled: false, port: 1 },
            devices: [{ id: "device-evil", name: "x", platform: "win32", publicKey: "", pairedAt: 1, lastSeenAt: 1 }],
            hosts: [],
          },
        },
      });

      expect(fixture.store.getState().settings.integrations.peers).toEqual(before);
      expect(fixture.store.getState().settings.integrations.telegram.defaultPollSeconds).toBe(91);
    });

    test("with hosting already on, the identity is ready at startup; without secure storage startup still succeeds", async () => {
      const initialState = { settings: { integrations: { peers: { hosting: { enabled: true, port: 43124 } } } } };

      const withKeys = await createFixture({ initialState, ...encrypted() });
      fixtures.push(withKeys);
      expect(withKeys.runtime.getPeerHostState().instanceId).not.toBe("");

      const withoutKeys = await createFixture({ initialState });
      fixtures.push(withoutKeys);
      expect(withoutKeys.runtime.getPeerHostState()).toMatchObject({
        hosting: { enabled: true },
        instanceId: "",
        encryptionAvailable: false,
      });
    });

    test("peerHello lists every profile with its workspace count", async () => {
      const workspace = (id: string, profileId: string) => ({
        id,
        name: id,
        kind: "terminal",
        profileId,
        cwd: `/tmp/${id}`,
        activePanelId: "shell",
        panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
      });
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "ws-1",
          profiles: [
            { id: "default", name: "Default" },
            { id: "profile-b", name: "Profile B" },
          ],
          projects: [workspace("ws-1", "default"), workspace("ws-2", "default"), workspace("ws-3", "profile-b")],
        },
      });
      fixtures.push(fixture);

      const hello = fixture.runtime.peerHello();

      expect(hello.protocolVersion).toBe(1);
      expect(hello.hostName.length).toBeGreaterThan(0);
      expect(hello.profiles).toEqual([
        expect.objectContaining({ id: "default", name: "Default", workspaceCount: 2 }),
        expect.objectContaining({ id: "profile-b", name: "Profile B", workspaceCount: 1 }),
      ]);
      for (const profile of hello.profiles) expect(typeof profile.color).toBe("string");
    });

    test("getPeerHostState shows a pending pairing and never a key, nonce or code", async () => {
      const fixture = await createFixture(encrypted());
      fixtures.push(fixture);
      await fixture.runtime.setPeerHosting({ enabled: true, port: 43124 });
      const { begun, publicKey, nonce } = await pendingPairing(fixture);

      const state = fixture.runtime.getPeerHostState();

      expect(state.pending).toEqual([
        expect.objectContaining({ pairingId: begun.pairingId, deviceId: "device-0001", sasReady: true }),
      ]);
      const text = JSON.stringify(state);
      for (const secret of [publicKey, nonce, begun.hostPublicKey, begun.hostNonce]) {
        expect(text).not.toContain(secret);
      }
      expect(Object.keys(state.pending[0]).sort()).toEqual(
        ["address", "appVersion", "createdAt", "deviceId", "name", "pairingId", "platform", "sasReady"].sort(),
      );
      expect(await fixture.runtime.approvePeerPairing({ pairingId: begun.pairingId, code: "00000000" })).toBe(
        "sas-mismatch",
      );
    });

    test("setPeerListenerInfo is returned by the state and announced only when it changes", async () => {
      const fixture = await createFixture();
      fixtures.push(fixture);
      const updates = collect(fixture, "peers:updated");
      const info = { listening: true, port: 43124, addresses: ["192.168.1.2"], error: "" };

      fixture.runtime.setPeerListenerInfo(info);
      fixture.runtime.setPeerListenerInfo({ ...info });

      expect(fixture.runtime.getPeerHostState().listener).toEqual(info);
      expect(updates).toHaveLength(1);
    });

    test("removePeerDevice emits peers:device-removed and forgets the device", async () => {
      const fixture = await createFixture(encrypted());
      fixtures.push(fixture);
      await fixture.runtime.setPeerHosting({ enabled: true, port: 43124 });
      const removed = collect(fixture, "peers:device-removed");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test seeds a persisted record
      await fixture.store.mutate("test:seed-device", (draft: any) => {
        draft.settings.integrations.peers.devices.push({
          id: "device-0002",
          name: "Laptop",
          platform: "win32",
          publicKey: `${"A".repeat(43)}=`,
          pairedAt: 1,
          lastSeenAt: 1,
          lastAddress: "192.168.1.9",
        });
      });
      expect(fixture.runtime.getPeerHostState().devices).toHaveLength(1);

      expect(await fixture.runtime.removePeerDevice("device-0002")).toBe(true);
      expect(await fixture.runtime.removePeerDevice("device-0002")).toBe(false);

      expect(removed).toEqual([{ deviceId: "device-0002" }]);
      expect(fixture.runtime.getPeerHostState().devices).toEqual([]);
    });
  });

  describe("attaching profiles between desktops (device side)", () => {
    const hostKey = `${"A".repeat(43)}=`;
    const hostA = {
      id: "host-aaaaaaaa",
      label: "Mac",
      address: "127.0.0.1",
      port: 1,
      hostPublicKey: hostKey,
      pairedAt: 1,
    };
    const hostB = { ...hostA, id: "host-bbbbbbbb", label: "Linux" };
    const instanceId = "instance-local-0001";
    const geometry = { bounds: { x: 12, y: 34, width: 900, height: 700 }, displayId: 2, lastFocusedAt: 555 };

    function deviceState() {
      const base = makeProfileSwitchState();
      return {
        ...base,
        settings: { terminalFontSizeLocal: 19, integrations: { peers: { instanceId, hosts: [hostA, hostB] } } },
        windowSlots: [
          { ...base.windowSlots[0], bounds: { x: 0, y: 0, width: 1280, height: 800 } },
          {
            id: "win-2",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b1",
            activeSessionId: "ws-b1:shell",
            ...geometry,
            isMaximized: true,
          },
        ],
        peerWindows: [
          { id: "peer-1", hostId: hostA.id, remoteProfileId: "work", ...geometry },
          { id: "peer-2", hostId: hostA.id, remoteProfileId: "home", ...geometry },
          { id: "peer-3", hostId: hostB.id, remoteProfileId: "home", ...geometry },
        ],
      };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: shared runtime test fixture
    const stateOf = (fixture: { store: { getState(): any } }) => fixture.store.getState();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: shared runtime test fixture
    const collect = (fixture: { runtime: any }, channel: string) => {
      const seen: unknown[] = [];
      fixture.runtime.on(channel, (payload: unknown) => seen.push(payload));
      return seen;
    };

    test("listPeerHosts maps each stored host with its link state and both versions, and carries no key", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      const hosts = fixture.runtime.listPeerHosts();

      expect(hosts.map((host: { id: string }) => host.id)).toEqual([hostA.id, hostB.id]);
      expect(hosts[0]).toMatchObject({
        id: hostA.id,
        label: "Mac",
        address: "127.0.0.1",
        port: 1,
        state: "unknown",
        hostAppVersion: "",
        profiles: [],
        checkedAt: 0,
      });
      expect(hosts[0].localAppVersion).toMatch(/^\d+\.\d+\.\d+/);
      expect(JSON.stringify(hosts)).not.toContain("BEGIN");
    });

    test("refreshPeerHost answers null for an unknown host and the host's entry for a known one", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      await expect(fixture.runtime.refreshPeerHost("host-unknown1")).resolves.toBeNull();
      await expect(fixture.runtime.refreshPeerHost(hostA.id, { force: true })).resolves.toMatchObject({ id: hostA.id });
    });

    test("getWindowBackend tells local, peer and unknown windows apart and derives the client id", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      expect(fixture.runtime.getWindowBackend("win-1")).toEqual({ kind: "local" });
      expect(fixture.runtime.getWindowBackend("nobody")).toEqual({ kind: "local" });
      const clientIdOf = (windowId: string) => {
        const backend = fixture.runtime.getWindowBackend(windowId);
        return backend.kind === "peer" ? backend.clientId : "";
      };
      const peer = fixture.runtime.getWindowBackend("peer-1");
      expect(peer).toEqual({
        kind: "peer",
        hostId: hostA.id,
        hostLabel: "Mac",
        remoteProfileId: "work",
        clientId: peerWindowClientId(instanceId, "peer-1"),
        terminalFontSize: 19,
      });
      expect(clientIdOf("peer-1")).toMatch(/^[a-zA-Z0-9_-]{8,80}$/);
      expect(fixture.runtime.getWindowBackend("peer-1")).toEqual(peer);
      expect(clientIdOf("peer-2")).not.toBe(clientIdOf("peer-1"));
      expect(peerWindowClientId("another-instance", "peer-1")).not.toBe(clientIdOf("peer-1"));
      expect(fixture.runtime.isPeerWindow("peer-1")).toBe(true);
      expect(fixture.runtime.isPeerWindow("win-1")).toBe(false);
    });

    test("getLocalProfilesOverview counts workspaces and open local windows, never peer windows", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      expect(fixture.runtime.getLocalProfilesOverview()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "profile-a", name: "Profile A", workspaceCount: 1, openWindows: 1 }),
          expect.objectContaining({ id: "profile-b", name: "Profile B", workspaceCount: 1, openWindows: 1 }),
        ]),
      );
    });

    test("createPeerWindowSlot adds a slot for an attached host only, and the slot is removable and updatable", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      await expect(
        fixture.runtime.createPeerWindowSlot({ hostId: "host-unknown1", profileId: "home" }),
      ).rejects.toThrow(/not attached/);
      const slot = await fixture.runtime.createPeerWindowSlot({ hostId: hostB.id, profileId: "work" });
      expect(slot).toMatchObject({ hostId: hostB.id, remoteProfileId: "work" });
      expect(slot.bounds.width).toBeGreaterThan(0);
      expect(stateOf(fixture).peerWindows.some((entry: { id: string }) => entry.id === slot.id)).toBe(true);

      await fixture.runtime.updatePeerWindowSlotBounds(slot.id, { x: 5, y: 6, width: 700, height: 500 }, 4);
      await fixture.runtime.setPeerWindowProfile(slot.id, "home");
      expect(stateOf(fixture).peerWindows.find((entry: { id: string }) => entry.id === slot.id)).toMatchObject({
        bounds: { x: 5, y: 6, width: 700, height: 500 },
        displayId: 4,
        remoteProfileId: "home",
      });
      await expect(fixture.runtime.setPeerWindowProfile("win-1", "home")).rejects.toThrow(/not attached/);

      await fixture.runtime.removePeerWindowSlot(slot.id);
      expect(stateOf(fixture).peerWindows.some((entry: { id: string }) => entry.id === slot.id)).toBe(false);
    });

    test("convertWindowToPeer and back keep the window's id and geometry, in one state change each", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: shared runtime test fixture
      const states: any[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: shared runtime test fixture
      const store = fixture.store as any;
      const mutate = store.mutate.bind(store);
      store.mutate = async (...args: unknown[]) => {
        const result = await mutate(...args);
        states.push(structuredClone(result));
        return result;
      };

      const peer = await fixture.runtime.convertWindowToPeer("win-2", { hostId: hostA.id, profileId: "work" });

      expect(peer).toMatchObject({ id: "win-2", hostId: hostA.id, remoteProfileId: "work", ...geometry });
      const afterToPeer = stateOf(fixture);
      expect(afterToPeer.windowSlots.map((slot: { id: string }) => slot.id)).toEqual(["win-1"]);
      expect(afterToPeer.peerWindows.find((entry: { id: string }) => entry.id === "win-2")).toMatchObject({
        isMaximized: true,
        ...geometry,
      });
      // The local view is mirrored into its profile exactly as when the window closes.
      expect(afterToPeer.profiles.find((profile: { id: string }) => profile.id === "profile-b")).toMatchObject({
        lastActiveWorkspaceId: "ws-b1",
        lastActiveSessionId: "ws-b1:shell",
      });
      const windowSeenAs = states.map((state) => ({
        local: state.windowSlots.some((slot: { id: string }) => slot.id === "win-2"),
        peer: state.peerWindows.some((entry: { id: string }) => entry.id === "win-2"),
      }));
      expect(windowSeenAs.some((seen) => !seen.local && !seen.peer)).toBe(false);
      expect(windowSeenAs.some((seen) => seen.local && seen.peer)).toBe(false);
      expect(fixture.runtime.getWindowBackend("win-2")).toMatchObject({ kind: "peer", hostId: hostA.id });

      const local = await fixture.runtime.convertWindowToLocal("win-2", "profile-b");

      expect(local).toMatchObject({ id: "win-2", profileId: "profile-b", bounds: geometry.bounds });
      const afterToLocal = stateOf(fixture);
      expect(afterToLocal.peerWindows.some((entry: { id: string }) => entry.id === "win-2")).toBe(false);
      expect(afterToLocal.windowSlots.find((slot: { id: string }) => slot.id === "win-2")).toMatchObject({
        profileId: "profile-b",
        activeWorkspaceId: "ws-b1",
        bounds: geometry.bounds,
        displayId: 2,
        isMaximized: true,
      });
      expect(fixture.runtime.getWindowBackend("win-2")).toEqual({ kind: "local" });
    });

    test("the only local window can be attached to another desktop and brought back, whatever its id", async () => {
      for (const onlyId of ["win-1", "window-main"]) {
        const base = deviceState();
        const fixture = await createFixture({
          initialState: {
            ...base,
            windowSlots: [{ ...base.windowSlots[0], id: onlyId }],
            peerWindows: [],
          },
        });
        fixtures.push(fixture);
        expect(stateOf(fixture).windowSlots.map((slot: { id: string }) => slot.id)).toEqual([onlyId]);

        const peer = await fixture.runtime.convertWindowToPeer(onlyId, { hostId: hostA.id, profileId: "work" });

        expect(peer).toMatchObject({ id: onlyId, hostId: hostA.id, remoteProfileId: "work" });
        expect(stateOf(fixture).windowSlots).toEqual([]);
        expect(stateOf(fixture).peerWindows.map((entry: { id: string }) => entry.id)).toEqual([onlyId]);
        expect(fixture.runtime.getWindowBackend(onlyId)).toMatchObject({ kind: "peer", hostId: hostA.id });

        const local = await fixture.runtime.convertWindowToLocal(onlyId, "profile-a");

        expect(local).toMatchObject({ id: onlyId, profileId: "profile-a" });
        expect(stateOf(fixture).peerWindows).toEqual([]);
        expect(stateOf(fixture).windowSlots.map((slot: { id: string }) => slot.id)).toEqual([onlyId]);
        expect(fixture.runtime.getWindowBackend(onlyId)).toEqual({ kind: "local" });
      }
    });

    test("with only windows of other desktops a new local window and removing the last peer window both work", async () => {
      const base = deviceState();
      const fixture = await createFixture({
        initialState: { ...base, windowSlots: [{ ...base.windowSlots[0], id: "window-main" }], peerWindows: [] },
      });
      fixtures.push(fixture);
      await fixture.runtime.convertWindowToPeer("window-main", { hostId: hostA.id, profileId: "work" });
      expect(stateOf(fixture).windowSlots).toEqual([]);

      const created = await fixture.runtime.createWindowSlot("profile-b");
      expect(stateOf(fixture).windowSlots.map((slot: { id: string }) => slot.id)).toEqual([created.id]);

      await fixture.runtime.removeWindowSlot(created.id);
      expect(stateOf(fixture).windowSlots).toEqual([]);
      await fixture.runtime.removePeerWindowSlot("window-main");
      expect(stateOf(fixture).peerWindows).toEqual([]);
      expect(stateOf(fixture).windowSlots.map((slot: { id: string }) => slot.id)).toEqual(["window-main"]);
    });

    test("a conversion that cannot be done is refused with a reason and changes nothing", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);
      const before = structuredClone(stateOf(fixture));

      await expect(
        fixture.runtime.convertWindowToPeer("peer-1", { hostId: hostA.id, profileId: "work" }),
      ).rejects.toThrow(/already attached/);
      await expect(
        fixture.runtime.convertWindowToPeer("nobody", { hostId: hostA.id, profileId: "work" }),
      ).rejects.toThrow(/not a window of a local profile/);
      await expect(fixture.runtime.convertWindowToLocal("win-1", "profile-a")).rejects.toThrow(/not attached/);
      await expect(fixture.runtime.convertWindowToLocal("peer-1", "no-such-profile")).rejects.toThrow(/does not exist/);

      expect(stateOf(fixture).windowSlots).toEqual(before.windowSlots);
      expect(stateOf(fixture).peerWindows).toEqual(before.peerWindows);
    });

    test("retargetPeerWindow moves a peer window to another host and profile, keeping its id and geometry", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      const moved = await fixture.runtime.retargetPeerWindow("peer-1", { hostId: hostB.id, profileId: "home" });

      expect(moved).toMatchObject({ id: "peer-1", hostId: hostB.id, remoteProfileId: "home", ...geometry });
      expect(stateOf(fixture).peerWindows.map((entry: { id: string }) => entry.id)).toEqual([
        "peer-1",
        "peer-2",
        "peer-3",
      ]);
      expect(fixture.runtime.getWindowBackend("peer-1")).toMatchObject({
        kind: "peer",
        hostId: hostB.id,
        hostLabel: "Linux",
      });
      expect(stateOf(fixture).windowSlots.map((slot: { id: string }) => slot.id)).toEqual(["win-1", "win-2"]);
      await expect(
        fixture.runtime.retargetPeerWindow("win-1", { hostId: hostB.id, profileId: "home" }),
      ).rejects.toThrow(/not attached/);
      await expect(
        fixture.runtime.retargetPeerWindow("peer-1", { hostId: "host-unknown1", profileId: "home" }),
      ).rejects.toThrow(/not attached/);
      expect(stateOf(fixture).peerWindows[0]).toMatchObject({ hostId: hostB.id });
    });

    test("setPeerWindowFontSize writes this desktop's own size and announces the state", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);
      const updates = collect(fixture, "state:updated");

      await fixture.runtime.setPeerWindowFontSize(24);

      expect(stateOf(fixture).settings.terminalFontSizeLocal).toBe(24);
      expect(stateOf(fixture).settings.terminalFontSizeRemote).not.toBe(24);
      expect(updates.length).toBeGreaterThan(0);
      expect(fixture.runtime.getWindowBackend("peer-1")).toMatchObject({ terminalFontSize: 24 });
    });

    test("requirePeerHostOnline refuses a host that cannot be reached, by name", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      await expect(fixture.runtime.requirePeerHostOnline(hostA.id)).rejects.toThrow("Mac cannot be reached.");
      await expect(fixture.runtime.requirePeerHostOnline("host-unknown1")).rejects.toThrow(/not attached/);
    });

    test("converting to a host that is not attached is refused", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);

      await expect(
        fixture.runtime.convertWindowToPeer("win-2", { hostId: "host-unknown1", profileId: "work" }),
      ).rejects.toThrow(/not attached/);
      expect(stateOf(fixture).windowSlots.map((slot: { id: string }) => slot.id)).toEqual(["win-1", "win-2"]);
    });

    test("removePeerHost drops that host's windows, keeps the others and emits peers:host-removed", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);
      const removed = collect(fixture, "peers:host-removed");

      expect(await fixture.runtime.removePeerHost(hostA.id)).toBe(true);

      expect(removed).toEqual([{ hostId: hostA.id, windowIds: ["peer-1", "peer-2"] }]);
      expect(stateOf(fixture).peerWindows.map((entry: { id: string }) => entry.id)).toEqual(["peer-3"]);
      expect(stateOf(fixture).settings.integrations.peers.hosts.map((host: { id: string }) => host.id)).toEqual([
        hostB.id,
      ]);
      expect(await fixture.runtime.removePeerHost(hostA.id)).toBe(false);
      expect(removed).toHaveLength(1);
    });

    test("the link refuses a window that is not attached, whoever it claims to be", async () => {
      const fixture = await createFixture({ initialState: deviceState() });
      fixtures.push(fixture);
      const request = {
        method: "GET",
        pathname: "/api/state",
        headers: { "x-strideterm-client-id": "forged-client-0000" },
      };

      await expect(fixture.runtime.peerWindowRequest("win-1", request)).rejects.toThrow(
        "This window is not attached to another desktop.",
      );
      await expect(fixture.runtime.peerWindowRequest("nobody", request)).rejects.toThrow(
        "This window is not attached to another desktop.",
      );
      expect(() => fixture.runtime.peerWindowOpenSocket("win-1", {})).toThrow(
        "This window is not attached to another desktop.",
      );
    });

    test("no remote route reaches the device side", () => {
      const server = readSourceFamily("electron/backend/remote-server.ts", "remote-", 16);
      for (const name of [
        "listPeerHosts",
        "refreshPeerHost",
        "startPeerPairing",
        "cancelPeerPairing",
        "removePeerHost",
        "updatePeerHostAddress",
        "renamePeerHost",
        "acceptPeerHostVersion",
        "getWindowBackend",
        "getLocalProfilesOverview",
        "createPeerWindowSlot",
        "convertWindowTo",
        "setPeerWindowProfile",
        "peerWindowRequest",
        "peerWindowOpenSocket",
      ]) {
        expect(server, name).not.toContain(name);
      }
    });
  });

  describe("Jira polling state", () => {
    const watch = {
      config: {
        profileId: "default",
        connectionId: "jira-1",
        queryId: "q-1",
        query: "project = OPS",
        intervalMs: 60_000,
        enabled: true,
      },
      members: { "issue:1": { issueId: "1", issueKey: "OPS-1", updatedAt: 5 } },
      watermark: 5,
      baselinePending: false,
      nextPollAt: Date.now() + 3_600_000,
    };
    const legacyState = {
      version: 1,
      watches: { [JSON.stringify(["default", "jira-1", "q-1"])]: watch },
      dedupeIds: ["e1"],
    };

    test("moves the legacy state-file value into its own file once, and never keeps it in the main state again", async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-polling-migration-"));
      const initial = { settings: { integrations: { jira: { pollingState: legacyState } } } };
      const fixture = await createFixture({ initialState: initial, dataDir });
      fixtures.push(fixture);
      const jira = fixture.runtime.getPayload().appState.settings.integrations.jira as unknown as Record<
        string,
        unknown
      >;
      expect(jira).not.toHaveProperty("pollingState");
      expect(fixture.store.getState().settings.appliedMigrations).toContain("jira-polling-state-file-v1");
      const moved = JSON.parse(await fs.readFile(path.join(dataDir, "jira-polling-state.json"), "utf8"));
      // The one saved query it belonged to no longer exists, so the reconcile that follows disables the watch;
      // what it remembered about the issues it had seen is kept.
      expect(moved).toMatchObject({
        version: 1,
        dedupeIds: ["e1"],
        watches: { [JSON.stringify(["default", "jira-1", "q-1"])]: { members: watch.members, watermark: 5 } },
      });
      await expect(fs.access(path.join(dataDir, "jira-polling-state.json.tmp"))).rejects.toThrow();
    });

    test("a malformed or newer persisted value is reset and the runtime still starts", async () => {
      for (const bad of [
        { version: 2, watches: {}, dedupeIds: [] },
        { version: 1, watches: "nope" },
        "garbage",
        { version: 1, watches: { x: 1 }, dedupeIds: 5 },
      ]) {
        const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-polling-bad-"));
        const fixture = await createFixture({
          initialState: { settings: { integrations: { jira: { pollingState: bad } } } },
          dataDir,
        });
        fixtures.push(fixture);
        expect(fixture.runtime.getPayload().appState.settings.integrations.jira).not.toHaveProperty("pollingState");
        await expect(fs.access(path.join(dataDir, "jira-polling-state.json"))).rejects.toThrow();
      }
    });

    test("a corrupt polling state file does not stop the runtime from starting", async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-polling-corrupt-"));
      await fs.writeFile(path.join(dataDir, "jira-polling-state.json"), '{"jql": "project = SECRET-PROJECT" not json');
      const captured: LogCall[] = [];
      logCallCapture.current = captured;
      let fixture: Awaited<ReturnType<typeof createFixture>>;
      try {
        fixture = await createFixture({ dataDir });
      } finally {
        logCallCapture.current = null;
      }
      fixtures.push(fixture);
      expect(fixture.runtime.getPayload()).toBeTruthy();
      const corrupt = captured.find((call) => /polling state file is corrupt/.test(call.message));
      expect(corrupt?.meta).toEqual({ err: "SyntaxError" });
      expect(JSON.stringify(captured)).not.toContain("SECRET-PROJECT");
    });
  });

  test("a remote settings save carrying every integration but mobile and jira keeps those two", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    await fixture.runtime.updateSettings({ integrations: { mobile: { relay: { requireE2e: false } } } });
    const before = fixture.runtime.getPayload().appState.settings.integrations;
    const fromRemote = structuredClone(before) as unknown as Record<string, unknown>;
    const remoteSettings: Record<string, unknown> = { integrations: fromRemote };
    sanitizeSettingsFromRemote(remoteSettings);
    await fixture.runtime.updateSettings(remoteSettings);
    const after = fixture.runtime.getPayload().appState.settings.integrations;
    expect(after.mobile).toEqual(before.mobile);
    expect(after.jira).toEqual(before.jira);
  });

  test("STRIDETERM_NOTIFY_URL is injected into session env when notify server is running", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "proj",
        projects: [
          {
            id: "proj",
            name: "Proj",
            kind: "terminal",
            cwd: "/tmp/proj",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Notify server should be running
    expect(fixture.runtime.getNotifyServerInfo().enabled).toBe(true);

    // getSessionEnv callback should be captured by FakeSessionManager
    expect(fixture.sessionManager.getSessionEnv).toBeTypeOf("function");

    const env = fixture.sessionManager.getSessionEnv({
      workspace: { id: "proj", cwd: "/tmp/proj" },
      sessionId: "proj:shell",
    });
    expect(env.STRIDETERM_NOTIFY_URL).toBeDefined();
    expect(env.STRIDETERM_SESSION_ID).toBe("proj:shell");
    expect(env.STRIDETERM_NOTIFY_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/notify\?sid=proj%3Ashell&secret=.+$/);
  });

  test("COLORFGBG tells terminal programs whether the app theme is light or dark", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "proj",
        projects: [
          {
            id: "proj",
            name: "Proj",
            kind: "terminal",
            cwd: "/tmp/proj",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const envFor = (theme: string) =>
      fixture.sessionManager.getSessionEnv({
        state: { settings: { theme } },
        workspace: { id: "proj", cwd: "/tmp/proj" },
        sessionId: "proj:shell",
      });
    expect(envFor("light").COLORFGBG).toBe("0;15");
    expect(envFor("dark").COLORFGBG).toBe("15;0");
    expect(envFor("system").COLORFGBG).toBeUndefined();
  });

  test("STRIDETERM_NOTIFY_URL is not injected when notify server is disabled", async () => {
    const fixture = await createFixture({
      initialState: {
        settings: {
          notifications: { agentHook: false },
        },
        activeProjectId: "proj",
        projects: [
          {
            id: "proj",
            name: "Proj",
            kind: "terminal",
            cwd: "/tmp/proj",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    expect(fixture.runtime.getNotifyServerInfo().enabled).toBe(false);
    expect(fixture.sessionManager.getSessionEnv).toBeTypeOf("function");

    const env = fixture.sessionManager.getSessionEnv({
      workspace: { id: "proj", cwd: "/tmp/proj" },
      sessionId: "proj:shell",
    });
    expect(env.STRIDETERM_NOTIFY_URL).toBeUndefined();
    expect(env.STRIDETERM_SESSION_ID).toBe("proj:shell");
  });

  test("the ownership token is injected even while the notify server is off", async () => {
    // P1-2: the environment of a shell cannot be changed after it starts. A
    // PTY spawned with the agent hook off would otherwise never carry a token,
    // and turning the hook on afterwards left every request from that panel
    // refused as `unproven-session` until the terminal was restarted — with
    // nothing on screen to say why.
    const fixture = await createFixture({
      initialState: {
        settings: { notifications: { agentHook: false } },
        activeProjectId: "proj",
        projects: [
          {
            id: "proj",
            name: "Proj",
            kind: "terminal",
            cwd: "/tmp/proj",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const env = fixture.sessionManager.getSessionEnv({
      workspace: { id: "proj", cwd: "/tmp/proj" },
      sessionId: "proj:shell",
    });
    expect(env.STRIDETERM_NOTIFY_URL).toBeUndefined();
    expect(env.STRIDETERM_SESSION_TOKEN).toBe(fixture.runtime._sessionOwnershipTokenForTest("proj:shell"));

    // …and turning the hook on afterwards routes that same shell, without a
    // restart: the registry is written for every live session when the server
    // starts, and the token the shell already holds is the one it needs.
    await fixture.runtime.activateSession("proj:shell");
    await fixture.runtime.updateSettings({ notifications: { agentHook: true } });

    const port = fixture.runtime.getNotifyServerInfo().port;
    expect(port).toBeGreaterThan(0);
    const entries = fixture.runtime._notifyUrlRegistryForTest().readOwn()[normalizeCwd("/tmp/proj")] || [];
    expect(entries.map((entry: { url: string }) => entry.url)).toEqual([
      expect.stringContaining(`http://127.0.0.1:${port}/notify?sid=proj%3Ashell`),
    ]);
    expect(fixture.runtime._sessionOwnershipTokenForTest("proj:shell")).toBe(env.STRIDETERM_SESSION_TOKEN);
  });

  test("toggling the agent hook re-points a live session at the new notify port", async () => {
    // P1-2: the URL in a running shell's environment is frozen at spawn time,
    // so after the listener stops and starts again it names a port nothing is
    // listening on. The registry is what notify.mjs falls back to, and it has
    // to describe the CURRENT server for a session that never respawned.
    const fixture = await createFixture({
      initialState: {
        settings: { notifications: { agentHook: true } },
        activeProjectId: "proj",
        projects: [
          {
            id: "proj",
            name: "Proj",
            kind: "terminal",
            cwd: "/tmp/proj",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    await fixture.runtime.activateSession("proj:shell");
    const tokenBefore = fixture.runtime._sessionOwnershipTokenForTest("proj:shell");

    await fixture.runtime.updateSettings({ notifications: { agentHook: false } });
    await fixture.runtime.updateSettings({ notifications: { agentHook: true } });

    const port = fixture.runtime.getNotifyServerInfo().port;
    expect(port).toBeGreaterThan(0);
    const registry = fixture.runtime._notifyUrlRegistryForTest().readOwn();
    const entries = registry[normalizeCwd("/tmp/proj")] || [];
    expect(entries.map((entry: { url: string }) => entry.url)).toEqual([
      expect.stringContaining(`http://127.0.0.1:${port}/notify?sid=proj%3Ashell`),
    ]);
    // The token identifies the panel, not the server — restarting the listener
    // must not invalidate the proof a running shell already holds.
    expect(fixture.runtime._sessionOwnershipTokenForTest("proj:shell")).toBe(tokenBefore);
  });

  test("restarts cloudflare tunnel and emits remote config changes when settings change", async () => {
    // remoteAccess defaults to disabled — this test covers the running-server
    // restart path, so seed the fixture with an enabled connection.
    const fixture = await createFixture({
      initialState: {
        settings: {
          remoteAccess: { enabled: true, host: "127.0.0.1", port: 43123, token: "abc" },
        },
      },
    });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const configChanges: any[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fixture.runtime.on("remote:config-changed", (payload: any) => configChanges.push(payload));

    fixture.tunnel.snapshot.status = "connected";
    const result = await fixture.runtime.updateSettings({
      remoteAccess: {
        port: 49999,
      },
    });

    expect(result.remoteAccessChanged).toBe(true);
    expect(fixture.checkRemoteOrigin).toHaveBeenCalledWith("http://127.0.0.1:49999");
    expect(fixture.tunnel.startCalls).toEqual(["http://127.0.0.1:49999"]);
    expect(configChanges).toHaveLength(1);
    expect(configChanges[0].port).toBe(49999);

    await fixture.runtime.updateSettings({
      remoteAccess: {
        enabled: false,
      },
    });

    expect(fixture.tunnel.stopCalls.at(-1)).toMatchObject({
      preserveAvailability: true,
      quiet: true,
    });
  });

  test("targets the configured remote host when creating a cloudflare tunnel", async () => {
    const fixture = await createFixture({
      initialState: {
        settings: {
          remoteAccess: {
            enabled: true,
            host: "192.168.1.25",
            port: 43123,
            token: "abc",
          },
        },
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.createCloudflareTunnel();

    expect(fixture.checkRemoteOrigin).toHaveBeenCalledWith("http://192.168.1.25:43123");
    expect(fixture.tunnel.startCalls).toEqual(["http://192.168.1.25:43123"]);
  });

  test("opens docker session as a new panel and ensures a terminal session exists", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "docker",
        projects: [
          {
            id: "docker",
            name: "Docker",
            kind: "docker",
            cwd: "/tmp/docker",
            panels: [],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.openDockerSession({
      projectId: "docker",
      containerId: "abc123",
      mode: "logs",
    });

    expect(payload.appState.activeProjectId).toBe("docker");
    expect(payload.workspace.project.activePanelId).toBe("logs-abc123");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(payload.workspace.project.panels.some((panel: any) => panel.id === "logs-abc123")).toBe(true);
    expect(fixture.sessionManager.sessions.has("docker:logs-abc123")).toBe(true);
    expect(fixture.sessionManager.syncedStates).not.toHaveLength(0);
  });

  test("uses the selected starting branch and rejects a moved or missing ref before creation", async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "stride-base-")));
    tempPaths.push(cwd);
    const git = async (...args: string[]) => (await execFileText("git", args, { cwd })).stdout.trim();
    await git("init", "-b", "main");
    const commit = (subject: string) =>
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        subject,
      );
    await commit("initial");
    const baseCommit = await git("rev-parse", "HEAD");
    const baseRef = "refs/remotes/origin/master";
    await git("update-ref", baseRef, baseCommit);
    await commit("next");
    const head = await git("rev-parse", "HEAD");
    const fixture = await createFixture({
      dependencies: { GitManager: (await import("./git-manager.js")).GitManager },
      execFileTextImpl: execFileText,
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            cwd,
            activePanelId: "dev",
            panels: [{ id: "dev", title: "Dev", command: "", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const branches = await fixture.runtime.gitListBranches({ workspaceId: "frontend", rootPath: cwd });
    expect(branches.remotes).toContainEqual(expect.objectContaining({ name: "origin/master", fullCommit: baseCommit }));
    const input = { projectId: "frontend", name: "feature-x", baseRef, baseCommit };
    await fixture.runtime.createWorktree(input);
    expect(await git("-C", path.join(cwd, ".strideterm", "tree", "feature-x"), "rev-parse", "HEAD")).toBe(baseCommit);
    expect(await git("rev-parse", "HEAD")).toBe(head);
    await git("update-ref", baseRef, head);
    for (const ref of [baseRef, "refs/heads/gone", "--help", undefined]) {
      await expect(fixture.runtime.createWorktree({ ...input, name: "unexpected", baseRef: ref })).rejects.toThrow(
        /starting branch/i,
      );
    }
    expect(await git("branch", "--list", "unexpected")).toBe("");
  });

  test("creates git worktree, updates gitignore, and adds a cloned project", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-project-"));
    tempPaths.push(projectRoot);
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            icon: "FE",
            color: "#ffa424",
            kind: "terminal",
            internalMcpEnabled: true,
            sshMcpEnabled: true,
            sandboxEnabled: true,
            sandboxAllowedDomains: ["api.example.com"],
            cwd: projectRoot,
            activePanelId: "dev",
            panels: [
              { id: "dev", title: "Dev", command: "npm run dev", shell: true, startup: "default" },
              { id: "tests", title: "Tests", command: "npm test", shell: true, startup: "manual" },
            ],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.createWorktree({
      projectId: "frontend",
      name: "feature-x",
    });

    expect(fixture.execFileText).toHaveBeenCalledWith(
      "git",
      ["worktree", "add", path.join(projectRoot, ".strideterm", "tree", "feature-x"), "-b", "feature-x"],
      { cwd: projectRoot },
    );
    const gitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain(".strideterm/");
    const projectWorkspaces = payload.appState.workspaces.filter((project) => project.kind !== "azure");
    expect(projectWorkspaces).toHaveLength(2);
    expect(payload.appState.activeProjectId).toBe(projectWorkspaces[1].id);
    expect(projectWorkspaces[1].cwd).toBe(path.join(projectRoot, ".strideterm", "tree", "feature-x"));
    expect(projectWorkspaces[1].internalMcpEnabled).toBe(true);
    expect(projectWorkspaces[1].sshMcpEnabled).toBe(true);
    // A worktree of an isolated workspace is isolated, with the same allowlist.
    expect(projectWorkspaces[1].sandboxEnabled).toBe(true);
    expect(projectWorkspaces[1].sandboxAllowedDomains).toEqual(["api.example.com"]);
    expect(fixture.git.auditEntries).toHaveLength(1);
    expect(fixture.git.auditEntries[0]).toMatchObject({
      type: "create-worktree",
      success: true,
      durationMs: expect.any(Number),
      workspaceId: "frontend",
      extra: {
        rootPath: projectRoot,
        branch: "feature-x",
        worktreePath: path.join(projectRoot, ".strideterm", "tree", "feature-x"),
      },
    });
  });
});
