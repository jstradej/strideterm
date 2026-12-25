import {
  AccountAuthError,
  hasRecentAuth,
  readIdTokenClaims,
  RECENT_AUTH_WINDOW_MS,
  type AccountClient,
  type OwnerSession,
} from "./account-client.js";
import {
  SignInBrokerError,
  type EmailSignInBroker,
  type SignInAttemptRef,
  type SignInPurpose,
} from "./email-signin-broker.js";
import { toAccountErrorCode } from "./account-state.js";
import { AccountCallableError, type AccountTransport } from "./account-transport.js";
import { requestDeadline, type RequestDeadline } from "./bounded-http.js";
import type { AccountManager } from "./account-manager.js";
import {
  type InstallationIdentity,
  type OperationScope,
  type SignInFlow,
  log,
  AccountManagerError,
  purposeKeepsOwner,
  decodeRevokeTarget,
} from "./account-manager-support.js";

// --- owner identity, by one-time link -----------------------------------------------------------

/**
 * Starts a passwordless sign-in for ONE stated intention.
 *
 * The purpose is pinned here and never travels: not in the link, not to the broker, not to
 * Firebase. It decides what happens after the identity is proved, and a URL somebody constructs
 * cannot change it, because the only copy of it is in this process.
 *
 * `offerId` is the operand for the one purpose that has one. It is captured now rather than asked
 * for again afterwards, because "open the checkout you already chose" is the request being
 * authenticated — plan §7: "vyžádat odkaz s připnutým účelem; ověřit vazbu a provést původní
 * požadavek".
 */
export async function beginEmailSignIn(
  this: AccountManager,
  email: string,
  purpose: SignInPurpose,
  offerId?: string,
  confirmationPhrase?: string,
): Promise<void> {
  const broker = this.requireBroker();
  if (purpose === "delete-account" && confirmationPhrase !== undefined && confirmationPhrase !== "DELETE MY ACCOUNT") {
    throw new AccountManagerError("invalid-credentials");
  }
  if (purpose !== "delete-account" && confirmationPhrase !== undefined) {
    throw new AccountManagerError("invalid-credentials");
  }
  // A NEW sign-in supersedes whatever was pending, including a half-finished one. The retention of
  // any previous owner session goes with it: the person is proving an identity again, and the old
  // proof must not survive into the new intention. And so does any COMPLETION still unwinding
  // (F01): its late answer must not set a session, run a mutation or end this new attempt — and so
  // does every other operation in flight (R01), for the same reason.
  this.abandonOperations();
  this.accountAction = undefined;
  this.armedConfirmationPhrase = purpose === "delete-account" ? (confirmationPhrase ?? null) : null;
  this.recoveryRefused = null;
  this.releaseOwnerSession();
  this.pendingOfferId = purpose === "checkout" || purpose === "revoke-device" ? (offerId ?? null) : null;
  await this.run("email-sign-in-start", async () => {
    try {
      await broker.begin(email, purpose);
    } catch (error) {
      throw new AccountManagerError(
        error instanceof SignInBrokerError ? toAccountErrorCode({ code: error.code, detail: error.detail }) : "unknown",
      );
    }
  });
}

/**
 * Completes a hosted, no-email sign-in link supplied by the headless QA harness.
 *
 * This deliberately uses the same broker parser, owner verification, enrolment and trial chain
 * as the shipped account flow. It is not wired to renderer IPC; the loopback harness enables it
 * only for an explicitly opted-in QA process.
 */
export async function bootstrapExternalSignIn(this: AccountManager, email: string, link: string): Promise<void> {
  const broker = this.requireBroker();
  this.abandonOperations();
  this.armedConfirmationPhrase = null;
  this.accountAction = undefined;
  this.releaseOwnerSession();
  this.pendingOfferId = null;
  broker.beginExternalLink(email, link, "enrol-with-trial");
  await this.confirmEmailSignIn();
}

export async function bootstrapExternalDeletion(
  this: AccountManager,
  email: string,
  link: string,
  confirmationPhrase: string,
): Promise<void> {
  const broker = this.requireBroker();
  this.abandonOperations();
  this.armedConfirmationPhrase = null;
  this.accountAction = undefined;
  this.releaseOwnerSession();
  this.pendingOfferId = null;
  broker.beginExternalLink(email, link, "delete-account");
  await this.confirmEmailSignIn();
  await this.deleteAccount(confirmationPhrase);
}

/** Sends another link for the same flow. Bounded by the broker: a cooldown and a per-flow ceiling. */
export async function resendEmailSignIn(this: AccountManager): Promise<void> {
  const broker = this.requireBroker();
  // A resend REPLACES the attempt, so a completion of the old one is abandoned here too — plan §6's
  // "Resend zakládá nový pokus a starý se ruší", extended to the half of the flow that lives in this
  // object rather than in the broker (F01).
  this.abandonActiveFlow();
  await this.run("email-sign-in-resend", async () => {
    try {
      await broker.resend();
    } catch (error) {
      throw new AccountManagerError(
        error instanceof SignInBrokerError ? toAccountErrorCode({ code: error.code, detail: error.detail }) : "unknown",
      );
    }
  });
}

/**
 * The manual fallback: the whole link, pasted out of a mail client.
 *
 * Synchronous and deliberately outside `run()` — it neither reaches the network nor blocks — so the
 * field can be cleared the moment it is accepted. The text goes no further than this call: it is
 * not broadcast, not stored and not logged.
 */
export function submitSignInLink(this: AccountManager, link: string): void {
  const broker = this.requireBroker();
  try {
    broker.submitLink(link);
  } catch (error) {
    const code =
      error instanceof SignInBrokerError ? toAccountErrorCode({ code: error.code, detail: error.detail }) : "unknown";
    this.lastError = code;
    this.publish();
    throw new AccountManagerError(code);
  }
  this.lastError = null;
  this.publish();
}

/**
 * Abandons the attempt. Tells OUR broker to stop; it revokes no Firebase link, and says so.
 *
 * IT RELEASES THE OWNER RETENTION TOO (F02). It used to cancel the attempt and leave a retained
 * owner session behind it, so "never mind" produced a desktop that still held a live credential and
 * a UI that still showed a fresh authentication — with the follow-up action it was retained for now
 * unreachable. Cancelling one intention ends everything that intention was holding.
 */
export function cancelEmailSignIn(this: AccountManager): void {
  // EVERY operation, not only the completion (R01): the owning panel closing reaches this method
  // too, and a checkout or portal request whose answer arrives afterwards must not open a browser.
  this.abandonOperations();
  this.accountAction = undefined;
  this.armedConfirmationPhrase = null;
  this.deps.broker?.cancel();
  this.releaseOwnerSession();
  this.pendingOfferId = null;
  // `pendingEmailChange` deliberately SURVIVES. Firebase has already sent a message to the new
  // address, and cancelling a sign-in does not unsend it; dropping the note would hide a true fact
  // about the account from the person who has to act on it.
  this.publish();
}

/**
 * The owning panel unmounted. Release what needed the form; leave a waiting link alone.
 *
 * THIS IS NOT A CANCEL, AND TREATING IT AS ONE WAS A DEFECT THE FLOW CANNOT SURVIVE. Passwordless
 * sign-in requires the person to LEAVE: the link is in a mail client, and reading it means closing
 * the Settings dialog or switching to another of its tabs — both of which unmount this panel. So
 * the previous behaviour cancelled the attempt as a direct consequence of the user doing the one
 * thing the flow asks of them, and the link they then opened was confirmed at the broker with
 * nothing left on this side to claim it. The desktop showed a fresh, empty form and no error,
 * because from its point of view nothing had gone wrong.
 *
 * WHAT F09 WAS ACTUALLY ABOUT SURVIVES INTACT. Its concern was a live OWNER CREDENTIAL retained for
 * a follow-up action whose form had gone away — a `change-email` or a `delete-account` waiting for
 * a second step nobody can take any more — plus an in-flight `checkout` whose answer must not open
 * a browser over a panel that no longer exists. Both are released here exactly as before. What is
 * kept is the one thing that has no credential attached to it yet: an attempt still WAITING for
 * somebody to open a link.
 *
 * A normal sign-in cannot turn into an owner session on its own: the payload arrives, the state
 * becomes `awaiting-confirmation`, and it stays there until a person presses confirm ON THIS
 * DESKTOP. The two action purposes are the explicit exception: the person already chose sign-out,
 * or armed deletion with the exact phrase before leaving for email, so that flow can finish without
 * a panel press. Closing the panel alone does not create either authorization.
 *
 * The attempt is still bounded by everything that bounded it before — its own fifteen minutes, the
 * broker's deadline, the poll budget — so this widens no window. It only stops the desktop giving
 * up on a link the person is, at that very moment, walking over to their mailbox to open.
 */
export function releaseSignInPanel(this: AccountManager): void {
  const waiting = this.deps.broker?.state() !== null && this.deps.broker?.state() !== undefined;
  // EVERY operation in flight, whether or not an attempt survives (R01): a checkout or portal
  // answer arriving after the panel closed must not open a browser, and that is true of a closed
  // panel with a pending link exactly as it is of one without.
  this.abandonOperations();
  this.releaseOwnerSession();
  if (!waiting) {
    this.deps.broker?.cancel();
    // Only dropped with the attempt. `pendingOfferId` is the operand of the attempt's own pinned
    // purpose, so clearing it while the attempt lives would leave a `checkout` that authenticates
    // successfully and then has no offer to open.
    this.pendingOfferId = null;
  }
  this.publish();
}

/**
 * The person confirmed on THIS desktop. Redeem the code, prove the identity, then do the thing.
 *
 * THE ORDER IS THE SECURITY ARGUMENT, and every step exists because the one before it proves less
 * than it looks like it does:
 *
 *   1. `signInWithEmailLink` — proves somebody opened a link sent to that address. It does NOT
 *      prove which account, and its response does not document `emailVerified` at all.
 *   2. `accounts:lookup` — the server's own answer, and the uid it returns MUST equal the uid the
 *      sign-in returned. Retried on a network failure over the SAME candidate session: the code is
 *      spent, so re-redeeming it is not an option and is not attempted.
 *   3. `confirmOwnerForInstallation` — only the server can say that this identity owns the account
 *      this MACHINE is enrolled in. Skipped when the machine is not enrolled yet, where there is no
 *      binding to confirm and the registration handshake carries its own proof.
 *
 * A refusal at any step drops the candidate session and rebinds nothing.
 */
export async function confirmEmailSignIn(this: AccountManager): Promise<void> {
  const broker = this.requireBroker();
  const payload = broker.pendingPayload();
  const purpose = broker.purpose;
  const current = broker.currentRef();
  if (payload === null || purpose === null || current === null) throw new AccountManagerError("invalid-credentials");
  // ONE LOCAL REDEMPTION PER CODE. A second press, or the polling loop arriving behind a paste, is
  // a no-op for THIS attempt and says nothing about any other.
  if (this.redeemingAttemptIds.has(current.attemptId)) return;
  // THE LOCAL DEADLINE, RE-CHECKED before the code is presented — including one that has been in
  // memory since before the attempt lapsed (plan §6).
  let started: { deadline: number; ref: SignInAttemptRef };
  try {
    started = broker.beginVerification();
  } catch (error) {
    throw new AccountManagerError(
      error instanceof SignInBrokerError ? toAccountErrorCode({ code: error.code, detail: error.detail }) : "unknown",
    );
  }
  // EVERYTHING THIS COMPLETION WILL EVER KNOW, decided here and immutable from here (F01). Reading
  // `broker.purpose` or `this.pendingOfferId` again further down would be reading the state of
  // whatever attempt is current at that moment, which after a cancel or a resend is a different one.
  const flow: SignInFlow = {
    id: ++this.scopeSeq,
    ref: started.ref,
    purpose,
    offerId: purpose === "checkout" || purpose === "revoke-device" ? this.pendingOfferId : null,
    confirmationPhrase: purpose === "delete-account" ? this.armedConfirmationPhrase : null,
    deadline: started.deadline,
    abort: new AbortController(),
    ownerGeneration: null,
    candidate: null,
    alive: true,
  };
  this.abandonActiveFlow();
  this.activeFlow = flow;
  this.armedConfirmationPhrase = null;
  this.redeemingAttemptIds.add(flow.ref.attemptId);
  try {
    await this.run(
      "email-sign-in-complete",
      async (client, transport, identity) => {
        this.requireFlow(flow);
        let session: OwnerSession;
        try {
          session = await client.completeEmailSignIn(payload.email, payload.oobCode, { signal: flow.abort.signal });
        } catch (error) {
          // The code was refused. It may have been spent, expired or never valid — Firebase does not
          // reliably tell those apart — so THIS attempt ends and the UI offers a new link. The ref is
          // what keeps that sentence true: a cancel or a resend during the redemption means the
          // attempt this refusal is about no longer exists, and the one that replaced it is untouched.
          broker.cancel(flow.ref);
          throw error;
        }
        // THE CODE IS SPENT FROM HERE ON, and this is the first check after the first await: if the
        // flow was cancelled, superseded or disposed while Firebase was answering, the answer belongs
        // to nobody. Nothing is acknowledged, no session is set, no mutation runs — and, crucially,
        // the attempt that replaced this one is not ended by this one's cleanup.
        this.requireFlow(flow);
        // The broker's copy has done its job, so THIS attempt is acknowledged and ends — and a failure
        // of that acknowledgement never fails this sign-in.
        broker.finish(flow.ref);
        // A CANDIDATE, NOT AN OWNER (F02). Nothing outside this flow can reach it: `requireOwner()`
        // and `tokenFor("owner")` read `this.owner`, and this becomes that only after both checks
        // below have passed.
        flow.candidate = session;

        const looked = await this.lookupWithRetry(client, flow, session);
        this.requireFlow(flow);
        // THE WINDOW, AFTER THE ANSWER (R05). The deadline used to be consulted only BEFORE each try,
        // so a lookup that was issued in time and answered late — a suspended laptop is the ordinary
        // way — went on to promote the candidate past a limit that had already passed.
        this.requireWithinWindow(flow);
        const claims = readIdTokenClaims(session.idToken, this.now());
        if (looked.uid !== session.uid || (claims.subject !== null && claims.subject !== session.uid)) {
          // A different account answered for the same address, or the token names a different subject
          // from the session built out of the same response. Never silently adopted (F08).
          throw new AccountManagerError("account-mismatch");
        }
        if (!looked.emailVerified || claims.emailVerified === false) {
          // A redeemed sign-in link verifies the address, so this is the server disagreeing with the
          // thing that just happened — or the Auth record and the token disagreeing with each other.
          // Every owner door requires `email_verified`, so continuing would only produce a refusal
          // further along with a less useful message. A token that does not CARRY the claim decides
          // nothing here: a local decode is not a substitute for the record (F08).
          throw new AccountManagerError("requires-recent-login");
        }
        const proved: OwnerSession = { ...session, email: looked.email, emailVerified: true };
        flow.candidate = proved;

        if (this.installationRegistered) {
          // THE ONE CALL THAT NEEDS THE CANDIDATE'S TOKEN, and it is handed the token rather than
          // being allowed to ask for "the owner" (F02).
          const answer = await this.confirmOwnerWithRetry(transport, identity.installationId, flow, proved);
          this.requireFlow(flow);
          this.requireWithinWindow(flow);
          if (answer.status !== "confirmed") {
            // THE OWNER CHECK IS THE ONE THAT MATTERS AFTER A RESTART, when there is no previous
            // `owner.email` to compare with and a renderer-side comparison would prove nothing.
            throw new AccountManagerError(
              answer.reason === "installation-not-active" ? "installation-identity-lost" : "account-mismatch",
            );
          }
        }

        // PROMOTED ONLY NOW, and the retention starts with it (F02): identity proved, binding proved.
        // Everything above ran on a candidate that no ordinary account operation could reach, so a
        // failure at any of those steps leaves no owner token behind and `needsRecentAuth` true.
        // AND ONLY INSIDE THE WINDOW (R05): this is the last check before a session exists, and the
        // clock is read here rather than trusted from the check before the previous await.
        this.requireFlow(flow);
        this.requireWithinWindow(flow);
        this.setOwner(proved);
        flow.ownerGeneration = this.ownerGeneration;
        this.retainOwner(proved);
        flow.candidate = null;

        // THE PAGE, BEFORE THE ACTION. A verified owner may already have an account and this machine
        // may already be enrolled; asking is cheap and is the only way to know. It also feeds the
        // guards the follow-up steps depend on — `mayBindDifferentAccount` reads this overview, and
        // without it an enrolment could rebind a machine whose pairings belong to another account.
        await this.afterOwnerReady();
        this.requireFlow(flow);

        await this.performPurpose(flow, transport, identity);
      },
      flow,
    );
  } finally {
    this.redeemingAttemptIds.delete(flow.ref.attemptId);
    // THE CANDIDATE GOES, WHATEVER HAPPENED. It is either promoted (and this field already null) or
    // it never proved anything.
    flow.candidate = null;
    // AND THE CLEANUP TOUCHES NOTHING THAT IS NOT THIS FLOW'S (F01). A `finally` that released the
    // owner session and cleared `pendingOfferId` unconditionally would, for a superseded flow, be
    // doing it to the flow that replaced it — which is the whole class of bug this guard closes.
    if (this.activeFlow === flow) {
      // THE OUTER OPERATION OWNS THE RETENTION. Whatever happened above, the credential does not
      // outlive it — except for the purposes whose follow-up action is a separate, deliberate second
      // step by the person (see `purposeKeepsOwner`).
      if (!purposeKeepsOwner(purpose) && !(purpose === "delete-account" && flow.confirmationPhrase === null)) {
        this.releaseOwnerSession();
      }
      this.pendingOfferId = null;
      this.endFlow(flow);
    }
  }
}

// --- the lifecycle of one completion (F01) --------------------------------------------------------

/**
 * Throws unless this flow is still the one this manager is running.
 *
 * Called before and after every await in the completion path. The refusal is deliberately its own
 * code: "your sign-in was replaced" is a different sentence from "your sign-in expired", and the
 * person who sees it did something — they cancelled, or they asked for another link.
 *
 * A SERVER MUTATION ALREADY PERFORMED IS NOT UNDONE by this (the plan is explicit: "Již serverem
 * provedenou mutaci nepředstírat jako vrácenou zpět"). What it does is stop the NEXT step. An
 * enrolment that the server accepted stays accepted, its durable marker stays written, and the page
 * shows the machine as enrolled — which is the true state, not the one this flow intended.
 */
export function requireFlow(this: AccountManager, flow: SignInFlow): void {
  if (this.activeFlow !== flow) throw new AccountManagerError("sign-in-superseded");
  this.requireScope(flow);
}

/**
 * Throws unless the verification window is still open. The flow is checked FIRST by every caller,
 * so a cancelled flow whose window has also passed names what actually happened (R05).
 */
export function requireWithinWindow(this: AccountManager, flow: SignInFlow): void {
  if (this.now() >= flow.deadline) throw new AccountManagerError("attempt-expired");
}

/**
 * Throws unless this operation is still wanted AND still runs as the owner it started with (R01).
 *
 * Called after every await, before every mutation and before a URL leaves the process. The owner
 * check is the half a plain liveness flag cannot express: a newer sign-in that completed while this
 * step was awaiting moved `ownerGeneration`, and the token the next transport call would fetch is
 * that person's. The step refuses rather than continuing as somebody else.
 */
export function requireScope(this: AccountManager, scope: OperationScope): void {
  if (!scope.alive) throw new AccountManagerError("sign-in-superseded");
  if (scope.ownerGeneration !== null && scope.ownerGeneration !== this.ownerGeneration) {
    throw new AccountManagerError("sign-in-superseded");
  }
}

/** The owner session, for an operation that is still entitled to one. */
export function requireOwnerFor(this: AccountManager, scope: OperationScope): OwnerSession {
  this.requireScope(scope);
  return this.requireOwner();
}

/** A fresh scope for a direct operation, pinned to whichever owner session is held right now. */
export function newScope(this: AccountManager): OperationScope {
  return {
    id: ++this.scopeSeq,
    abort: new AbortController(),
    ownerGeneration: this.ownerGeneration,
    alive: true,
  };
}

/** Ends one operation: no more steps, every outstanding request aborted, and `busy` re-derived. */
export function endScope(this: AccountManager, scope: OperationScope): void {
  scope.alive = false;
  scope.abort.abort();
  this.liveScopes.delete(scope);
  this.busy = this.liveScopes.size > 0;
}

/** Ends one flow: an operation scope, plus the candidate and the "which flow is current" pointer. */
export function endFlow(this: AccountManager, flow: SignInFlow): void {
  this.endScope(flow);
  flow.candidate = null;
  if (this.activeFlow === flow) this.activeFlow = null;
}

/** Ends whatever completion is in flight, if any. A resend: the attempt changes, nothing else does. */
export function abandonActiveFlow(this: AccountManager): void {
  if (this.activeFlow !== null) this.endFlow(this.activeFlow);
}

/**
 * Ends every operation in flight — the completion and every direct one — except `except`, which is
 * the operation doing the abandoning (a sign-out runs inside its own scope). Cancel, panel close,
 * new sign-in, sign-out, shutdown.
 */
export function abandonOperations(this: AccountManager, except?: OperationScope): void {
  if (this.activeFlow !== except) this.abandonActiveFlow();
  for (const scope of [...this.liveScopes]) {
    if (scope !== except) this.endScope(scope);
  }
}

/**
 * Re-reads the account, retrying while the deadline allows.
 *
 * The tokens have already arrived, so a failure here is a failure of a CHECK and not of the
 * sign-in — and re-redeeming a spent code is not an option (plan §6). Retried over the same
 * candidate session in memory, with the attempt's own short grace as the bound.
 */
export async function lookupWithRetry(
  this: AccountManager,
  client: AccountClient,
  flow: SignInFlow,
  session: OwnerSession,
): Promise<{ uid: string; email: string; emailVerified: boolean }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    // THE DEADLINE IS CHECKED BEFORE THE FIRST TRY TOO (F04). It used to be consulted only between
    // retries, so a redemption that had already taken longer than the two-minute verification window
    // — a hung `signInWithEmailLink`, a slow answer, a suspended laptop — went on to make the first
    // check anyway, past a limit that had already passed. The window is a limit on the whole
    // verification, not on its retries.
    // THE FLOW FIRST, THEN THE CLOCK. Both can be true at once — a cancelled flow whose window has
    // also passed — and the answer a caller sees should name what actually happened rather than
    // whichever check ran first.
    this.requireFlow(flow);
    if (this.now() >= flow.deadline) break;
    // THE REQUEST MAY NOT OUTLIVE THE WINDOW (R05): its own timeout is the shorter of the client's
    // and the time the verification has left, so a check that cannot answer in time is ended rather
    // than answered late.
    const window = this.verificationWindow(flow);
    try {
      return await client.lookup(session, { signal: window.signal });
    } catch (error) {
      lastError = error;
      // THE FLOW FIRST, THEN THE CLOCK, THEN THE ERROR. An abort here is the flow going away or the
      // window closing, and each of those has its own sentence; a refusal is an answer, and asking
      // again does not change it. ONLY a transport failure is retried.
      this.requireFlow(flow);
      this.requireWithinWindow(flow);
      if (!(error instanceof AccountAuthError) || error.code !== "network") throw error;
    } finally {
      window.dispose();
    }
  }
  throw lastError ?? new AccountManagerError("attempt-expired");
}

/** An abort signal that fires with the flow, or when the verification window closes. */
export function verificationWindow(this: AccountManager, flow: SignInFlow): RequestDeadline {
  return requestDeadline(Math.max(0, flow.deadline - this.now()), flow.abort.signal);
}

/**
 * Asks the server to confirm the owner, retrying while the deadline allows.
 *
 * The tokens have already arrived and the code is spent, so a TRANSPORT failure here is a failure
 * of a check and not of the sign-in — plan §6: "Pokud tokeny již dorazily a selže až `lookup` nebo
 * kontrola vazby kvůli síti, opakovat tuto kontrolu nad kandidátní session v paměti." A REFUSAL is
 * an answer and is returned unchanged; only an unreachable control plane is asked again.
 */
export async function confirmOwnerWithRetry(
  this: AccountManager,
  transport: AccountTransport,
  installationId: string,
  flow: SignInFlow,
  candidate: OwnerSession,
): Promise<{ status: string; reason?: string }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Same two rules as the lookup, in the same order: the flow, then the window — which bounds the
    // whole check and not only its retries.
    this.requireFlow(flow);
    if (this.now() >= flow.deadline) break;
    const window = this.verificationWindow(flow);
    try {
      // THE CANDIDATE'S TOKEN, NAMED (F02). The transport does not ask this manager for "the owner"
      // here, because there is no owner yet — this call is what decides whether there will be one.
      return await transport.confirmOwnerForInstallation({
        installationId,
        ownerIdToken: candidate.idToken,
        signal: window.signal,
      });
    } catch (error) {
      lastError = error;
      this.requireFlow(flow);
      this.requireWithinWindow(flow);
      if (!(error instanceof AccountCallableError) || error.reason !== "network") throw error;
    } finally {
      window.dispose();
    }
  }
  throw lastError ?? new AccountManagerError("attempt-expired");
}

/**
 * Does the thing the sign-in was started for.
 *
 * `purposeDepth` is what makes "nested registration steps must not discard the session before the
 * trial" true (plan §7). Each of the steps below is ALSO a direct entry point — somebody can press
 * "start the trial" on its own — and each of those releases the credential when it finishes, which
 * is right for a direct call and wrong in the middle of a chain. The depth is the difference, and
 * the outer `finally` in `confirmEmailSignIn` is what actually releases.
 */
export async function performPurpose(
  this: AccountManager,
  flow: SignInFlow,
  transport: AccountTransport,
  identity: InstallationIdentity,
): Promise<void> {
  this.purposeDepth += 1;
  try {
    await this.performPurposeInner(flow, transport, identity);
  } finally {
    this.purposeDepth -= 1;
  }
}

export async function performPurposeInner(
  this: AccountManager,
  flow: SignInFlow,
  transport: AccountTransport,
  identity: InstallationIdentity,
): Promise<void> {
  // EVERY STEP RUNS UNDER THE FLOW'S OWN SCOPE (R01). The `run()` calls below are NESTED in the
  // completion's: they record their own diagnostics line and touch neither `busy` nor `lastError`,
  // and every await inside them is checked against the flow rather than against whatever the
  // manager holds by then.
  switch (flow.purpose) {
    case "enrol":
      // A MACHINE THE SERVER ALREADY LISTS IS NOT REGISTERED AGAIN (F06). The overview was just
      // re-read and the owner check has just passed, so `installationRegistered` is the server's own
      // answer about the account this owner owns — and repeating a completed handshake because a
      // later step failed is the thing the plan forbids.
      if (!this.installationRegistered) await this.enrolUnder(flow, "register", []);
      return;
    case "enrol-with-trial":
      // ONE LINK, BOTH STEPS (plan §7's table, row 1). And a PARTIAL SUCCESS IS NOT A ROLLBACK: if
      // the registration stands and the trial does not, the machine stays registered and the UI
      // offers to retry the trial alone — which is what the `trial` purpose below is for.
      if (!this.installationRegistered) await this.enrolUnder(flow, "register", []);
      this.requireFlow(flow);
      await this.trialUnder(flow);
      return;
    case "trial":
      // THE UNFINISHED STEP, ON ITS OWN (F06). A registration that succeeded and a trial whose
      // answer was lost used to leave the person with a button that called the owner endpoint
      // directly, with no owner session and therefore no chance of working. This is the same
      // intention as `enrol-with-trial` minus the half that is already done, and the trial carries
      // the SAME idempotency key and the same request the lost attempt used.
      await this.trialUnder(flow);
      return;
    case "recover-uid":
      await this.enrolUnder(flow, "recover-uid", []);
      return;
    case "checkout": {
      // THE OPERAND PINNED WHEN THE FLOW WAS CREATED, not `this.pendingOfferId` as it is now: a
      // newer attempt may have replaced that field while this completion was awaiting (F01).
      if (flow.offerId === null) return;
      await this.run("open-checkout", (_client, t, i, scope) => this.checkoutWithin(scope, t, i, flow.offerId!), flow);
      return;
    }
    case "portal":
      await this.run("open-billing-portal", (_client, t, i, scope) => this.portalWithin(scope, t, i), flow);
      return;
    case "reauth":
    case "change-email":
      // These remain a reauthentication-only flow; a separate user action follows.
      void transport;
      void identity;
      return;
    case "signout-installation":
      await this.signOutInstallation({ disconnect: true }, flow);
      return;
    case "delete-account":
      if (flow.confirmationPhrase === null) return;
      await this.deleteAccountInternal(flow.confirmationPhrase, flow);
      return;
    case "revoke-device": {
      // THE OPERAND PINNED WHEN THE FLOW WAS CREATED (F01), same reasoning as `checkout` above: a
      // newer attempt may have replaced `this.pendingOfferId` while this completion was awaiting.
      const target = flow.offerId !== null ? decodeRevokeTarget(flow.offerId) : null;
      if (target === null) return;
      await this.run(
        "revoke",
        (_client, t, _i, scope) => this.revokeWithin(scope, t, target.kind, target.targetId),
        flow,
      );
      return;
    }
  }
}

/** The enrolment, as a step of the completion `flow`. */
export function enrolUnder(
  this: AccountManager,
  flow: SignInFlow,
  mode: "register" | "recover-uid",
  pairHints: readonly string[],
): Promise<void> {
  return this.run(
    "enrol-installation",
    (_client, transport, identity, scope) => this.enrolWithin(scope, transport, identity, mode, pairHints),
    flow,
  );
}

/** The trial, as a step of the completion `flow`. */
export function trialUnder(this: AccountManager, flow: SignInFlow): Promise<void> {
  return this.run(
    "start-trial",
    (_client, transport, identity, scope) => this.trialWithin(scope, transport, identity),
    flow,
  );
}

/**
 * Starts a LOGIN-ADDRESS change.
 *
 * `VERIFY_AND_CHANGE_EMAIL`: Firebase writes the new address only once somebody opens the link sent
 * TO it, so the original login keeps working until then (plan §7). A typo, or closing the app, does
 * not cut anybody off from their own account — which a direct address change would.
 *
 * The owner token is RELEASED as soon as the request is sent: holding it while waiting for a link
 * somebody may open tomorrow is exactly the long-lived owner credential this design exists to avoid.
 */
export async function requestLoginEmailChange(this: AccountManager, newEmail: string): Promise<void> {
  // THE RELEASE IS IN A `finally`, AND THAT IS THE FIX (F02). It used to be the statement after
  // `await this.run(...)`, which does not run when the call throws — so a network failure, a
  // refusal or a malformed answer left the owner session held, `needsRecentAuth` false, and the
  // next owner action running on a credential whose last check had failed. The plan's own words:
  // "Selhání odeslání změny login adresy musí mít definované ukončení owner session podle v2."
  //
  // AND IT RELEASES ONLY THE SESSION THIS OPERATION STARTED WITH (S03). The `finally` runs however
  // late the answer is, and "late" can mean after a cancel and after a NEWER sign-in has proved a
  // new owner: an unconditional release then dropped that person's session and its retention timer
  // from under them. The generation is pinned here, before the first await, and compared at the end.
  const generation = this.ownerGeneration;
  try {
    await this.run("change-login-email", async (client, _transport, _identity, scope) => {
      const owner = this.requireOwnerFor(scope);
      if (!hasRecentAuth(owner, this.now())) throw new AccountManagerError("requires-recent-login");
      // WHICH REQUEST THIS IS, taken before it is sent (T02): the answer is compared against it, and
      // `requestedAt` is when the person asked, not when the network got round to answering.
      const sequence = ++this.emailChangeRequests;
      const requestedAt = this.now();
      await client.requestLoginEmailChange(owner, newEmail, { signal: scope.abort.signal });
      // WHAT THE UI IS ALLOWED TO SAY. A successful send is not a delivered message and is not a
      // completed change — and with email-enumeration protection on, it is not even evidence that
      // the address was free. `pendingEmailChange` is a note that we asked, and nothing more.
      //
      // THE NOTE NAMES THE ACCOUNT IT IS ABOUT (S03), and `state()` shows it only beside that account
      // or beside nobody. Firebase HAS sent the message, whatever happened to this operation since,
      // so the note is written even for a scope that has ended — but never over a different owner's
      // view. What it never does is claim the change is complete: only the new mailbox decides that.
      if (this.owner !== null && this.owner.uid !== owner.uid) {
        log.warn("account: a login-email change was sent for a session a newer sign-in has replaced", {
          operation: "change-login-email",
          scopeAlive: scope.alive,
        });
      }
      // AND NEVER OVER A NEWER REQUEST'S NOTE (S03, T02). The slot is single, and the request that
      // fills it is the NEWEST ONE ASKED FOR — not the one whose answer happened to arrive last. That
      // holds for a different person's request (S03) and for the same account asking twice (T02):
      // "first@" held, "second@" asked and noted, then "first@" answering late used to write the old
      // address back as the pending one. A note the person cleared is not put back either. The
      // message to the older address WAS sent — the log keeps that fact; the page keeps the newest ask.
      if (sequence > this.emailChangeSettled) {
        this.emailChangeSettled = sequence;
        this.pendingEmailChange = { email: newEmail, requestedAt, uid: owner.uid };
      } else {
        log.info("account: a late login-email change answer left a newer pending note alone", {
          operation: "change-login-email",
          scopeAlive: scope.alive,
          sameAccount: this.pendingEmailChange !== null && this.pendingEmailChange.uid === owner.uid,
          sentUnderSequence: sequence,
          settledSequence: this.emailChangeSettled,
        });
      }
    });
  } finally {
    this.releaseOwnerSessionOf(generation, "change-login-email");
  }
}

/** Clears the "waiting for the new address to be confirmed" note. Purely local. */
export function clearPendingEmailChange(this: AccountManager): void {
  this.pendingEmailChange = null;
  // A request still out when the person cleared the note does not put it back (T02).
  this.emailChangeSettled = this.emailChangeRequests;
  this.publish();
}

/** Dismisses the note about the remembered login address. Purely local; the log line stays. */
export function dismissOwnerEmailNotice(this: AccountManager): void {
  this.ownerEmailNotice = null;
  this.publish();
}

/** Answers the refused-restore prompt. Purely local: registering is a new sign-in the caller starts. */
export function dismissRecoveryRefused(this: AccountManager, answer: "register" | "back"): void {
  if (this.recoveryRefused === null) return;
  this.recoveryRefused = null;
  // The prompt WAS the error; once answered it is not shown again as a red line.
  if (this.lastError === "nothing-to-recover") this.lastError = null;
  log.info("account: the refused-restore prompt was answered", { answer });
  this.publish();
}

/** Ends the retention a sign-in opened. The runtime calls it once the action is done. */
export function releaseOwnerSession(this: AccountManager): void {
  if (this.ownerRetentionTimer !== null) {
    clearTimeout(this.ownerRetentionTimer);
    this.ownerRetentionTimer = null;
  }
  this.ownerRetained = false;
  this.discardOwnerSession();
}

/**
 * Keeps the owner session for the follow-up action, and for no longer than the recent-auth window.
 *
 * FIVE MINUTES FROM THE AUTHENTICATION, not from the last thing that happened (plan §7: "Čekání na
 * potvrzení navazující akce má maximálně 5 minut od autentizace"). It is the same window the server
 * enforces on `auth_time`, so a credential this manager still held past it would be one every
 * destructive door refuses anyway — with a worse error.
 */
export function retainOwner(this: AccountManager, session: OwnerSession): void {
  this.ownerRetained = true;
  if (this.ownerRetentionTimer !== null) clearTimeout(this.ownerRetentionTimer);
  // A SESSION WITH NO PROVEN `auth_time` IS STILL RETAINED FOR THE FULL WINDOW, and that is not a
  // loophole (F08). Retention is how long the credential is KEPT, not what it is allowed to do:
  // `hasRecentAuth` answers false for such a session, so every destructive door refuses it locally
  // and the server refuses it again. Retaining it for zero milliseconds would instead break the one
  // thing that works — an enrolment chain, which needs the credential and needs no recent-auth
  // claim — by arming a timer that fires in the middle of it.
  const authenticatedAt = session.authenticatedAt ?? this.now();
  const remaining = Math.max(0, authenticatedAt + RECENT_AUTH_WINDOW_MS - this.now());
  this.ownerRetentionTimer = setTimeout(() => {
    this.ownerRetentionTimer = null;
    this.releaseOwnerSession();
  }, remaining);
  this.ownerRetentionTimer.unref?.();
}

/**
 * Releases the owner credential unless a purpose chain owns it — and only if it is still the
 * credential the operation started with (S03).
 *
 * Every direct entry point calls this when its operation ends, which is what plan §7's "Konec owner
 * session" column asks for. Inside a chain it does nothing, and the chain's own `finally` releases
 * once. `generation` is `ownerGeneration` as it was when the operation began: a cleanup that runs
 * after a cancel and a newer sign-in must not end the newer person's session.
 */
export function releaseAfterOperation(this: AccountManager, generation: number, operation: string): void {
  if (this.purposeDepth > 0) return;
  this.releaseOwnerSessionOf(generation, operation);
}

/**
 * `releaseOwnerSession()`, for the operation that started under `generation` and no other (S03).
 *
 * A release moves the generation, so an operation whose session was already released (a cancel, a
 * closed panel, the retention lapsing) finds a mismatch and does nothing — as does one whose session
 * was REPLACED by a newer sign-in, which is the case that used to cost the newer person their
 * session and its retention timer. The skip is logged, because a cleanup that did not run is the
 * kind of thing a developer reading the log after a bug report needs to be able to see.
 */
export function releaseOwnerSessionOf(this: AccountManager, generation: number, operation: string): void {
  if (this.ownerGeneration !== generation) {
    log.info("account: cleanup left a newer owner session alone", {
      operation,
      startedUnder: generation,
      current: this.ownerGeneration,
    });
    return;
  }
  this.releaseOwnerSession();
}

export function requireBroker(this: AccountManager): EmailSignInBroker {
  const broker = this.deps.broker ?? null;
  if (!this.configured || broker === null) throw new AccountManagerError("auth-unavailable");
  return broker;
}
