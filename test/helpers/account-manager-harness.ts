// The account manager's flows, against fakes: no network, no Firebase project, no Electron.
//
// The cases worth having are the ones where doing the obvious thing is wrong: signing out a machine
// that still has somebody's phone attached, deleting an account on a proof that is an hour old, and
// handing a checkout URL to a renderer.
//
// SIGNING IN HERE IS THE REAL PASSWORDLESS FLOW, not a shortcut. `signIn()` below drives the actual
// `EmailSignInBroker` — with a fake fetch standing in for the Worker and a deterministic id
// generator — and finishes it the way the manual fallback does, by handing the manager a link. That
// keeps every test in this file honest about the thing it is exercising: there is no way to obtain an
// owner session except through a redeemed link, and the tests do not have one either.
/**
 * Shared set-up for the `account-manager*.test.ts` files: owner session and overview fixtures, the fakes, the sign-in broker and the sign-in helpers.
 */
import { vi } from "vitest";
import { AccountManager, type InstallationIdentity } from "../../electron/backend/account/account-manager.js";
import { EmailSignInBroker, type SignInPurpose } from "../../electron/backend/account/email-signin-broker.js";
import type { AuthLinkConfig } from "../../electron/backend/account/authlink-config.js";
import type {
  InstallationBindingMarker,
  InstallationBindingState,
} from "../../electron/backend/account/account-binding.js";
import { type AccountClient, type OwnerSession } from "../../electron/backend/account/account-client.js";
import { type AccountTransport } from "../../electron/backend/account/account-transport.js";
import type { DiagnosticsEntry } from "../../electron/backend/account/account-diagnostics.js";
import type { AccountOverview } from "../../electron/backend/mobile/mobile-schemas.js";

export const NOW = 1_760_000_000_000;

export function ownerSession(patch: Partial<OwnerSession> = {}): OwnerSession {
  return {
    idToken: "id-token",
    refreshToken: "refresh-token",
    uid: "owner-uid",
    email: "owner@example.test",
    emailVerified: true,
    expiresAt: NOW + 3_600_000,
    authenticatedAt: NOW,
    ...patch,
  };
}

export function overview(patch: Partial<AccountOverview> = {}): AccountOverview {
  return {
    supportReference: "STR-1-ABCDEFGHJKMN",
    entitlement: { state: "trial", source: "trial", notAfter: NOW + 86_400_000 },
    offers: [],
    usage: {
      installations: { used: 1, limit: 5 },
      mobileDevices: { used: 0, limit: 5 },
      activeRelaySessions: { used: 0, limit: 8 },
    },
    installations: [{ installationId: "inst-1", registeredAt: NOW, isThisInstallation: true, state: "active" }],
    mobileDevices: [],
    notices: [],
    billingConfigured: true,
    generatedAt: NOW,
    ...patch,
  } as AccountOverview;
}

export const IDENTITY: InstallationIdentity = {
  installationId: "inst-1",
  publicKeyBase64Url: "cHVibGljS2V5",
  signChallenge: (transcript) => Buffer.from(`signed:${transcript.toString("utf8")}`),
};

export function fakes(
  options: {
    session?: OwnerSession;
    overview?: AccountOverview | Error;
    collectExtraDiagnostics?: () => readonly DiagnosticsEntry[];
    /** R14: the signed merchant allowlist. Empty in a fixture means "this desktop opens nothing". */
    billingHosts?: readonly string[];
    knownPairIds?: readonly string[];
    forgetInstallationCredential?: () => Promise<void>;
    refreshInstallationToken?: () => Promise<void>;
    /**
     * The durable local binding marker — F12, and a STATE since G13. Seeded here, written through by
     * the manager; `failWrites` makes the store refuse, and `writes` records every marker asked for.
     */
    binding?: { value: InstallationBindingState; failWrites?: boolean; writes?: InstallationBindingMarker[] };
    /** The remembered login address, raw as stored. `failRead`/`failWrites` make the store refuse. */
    remembered?: { value: string; failRead?: boolean; failWrites?: boolean; writes?: (string | null)[] };
    /**
     * Whether the SERVER already lists this installation, before anything in the test runs.
     *
     * It defaults to true because most tests are about a machine that is already enrolled. The
     * enrolment tests pass `false`, and then the overview omits this installation until
     * `completeInstallationRegistration` has been called — which is what a real account answers, and
     * what the fixture used to get wrong: it listed the machine as active before it had registered, so
     * a manager that (correctly, since F06) declines to repeat a completed registration did nothing at
     * all.
     */
    enrolled?: boolean;
    /**
     * A movable clock, for the tests that need a cooldown to pass or a deadline to lapse.
     *
     * Shared with the broker the fixture builds, because the two disagreeing about the time is exactly
     * the kind of thing a fixture should not invent.
     */
    clock?: { now: number };
    /** Distinct idempotency keys, for the tests that are about which key a retry used (F06). */
    newIdempotencyKey?: () => string;
  } = {},
) {
  const clock = options.clock ?? { now: NOW };
  const now = (): number => clock.now;
  const session = options.session ?? ownerSession();
  let serverListsThisInstallation = options.enrolled ?? true;
  const client: AccountClient = {
    startEmailSignIn: vi.fn(async () => {}),
    completeEmailSignIn: vi.fn(async () => session),
    refresh: vi.fn(async (current) => ({ ...current, idToken: "refreshed" })),
    requestLoginEmailChange: vi.fn(async () => {}),
    // The SERVER's answer, and the uid is what the manager compares with the one it signed in as.
    lookup: vi.fn(async (current) => ({ uid: current.uid, email: current.email, emailVerified: true })),
  };
  const transport: AccountTransport = {
    ensureAccount: vi.fn(async () => ({
      status: "created" as const,
      supportReference: "STR-1-ABCDEFGHJKMN",
      claimsChanged: true,
    })),
    beginInstallationRegistration: vi.fn(async () => ({
      challengeId: "chal-1",
      transcript: "strideterm-installation:chal-1",
      expiresAt: NOW + 300_000,
    })),
    completeInstallationRegistration: vi.fn(async () => {
      serverListsThisInstallation = true;
      return { status: "registered" as const, installationId: "inst-1", claimsChanged: true };
    }),
    startTrial: vi.fn(async () => ({
      status: "started" as const,
      notAfter: NOW + 14 * 86_400_000,
      claimsChanged: true,
    })),
    confirmOwnerForInstallation: vi.fn(async () => ({ status: "confirmed" as const })),
    getAccountOverview: vi.fn(async () => {
      if (options.overview instanceof Error) throw options.overview;
      const answer = options.overview ?? overview();
      if (serverListsThisInstallation) return answer;
      // A machine the account does not list yet. Its own row is what `installationIsListed()` reads.
      return {
        ...answer,
        installations: answer.installations.filter((row) => row.installationId !== IDENTITY.installationId),
      };
    }),
    createCheckout: vi.fn(async () => ({
      status: "ready" as const,
      checkoutUrl: "https://checkout.example/pay",
      intentId: "int-1",
    })),
    createPortalSession: vi.fn(async () => ({
      status: "ready" as const,
      portalUrl: "https://portal.example/s/1",
      expiresAt: NOW,
    })),
    revokeAccountDevice: vi.fn(async () => ({
      status: "revoked" as const,
      revokedPairDeviceIds: [],
      relayCommandsQueued: 1,
    })),
    acknowledgeNotice: vi.fn(async () => ({ status: "acknowledged" as const })),
    submitDiagnostics: vi.fn(async () => ({ reportId: "rep-0123456789abcdef", entryCount: 1 })),
    deleteAccount: vi.fn(async () => ({ status: "accepted" as const, providerCancellationRequired: true })),
  };
  const opened: string[] = [];
  const { broker, attemptIds, brokerCalls } = makeBroker(client, now);
  const manager = new AccountManager({
    client,
    broker,
    transport,
    identity: IDENTITY,
    openExternal: async (url) => void opened.push(url),
    now,
    newIdempotencyKey: options.newIdempotencyKey ?? (() => "idem-1"),
    installationLabel: "Workstation",
    // The hosts the SIGNED bootstrap envelope names. The fixture URLs are on `checkout.example` and
    // `portal.example`, so those are what a passing billing test has to be told to allow — which is
    // the point of the whole check: a URL nobody named is not opened.
    billingHosts: () => options.billingHosts ?? ["checkout.example", "portal.example"],
    ...(options.knownPairIds === undefined ? {} : { knownPairIds: () => options.knownPairIds! }),
    ...(options.forgetInstallationCredential === undefined
      ? {}
      : { forgetInstallationCredential: options.forgetInstallationCredential }),
    ...(options.refreshInstallationToken === undefined
      ? {}
      : { refreshInstallationToken: options.refreshInstallationToken }),
    ...(options.binding === undefined
      ? {}
      : {
          readInstallationBinding: () => options.binding!.value,
          writeInstallationBinding: async (marker: InstallationBindingMarker) => {
            options.binding!.writes?.push(marker);
            if (options.binding!.failWrites) throw new Error("the keychain is locked");
            options.binding!.value = marker;
          },
        }),
    ...(options.remembered === undefined
      ? {}
      : {
          readRememberedOwnerEmail: () => {
            if (options.remembered!.failRead) throw new Error("the keychain is locked");
            return options.remembered!.value;
          },
          writeRememberedOwnerEmail: async (raw: string | null) => {
            options.remembered!.writes?.push(raw);
            if (options.remembered!.failWrites) throw new Error("the keychain is locked");
            options.remembered!.value = raw ?? "";
          },
        }),
    ...(options.collectExtraDiagnostics === undefined
      ? {}
      : { collectExtraDiagnostics: options.collectExtraDiagnostics }),
    appInfo: { versionName: "2.5.9", platform: "win32" },
  });
  return { manager, client, transport, opened, broker, attemptIds, brokerCalls, clock, binding: options.binding };
}

/** The one local-mode broker origin every fixture uses. A loopback origin is the only http one allowed. */
export const AUTHLINK: AuthLinkConfig = {
  environment: "local",
  origin: "http://127.0.0.1:8788",
  isLocal: true,
  firebaseProjectId: "demo-strideterm",
  actionHandlers: [{ origin: "https://demo-strideterm.firebaseapp.com", path: "/__/auth/action" }],
};

/**
 * A real {@link EmailSignInBroker} over a fake Worker.
 *
 * DETERMINISTIC IDS, so a test can build the link the person would have received. The polling timer
 * is captured rather than armed — every test in this file finishes through the manual paste, which is
 * synchronous, and the broker's own suite is where the schedule is exercised.
 */
export const FIRST_ATTEMPT_ID = "a".repeat(43);

export function makeBroker(client: AccountClient, now: () => number = () => NOW) {
  const attemptIds = [FIRST_ATTEMPT_ID, "b".repeat(43), "c".repeat(43)];
  const issued: string[] = [];
  const brokerCalls: { path: string; body: Record<string, unknown> }[] = [];
  let index = 0;
  const broker = new EmailSignInBroker({
    authlink: AUTHLINK,
    client,
    now,
    jitter: () => 0,
    // Ids alternate attempt/secret, so the first attempt id is `attemptIds[0]`.
    newOpaqueId: () => {
      const value = index % 2 === 0 ? (attemptIds[Math.floor(index / 2)] ?? "z".repeat(43)) : "s".repeat(43);
      if (index % 2 === 0) issued.push(value);
      index += 1;
      return value;
    },
    schedule: () => () => {},
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      brokerCalls.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      if (path === "/start") {
        return new Response(JSON.stringify({ status: "created", expiresAt: now() + 15 * 60_000 }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    },
  });
  return { broker, attemptIds, brokerCalls };
}

/**
 * Signs in the way a person does: ask for a link, then present the link.
 *
 * The default purpose is `reauth` — the one that performs no follow-up action of its own — so a test
 * about billing or sign-out gets an owner session without also enrolling anything.
 */
export async function signIn(
  manager: AccountManager,
  purpose: SignInPurpose = "reauth",
  options: { email?: string; oobCode?: string; offerId?: string; attemptId?: string } = {},
): Promise<void> {
  const email = options.email ?? "owner@example.test";
  await manager.beginEmailSignIn(email, purpose, options.offerId);
  // Every fixture's broker issues the same FIRST attempt id, so the link a person would have received
  // is reconstructible here without reaching into the broker's private state.
  manager.submitSignInLink(
    `${AUTHLINK.origin}/c?attempt=${options.attemptId ?? FIRST_ATTEMPT_ID}&oobCode=${options.oobCode ?? "OOB-CODE"}`,
  );
  await manager.confirmEmailSignIn();
}

// ---------------------------------------------------------------------------
// The second follow-up review (2026-09-10): S01–S04. Shared plumbing for holding one fake's answer.
// ---------------------------------------------------------------------------

/** A promise whose settlement the test controls. */
export function heldAnswer<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
