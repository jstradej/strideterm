// The Account page, state by state.
//
// The assertions that matter are the ones about what is NOT on screen: no price this client
// assembled, no invoice, no checkout URL, and — in every lapsed state — the sentence that says the
// local app is free. The rest of the page is a rendering of what the server sent, and a test that
// re-derived the same value from the same input would only be checking that Vue works.
/**
 * Shared set-up for the `SettingsAccountTab*.test.ts` files: the account state fixtures, the fake API, `render` and the top-level hooks.
 */
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, vi } from "vitest";
import type { ComponentPublicInstance } from "vue";
import SettingsAccountTab from "../../src/components/dialogs/settings/SettingsAccountTab.vue";
import { useAccountStore } from "../../src/stores/account.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyState = any;
export type SettingsAccountTabProps = {
  view?: "overview" | "account" | "hidden";
  phoneCount?: number;
  visible?: boolean;
};

export const NOW = Date.UTC(2026, 2, 10);

export function overview(patch: Record<string, unknown> = {}): AnyState {
  return {
    supportReference: "STR-1-ABCDEFGHJKMN",
    entitlement: {
      state: "active",
      source: "subscription",
      notAfter: NOW + 30 * 86_400_000,
      renewalAt: NOW + 27 * 86_400_000,
      planLabel: "strIDEterm",
    },
    offers: [
      { offerId: "personal-monthly", planLabel: "strIDEterm", formattedPrice: "€6 / month", billingPeriod: "monthly" },
      { offerId: "personal-annual", planLabel: "strIDEterm", formattedPrice: "€60 / year", billingPeriod: "annual" },
    ],
    usage: {
      installations: { used: 2, limit: 5 },
      mobileDevices: { used: 1, limit: 5 },
      activeRelaySessions: { used: 0, limit: 8 },
    },
    installations: [
      {
        installationId: "inst-1",
        label: "Workstation",
        registeredAt: NOW,
        lastSeenAt: NOW,
        isThisInstallation: true,
        state: "active",
      },
      { installationId: "inst-2", label: "Laptop", registeredAt: NOW, isThisInstallation: false, state: "active" },
    ],
    mobileDevices: [
      {
        mobileDeviceKeySuffix: "abcd1234",
        label: "Pixel",
        platform: "android",
        boundAt: NOW,
        lastSeenAt: NOW,
        state: "active",
        pairs: [],
      },
    ],
    notices: [],
    billingConfigured: true,
    generatedAt: NOW,
    ...patch,
  };
}

export function stateFor(patch: Record<string, unknown> = {}): AnyState {
  return {
    phase: "ready",
    ownerEmail: "owner@example.test",
    busy: false,
    needsRecentAuth: false,
    signInAvailable: true,
    overview: overview(),
    entitlement: overview().entitlement,
    ...patch,
  };
}

/** A sign-in attempt in flight, as the backend broadcasts it: a substate, never a code. */
export function authState(patch: Record<string, unknown> = {}): AnyState {
  return {
    phase: "awaiting-link",
    email: "owner@example.test",
    purpose: "reauth",
    expiresAt: NOW + 900_000,
    canResendAt: NOW - 1,
    manualOnly: false,
    sendsUsed: 1,
    sendOutcome: "sent",
    ...patch,
  };
}

/** A transport with every account method, recording what was called. */
export function makeApi(state: AnyState, overrides: AnyState = {}) {
  const calls: { method: string; payload?: unknown }[] = [];
  const record = (method: string) => async (payload?: unknown) => {
    calls.push({ method, payload });
    return method === "accountOpenCheckout" ? "opened" : undefined;
  };
  return {
    calls,
    api: {
      // A COPY, the way a real IPC reply is: the payload crosses a structured clone, so the store
      // always receives a different object. A fake that returned the same reference would make the
      // ref assignment a no-op and hide a re-render that really does happen.
      getAccountState: async () => ({ ...state }),
      accountBeginSignIn: record("accountBeginSignIn"),
      accountConfirmSignIn: record("accountConfirmSignIn"),
      accountResendSignIn: record("accountResendSignIn"),
      accountCancelSignIn: record("accountCancelSignIn"),
      accountReleaseSignInFlow: record("accountReleaseSignInFlow"),
      accountSubmitSignInLink: record("accountSubmitSignInLink"),
      accountChangeLoginEmail: record("accountChangeLoginEmail"),
      accountClearPendingEmailChange: record("accountClearPendingEmailChange"),
      accountDismissOwnerEmailNotice: record("accountDismissOwnerEmailNotice"),
      accountDismissRecoveryRefused: record("accountDismissRecoveryRefused"),
      accountEnrolInstallation: record("accountEnrolInstallation"),
      accountStartTrial: record("accountStartTrial"),
      accountRefreshOverview: record("accountRefreshOverview"),
      accountOpenCheckout: record("accountOpenCheckout"),
      accountCopyCheckoutUrl: async (payload?: unknown) => {
        calls.push({ method: "accountCopyCheckoutUrl", payload });
        return "copied";
      },
      accountOpenBillingPortal: record("accountOpenBillingPortal"),
      accountRevoke: record("accountRevoke"),
      accountAcknowledgeNotice: record("accountAcknowledgeNotice"),
      accountSignOut: record("accountSignOut"),
      accountDelete: record("accountDelete"),
      accountSubmitDiagnostics: async (payload?: unknown) => {
        calls.push({ method: "accountSubmitDiagnostics", payload });
        return { reportId: "rep-0123456789abcdef", entryCount: 4 };
      },
      accountExportDiagnostics: async (payload?: unknown) => {
        calls.push({ method: "accountExportDiagnostics", payload });
        return { filename: "strideterm-diagnostics-2026-03-10T00-00-00.json", content: "{}", entryCount: 4 };
      },
      saveFile: async (payload?: unknown) => {
        calls.push({ method: "saveFile", payload });
        return "C:/Users/me/Downloads/strideterm-diagnostics-2026-03-10T00-00-00.json";
      },
      onAccountUpdated: () => () => {},
      // Last, so a test can replace one method with a promise it controls — which is the only way to
      // observe a spinner that is up only while a call is in flight.
      ...overrides,
    },
  };
}

export async function render(
  state: AnyState,
  apiOverrides: AnyState = {},
  props: SettingsAccountTabProps = {},
): Promise<{
  wrapper: VueWrapper<unknown, ComponentPublicInstance<SettingsAccountTabProps>>;
  calls: { method: string; payload?: unknown }[];
  store: ReturnType<typeof useAccountStore>;
}> {
  const { api, calls } = makeApi(state, apiOverrides);
  const store = useAccountStore();
  store.attach(api);
  const wrapper = mount(SettingsAccountTab, { props }) as VueWrapper<
    unknown,
    ComponentPublicInstance<SettingsAccountTabProps>
  >;
  await flushPromises();
  return { wrapper, calls, store };
}

/** Call once at the top level of every test file of this suite. */
export function registerSettingsAccountTabHooks(): void {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
  });
}
