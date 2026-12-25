import { type OwnerSession } from "./account-client.js";
import { mayBindDifferentAccount, toAccountErrorCode } from "./account-state.js";
import {
  matchesAccountDisplay,
  parseRememberedOwnerEmail,
  sameEmail,
  serializeRememberedOwnerEmail,
  type RememberedOwnerEmail,
} from "./remembered-owner-email.js";
import { AccountCallableError, type AccountTransport } from "./account-transport.js";
import { bindingSaysEnrolled, type InstallationBindingMarker } from "./account-binding.js";
import type { AccountOverview } from "../mobile/mobile-schemas.js";
import type { AccountManager } from "./account-manager.js";
import {
  type InstallationIdentity,
  type OperationScope,
  type RegistrationRequest,
  log,
  AccountManagerError,
  codeOf,
} from "./account-manager-support.js";

// --- enrolment ---------------------------------------------------------------------------------

/**
 * Creates the account if it does not exist, then enrols THIS machine.
 *
 * The two-leg handshake in one call because they are one user action: leg 1 runs as the
 * installation and the server records that caller's uid on the challenge; leg 2 runs as the owner
 * and names only the challenge and the signature. Neither leg can name the other's identity, which
 * is what stops an anonymous session claiming an account and an owner session claiming somebody
 * else's installation.
 */
export async function enrolThisInstallation(
  this: AccountManager,
  /**
   * `recover-uid`, exactly as the generated contract spells it.
   *
   * It used to be `recover` — a value the server's schema does not accept — so the recovery leg
   * was refused as malformed against a correct backend. The one path that exists for a desktop
   * that has lost its refresh token could never run at all.
   */
  mode: "register" | "recover-uid" = "register",
  pairHints: readonly string[] = [],
): Promise<void> {
  const generation = this.ownerGeneration;
  await this.run("enrol-installation", (_client, transport, identity, scope) =>
    this.enrolWithin(scope, transport, identity, mode, pairHints),
  );
  // The credential the enrolment needed is done with — UNLESS this is the first half of a
  // register-then-trial chain, which still needs it. Everything the page shows from here on is read
  // through the INSTALLATION session either way.
  this.releaseAfterOperation(generation, "enrol-installation");
}

/**
 * The enrolment itself, under one operation scope (R01).
 *
 * `scope` is checked before every mutation and after every await: a cancel, a closed panel, a
 * dispose or a NEWER sign-in during `ensureAccount` means no challenge is minted; during the
 * challenge means nothing is signed and sent; and a newer owner session is never the one the next
 * transport call runs as. WHAT THE SERVER HAS ALREADY DONE IS RECORDED REGARDLESS: a registration the
 * server accepted while the flow was being cancelled is a registered machine, and the marker and the
 * flag say so — cancel rolls nothing back, it stops the next step.
 */
/** @internal */
export async function enrolWithin(
  this: AccountManager,
  scope: OperationScope,
  transport: AccountTransport,
  identity: InstallationIdentity,
  mode: "register" | "recover-uid",
  pairHints: readonly string[],
): Promise<void> {
  const owner = this.requireOwnerFor(scope);
  if (!owner.emailVerified) throw new AccountManagerError("requires-recent-login");
  if (!mayBindDifferentAccount(this.overview, this.installationRegistered)) {
    // Re-binding a machine whose pairings and relay identity belong to another account is how
    // one person's phone ends up listed under somebody else's account.
    throw new AccountManagerError("account-mismatch");
  }
  // THE INTENT, DURABLY, BEFORE THE SERVER IS ASKED (G13). A crash after the server has enrolled
  // this machine and before `bound` is written used to leave no marker at all — and no marker read
  // as "never enrolled", which is the one answer the guard must not give for a machine the server
  // now knows. An intent that cannot be written is a store that cannot hold the confirmation
  // either, so the enrolment is refused rather than performed on a machine that could not remember
  // it.
  if (!(await this.recordBinding("enrolling"))) throw new AccountManagerError("unknown");
  this.requireScope(scope);
  // ONE KEY PER MUTATION, HELD ACROSS ITS RETRIES (F06). `ensureAccount` and the registration are
  // two mutations with two keys, and neither shares one with the trial: a retry after a lost
  // answer has to be recognisable as the SAME request, and a new key would make it a second one.
  await this.mutate(scope, "ensure-account", owner.uid, {}, (_request, key) =>
    transport.ensureAccount(key, { signal: scope.abort.signal }),
  );
  this.requireScope(scope);

  // THE SAME REQUEST, OR A NEW ONE (R03). A registration whose answer was lost is resumed with the
  // challenge, the signature, the mode, the label and the hints it was sent with — the server
  // digests all of those under the key, and a fresh challenge under the old key is refused as
  // `idempotency-key-reused`. Only when nothing is pending is a new challenge minted.
  let request = this.pendingRequest<RegistrationRequest>("enrol", owner.uid);
  if (request === null) {
    const challenge = await transport.beginInstallationRegistration(
      {
        installationId: identity.installationId,
        publicKey: identity.publicKeyBase64Url,
        ...(this.deps.installationLabel === undefined ? {} : { label: this.deps.installationLabel }),
      },
      // THE SCOPE'S SIGNAL, ALL THE WAY DOWN (S02). The guard above ran, and then the transport waits
      // for a token; a cancel that lands during that wait must stop the request from being sent.
      { signal: scope.abort.signal },
    );
    this.requireScope(scope);
    // The transcript comes from the SERVER and is signed verbatim. A transcript each side assembles
    // from its own idea of the format is a signature that verifies until somebody edits one of them.
    const signature = identity.signChallenge(Buffer.from(challenge.transcript, "utf8"));
    // THE PAIRS THIS MACHINE ALREADY HAS. Locators, not evidence: the server proves ownership from
    // each pair's own server-written `publicMeta.desktopUid`. Passing none meant a desktop that had
    // paired before it had an account enrolled with its phones left behind — §6.5's whole case.
    const hints = pairHints.length > 0 ? pairHints : (this.deps.knownPairIds?.() ?? []);
    request = {
      challengeId: challenge.challengeId,
      signature: signature.toString("base64url"),
      mode,
      ...(this.deps.installationLabel === undefined ? {} : { label: this.deps.installationLabel }),
      ...(hints.length === 0 ? {} : { pairHints: [...hints] }),
    };
  }
  this.requireScope(scope);
  // WHAT THE MACHINE'S BINDING WAS WHEN THIS REQUEST WENT OUT (S01). Compared after the answer.
  const revision = this.bindingRevision;
  const result = await this.mutate(scope, "enrol", owner.uid, request, (sent, key) =>
    transport.completeInstallationRegistration({ ...sent, idempotencyKey: key }, { signal: scope.abort.signal }),
  );
  // THE SERVER HAS ANSWERED, AND WHAT IT DID IS RECORDED WHETHER OR NOT THIS SCOPE IS STILL WANTED.
  // `uid-recovered` IS A SUCCESS — it is the whole answer the recovery mode exists to receive — and
  // treating it as a refusal meant a recovery that worked on the server was reported to the user as a
  // failure, with the local state left saying the machine was not enrolled.
  //
  // BUT NOT OVER A NEWER AUTHORITATIVE ANSWER (S01). "Regardless of the scope" is right for a cancel
  // — cancel rolls nothing back — and wrong once something authoritative has landed since this
  // request was sent: a newer flow's registration, an overview, a sign-out. A late refusal then wrote
  // `none` over a `bound` the newer flow had just confirmed, and a late success wrote `bound` back
  // over a sign-out. The late answer is still THIS operation's result — the refusal is thrown, the
  // success continues — but the shared state is not its to write. What settles the machine instead
  // is a fresh, ordered overview read issued now, after both; until it answers, the marker stays as
  // the newer authority left it, which is the conservative choice in both directions.
  if (this.bindingRevision !== revision) {
    log.warn("account: a registration answered after a newer binding was applied; not written", {
      operation: "enrol-installation",
      answer: result.status,
      scopeAlive: scope.alive,
      sentUnderRevision: revision,
      currentRevision: this.bindingRevision,
    });
    this.diagnostics.record({
      at: this.now(),
      event: "account.binding-marker",
      status: `late-answer-withheld:${result.status}`,
      level: "warn",
    });
    await this.reconcileBinding(transport);
    if (result.status === "refused") throw new AccountManagerError(toAccountErrorCode({ details: result.errorReason }));
    this.requireScope(scope);
    return;
  }
  if (result.status === "refused") {
    // The server did NOT enrol this machine: the intent is withdrawn, and the identity is free.
    await this.applyBinding("none", "operation");
    const code = toAccountErrorCode({ details: result.errorReason });
    // The server collapses every non-cap refusal into `account-mismatch`, so for a restore it
    // means "this computer was never enrolled here". Ask before anything else happens.
    if (mode === "recover-uid" && code === "account-mismatch") {
      // Only for the operation the page is still waiting on — the same rule `lastError` follows.
      if (scope.alive) this.recoveryRefused = { email: owner.email, at: this.now() };
      log.warn("account: the server refused a restore; nothing to recover for this account", { mode });
      throw new AccountManagerError("nothing-to-recover");
    }
    log.warn("account: the server refused the registration", { mode, code });
    throw new AccountManagerError(code);
  }
  this.recoveryRefused = null;
  // The durable marker, written as soon as the server says the enrolment stands — BEFORE the
  // overview read below, which can fail. A write that fails here leaves `enrolling`, which the
  // guard treats as bound: the machine keeps its identity, and the next server answer settles it.
  await this.applyBinding("bound", "operation");
  // The re-read is ordered against every other overview read, so it cannot overwrite a newer
  // answer; it is only refused as a STEP once the truth above has been recorded.
  this.requireScope(scope);
  await this.refreshOverviewInternal(transport);
}

/**
 * The safe way to find out what this machine IS when two answers disagree about the order they
 * happened in (S01): ask the server again, now, after both. The read is ordered like every other
 * overview read, so it cannot itself be overtaken by an older one. A failure changes nothing — the
 * marker keeps the newer authority's answer — and is logged, because a reconciliation that could not
 * run is what a developer needs to see next to the warning that asked for it.
 */
export async function reconcileBinding(this: AccountManager, transport: AccountTransport): Promise<void> {
  try {
    await this.refreshOverviewInternal(transport);
  } catch (error) {
    log.warn("account: the binding could not be re-read after a late registration answer", {
      code: codeOf(error),
    });
  }
}

/**
 * Applies an AUTHORITATIVE answer about this machine's binding — the flag, the marker and the
 * revision, together (S01). Every place that learns from the server whether this machine is bound
 * goes through here, so a registration answer can tell whether anything landed after it was sent.
 */
export async function applyBinding(
  this: AccountManager,
  marker: "bound" | "none",
  source: "operation" | "overview-read",
): Promise<boolean> {
  this.bindingRevision += 1;
  // AN OPERATION'S ANSWER FENCES EVERY READ ALREADY OUT (T01); a read's own answer does not, or the
  // second of two in-order answers would be thrown away for having been issued beside the first.
  if (source === "operation") this.bindingWrittenByOperationAt = this.bindingRevision;
  const registered = marker === "bound";
  if (this.installationRegistered !== registered && this.trialIneligibility !== "trial-already-used") {
    this.trialIneligibility = null;
    this.trialIneligibilityOwnerUid = null;
  }
  this.installationRegistered = registered;
  // A machine no longer bound to an account has no owner address to remind anybody of.
  if (marker === "none") this.forgetRememberedOwnerEmail();
  return this.recordBinding(marker);
}

/**
 * Restores what this machine already is, from its PERSISTENT installation session alone.
 *
 * Called by the runtime at start-up. Before it, a restarted desktop had no owner session and
 * therefore no account state at all: the page said "not enrolled" until somebody signed in again,
 * on a machine that was enrolled the whole time. Quiet by construction — a failure here is a
 * machine that has not enrolled yet, which is not an error.
 */
export async function restoreFromInstallation(this: AccountManager): Promise<void> {
  if (!this.configured) return;
  // THE LOCAL MARKER FIRST, before anything is asked over the network (F12). The overview read
  // below uses the persisted refresh token, so on the one start-up that matters — the one where
  // that token has been rejected — it cannot answer this question at all, and the answer it fails
  // to give is the guard that stops a new anonymous uid being minted.
  //
  // The PAGE shows `bound` and nothing else as enrolled; the GUARD (in the runtime) keeps the
  // identity for `enrolling`, `absent` and `unknown` too. Those are different questions: what to
  // display while the server has not answered, and what may be destroyed meanwhile.
  this.installationRegistered = bindingSaysEnrolled(this.deps.readInstallationBinding?.() ?? "absent");
  // Local too, and before the network for the same reason: an offline start still shows the address.
  this.loadRememberedOwnerEmail();
  this.publish();
  try {
    await this.refreshOverviewInternal(this.deps.transport!);
  } catch (error) {
    // ONLY AN ANSWER THAT IS STILL THE NEWEST REACHES THIS CATCH (T01). `refreshOverviewInternal`
    // swallows the failure of a read that a newer read or an operation has overtaken, so the
    // `overview = null` and the `none` below can no longer erase a registration that completed while
    // the start-up read was out. The runtime does not await this method; it runs beside the first
    // sign-in, and a `not-bound-to-an-account` for the machine this WAS is not an answer about the
    // machine it has since become.
    this.overview = null;
    if (error instanceof AccountCallableError && error.reason === "not-bound-to-an-account") {
      // THE SERVER ANSWERED, and the answer is "not bound". That is the one thing that may write
      // `none` — for a fresh install, and for one an older build never wrote a marker for (G13). It
      // is the READ's answer, so it fences nothing issued after it.
      await this.applyBinding("none", "overview-read");
    } else {
      // The control plane could not be reached, or the credential was refused. NEITHER is evidence
      // that this machine was never enrolled: the durable marker keeps its answer, and the page shows
      // the unenrolled state only when nothing local says otherwise. The next foreground action
      // surfaces a real error.
      this.installationRegistered = bindingSaysEnrolled(this.deps.readInstallationBinding?.() ?? "absent");
    }
  }
  this.publish();
}

// --- the remembered login address (see `remembered-owner-email.ts`) ----------------------------------
//
// Every disagreement is TOLD and LOGGED: the owner sees an `ownerEmailNotice` until they dismiss it,
// and the desktop log and the diagnostics ring get a fixed line. Neither of those carries the
// address — the module header's rule for the log holds here too.

export function loadRememberedOwnerEmail(this: AccountManager): void {
  if (this.rememberedOwnerLoaded || !this.deps.readRememberedOwnerEmail) return;
  this.rememberedOwnerLoaded = true;
  let parsed: RememberedOwnerEmail | null | "corrupt";
  try {
    parsed = parseRememberedOwnerEmail(this.deps.readRememberedOwnerEmail());
  } catch (error) {
    this.reportRememberedOwnerEmailFailure("read", error);
    return;
  }
  if (parsed === "corrupt") {
    this.reportRememberedOwnerEmailFailure("read", new Error("unreadable record"));
    this.enqueueRememberedOwnerEmailWrite(null);
    return;
  }
  this.rememberedOwner = parsed;
}

/** Remembers a PROVED owner's address, and tells the owner when it is not the one remembered. */
/** @internal */
export function rememberOwnerEmail(this: AccountManager, session: OwnerSession): void {
  if (!session.emailVerified || !this.deps.writeRememberedOwnerEmail) return;
  this.loadRememberedOwnerEmail();
  const previous = this.rememberedOwner;
  if (previous !== null && previous.uid === session.uid && sameEmail(previous.email, session.email)) return;
  if (previous !== null) {
    const sameAccount = previous.uid === session.uid;
    this.ownerEmailNotice = {
      kind: "changed",
      previous: previous.email,
      current: session.email,
      sameAccount,
      at: this.now(),
    };
    log.warn("account: signed in with a different login email than the one remembered on this computer", {
      sameAccount,
    });
    this.diagnostics.record({
      at: this.now(),
      event: "account.remembered-email",
      status: sameAccount ? "changed" : "changed-account",
      level: "warn",
    });
  }
  // No publish of its own: both callers are inside an operation that publishes when it settles.
  this.rememberedOwner = { email: session.email, uid: session.uid, savedAt: this.now() };
  this.enqueueRememberedOwnerEmailWrite(this.rememberedOwner);
}

/**
 * Compares the remembered address with the server's masked one, and forgets it when they disagree.
 *
 * A live owner session is the stronger evidence — its address was proved minutes ago and remembered
 * then — so the check is for the ordinary case, a desktop running on its installation session.
 */
export function checkRememberedOwnerEmail(this: AccountManager, overview: AccountOverview): void {
  this.loadRememberedOwnerEmail();
  const remembered = this.rememberedOwner;
  if (remembered === null || this.owner !== null) return;
  if (matchesAccountDisplay(remembered.email, overview.accountDisplay) !== "mismatch") return;
  this.ownerEmailNotice = {
    kind: "mismatch",
    remembered: remembered.email,
    accountDisplay: overview.accountDisplay ?? "",
    at: this.now(),
  };
  log.warn("account: the login email remembered on this computer does not match the account; forgotten");
  this.diagnostics.record({
    at: this.now(),
    event: "account.remembered-email",
    status: "mismatch",
    level: "warn",
  });
  this.rememberedOwner = null;
  this.enqueueRememberedOwnerEmailWrite(null);
  this.publish();
}

/** A deliberate forget — the machine is no longer bound. Nothing disagreed, so nobody is told. */
export function forgetRememberedOwnerEmail(this: AccountManager): void {
  this.loadRememberedOwnerEmail();
  if (this.rememberedOwner === null) return;
  this.rememberedOwner = null;
  this.enqueueRememberedOwnerEmailWrite(null);
  log.info("account: the remembered login email was forgotten with the installation binding");
}

export function enqueueRememberedOwnerEmailWrite(this: AccountManager, value: RememberedOwnerEmail | null): void {
  const write = this.deps.writeRememberedOwnerEmail;
  if (!write) return;
  this.rememberedOwnerWrite = this.rememberedOwnerWrite.then(async () => {
    try {
      await write(value === null ? null : serializeRememberedOwnerEmail(value));
    } catch (error) {
      this.reportRememberedOwnerEmailFailure("write", error);
    }
  });
}

export function reportRememberedOwnerEmailFailure(
  this: AccountManager,
  operation: "read" | "write",
  error: unknown,
): void {
  this.ownerEmailNotice = { kind: "storage-failed", operation, at: this.now() };
  log.error(`account: the remembered login email could not be ${operation === "read" ? "read" : "saved"}`, {
    error: error instanceof Error ? error.message : String(error),
  });
  this.diagnostics.record({
    at: this.now(),
    event: "account.remembered-email",
    status: `${operation}-failed`,
    level: "error",
  });
  this.publish();
}

/** Settles every pending write of the remembered address. For tests and an orderly shutdown. */
export async function flushRememberedOwnerEmail(this: AccountManager): Promise<void> {
  await this.rememberedOwnerWrite;
}

/**
 * Writes a binding marker and REPORTS a failure instead of swallowing it (G13).
 *
 * The marker is a security assumption — the guard on the anonymous fallback reads it — and a write
 * that quietly did nothing left the disk saying whatever it said before. Nothing here can make the
 * store work; what it can do is leave a fail-closed state behind (the caller chooses which) and put
 * the failure where a diagnostics report will carry it.
 */
export async function recordBinding(this: AccountManager, marker: InstallationBindingMarker): Promise<boolean> {
  if (!this.deps.writeInstallationBinding) return true;
  try {
    await this.deps.writeInstallationBinding(marker);
    return true;
  } catch (error) {
    log.error("account: the installation binding marker could not be written", {
      marker,
      error: error instanceof Error ? error.message : String(error),
    });
    this.diagnostics.record({
      at: this.now(),
      event: "account.binding-marker",
      status: `write-failed:${marker}`,
      level: "error",
    });
    return false;
  }
}
