import type { TelegramManager } from "./telegram-manager.js";
import { getLogger } from "./logger.js";
import {
  type TelegramConnectionConfig,
  type TelegramAlertContext,
  type TelegramCommandEvent,
  type TgCallbackQuery,
  telegramProviderLabel,
  type TelegramWorkspaceInfo,
  sortWorkspacesStarredFirst,
  type PendingRequest,
  PENDING_TIMEOUT_MS,
  type CallbackAction,
  escapeMarkdown,
  escapeInlineCode,
} from "./telegram-manager-support.js";

const log = getLogger("telegram");

export async function _dispatchTextReply(
  this: TelegramManager,
  text: string,
  ctx: TelegramAlertContext,
  chatId: string,
  token: string,
): Promise<void> {
  const lower = text.toLowerCase().trim();

  if (lower === "dismiss" || lower === "ok" || lower === "done") {
    const cmd: TelegramCommandEvent = {
      type: "dismiss",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      alertId: ctx.alertId,
      prKey: ctx.prKey,
      provider: ctx.provider,
      chatId,
    };
    log.info("telegram reply: dismiss", { chatId, alertId: ctx.alertId, prKey: ctx.prKey });
    this._audit({
      chatId,
      workspaceId: ctx.workspaceId,
      operation: "dismiss",
      category: "write",
      method: "REPLY",
      url: "",
      success: true,
      userInitiated: true,
      resourceType: "alert",
      resourceId: ctx.alertId,
    });
    this.emit("command", cmd);
    await this._sendText(token, chatId, "✓ Dismissed\\.", true);
    return;
  }

  if (lower === "review" && ctx.prKey && ctx.provider) {
    const reviewWs = this.getWorkspaces?.().find((w) => w.id === ctx.workspaceId);
    const cmd: TelegramCommandEvent = {
      type: "open-pr-review",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      prKey: ctx.prKey,
      provider: ctx.provider,
      connectionId: ctx.connectionId,
      chatId,
      profileId: ctx.profileId || reviewWs?.profileId || "default",
    };
    log.info("telegram reply: review (asking confirm)", { chatId, prKey: ctx.prKey, provider: ctx.provider });
    // Require confirmation before opening PR review
    this.pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      createdAt: Date.now(),
      pendingCmd: cmd,
    });
    await this._sendConfirmation(token, chatId, "🔍 Open code review for this PR?");
    return;
  }

  if (ctx.kind === "completed" || ctx.kind === "waiting") {
    // User replied with a task description — require confirmation
    const cmd: TelegramCommandEvent = {
      type: "start-task",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      taskDescription: text,
      alertId: ctx.alertId,
      chatId,
      profileId: ctx.profileId,
    };
    log.info("telegram reply: start-task (asking confirm)", {
      chatId,
      workspaceId: ctx.workspaceId,
      descriptionPreview: text.slice(0, 80),
    });
    this.pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      alertId: ctx.alertId,
      createdAt: Date.now(),
      pendingCmd: cmd,
    });
    const ws = this.getWorkspaces?.().find((w) => w.id === ctx.workspaceId);
    await this._sendConfirmation(token, chatId, this._buildStartTaskConfirmText(text, ws));
    return;
  }

  // Generic reply — treat as custom message for extension
  const cmd: TelegramCommandEvent = {
    type: "custom-message",
    workspaceId: ctx.workspaceId,
    panelId: ctx.panelId,
    taskDescription: text,
    chatId,
  };
  log.info("telegram reply: custom-message", {
    chatId,
    workspaceId: ctx.workspaceId,
    textPreview: text.slice(0, 80),
  });
  this._audit({
    chatId,
    workspaceId: ctx.workspaceId,
    operation: "customMessage",
    category: "write",
    method: "REPLY",
    url: "",
    success: true,
    userInitiated: true,
    summary: text.slice(0, 200),
  });
  this.emit("command", cmd);
  await this._sendText(token, chatId, "✓ Message received\\.", true);
}

export async function _handleCallbackQuery(
  this: TelegramManager,
  query: TgCallbackQuery,
  conn: TelegramConnectionConfig,
  token: string,
): Promise<void> {
  if (!query.data || !query.message) {
    log.debug("telegram callback ignored: empty data or message");
    return;
  }

  const chatId = String(query.message.chat.id);
  if (chatId !== conn.chatId) {
    log.debug("telegram callback ignored: chatId mismatch");
    return;
  }

  // Acknowledge the button press immediately so Telegram dismisses the spinner.
  await this._apiCall(token, "answerCallbackQuery", { callback_query_id: query.id }, { retry: false }).catch(() => {});

  const data = query.data;
  log.info("telegram callback received", {
    chatId,
    messageId: query.message.message_id,
    data: data.slice(0, 16),
  });

  // --- Task-action callbacks (prefixed `t:`) — encoded as `t:<op>:<wsId>` ---
  // Workspace IDs are `workspace-<uuid>` (~46 chars) which fits with prefix
  // inside Telegram's 64-byte callback_data limit.
  if (data.startsWith("t:")) {
    await this._handleTaskActionCallback(data, chatId, token, query.message.message_id, conn);
    return;
  }

  // --- Worktree-mode callbacks (prefixed `m:`) — for /task post-selection ---
  // `m:d` = run directly in parent cwd, `m:n` = new worktree, `m:e` = existing,
  // `m:x:<idx>` = pick existing worktree at choice index.
  if (data.startsWith("m:")) {
    await this._handleWorktreeModeCallback(data, chatId, token, query.message.message_id);
    return;
  }

  // --- File-mode callbacks (prefixed `fm:`) — for the Get File flow ---
  // `fm:a` = auto (photo / code-block / document by extension+size)
  // `fm:d` = always send as document (real downloadable file attachment)
  if (data.startsWith("fm:")) {
    await this._handleFileModeCallback(data, chatId, token, query.message.message_id);
    return;
  }

  // --- Screenshot window-pick callbacks (prefixed `ssn:`) — multi-window menu ---
  // `ssn:f` = most recently focused window; `ssn:<idx>` = picked window.
  if (data.startsWith("ssn:")) {
    await this._handleScreenshotWindowCallback(data, chatId, token, query.message.message_id);
    return;
  }

  // --- Screenshot-mode callbacks (prefixed `ss:`) — for the /screenshot flow ---
  // `ss:c` = capture currently active workspace
  // `ss:w` = present workspace list to pick from (then numbered reply)
  if (data.startsWith("ss:")) {
    await this._handleScreenshotModeCallback(data, chatId, token, query.message.message_id);
    return;
  }

  // --- Tunnel callbacks (prefixed `tn:`) — for the /tunnel message ---
  // `tn:r` = reconnect the Cloudflare quick tunnel; `tn:f` = force-restart
  // a tunnel that still reports connected (only offered when the runtime
  // reports canReconnect; policy re-checked at tap time).
  if (data.startsWith("tn:")) {
    const op = data.split(":")[1] || "";
    if (op === "r" || op === "f") {
      await this._handleTunnelReconnect(chatId, token, conn, "BUTTON", op === "f");
    } else {
      log.debug("telegram tunnel callback: unknown op", { op });
    }
    return;
  }

  // --- Main-menu callbacks (prefixed `mn:`) — for /menu hub ---
  // Each button just dispatches to the corresponding command handler.
  if (data.startsWith("mn:")) {
    await this._handleMenuCallback(data, chatId, token, conn);
    return;
  }

  const action = data as CallbackAction;

  if (action === "c") {
    // Confirm a pending action
    const pending = this.pendingRequests.get(chatId);
    if (
      pending &&
      pending.type === "confirm-action" &&
      pending.pendingCmd &&
      Date.now() - pending.createdAt < PENDING_TIMEOUT_MS
    ) {
      this.pendingRequests.delete(chatId);
      const cmdToEmit: TelegramCommandEvent = { ...pending.pendingCmd, chatId };
      log.info("telegram confirm: dispatching", {
        chatId,
        type: cmdToEmit.type,
        workspaceId: cmdToEmit.workspaceId,
      });
      this._audit({
        chatId,
        workspaceId: cmdToEmit.workspaceId,
        operation: cmdToEmit.type,
        category: "write",
        method: "BUTTON",
        url: "",
        success: true,
        userInitiated: true,
        resourceType: cmdToEmit.prKey ? "pullRequest" : "task",
        resourceId: cmdToEmit.prKey || cmdToEmit.alertId || "",
        summary: cmdToEmit.taskDescription?.slice(0, 200) || "",
      });
      this.emit("command", cmdToEmit);
      const confirmMsg = this._buildConfirmAcknowledgment(cmdToEmit);
      await this._answerText(token, chatId, query.message.message_id, confirmMsg);
    } else {
      log.warn("telegram confirm: no pending action", { chatId });
      this.pendingRequests.delete(chatId);
      await this._answerText(token, chatId, query.message.message_id, "⚠️ No pending action to confirm\\.");
    }
    return;
  }

  if (action === "x") {
    // Cancel
    const pending = this.pendingRequests.get(chatId);
    log.info("telegram cancel", { chatId, hadPending: !!pending });
    this.pendingRequests.delete(chatId);
    await this._answerText(token, chatId, query.message.message_id, "❌ Cancelled\\.");
    return;
  }

  // For start-task / open-pr / dismiss buttons, look up the alert context
  // from the message the button is attached to.
  const entry = this.contextByMessageId.get(query.message.message_id);
  if (!entry) {
    log.warn("telegram callback: no context for messageId — alert too old?", {
      messageId: query.message.message_id,
    });
    await this._answerText(
      token,
      chatId,
      query.message.message_id,
      "⚠️ This notification is no longer available \\(too old\\)\\.",
    );
    return;
  }
  const ctx = entry.context;

  if (action === "d") {
    const cmd: TelegramCommandEvent = {
      type: "dismiss",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      alertId: ctx.alertId,
      prKey: ctx.prKey,
      provider: ctx.provider,
      chatId,
    };
    log.info("telegram dismiss button", { chatId, alertId: ctx.alertId, prKey: ctx.prKey });
    this._audit({
      chatId,
      workspaceId: ctx.workspaceId,
      operation: "dismiss",
      category: "write",
      method: "BUTTON",
      url: "",
      success: true,
      userInitiated: true,
      resourceType: ctx.prKey ? "pullRequest" : "alert",
      resourceId: ctx.prKey || ctx.alertId,
    });
    this.emit("command", cmd);
    await this._answerText(token, chatId, query.message.message_id, "✓ Dismissed\\.");
    return;
  }

  if (action === "s") {
    // Ask user for the task description — no confirmation yet.
    this.pendingRequests.set(chatId, {
      type: "task-description",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      createdAt: Date.now(),
      profileId: ctx.profileId,
    });
    log.info("telegram start-task button: awaiting description", {
      chatId,
      workspaceId: ctx.workspaceId,
    });
    await this._answerText(
      token,
      chatId,
      query.message.message_id,
      "📝 Please describe the next task \\(reply with the description\\):",
    );
    return;
  }

  if (action === "o") {
    if (!ctx.prKey || !ctx.provider) {
      log.warn("telegram open-pr button: context missing prKey/provider", { chatId });
      await this._answerText(token, chatId, query.message.message_id, "⚠️ Notification has no PR context\\.");
      return;
    }
    // Prefer the alert's stored profileId (captured at forwardAlert time
    // from payload.workspaceProfileId) — it's the source of truth for
    // "where this notification came from". Fall back to re-deriving from
    // the workspace for older alerts whose ctx predates profileId.
    const reviewWs = this.getWorkspaces?.().find((w) => w.id === ctx.workspaceId);
    const cmd: TelegramCommandEvent = {
      type: "open-pr-review",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      prKey: ctx.prKey,
      provider: ctx.provider,
      connectionId: ctx.connectionId,
      profileId: ctx.profileId || reviewWs?.profileId || "default",
    };
    log.info("telegram open-pr button: asking confirm", {
      chatId,
      prKey: ctx.prKey,
      provider: ctx.provider,
    });
    this.pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      createdAt: Date.now(),
      pendingCmd: cmd,
    });
    await this._sendConfirmation(token, chatId, "🔍 Open code review for this PR?");
    return;
  }

  if (action === "ar") {
    if (!ctx.prKey || !ctx.provider) {
      log.warn("telegram auto-review button: context missing prKey/provider", { chatId });
      await this._answerText(token, chatId, query.message.message_id, "⚠️ Notification has no PR context\\.");
      return;
    }
    const prTitle = ctx.title || ctx.prKey;
    const providerLabel = telegramProviderLabel(ctx.provider);
    const reviewDesc = `Review PR "${prTitle}" (${providerLabel}): analyze the changed files for bugs, security issues, and code quality. Summarize findings and leave inline review comments.`;
    // Inherit the alert's profileId so the auto-review task workspace
    // opens in the same desktop window that owns the PR's profile —
    // not in whichever window happens to be primary at the moment.
    // Pre-2.2.15 auto-review silently landed in "default" because the
    // command was emitted without profileId.
    const reviewWs = this.getWorkspaces?.().find((w) => w.id === ctx.workspaceId);
    const cmd: TelegramCommandEvent = {
      type: "start-task",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      prKey: ctx.prKey,
      provider: ctx.provider,
      connectionId: ctx.connectionId,
      taskDescription: reviewDesc,
      chatId,
      profileId: ctx.profileId || reviewWs?.profileId || undefined,
    };
    log.info("telegram auto-review button: asking confirm", {
      chatId,
      prKey: ctx.prKey,
      provider: ctx.provider,
    });
    this.pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: ctx.workspaceId,
      panelId: ctx.panelId,
      createdAt: Date.now(),
      pendingCmd: cmd,
    });
    const ws = this.getWorkspaces?.().find((w) => w.id === ctx.workspaceId);
    await this._sendConfirmation(token, chatId, this._buildStartTaskConfirmText(reviewDesc, ws));
    return;
  }

  log.debug("telegram callback: unknown action code", { data: data.slice(0, 16) });
}

// ---------------------------------------------------------------------------
// Task-action callbacks (interactive /status flow)
// ---------------------------------------------------------------------------

/**
 * Handle callbacks emitted by the per-task action menu shown after `/status`.
 * Encoding: `t:<op>:<wsId>` where `op` ∈ {m,p,r,o,x,e,c,g,b}.
 *
 *   m → menu (show action buttons for this task)
 *   p → pause (immediate, reversible)
 *   r → resume (immediate)
 *   o → stop (asks confirmation)
 *   x → reset (asks confirmation)
 *   e → edit description (waits for text reply)
 *   c → edit + continue (pause → edit → resume)
 *   g → edit + start (reset → edit → start)
 *   b → back to /status list
 */
export async function _handleTaskActionCallback(
  this: TelegramManager,
  data: string,
  chatId: string,
  token: string,
  messageId: number,
  conn: TelegramConnectionConfig,
): Promise<void> {
  const parts = data.split(":");
  const op = parts[1] || "";
  const wsId = parts.slice(2).join(":");

  if (op === "b") {
    await this._handleStatusCommand(chatId, token, conn);
    return;
  }
  if (!wsId) {
    log.warn("telegram task callback: missing workspaceId", { data: data.slice(0, 16) });
    await this._answerText(token, chatId, messageId, "⚠️ Invalid callback\\.");
    return;
  }

  const ws = this.getWorkspaces?.().find((w) => w.id === wsId);
  if (!ws || ws.kind !== "task" || !ws.task) {
    log.warn("telegram task callback: workspace not found or not a task", { wsId });
    await this._answerText(token, chatId, messageId, "⚠️ Task no longer exists\\.");
    return;
  }

  if (op === "m") {
    await this._sendTaskActionMenu(chatId, token, ws);
    return;
  }

  const panelId = ws.panels[0]?.id || "";

  // --- Immediate, reversible actions: pause / resume — no confirmation ---
  if (op === "p") {
    this._emitTaskCommand({ type: "pause-task", workspaceId: wsId, panelId, chatId });
    await this._answerText(token, chatId, messageId, "⏸ Pausing…");
    return;
  }
  if (op === "r") {
    this._emitTaskCommand({ type: "resume-task", workspaceId: wsId, panelId, chatId });
    await this._answerText(token, chatId, messageId, "▶️ Resuming…");
    return;
  }

  // --- Destructive actions: stop / reset — require confirmation ---
  if (op === "o") {
    this.pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: wsId,
      panelId,
      createdAt: Date.now(),
      pendingCmd: { type: "stop-task", workspaceId: wsId, panelId },
    });
    await this._sendConfirmation(token, chatId, `⏹ Really stop task *${escapeMarkdown(ws.name)}*?`);
    return;
  }
  if (op === "x") {
    this.pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: wsId,
      panelId,
      createdAt: Date.now(),
      pendingCmd: { type: "reset-task", workspaceId: wsId, panelId },
    });
    await this._sendConfirmation(
      token,
      chatId,
      `🔄 Really reset task *${escapeMarkdown(ws.name)}* to IDLE? Round history will be cleared\\.`,
    );
    return;
  }

  // --- Screenshot of this workspace — emit directly, runtime activates briefly and captures ---
  if (op === "s") {
    const cmd: TelegramCommandEvent = {
      type: "screenshot-workspace",
      workspaceId: wsId,
      panelId,
      chatId,
      profileId: ws.profileId || "default",
    };
    this._audit({
      chatId,
      workspaceId: wsId,
      operation: "screenshotWorkspace",
      category: "read",
      method: "BUTTON",
      url: "",
      success: true,
      userInitiated: true,
      summary: ws.name,
    });
    this.emit("command", cmd);
    await this._answerText(
      token,
      chatId,
      messageId,
      `📸 Switching to *${escapeMarkdown(ws.name)}* and capturing screenshot…`,
    );
    return;
  }

  // --- Get file — wait for user to type a relative path ---
  if (op === "f") {
    this.pendingRequests.set(chatId, {
      type: "file-path-input",
      workspaceId: wsId,
      panelId,
      createdAt: Date.now(),
    });
    const cwdHint = ws.cwd ? `\n📁 \`${escapeInlineCode(ws.cwd)}\`` : "";
    await this._sendText(
      token,
      chatId,
      `📂 *${escapeMarkdown(ws.name)}* — type a relative file path${cwdHint}\n\n_E\\.g\\. \`TASK.md\`, \`WORKER.md\`, or \`notes.md\`_`,
      true,
    );
    return;
  }

  // --- Edit flows: e (just edit), c (edit + continue), g (edit + start) ---
  if (op === "e" || op === "c" || op === "g") {
    const followUp: PendingRequest["followUp"] = op === "e" ? "none" : op === "c" ? "resume" : "start";

    // Edit + Continue is offered from running states. resumeTask only works
    // from paused/completed/failed, so we must pause NOW so that the
    // post-edit `resume` actually flips the state. By the time the user
    // types a reply, the runtime will have processed the synchronous pause.
    const state = ws.task.state || "";
    const isRunning =
      state === "running" || state === "evaluating" || state === "judge-evaluating" || state === "refreshing";
    if (op === "c" && isRunning) {
      this._emitTaskCommand({ type: "pause-task", workspaceId: wsId, panelId, chatId });
    }

    this.pendingRequests.set(chatId, {
      type: "task-edit-description",
      workspaceId: wsId,
      panelId,
      createdAt: Date.now(),
      followUp,
    });
    const followLabel = op === "e" ? "" : op === "c" ? " then resume" : " then reset \\+ start";
    const current = ws.task.description ? `\n\n_Current:_ ${escapeMarkdown(ws.task.description.slice(0, 300))}` : "";
    await this._sendText(
      token,
      chatId,
      `📝 *${escapeMarkdown(ws.name)}* — type the new description${followLabel}:${current}`,
      true,
    );
    return;
  }

  log.debug("telegram task callback: unknown op", { op });
  await this._answerText(token, chatId, messageId, "⚠️ Unknown action\\.");
}

// ---------------------------------------------------------------------------
// Worktree-mode menu (post /task workspace selection)
// ---------------------------------------------------------------------------

/**
 * Find existing worktree children of a parent workspace. Worktree children
 * are top-level by state (no parentWorkspaceId on the model itself), but
 * the runtime getter marks them with the synthetic `__worktree__` parent
 * id and they carry `notes: "Worktree of <parent name>"`. We match by name
 * prefix `<parent>/` AND notes prefix to be robust to either signal alone.
 */
export function _findExistingWorktrees(this: TelegramManager, parent: TelegramWorkspaceInfo): TelegramWorkspaceInfo[] {
  const all = this.getWorkspaces?.() ?? [];
  const namePrefix = `${parent.name} / `;
  const notesNeedle = `Worktree of ${parent.name}`;
  const parentProfile = parent.profileId || "default";
  const matches = all.filter(
    (w) =>
      w.id !== parent.id &&
      ((w.notes || "").startsWith(notesNeedle) || w.name.startsWith(namePrefix)) &&
      !!w.cwd &&
      // Same-name workspaces in other profiles must not surface here —
      // otherwise the user picks a cross-profile worktree as targetCwd
      // and the task ends up running on a path from another profile's
      // tree. Match the parent's profile strictly.
      (w.profileId || "default") === parentProfile,
  );
  // Starred worktrees first so the user sees their pinned ones at the top.
  return sortWorkspacesStarredFirst(matches);
}

export async function _presentWorktreeModeMenu(
  this: TelegramManager,
  token: string,
  chatId: string,
  parent: TelegramWorkspaceInfo,
): Promise<void> {
  const existing = this._findExistingWorktrees(parent);
  const draft: PendingRequest["draftTask"] = {
    parentWorkspaceId: parent.id,
    parentName: parent.name,
    parentCwd: parent.cwd,
    useWorktree: false,
  };

  this.pendingRequests.set(chatId, {
    type: "worktree-mode-selection",
    workspaceId: parent.id,
    panelId: parent.panels[0]?.id || "",
    createdAt: Date.now(),
    draftTask: draft,
    worktreeChoices: existing,
  });

  const lines = [
    `🗂 Workspace: *${escapeMarkdown(parent.name)}*`,
    `📁 \`${escapeInlineCode(parent.cwd)}\``,
    "",
    "*Where should the task run?*",
  ];
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [{ text: "🌳 New worktree (recommended)", callback_data: "m:n" }],
    [{ text: "📁 Directly in parent cwd", callback_data: "m:d" }],
  ];
  rows.push([
    {
      text: existing.length > 0 ? `📂 Existing worktree (${existing.length})` : "📂 Existing worktree",
      callback_data: "m:e",
    },
  ]);
  rows.push([{ text: "❌ Cancel", callback_data: "x" }]);

  await this._apiCall(token, "sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "MarkdownV2",
    reply_markup: { inline_keyboard: rows },
  }).catch((err) => {
    log.warn("telegram worktree-mode menu send failed", { err: (err as Error).message });
  });
}

/**
 * Shared "pending-state gate" for inline-button callback handlers: looks
 * up the pending request for `chatId`, confirms its `type` is one of
 * `types` (plus any extra site-specific validity via `extraValid` — some
 * callers additionally require a companion field, e.g. `draftTask`), and
 * confirms it hasn't exceeded PENDING_TIMEOUT_MS.
 *
 * On either failure, sends the site's "not active" / "expired" reply,
 * logs a debug line tagged with `logLabel` (matching each call site's
 * original message), and returns `null` so the caller can bail out. On
 * success, returns the still-valid PendingRequest — NOT yet deleted;
 * callers that need to consume it still call `pendingRequests.delete`
 * themselves, exactly as before this extraction.
 */
export async function _takePendingOrExpire(
  this: TelegramManager,
  chatId: string,
  token: string,
  messageId: number,
  types: string[],
  op: string,
  logLabel: string,
  opts?: { extraValid?: (p: PendingRequest) => boolean; expiredText?: string },
): Promise<PendingRequest | null> {
  const pending = this.pendingRequests.get(chatId);
  const valid = !!pending && types.includes(pending.type) && (!opts?.extraValid || opts.extraValid(pending));
  if (!valid) {
    log.debug(`telegram ${logLabel} callback: no matching pending`, { chatId, op });
    await this._answerText(token, chatId, messageId, "⚠️ This option is no longer active\\.");
    return null;
  }
  if (Date.now() - pending!.createdAt >= PENDING_TIMEOUT_MS) {
    this.pendingRequests.delete(chatId);
    await this._answerText(token, chatId, messageId, opts?.expiredText || "⚠️ Option expired\\.");
    return null;
  }
  return pending!;
}

export async function _handleWorktreeModeCallback(
  this: TelegramManager,
  data: string,
  chatId: string,
  token: string,
  messageId: number,
): Promise<void> {
  const parts = data.split(":");
  const op = parts[1] || "";
  const arg = parts.slice(2).join(":");

  const pending = await this._takePendingOrExpire(
    chatId,
    token,
    messageId,
    ["worktree-mode-selection", "worktree-existing-pick"],
    op,
    "worktree-mode",
    { extraValid: (p) => !!p.draftTask, expiredText: "⚠️ Option expired — run `/task` again\\." },
  );
  if (!pending || !pending.draftTask) return;

  const draft = pending.draftTask;

  if (op === "d") {
    // Run directly in parent's cwd — go straight to description input
    this.pendingRequests.set(chatId, {
      type: "task-description",
      workspaceId: draft.parentWorkspaceId,
      panelId: pending.panelId,
      createdAt: Date.now(),
      draftTask: { ...draft, useWorktree: false },
    });
    await this._answerText(
      token,
      chatId,
      messageId,
      `📁 Task will run directly in *${escapeMarkdown(draft.parentName)}*\\. Type the task description:`,
    );
    return;
  }

  if (op === "n") {
    // New worktree — ask for branch name
    this.pendingRequests.set(chatId, {
      type: "worktree-branch-input",
      workspaceId: draft.parentWorkspaceId,
      panelId: pending.panelId,
      createdAt: Date.now(),
      draftTask: { ...draft, useWorktree: true },
    });
    await this._answerText(token, chatId, messageId, "🌳 Type the new branch name \\(e\\.g\\. `feature/auth-fix`\\):");
    return;
  }

  if (op === "e") {
    // Show list of existing worktrees as inline buttons
    const choices = pending.worktreeChoices || [];
    if (choices.length === 0) {
      await this._answerText(token, chatId, messageId, "⚠️ No existing worktrees found\\.");
      return;
    }
    const rows = choices.slice(0, 30).map((w, i) => {
      const branch = w.name.includes(" / ") ? w.name.split(" / ").slice(1).join(" / ") : w.name;
      return [{ text: `📂 ${branch}`.slice(0, 64), callback_data: `m:x:${i}` }];
    });
    rows.push([{ text: "❌ Cancel", callback_data: "x" }]);
    this.pendingRequests.set(chatId, {
      ...pending,
      type: "worktree-existing-pick",
      createdAt: Date.now(),
    });
    await this._apiCall(token, "sendMessage", {
      chat_id: chatId,
      text: `📂 *Pick an existing worktree* of *${escapeMarkdown(draft.parentName)}*:`,
      parse_mode: "MarkdownV2",
      reply_markup: { inline_keyboard: rows },
    }).catch((err) => {
      log.warn("telegram worktree-existing list send failed", { err: (err as Error).message });
    });
    return;
  }

  if (op === "x") {
    // Existing worktree picked by index
    if (pending.type !== "worktree-existing-pick") {
      await this._answerText(token, chatId, messageId, "⚠️ Wrong state\\.");
      return;
    }
    const idx = parseInt(arg, 10);
    const choices = pending.worktreeChoices || [];
    const chosen = choices[idx];
    if (!chosen) {
      await this._answerText(token, chatId, messageId, "⚠️ Invalid selection\\.");
      return;
    }
    this.pendingRequests.set(chatId, {
      type: "task-description",
      workspaceId: draft.parentWorkspaceId,
      panelId: pending.panelId,
      createdAt: Date.now(),
      draftTask: { ...draft, useWorktree: false, targetCwd: chosen.cwd },
    });
    await this._answerText(
      token,
      chatId,
      messageId,
      `📂 Task will run in existing worktree *${escapeMarkdown(chosen.name)}*\\. Type the task description:`,
    );
    return;
  }

  log.debug("telegram worktree-mode callback: unknown op", { op });
  await this._answerText(token, chatId, messageId, "⚠️ Unknown option\\.");
}

/**
 * Handle delivery-mode choice for the Get File flow. Emits the
 * `send-task-file` command with the selected mode so the runtime knows
 * whether to honor extension-based auto-detection or force document
 * delivery.
 */
export async function _handleFileModeCallback(
  this: TelegramManager,
  data: string,
  chatId: string,
  token: string,
  messageId: number,
): Promise<void> {
  const op = data.split(":")[1] || "";
  const pending = await this._takePendingOrExpire(chatId, token, messageId, ["file-mode-selection"], op, "file-mode", {
    extraValid: (p) => !!p.pendingFilePath,
  });
  if (!pending || !pending.pendingFilePath) return;

  const fileMode: TelegramCommandEvent["fileMode"] = op === "d" ? "document" : "auto";
  this.pendingRequests.delete(chatId);

  const cmd: TelegramCommandEvent = {
    type: "send-task-file",
    workspaceId: pending.workspaceId,
    panelId: pending.panelId,
    filePath: pending.pendingFilePath,
    fileMode,
    chatId,
  };
  this._audit({
    chatId,
    workspaceId: pending.workspaceId,
    operation: "sendTaskFile",
    category: "read",
    method: "BUTTON",
    url: "",
    success: true,
    userInitiated: true,
    resourceType: "file",
    resourceId: pending.pendingFilePath.slice(0, 200),
    summary: `mode=${fileMode}`,
  });
  this.emit("command", cmd);
  await this._answerText(
    token,
    chatId,
    messageId,
    fileMode === "document" ? "📥 Sending as file…" : "📄 Sending preview…",
  );
}

/**
 * Handles `/screenshot` mode buttons:
 *   - `ss:c` → capture currently active workspace, send photo back
 *   - `ss:w` → present workspace-pick list; user picks number, then we
 *     emit `screenshot-workspace` so the runtime briefly activates that
 *     workspace, captures, then switches back
 */
export async function _handleScreenshotModeCallback(
  this: TelegramManager,
  data: string,
  chatId: string,
  token: string,
  messageId: number,
): Promise<void> {
  const op = data.split(":")[1] || "";
  // `ss:w` (workspace pick) is also offered from the multi-window menu and
  // the no-window prompt — both carry workspaceChoices, so accept them too.
  const pending = await this._takePendingOrExpire(
    chatId,
    token,
    messageId,
    ["screenshot-mode-selection", "screenshot-window-pick"],
    op,
    "screenshot-mode",
  );
  if (!pending) return;

  if (op === "c") {
    // Several windows show the profile? Never pick one silently — ask.
    const profileId = pending.activeProfileId || "";
    const windowCandidates = profileId ? this._screenshotWindowCandidates(profileId) : [];
    if (windowCandidates.length > 1) {
      await this._sendScreenshotWindowMenu(token, chatId, profileId, windowCandidates);
      return;
    }
    this.pendingRequests.delete(chatId);
    const cmd: TelegramCommandEvent = {
      type: "screenshot-current",
      workspaceId: "",
      panelId: "",
      chatId,
      profileId: pending.activeProfileId,
    };
    this._audit({
      chatId,
      operation: "screenshotCurrent",
      category: "read",
      method: "BUTTON",
      url: "",
      success: true,
      userInitiated: true,
    });
    this.emit("command", cmd);
    await this._answerText(token, chatId, messageId, "📸 Capturing screenshot…");
    return;
  }

  if (op === "w") {
    const choices = pending.workspaceChoices || [];
    if (choices.length === 0) {
      this.pendingRequests.delete(chatId);
      await this._answerText(token, chatId, messageId, "⚠️ No workspaces in the active profile\\.");
      return;
    }
    // Transition to numbered-pick: user types a number to choose workspace.
    this.pendingRequests.set(chatId, {
      ...pending,
      type: "screenshot-workspace-pick",
      createdAt: Date.now(),
    });
    const lines = ["📸 *Pick a workspace to screenshot:*", ""];
    for (let i = 0; i < choices.length; i++) {
      lines.push(`${i + 1}\\. *${escapeMarkdown(choices[i].name)}*`);
    }
    lines.push("");
    lines.push("Reply with a number \\(e\\.g\\. `1`\\)\\.");
    await this._sendText(token, chatId, lines.join("\n"), true);
    return;
  }

  log.debug("telegram screenshot-mode callback: unknown op", { op });
}

/**
 * Handles the multi-window screenshot menu buttons (`ssn:` prefix):
 *   - `ssn:f` → capture the most recently focused window of the profile
 *   - `ssn:<idx>` → capture the picked window (explicit windowId)
 */
export async function _handleScreenshotWindowCallback(
  this: TelegramManager,
  data: string,
  chatId: string,
  token: string,
  messageId: number,
): Promise<void> {
  const op = data.split(":")[1] || "";
  const pending = await this._takePendingOrExpire(
    chatId,
    token,
    messageId,
    ["screenshot-window-pick"],
    op,
    "screenshot-window",
  );
  if (!pending) return;

  const choices = pending.windowChoices || [];
  let windowId: string | undefined;
  if (op === "f") {
    windowId = [...choices].sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0))[0]?.windowId;
  } else {
    const idx = parseInt(op, 10);
    windowId = Number.isInteger(idx) ? choices[idx]?.windowId : undefined;
  }
  if (!windowId) {
    this.pendingRequests.delete(chatId);
    await this._answerText(token, chatId, messageId, "⚠️ That window is no longer available\\.");
    return;
  }

  this.pendingRequests.delete(chatId);
  const cmd: TelegramCommandEvent = {
    type: "screenshot-current",
    workspaceId: "",
    panelId: "",
    chatId,
    windowId,
    profileId: pending.activeProfileId,
  };
  this._audit({
    chatId,
    operation: "screenshotCurrent",
    category: "read",
    method: "BUTTON",
    url: "",
    success: true,
    resourceType: "window",
    resourceId: windowId,
    userInitiated: true,
  });
  this.emit("command", cmd);
  await this._answerText(token, chatId, messageId, "📸 Capturing screenshot…");
}

/**
 * Dispatches a main-menu (`mn:`) button click to the corresponding
 * command handler. Each button is the same as typing the command —
 * no separate behaviour, single source of truth for each flow.
 */
export async function _handleMenuCallback(
  this: TelegramManager,
  data: string,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
): Promise<void> {
  const op = data.split(":")[1] || "";
  log.info("telegram /menu button clicked", { chatId, op });
  switch (op) {
    case "status":
      await this._handleStatusCommand(chatId, token, conn);
      return;
    case "task":
      await this._handleTaskCommand(chatId, token, conn);
      return;
    case "workspaces":
      await this._handleWorkspacesCommand(chatId, token, conn);
      return;
    case "prs":
      await this._handlePrsCommand(chatId, token, conn);
      return;
    case "screenshot":
      await this._handleScreenshotCommand(chatId, token, conn);
      return;
    case "tunnel":
      await this._handleTunnelCommand(chatId, token, conn);
      return;
    case "help":
      await this._sendText(token, chatId, this._helpText("short"), true);
      return;
    default:
      log.debug("telegram /menu callback: unknown op", { op });
  }
}

/**
 * Public entry called from the runtime once a PNG buffer is captured.
 * Sends it via sendPhoto so the user gets an inline preview in chat
 * (and Telegram lets them save/forward the original PNG by tapping it).
 */
export async function sendScreenshotPng(
  this: TelegramManager,
  chatId: string,
  png: Buffer,
  workspaceName: string,
): Promise<void> {
  const { conn, token } = this._tokenForChat(chatId);
  if (!conn) {
    log.warn("telegram sendScreenshotPng: no matching connection", { chatId });
    return;
  }
  if (!token) {
    log.warn("telegram sendScreenshotPng: no token", { chatId });
    return;
  }
  const ts = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const filename = `strideterm-${ts}.png`;
  const caption = workspaceName ? `📸 strIDEterm — *${escapeMarkdown(workspaceName)}*` : "📸 strIDEterm";
  await this._sendPhoto(token, chatId, png, filename, caption);
}

export function _emitTaskCommand(this: TelegramManager, cmd: TelegramCommandEvent): void {
  this._audit({
    chatId: cmd.chatId,
    workspaceId: cmd.workspaceId,
    operation: cmd.type,
    category: "write",
    method: "BUTTON",
    url: "",
    success: true,
    userInitiated: true,
    resourceType: "task",
    resourceId: cmd.workspaceId,
  });
  this.emit("command", cmd);
}

export function _buildConfirmAcknowledgment(this: TelegramManager, cmd: TelegramCommandEvent): string {
  switch (cmd.type) {
    case "start-task":
      return `🚀 Creating task:\n_${escapeMarkdown((cmd.taskDescription || "").slice(0, 200))}_`;
    case "start-existing-task":
      return "▶️ Starting task…";
    case "stop-task":
      return "⏹ Stopping task…";
    case "reset-task":
      return "🔄 Resetting task…";
    case "open-pr-review":
      return "🔍 Opening code review workspace…";
    default:
      return "✅ OK\\.";
  }
}

export async function _sendTaskActionMenu(
  this: TelegramManager,
  chatId: string,
  token: string,
  ws: TelegramWorkspaceInfo,
): Promise<void> {
  const state = ws.task?.state || "unknown";
  const icon = this._taskStateIcon(state);
  const isRunning =
    state === "running" || state === "evaluating" || state === "judge-evaluating" || state === "refreshing";
  const isPaused = state === "paused" || state === "completed" || state === "failed";
  const isIdle = state === "idle";

  const rows: Array<Array<{ text: string; callback_data: string }>> = [];

  if (isRunning) {
    rows.push([{ text: "⏸ Pause", callback_data: `t:p:${ws.id}` }]);
    rows.push([{ text: "📝⏯ Edit + Continue", callback_data: `t:c:${ws.id}` }]);
    rows.push([{ text: "⏹ Stop", callback_data: `t:o:${ws.id}` }]);
  } else if (isPaused) {
    rows.push([{ text: "▶️ Resume", callback_data: `t:r:${ws.id}` }]);
    rows.push([
      { text: "📝 Edit", callback_data: `t:e:${ws.id}` },
      { text: "📝▶️ Edit + Start", callback_data: `t:g:${ws.id}` },
    ]);
    rows.push([{ text: "🔄 Reset", callback_data: `t:x:${ws.id}` }]);
  } else if (isIdle) {
    rows.push([
      { text: "📝 Edit", callback_data: `t:e:${ws.id}` },
      { text: "📝▶️ Edit + Start", callback_data: `t:g:${ws.id}` },
    ]);
  } else {
    // Unknown state — show a safe subset
    rows.push([
      { text: "▶️ Resume", callback_data: `t:r:${ws.id}` },
      { text: "📝 Edit", callback_data: `t:e:${ws.id}` },
    ]);
    rows.push([{ text: "🔄 Reset", callback_data: `t:x:${ws.id}` }]);
  }

  // "Get file" is available regardless of task state — user might want to
  // see the result of a completed task, peek at TASK.md while running, or
  // grab logs from a failed task.
  rows.push([
    { text: "📂 Get file", callback_data: `t:f:${ws.id}` },
    { text: "📸 Screenshot", callback_data: `t:s:${ws.id}` },
  ]);
  rows.push([{ text: "🔙 Back to /status", callback_data: "t:b:" }]);

  const lines = [`${icon} *${escapeMarkdown(ws.name)}* — \\(${escapeMarkdown(state)}\\)`];
  if (ws.task?.description) {
    lines.push(`📝 ${escapeMarkdown(ws.task.description.slice(0, 200))}`);
  }
  if (ws.cwd) lines.push(`📁 \`${escapeInlineCode(ws.cwd)}\``);

  await this._apiCall(token, "sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "MarkdownV2",
    reply_markup: { inline_keyboard: rows },
  }).catch((err) => {
    log.warn("telegram task action menu send failed", { err: (err as Error).message });
  });
}
