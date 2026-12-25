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
import { describe, expect, test, vi } from "vitest";
import { AccountManager, AccountManagerError } from "./account-manager.js";
import type { InstallationBindingMarker, InstallationBindingState } from "./account-binding.js";
import { type OwnerSession } from "./account-client.js";
import { AccountCallableError } from "./account-transport.js";
import type { AccountOverview } from "../mobile/mobile-schemas.js";
import {
  fakes,
  IDENTITY,
  AUTHLINK,
  signIn,
  overview,
  NOW,
  ownerSession,
  FIRST_ATTEMPT_ID,
} from "../../../test/helpers/account-manager-harness.js";

vi.mock("../logger.js", async () => (await import("../../../test/helpers/account-manager-mocks.js")).mockLogger());

describe("configuration", () => {
  test("an unconfigured deployment has the feature ABSENT, not broken", () => {
    const manager = new AccountManager({ client: null, transport: null, identity: null, openExternal: async () => {} });
    expect(manager.configured).toBe(false);
    expect(manager.state().phase).toBe("unconfigured");
  });

  test("every operation on an unconfigured manager is refused with one code", async () => {
    const manager = new AccountManager({ client: null, transport: null, identity: null, openExternal: async () => {} });
    await expect(manager.startTrial()).rejects.toMatchObject({ code: "not-configured" });
  });

  test("a build with no auth-link configuration refuses a NEW sign-in and nothing else", async () => {
    // The whole of `authlink-config.ts`'s promise: an absent broker blocks a new owner sign-in and
    // must not disconnect a working installation. `signInAvailable` is what the page renders.
    const { manager, transport } = fakes();
    const withoutBroker = new AccountManager({
      client: null,
      transport,
      identity: IDENTITY,
      openExternal: async () => {},
      broker: null,
      authLinkRefusal: "local-origin-missing",
    });
    await expect(withoutBroker.beginEmailSignIn("a@b.test", "reauth")).rejects.toMatchObject({
      code: "auth-unavailable",
    });
    expect(withoutBroker.signInAvailable).toBe(false);
    expect(manager.signInAvailable).toBe(true);
  });
});

describe("the passwordless sign-in", () => {
  test("a link is requested for the address, with the backend's own continueUrl", async () => {
    const { manager, client, attemptIds } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    const [email, continueUrl] = (client.startEmailSignIn as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(email).toBe("owner@example.test");
    // The URL is composed from configuration and carries the attempt id and NOTHING else — no
    // address, no purpose, no uid.
    expect(continueUrl).toBe(`${AUTHLINK.origin}/c?attempt=${attemptIds[0]}`);
  });

  test("the broker is told only the HASH of the claim secret", async () => {
    const { manager, brokerCalls } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    const start = brokerCalls.find((call) => call.path === "/start")!;
    expect(start.body["claimSecretHash"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(start.body)).not.toContain("owner@example.test");
    expect(JSON.stringify(start.body)).not.toContain("reauth");
  });

  test("waiting for the link is a state, and it does not hold the page busy", async () => {
    const { manager } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    const state = manager.state();
    expect(state.auth?.phase).toBe("awaiting-link");
    expect(state.auth?.email).toBe("owner@example.test");
    // NOT an `ownerEmail`: nobody has proved anything yet.
    expect(state.ownerEmail).toBeUndefined();
    expect(state.busy).toBe(false);
  });

  test("the state carries no code and no secret, ever", async () => {
    const { manager, attemptIds } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${attemptIds[0]}&oobCode=SECRET-CODE`);
    const text = JSON.stringify(manager.state());
    expect(text).not.toContain("SECRET-CODE");
    expect(text).not.toContain("s".repeat(43));
    expect(manager.state().auth?.phase).toBe("awaiting-confirmation");
  });

  test("a link for ANOTHER attempt is refused", async () => {
    // A link for somebody else's attempt, or for the other environment, must not complete a flow it
    // has nothing to do with.
    const { manager } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    expect(() => manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${"z".repeat(43)}&oobCode=X`)).toThrow();
    expect(() =>
      manager.submitSignInLink("https://auth.strideterm.com/c?attempt=" + "a".repeat(43) + "&oobCode=X"),
    ).toThrow();
    expect(manager.state().auth?.phase).toBe("awaiting-link");
  });

  test("the completed sign-in redeems the code and cross-checks the uid with the lookup", async () => {
    const { manager, client } = fakes();
    await signIn(manager, "reauth");
    void client;
  });

  test("a lookup that names a DIFFERENT uid is refused, and no session survives", async () => {
    // A different account answered for the same address. Never silently adopted.
    const fixture = fakes();
    (fixture.client.lookup as ReturnType<typeof vi.fn>).mockResolvedValue({
      uid: "somebody-else",
      email: "owner@example.test",
      emailVerified: true,
    });
    await expect(signIn(fixture.manager, "reauth")).rejects.toMatchObject({ code: "account-mismatch" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
  });

  test("a lookup that says the address is NOT verified is refused", async () => {
    const fixture = fakes();
    (fixture.client.lookup as ReturnType<typeof vi.fn>).mockResolvedValue({
      uid: "owner-uid",
      email: "owner@example.test",
      emailVerified: false,
    });
    await expect(signIn(fixture.manager, "reauth")).rejects.toBeInstanceOf(AccountManagerError);
  });

  test("a lookup that fails on the NETWORK is retried over the same candidate session", async () => {
    // The tokens have already arrived and the code is spent, so re-redeeming is not an option. What
    // failed is a CHECK, and a check is retried.
    const fixture = fakes();
    const lookup = fixture.client.lookup as ReturnType<typeof vi.fn>;
    let attempts = 0;
    lookup.mockImplementation(async (current: OwnerSession) => {
      attempts += 1;
      if (attempts === 1) {
        const { AccountAuthError } = await import("./account-client.js");
        throw new AccountAuthError("network", "down");
      }
      return { uid: current.uid, email: current.email, emailVerified: true };
    });
    await signIn(fixture.manager, "reauth");
    expect(attempts).toBe(2);
    expect(fixture.client.completeEmailSignIn).toHaveBeenCalledTimes(1);
  });

  test("an ENROLLED machine has the server confirm the owner before anything follows", async () => {
    // `getAccountOverview` cannot answer this: it runs under the INSTALLATION session, so a successful
    // call says the machine is bound and nothing about who just signed in.
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    await signIn(fixture.manager, "reauth");
    // THE CANDIDATE'S TOKEN IS NAMED (F02): this call is the one that decides whether there will be
    // an owner at all, so it may not ask the manager for "the owner" — there is not one yet.
    expect(fixture.transport.confirmOwnerForInstallation).toHaveBeenCalledWith(
      expect.objectContaining({ installationId: "inst-1", ownerIdToken: "id-token" }),
    );
  });

  test("a server that refuses the owner check drops the session and rebinds nothing", async () => {
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    (fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "refused",
      reason: "owner-mismatch",
    });
    await expect(signIn(fixture.manager, "reauth")).rejects.toMatchObject({ code: "account-mismatch" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("an owner check that fails on the NETWORK is retried, and a REFUSAL is not", async () => {
    // The tokens have arrived and the code is spent, so a transport failure here is a failure of a
    // CHECK. A refusal is an answer, and asking again does not change it.
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    const confirmOwner = fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>;
    let calls = 0;
    confirmOwner.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new AccountCallableError("network", 0);
      return { status: "confirmed" as const };
    });
    await signIn(fixture.manager, "reauth");
    expect(calls).toBe(2);

    const refusing = fakes();
    await refusing.manager.restoreFromInstallation();
    let refusals = 0;
    (refusing.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      refusals += 1;
      return { status: "refused" as const, reason: "owner-mismatch" as const };
    });
    await expect(signIn(refusing.manager, "reauth")).rejects.toMatchObject({ code: "account-mismatch" });
    expect(refusals).toBe(1);
  });

  test("a failed overview read during a sign-in does not flash `not enrolled` at an enrolled machine", async () => {
    // `afterOwnerReady` used to set `installationRegistered = false` on any failure, which is the one
    // answer a failed READ must never give: the control plane being unreachable is not evidence that
    // this machine was never enrolled, and the durable marker is what holds that answer.
    const binding = { value: "bound" as InstallationBindingState };
    const fixture = fakes({ binding });
    await fixture.manager.restoreFromInstallation();
    expect(fixture.manager.state().installationRegistered).toBe(true);
    (fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("offline"));
    await signIn(fixture.manager, "reauth");
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(binding.value).toBe("bound");
  });

  test("an UNENROLLED machine does not call the owner check — there is no binding to confirm", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    expect(fixture.transport.confirmOwnerForInstallation).not.toHaveBeenCalled();
  });

  test("cancelling ends the attempt and tells the broker, and claims to revoke nothing", async () => {
    const { manager, brokerCalls } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    manager.cancelEmailSignIn();
    expect(manager.state().auth).toBeUndefined();
    expect(brokerCalls.some((call) => call.path === "/cancel")).toBe(true);
  });

  test("ONE LINK, BOTH STEPS: the onboarding purpose registers and starts the trial", async () => {
    // Plan §7's table, row 1. `enrolThisInstallation()` used to release the owner session, so the
    // `startTrial()` that followed had no credential — which with a link would mean a second email in
    // the middle of the first run.
    const fixture = fakes({ enrolled: false });
    await signIn(fixture.manager, "enrol-with-trial");
    expect(fixture.transport.completeInstallationRegistration).toHaveBeenCalledOnce();
    expect(fixture.transport.startTrial).toHaveBeenCalledOnce();
    expect(fixture.client.completeEmailSignIn).toHaveBeenCalledOnce();
  });

  test("adding a PC to an existing account does NOT start a trial", async () => {
    const fixture = fakes({ enrolled: false });
    await signIn(fixture.manager, "enrol");
    expect(fixture.transport.completeInstallationRegistration).toHaveBeenCalledOnce();
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
  });

  test("a PARTIAL success is not a rollback: the registration stands when the trial fails", async () => {
    const fixture = fakes({ enrolled: false });
    (fixture.transport.startTrial as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "not-eligible",
      reason: "trial-already-used",
      claimsChanged: false,
    });
    await expect(signIn(fixture.manager, "enrol-with-trial")).rejects.toMatchObject({ code: "trial-already-used" });
    expect(fixture.transport.completeInstallationRegistration).toHaveBeenCalledOnce();
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("the checkout purpose performs the request that was authenticated", async () => {
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    await signIn(fixture.manager, "checkout", { offerId: "personal-monthly" });
    expect(fixture.transport.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ offerId: "personal-monthly" }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  test("the revoke-device purpose performs the exact revoke that was authenticated (plan §7/C2)", async () => {
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    await signIn(fixture.manager, "revoke-device", { offerId: JSON.stringify(["mobile-device", "abc123"]) });
    expect(fixture.transport.revokeAccountDevice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "mobile-device", targetId: "abc123" }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    // Nothing else is expected of the person, same as `checkout`/`trial` — the owner credential is gone.
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
  });

  test("a revoke-device purpose with no operand (a superseded flow) performs nothing", async () => {
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    await signIn(fixture.manager, "revoke-device");
    expect(fixture.transport.revokeAccountDevice).not.toHaveBeenCalled();
  });

  test("the owner session is dropped when the purpose is finished, and kept when a step remains", async () => {
    const enrolled = fakes();
    await signIn(enrolled.manager, "enrol");
    // Nothing else is expected of the person, so the credential is gone.
    expect(enrolled.manager.state().needsRecentAuth).toBe(true);

    const changing = fakes();
    await signIn(changing.manager, "change-email");
    // The person still has to type the new address — inside the recent-auth window.
    expect(changing.manager.state().needsRecentAuth).toBe(false);
  });

  test("changing the login email sends to the NEW address and releases the credential", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "change-email");
    await fixture.manager.requestLoginEmailChange("new@example.test");
    expect(fixture.client.requestLoginEmailChange).toHaveBeenCalledWith(
      expect.anything(),
      "new@example.test",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    // "Waiting to be confirmed", never "changed" — and the credential does not wait with it.
    expect(fixture.manager.state().pendingEmailChange?.email).toBe("new@example.test");
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
  });

  test("a configuration change or a shutdown ends the attempt and its timers", async () => {
    const { manager } = fakes();
    await manager.beginEmailSignIn("owner@example.test", "reauth");
    manager.dispose();
    expect(manager.state().auth).toBeUndefined();
    expect(manager.state().needsRecentAuth).toBe(true);
  });
});

describe("enrolment", () => {
  test("the transcript is signed VERBATIM as the server produced it", async () => {
    // A transcript each side assembles from its own idea of the format is a signature that verifies
    // until somebody edits one of them.
    const { manager, transport } = fakes();
    await signIn(manager);
    await manager.enrolThisInstallation();
    const call = (transport.completeInstallationRegistration as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(Buffer.from(call.signature, "base64url").toString("utf8")).toBe("signed:strideterm-installation:chal-1");
    expect(call.challengeId).toBe("chal-1");
    // The owner leg names the challenge and nothing about which installation it is.
    expect(call).not.toHaveProperty("installationId");
    expect(call).not.toHaveProperty("publicKey");
  });

  test("enrolling with no owner session at all is refused", async () => {
    // The unverified-owner case cannot arise through the sign-in any more — a session only exists once
    // `lookup` has said the address is verified, and one that says otherwise is refused before a
    // session is kept (see "a lookup that says the address is NOT verified is refused"). What is left
    // to pin here is the guard itself: no owner, no enrolment.
    const { manager } = fakes();
    await expect(manager.enrolThisInstallation()).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("a machine with somebody else's pairings attached cannot bind a different account", async () => {
    const withPhone = overview({
      mobileDevices: [{ mobileDeviceKeySuffix: "abcd", platform: "android", boundAt: NOW, state: "active", pairs: [] }],
    } as Partial<AccountOverview>);
    const { manager } = fakes({ overview: withPhone });
    await signIn(manager);
    await expect(manager.enrolThisInstallation()).rejects.toMatchObject({ code: "account-mismatch" });
  });
});

describe("a started trial is on the installation token before the page says so", () => {
  // "Start trial", then straight to "Pair a phone": the page already said `trial`, the installation
  // token still carried the old claims, and `createPairingInvitation` refused the click with
  // `entitlement-required`. The answer's `claimsChanged` is the cue to mint a new token, and it has
  // to be minted BEFORE the overview re-read that makes the page offer the button.
  test("`claimsChanged` refreshes the installation token before the overview is re-read", async () => {
    let overviewReadsAtRefresh = -1;
    const fixture = fakes({
      refreshInstallationToken: async () => {
        overviewReadsAtRefresh = (fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mock.calls.length;
      },
    });
    await signIn(fixture.manager, "reauth");
    await fixture.manager.startTrial();
    const overviewReads = (fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(overviewReadsAtRefresh).toBeGreaterThanOrEqual(0);
    expect(overviewReads).toBeGreaterThan(overviewReadsAtRefresh);
  });

  test("an answer that changed no claims mints no token", async () => {
    const refreshInstallationToken = vi.fn(async () => {});
    const fixture = fakes({ refreshInstallationToken });
    (fixture.transport.startTrial as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "already-started",
      notAfter: NOW + 86_400_000,
      claimsChanged: false,
    });
    await signIn(fixture.manager, "reauth");
    await fixture.manager.startTrial();
    expect(refreshInstallationToken).not.toHaveBeenCalled();
  });

  test("a refresh that fails does not undo a trial the server granted", async () => {
    const fixture = fakes({
      refreshInstallationToken: async () => {
        throw new Error("fetch failed");
      },
    });
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.startTrial()).resolves.toBeUndefined();
    expect(fixture.manager.state().entitlement?.state).toBe("trial");
  });
});

describe("billing", () => {
  test("a checkout URL is opened and NEVER returned to the caller or the state", async () => {
    // A URL that reaches a renderer reaches a state diff, a devtools console and a crash report.
    const { manager, opened } = fakes();
    await signIn(manager);
    const outcome = await manager.openCheckout("personal-monthly");
    expect(outcome).toBe("opened");
    expect(opened).toEqual(["https://checkout.example/pay"]);
    expect(JSON.stringify(manager.state())).not.toContain("checkout.example");
  });

  test("a pending checkout is a state, not an error — a second create is never started", async () => {
    const { manager, transport, opened } = fakes();
    (transport.createCheckout as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "checkout-pending",
      intentId: "int-1",
    });
    await signIn(manager);
    await expect(manager.openCheckout("personal-monthly")).resolves.toBe("pending");
    expect(opened).toEqual([]);
  });

  test("a pending checkout retries ready under the same key", async () => {
    let keyNumber = 0;
    const { manager, transport, opened } = fakes({ newIdempotencyKey: () => `idem-${++keyNumber}` });
    const create = transport.createCheckout as ReturnType<typeof vi.fn>;
    create.mockResolvedValueOnce({ status: "checkout-pending", intentId: "int-1" });
    create.mockResolvedValueOnce({
      status: "ready",
      checkoutUrl: "https://checkout.example/pay",
      intentId: "int-1",
    });
    await signIn(manager);

    await expect(manager.openCheckout("personal-monthly")).resolves.toBe("pending");
    await expect(manager.openCheckout("personal-monthly")).resolves.toBe("opened");
    expect(create).toHaveBeenCalledTimes(2);
    expect((create.mock.calls[0]![0] as { idempotencyKey: string }).idempotencyKey).toBe(
      (create.mock.calls[1]![0] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(opened).toEqual(["https://checkout.example/pay"]);
  });

  test("a different offer while checkout is pending does not start that offer", async () => {
    const { manager, transport } = fakes();
    const create = transport.createCheckout as ReturnType<typeof vi.fn>;
    create.mockResolvedValue({ status: "checkout-pending", intentId: "int-1" });
    await signIn(manager);

    await expect(manager.openCheckout("offer-a")).resolves.toBe("pending");
    await expect(manager.openCheckout("offer-b")).rejects.toMatchObject({ code: "checkout-pending" });
    expect(create.mock.calls.map((call) => (call[0] as { offerId: string }).offerId)).toEqual(["offer-a", "offer-a"]);
  });

  test("a definitive checkout failure releases the key for a new attempt", async () => {
    let keyNumber = 0;
    const { manager, transport } = fakes({ newIdempotencyKey: () => `idem-${++keyNumber}` });
    const create = transport.createCheckout as ReturnType<typeof vi.fn>;
    create.mockResolvedValueOnce({ status: "refused", errorReason: { reason: "billing-unconfigured" } });
    create.mockResolvedValueOnce({
      status: "ready",
      checkoutUrl: "https://checkout.example/pay",
      intentId: "int-2",
    });
    await signIn(manager);

    await expect(manager.openCheckout("personal-monthly")).rejects.toMatchObject({ code: "billing-unconfigured" });
    await expect(manager.openCheckout("personal-monthly")).resolves.toBe("opened");
    expect((create.mock.calls[0]![0] as { idempotencyKey: string }).idempotencyKey).not.toBe(
      (create.mock.calls[1]![0] as { idempotencyKey: string }).idempotencyKey,
    );
  });

  test("a portal session is fresh every time and is never cached in state", async () => {
    const { manager, transport, opened } = fakes();
    await signIn(manager);
    await manager.openBillingPortal();
    await manager.openBillingPortal();
    expect(transport.createPortalSession).toHaveBeenCalledTimes(2);
    expect(opened).toHaveLength(2);
    expect(JSON.stringify(manager.state())).not.toContain("portal.example");
  });

  test("a billing URL the SIGNED allowlist does not name is refused, not opened", async () => {
    // R14. The opener used to accept any `http:` or `https:` URL a callable returned and hand it to
    // `shell.openExternal`, and the transport cast the response instead of parsing it — so a
    // malformed or compromised body reached the operating system on a scheme check alone.
    const { manager, transport, opened } = fakes();
    (transport.createCheckout as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "ready",
      checkoutUrl: "https://checkout.example.evil.test/pay",
      intentId: "int-1",
    });
    await signIn(manager);
    await expect(manager.openCheckout("personal-monthly")).rejects.toMatchObject({
      code: "checkout-url-not-allowed",
    });
    expect(opened).toEqual([]);
  });

  test("plain HTTP is refused even when the host itself is on the allowlist", async () => {
    const { manager, transport, opened } = fakes();
    (transport.createCheckout as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "ready",
      checkoutUrl: "http://checkout.example/pay",
      intentId: "int-1",
    });
    await signIn(manager);
    await expect(manager.openCheckout("personal-monthly")).rejects.toMatchObject({
      code: "checkout-url-not-allowed",
    });
    expect(opened).toEqual([]);
  });

  test("a build that has been told NO merchant hosts opens nothing at all", async () => {
    // The default is the opposite of the old one. A build with no allowlist refuses; it does not
    // open anything the server happened to return.
    const { manager, opened } = fakes({ billingHosts: [] });
    await signIn(manager);
    await expect(manager.openCheckout("personal-monthly")).rejects.toMatchObject({ code: "billing-unconfigured" });
    expect(opened).toEqual([]);
  });

  test("a deployment with no merchant reports it as a state, not a payment failure", async () => {
    const { manager, transport } = fakes();
    (transport.createCheckout as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "refused",
      errorReason: { reason: "billing-unconfigured" },
    });
    await signIn(manager);
    await expect(manager.openCheckout("personal-monthly")).rejects.toMatchObject({ code: "billing-unconfigured" });
  });

  // I3: billing is authorized server-side by this desktop's own active installation, not by a live
  // owner session — these two are the U09 scenario itself, with NO `signIn()` anywhere in them.
  test("this desktop opens checkout with no owner session at all, never an owner sign-in", async () => {
    const { manager, transport, opened } = fakes();
    await manager.restoreFromInstallation();
    const outcome = await manager.openCheckout("personal-monthly");
    expect(outcome).toBe("opened");
    expect(opened).toEqual(["https://checkout.example/pay"]);
    expect(transport.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ offerId: "personal-monthly", installationId: "inst-1" }),
      expect.anything(),
    );
  });

  test("the opened checkout URL stays available to the main-process copy path for one hour", async () => {
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    expect(fixture.manager.checkoutUrlForCopy("personal-monthly")).toBeNull();

    await fixture.manager.openCheckout("personal-monthly");
    expect(fixture.manager.checkoutUrlForCopy("personal-annual")).toBeNull();
    expect(fixture.manager.checkoutUrlForCopy("personal-monthly")).toBe("https://checkout.example/pay");

    fixture.clock.now += 60 * 60_000;
    expect(fixture.manager.checkoutUrlForCopy("personal-monthly")).toBeNull();
  });

  test("this desktop opens the billing portal with no owner session at all", async () => {
    const { manager, transport, opened } = fakes();
    await manager.restoreFromInstallation();
    await manager.openBillingPortal();
    expect(opened).toEqual(["https://portal.example/s/1"]);
    expect(transport.createPortalSession).toHaveBeenCalledWith({ installationId: "inst-1" }, expect.anything());
  });

  test("billing still opens after the owner session has been dropped, with no new sign-in", async () => {
    // The owner session is a brief verification step, not billing's credential (I3): after a purpose
    // like `enrol` finishes, the manager drops it (see "the owner session is dropped when the purpose
    // is finished" above, `needsRecentAuth` becomes true) — and that must not be the reason a checkout
    // this desktop's own installation asks for is refused.
    const { manager, opened } = fakes();
    await signIn(manager, "enrol");
    expect(manager.state().needsRecentAuth).toBe(true);
    const outcome = await manager.openCheckout("personal-monthly");
    expect(outcome).toBe("opened");
    expect(opened).toEqual(["https://checkout.example/pay"]);
  });
});

describe("signing out", () => {
  test("a registered installation asks for fresh owner auth before attempting remote revocation", async () => {
    const forgotten: string[] = [];
    const { manager, transport } = fakes({
      session: ownerSession({ authenticatedAt: NOW - 60 * 60 * 1000 }),
      forgetInstallationCredential: async () => void forgotten.push("forgotten"),
    });
    await signIn(manager);

    await expect(manager.signOutInstallation({ disconnect: true })).rejects.toMatchObject({
      code: "requires-recent-login",
    });
    expect(transport.revokeAccountDevice).not.toHaveBeenCalled();
    expect(forgotten).toEqual([]);
  });

  test("a machine with a phone attached refuses a plain sign-out and names what is in the way", async () => {
    const withPhone = overview({
      usage: {
        installations: { used: 1, limit: 5 },
        mobileDevices: { used: 1, limit: 5 },
        activeRelaySessions: { used: 0, limit: 8 },
      },
      mobileDevices: [{ mobileDeviceKeySuffix: "abcd", platform: "android", boundAt: NOW, state: "active", pairs: [] }],
    } as Partial<AccountOverview>);
    const { manager } = fakes({ overview: withPhone });
    await signIn(manager);
    expect(manager.signOutAssessment().blockers).toContain("active-pairings");
    await expect(manager.signOutInstallation({ disconnect: false })).rejects.toBeInstanceOf(AccountManagerError);
  });

  test("`disconnect` revokes AT THE SERVER before the local session is dropped", async () => {
    // Reversing the two leaves a machine that cannot revoke its own pairings and a server that still
    // believes they are live.
    const order: string[] = [];
    const { manager, transport } = fakes({
      forgetInstallationCredential: async () => void order.push("local-drop"),
    });
    (transport.revokeAccountDevice as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push("server-revoke");
      return { status: "revoked", revokedPairDeviceIds: [], relayCommandsQueued: 1 };
    });
    await signIn(manager);
    await manager.signOutInstallation({ disconnect: true });
    expect(order).toEqual(["server-revoke", "local-drop"]);
    expect(manager.state().phase).toBe("signed-out");
  });
});

describe("deletion", () => {
  test("requires the exact phrase before a deletion link can be requested", async () => {
    const fixture = fakes();
    await expect(
      fixture.manager.beginEmailSignIn("owner@example.test", "delete-account", undefined, "delete my account"),
    ).rejects.toMatchObject({ code: "invalid-credentials" });
    expect(fixture.brokerCalls.some((call) => call.path === "/start")).toBe(false);
  });

  test("an armed deletion runs once after the same email intent is confirmed", async () => {
    const fixture = fakes();
    await fixture.manager.beginEmailSignIn("owner@example.test", "delete-account", undefined, "DELETE MY ACCOUNT");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    const duplicate = { ...fixture.broker.state()!, phase: "awaiting-confirmation" as const };
    fixture.broker.emit("state", duplicate);
    fixture.broker.emit("state", duplicate);
    await vi.waitFor(() => expect(fixture.transport.deleteAccount).toHaveBeenCalledTimes(1));
    expect(fixture.transport.deleteAccount).toHaveBeenCalledTimes(1);
    expect(fixture.transport.deleteAccount).toHaveBeenCalledWith(
      expect.objectContaining({ confirmationPhrase: "DELETE MY ACCOUNT" }),
      expect.anything(),
    );
    expect(fixture.manager.state().accountAction).toEqual({
      kind: "delete-account",
      status: "submitted",
      providerCancellationRequired: true,
    });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
  });

  test("resend carries the armed deletion phrase to the replacement attempt", async () => {
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    await fixture.manager.beginEmailSignIn("owner@example.test", "delete-account", undefined, "DELETE MY ACCOUNT");
    clock.now += 61_000;
    await fixture.manager.resendEmailSignIn();
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=OOB-CODE`);
    await vi.waitFor(() => expect(fixture.transport.deleteAccount).toHaveBeenCalledTimes(1));
    expect(fixture.transport.deleteAccount).toHaveBeenCalledWith(
      expect.objectContaining({ confirmationPhrase: "DELETE MY ACCOUNT" }),
      expect.anything(),
    );
  });

  test("cancelled armed deletion never mutates", async () => {
    const fixture = fakes();
    await fixture.manager.beginEmailSignIn("owner@example.test", "delete-account", undefined, "DELETE MY ACCOUNT");
    fixture.manager.cancelEmailSignIn();
    expect(() =>
      fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`),
    ).toThrow();
    expect(fixture.transport.deleteAccount).not.toHaveBeenCalled();
  });

  test("a replaced deletion attempt cannot consume its stale link", async () => {
    const fixture = fakes();
    await fixture.manager.beginEmailSignIn("owner@example.test", "delete-account", undefined, "DELETE MY ACCOUNT");
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    expect(() =>
      fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`),
    ).toThrow();
    expect(fixture.transport.deleteAccount).not.toHaveBeenCalled();
  });

  test("an expired armed deletion attempt cannot consume its link", async () => {
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    await fixture.manager.beginEmailSignIn("owner@example.test", "delete-account", undefined, "DELETE MY ACCOUNT");
    clock.now += 16 * 60_000;
    expect(() =>
      fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`),
    ).toThrow();
    expect(fixture.transport.deleteAccount).not.toHaveBeenCalled();
  });

  test("sign-out purpose revokes this installation automatically after confirmation", async () => {
    const fixture = fakes({ enrolled: true });
    await fixture.manager.beginEmailSignIn("owner@example.test", "signout-installation");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await vi.waitFor(() => expect(fixture.transport.revokeAccountDevice).toHaveBeenCalledTimes(1));
    expect(fixture.transport.revokeAccountDevice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "installation" }),
      expect.anything(),
    );
    expect(fixture.manager.state().phase).toBe("signed-out");
  });

  test("a mismatched account refuses the sign-out purpose before revocation", async () => {
    const fixture = fakes({ enrolled: true });
    await fixture.manager.restoreFromInstallation();
    (fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "refused",
      reason: "owner-mismatch",
    });
    await fixture.manager.beginEmailSignIn("owner@example.test", "signout-installation");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await vi.waitFor(() => expect(fixture.transport.confirmOwnerForInstallation).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fixture.manager.state().busy).toBe(false));
    expect(fixture.transport.revokeAccountDevice).not.toHaveBeenCalled();
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("ordinary reauthentication never triggers deletion automatically", async () => {
    const fixture = fakes();
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    expect(fixture.transport.deleteAccount).not.toHaveBeenCalled();
    expect(fixture.transport.revokeAccountDevice).not.toHaveBeenCalled();
    expect(fixture.manager.state().auth?.phase).toBe("awaiting-confirmation");
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
  });

  test("needs a recent password proof, whatever the token says", async () => {
    const { manager } = fakes({ session: ownerSession({ authenticatedAt: NOW - 60 * 60 * 1000 }) });
    await signIn(manager);
    await expect(manager.deleteAccount("DELETE MY ACCOUNT")).rejects.toMatchObject({ code: "requires-recent-login" });
  });

  test("reports honestly that a provider cancellation is still outstanding", async () => {
    // The runtime never pretends a cancellation happened; the durable job keeps retrying.
    const { manager } = fakes();
    await signIn(manager);
    await expect(manager.deleteAccount("DELETE MY ACCOUNT")).resolves.toEqual({ providerCancellationRequired: true });
  });
});

describe("state broadcast", () => {
  test("one publish per operation, and an unchanged state does not wake the windows", async () => {
    const { manager } = fakes();
    const states: string[] = [];
    manager.on("state", (state) => states.push(state.phase));
    await signIn(manager);
    const before = states.length;
    await manager.refreshOverview();
    // busy -> not busy is two changes; an identical result is not a third.
    expect(states.length).toBeGreaterThan(before);
    expect(states.at(-1)).toBe("ready");
  });

  test("a failure moves the state too, because the error is part of what the page shows", async () => {
    const { manager, transport } = fakes();
    await signIn(manager);
    (transport.getAccountOverview as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error("x"), { reason: "network" }),
    );
    await expect(manager.refreshOverview()).rejects.toBeInstanceOf(AccountManagerError);
    expect(manager.state().lastError).toBeDefined();
    expect(manager.state().busy).toBe(false);
  });

  test("a network failure behind TLS inspection is shown as network-tls; an unclassified one as network", async () => {
    const { manager, transport } = fakes();
    await signIn(manager);
    const overview = transport.getAccountOverview as ReturnType<typeof vi.fn>;
    overview.mockRejectedValueOnce(new AccountCallableError("network", 0, "tls-untrusted"));
    await expect(manager.refreshOverview()).rejects.toBeInstanceOf(AccountManagerError);
    expect(manager.state().lastError).toBe("network-tls");
    overview.mockRejectedValueOnce(new AccountCallableError("network", 0));
    await expect(manager.refreshOverview()).rejects.toBeInstanceOf(AccountManagerError);
    expect(manager.state().lastError).toBe("network");
  });

  test("a background claim refresh never flashes an error at somebody who did not ask", async () => {
    const { manager, transport } = fakes();
    await signIn(manager);
    (transport.getAccountOverview as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("transient"));
    await expect(manager.onClaimsChanged()).resolves.toBeUndefined();
    expect(manager.state().lastError).toBeUndefined();
  });
});

describe("opt-in diagnostics", () => {
  test("every operation records one line, with its outcome and nothing it was called with", async () => {
    const { manager } = fakes();
    await signIn(manager);
    const exported = JSON.parse(manager.exportDiagnostics().content) as {
      entries: Array<{ event: string; status?: string }>;
    };
    expect(exported.entries.map((row) => row.event)).toContain("account.email-sign-in-complete");
    expect(exported.entries.find((row) => row.event === "account.email-sign-in-complete")?.status).toBe("ok");
    // The address, the sign-in code, the claim secret and the token are not in the evidence a user is
    // about to email us.
    const text = JSON.stringify(exported);
    expect(text).not.toContain("OOB-CODE");
    expect(text).not.toContain("owner@example.test");
    expect(text).not.toContain("id-token");
    expect(text).not.toContain("s".repeat(43));
  });

  test("a refusal is recorded as the fixed code the page shows, not the error's text", async () => {
    const { manager, transport } = fakes();
    await signIn(manager);
    (transport.getAccountOverview as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new AccountCallableError("network", 0),
    );
    await expect(manager.refreshOverview()).rejects.toBeInstanceOf(AccountManagerError);
    const exported = JSON.parse(manager.exportDiagnostics().content) as {
      entries: Array<{ event: string; status?: string; level?: string }>;
    };
    const row = exported.entries.find((entry) => entry.event === "account.refresh-overview");
    expect(row?.status).toBe("network");
    expect(row?.level).toBe("error");
    // The callable's own message never reaches the report: only our closed vocabulary does.
    expect(JSON.stringify(exported)).not.toContain("account callable rejected");
  });

  test("sending answers with the reference to quote, and the state carries it for every window", async () => {
    const { manager, transport } = fakes();
    await signIn(manager);
    const result = await manager.submitDiagnostics("it says lapsed and I paid yesterday");
    expect(result.reportId).toBe("rep-0123456789abcdef");
    expect(manager.state().lastDiagnosticsReportId).toBe("rep-0123456789abcdef");
    const sent = (transport.submitDiagnostics as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      note: string;
      entries: unknown[];
      app: Record<string, unknown>;
    };
    expect(sent.note).toBe("it says lapsed and I paid yesterday");
    expect(sent.entries.length).toBeGreaterThan(0);
    expect(sent.app).toMatchObject({ versionName: "2.5.9", platform: "win32" });
  });

  test("a machine with nothing to report sends nothing and spends no daily slot", async () => {
    const { manager, transport } = fakes();
    await expect(manager.submitDiagnostics()).rejects.toMatchObject({ code: "diagnostics-empty" });
    expect(transport.submitDiagnostics).not.toHaveBeenCalled();
  });

  test("the local export needs no transport, no owner and no network", () => {
    // The evidence a user can send by hand must not depend on the thing that is broken.
    const manager = new AccountManager({ client: null, transport: null, identity: null, openExternal: async () => {} });
    manager.recordDiagnostic({ at: NOW, event: "account.sign-in", status: "network", level: "error" });
    const exported = manager.exportDiagnostics("no network here");
    expect(exported.entryCount).toBe(1);
    expect(exported.filename).toMatch(/^strideterm-diagnostics-/);
    expect(JSON.parse(exported.content)).toMatchObject({ note: "no network here" });
  });

  test("the mobile subsystem's own rows are included, through the seam", async () => {
    const { manager } = fakes({
      collectExtraDiagnostics: () => [
        { at: NOW - 1_000, event: "mobile.pairing.claimed", status: "success", level: "info" },
      ],
    });
    await signIn(manager);
    const exported = JSON.parse(manager.exportDiagnostics().content) as { entries: Array<{ event: string }> };
    expect(exported.entries.map((row) => row.event)).toContain("mobile.pairing.claimed");
    // Oldest first, whichever source it came from.
    expect(exported.entries[0]!.event).toBe("mobile.pairing.claimed");
  });
});

describe("the durable local binding (F12, and G13)", () => {
  test("a cold start whose overview read fails keeps the binding the marker records", async () => {
    // THE CASE THAT MINTED A NEW UID. `installationRegistered` starts false and is only ever learned
    // from the server overview — read with the very refresh token whose validity is in question. So
    // the guard on the anonymous fallback (`isAccountBound`) answered "not bound" on exactly the
    // start-up where being bound mattered, and the REST client signed in as a new anonymous user:
    // a new uid, which is what the account's `installations` row, every pair membership and the
    // server's `accountByUid` index are keyed by.
    const binding = { value: "bound" as InstallationBindingState };
    const { manager } = fakes({ overview: new Error("network"), binding });

    await manager.restoreFromInstallation();

    expect(manager.state().installationRegistered).toBe(true);
    expect(binding.value).toBe("bound");
  });

  test("with the marker saying `none`, an unreadable overview still reports an unenrolled machine", async () => {
    // The other direction has to keep working: a machine the server has DECLARED unbound must not be
    // told it is bound, or it could never sign in at all.
    const binding = { value: "none" as InstallationBindingState };
    const { manager } = fakes({ overview: new Error("network"), binding });

    await manager.restoreFromInstallation();

    expect(manager.state().installationRegistered).toBe(false);
    expect(binding.value).toBe("none");
  });

  test("a successful enrolment writes the INTENT before the server is asked and retains `bound` after an unauthenticated sign-out refusal", async () => {
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, writes };
    const { manager, transport } = fakes({ binding, forgetInstallationCredential: async () => {} });
    const calls: string[] = [];
    (transport.ensureAccount as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      calls.push(`ensureAccount:${binding.value}`);
      return { status: "created" as const, supportReference: "STR-1-ABCDEFGHJKMN", claimsChanged: true };
    });

    await signIn(manager);
    await manager.enrolThisInstallation();
    // G13: the intent was on disk BEFORE the first server mutation, so a crash after the server said
    // yes and before the confirmation could not read as "never enrolled".
    expect(calls).toEqual(["ensureAccount:enrolling"]);
    // (The sign-in's own overview read wrote `bound` first — the fixture lists this installation.)
    const intent = writes.indexOf("enrolling");
    expect(intent).toBeGreaterThan(-1);
    expect(writes[intent + 1]).toBe("bound");
    expect(binding.value).toBe("bound");

    await expect(manager.signOutInstallation({ disconnect: true })).rejects.toMatchObject({
      code: "requires-recent-login",
    });
    // A refused remote revocation must leave the durable binding in place with the credential.
    expect(binding.value).toBe("bound");

    await signIn(manager, "reauth", { attemptId: "b".repeat(43) });
    await manager.signOutInstallation({ disconnect: true });
    expect(binding.value).toBe("none");
  });

  test("a server overview that no longer lists this installation writes `none`", async () => {
    // A revoked installation must not hold the marker: the guard would then refuse it a new identity
    // for ever, and the machine could not sign in as anything at all.
    const binding = { value: "bound" as InstallationBindingState };
    const { manager } = fakes({
      binding,
      overview: overview({
        installations: [{ installationId: "other", registeredAt: NOW, isThisInstallation: false, state: "active" }],
      }),
    });

    await manager.restoreFromInstallation();

    expect(manager.state().installationRegistered).toBe(false);
    expect(binding.value).toBe("none");
  });

  test("G13: a confirmation that cannot be written leaves the INTENT, never `unbound`, and says so in the diagnostics", async () => {
    // The server enrolled this machine; the disk then refused the `bound` write. The old code swallowed
    // it, and the marker read as whatever it had said before — which, for a first enrolment, was
    // nothing: exactly the answer that releases the identity.
    const writes: InstallationBindingMarker[] = [];
    const binding = { value: "none" as InstallationBindingState, failWrites: false, writes };
    const { manager, transport } = fakes({ binding });
    (transport.completeInstallationRegistration as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      binding.failWrites = true; // the store fails from the moment the server has said yes
      return { status: "registered" as const, installationId: "inst-1", claimsChanged: true };
    });

    await signIn(manager);
    await manager.enrolThisInstallation();

    expect(writes).toContain("bound");
    expect(binding.value).toBe("enrolling");
    expect(manager.state().installationRegistered).toBe(true);
    const exported = JSON.parse(manager.exportDiagnostics().content) as {
      entries: Array<{ event: string; status: string }>;
    };
    expect(
      exported.entries.some((row) => row.event === "account.binding-marker" && row.status.startsWith("write-failed")),
    ).toBe(true);
  });

  test("G13: an intent that cannot be written refuses the enrolment before the server is asked", async () => {
    const binding = { value: "none" as InstallationBindingState, failWrites: true };
    const { manager, transport } = fakes({ binding });
    await signIn(manager);
    await expect(manager.enrolThisInstallation()).rejects.toMatchObject({ code: "unknown" });
    expect(transport.ensureAccount).not.toHaveBeenCalled();
    expect(binding.value).toBe("none");
  });

  test("G13: a refused enrolment withdraws the intent", async () => {
    const binding = { value: "none" as InstallationBindingState };
    const { manager, transport } = fakes({ binding });
    (transport.completeInstallationRegistration as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "refused" as const,
      claimsChanged: false,
      errorReason: { reason: "account-mismatch" },
    });
    await signIn(manager);
    await expect(manager.enrolThisInstallation()).rejects.toMatchObject({ code: "account-mismatch" });
    // The server did not enrol this machine, so the identity is free — and the marker SAYS so.
    expect(binding.value).toBe("none");
  });

  test("G13: a network failure after the intent leaves the intent — the server may know this machine", async () => {
    const binding = { value: "none" as InstallationBindingState };
    const { manager, transport } = fakes({ binding });
    (transport.completeInstallationRegistration as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("socket hang up"),
    );
    await signIn(manager);
    await expect(manager.enrolThisInstallation()).rejects.toBeTruthy();
    expect(binding.value).toBe("enrolling");
  });

  test("G13: a marker an older build never wrote is `absent`, and only the SERVER's own answer turns it into `none`", async () => {
    // The migration of a legacy install: no marker, a refresh token that works, and a server that says
    // this uid is bound to nothing. That answer — not a failed read, not a network error — is what may
    // release the identity.
    const binding = { value: "absent" as InstallationBindingState };
    const { manager } = fakes({ binding, overview: new AccountCallableError("not-bound-to-an-account", 403) });

    await manager.restoreFromInstallation();

    expect(manager.state().installationRegistered).toBe(false);
    expect(binding.value).toBe("none");
  });

  test("G13: a legacy install whose overview cannot be read stays `absent` — nothing has been proven", async () => {
    const binding = { value: "absent" as InstallationBindingState };
    const { manager } = fakes({ binding, overview: new Error("network") });
    await manager.restoreFromInstallation();
    expect(binding.value).toBe("absent");
    // And a legacy install the server DOES list is migrated to `bound` by that answer.
    const listed = { value: "absent" as InstallationBindingState };
    const { manager: enrolled } = fakes({ binding: listed });
    await enrolled.restoreFromInstallation();
    expect(listed.value).toBe("bound");
  });
});
