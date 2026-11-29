import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import PeerHostGroup from "./PeerHostGroup.vue";
import type { PeerAttachedHost } from "../../../electron/shared/peers.js";
import { useNotificationStore } from "../../stores/notifications.js";

function host(overrides: Partial<PeerAttachedHost> = {}): PeerAttachedHost {
  return {
    id: "host-0001",
    label: "Studio Mac",
    address: "studio.local",
    port: 43200,
    hostPublicKey: "key",
    pairedAt: 1,
    state: "online",
    hostAppVersion: "1.0.0",
    localAppVersion: "1.0.0",
    profiles: [],
    checkedAt: 1,
    ...overrides,
  };
}

function mountGroup(next: PeerAttachedHost) {
  return mount(PeerHostGroup, { props: { host: next, busyKey: null } });
}

describe("PeerHostGroup failure reason", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  test("an offline host with a reason says why and offers the collapsed help", () => {
    const wrapper = mountGroup(host({ state: "offline", reason: "timeout" }));
    expect(wrapper.find('[data-testid="peer-offline-reason"]').text()).toContain("studio.local:43200 did not answer.");
    expect(wrapper.find('[data-testid="peer-failure-firewall"]').text()).toContain("43200");
  });

  test("a refused host shows its own sentence", () => {
    const wrapper = mountGroup(host({ state: "offline", reason: "refused" }));
    expect(wrapper.find('[data-testid="peer-offline-reason"]').text()).toContain(
      "Nothing is listening at studio.local:43200.",
    );
  });

  test("an online host and an offline host without a reason show none", () => {
    expect(mountGroup(host()).find('[data-testid="peer-offline-reason"]').exists()).toBe(false);
    const stale = mountGroup(host({ state: "online", reason: "timeout" }));
    expect(stale.find('[data-testid="peer-offline-reason"]').exists()).toBe(false);
    expect(
      mountGroup(host({ state: "offline" }))
        .find('[data-testid="peer-offline-reason"]')
        .exists(),
    ).toBe(false);
  });
});

describe("PeerHostGroup open anyway", () => {
  const accept = vi.fn();

  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.removeItem("strideterm-notifications-v2");
    accept.mockReset().mockResolvedValue(true);
    (window as unknown as Record<string, unknown>).strideterm = {
      acceptPeerHostVersion: accept,
      listPeerHosts: vi.fn().mockResolvedValue([]),
    };
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  const mismatch = () => host({ state: "version-mismatch", hostAppVersion: "1.0.1", localAppVersion: "1.0.0" });

  test("is offered only while the version differs", () => {
    expect(mountGroup(mismatch()).find('[data-testid="peer-open-anyway"]').exists()).toBe(true);
    for (const state of ["online", "offline", "not-paired", "wrong-host"] as const) {
      expect(mountGroup(host({ state })).find('[data-testid="peer-open-anyway"]').exists(), state).toBe(false);
    }
  });

  test("accepts the host's current version", async () => {
    const wrapper = mountGroup(mismatch());
    await wrapper.get('[data-testid="peer-open-anyway"]').trigger("click");
    await flushPromises();
    expect(accept).toHaveBeenCalledWith({ hostId: "host-0001", hostAppVersion: "1.0.1" });
  });

  test("a refusal becomes a toast", async () => {
    accept.mockRejectedValueOnce(new Error("version changed"));
    const wrapper = mountGroup(mismatch());
    await wrapper.get('[data-testid="peer-open-anyway"]').trigger("click");
    await flushPromises();
    const titles = useNotificationStore().sessions.flatMap((entry) => entry.events.map((event) => event.title));
    expect(titles).toContain("Could not open the desktop");
  });

  test("an accepted host with another version shows it in the chip", () => {
    const wrapper = mountGroup(host({ state: "online", hostAppVersion: "1.0.1", localAppVersion: "1.0.0" }));
    expect(wrapper.get('[data-testid="peer-state-chip"]').text()).toBe("Online · host 1.0.1");
    expect(mountGroup(host()).get('[data-testid="peer-state-chip"]').text()).toBe("Online");
  });
});
