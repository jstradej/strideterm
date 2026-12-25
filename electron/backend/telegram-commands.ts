import type { TelegramManager } from "./telegram-manager.js";
import { getLogger } from "./logger.js";
import { REVIEW_WORKSPACE_KINDS } from "../shared/review-providers.js";
import {
  type TelegramConnectionConfig,
  type TelegramAlertContext,
  type TelegramCommandEvent,
  type TgMessage,
  type TgSendMessageResult,
  telegramProviderLabel,
  telegramProviderIcon,
  type TelegramPrInfo,
  type TelegramWorkspaceInfo,
  sortWorkspacesStarredFirst,
  type PendingRequest,
  type ProfileResolutionSource,
  PENDING_TIMEOUT_MS,
  TASK_COMMAND_COOLDOWN_MS,
  escapeMarkdown,
  escapeInlineCode,
  normalizeBranchName,
} from "./telegram-manager-support.js";

const log = getLogger("telegram");

/**
 * Shared `/help` body text.
 *
 * NOTE: "full" and "short" are NOT the same copy — this is a pre-existing
 * divergence, not something introduced by this extraction. The "short"
 * variant (used by the /menu → Help button) predates the /tunnel and
 * /profile commands and was never updated to mention them, and its
 * `/menu` line is missing the "(recommended on mobile)" hint that the
 * "full" variant (used by the /help text command) has. Both exact strings
 * are preserved unchanged here rather than merged into one, to avoid
 * silently changing either call site's behavior.
 */
export function _helpText(this: TelegramManager, variant: "full" | "short"): string {
  if (variant === "short") {
    return [
      "📖 *strIDEterm bot commands:*",
      "",
      "`/menu` — interactive main menu",
      "`/status` — show all task agents",
      "`/workspaces` — list workspaces",
      "`/task` — start a new task agent \\(workspace picker\\)",
      "`/prs` — list pull requests and start reviews",
      "`/screenshot` — capture a screenshot of the strIDEterm window",
      "",
      "Or reply to a specific notification using Telegram Reply and tap the inline buttons\\.",
    ].join("\n");
  }
  return [
    "📖 *strIDEterm bot commands:*",
    "",
    "`/menu` — interactive main menu \\(recommended on mobile\\)",
    "`/status` — show all task agents",
    "`/workspaces` — list workspaces",
    "`/task` — start a new task agent \\(workspace picker\\)",
    "`/prs` — list pull requests and start reviews",
    "`/tunnel` — get the strIDEterm remote URL \\(LAN / Cloudflare\\) on this phone",
    "`/tunnel reconnect` — restart the Cloudflare tunnel when it drops",
    "`/screenshot` — capture a screenshot of the strIDEterm window",
    "`/profile` — show or switch which profile commands target \\(`/profile clear` unpins\\)",
    "",
    "Or reply to a specific notification using Telegram Reply and tap the inline buttons\\.",
  ].join("\n");
}

export async function _handleMessage(
  this: TelegramManager,
  msg: TgMessage,
  conn: TelegramConnectionConfig,
  token: string,
): Promise<void> {
  const chatId = String(msg.chat.id);
  if (chatId !== conn.chatId) {
    log.debug("telegram message ignored: chatId mismatch", { expected: conn.chatId, got: chatId });
    return;
  }

  const text = (msg.text || "").trim();
  if (!text) return;

  log.info("telegram message received", {
    messageId: msg.message_id,
    chatId,
    textPreview: text.slice(0, 80),
    from: msg.from?.username || msg.from?.first_name || msg.from?.id,
  });

  // --- Global commands (handled before pending-state check) ---
  const lower = text.toLowerCase();
  if (lower === "/status" || lower === "status") {
    log.debug("telegram command: /status", { chatId });
    await this._handleStatusCommand(chatId, token, conn);
    return;
  }
  if (lower === "/workspaces" || lower === "workspaces") {
    log.debug("telegram command: /workspaces", { chatId });
    await this._handleWorkspacesCommand(chatId, token, conn);
    return;
  }
  if (lower === "/task" || lower === "task") {
    log.info("telegram command: /task", { chatId });
    await this._handleTaskCommand(chatId, token, conn);
    return;
  }
  if (
    lower === "/screenshot" ||
    lower === "screenshot" ||
    lower.startsWith("/screenshot ") ||
    lower.startsWith("screenshot ")
  ) {
    const arg = text
      .trim()
      .replace(/^\/?(screenshot)\s*/i, "")
      .trim();
    log.info("telegram command: /screenshot", { chatId, arg });
    await this._handleScreenshotCommand(chatId, token, conn, arg || undefined);
    return;
  }
  if (lower === "/prs" || lower === "prs") {
    log.info("telegram command: /prs", { chatId });
    await this._handlePrsCommand(chatId, token, conn);
    return;
  }
  {
    // `/tunnel reconnect [force]` — `force` restarts a tunnel that still
    // reports connected (zombie cloudflared holding a dead edge connection).
    const reconnectMatch = lower.match(/^\/?(?:tunnel )?reconnect( force)?$/);
    if (reconnectMatch) {
      const force = !!reconnectMatch[1];
      log.info("telegram command: /tunnel reconnect", { chatId, force });
      await this._handleTunnelReconnect(chatId, token, conn, "COMMAND", force);
      return;
    }
  }
  if (lower === "/tunnel" || lower === "tunnel" || lower === "/url" || lower === "url") {
    log.info("telegram command: /tunnel", { chatId });
    await this._handleTunnelCommand(chatId, token, conn);
    return;
  }
  if (lower === "/menu" || lower === "menu" || lower === "/start" || lower === "start") {
    log.info("telegram command: /menu", { chatId });
    await this._handleMenuCommand(chatId, token);
    return;
  }
  if (lower === "/profile" || lower === "profile" || lower === "/profile clear" || lower === "profile clear") {
    const clear = lower.endsWith(" clear");
    log.info("telegram command: /profile", { chatId, clear });
    await this._handleProfileCommand(chatId, token, conn, clear);
    return;
  }
  if (lower === "/help" || lower === "help") {
    log.debug("telegram command: /help", { chatId });
    await this._sendText(token, chatId, this._helpText("full"), true);
    return;
  }

  // --- Pending-state handler ---
  const pending = this.pendingRequests.get(chatId);
  if (pending && Date.now() - pending.createdAt < PENDING_TIMEOUT_MS) {
    this.pendingRequests.delete(chatId);
    log.debug("telegram pending-state consumed by message", { chatId, type: pending.type });

    if (pending.type === "profile-selection") {
      const idx = parseInt(text.trim(), 10) - 1;
      const choices = pending.profileChoices || [];
      const chosen = choices[idx];
      if (!chosen || !pending.profileCommand) {
        log.info("telegram profile-selection: invalid choice", { input: text, choiceCount: choices.length });
        await this._sendText(
          token,
          chatId,
          `⚠️ Invalid choice\\. Enter a number 1–${escapeMarkdown(String(choices.length))}\\. Or run the command again\\.`,
          true,
        );
        return;
      }
      // Remember the choice so follow-up commands from this chat skip the
      // picker. Pre-seeding the announce map keeps the very next command
      // from immediately re-announcing what the user just picked.
      this.pinnedProfileByChat.set(chatId, chosen.id);
      this.announcedProfileByChat.set(chatId, chosen.id);
      const scopedConn = { ...conn, profileId: chosen.id };
      switch (pending.profileCommand.type) {
        case "bind":
          await this._sendText(
            token,
            chatId,
            `✅ Profile pinned: *${escapeMarkdown(chosen.name || chosen.id)}*\\. Commands from this chat now target it\\. Send \`/profile clear\` to unpin\\.`,
            true,
          );
          return;
        case "status":
          await this._handleStatusCommand(chatId, token, scopedConn, chosen.id);
          return;
        case "workspaces":
          await this._handleWorkspacesCommand(chatId, token, scopedConn, chosen.id);
          return;
        case "task":
          await this._handleTaskCommand(chatId, token, scopedConn, chosen.id);
          return;
        case "screenshot":
          await this._handleScreenshotCommand(
            chatId,
            token,
            scopedConn,
            pending.profileCommand.screenshotArg,
            chosen.id,
          );
          return;
        case "prs":
          await this._handlePrsCommand(chatId, token, scopedConn, chosen.id);
          return;
        case "tunnel":
          await this._handleTunnelCommand(chatId, token, scopedConn, chosen.id);
          return;
      }
    }

    if (pending.type === "workspace-selection") {
      // User replied with a number to pick a workspace
      const idx = parseInt(text.trim(), 10) - 1;
      const choices = pending.workspaceChoices || [];
      const chosen = choices[idx];
      if (!chosen) {
        log.info("telegram workspace-selection: invalid choice", { input: text, choiceCount: choices.length });
        await this._sendText(
          token,
          chatId,
          `⚠️ Invalid choice\\. Enter a number 1–${escapeMarkdown(String(choices.length))}\\. Or run /task again\\.`,
          true,
        );
        return;
      }
      log.info("telegram workspace-selection: chose workspace, asking for worktree mode", {
        chatId,
        workspaceId: chosen.id,
        workspaceName: chosen.name,
      });
      await this._presentWorktreeModeMenu(token, chatId, chosen);
      return;
    }

    if (pending.type === "pr-selection") {
      const idx = parseInt(text.trim(), 10) - 1;
      const choices = pending.prChoices || [];
      const chosen = choices[idx];
      if (!chosen) {
        log.info("telegram pr-selection: invalid choice", { input: text, choiceCount: choices.length });
        await this._sendText(
          token,
          chatId,
          `⚠️ Invalid choice\\. Enter a number 1–${escapeMarkdown(String(choices.length))}\\. Or run /prs again\\.`,
          true,
        );
        return;
      }
      log.info("telegram pr-selection: chose PR", { chatId, prKey: chosen.prKey, provider: chosen.provider });
      await this._presentPrActionsMenu(token, chatId, chosen);
      return;
    }

    if (pending.type === "worktree-branch-input") {
      // Mobile keyboards love to autocapitalize the first letter and slip
      // in trailing/extra spaces. Normalize to the typical git branch
      // convention before validating so the user doesn't have to fight
      // their phone keyboard. We also tell them what we changed so they
      // can spot accidents (e.g. autocorrect "API" → "ap i").
      const branch = normalizeBranchName(text);
      if (!branch || !/^[a-zA-Z0-9._/-]+$/.test(branch)) {
        await this._sendText(
          token,
          chatId,
          "⚠️ Invalid branch name\\. Use letters, digits, `.` `_` `-` `/` \\(e\\.g\\. `feature/auth-fix`\\)\\.",
          true,
        );
        // Re-arm the same pending so user can try again
        this.pendingRequests.set(chatId, pending);
        return;
      }
      const draft = pending.draftTask;
      if (!draft) {
        log.warn("telegram worktree-branch-input: missing draftTask", { chatId });
        await this._sendText(token, chatId, "⚠️ Internal error — run /task again\\.", true);
        return;
      }
      log.info("telegram worktree-branch-input: branch received, asking description", {
        chatId,
        workspaceId: draft.parentWorkspaceId,
        rawInput: text,
        normalized: branch,
      });
      this.pendingRequests.set(chatId, {
        type: "task-description",
        workspaceId: draft.parentWorkspaceId,
        panelId: pending.panelId,
        createdAt: Date.now(),
        draftTask: { ...draft, useWorktree: true, worktreeBranch: branch },
      });
      const normalizedNote = branch !== text.trim() ? `_\\(normalized from "${escapeMarkdown(text.trim())}"\\)_\n` : "";
      await this._sendText(
        token,
        chatId,
        `🌳 New worktree: *${escapeMarkdown(branch)}*\n${normalizedNote}📁 \`${escapeInlineCode(draft.parentCwd)}/.strideterm/tree/${escapeInlineCode(branch.replace(/\//g, "-"))}\`\n\nType the task description:`,
        true,
      );
      return;
    }

    if (pending.type === "task-description") {
      log.info("telegram task-description: requesting confirmation for start-task", {
        chatId,
        workspaceId: pending.workspaceId,
        panelId: pending.panelId,
        useWorktree: !!pending.draftTask?.useWorktree,
      });
      const draft = pending.draftTask;
      const cmd: TelegramCommandEvent = {
        type: "start-task",
        workspaceId: pending.workspaceId,
        panelId: pending.panelId,
        taskDescription: text,
        alertId: pending.alertId,
        chatId,
        useWorktree: draft?.useWorktree || false,
        worktreeBranch: draft?.worktreeBranch,
        targetCwd: draft?.targetCwd,
        profileId: pending.profileId,
      };
      const ws = this.getWorkspaces?.().find((w) => w.id === pending.workspaceId);
      const confirmText = this._buildStartTaskConfirmText(text, ws, draft);
      this.pendingRequests.set(chatId, {
        type: "confirm-action",
        workspaceId: pending.workspaceId,
        panelId: pending.panelId,
        alertId: pending.alertId,
        createdAt: Date.now(),
        pendingCmd: cmd,
      });
      await this._sendConfirmation(token, chatId, confirmText);
      return;
    }

    if (pending.type === "task-edit-description") {
      log.info("telegram task-edit-description: dispatching update", {
        chatId,
        workspaceId: pending.workspaceId,
        followUp: pending.followUp,
        length: text.length,
      });
      const cmd: TelegramCommandEvent = {
        type: "update-task-description",
        workspaceId: pending.workspaceId,
        panelId: pending.panelId,
        taskDescription: text,
        followUp: pending.followUp || "none",
        chatId,
      };
      this._audit({
        chatId,
        workspaceId: pending.workspaceId,
        operation: "updateTaskDescription",
        category: "write",
        method: "REPLY",
        url: "",
        success: true,
        userInitiated: true,
        resourceType: "task",
        resourceId: pending.workspaceId,
        summary: text.slice(0, 200),
      });
      this.emit("command", cmd);
      return;
    }

    if (pending.type === "file-path-input") {
      // _handleMessage rejects empty/whitespace-only text upstream, so by
      // the time we get here `text` is guaranteed non-empty.
      const filePath = text.trim();
      log.info("telegram file-path-input: asking delivery mode", {
        chatId,
        workspaceId: pending.workspaceId,
        filePath,
      });
      // Transition to mode selection: user picks "preview" (image-as-photo,
      // text-as-code-block, big-as-document) or "document" (always real
      // file attachment they can save/forward). This makes the "real file"
      // pathway explicit instead of guessing intent from the extension.
      this.pendingRequests.set(chatId, {
        type: "file-mode-selection",
        workspaceId: pending.workspaceId,
        panelId: pending.panelId,
        createdAt: Date.now(),
        pendingFilePath: filePath,
      });
      await this._apiCall(token, "sendMessage", {
        chat_id: chatId,
        text: `📂 \`${escapeInlineCode(filePath)}\` — *how should I send it?*`,
        parse_mode: "MarkdownV2",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📄 Preview", callback_data: "fm:a" },
              { text: "📥 As file", callback_data: "fm:d" },
            ],
            [{ text: "❌ Cancel", callback_data: "x" }],
          ],
        },
      }).catch((err) => {
        log.warn("telegram file-mode menu send failed", { err: (err as Error).message });
      });
      return;
    }

    if (pending.type === "screenshot-workspace-pick") {
      const idx = parseInt(text.trim(), 10) - 1;
      const choices = pending.workspaceChoices || [];
      const chosen = choices[idx];
      if (!chosen) {
        await this._sendText(
          token,
          chatId,
          `⚠️ Invalid choice\\. Enter a number 1–${escapeMarkdown(String(choices.length))}\\. Or run \`/screenshot\` again\\.`,
          true,
        );
        // Re-arm so user can retry without losing the candidate list.
        this.pendingRequests.set(chatId, pending);
        return;
      }
      log.info("telegram screenshot-workspace-pick: emitting", {
        chatId,
        workspaceId: chosen.id,
        name: chosen.name,
      });
      const cmd: TelegramCommandEvent = {
        type: "screenshot-workspace",
        workspaceId: chosen.id,
        panelId: "",
        chatId,
        profileId: chosen.profileId || pending.activeProfileId || "default",
      };
      this._audit({
        chatId,
        workspaceId: chosen.id,
        operation: "screenshotWorkspace",
        category: "read",
        method: "REPLY",
        url: "",
        success: true,
        userInitiated: true,
        summary: chosen.name,
      });
      this.emit("command", cmd);
      await this._sendText(
        token,
        chatId,
        `📸 Switching to *${escapeMarkdown(chosen.name)}* and capturing screenshot…`,
        true,
      );
      return;
    }
  }

  // --- Reply to a known notification ---
  if (msg.reply_to_message?.message_id) {
    const entry = this.contextByMessageId.get(msg.reply_to_message.message_id);
    if (entry) {
      log.debug("telegram reply to known notification", {
        chatId,
        replyToMessageId: msg.reply_to_message.message_id,
        alertId: entry.context.alertId,
      });
      const ctx = entry.context;
      await this._dispatchTextReply(text, ctx, chatId, token);
      return;
    }
  }

  // Unrecognized message — provide help
  log.debug("telegram message unrecognized", { chatId, textPreview: text.slice(0, 40) });
  await this._sendText(token, chatId, "ℹ️ Reply to a notification, or type /help to list commands\\.", true);
}

// --- Command handlers ---

export async function _handleStatusCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  explicitProfileId?: string,
): Promise<void> {
  const profileId = await this._resolveProfileOrPrompt(chatId, token, conn, { type: "status" }, explicitProfileId);
  if (!profileId) return;
  const workspaces = this.getWorkspaces?.() ?? [];
  const taskWs = workspaces.filter((w) => w.kind === "task" && w.task && (w.profileId || "default") === profileId);

  if (taskWs.length === 0) {
    await this._sendText(token, chatId, "📊 No task agents are running\\.", true);
    return;
  }

  const lines = ["📊 *Task agent status:*", "_Tap a task for actions \\(pause, resume, edit, reset, …\\)_", ""];
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
  // Telegram caps inline keyboards around 100 buttons total per message;
  // realistically users won't run more than a handful of tasks at once,
  // but slice defensively so a runaway state can't break the message.
  const VISIBLE = Math.min(taskWs.length, 60);
  for (let i = 0; i < VISIBLE; i++) {
    const ws = taskWs[i];
    const state = ws.task?.state || "unknown";
    const icon = this._taskStateIcon(state);
    lines.push(`${i + 1}\\. ${icon} *${escapeMarkdown(ws.name)}* \\(${escapeMarkdown(state)}\\)`);
    if (ws.cwd) lines.push(`   📁 \`${escapeInlineCode(ws.cwd)}\``);
    if (ws.task?.description) {
      lines.push(`   📝 ${escapeMarkdown(ws.task.description.slice(0, 100))}`);
    }
    buttons.push([{ text: `${icon} ${i + 1}. ${ws.name.slice(0, 32)}`, callback_data: `t:m:${ws.id}` }]);
  }
  if (taskWs.length > VISIBLE) {
    lines.push("");
    lines.push(`_… and ${taskWs.length - VISIBLE} more \\(hidden\\)_`);
  }

  await this._apiCall(token, "sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "MarkdownV2",
    reply_markup: { inline_keyboard: buttons },
  }).catch((err) => {
    log.warn("telegram /status send failed", { err: (err as Error).message });
  });
}

export async function _handleWorkspacesCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  explicitProfileId?: string,
): Promise<void> {
  const profileId = await this._resolveProfileOrPrompt(chatId, token, conn, { type: "workspaces" }, explicitProfileId);
  if (!profileId) return;
  const raw = this.getWorkspaces?.() ?? [];
  const profileRaw = raw.filter((w) => (w.profileId || "default") === profileId);
  if (profileRaw.length === 0) {
    await this._sendText(token, chatId, "🗂 No workspaces are open\\.", true);
    return;
  }
  const workspaces = sortWorkspacesStarredFirst(profileRaw);

  const lines = ["🗂 *Workspaces:*", ""];
  for (let i = 0; i < workspaces.length; i++) {
    const ws = workspaces[i];
    const kindLabel = ws.task ? `task: ${ws.task.state}` : ws.kind;
    const star = ws.starred ? "⭐ " : "";
    lines.push(`${i + 1}\\. ${star}*${escapeMarkdown(ws.name)}* \\(${escapeMarkdown(kindLabel)}\\)`);
    if (ws.cwd) lines.push(`   📁 \`${escapeInlineCode(ws.cwd)}\``);
  }

  await this._sendText(token, chatId, lines.join("\n"), true);
}

export async function _handleTaskCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  explicitProfileId?: string,
): Promise<void> {
  const activeProfile = await this._resolveProfileOrPrompt(chatId, token, conn, { type: "task" }, explicitProfileId);
  if (!activeProfile) return;

  // Task creation is a runtime-only operation: the task workspace lives in
  // the profile regardless of desktop windows, runs headless, and any
  // window of that profile (or a remote viewer) can show it later. No
  // desktop window requirement here.

  // Rate-limit: prevent rapid-fire /task spam from creating many workspaces.
  const last = this.lastTaskCommandAt.get(chatId) ?? 0;
  const sinceMs = Date.now() - last;
  if (sinceMs < TASK_COMMAND_COOLDOWN_MS) {
    const remaining = Math.ceil((TASK_COMMAND_COOLDOWN_MS - sinceMs) / 1000);
    log.info("telegram /task rate-limited", { chatId, remainingSec: remaining });
    await this._sendText(
      token,
      chatId,
      `⏳ Wait ${escapeMarkdown(String(remaining))}s before starting another /task\\.`,
      true,
    );
    return;
  }
  this.lastTaskCommandAt.set(chatId, Date.now());

  const workspaces = this.getWorkspaces?.() ?? [];
  // Only TRUE top-level workspaces of the current profile can host a task:
  //  - parentWorkspaceId empty (excludes review/quickfix/task children AND
  //    worktree children, both of which the runtime getter marks)
  //  - kind is a real container (not a review provider inbox/docker/task)
  //  - has a workable cwd
  //  - belongs to the active profile (so the user doesn't accidentally
  //    create a task in another profile they aren't currently viewing)
  const candidates = sortWorkspacesStarredFirst(
    workspaces.filter(
      (w) =>
        !w.parentWorkspaceId &&
        !(REVIEW_WORKSPACE_KINDS as readonly string[]).includes(w.kind) &&
        w.kind !== "docker" &&
        w.kind !== "task" &&
        w.kind !== "automation" &&
        !!w.cwd &&
        (w.profileId || "default") === activeProfile,
    ),
  );

  if (candidates.length === 0) {
    log.info("telegram /task: no candidate workspaces", { chatId, activeProfile });
    await this._sendText(
      token,
      chatId,
      `⚠️ Profile *${escapeMarkdown(activeProfile)}* has no usable workspace\\.`,
      true,
    );
    return;
  }

  const lines = [`🗂 *Pick a workspace for the new task* \\(profile: *${escapeMarkdown(activeProfile)}*\\):`, ""];
  for (let i = 0; i < candidates.length; i++) {
    const ws = candidates[i];
    const star = ws.starred ? "⭐ " : "";
    lines.push(`${i + 1}\\. ${star}*${escapeMarkdown(ws.name)}*`);
    if (ws.cwd) lines.push(`   📁 \`${escapeInlineCode(ws.cwd)}\``);
  }
  lines.push("");
  lines.push("Reply with a number \\(e\\.g\\. `1`\\)\\.");

  this.pendingRequests.set(chatId, {
    type: "workspace-selection",
    workspaceId: "",
    panelId: "",
    createdAt: Date.now(),
    workspaceChoices: candidates,
  });

  log.info("telegram /task: presented workspace choices", {
    chatId,
    candidateCount: candidates.length,
    activeProfile,
  });

  await this._sendText(token, chatId, lines.join("\n"), true);
}

/**
 * `/screenshot [arg]` flow.
 *   - No arg → interactive mode picker (current window or pick workspace)
 *   - `/screenshot N` → capture window N (1-based index in windowSlots)
 *   - `/screenshot ws-name` → capture the window showing that workspace
 *   - Current → emit `screenshot-current`
 *   - Pick workspace → present workspace-selection (numbered list);
 *     after pick, emit `screenshot-workspace`
 */
export async function _handleScreenshotCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  arg?: string,
  explicitProfileId?: string,
): Promise<void> {
  // Direct targeting via /screenshot N or /screenshot workspace-name
  if (arg) {
    const slots = this.getWindowSlots?.() ?? [];
    const workspaces = this.getWorkspaces?.() ?? [];

    const asNum = parseInt(arg, 10);
    if (!isNaN(asNum) && asNum >= 1 && asNum <= slots.length) {
      // /screenshot 1 → explicit window by 1-based index — always wins.
      const cmd: TelegramCommandEvent = {
        type: "screenshot-current",
        workspaceId: "",
        panelId: "",
        chatId,
        windowId: slots[asNum - 1]?.id,
      };
      this.emit("command", cmd);
      await this._sendText(token, chatId, "📸 Capturing screenshot…", false).catch(() => {});
      return;
    }

    // /screenshot ws-name → workspace screenshot; the runtime resolver
    // picks the window already showing it, falls back to the profile's
    // last-focused window, or creates one when the profile is closed.
    const wsMatch = workspaces.find((w) => w.name.toLowerCase() === arg.toLowerCase());
    const cmd: TelegramCommandEvent = {
      type: wsMatch ? "screenshot-workspace" : "screenshot-current",
      workspaceId: wsMatch?.id || "",
      panelId: "",
      chatId,
      profileId: wsMatch ? wsMatch.profileId || "default" : undefined,
    };
    this.emit("command", cmd);
    await this._sendText(token, chatId, "📸 Capturing screenshot…", false).catch(() => {});
    return;
  }

  const activeProfile = await this._resolveProfileOrPrompt(
    chatId,
    token,
    conn,
    { type: "screenshot", screenshotArg: arg },
    explicitProfileId,
  );
  if (!activeProfile) return;

  // Several windows show this profile → window menu first. A "current"
  // screenshot must never silently pick one of them.
  const windowCandidates = this._screenshotWindowCandidates(activeProfile);
  if (windowCandidates.length > 1) {
    await this._sendScreenshotWindowMenu(token, chatId, activeProfile, windowCandidates);
    return;
  }

  const workspaces = this.getWorkspaces?.() ?? [];
  // For screenshots we WANT all workspaces — including children, tasks,
  // PR reviews — because a user might legitimately want a screenshot of
  // any of them. Only filter by active profile to keep the list short.
  const candidates = workspaces.filter((w) => (w.profileId || "default") === activeProfile);

  this.pendingRequests.set(chatId, {
    type: "screenshot-mode-selection",
    workspaceId: "",
    panelId: "",
    createdAt: Date.now(),
    workspaceChoices: candidates,
    activeProfileId: activeProfile,
  });

  await this._apiCall(token, "sendMessage", {
    chat_id: chatId,
    text: "📸 *Screenshot the strIDEterm window* — what should I capture?",
    parse_mode: "MarkdownV2",
    reply_markup: {
      inline_keyboard: [
        [{ text: "📸 Current workspace", callback_data: "ss:c" }],
        [{ text: "🗂 Pick another workspace", callback_data: "ss:w" }],
        [{ text: "❌ Cancel", callback_data: "x" }],
      ],
    },
  }).catch((err) => {
    log.warn("telegram /screenshot send failed", { err: (err as Error).message });
  });
}

/**
 * `/menu` — interactive hub. Mobile users don't memorise commands; this
 * gives them one-tap access to every other top-level flow. Each button
 * just dispatches to the corresponding command handler so behaviour
 * stays in sync with typed commands.
 *
 * Layout is two-wide where it makes sense (Status+Task as the most
 * common pair, Screenshot+Workspaces as the secondary pair) and a single
 * Help row at the bottom. Telegram renders this nicely on mobile and
 * desktop alike.
 */
export async function _handleMenuCommand(this: TelegramManager, chatId: string, token: string): Promise<void> {
  const workspaces = this.getWorkspaces?.() ?? [];
  const profileCount =
    this._profileChoices().length || new Set(workspaces.map((w) => w.profileId || "default")).size || 1;
  const activeTasks = workspaces.filter((w) => {
    const s = w.task?.state || "";
    return (
      w.kind === "task" && (s === "running" || s === "evaluating" || s === "judge-evaluating" || s === "refreshing")
    );
  });
  const idleTasks = workspaces.filter((w) => w.kind === "task" && w.task?.state === "idle");

  const lines = [
    "🤖 *strIDEterm bot — main menu*",
    "",
    `📂 Profiles: *${profileCount}*`,
    `🔄 Running: *${activeTasks.length}* · ⏸ Idle tasks: *${idleTasks.length}*`,
    "",
    "_Tap an action\\. Profile\\-specific actions will ask for a profile when needed\\._",
  ];

  await this._apiCall(token, "sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "MarkdownV2",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "📊 Status", callback_data: "mn:status" },
          { text: "🚀 New task", callback_data: "mn:task" },
        ],
        [
          { text: "🔍 Pull requests", callback_data: "mn:prs" },
          { text: "🗂 Workspaces", callback_data: "mn:workspaces" },
        ],
        [
          { text: "📸 Screenshot", callback_data: "mn:screenshot" },
          { text: "🌐 Tunnel URL", callback_data: "mn:tunnel" },
        ],
        [{ text: "❓ Help", callback_data: "mn:help" }],
      ],
    },
  }).catch((err) => {
    log.warn("telegram /menu send failed", { err: (err as Error).message });
  });
}

/**
 * `/profile` — show which profile this chat's commands target and offer a
 * switch (numbered picker that pins the choice); `/profile clear` drops the
 * chat pin. Connection-bound profiles (Settings → Telegram) always win and
 * can't be changed from chat — that binding also scopes alert delivery.
 */
export async function _handleProfileCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  clear: boolean,
): Promise<void> {
  if (conn.profileId) {
    await this._sendText(
      token,
      chatId,
      `🧭 This connection is bound to profile *${escapeMarkdown(this._profileName(conn.profileId))}* in Settings → Telegram\\. Change it there — chat\\-level switching only applies to unbound \\(global\\) connections\\.`,
      true,
    );
    return;
  }
  if (clear) {
    const had = this.pinnedProfileByChat.delete(chatId);
    this.announcedProfileByChat.delete(chatId);
    await this._sendText(
      token,
      chatId,
      had
        ? "✅ Profile pin cleared\\. Commands resolve automatically again \\(single or only\\-open profile\\); you'll be asked when it's ambiguous\\."
        : "ℹ️ No profile pin was set\\.",
      true,
    );
    return;
  }
  const resolved = this._resolveCommandProfile(conn);
  const choices = this._profileChoices();
  const lines: string[] = [];
  if (resolved) {
    const sourceLabel: Record<ProfileResolutionSource, string> = {
      explicit: "explicit",
      connection: "bound in Settings",
      pinned: "pinned from this chat",
      "only-profile": "the only profile",
      "only-open-profile": "the only profile open in a window",
    };
    lines.push(
      `🧭 Commands target profile *${escapeMarkdown(this._profileName(resolved.profileId))}* \\(${escapeMarkdown(sourceLabel[resolved.source])}\\)\\.`,
    );
  } else {
    lines.push("🧭 No profile is currently resolvable — each command will ask\\.");
  }
  if (choices.length <= 1) {
    await this._sendText(token, chatId, lines.join("\n"), true);
    return;
  }
  lines.push("");
  lines.push("*Switch to:*");
  for (let i = 0; i < choices.length; i++) {
    lines.push(`${i + 1}\\. *${escapeMarkdown(choices[i].name || choices[i].id)}*`);
  }
  lines.push("");
  lines.push("Reply with a number, or send `/profile clear` to unpin\\.");
  this.pendingRequests.set(chatId, {
    type: "profile-selection",
    workspaceId: "",
    panelId: "",
    createdAt: Date.now(),
    profileChoices: choices,
    profileCommand: { type: "bind" },
  });
  await this._sendText(token, chatId, lines.join("\n"), true);
}

/**
 * `/tunnel` — surface the strIDEterm remote URL so the user can pop it
 * open on whatever device the Telegram chat is running on (typically
 * their phone).
 *
 * Pick the most useful URL automatically: if a Cloudflare quick tunnel is
 * connected we lead with that (works from outside the LAN), otherwise we
 * fall back to the LAN URLs. We always list the LAN URLs underneath as
 * extra options so the user can copy whichever they want — both are valid
 * and they may be on the same Wi-Fi where the LAN URL is preferable
 * (no cloudflared round-trip).
 *
 * Output is markdown-formatted with the URLs as fenced code blocks so
 * tapping the bubble in Telegram copies the URL without surrounding
 * decoration. Inline keyboard buttons let mobile users open the URL in
 * one tap (Telegram opens https links in the in-app browser).
 */
export function _withTunnelProfile(this: TelegramManager, urlValue: string, profileId: string): string {
  if (!urlValue || !profileId) return urlValue;
  try {
    const url = new URL(urlValue);
    url.searchParams.set("profileId", profileId);
    return url.toString();
  } catch {
    return urlValue;
  }
}

export async function _handleTunnelCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  explicitProfileId?: string,
): Promise<void> {
  const profileId = await this._resolveProfileOrPrompt(chatId, token, conn, { type: "tunnel" }, explicitProfileId);
  if (!profileId) return;
  const info = this.getTunnelInfo?.();
  if (!info) {
    log.warn("telegram /tunnel: no getTunnelInfo configured");
    await this._sendText(
      token,
      chatId,
      "⚠️ Remote-access info is not available\\. Open Remote Access in strIDEterm\\.",
      true,
    );
    return;
  }

  const lanUrls = (info.lanUrls || []).filter((u) => !!u);
  const makeTicketUrl = (base: string): string => {
    const url = new URL(base);
    url.search = "";
    url.hash = "";
    const ticket = info.createBrowserTicket(profileId, url.origin, chatId);
    url.searchParams.set("ticket", ticket);
    return url.toString();
  };
  const cloudflareUrl = info.cloudflareUrl ? makeTicketUrl(info.cloudflareUrl) : "";
  const profileLanUrls = lanUrls.map(makeTicketUrl);
  const ticketCount = profileLanUrls.length + (cloudflareUrl ? 1 : 0);
  if (ticketCount) {
    this._audit({
      chatId,
      operation: "remote.browser-ticket.issue",
      category: "read",
      method: "/tunnel",
      resourceType: "profile",
      resourceId: profileId,
      summary: `urls=${ticketCount}`,
      userInitiated: true,
    });
  }

  if (!info.remoteEnabled && !cloudflareUrl && !profileLanUrls.length) {
    await this._sendText(
      token,
      chatId,
      [
        "🌐 *strIDEterm tunnel*",
        "",
        "Remote access is *off*\\.",
        "",
        "Enable it in *Remote Access* on the desktop, then run `/tunnel` again\\.",
      ].join("\n"),
      true,
    );
    return;
  }

  // Offer tunnel-restart actions only when the runtime allows it (remote
  // access on + tunnel previously configured). When the tunnel is down we
  // offer a plain Reconnect; when it reports connected we still offer a
  // Restart — cloudflared can hold a dead edge connection while the process
  // stays alive, so "connected" may be a lie. The restart path asks for
  // confirmation before bouncing (a restart issues a new public URL).
  const reconnectAllowed = !!info.canReconnect && !!this.reconnectTunnel;
  const showReconnect =
    reconnectAllowed && info.cloudflareStatus !== "connected" && info.cloudflareStatus !== "connecting";
  const showRestart = reconnectAllowed && info.cloudflareStatus === "connected";

  const lines: string[] = ["🌐 *strIDEterm tunnel*", ""];
  if (cloudflareUrl || profileLanUrls.length) {
    lines.push("Links are valid for 5 minutes and can be used once\\.");
    lines.push("");
  }

  if (cloudflareUrl) {
    const statusEmoji =
      info.cloudflareStatus === "connected"
        ? "✅"
        : info.cloudflareStatus === "connecting"
          ? "⏳"
          : info.cloudflareStatus === "degraded"
            ? "⚠️"
            : "ℹ️";
    lines.push(`${statusEmoji} *Cloudflare \\(public\\):*`);
    lines.push(`\`${escapeInlineCode(cloudflareUrl)}\``);
    lines.push("");
  } else if (info.cloudflareStatus === "connecting") {
    lines.push("⏳ Cloudflare tunnel is starting\\. Try `/tunnel` again in a few seconds\\.");
    lines.push("");
  } else if (showReconnect) {
    // The inline keyboard can be dropped by the plain-text fallback below,
    // so always mention the typed alias as well.
    lines.push("⚠️ Cloudflare tunnel is *down*\\. Tap *Reconnect tunnel* below or type `/tunnel reconnect`\\.");
    lines.push("");
  }

  if (profileLanUrls.length) {
    lines.push(`📡 *LAN URL${profileLanUrls.length === 1 ? "" : "s"}:*`);
    for (const url of profileLanUrls) {
      lines.push(`\`${escapeInlineCode(url)}\``);
    }
    lines.push("");
  } else if (info.remoteEnabled) {
    lines.push("📡 LAN URL is not available yet \\(server still starting\\)\\.");
    lines.push("");
  }

  lines.push("_Tap a URL to copy it, or use a button below to open it directly\\._");

  // Build an inline keyboard with up to four "Open" buttons. Telegram
  // requires the URL to be valid — we only build buttons for non-empty
  // entries so the API doesn't reject the message.
  const buttons: Array<Array<{ text: string; url?: string; callback_data?: string }>> = [];
  if (cloudflareUrl) {
    buttons.push([{ text: "🌍 Open public URL", url: cloudflareUrl }]);
  }
  for (const url of profileLanUrls.slice(0, 3)) {
    // Use the host portion as the button label so multi-NIC machines stay readable.
    let label = url;
    try {
      label = new URL(url).host;
    } catch {
      // ignore; fall back to full URL
    }
    buttons.push([{ text: `📡 Open LAN: ${label}`, url }]);
  }
  if (showReconnect) {
    buttons.push([{ text: "🔁 Reconnect tunnel", callback_data: "tn:r" }]);
  } else if (showRestart) {
    // Same callback as Reconnect — the handler sees status "connected" and
    // routes through the force-restart confirmation instead of bouncing.
    buttons.push([{ text: "🔁 Restart tunnel (if unreachable)", callback_data: "tn:r" }]);
  }

  if (buttons.length) {
    await this._apiCall(token, "sendMessage", {
      chat_id: chatId,
      text: lines.join("\n"),
      parse_mode: "MarkdownV2",
      reply_markup: { inline_keyboard: buttons },
    }).catch(async (err) => {
      log.warn("telegram /tunnel inline-keyboard send failed, falling back to plain text", {
        err: (err as Error).message,
      });
      // Fallback if Telegram rejects the buttons (e.g. HTTP-only URLs are blocked
      // for some bots). Plain text still gets the URLs to the user.
      await this._sendText(token, chatId, lines.join("\n"), true);
    });
  } else {
    await this._sendText(token, chatId, lines.join("\n"), true);
  }
}

/**
 * `/tunnel reconnect` (or the 🔁 button, callback `tn:r`) — re-establish a
 * dropped Cloudflare quick tunnel from chat. This exists because when the
 * tunnel dies while the user is away from the desktop, Telegram is the only
 * remaining channel to bring remote access back up.
 *
 * `force` covers the zombie-tunnel case: cloudflared is still running so
 * the snapshot reports "connected", but the edge connection is actually
 * dead and the public URL unreachable. Since restarting a genuinely
 * healthy tunnel would invalidate its URL, a reconnect against a
 * "connected" tunnel first asks for confirmation (`tn:f` button or typed
 * `/tunnel reconnect force`) instead of bouncing it silently.
 *
 * Policy is re-checked at tap time via getTunnelInfo (the button on an old
 * message may be stale — settings can have changed since it was sent), and
 * enforced again inside the runtime handler. On success the fresh public
 * URL is delivered the same way /tunnel does.
 */
export async function _handleTunnelReconnect(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  method: "COMMAND" | "BUTTON",
  force = false,
): Promise<void> {
  const info = this.getTunnelInfo?.();
  if (!info?.canReconnect || !this.reconnectTunnel) {
    log.warn("telegram tunnel reconnect refused", {
      chatId,
      canReconnect: !!info?.canReconnect,
      hasHandler: !!this.reconnectTunnel,
    });
    await this._sendText(
      token,
      chatId,
      "⚠️ Tunnel reconnect is not available\\. Start the Cloudflare tunnel once from *Remote Access → Cloudflare* on the desktop, then it can be reconnected from here\\.",
      true,
    );
    return;
  }

  if (this.tunnelReconnectInFlight || info.cloudflareStatus === "connecting") {
    await this._sendText(
      token,
      chatId,
      "⏳ Tunnel reconnect already in progress\\. Run `/tunnel` in a few seconds to get the URL\\.",
      true,
    );
    return;
  }

  if (info.cloudflareStatus === "connected" && !force) {
    // The app believes the tunnel is up, but the user may know better
    // (zombie cloudflared). Confirm before bouncing because a restart
    // issues a brand-new public URL.
    log.info("telegram tunnel reconnect: tunnel reports connected, offering force restart", { chatId, method });
    await this._apiCall(token, "sendMessage", {
      chat_id: chatId,
      text: [
        "✅ The tunnel currently reports *connected*\\.",
        "",
        "If it is actually unreachable, force a restart\\. This will issue a *new public URL*\\.",
      ].join("\n"),
      parse_mode: "MarkdownV2",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🔁 Force restart", callback_data: "tn:f" },
            { text: "✗ Cancel", callback_data: "x" },
          ],
        ],
      },
    }).catch(async (err) => {
      log.warn("telegram tunnel force-restart prompt failed, falling back to plain text", {
        err: (err as Error).message,
      });
      await this._sendText(
        token,
        chatId,
        "✅ The tunnel currently reports *connected*\\. If it is actually unreachable, type `/tunnel reconnect force` to restart it \\(issues a new public URL\\)\\.",
        true,
      );
    });
    return;
  }

  log.info("telegram tunnel reconnect requested", { chatId, method, force });
  this.tunnelReconnectInFlight = true;
  const startedAt = Date.now();
  await this._sendText(token, chatId, "🔁 Reconnecting Cloudflare tunnel…", true);
  try {
    await this.reconnectTunnel();
    this._audit({
      chatId,
      operation: "reconnect-tunnel",
      category: "write",
      method,
      success: true,
      durationMs: Date.now() - startedAt,
      resourceType: "tunnel",
      summary: force
        ? "Cloudflare tunnel force-restarted from Telegram"
        : "Cloudflare tunnel reconnected from Telegram",
      userInitiated: true,
    });
    // Deliver the fresh URL (token + profile context) the same way /tunnel does.
    await this._handleTunnelCommand(chatId, token, conn);
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    log.warn("telegram tunnel reconnect failed", { chatId, err: message });
    this._audit({
      chatId,
      operation: "reconnect-tunnel",
      category: "write",
      method,
      success: false,
      errorMessage: message,
      durationMs: Date.now() - startedAt,
      resourceType: "tunnel",
      summary: "Cloudflare tunnel reconnect failed",
      userInitiated: true,
    });
    await this._sendText(token, chatId, `❌ Tunnel reconnect failed: ${escapeMarkdown(message)}`, true);
  } finally {
    this.tunnelReconnectInFlight = false;
  }
}

export async function _handlePrsCommand(
  this: TelegramManager,
  chatId: string,
  token: string,
  conn: TelegramConnectionConfig,
  explicitProfileId?: string,
): Promise<void> {
  const profileId = await this._resolveProfileOrPrompt(chatId, token, conn, { type: "prs" }, explicitProfileId);
  if (!profileId) return;
  const prs = (this.getPrInfos?.() ?? []).filter((pr) => pr.profileId === profileId);
  if (prs.length === 0) {
    await this._sendText(token, chatId, "✅ No pull requests require your attention right now\\.", true);
    return;
  }

  const lines = ["🔍 *Pull requests needing attention:*", ""];
  for (let i = 0; i < prs.length; i++) {
    const pr = prs[i];
    const providerIcon = telegramProviderIcon(pr.provider);
    const checksIcon = (pr.checksFailedCount ?? 0) > 0 ? " ❌" : (pr.checksPendingCount ?? 0) > 0 ? " ⏳" : "";
    lines.push(`${i + 1}\\. ${providerIcon} *${escapeMarkdown(pr.title)}*${checksIcon}`);
    if (pr.attentionReason) lines.push(`   _${escapeMarkdown(pr.attentionReason)}_`);
  }
  lines.push("");
  lines.push("Reply with a number to pick a PR, e\\.g\\. `1`\\.");

  this.pendingRequests.set(chatId, {
    type: "pr-selection",
    workspaceId: "",
    panelId: "",
    createdAt: Date.now(),
    prChoices: prs,
  });

  log.info("telegram /prs: presented PR choices", { chatId, prCount: prs.length });
  await this._sendText(token, chatId, lines.join("\n"), true);
}

export async function _presentPrActionsMenu(
  this: TelegramManager,
  token: string,
  chatId: string,
  pr: TelegramPrInfo,
): Promise<void> {
  const providerLabel = telegramProviderLabel(pr.provider);
  const checksLine =
    (pr.checksFailedCount ?? 0) > 0
      ? `❌ ${pr.checksFailedCount} check(s) failed`
      : (pr.checksPendingCount ?? 0) > 0
        ? `⏳ ${pr.checksPendingCount} check(s) pending`
        : "✅ Checks passing";

  const lines = [
    `🔍 *${escapeMarkdown(pr.title)}*`,
    `_${escapeMarkdown(providerLabel)}_`,
    escapeMarkdown(checksLine),
    "",
    "*What would you like to do?*",
  ];

  // Store context for the action buttons — reuse contextByMessageId pattern
  // by setting a fake alert context so the action handlers work.
  const fakeCtx: TelegramAlertContext = {
    alertId: pr.prKey,
    workspaceId: pr.workspaceId,
    panelId: "inbox",
    kind: "review",
    title: pr.title,
    prKey: pr.prKey,
    provider: pr.provider,
    connectionId: pr.connectionId,
    profileId: pr.profileId,
  };

  const result = await this._apiCall<TgSendMessageResult>(token, "sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "MarkdownV2",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🔍 Open Review", callback_data: "o" },
          { text: "🤖 Auto-review", callback_data: "ar" },
        ],
        [{ text: "✓ Dismiss", callback_data: "d" }],
      ],
    },
  }).catch((err) => {
    log.warn("telegram PR actions menu send failed", { err: (err as Error).message });
    return null;
  });

  if (result?.result?.message_id) {
    this.contextByMessageId.set(result.result.message_id, {
      context: fakeCtx,
      connectionId: "",
      at: Date.now(),
    });
  }
}

export function _buildStartTaskConfirmText(
  this: TelegramManager,
  taskDescription: string,
  ws?: TelegramWorkspaceInfo,
  draft?: PendingRequest["draftTask"],
): string {
  const lines = [`🚀 Create task: _${escapeMarkdown(taskDescription.slice(0, 200))}_`];
  if (ws) {
    lines.push(`\n🗂 Workspace: *${escapeMarkdown(ws.name)}*`);
    if (ws.cwd) lines.push(`📁 Directory: \`${escapeInlineCode(ws.cwd)}\``);
  }
  if (draft?.useWorktree && draft.worktreeBranch) {
    lines.push(`🌳 New worktree: *${escapeMarkdown(draft.worktreeBranch)}*`);
  } else if (draft?.targetCwd) {
    lines.push(`📂 Existing worktree: \`${escapeInlineCode(draft.targetCwd)}\``);
  } else if (draft) {
    lines.push("📁 Runs directly in the parent cwd");
  }
  return lines.join("\n");
}

export function _taskStateIcon(this: TelegramManager, state: string): string {
  switch (state) {
    case "running":
      return "🔄";
    case "evaluating":
    case "judge-evaluating":
      return "🔍";
    case "completed":
    case "done":
      return "✅";
    case "failed":
      return "❌";
    case "paused":
      return "⏸";
    case "stopped":
      return "⏹";
    default:
      return "⏳";
  }
}
