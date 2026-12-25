import { z } from "zod";
import { nonEmptyString } from "./ipc-schemas-primitives.js";

/** Sandbox status query: the distro is only meaningful on Windows. */
export const sandboxStatusRequestSchema = z
  .object({ force: z.boolean().optional(), distro: z.string().max(128).optional() })
  .strict();
export const sandboxInstallRequestSchema = z.object({ distro: z.string().max(128).optional() }).strict();
export const sandboxDecisionSchema = z
  .object({
    requestId: nonEmptyString.max(128),
    allow: z.boolean(),
    /** Remember the answer for the workspace the request came from: allow adds it to the allowed list, deny to the blocked one. */
    remember: z.boolean().optional(),
  })
  .strict();
export const sandboxDestinationsRequestSchema = z.object({ workspaceId: nonEmptyString.max(128) }).strict();
export const sandboxDestinationRuleSchema = z
  .object({
    workspaceId: nonEmptyString.max(128),
    destination: nonEmptyString.max(260),
    rule: z.enum(["allow", "block", "ask"]),
  })
  .strict();
export const registrySaveSchema = z
  .object({
    id: nonEmptyString.max(128),
    label: z.string().max(120),
    kind: z.enum(["maven", "npm", "pip", "gradle"]),
    url: z.string().max(2048),
    mode: z.enum(["mirror", "additional"]),
    authKind: z.enum(["none", "basic", "bearer"]),
    username: z.string().max(256),
    npmScope: z.string().max(214),
    /** The secret to store; omitted to keep the stored one. Never echoed back. */
    secret: z.string().max(8192).optional(),
  })
  .strict();
export const registryIdSchema = nonEmptyString.max(128);
export const registryTestSchema = z
  .object({ connectionId: nonEmptyString.max(128), probePath: z.string().max(512).optional() })
  .strict();

/** `credentials:remove` payload: the credential-store reference only; the runtime re-classifies it. */
export const credentialRemoveSchema = z.object({ ref: nonEmptyString.max(512) }).strict();

/**
 * Filters for the permission auto-approval log. Same shape as the provider
 * audit-log queries — the underlying store is the same factory.
 */
export const approvalAuditLogQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  /**
   * Exclusive keyset cursors on the row id — the column the store orders by.
   * The Notification Center back-fill pages with these because a timestamp
   * window cannot page an `id DESC` ordering losslessly (see `AuditLogFilters`).
   */
  afterId: z.number().int().positive().optional(),
  beforeId: z.number().int().positive().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().min(0).optional(),
  /**
   * Scope the trail to one profile. Desktop IPC only — a remote caller's scope
   * comes from the SERVER's view of its bound session (see
   * `approvalAuditLogFilters` in remote-server.ts), never from the request, so
   * accepting the field here cannot widen anyone's reach.
   */
  profileId: z.string().optional(),
});
export type ApprovalAuditLogQuery = z.infer<typeof approvalAuditLogQuerySchema>;

/**
 * Rows the user asked to forget, from the Approvals tab in the notification
 * dock. Either an explicit `ids` list or `all: true` — see `deleteEntries`
 * in base-audit-log-store.ts for why there is no "delete what matches".
 *
 * Desktop IPC only. The remote server exposes no delete route: reading the
 * trail from a phone is fine, erasing the record of a bypass that ran on the
 * desktop is not — same reasoning as `autoApprovePermissions` itself, which
 * a remote caller may not arm.
 */
export const approvalAuditLogDeleteSchema = z
  .object({
    ids: z.array(z.number().int().positive()).max(500).optional(),
    all: z.boolean().optional(),
    /** Scope the clear to one profile. Omitted means the whole installation. */
    profileId: z.string().optional(),
  })
  .refine((value) => (value.ids?.length ?? 0) > 0 || value.all === true, {
    message: "approvals:audit-log:delete requires a non-empty ids list or all: true",
  });
export type ApprovalAuditLogDelete = z.infer<typeof approvalAuditLogDeleteSchema>;

export const approvalAuditLogStatsSchema = z.object({
  from: z.string().optional(),
});
export type ApprovalAuditLogStats = z.infer<typeof approvalAuditLogStatsSchema>;

export const telegramConnectionSchema = z
  .object({
    id: z.string().optional(),
    label: z.string().optional(),
    botToken: z.string().optional(),
    botTokenRef: z.string().optional(),
    chatId: z.string().optional(),
    enabled: z.boolean().optional(),
    notificationsEnabled: z.boolean().optional(),
    pollSeconds: z.number().int().min(1).max(3600).optional(),
    profileId: z.string().optional(),
    forwardKinds: z.array(z.string()).optional(),
  })
  .passthrough();
export type TelegramConnectionPayload = z.infer<typeof telegramConnectionSchema>;

// Updating delivery preferences must never create a bot, change its identity, or send a verification message.
export const telegramPreferencesSchema = telegramConnectionSchema
  .pick({
    label: true,
    enabled: true,
    notificationsEnabled: true,
    pollSeconds: true,
    profileId: true,
    forwardKinds: true,
  })
  .extend({ id: nonEmptyString })
  .strict();
export type TelegramPreferences = z.infer<typeof telegramPreferencesSchema>;

export const attentionSyncSchema = z.object({
  visibleSessionIds: z.array(z.string()).optional(),
  windowFocused: z.boolean().optional(),
  inbox: z.object({ profileId: z.string().min(1), count: z.number().int().nonnegative() }).optional(),
});
export type AttentionSync = z.infer<typeof attentionSyncSchema>;

export const notificationShowSchema = z.object({
  title: z.string().optional(),
  body: z.string().optional(),
  urgency: z.enum(["normal", "urgent"]).optional(),
  requireInteraction: z.boolean().optional(),
  /** Alert session key — dedupes identical OS popups fired by multiple windows of the same profile. */
  dedupeKey: z.string().optional(),
  /** Exact Notification Center thread to reveal when the popup is clicked. */
  sessionId: z.string().max(1000).optional(),
});
export type NotificationShow = z.infer<typeof notificationShowSchema>;
