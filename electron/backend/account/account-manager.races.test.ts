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
import { AccountManagerError } from "./account-manager.js";
import { type SignInPurpose } from "./email-signin-broker.js";
import type { InstallationBindingMarker } from "./account-binding.js";
import { AccountAuthError, type OwnerSession } from "./account-client.js";
import { AccountCallableError, type AccountTransport } from "./account-transport.js";
import type { AccountOverview } from "../mobile/mobile-schemas.js";
import {
  fakes,
  FIRST_ATTEMPT_ID,
  AUTHLINK,
  ownerSession,
  NOW,
  signIn,
  heldAnswer,
  overview,
} from "../../../test/helpers/account-manager-harness.js";

vi.mock("../logger.js", async () => (await import("../../../test/helpers/account-manager-mocks.js")).mockLogger());

// ---------------------------------------------------------------------------
// F01 — a completion belongs to ONE attempt, and a held answer proves it
// ---------------------------------------------------------------------------
//
// WHY EVERY TEST HERE HOLDS A RESPONSE. The bug F01 describes cannot happen quickly: it needs
// something to arrive AFTER the person has cancelled, resent or closed the app, and a fake that
// resolves immediately never leaves that window open. So each of these stops the flow at one await,
// does the thing that abandons it, and only then lets the answer through.
describe("a late answer belongs to the attempt that asked for it (F01)", () => {
  /** A promise a test resolves when it chooses. What "a held response" means here. */
  function held<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /**
   * Holds ONE fake's answer, and says when the flow arrived at it.
   *
   * `entered` is what makes "a cancel during the lookup" mean the lookup rather than "a cancel some
   * time earlier that happened to be before it": without it the test cancels while the flow is still
   * two awaits upstream, and the case it claims to cover is never reached.
   */
  function gateOn<T>(fake: ReturnType<typeof vi.fn>): {
    entered: Promise<void>;
    resolve: (value: T) => void;
  } {
    const entry = held<void>();
    const answer = held<T>();
    fake.mockImplementation(() => {
      entry.resolve(undefined);
      return answer.promise;
    });
    return { entered: entry.promise, resolve: answer.resolve };
  }

  /** Asks for a link and hands the link over, WITHOUT confirming. The caller drives the rest. */
  async function upToTheLink(
    fixture: ReturnType<typeof fakes>,
    purpose: SignInPurpose,
    attemptId = FIRST_ATTEMPT_ID,
  ): Promise<void> {
    await fixture.manager.beginEmailSignIn("owner@example.test", purpose);
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${attemptId}&oobCode=OOB-CODE`);
  }

  test("a CANCEL during the redemption sets no session, runs no mutation, and leaves the new attempt alone", async () => {
    const fixture = fakes({ enrolled: false });
    const gate = gateOn<OwnerSession>(fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "enrol-with-trial");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    // The person changes their mind, then starts again.
    fixture.manager.cancelEmailSignIn();
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");

    // ...and only now does Firebase answer the FIRST attempt.
    gate.resolve(ownerSession());
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });

    // Nothing was signed in, nothing was registered, no trial was started.
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    expect(fixture.transport.completeInstallationRegistration).not.toHaveBeenCalled();
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
    // And the NEW attempt is untouched: it is still waiting, and the old flow's cleanup did not
    // acknowledge it away.
    expect(fixture.manager.state().auth?.phase).toBe("awaiting-link");
    expect(fixture.brokerCalls.filter((call) => call.path === "/ack")).toHaveLength(0);
  });

  test("a RESEND during the redemption is the same rule, and the resent attempt survives it", async () => {
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    const gate = gateOn<OwnerSession>(fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "reauth");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    clock.now += 61_000; // past the resend cooldown
    await fixture.manager.resendEmailSignIn();
    gate.resolve(ownerSession());
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });

    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    // The SECOND attempt is the one on screen, and it is still confirmable — which it would not be if
    // the first flow's `broker.finish()` had ended "whatever is current".
    expect(fixture.manager.state().auth?.phase).toBe("awaiting-link");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=SECOND`);
    expect(fixture.manager.state().auth?.phase).toBe("awaiting-confirmation");
  });

  test("a DISPOSE during the redemption abandons it, and no owner session appears afterwards", async () => {
    // A configuration change is the case that matters: an attempt started against one Firebase project
    // must not finish against another.
    const fixture = fakes();
    const gate = gateOn<OwnerSession>(fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "reauth");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    fixture.manager.dispose();
    gate.resolve(ownerSession());
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().auth).toBeUndefined();
  });

  test("a cancel during the LOOKUP leaves no owner session and no retention", async () => {
    const fixture = fakes();
    const gate = gateOn<{ uid: string; email: string; emailVerified: boolean }>(
      fixture.client.lookup as ReturnType<typeof vi.fn>,
    );
    await upToTheLink(fixture, "reauth");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    fixture.manager.cancelEmailSignIn();
    gate.resolve({ uid: "owner-uid", email: "owner@example.test", emailVerified: true });
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("a cancel during the OWNER CHECK stops the follow-up action", async () => {
    const fixture = fakes();
    // The owner check only happens for a machine the server already knows, so the fixture is restored
    // first — the same order a real desktop starts in.
    await fixture.manager.restoreFromInstallation();
    const gate = gateOn<{ status: "confirmed" }>(
      fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>,
    );
    await upToTheLink(fixture, "checkout");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    fixture.manager.cancelEmailSignIn();
    gate.resolve({ status: "confirmed" });
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.transport.createCheckout).not.toHaveBeenCalled();
    expect(fixture.opened).toHaveLength(0);
  });

  test("a double-clicked confirmation redeems the code exactly once", async () => {
    // Plan §6: "Souběh pollingu, vložení odkazu a dvojkliku smí spustit právě jeden lokální požadavek
    // na uplatnění daného kódu."
    const fixture = fakes();
    const gate = gateOn<OwnerSession>(fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "reauth");
    const first = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    const second = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    gate.resolve(ownerSession());
    await first;
    await second;
    expect(fixture.client.completeEmailSignIn).toHaveBeenCalledOnce();
  });

  test("a redemption still unwinding does not swallow the confirmation of the NEXT attempt", async () => {
    // The reason the guard is keyed by attempt id rather than being one boolean: a single `redeeming`
    // flag made `confirmEmailSignIn()` a silent no-op for the new attempt while the abandoned one was
    // still waiting for Firebase — on the one button a person would press next.
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    const entry = held<void>();
    const answer = held<OwnerSession>();
    const complete = fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>;
    complete.mockImplementationOnce(() => {
      entry.resolve(undefined);
      return answer.promise;
    });
    const gate = { entered: entry.promise, resolve: answer.resolve };
    await upToTheLink(fixture, "reauth");
    const abandoned = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    clock.now += 61_000;
    await fixture.manager.resendEmailSignIn();
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=SECOND`);
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");

    gate.resolve(ownerSession());
    expect(await abandoned).toMatchObject({ code: "sign-in-superseded" });
    // The late one did not undo the sign-in that succeeded.
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
  });

  test("a mutation the SERVER already performed is not pretended to be rolled back", async () => {
    // The plan's own words: "Již serverem provedenou mutaci nepředstírat jako vrácenou zpět. Zastavit
    // další kroky a zachovat pravdivý stav částečného výsledku." The registration below has completed
    // at the server when the flow is abandoned, so the machine stays registered — and nothing tries to
    // revoke it to make the local state match the intention that was cancelled.
    const fixture = fakes({ enrolled: false, binding: { value: "absent", writes: [] } });
    const gate = gateOn<{ status: "started"; notAfter: number; claimsChanged: boolean }>(
      fixture.transport.startTrial as ReturnType<typeof vi.fn>,
    );
    await upToTheLink(fixture, "enrol-with-trial");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    // The registration is done by the time the trial is in flight.
    expect(fixture.transport.completeInstallationRegistration).toHaveBeenCalledOnce();

    fixture.manager.cancelEmailSignIn();
    gate.resolve({ status: "started", notAfter: NOW + 1000, claimsChanged: true });
    await completing;

    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(fixture.binding?.value).toBe("bound");
    expect(fixture.transport.revokeAccountDevice).not.toHaveBeenCalled();
  });

  test("the operand is the one the flow pinned, not whatever a newer attempt put there", async () => {
    const fixture = fakes();
    const gate = gateOn<OwnerSession>(fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>);
    await fixture.manager.beginEmailSignIn("owner@example.test", "checkout", "offer-first");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    // A second sign-in for a DIFFERENT offer replaces the pending one.
    await fixture.manager.beginEmailSignIn("owner@example.test", "checkout", "offer-second");
    gate.resolve(ownerSession());
    await completing;
    // The abandoned flow bought nothing at all — and certainly not the other offer.
    expect(fixture.transport.createCheckout).not.toHaveBeenCalled();
  });

  test("a revoke-device operand is the one THIS flow pinned, not a newer one's", async () => {
    const fixture = fakes();
    const gate = gateOn<OwnerSession>(fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>);
    await fixture.manager.beginEmailSignIn(
      "owner@example.test",
      "revoke-device",
      JSON.stringify(["installation", "old-installation"]),
    );
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    // A second sign-in for a DIFFERENT revoke target replaces the pending one.
    await fixture.manager.beginEmailSignIn(
      "owner@example.test",
      "revoke-device",
      JSON.stringify(["installation", "new-installation"]),
    );
    gate.resolve(ownerSession());
    await completing;
    // The abandoned flow revoked nothing at all — and certainly not the other target.
    expect(fixture.transport.revokeAccountDevice).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// F02 — a candidate session cannot escape a failed verification
// ---------------------------------------------------------------------------
describe("a failed verification leaves no usable owner session (F02)", () => {
  /** Every purpose whose successful completion is allowed to RETAIN the owner credential. */
  const RETENTION_PURPOSES: SignInPurpose[] = ["reauth", "change-email", "delete-account"];

  test("an EXCEPTION in the lookup — not the handled network branch — leaves nothing behind", async () => {
    // The exact hole the finding names: the session was assigned to `this.owner` and retained before
    // the checks, and only the handled `AccountAuthError("network")` path dropped it again. A
    // `TypeError` out of a malformed response, or any other throw, left a retained owner session and a
    // UI reporting a fresh authentication.
    for (const purpose of RETENTION_PURPOSES) {
      const fixture = fakes();
      (fixture.client.lookup as ReturnType<typeof vi.fn>).mockRejectedValue(new TypeError("cannot read properties"));
      await expect(signIn(fixture.manager, purpose)).rejects.toBeInstanceOf(AccountManagerError);
      expect(fixture.manager.state().ownerEmail, purpose).toBeUndefined();
      expect(fixture.manager.state().needsRecentAuth, purpose).toBe(true);
      await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
    }
  });

  test("a REPEATED network failure in the lookup leaves nothing behind either", async () => {
    for (const purpose of RETENTION_PURPOSES) {
      const fixture = fakes();
      (fixture.client.lookup as ReturnType<typeof vi.fn>).mockRejectedValue(
        new (await import("./account-client.js")).AccountAuthError("network", "down"),
      );
      await expect(signIn(fixture.manager, purpose)).rejects.toMatchObject({ code: "network" });
      expect(fixture.manager.state().ownerEmail, purpose).toBeUndefined();
      expect(fixture.manager.state().needsRecentAuth, purpose).toBe(true);
    }
  });

  test("an exhausted OWNER CHECK leaves nothing behind, and keeps the binding and the overview", async () => {
    // "Vazba a přehled instalace zůstávají zachované" — a failed owner check is a failed CHECK, not a
    // reason to forget which account this machine belongs to.
    for (const purpose of RETENTION_PURPOSES) {
      const fixture = fakes({ binding: { value: "bound", writes: [] } });
      await fixture.manager.restoreFromInstallation();
      (fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockRejectedValue(
        new AccountCallableError("network", 0),
      );
      await expect(signIn(fixture.manager, purpose)).rejects.toMatchObject({ code: "network" });
      expect(fixture.manager.state().ownerEmail, purpose).toBeUndefined();
      expect(fixture.manager.state().needsRecentAuth, purpose).toBe(true);
      expect(fixture.manager.state().installationRegistered, purpose).toBe(true);
      expect(fixture.manager.state().overview, purpose).toBeDefined();
      expect(fixture.binding?.value, purpose).toBe("bound");
    }
  });

  test("a REFUSED owner check leaves nothing behind, for every retention purpose", async () => {
    for (const purpose of RETENTION_PURPOSES) {
      const fixture = fakes();
      await fixture.manager.restoreFromInstallation();
      (fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockResolvedValue({
        status: "refused",
        reason: "not-the-owner",
      });
      await expect(signIn(fixture.manager, purpose)).rejects.toMatchObject({ code: "account-mismatch" });
      expect(fixture.manager.state().ownerEmail, purpose).toBeUndefined();
      expect(fixture.manager.state().needsRecentAuth, purpose).toBe(true);
    }
  });

  test("after a failed verification, a change of address does not proceed", async () => {
    // The consequence the finding is really about: `requestLoginEmailChange()` used the held token
    // directly against Firebase, with no new check of the binding.
    const fixture = fakes();
    await fixture.manager.restoreFromInstallation();
    (fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "refused",
      reason: "not-the-owner",
    });
    await expect(signIn(fixture.manager, "change-email")).rejects.toMatchObject({ code: "account-mismatch" });
    await expect(fixture.manager.requestLoginEmailChange("new@example.test")).rejects.toMatchObject({
      code: "invalid-credentials",
    });
    expect(fixture.client.requestLoginEmailChange).not.toHaveBeenCalled();
  });

  test("a FAILED change of address still ends the owner session", async () => {
    // The release used to be the statement after `await this.run(...)`, which a throw skips — so a
    // network failure here left the credential held and the UI showing a fresh authentication.
    const fixture = fakes();
    await signIn(fixture.manager, "change-email");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);
    (fixture.client.requestLoginEmailChange as ReturnType<typeof vi.fn>).mockRejectedValue(
      new (await import("./account-client.js")).AccountAuthError("network", "down"),
    );
    await expect(fixture.manager.requestLoginEmailChange("new@example.test")).rejects.toMatchObject({
      code: "network",
    });
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("CANCELLING releases the retention a sign-in opened", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    expect(fixture.manager.state().needsRecentAuth).toBe(false);
    fixture.manager.cancelEmailSignIn();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("a token whose auth_time the desktop cannot prove signs in but authorises nothing", async () => {
    // F08 at the manager: the session is real — the server accepted the code — but the desktop cannot
    // say when the person authenticated, so it asks again rather than offering the destructive door.
    const fixture = fakes({ session: ownerSession({ authenticatedAt: null }) });
    await signIn(fixture.manager, "delete-account");
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    await expect(fixture.manager.deleteAccount("delete my account")).rejects.toMatchObject({
      code: "requires-recent-login",
    });
    expect(fixture.transport.deleteAccount).not.toHaveBeenCalled();
  });

  test("a token naming a DIFFERENT subject from the session is refused", async () => {
    const idToken = `header.${Buffer.from(JSON.stringify({ sub: "somebody-else" }), "utf8").toString("base64url")}.sig`;
    const fixture = fakes({ session: ownerSession({ idToken }) });
    await expect(signIn(fixture.manager, "reauth")).rejects.toMatchObject({ code: "account-mismatch" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
  });

  test("a token that says the address is NOT verified is refused even when the record says it is", async () => {
    const claims = { sub: "owner-uid", email_verified: false };
    const idToken = `header.${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}.sig`;
    const fixture = fakes({ session: ownerSession({ idToken }) });
    await expect(signIn(fixture.manager, "reauth")).rejects.toMatchObject({ code: "requires-recent-login" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// F06 — resume only the unfinished step, with the same mutation identity
// ---------------------------------------------------------------------------
describe("resuming a partial result (F06)", () => {
  /** Keys that differ per call, so a test can say which key a retry used. */
  function countingKeys(): () => string {
    let n = 0;
    return () => `idem-${++n}`;
  }

  test("registration and trial use SEPARATE keys", async () => {
    const fixture = fakes({ enrolled: false, newIdempotencyKey: countingKeys() });
    await signIn(fixture.manager, "enrol-with-trial");
    const enrolKey = (fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>).mock.calls[0]![0]
      .idempotencyKey as string;
    const trialKey = (fixture.transport.startTrial as ReturnType<typeof vi.fn>).mock.calls[0]![0]
      .idempotencyKey as string;
    expect(enrolKey).not.toBe(trialKey);
  });

  test("a trial whose answer was LOST is retried with the SAME key", async () => {
    // The heart of the finding. A key minted at the call site made every press a new logical mutation,
    // so a lost answer came back as a second trial the server had no way to recognise.
    const fixture = fakes({ enrolled: false, newIdempotencyKey: countingKeys() });
    const startTrial = fixture.transport.startTrial as ReturnType<typeof vi.fn>;
    startTrial.mockRejectedValueOnce(new AccountCallableError("network", 0));
    await expect(signIn(fixture.manager, "enrol-with-trial")).rejects.toMatchObject({ code: "network" });
    expect(fixture.manager.state().installationRegistered).toBe(true);

    // The person asks again, through the purpose that exists for exactly this.
    await fixture.manager.beginEmailSignIn("owner@example.test", "trial");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=OOB-CODE`);
    await fixture.manager.confirmEmailSignIn();

    const keys = startTrial.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    // And ONLY the trial ran again: the registration that stood is not repeated, and neither is
    // `ensureAccount`.
    expect(fixture.transport.completeInstallationRegistration).toHaveBeenCalledOnce();
    expect(fixture.transport.ensureAccount).toHaveBeenCalledOnce();
  });

  test("the `trial` purpose performs the trial and nothing else", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "trial");
    expect(fixture.transport.startTrial).toHaveBeenCalledOnce();
    expect(fixture.transport.completeInstallationRegistration).not.toHaveBeenCalled();
    expect(fixture.transport.ensureAccount).not.toHaveBeenCalled();
  });

  test("a DEFINITE refusal releases the key: the next press is a new mutation", async () => {
    // The other half of the rule. A refusal is an answer — the server considered the request and said
    // no — so the next attempt is a new intention and must not be deduplicated against the old one.
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const startTrial = fixture.transport.startTrial as ReturnType<typeof vi.fn>;
    startTrial.mockResolvedValueOnce({
      status: "not-eligible",
      reason: "installation-already-trialed",
      claimsChanged: false,
    });
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.startTrial()).rejects.toMatchObject({ code: "trial-already-used" });
    expect(fixture.manager.state().trialIneligibility).toBe("trial-already-used");
    await fixture.manager.refreshOverview();
    expect(fixture.manager.state().trialIneligibility).toBe("trial-already-used");
    await fixture.manager.startTrial();
    expect(fixture.manager.state().trialIneligibility).toBeUndefined();
    const keys = startTrial.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("the installation trial tombstone survives same-account reauthentication and overview reads", async () => {
    const fixture = fakes();
    (fixture.transport.startTrial as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "not-eligible",
      reason: "installation-already-trialed",
      claimsChanged: false,
    });
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.startTrial()).rejects.toMatchObject({ code: "trial-already-used" });

    await signIn(fixture.manager, "reauth", { attemptId: fixture.attemptIds[1] });
    await fixture.manager.refreshOverview();
    expect(fixture.manager.state().trialIneligibility).toBe("trial-already-used");
    await fixture.manager.signOutInstallation({ disconnect: true });
    expect(fixture.manager.state().installationRegistered).toBe(false);
    expect(fixture.manager.state().trialIneligibility).toBe("trial-already-used");
  });

  test("a cancelled trial's late refusal cannot mark the current account ineligible", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    const lateAnswer = heldAnswer<Awaited<ReturnType<AccountTransport["startTrial"]>>>();
    (fixture.transport.startTrial as ReturnType<typeof vi.fn>).mockImplementationOnce(() => lateAnswer.promise);

    const operation = fixture.manager.startTrial().catch((error: unknown) => error);
    await vi.waitFor(() => expect(fixture.transport.startTrial).toHaveBeenCalledOnce());
    fixture.manager.cancelEmailSignIn();
    lateAnswer.resolve({ status: "not-eligible", reason: "installation-already-trialed", claimsChanged: false });

    await expect(operation).resolves.toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.manager.state().trialIneligibility).toBeUndefined();
  });

  test.each([
    ["account-has-billing-history", "trial-account-has-billing-history"],
    ["account-has-active-entitlement", "trial-account-has-active-entitlement"],
  ] as const)("canonical refusal %s remains explicit after refresh", async (reason, code) => {
    const fixture = fakes();
    (fixture.transport.startTrial as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "not-eligible",
      reason,
      claimsChanged: false,
    });
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.startTrial()).rejects.toMatchObject({ code });
    await fixture.manager.refreshOverview();
    expect(fixture.manager.state().trialIneligibility).toBe(code);
  });

  test("a machine the account ALREADY lists is not registered again", async () => {
    // "Neopakovat dokončenou registraci ani `ensureAccount` jen proto, že selhal navazující krok."
    const fixture = fakes({ enrolled: true });
    await signIn(fixture.manager, "enrol-with-trial");
    expect(fixture.transport.completeInstallationRegistration).not.toHaveBeenCalled();
    expect(fixture.transport.ensureAccount).not.toHaveBeenCalled();
    expect(fixture.transport.startTrial).toHaveBeenCalledOnce();
  });

  test("a restart promises no pending attempt: the state is re-read instead", async () => {
    // F06's last bullet. Nothing about an attempt is persisted, so `restoreFromInstallation()` answers
    // out of the durable marker and the server's overview — never out of a remembered sign-in.
    const fixture = fakes({ binding: { value: "bound", writes: [] } });
    await upToTheLinkOnly(fixture);
    fixture.manager.dispose();
    await fixture.manager.restoreFromInstallation();
    expect(fixture.manager.state().auth).toBeUndefined();
    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
  });

  async function upToTheLinkOnly(fixture: ReturnType<typeof fakes>): Promise<void> {
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
  }
});

// ---------------------------------------------------------------------------
// F04 — nothing is left holding the flow after a timeout or a deadline
// ---------------------------------------------------------------------------
describe("a request that does not answer leaves nothing behind (F04)", () => {
  test("a timed-out redemption releases the busy flag and a NEW flow can be started", async () => {
    // "Busy stav se po timeoutu uvolní a uživatel může zrušit nebo zahájit nový tok." A page stuck
    // busy is a page with every button disabled and nothing to press.
    const fixture = fakes();
    const complete = fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>;
    complete.mockRejectedValueOnce(new (await import("./account-client.js")).AccountAuthError("network", "timed out"));
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await expect(fixture.manager.confirmEmailSignIn()).rejects.toMatchObject({ code: "network" });

    expect(fixture.manager.state().busy).toBe(false);
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
    // And starting again works, rather than meeting a flow that never ended.
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    expect(fixture.manager.state().auth?.phase).toBe("awaiting-link");
  });

  test("the verification window bounds the whole check, not only its retries", async () => {
    // The defect F04 names: the deadline was consulted only BETWEEN retries, so a redemption that had
    // already taken longer than the two-minute window went on to make the first check anyway.
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      // The sign-in itself takes longer than the whole verification window.
      clock.now += 3 * 60_000;
      return ownerSession();
    });
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await expect(fixture.manager.confirmEmailSignIn()).rejects.toMatchObject({ code: "attempt-expired" });
    // The lookup was never attempted, and no session survives.
    expect(fixture.client.lookup).not.toHaveBeenCalled();
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
  });

  test("a redemption whose code was refused ends the attempt and leaves no candidate", async () => {
    const fixture = fakes();
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockRejectedValue(
      new (await import("./account-client.js")).AccountAuthError("invalid-code", "spent"),
    );
    await fixture.manager.beginEmailSignIn("owner@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
    await expect(fixture.manager.confirmEmailSignIn()).rejects.toMatchObject({ code: "invalid-code" });
    expect(fixture.manager.state().auth).toBeUndefined();
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().busy).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// R01 — a cancel stops the inner registration and billing chain, not only the next step
// ---------------------------------------------------------------------------
describe("every step of a completion is checked against the flow that started it (R01)", () => {
  function held<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /** Holds ONE fake's answer and says when the flow arrived at it; the default answer is the fixture's. */
  function gateOn<T>(fake: ReturnType<typeof vi.fn>): {
    entered: Promise<void>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
  } {
    const entry = held<void>();
    const answer = held<T>();
    const original = fake.getMockImplementation();
    fake.mockImplementationOnce(async (...args: unknown[]) => {
      entry.resolve(undefined);
      const value = await answer.promise;
      // The fixture's own answer and side effects (the server now lists the machine) still happen;
      // a test that resolves with `undefined` gets that answer, one that resolves a value gets its own.
      const fromFixture = original ? await (original as (...inner: unknown[]) => Promise<unknown>)(...args) : undefined;
      return value ?? fromFixture;
    });
    return { entered: entry.promise, resolve: answer.resolve, reject: answer.reject };
  }

  async function upToTheLink(
    fixture: ReturnType<typeof fakes>,
    purpose: SignInPurpose,
    offerId?: string,
  ): Promise<void> {
    await fixture.manager.beginEmailSignIn("owner@example.test", purpose, offerId);
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${FIRST_ATTEMPT_ID}&oobCode=OOB-CODE`);
  }

  /**
   * The four ways a running operation stops being wanted. "panel close" reaches `cancelEmailSignIn`
   * (F09). A RESEND is not among them by the time these steps run: the broker's attempt was finished
   * the moment the code was redeemed, so there is nothing to resend — what a person does instead is
   * start a new sign-in, which is the fourth row. (A resend DURING the redemption is the F01 case.)
   */
  const INTERRUPTIONS = {
    cancel: (fixture: ReturnType<typeof fakes>) => fixture.manager.cancelEmailSignIn(),
    "panel close": (fixture: ReturnType<typeof fakes>) => fixture.manager.cancelEmailSignIn(),
    "a new sign-in": (fixture: ReturnType<typeof fakes>) =>
      fixture.manager.beginEmailSignIn("owner@example.test", "reauth"),
    dispose: (fixture: ReturnType<typeof fakes>) => fixture.manager.dispose(),
  } as const;

  /**
   * Each held step a completion can be waiting on, and what must NOT follow once it is released. The
   * first three are the enrol-with-trial chain on a machine the account does not list yet; the last two
   * are the billing purposes on an enrolled machine, where "what follows" is the browser — the fixture's
   * default answer to both is a `ready` URL on an allowed host, so an empty `opened` is the proof.
   */
  const STEPS = [
    {
      held: "ensureAccount",
      purpose: "enrol-with-trial",
      enrolled: false,
      mustNotFollow: ["beginInstallationRegistration", "completeInstallationRegistration", "startTrial"],
    },
    {
      held: "beginInstallationRegistration",
      purpose: "enrol-with-trial",
      enrolled: false,
      mustNotFollow: ["completeInstallationRegistration", "startTrial"],
    },
    {
      held: "completeInstallationRegistration",
      purpose: "enrol-with-trial",
      enrolled: false,
      mustNotFollow: ["startTrial"],
    },
    { held: "createCheckout", purpose: "checkout", offerId: "personal-monthly", enrolled: true, mustNotFollow: [] },
    { held: "createPortalSession", purpose: "portal", enrolled: true, mustNotFollow: [] },
  ] as const satisfies readonly {
    held: keyof AccountTransport;
    purpose: SignInPurpose;
    offerId?: string;
    enrolled: boolean;
    mustNotFollow: readonly (keyof AccountTransport)[];
  }[];

  for (const step of STEPS) {
    for (const [name, interrupt] of Object.entries(INTERRUPTIONS)) {
      test(`${name} while \`${step.held}\` is outstanding: nothing follows when it answers`, async () => {
        const clock = { now: NOW };
        const fixture = fakes({ enrolled: step.enrolled, clock, binding: { value: "none", writes: [] } });
        const gate = gateOn<unknown>(fixture.transport[step.held] as ReturnType<typeof vi.fn>);
        await upToTheLink(fixture, step.purpose, "offerId" in step ? step.offerId : undefined);
        const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
        await gate.entered;

        await interrupt(fixture);
        gate.resolve(undefined);
        expect(await completing).toMatchObject({ code: "sign-in-superseded" });

        for (const later of step.mustNotFollow) {
          expect(fixture.transport[later], `${later} after ${name} during ${step.held}`).not.toHaveBeenCalled();
        }
        expect(fixture.opened).toEqual([]);
        expect(fixture.manager.state().busy).toBe(false);
      });
    }
  }

  test("a registration the server PERFORMED while the flow was being cancelled stays recorded", async () => {
    // Cancel rolls nothing back. The server enrolled this machine; the flag and the durable marker say
    // so, and the page shows the true state rather than the one the cancelled flow intended.
    const writes: InstallationBindingMarker[] = [];
    const fixture = fakes({ enrolled: false, binding: { value: "none", writes } });
    const gate = gateOn<unknown>(fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "enrol-with-trial");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    gate.resolve({ status: "registered", installationId: "inst-1", claimsChanged: true });
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });

    expect(fixture.manager.state().installationRegistered).toBe(true);
    expect(writes).toContain("bound");
    expect(fixture.binding?.value).toBe("bound");
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
  });

  test("a checkout answer that arrives after the cancel opens NO browser, through the flow", async () => {
    const fixture = fakes();
    const gate = gateOn<unknown>(fixture.transport.createCheckout as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "checkout", "personal-monthly");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    gate.resolve({ status: "ready", checkoutUrl: "https://checkout.example/pay", intentId: "int-1" });
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.opened).toEqual([]);
  });

  test("a portal answer that arrives after the panel closed opens NO browser", async () => {
    const fixture = fakes();
    const gate = gateOn<unknown>(fixture.transport.createPortalSession as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "portal");
    const completing = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    gate.resolve({ status: "ready", portalUrl: "https://portal.example/s/1", expiresAt: NOW });
    expect(await completing).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.opened).toEqual([]);
  });

  test("a DIRECT checkout is an operation too: cancelled, its late answer opens nothing", async () => {
    // The direct entry point — the button on the account page inside the retention window — used to
    // run with no context at all.
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    const gate = gateOn<unknown>(fixture.transport.createCheckout as ReturnType<typeof vi.fn>);
    const opening = fixture.manager.openCheckout("personal-monthly").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.cancelEmailSignIn();
    gate.resolve({ status: "ready", checkoutUrl: "https://checkout.example/pay", intentId: "int-1" });
    expect(await opening).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.opened).toEqual([]);
  });

  test("the owner session lapsing during a checkout opens nothing: the token belonged to the operation", async () => {
    // The owner-generation half of the scope. Nothing cancelled the operation; the session it was
    // running as went away (here the runtime releasing it, as the retention timer also does), and the
    // answer is refused rather than acted on under a session that no longer exists.
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    const gate = gateOn<unknown>(fixture.transport.createCheckout as ReturnType<typeof vi.fn>);
    const opening = fixture.manager.openCheckout("personal-monthly").catch((error: unknown) => error);
    await gate.entered;
    fixture.manager.releaseOwnerSession();
    gate.resolve({ status: "ready", checkoutUrl: "https://checkout.example/pay", intentId: "int-1" });
    expect(await opening).toMatchObject({ code: "sign-in-superseded" });
    expect(fixture.opened).toEqual([]);
  });

  test("a NEWER sign-in: the old flow uses none of its token, and overwrites neither its busy nor its error", async () => {
    const fixture = fakes({ enrolled: false });
    const gate = gateOn<unknown>(fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>);
    await upToTheLink(fixture, "enrol-with-trial");
    const first = fixture.manager.confirmEmailSignIn().catch((error: unknown) => error);
    await gate.entered;

    // Somebody else signs in on this desktop, and their sign-in completes while the first flow is
    // still waiting for the registration answer.
    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValue(
      ownerSession({ uid: "second-uid", email: "second@example.test", idToken: "second-token" }),
    );
    await fixture.manager.beginEmailSignIn("second@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=SECOND`);
    await fixture.manager.confirmEmailSignIn();
    expect(fixture.manager.state().ownerEmail).toBe("second@example.test");
    expect(fixture.manager.state().lastError).toBeUndefined();

    // Now the first flow's registration answers.
    gate.resolve({ status: "registered", installationId: "inst-1", claimsChanged: true });
    expect(await first).toMatchObject({ code: "sign-in-superseded" });
    // The trial that would have run next — as the SECOND person — never started...
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
    // ...the second sign-in's state is untouched by the first flow's refusal...
    expect(fixture.manager.state().lastError).toBeUndefined();
    expect(fixture.manager.state().busy).toBe(false);
    expect(fixture.manager.state().ownerEmail).toBe("second@example.test");
    expect(await fixture.manager.tokenFor("owner")).toBe("second-token");
    // ...and what the server did for the first person is still the truth about this machine.
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("a late failure of an abandoned operation does not clear the busy flag of the one that replaced it", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    const checkoutGate = gateOn<unknown>(fixture.transport.createCheckout as ReturnType<typeof vi.fn>);
    const opening = fixture.manager.openCheckout("personal-monthly").catch((error: unknown) => error);
    await checkoutGate.entered;
    fixture.manager.cancelEmailSignIn();
    expect(fixture.manager.state().busy).toBe(false);

    // A newer operation is now in flight.
    const overviewGate = gateOn<unknown>(fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>);
    const refreshing = fixture.manager.refreshOverview();
    await overviewGate.entered;
    expect(fixture.manager.state().busy).toBe(true);

    // The abandoned checkout fails late. Its caller hears about it; the page does not.
    checkoutGate.reject(new AccountCallableError("network", 0));
    expect(await opening).toMatchObject({ code: "network" });
    expect(fixture.manager.state().busy).toBe(true);
    expect(fixture.manager.state().lastError).toBeUndefined();

    overviewGate.resolve(overview());
    await refreshing;
    expect(fixture.manager.state().busy).toBe(false);
  });

  test("an older overview answer never overwrites a newer one", async () => {
    // Two reads in flight, answered out of order: the one issued LAST is the authoritative state.
    const fixture = fakes();
    const read = fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>;
    const older = held<AccountOverview>();
    const newer = held<AccountOverview>();
    read.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise);
    const first = fixture.manager.refreshOverview();
    const second = fixture.manager.refreshOverview();
    newer.resolve(overview({ supportReference: "STR-1-NEWER00000000" } as Partial<AccountOverview>));
    await second;
    older.resolve(overview({ supportReference: "STR-1-OLDER00000000" } as Partial<AccountOverview>));
    await first;
    expect(fixture.manager.state().overview?.supportReference).toBe("STR-1-NEWER00000000");
  });

  test("an overview answer that lands after a sign-out does not resurrect the account", async () => {
    const fixture = fakes({ binding: { value: "bound", writes: [] } });
    await fixture.manager.restoreFromInstallation();
    await signIn(fixture.manager, "reauth");
    const read = fixture.transport.getAccountOverview as ReturnType<typeof vi.fn>;
    const late = held<AccountOverview>();
    read.mockImplementationOnce(() => late.promise);
    const refreshing = fixture.manager.refreshOverview();
    await fixture.manager.signOutInstallation({ disconnect: true });
    late.resolve(overview());
    await refreshing;
    expect(fixture.manager.state().overview).toBeUndefined();
    expect(fixture.manager.state().installationRegistered).toBe(false);
    expect(fixture.binding?.value).toBe("none");
  });
});

// ---------------------------------------------------------------------------
// R02 — a late refresh does not put a released owner session back
// ---------------------------------------------------------------------------
describe("a refresh answer is kept only for the session it was asked about (R02)", () => {
  function heldRefresh(fixture: ReturnType<typeof fakes>): {
    entered: Promise<void>;
    resolve: (session: OwnerSession) => void;
    signals: (AbortSignal | undefined)[];
  } {
    let entered!: () => void;
    const enteredPromise = new Promise<void>((res) => {
      entered = res;
    });
    let resolve!: (session: OwnerSession) => void;
    const answer = new Promise<OwnerSession>((res) => {
      resolve = res;
    });
    const signals: (AbortSignal | undefined)[] = [];
    (fixture.client.refresh as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (_session: OwnerSession, options?: { signal?: AbortSignal }) => {
        signals.push(options?.signal);
        entered();
        return answer;
      },
    );
    return { entered: enteredPromise, resolve, signals };
  }

  test("a background refresh answered after the owner was RELEASED leaves no owner behind", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    const refresh = heldRefresh(fixture);
    const claims = fixture.manager.onClaimsChanged();
    await refresh.entered;

    fixture.manager.releaseOwnerSession();
    expect(refresh.signals[0]?.aborted).toBe(true);
    refresh.resolve(ownerSession({ idToken: "late-refresh" }));
    await claims;

    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("a background refresh answered after a NEWER sign-in does not overwrite the newer owner", async () => {
    const fixture = fakes();
    await signIn(fixture.manager, "reauth");
    const refresh = heldRefresh(fixture);
    const claims = fixture.manager.onClaimsChanged();
    await refresh.entered;

    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValue(
      ownerSession({ uid: "second-uid", email: "second@example.test", idToken: "second-token" }),
    );
    await fixture.manager.beginEmailSignIn("second@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=SECOND`);
    await fixture.manager.confirmEmailSignIn();

    refresh.resolve(ownerSession({ idToken: "late-refresh-of-the-first" }));
    await claims;
    expect(fixture.manager.state().ownerEmail).toBe("second@example.test");
    expect(await fixture.manager.tokenFor("owner")).toBe("second-token");
  });

  test("`tokenFor` refreshing an expiring token answers nothing once the session is released", async () => {
    // The token is due for a refresh, the refresh is out, and the session is released before it
    // answers. What used to happen: the refreshed session was written back and its token returned.
    const fixture = fakes({ session: ownerSession({ expiresAt: NOW + 30_000 }) });
    await signIn(fixture.manager, "reauth");
    const refresh = heldRefresh(fixture);
    const token = fixture.manager.tokenFor("owner").catch((error: unknown) => error);
    await refresh.entered;
    fixture.manager.releaseOwnerSession();
    refresh.resolve(ownerSession({ idToken: "late-refresh" }));
    expect(await token).toMatchObject({ code: "invalid-credentials" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("`tokenFor` never returns a REPLACED session's token", async () => {
    const fixture = fakes({ session: ownerSession({ expiresAt: NOW + 30_000 }) });
    await signIn(fixture.manager, "reauth");
    const refresh = heldRefresh(fixture);
    const token = fixture.manager.tokenFor("owner").catch((error: unknown) => error);
    await refresh.entered;

    (fixture.client.completeEmailSignIn as ReturnType<typeof vi.fn>).mockResolvedValue(
      ownerSession({ uid: "second-uid", email: "second@example.test", idToken: "second-token" }),
    );
    await fixture.manager.beginEmailSignIn("second@example.test", "reauth");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=SECOND`);
    await fixture.manager.confirmEmailSignIn();

    refresh.resolve(ownerSession({ idToken: "late-refresh-of-the-first" }));
    expect(await token).toMatchObject({ code: "sign-in-superseded" });
    expect(await fixture.manager.tokenFor("owner")).toBe("second-token");
  });
});

// ---------------------------------------------------------------------------
// R03 — the idempotency key travels with the whole request
// ---------------------------------------------------------------------------
describe("a retry is the same request, or it is not a retry (R03)", () => {
  function countingKeys(): () => string {
    let n = 0;
    return () => `idem-${++n}`;
  }

  test("a registration whose answer was LOST is re-sent with the same challenge, signature and key", async () => {
    // The server digests `challengeId` under the key. A retry that minted a new challenge under the old
    // key was refused as `idempotency-key-reused`; one that minted a new key was a second registration.
    const fixture = fakes({ enrolled: false, newIdempotencyKey: countingKeys() });
    const complete = fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>;
    const begin = fixture.transport.beginInstallationRegistration as ReturnType<typeof vi.fn>;
    complete.mockRejectedValueOnce(new AccountCallableError("network", 0));
    await expect(signIn(fixture.manager, "enrol")).rejects.toMatchObject({ code: "network" });

    await fixture.manager.beginEmailSignIn("owner@example.test", "enrol");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=OOB-CODE`);
    await fixture.manager.confirmEmailSignIn();

    expect(begin).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]![0]).toEqual(complete.mock.calls[0]![0]);
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("a STORED refusal replayed for the same request settles it, and the next attempt is a new one", async () => {
    // The server keeps the first request's result under the key, refusal included; re-sending the same
    // request receives it. That is a definite answer: the key and the request are released, and the
    // attempt after that mints a new challenge and a new key.
    const fixture = fakes({ enrolled: false, newIdempotencyKey: countingKeys() });
    const complete = fixture.transport.completeInstallationRegistration as ReturnType<typeof vi.fn>;
    const begin = fixture.transport.beginInstallationRegistration as ReturnType<typeof vi.fn>;
    complete.mockRejectedValueOnce(new AccountCallableError("network", 0));
    complete.mockResolvedValueOnce({ status: "refused", errorReason: { reason: "installation-limit" } });
    await expect(signIn(fixture.manager, "enrol")).rejects.toMatchObject({ code: "network" });

    await fixture.manager.beginEmailSignIn("owner@example.test", "enrol");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[1]}&oobCode=OOB-CODE`);
    await expect(fixture.manager.confirmEmailSignIn()).rejects.toMatchObject({ code: "installation-limit" });
    expect(begin).toHaveBeenCalledOnce();
    expect(complete.mock.calls[1]![0]).toEqual(complete.mock.calls[0]![0]);

    await fixture.manager.beginEmailSignIn("owner@example.test", "enrol");
    fixture.manager.submitSignInLink(`${AUTHLINK.origin}/c?attempt=${fixture.attemptIds[2]}&oobCode=OOB-CODE`);
    await fixture.manager.confirmEmailSignIn();
    expect(begin).toHaveBeenCalledTimes(2);
    const keys = complete.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  test("checkout A → lost answer → checkout B never opens A as the result of B", async () => {
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    let calls = 0;
    create.mockImplementation(async (args: { offerId: string }) => {
      calls += 1;
      if (calls === 1) throw new AccountCallableError("network", 0);
      return {
        status: "ready",
        checkoutUrl: `https://checkout.example/${args.offerId}`,
        intentId: `int-${args.offerId}`,
      };
    });
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.openCheckout("offer-a")).rejects.toMatchObject({ code: "network" });
    await expect(fixture.manager.openCheckout("offer-b")).resolves.toBe("opened");

    const sent = create.mock.calls.map((call) => call[0] as { offerId: string; idempotencyKey: string });
    // A is resolved first — same key, same request — then B goes out under a key of its own.
    expect(sent.map((call) => call.offerId)).toEqual(["offer-a", "offer-a", "offer-b"]);
    expect(sent[0]!.idempotencyKey).toBe(sent[1]!.idempotencyKey);
    expect(sent[2]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
    // And A's link, though the server handed it back, is not what the person asked for.
    expect(fixture.opened).toEqual(["https://checkout.example/offer-b"]);
  });

  test("checkout A → lost answer → the SAME offer again is one intent, under one key", async () => {
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    create.mockRejectedValueOnce(new AccountCallableError("network", 0));
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.openCheckout("offer-a")).rejects.toMatchObject({ code: "network" });
    await expect(fixture.manager.openCheckout("offer-a")).resolves.toBe("opened");
    const keys = create.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  test("a stale checkout that is STILL unknown blocks the new offer rather than being replaced by it", async () => {
    // "Neřešit nejistotu pouhým vygenerováním jiného klíče." Until A's fate is known, B is not sent.
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const create = fixture.transport.createCheckout as ReturnType<typeof vi.fn>;
    create.mockRejectedValue(new AccountCallableError("network", 0));
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.openCheckout("offer-a")).rejects.toMatchObject({ code: "network" });
    await expect(fixture.manager.openCheckout("offer-b")).rejects.toMatchObject({ code: "network" });
    expect(create.mock.calls.map((call) => (call[0] as { offerId: string }).offerId)).toEqual(["offer-a", "offer-a"]);
  });

  test("an answer this desktop could not READ keeps the trial's key, like a lost one (R04)", async () => {
    const fixture = fakes({ newIdempotencyKey: countingKeys() });
    const startTrial = fixture.transport.startTrial as ReturnType<typeof vi.fn>;
    startTrial.mockRejectedValueOnce(new AccountCallableError("malformed-response", 200));
    await signIn(fixture.manager, "reauth");
    await expect(fixture.manager.startTrial()).rejects.toMatchObject({ code: "malformed-response" });
    await fixture.manager.startTrial();
    const keys = startTrial.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  test("a lookup that fails on the NETWORK is retried over the same candidate session", async () => {
    // R04's last clause. The code is spent; the check is asked again, with the same tokens.
    const fixture = fakes();
    const lookup = fixture.client.lookup as ReturnType<typeof vi.fn>;
    lookup.mockRejectedValueOnce(new AccountAuthError("network", "the body broke off"));
    await signIn(fixture.manager, "reauth");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[0]![0]).toBe(lookup.mock.calls[1]![0]);
    expect(fixture.manager.state().ownerEmail).toBe("owner@example.test");
  });
});

// ---------------------------------------------------------------------------
// R05 — the verification window is checked after the LAST await too
// ---------------------------------------------------------------------------
describe("a verification that finishes after the window is not a verification (R05)", () => {
  test("the clock passes the window INSIDE the last lookup: the session is not promoted", async () => {
    // The existing F04 case moves the clock during the redemption, before the first check. This one
    // moves it inside the check itself — the lookup was issued in time and answered late — which the
    // pre-try check could not see.
    const clock = { now: NOW };
    const fixture = fakes({ clock, enrolled: false });
    (fixture.client.lookup as ReturnType<typeof vi.fn>).mockImplementation(async (current: OwnerSession) => {
      clock.now += 3 * 60_000;
      return { uid: current.uid, email: current.email, emailVerified: true };
    });
    await expect(signIn(fixture.manager, "enrol-with-trial")).rejects.toMatchObject({ code: "attempt-expired" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    expect(fixture.transport.ensureAccount).not.toHaveBeenCalled();
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
    await expect(fixture.manager.tokenFor("owner")).rejects.toMatchObject({ code: "invalid-credentials" });
  });

  test("the clock passes the window INSIDE the last owner check: same answer", async () => {
    const clock = { now: NOW };
    const fixture = fakes({ clock, binding: { value: "bound", writes: [] } });
    await fixture.manager.restoreFromInstallation();
    (fixture.transport.confirmOwnerForInstallation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock.now += 3 * 60_000;
      return { status: "confirmed" };
    });
    await expect(signIn(fixture.manager, "trial")).rejects.toMatchObject({ code: "attempt-expired" });
    expect(fixture.manager.state().ownerEmail).toBeUndefined();
    expect(fixture.manager.state().needsRecentAuth).toBe(true);
    expect(fixture.transport.startTrial).not.toHaveBeenCalled();
    // The binding and the overview survive: a late check is a failed CHECK, not a lost account.
    expect(fixture.manager.state().installationRegistered).toBe(true);
  });

  test("the verification requests carry a signal that closes with the window", async () => {
    // "Request timeout omezit zbývajícím časem ověřování." The lookup is handed a signal that is
    // aborted when the window closes — a check that cannot answer in time is ended, not answered late.
    const clock = { now: NOW };
    const fixture = fakes({ clock });
    let signal: AbortSignal | undefined;
    (fixture.client.lookup as ReturnType<typeof vi.fn>).mockImplementation(
      async (current: OwnerSession, options?: { signal?: AbortSignal }) => {
        signal = options?.signal;
        return { uid: current.uid, email: current.email, emailVerified: true };
      },
    );
    await signIn(fixture.manager, "reauth");
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(false);
  });
});
