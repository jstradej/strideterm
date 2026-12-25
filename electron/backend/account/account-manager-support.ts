import { AccountAuthError, type OwnerSession } from "./account-client.js";
import { type SignInAttemptRef, type SignInPurpose } from "./email-signin-broker.js";
import { toAccountErrorCode, type AccountErrorCode } from "./account-state.js";
import { AccountCallableError, type AccountTransport } from "./account-transport.js";
import { getLogger } from "../logger.js";

export const CHECKOUT_LINK_COPY_TTL_MS = 60 * 60_000;

/** The installation half: its stable id, its Ed25519 public key and the signature over a transcript. */
export interface InstallationIdentity {
  readonly installationId: string;
  readonly publicKeyBase64Url: string;
  signChallenge(transcript: Buffer): Buffer;
}

/**
 * The lifetime of ONE operation, and the generation everything it does is checked against.
 *
 * R01. The sign-in completion had a lifecycle (`SignInFlow`, below) and the steps it called did not:
 * `enrolThisInstallation()`, `startTrial()`, `openCheckout()` and `openBillingPortal()` took no context
 * and no signal, so a cancel that ended the flow stopped the NEXT step of the flow and nothing inside
 * the step already running. After `await ensureAccount()` a new registration challenge was minted for
 * a flow nobody wanted any more; after a new sign-in the next step fetched "the owner" and got the
 * newer person's token; and a checkout whose answer arrived after the panel closed opened a browser.
 *
 * Every operation — a direct one started from the account page, or a step inside a completion — now
 * runs under one of these. Three things it carries:
 *
 *   - `alive`, ended by a cancel, a resend, the owning panel closing, a sign-out, a dispose or a newer
 *     sign-in. `requireScope()` is called after every await, before every mutation and before a URL
 *     is handed to the operating system, and refuses once this is false.
 *   - `abort`, so the requests the operation still has in flight go with it.
 *   - `ownerGeneration`: WHICH owner session the operation runs as. `this.ownerGeneration` moves
 *     whenever the owner session is set or dropped, so a step that started under one person's
 *     sign-in cannot continue under a newer one's — the token belongs to the operation's context, not
 *     to whichever session the manager happens to hold when the step gets round to asking.
 *
 * A performed server mutation is NOT undone by any of this. What ends is the next step; what the
 * server has already done is recorded as done (see `enrolWithin`).
 */
export interface OperationScope {
  /** Monotonic, so a stale scope can ask "am I still the one" without comparing object identity. */
  readonly id: number;
  /** Aborts every request this operation still has in flight when it ends. */
  readonly abort: AbortController;
  /** The owner generation this operation runs under, or null while it has no owner yet. */
  ownerGeneration: number | null;
  alive: boolean;
}

/**
 * Everything ONE completion is allowed to know, captured before the code is presented and never
 * changed afterwards.
 *
 * F01. `confirmEmailSignIn()` used to read `broker.purpose`, `this.pendingOfferId` and "the current
 * attempt" at each step, and those are three questions with three different answers once a cancel or
 * a resend has happened in the middle of an await. What replaced them is this: an immutable record of
 * WHICH attempt this is, what it is for, and what it is to do afterwards — plus the two things that
 * end it, `alive` and an `AbortController`, which it shares with every other operation as an
 * {@link OperationScope}.
 *
 * The candidate session lives HERE rather than on the manager (F02), which is what makes "a failed
 * verification cannot leave a usable owner session" a property of the shape rather than of remembering
 * to clear a field: a flow that is not the active one can neither promote its candidate nor reach the
 * manager's, and the flow object goes out of scope with the call.
 */
export interface SignInFlow extends OperationScope {
  /** The broker attempt this completion belongs to. Presented to `finish`/`cancel`. */
  readonly ref: SignInAttemptRef;
  readonly purpose: SignInPurpose;
  /**
   * The operand of a purpose that has one, pinned at the same moment as everything else.
   *
   * ONE STRING SLOT FOR TWO PURPOSES. `checkout` puts a bare offer id here; `revoke-device` puts
   * `encodeRevokeTarget(...)`'s packed `[kind, targetId]`. Widening this to a real union would also
   * widen `beginEmailSignIn`'s wire parameter — IPC, preload and the store all the way to the
   * renderer — for what is, on both sides, the one thing every purpose-with-an-operand needs: a
   * single opaque string captured now and handed back unchanged when the identity is proved.
   */
  readonly offerId: string | null;
  readonly confirmationPhrase: string | null;
  /** The verification window: at most two minutes from the moment the code was presented. */
  readonly deadline: number;
  /**
   * The session this flow has redeemed but not yet proved.
   *
   * NOT REACHABLE BY ORDINARY ACCOUNT OPERATIONS. `requireOwner()` and `tokenFor("owner")` read
   * `this.owner`, which this becomes only after the identity and the binding have both been checked.
   * The one call that needs it before then — `confirmOwnerForInstallation` — is handed the token
   * explicitly, which is the narrow access F02 asks for instead of publishing owner rights.
   */
  candidate: OwnerSession | null;
}

/** The registration's owner leg, minus the key the manager supplies. Stored verbatim across a lost answer. */
export type RegistrationRequest = Omit<
  Parameters<AccountTransport["completeInstallationRegistration"]>[0],
  "idempotencyKey"
>;

/**
 * The desktop log, beside the bounded diagnostics ring.
 *
 * The ring is what a user can SEND; the log is what a developer reads after the fact. Everything here
 * is a fixed operation name, a fixed code and a few numbers — never an address, a token, a key or a
 * payload. The redaction in `logger.ts` is the second line, not the first.
 */
export const log = getLogger("account");

export class AccountManagerError extends Error {
  readonly code: AccountErrorCode;

  constructor(code: AccountErrorCode) {
    // The MESSAGE is ours and carries no remote text. Every caller shows the code.
    super(`account operation refused: ${code}`);
    this.name = "AccountManagerError";
    this.code = code;
  }
}

/**
 * Whether the owner credential survives the purpose chain, and for how good a reason.
 *
 * These purposes end with the person having to do one more deliberate thing inside the five-minute
 * retention window. A credential dropped the instant the link was redeemed would mean asking for a
 * second link to complete the first intention.
 */
export function purposeKeepsOwner(purpose: SignInPurpose): boolean {
  return purpose === "reauth" || purpose === "change-email";
}

export type RevokeKind = "installation" | "mobile-device" | "pair" | "account-wide";

export const REVOKE_KINDS: readonly RevokeKind[] = ["installation", "mobile-device", "pair", "account-wide"];

/**
 * Unpacks a `revoke-device` reauth's target from the one string `beginEmailSignIn`'s `offerId`
 * parameter carries end to end (see {@link SignInFlow.offerId}). The renderer packs it as
 * `JSON.stringify([kind, targetId ?? null])` — `SettingsAccountTab.vue`'s `revokeOrReauth` is the one
 * place that does, and must stay in sync with the shape read here. `null` for anything that is not.
 */
export function decodeRevokeTarget(raw: string): { kind: RevokeKind; targetId: string | undefined } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [kind, targetId] = parsed as [unknown, unknown];
  if (typeof kind !== "string" || !REVOKE_KINDS.includes(kind as RevokeKind)) return null;
  if (targetId !== null && typeof targetId !== "string") return null;
  return { kind: kind as RevokeKind, targetId: targetId ?? undefined };
}

/**
 * The fixed code an error is shown and logged as.
 *
 * A transport or auth `aborted` is the person's own cancel — the operation's scope ended while its
 * request was waiting or in flight (S02) — and is shown as such: "your sign-in was cancelled or
 * replaced", not "the network failed". Everything else maps as it always did.
 */
export function codeOf(error: unknown): AccountErrorCode {
  if (error instanceof AccountManagerError) return error.code;
  if (error instanceof AccountAuthError)
    return error.code === "aborted" ? "sign-in-superseded" : toAccountErrorCode(error);
  if (error instanceof AccountCallableError) {
    return error.reason === "aborted"
      ? "sign-in-superseded"
      : toAccountErrorCode({ code: error.reason, detail: error.detail });
  }
  return "unknown";
}
