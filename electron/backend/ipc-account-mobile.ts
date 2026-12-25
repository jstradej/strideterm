import { type ipcMain, clipboard } from "electron";
import { type Runtime } from "./ipc-support.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  accountCheckoutSchema,
  accountCheckoutCopySchema,
  accountDeleteSchema,
  accountDiagnosticsSchema,
  accountEmailSchema,
  accountEnrolSchema,
  accountRecoveryAnswerSchema,
  accountNoticeAckSchema,
  accountRevokeSchema,
  accountSignInLinkSchema,
  accountSignInStartSchema,
  accountSignOutSchema,
  sanitizeAccountUiStateOutput,
  mobileCreatePairingInvitationSchema,
  mobileRejectDeviceSchema,
  mobileRenameDeviceSchema,
  mobileUpdateDeviceAllowlistSchema,
  mobileSetRemoteUiPausedSchema,
  mobileAuditLogQuerySchema,
} from "./ipc-schemas.js";

export interface AccountMobileIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
}

export function registerAccountMobileIpc(ctx: AccountMobileIpcCtx): void {
  const { runtime, handle, getWindowIdByWebContentsId } = ctx;

  // --- account (plan §8.2) ---------------------------------------------------------------------
  //
  // DESKTOP-ONLY, EVERY ONE. `remote-server.ts` routes none of these and the parity test in
  // src/transport.test.ts lists them: signing in, paying and revoking are acts whose consequences
  // land at this machine, and a credential crossing a remote HTTP hop is a credential in one more
  // place than it needs to be — and since this flow is passwordless, that credential is a live
  // sign-in code rather than a password, which is worse rather than better.
  handle("account:state", async () =>
    withOperationPromise({ opId: "account:state" }, async () =>
      sanitizeAccountUiStateOutput(await runtime.getAccountState()),
    ),
  );
  // THE FOUR SIGN-IN CHANNELS, and none of them is a long-running call. `start` returns as soon as
  // the link has been requested; the wait is carried by `account:updated`, which every window already
  // subscribes to. That is what makes "all windows see the same state" and "the flow can be cancelled
  // or resent while waiting" true at the same time (plan §8, Fáze 3).
  handle("account:sign-in:start", async (event, payload) => {
    const { email, purpose, offerId, confirmationPhrase } = validateIpc(
      accountSignInStartSchema,
      payload,
      "account:sign-in:start",
    );
    // WHICH window started it. Every window renders the same attempt, but only this one's closing
    // means "never mind" — see `signInOwnerWindowId` in the runtime.
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "account:sign-in:start" }, () =>
      runtime.accountBeginSignIn(email, purpose, offerId, windowId || undefined, confirmationPhrase),
    );
  });
  handle("account:online-bootstrap:retry", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "account:online-bootstrap:retry" }, () =>
      runtime.accountRetryOnlineBootstrap(windowId || undefined),
    );
  });
  handle("account:online-bootstrap:cancel", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    runtime.accountCancelOnlineBootstrap(windowId || undefined);
    return { ok: true };
  });
  handle("account:sign-in:confirm", async () =>
    withOperationPromise({ opId: "account:sign-in:confirm" }, () => runtime.accountConfirmSignIn()),
  );
  handle("account:sign-in:resend", async () =>
    withOperationPromise({ opId: "account:sign-in:resend" }, () => runtime.accountResendSignIn()),
  );
  handle("account:sign-in:cancel", async () => {
    runtime.accountCancelSignIn();
    return { ok: true };
  });
  // THE OWNING PANEL CLOSING, which is not the same act as a cancel (F09). The window id is resolved
  // HERE, from the sender, exactly as `account:sign-in:start` resolves it — a renderer that could
  // name the owner could end somebody else's flow.
  handle("account:sign-in:release", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    runtime.accountReleaseSignInFlow(windowId || undefined);
    return { ok: true };
  });
  // The manual fallback. The link reaches the backend and nothing else: no operation promise carrying
  // it, no broadcast, no log line. `validateIpc` names the channel and never the payload.
  handle("account:sign-in:link", async (_event, payload) => {
    const { link } = validateIpc(accountSignInLinkSchema, payload, "account:sign-in:link");
    runtime.accountSubmitSignInLink(link);
    return { ok: true };
  });
  handle("account:change-email", async (_event, payload) => {
    const { email } = validateIpc(accountEmailSchema, payload, "account:change-email");
    return withOperationPromise({ opId: "account:change-email" }, () => runtime.accountChangeLoginEmail(email));
  });
  handle("account:change-email:clear", async () => {
    runtime.accountClearPendingEmailChange();
    return { ok: true };
  });
  handle("account:owner-email-notice:dismiss", async () => {
    runtime.accountDismissOwnerEmailNotice();
    return { ok: true };
  });
  handle("account:recovery-refused:dismiss", async (_event, payload) => {
    const { answer } = validateIpc(accountRecoveryAnswerSchema, payload, "account:recovery-refused:dismiss");
    runtime.accountDismissRecoveryRefused(answer);
    return { ok: true };
  });
  handle("account:enrol", async (_event, payload) => {
    const { mode, pairHints } = validateIpc(accountEnrolSchema, payload, "account:enrol");
    return withOperationPromise({ opId: "account:enrol" }, () =>
      runtime.accountEnrolInstallation(mode, pairHints ?? []),
    );
  });
  handle("account:start-trial", async () =>
    withOperationPromise({ opId: "account:start-trial" }, () => runtime.accountStartTrial()),
  );
  handle("account:refresh", async () =>
    withOperationPromise({ opId: "account:refresh" }, () => runtime.accountRefreshOverview()),
  );
  // The URL is opened by the MAIN process and never returned: a URL that reaches a renderer reaches
  // a state diff, a devtools console and a crash report.
  handle("account:checkout", async (_event, payload) => {
    const { offerId } = validateIpc(accountCheckoutSchema, payload, "account:checkout");
    return withOperationPromise({ opId: "account:checkout" }, () => runtime.accountOpenCheckout(offerId));
  });
  handle("account:checkout:copy", async (_event, payload) => {
    const { offerId } = validateIpc(accountCheckoutCopySchema, payload, "account:checkout:copy");
    return withOperationPromise({ opId: "account:checkout:copy" }, async () => {
      const url = runtime.accountCheckoutUrlForCopy(offerId);
      if (url === null) return "unavailable";
      await clipboard.writeText(url);
      return "copied";
    });
  });
  handle("account:portal", async () =>
    withOperationPromise({ opId: "account:portal" }, () => runtime.accountOpenBillingPortal()),
  );
  handle("account:revoke", async (_event, payload) => {
    const { kind, targetId } = validateIpc(accountRevokeSchema, payload, "account:revoke");
    return withOperationPromise({ opId: "account:revoke" }, () => runtime.accountRevoke(kind, targetId));
  });
  handle("account:notice-ack", async (_event, payload) => {
    const { noticeId } = validateIpc(accountNoticeAckSchema, payload, "account:notice-ack");
    return withOperationPromise({ opId: "account:notice-ack" }, () => runtime.accountAcknowledgeNotice(noticeId));
  });
  handle("account:sign-out", async (_event, payload) => {
    const { disconnect } = validateIpc(accountSignOutSchema, payload, "account:sign-out");
    return withOperationPromise({ opId: "account:sign-out" }, () => runtime.accountSignOutInstallation(disconnect));
  });
  handle("account:delete", async (_event, payload) => {
    const { confirmationPhrase } = validateIpc(accountDeleteSchema, payload, "account:delete");
    return withOperationPromise({ opId: "account:delete" }, () => runtime.accountDelete(confirmationPhrase));
  });
  // Opt-in, both of them. The report is assembled in the main process from this installation's own
  // bounded log; the renderer supplies the note and nothing else.
  handle("account:diagnostics:submit", async (_event, payload) => {
    const { note } = validateIpc(accountDiagnosticsSchema, payload ?? {}, "account:diagnostics:submit");
    return withOperationPromise({ opId: "account:diagnostics:submit" }, () => runtime.accountSubmitDiagnostics(note));
  });
  // Deliberately NOT behind `withOperationPromise`: the local export is the fallback for when the
  // hosted path is the thing that is broken, and it neither waits on anything nor can fail slowly.
  handle("account:diagnostics:export", async (_event, payload) => {
    const { note } = validateIpc(accountDiagnosticsSchema, payload ?? {}, "account:diagnostics:export");
    return runtime.accountExportDiagnostics(note);
  });

  handle("mobile:pairing:create", async (_event, options) =>
    withOperationPromise({ opId: "mobile:pairing:create" }, () =>
      runtime.createMobilePairingInvitation(
        validateIpc(mobileCreatePairingInvitationSchema, options, "mobile:pairing:create"),
      ),
    ),
  );
  handle("mobile:pairing:cancel", async () =>
    withOperationPromise({ opId: "mobile:pairing:cancel" }, () => runtime.cancelMobilePairingInvitation()),
  );
  handle("mobile:device:list", async () =>
    withOperationPromise({ opId: "mobile:device:list" }, () => runtime.listMobileDevices()),
  );
  handle("mobile:device:rename", async (_event, payload) => {
    const { deviceId, label } = validateIpc(mobileRenameDeviceSchema, payload, "mobile:device:rename");
    return withOperationPromise({ opId: "mobile:device:rename" }, () => runtime.renameMobileDevice(deviceId, label));
  });
  handle("mobile:device:revoke", async (_event, deviceId) =>
    withOperationPromise({ opId: "mobile:device:revoke" }, () => runtime.revokeMobileDevice(String(deviceId || ""))),
  );
  // Removes a revoked device from the list. A SEPARATE channel from revoke on purpose: the two read
  // almost the same in a UI and do entirely different things, and the backend refuses this one for a
  // device that is not already revoked rather than relying on the caller to have checked.
  handle("mobile:device:forget", async (_event, deviceId) =>
    withOperationPromise({ opId: "mobile:device:forget" }, () => runtime.forgetMobileDevice(String(deviceId || ""))),
  );
  // Review 3 §P0.1: the two halves of the human decision the SAS screen used to only pretend to ask
  // for. "Approve" is the only path to a usable device and carries the code the user TYPED from the
  // phone (§3.6); "reject" runs the full revocation.
  handle("mobile:device:approve", async (_event, deviceId, sas) =>
    withOperationPromise({ opId: "mobile:device:approve" }, () =>
      runtime.approveMobileDevice(String(deviceId || ""), String(sas ?? "")),
    ),
  );
  handle("mobile:device:reject", async (_event, payload) => {
    const { deviceId, reason } = validateIpc(mobileRejectDeviceSchema, payload, "mobile:device:reject");
    return withOperationPromise({ opId: "mobile:device:reject" }, () => runtime.rejectMobileDevice(deviceId, reason));
  });
  handle("mobile:device:awaiting-approval", async () =>
    withOperationPromise({ opId: "mobile:device:awaiting-approval" }, () =>
      runtime.listMobileDevicesAwaitingApproval(),
    ),
  );
  handle("mobile:device:update-allowlist", async (_event, payload) => {
    const { deviceId, capabilities, profileAllowlist, excludedProfileIds } = validateIpc(
      mobileUpdateDeviceAllowlistSchema,
      payload,
      "mobile:device:update-allowlist",
    );
    return withOperationPromise({ opId: "mobile:device:update-allowlist" }, () =>
      runtime.updateMobileDeviceAllowlist(deviceId, {
        capabilities,
        profileAllowlist,
        excludedProfileIds,
      }),
    );
  });
  handle("mobile:device:set-remote-ui-paused", async (_event, payload) => {
    const { deviceId, paused } = validateIpc(
      mobileSetRemoteUiPausedSchema,
      payload,
      "mobile:device:set-remote-ui-paused",
    );
    return withOperationPromise({ opId: "mobile:device:set-remote-ui-paused" }, () =>
      runtime.setMobileDeviceRemoteUiPaused(deviceId, paused),
    );
  });
  handle("mobile:set-enabled", async (_event, enabled) =>
    withOperationPromise({ opId: "mobile:set-enabled" }, () => runtime.setMobileEnabled(Boolean(enabled))),
  );
  // The managed relay's own switch, and its status. Desktop-only like everything else in this group:
  // the relay is this installation's outbound connector, and a remote HTTP client is on the far side
  // of it.
  handle("mobile:relay:set-enabled", async (_event, enabled) =>
    withOperationPromise({ opId: "mobile:relay:set-enabled" }, () => runtime.setMobileRelayEnabled(Boolean(enabled))),
  );
  handle("mobile:relay:set-require-e2e", async (_event, requireE2e) =>
    withOperationPromise({ opId: "mobile:relay:set-require-e2e" }, () =>
      runtime.setMobileRelayRequireE2e(Boolean(requireE2e)),
    ),
  );
  handle("mobile:relay:status", async () =>
    withOperationPromise({ opId: "mobile:relay:status" }, async () => runtime.getMobileRelayStatus()),
  );
  handle("mobile:refresh", async () =>
    withOperationPromise({ opId: "mobile:refresh" }, () => runtime.refreshMobileConnectionHealth()),
  );
  handle("mobile:test-push", async (_event, deviceId) =>
    withOperationPromise({ opId: "mobile:test-push" }, () => runtime.sendMobileTestPush(String(deviceId || ""))),
  );
  handle("mobile:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "mobile:audit-log:query" }, () =>
      runtime.queryMobileAuditLog(validateIpc(mobileAuditLogQuerySchema, payload, "mobile:audit-log:query")),
    ),
  );
}
