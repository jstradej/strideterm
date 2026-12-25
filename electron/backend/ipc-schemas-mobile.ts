import { z } from "zod";
import type { AccountUiState } from "./account/account-state.js";
import { workspaceIdSchema, nonEmptyString } from "./ipc-schemas-primitives.js";

export const attachmentWorkspaceSchema = z.object({ workspaceId: workspaceIdSchema });
export const attachmentWorkspaceDeleteSchema = attachmentWorkspaceSchema.extend({
  transferId: z.string().uuid(),
  name: z.string().min(1),
});

// ----------------------------------------

/**
 * The grants the pairing dialog may hand out.
 *
 * A closed enum, not `z.string()`: these values become the device's `capabilities`, and the
 * desktop's COMMAND_POLICY table decides which one each command type requires. A free-form string
 * here could only ever be a grant that matches nothing — which reads on screen as "this device may
 * do X" while denying every X (review 2 §P0.3). It is duplicated from `MobileCapability` in
 * shared/types/state.ts rather than derived, because zod needs a value and that is a type; the two
 * are pinned together by `ipc-schemas.test.ts`.
 */
export const mobileCapabilitySchema = z.enum([
  "notifications",
  "status.read",
  "task.control",
  "task.destructive",
  "review.start",
  "remote.request",
  "remote.webSession",
]);

/** `mobile:pairing:create` payload (plan §5.2/§10.5) — the allowlist/capabilities the user picks in the "Pair device" dialog. */
export const mobileCreatePairingInvitationSchema = z.object({
  profileAllowlist: z.array(nonEmptyString).min(1),
  capabilities: z.array(mobileCapabilitySchema).min(1),
});
export type MobileCreatePairingInvitation = z.infer<typeof mobileCreatePairingInvitationSchema>;

/** `mobile:device:rename` payload — desktop-local display label only. */
export const mobileRenameDeviceSchema = z.object({
  deviceId: nonEmptyString,
  label: z.string().min(1).max(60),
});
export type MobileRenameDevice = z.infer<typeof mobileRenameDeviceSchema>;

/**
 * `mobile:device:reject` payload (review 3 §P0.1).
 *
 * The reason is a closed enum, not free text: it is written to the durable audit log and shown to a
 * human during an incident, so a renderer must not be able to put arbitrary strings there.
 */
export const mobileRejectDeviceSchema = z.object({
  deviceId: nonEmptyString,
  reason: z.enum(["sas-mismatch", "dialog-dismissed", "key-proof-failed", "grant-mismatch", "timeout"]),
});
export type MobileRejectDevice = z.infer<typeof mobileRejectDeviceSchema>;

/** `mobile:device:update-allowlist` payload (plan §10.5 "update device capabilities/profile allowlist"). */
export const mobileUpdateDeviceAllowlistSchema = z.object({
  deviceId: nonEmptyString,
  capabilities: z.array(mobileCapabilitySchema).optional(),
  profileAllowlist: z.array(nonEmptyString).optional(),
  excludedProfileIds: z.array(nonEmptyString).optional(),
});
export type MobileUpdateDeviceAllowlist = z.infer<typeof mobileUpdateDeviceAllowlistSchema>;

/** Desktop-only, reversible gate for a paired phone's remote UI access. */
export const mobileSetRemoteUiPausedSchema = z.object({
  deviceId: nonEmptyString,
  paused: z.boolean(),
});
export type MobileSetRemoteUiPaused = z.infer<typeof mobileSetRemoteUiPausedSchema>;

/** `mobile:audit-log:query` payload — mirrors azureAuditLogQuerySchema's shape, scoped to MobileAuditLogFilters' fields. */
export const mobileAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  deviceId: z.string().optional(),
  action: z.string().optional(),
  status: z.enum(["success", "failure"]).optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
});
export type MobileAuditLogQuery = z.infer<typeof mobileAuditLogQuerySchema>;

// ----------------------------------------

/**
 * Body of the unauthenticated `POST /api/mobile/session/bootstrap` route
 * (remote-server.ts, plan §9.2/§10.6). The ticket IS the auth — no session
 * cookie or master token is required to call this route — so both fields
 * are validated as plain non-empty strings; the actual device/pair/profile
 * identity is read from the consumed ticket record, never trusted from here.
 */
export const mobileSessionBootstrapSchema = z.object({
  ticketId: nonEmptyString,
  secret: nonEmptyString,
});
export const mobileAttachmentEnvelopeSchema = z.object({
  version: z.literal(1),
  requestId: z.string().uuid(),
  pairId: z.string().min(1).max(256),
  sourceDeviceId: z.string().min(1).max(256),
  targetDeviceId: z.string().min(1).max(256),
  sessionKeyVersion: z.number().int().positive(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  nonce: z.string().min(16).max(32),
  ciphertext: z
    .string()
    .min(22)
    .max(8 * 1024 * 1024),
});
const attachmentOperationTimes = {
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
};
const attachmentWorkspacePayload = { workspaceId: workspaceIdSchema };
const attachmentTransferPayload = { ...attachmentWorkspacePayload, transferId: z.string().uuid() };
const attachmentB64Url = z
  .string()
  .min(1)
  .max(1024 * 1024 * 2)
  .regex(/^[A-Za-z0-9_-]+={0,2}$/);
export const mobileAttachmentOperationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("attachment.begin"),
      payload: z
        .object({
          ...attachmentWorkspacePayload,
          name: z.string().min(1).max(180),
          size: z
            .number()
            .int()
            .min(0)
            .max(25 * 1024 * 1024),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          idempotencyKey: z.string().min(1).max(256).optional(),
        })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.chunk"),
      payload: z
        .object({ ...attachmentTransferPayload, offset: z.number().int().nonnegative(), data: attachmentB64Url })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.status"),
      payload: z.object(attachmentTransferPayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.finish"),
      payload: z
        .object({
          ...attachmentTransferPayload,
          sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.cancel"),
      payload: z.object(attachmentTransferPayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.list"),
      payload: z.object(attachmentWorkspacePayload).strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
  z
    .object({
      operation: z.literal("attachment.delete"),
      payload: z
        .object({ ...attachmentWorkspacePayload, transferId: z.string().uuid(), name: z.string().min(1) })
        .strict(),
      ...attachmentOperationTimes,
    })
    .strict(),
]);
export type MobileSessionBootstrap = z.infer<typeof mobileSessionBootstrapSchema>;

// ----------------------------------------
//
// ACCOUNT (plan §8.2, and the passwordless revision's §8 Fáze 3). Every one of these is
// DESKTOP-ONLY, including for the remote web renderer: `remote-server.ts` routes none of them and
// `src/transport.test.ts` lists them in `KNOWN_DESKTOP_ONLY_METHODS`. Signing in, paying and revoking
// are acts that belong at the machine whose consequences they land on.
//
// THERE IS NO PASSWORD FIELD ANY MORE, anywhere in this stack. What replaced it is an address and,
// for the manual fallback, the text of a sign-in link — and the link is the one payload here that
// carries a live credential, which is why it has its own schema, its own bound, and an explicit
// redaction test in `logger-redaction.test.ts`.
//
// NOTHING LOGS AN IPC PAYLOAD. `withOperationPromise` carries an `opId` and no arguments, and
// `validateIpc` names the CHANNEL rather than echoing what failed to parse — which matters most
// exactly here, because a link that failed validation is still a link (plan §8, Fáze 3: "Auth IPC
// nesmí logovat celý payload, ani když Zod validace selže").

const accountEmail = z.string().min(3).max(320);

export const accountEmailSchema = z.object({ email: accountEmail });
export type AccountEmail = z.infer<typeof accountEmailSchema>;

/**
 * `account:sign-in:start` — one address, one pinned purpose, and the operand of the one purpose that
 * has one.
 *
 * THE PURPOSE IS AN ENUM AND NOT FREE TEXT: it decides what happens once an identity is proved, and
 * the renderer names which of a closed set it wants rather than describing an action.
 */
export const accountSignInStartSchema = z
  .object({
    email: accountEmail,
    purpose: z.enum([
      "enrol",
      "enrol-with-trial",
      // The TRIAL ALONE, on a machine that is already registered — the resume of a half-finished
      // onboarding (follow-up F06). It is a purpose rather than a flag because it decides what
      // happens after the identity is proved, exactly like the others.
      "trial",
      "recover-uid",
      "reauth",
      "checkout",
      "portal",
      "change-email",
      "delete-account",
      "signout-installation",
      // A revocation whose local recent-auth window had already lapsed (plan §7/C2). Carries the
      // packed revoke target the same way `checkout` carries an offer id — see `account-manager.ts`'s
      // `decodeRevokeTarget` and `SettingsAccountTab.vue`'s `revokeOrReauth`.
      "revoke-device",
    ]),
    offerId: z.string().min(1).max(128).optional(),
    confirmationPhrase: z.string().max(64).optional(),
    // STRICT, so a field this channel does not have is a refusal rather than a silently dropped one.
    // Zod's default is to strip, which would let two builds of the renderer disagree about what a
    // request said while both were accepted.
  })
  .strict();
export type AccountSignInStart = z.infer<typeof accountSignInStartSchema>;

const bootstrapErrorOutputSchema = z
  .object({
    stage: z.enum(["fetch", "verify", "persist"]),
    category: z.enum([
      "dns",
      "timeout",
      "connection-refused",
      "connection-reset",
      "tls",
      "http",
      "redirect",
      "invalid-response",
      "verification",
      "not-configured",
      "storage",
      "network",
      "cancelled",
    ]),
    code: z.string().max(64).optional(),
    status: z.number().int().min(100).max(599).optional(),
    url: z.string().max(2048).optional(),
    retryAfterMs: z.number().finite().min(0).max(3_600_000).optional(),
    refusal: z
      .enum([
        "unsupported-version",
        "unknown-key",
        "bad-signature",
        "wrong-environment",
        "epoch-not-newer",
        "not-yet-valid",
        "insecure-endpoint",
        "malformed",
        "not-configured",
      ])
      .optional(),
    message: z.string().min(1).max(500),
  })
  .strict();

export const onlineBootstrapStateOutputSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("idle") }).strict(),
  z
    .object({
      phase: z.literal("downloading"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
    })
    .strict(),
  z
    .object({
      phase: z.literal("failed"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
      error: bootstrapErrorOutputSchema,
      retryAt: z.number().finite().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      phase: z.literal("cache-warning"),
      purpose: z.enum(["sign-in", "refresh"]),
      url: z.string().max(2048),
      error: bootstrapErrorOutputSchema,
      retryAt: z.number().finite().nonnegative().optional(),
    })
    .strict(),
]);

/**
 * Validates the new dynamic bootstrap substate while preserving the account DTO's existing fields.
 * If a future or malformed bootstrap field is present, omit that field so the rest of Account stays
 * usable; never forward unchecked server or network text to a renderer.
 */
export function sanitizeAccountUiStateOutput(value: unknown): AccountUiState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid account state output");
  }
  const state = value as Record<string, unknown>;
  if (state.onlineBootstrap === undefined) return state as unknown as AccountUiState;
  const onlineBootstrap = onlineBootstrapStateOutputSchema.safeParse(state.onlineBootstrap);
  if (onlineBootstrap.success) return { ...state, onlineBootstrap: onlineBootstrap.data } as unknown as AccountUiState;
  const { onlineBootstrap: _invalidBootstrapState, ...safeState } = state;
  return safeState as unknown as AccountUiState;
}

/**
 * `account:sign-in:link` — the whole link, pasted out of a mail client.
 *
 * The ONE payload in this file that carries a live credential. It is bounded before anything parses
 * it, it reaches exactly one backend method, and it is never broadcast, stored or logged. The parser
 * that reads it (`authlink-config.ts`) never fetches the URL it was given.
 */
export const accountSignInLinkSchema = z.object({ link: z.string().min(1).max(4096) }).strict();
export type AccountSignInLink = z.infer<typeof accountSignInLinkSchema>;

/**
 * `account:enrol` — `recover-uid` is the same-key re-enrolment after a lost installation token.
 *
 * The value is spelled EXACTLY as the generated server contract spells it. It used to be `recover`
 * all the way down this stack, and the server's `InstallationRegistrationRequestSchema` accepts only
 * `register` or `recover-uid` — so the one path that exists for a desktop that lost its refresh token
 * was refused as a malformed request against a correct backend.
 */
export const accountEnrolSchema = z.object({
  mode: z.enum(["register", "recover-uid"]).default("register"),
  /**
   * Pair ids this desktop already knows about, as LOCATOR HINTS only.
   *
   * The server re-reads each pair's `publicMeta` and accepts one only when its recorded desktop uid
   * is the challenge's own; a client-supplied id is never authority. Bounded, because an unbounded
   * hint list is an unbounded read somebody else pays for.
   */
  pairHints: z.array(nonEmptyString).max(32).optional(),
});
export type AccountEnrol = z.infer<typeof accountEnrolSchema>;

/** `account:recovery-refused:dismiss` — what the owner chose after a restore was refused. */
export const accountRecoveryAnswerSchema = z.object({ answer: z.enum(["register", "back"]) }).strict();
export type AccountRecoveryAnswer = z.infer<typeof accountRecoveryAnswerSchema>;

/** `account:checkout` — an opaque catalog offer id, never a provider price. */
export const accountCheckoutSchema = z.object({ offerId: nonEmptyString });
export type AccountCheckout = z.infer<typeof accountCheckoutSchema>;

/** `account:checkout:copy` — identifies which offer to copy; the URL never crosses IPC. */
export const accountCheckoutCopySchema = z.object({ offerId: nonEmptyString });

export const accountRevokeSchema = z.object({
  kind: z.enum(["installation", "mobile-device", "pair", "account-wide"]),
  targetId: nonEmptyString.optional(),
});
export type AccountRevoke = z.infer<typeof accountRevokeSchema>;

export const accountNoticeAckSchema = z.object({ noticeId: nonEmptyString });
export type AccountNoticeAck = z.infer<typeof accountNoticeAckSchema>;

/**
 * `account:sign-out` — `disconnect` is the deliberate second act.
 *
 * Sign-out is an online revocation: while this machine still has pairings or a live relay session
 * the UI offers "cancel" or "disconnect this installation", and only the second one proceeds. A
 * boolean the renderer must set explicitly is what stops a stray click disconnecting somebody's
 * phones.
 */
export const accountSignOutSchema = z.object({ disconnect: z.boolean() });
export type AccountSignOut = z.infer<typeof accountSignOutSchema>;

/**
 * `account:diagnostics:submit` / `account:diagnostics:export` — the note, and nothing else.
 *
 * The REPORT is not a payload: it is assembled in the main process from this installation's own
 * bounded log. A renderer that could hand over the entries would be a renderer that could put
 * anything in a document destined for the control plane, which is the opposite of what a redacted,
 * closed-vocabulary log is for. The note is the one thing the user actually wrote, bounded to the
 * same length the server keeps.
 */
export const accountDiagnosticsSchema = z.object({ note: z.string().max(500).optional() });
export type AccountDiagnostics = z.infer<typeof accountDiagnosticsSchema>;

/** `account:delete` — the phrase is compared server-side; nothing here is a confirmation on its own. */
export const accountDeleteSchema = z.object({ confirmationPhrase: z.string().min(1).max(64) });
export type AccountDelete = z.infer<typeof accountDeleteSchema>;
