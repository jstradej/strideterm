/**
 * Shared set-up for the `MobileConnectionPanel*.test.ts` files: payload, account overview, transport and device fixtures, and mount helpers.
 */
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, vi } from "vitest";
import MobileConnectionPanel from "../../src/components/dialogs/settings/MobileConnectionPanel.vue";
import { useAppStore } from "../../src/stores/app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyApi = any;

export function makePayload(mobile: AnyApi): AnyApi {
  return {
    meta: { appVersion: "0.0.0", platform: "test", repositoryUrl: "", versionCheck: null, recoveryCandidates: [] },
    appState: {
      activeWorkspaceId: "",
      profiles: [],
      workspaces: [],
      windowSlots: [],
      settings: { integrations: { mobile } },
      tabTemplates: [],
      ssh: {
        hosts: [],
        keys: [],
        certificates: [],
        knownHosts: {},
        settings: { defaultAgentMode: "inherit", importedSshConfig: false },
      },
    },
    workspace: null,
    attention: { sessions: {}, alerts: [] },
    docker: {
      available: false,
      backend: null,
      contexts: [],
      containers: [],
      lazydocker: { available: false, backend: null, error: "" },
      error: "",
      lastUpdatedAt: null,
    },
    git: { workspaces: {}, activeWorkspace: null, connections: [] },
    azureDevops: { inboxItems: [], connections: [], lastUpdatedAt: null, error: "" },
    github: { inboxItems: [], connections: [], lastUpdatedAt: null, error: "" },
    reviewBridge: { sessions: {}, enabled: false },
    plugins: [],
    environment: {},
    remoteAccess: { enabled: false, host: "", port: 0, tunnel: { active: false, url: null, error: null } },
    taskRunner: {},
  };
}

export function makeTransport(payload: AnyApi, overrides: AnyApi = {}) {
  let stateHandler: ((_payload: AnyApi) => void) | null = null;
  let pairingProgressHandler: ((_payload: AnyApi) => void) | null = null;
  return {
    isRemote: false,
    getState: vi.fn(() => Promise.resolve(payload)),
    onStateUpdated: (fn: (_payload: AnyApi) => void) => {
      stateHandler = fn;
    },
    onConnectionState: vi.fn(),
    onMobileStatus: vi.fn(),
    onMobilePairingProgress: (fn: (_payload: AnyApi) => void) => {
      pairingProgressHandler = fn;
    },
    onMobileDeviceRevoked: vi.fn(),
    createMobilePairingInvitation: vi.fn(async () => ({
      protocolVersion: 1,
      pairingId: "pairing-1",
      secret: "s",
      desktopLabel: "Desktop",
      desktopFingerprint: "AB:CD",
      expiresAt: Date.now() + 120_000,
    })),
    cancelMobilePairingInvitation: vi.fn(async () => {}),
    listMobileDevices: vi.fn(async () => []),
    renameMobileDevice: vi.fn(async () => ({})),
    revokeMobileDevice: vi.fn(async () => ({})),
    approveMobileDevice: vi.fn(async () => ({ ok: true })),
    rejectMobileDevice: vi.fn(async () => ({})),
    listMobileDevicesAwaitingApproval: vi.fn(async () => []),
    updateMobileDeviceAllowlist: vi.fn(async () => ({})),
    setMobileDeviceRemoteUiPaused: vi.fn(async () => payload),
    setMobileEnabled: vi.fn(async () => payload),
    setMobileRelayEnabled: vi.fn(async () => payload),
    getMobileRelayStatus: vi.fn(async () => ({
      enabled: false,
      state: "off",
      relayOrigin: "",
      internalPort: 0,
      lastError: "",
      stats: null,
    })),
    refreshMobileConnectionHealth: vi.fn(async () => ({
      health: {
        running: true,
        connectionState: "connected",
        lastError: null,
        deviceCount: 0,
        pendingInvitation: null,
      },
      quota: { used: 3, limit: 100, reservedHighPriorityRemaining: 10, resetAt: Date.now() + 3_600_000 },
    })),
    sendMobileTestPush: vi.fn(async () => ({ ok: true })),
    queryMobileAuditLog: vi.fn(async () => ({ entries: [], total: 0 })),
    _push: (p: AnyApi) => stateHandler?.(p),
    /** Replays what the backend emits on `mobile:pairing-progress` after a claim. */
    _pairingProgress: (p: AnyApi) => pairingProgressHandler?.(p),
    ...overrides,
  };
}

export const SAMPLE_DEVICE = {
  deviceId: "mobile-1",
  label: "Pixel 8",
  platform: "android",
  fingerprint: "AB:CD",
  capabilities: ["task.control"],
  profileAllowlist: ["default"],
  createdAt: 1000,
  lastSeenAt: 2000,
  revoked: false,
  revokedAt: null,
  verifiedAt: 3000,
  // Review 3 §P0.1: a device is usable when a human approved it, not when it merely exists.
  state: "active",
  activatedAt: 3500,
};

/** Call first inside the suite of every test file of this suite. */
export function registerMobileConnectionPanelSuiteHooks(): void {
  beforeEach(() => {
    setActivePinia(createPinia());
  });
}

export async function mountTab(
  transportOverrides: AnyApi = {},
  mobileSettings: AnyApi = { enabled: true, devices: [] },
  initialView: "overview" | "phones" | "account" = "phones",
) {
  const payload = makePayload(mobileSettings);
  const transport = makeTransport(payload, transportOverrides);
  const appStore = useAppStore();
  appStore.init(transport as AnyApi);
  await flushPromises();
  const wrapper = mount(MobileConnectionPanel, {
    props: { profiles: [{ id: "default", name: "Default" }], initialView },
  });
  await flushPromises();
  return { wrapper, transport, appStore };
}
