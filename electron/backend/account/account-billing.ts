import { type OwnerSession } from "./account-client.js";
import { toAccountErrorCode } from "./account-state.js";
import { type AccountTransport } from "./account-transport.js";
import { checkBillingUrl } from "./billing-url.js";
import type { AccountManager } from "./account-manager.js";
import {
  CHECKOUT_LINK_COPY_TTL_MS,
  type InstallationIdentity,
  type OperationScope,
  log,
  AccountManagerError,
  type RevokeKind,
  codeOf,
} from "./account-manager-support.js";

export async function startTrial(this: AccountManager): Promise<void> {
  const generation = this.ownerGeneration;
  await this.run("start-trial", (_client, transport, identity, scope) => this.trialWithin(scope, transport, identity));
  this.releaseAfterOperation(generation, "start-trial");
}

/** @internal */
export async function trialWithin(
  this: AccountManager,
  scope: OperationScope,
  transport: AccountTransport,
  identity: InstallationIdentity,
): Promise<void> {
  const owner = this.requireOwnerFor(scope);
  // THE TRIAL'S OWN KEY, kept until the answer is definite (F06). A trial whose response was lost
  // is retried as the same request, so the server's idempotency record recognises it — which is
  // what makes "the resume performs only the unfinished step" mean something rather than being a
  // second trial with a new name.
  const result = await this.mutate(
    scope,
    "trial",
    owner.uid,
    { installationId: identity.installationId },
    (sent, key) => transport.startTrial({ ...sent, idempotencyKey: key }, { signal: scope.abort.signal }),
  );
  this.requireScope(scope);
  // `not-eligible` carries WHY — the trial tombstone for this key, an account that has already
  // paid, a key that belongs elsewhere — and the page needs the reason, not just a refusal.
  if (result.status === "not-eligible") {
    const code = toAccountErrorCode({ code: result.reason });
    if (
      code === "trial-already-used" ||
      code === "trial-account-has-billing-history" ||
      code === "trial-account-has-active-entitlement"
    ) {
      this.trialIneligibility = code;
      this.trialIneligibilityOwnerUid = owner.uid;
    }
    throw new AccountManagerError(code);
  }
  this.trialIneligibility = null;
  this.trialIneligibilityOwnerUid = null;
  // THE TOKEN BEFORE THE PAGE. The overview below is what makes the page say "trial" and offer
  // "Pair a phone"; the old token would have that click refused with `entitlement-required` until
  // the token-refresh marker happened to arrive. The server answers only once the claims are issued,
  // so one refresh here is enough. A failed refresh does not undo a trial that was granted — the
  // marker listener and the next expiry still pick the claims up.
  if (result.claimsChanged) {
    try {
      await this.deps.refreshInstallationToken?.();
    } catch (error) {
      log.warn("account: the installation token could not be refreshed after the trial started", {
        code: codeOf(error),
      });
    }
  }
  this.requireScope(scope);
  await this.refreshOverviewInternal(transport);
}

// --- reading ------------------------------------------------------------------------------------

export async function refreshOverview(this: AccountManager): Promise<void> {
  await this.run("refresh-overview", async (_client, transport) => {
    await this.refreshOverviewInternal(transport);
  });
}

/**
 * Called by the runtime when the server's token-refresh marker moves.
 *
 * The marker means "your claims changed": a new token has to be fetched AND the overview re-read,
 * because what changed may be the thing the page is showing. Deliberately quiet — it must not
 * flash a busy state on every window for a background refresh.
 */
export async function onClaimsChanged(this: AccountManager): Promise<void> {
  if (!this.configured) return;
  try {
    // The OWNER session only if one happens to be held — it usually is not, and that is the point:
    // the marker means the INSTALLATION's claims changed, and the runtime force-refreshes that
    // session and restarts its streams (see `runtime.ts`). Re-reading the overview here is what
    // makes the page agree with the new claims.
    if (this.owner !== null) await this.refreshOwner(this.owner);
    await this.refreshOverviewInternal(this.deps.transport!);
  } catch {
    // A background refresh that fails changes nothing a user asked for. The next foreground action
    // will surface a real error.
  }
  this.publish();
}

/**
 * Refreshes `owner` and keeps the result ONLY if it is still the session that was asked about (R02).
 *
 * Between the request and the answer the session may have been released (a cancel, a closed panel,
 * the retention lapsing) or replaced (a newer sign-in). Either moves `ownerGeneration`, and either
 * aborts the request through `ownerAbort`; if the answer arrives anyway it is dropped, because
 * writing it back would put a released credential in the manager with no retention timer over it, or
 * overwrite the newer person's session with the older one's.
 */
export async function refreshOwner(this: AccountManager, owner: OwnerSession): Promise<OwnerSession | null> {
  const generation = this.ownerGeneration;
  const signal = this.ownerAbort?.signal;
  let refreshed: OwnerSession;
  try {
    refreshed = await this.deps.client!.refresh(owner, signal === undefined ? undefined : { signal });
  } catch (error) {
    // The session went away while the refresh was out: that is the answer, not the network.
    if (this.owner === null) throw new AccountManagerError("invalid-credentials");
    if (this.ownerGeneration !== generation) throw new AccountManagerError("sign-in-superseded");
    throw error;
  }
  if (this.owner === null) throw new AccountManagerError("invalid-credentials");
  if (this.ownerGeneration !== generation) throw new AccountManagerError("sign-in-superseded");
  this.owner = refreshed;
  // A confirmed login-address change arrives here: the refreshed token names the new address.
  this.rememberOwnerEmail(refreshed);
  return refreshed;
}

// --- billing -------------------------------------------------------------------------------------

/**
 * Asks for a checkout URL and opens it in the user's own browser.
 *
 * The URL is validated against the exact host allowlist and opened once. The manager keeps it in
 * memory for a short copy window; the renderer can ask the main process to copy it but never sees
 * the URL itself.
 */
export async function openCheckout(this: AccountManager, offerId: string): Promise<"opened" | "pending"> {
  const generation = this.ownerGeneration;
  const outcome = await this.run("open-checkout", (_client, transport, identity, scope) =>
    this.checkoutWithin(scope, transport, identity, offerId),
  );
  this.releaseAfterOperation(generation, "open-checkout");
  return outcome;
}

/** A short-lived, main-process-only copy source for a checkout already opened by this app. */
export function checkoutUrlForCopy(this: AccountManager, offerId: string): string | null {
  const entry = this.recentCheckoutLink;
  if (entry === null || entry.expiresAt <= this.now()) {
    this.recentCheckoutLink = null;
    return null;
  }
  if (entry.offerId !== offerId) return null;
  if (checkBillingUrl(entry.url, this.deps.billingHosts?.() ?? []) !== null) {
    this.recentCheckoutLink = null;
    return null;
  }
  return entry.url;
}

/** @internal */
export async function checkoutWithin(
  this: AccountManager,
  scope: OperationScope,
  transport: AccountTransport,
  identity: InstallationIdentity,
  offerId: string,
): Promise<"opened" | "pending"> {
  // NOT `requireOwnerFor(scope)`: billing is authorized server-side by this desktop's own active
  // installation (I3), not by a live owner session — an owner sign-in is a brief verification step,
  // not the credential billing should depend on. `requireScope` alone is the same check
  // `portalWithin` already makes.
  this.requireScope(scope);
  // Same rule, and here it is money: a checkout whose answer was lost must be retried as the same
  // intent rather than as a second one (F06) — and a DIFFERENT offer asked for while that answer is
  // still unknown does not inherit the old intent (R03): `mutate` first re-sends the old request,
  // verbatim, and opens nothing from it; only then does the new offer get a key of its own.
  const result = await this.mutate(
    scope,
    "checkout",
    identity.installationId,
    { offerId, installationId: identity.installationId },
    (sent, key) => transport.createCheckout({ ...sent, idempotencyKey: key }, { signal: scope.abort.signal }),
  );
  if (result.status === "ready" && result.checkoutUrl) {
    await this.openBillingUrl(scope, result.checkoutUrl);
    this.recentCheckoutLink = {
      offerId,
      url: result.checkoutUrl,
      expiresAt: this.now() + CHECKOUT_LINK_COPY_TTL_MS,
    };
    return "opened" as const;
  }
  if (result.status === "checkout-pending") return "pending" as const;
  throw new AccountManagerError(toAccountErrorCode({ details: result.errorReason }));
}

/** A FRESH portal session every time. Paddle's URL is temporary and must never be cached. */
export async function openBillingPortal(this: AccountManager): Promise<void> {
  const generation = this.ownerGeneration;
  await this.run("open-billing-portal", (_client, transport, identity, scope) =>
    this.portalWithin(scope, transport, identity),
  );
  this.releaseAfterOperation(generation, "open-billing-portal");
}

/** @internal */
export async function portalWithin(
  this: AccountManager,
  scope: OperationScope,
  transport: AccountTransport,
  identity: InstallationIdentity,
): Promise<void> {
  this.requireScope(scope);
  const result = await transport.createPortalSession(
    { installationId: identity.installationId },
    { signal: scope.abort.signal },
  );
  if (result.status !== "ready" || !result.portalUrl) {
    throw new AccountManagerError(toAccountErrorCode({ details: result.errorReason }));
  }
  await this.openBillingUrl(scope, result.portalUrl);
}

/**
 * The one place a billing URL leaves this process.
 *
 * HTTPS and an EXACT host from the resolved billing allowlist, checked HERE and not only at the
 * server (plan §2 asks for both boundaries). "It came from the callable" is not a property that
 * survives a malformed or compromised response, and the opener's job is to hand a URL to the
 * operating system — `shell.openExternal` invokes the registered protocol handler, so the last
 * check before it is the one that matters.
 *
 * AND THE OPERATION HAS TO STILL BE WANTED (R01). The answer to a checkout or portal request used to
 * open a browser whenever it arrived — after the flow was cancelled, after the panel that asked for
 * it had closed. A URL is the one side effect here that cannot be taken back.
 */
export async function openBillingUrl(this: AccountManager, scope: OperationScope, url: string): Promise<void> {
  const allowlist = this.deps.billingHosts?.() ?? [];
  const refusal = checkBillingUrl(url, allowlist);
  if (refusal !== null) {
    // A REFUSAL, not a silent success. A checkout that "worked" and opened nothing is a payment
    // problem the user cannot act on and support cannot see.
    throw new AccountManagerError(refusal === "no-allowlist" ? "billing-unconfigured" : "checkout-url-not-allowed");
  }
  this.requireScope(scope);
  await this.deps.openExternal(url);
}

// --- revocation and deletion ---------------------------------------------------------------------

export async function revoke(this: AccountManager, kind: RevokeKind, targetId?: string): Promise<void> {
  await this.run("revoke", (_client, transport, _identity, scope) =>
    this.revokeWithin(scope, transport, kind, targetId),
  );
}

/**
 * The revoke itself, factored out of {@link revoke} so the `revoke-device` purpose (a retry after a
 * server `reauthentication-required` refusal, plan §7/C2) can run the SAME request under its own
 * flow's scope instead of duplicating it.
 */
/** @internal */
export async function revokeWithin(
  this: AccountManager,
  scope: OperationScope,
  transport: AccountTransport,
  kind: RevokeKind,
  targetId: string | undefined,
): Promise<void> {
  this.requireScope(scope);
  await transport.revokeAccountDevice(
    {
      kind,
      ...(targetId === undefined ? {} : { targetId }),
      idempotencyKey: this.newKey(),
    },
    { signal: scope.abort.signal },
  );
  await this.refreshOverviewInternal(transport);
}

export async function acknowledgeNotice(this: AccountManager, noticeId: string): Promise<void> {
  await this.run("acknowledge-notice", async (_client, transport, _identity, scope) => {
    await transport.acknowledgeNotice(noticeId, { signal: scope.abort.signal });
    await this.refreshOverviewInternal(transport);
  });
}
