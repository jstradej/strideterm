import type { TelegramManager } from "./telegram-manager.js";
import { randomUUID } from "node:crypto";
import { getLogger } from "./logger.js";
import {
  type TelegramConnectionConfig,
  type TelegramAlertContext,
  type TelegramAlertPayload,
  truncateAlertMessage,
  escapeMarkdown,
} from "./telegram-manager-support.js";

const log = getLogger("telegram");

// ---------------------------------------------------------------------------
// Public: send alert to all configured Telegram connections
// ---------------------------------------------------------------------------

export async function forwardAlert(this: TelegramManager, payload: TelegramAlertPayload): Promise<void> {
  if (this.connections.length === 0) return;

  for (const conn of this.connections) {
    if (conn.notificationsEnabled === false) continue;
    // Profile binding semantics:
    //   conn.profileId empty / undefined  → global: deliver every alert.
    //                                       (The common case: one bot,
    //                                       user wants everything in it.)
    //   conn.profileId set to an id       → strict: only alerts whose
    //                                       workspace lives in the same
    //                                       profile are delivered.
    //
    // Pre-2.2.15 an empty conn.profileId silently collapsed to "default",
    // which made global delivery impossible. The text added to the alert
    // body (Profile/Workspace/Panel) makes the origin obvious even when
    // one bot is fed from multiple profiles.
    if (conn.profileId && payload.workspaceProfileId !== undefined) {
      const alertProfile = payload.workspaceProfileId || "default";
      if (alertProfile !== conn.profileId) {
        log.trace("telegram alert filtered out by profile mismatch", {
          connectionId: conn.id,
          connProfile: conn.profileId,
          alertProfile,
          kind: payload.kind,
        });
        continue;
      }
    }
    const forwardKinds = conn.forwardKinds;
    if (
      (payload.kind === "automation" && !forwardKinds.includes("automation")) ||
      (forwardKinds.length > 0 && !forwardKinds.includes("*") && !forwardKinds.includes(payload.kind))
    ) {
      log.trace("telegram alert filtered out by forwardKinds", {
        connectionId: conn.id,
        kind: payload.kind,
      });
      continue;
    }
    await this._sendAlertToConnection(conn, payload).catch((err) => {
      log.warn("telegram send alert failed", { connectionId: conn.id, err: (err as Error).message });
      this._audit({
        chatId: conn.chatId,
        workspaceId: payload.workspaceId,
        operation: "forwardAlert",
        category: "write",
        method: "POST",
        url: "/sendMessage",
        success: false,
        errorMessage: (err as Error).message,
        resourceType: "alert",
        resourceId: payload.alertId || "",
        summary: payload.title,
      });
    });
  }
}

export async function _sendAlertToConnection(
  this: TelegramManager,
  conn: TelegramConnectionConfig,
  payload: TelegramAlertPayload,
): Promise<void> {
  const token = this.credentialStore.getSecret(conn.botTokenRef);
  if (!token) {
    log.warn("telegram alert skipped: no token for connection", { connectionId: conn.id });
    return;
  }

  const text = this._buildAlertText(payload);
  const alertId = payload.alertId || randomUUID();
  const ctx: TelegramAlertContext = {
    alertId,
    workspaceId: payload.workspaceId,
    panelId: payload.panelId,
    kind: payload.kind,
    prKey: payload.prKey,
    provider: payload.provider,
    connectionId: payload.connectionId,
    workspaceName: payload.workspaceName,
    panelTitle: payload.panelTitle,
    title: payload.title,
    // Preserve the alert's origin profile so callback handlers (auto-review,
    // open PR, start-task) can route the follow-up command back to the
    // correct desktop window — even when a global bot delivers alerts
    // from profiles the user isn't currently looking at.
    profileId: payload.workspaceProfileId,
  };
  const keyboard = this._buildKeyboard(payload);

  const result = await this._sendMessage(token, {
    chat_id: conn.chatId,
    text,
    parse_mode: "MarkdownV2",
    reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined,
  });

  if (result.ok && result.result?.message_id) {
    this.contextByMessageId.set(result.result.message_id, {
      context: ctx,
      connectionId: conn.id,
      at: Date.now(),
    });
    this._pruneContextMap();
    log.info("telegram alert sent", {
      messageId: result.result.message_id,
      kind: payload.kind,
      workspaceId: payload.workspaceId,
      connectionId: conn.id,
    });
    this._audit({
      chatId: conn.chatId,
      workspaceId: payload.workspaceId,
      operation: "forwardAlert",
      category: "write",
      method: "POST",
      url: "/sendMessage",
      success: true,
      statusCode: 200,
      resourceType: "alert",
      resourceId: alertId,
      summary: `${payload.kind}: ${payload.title}`,
    });
  } else {
    log.warn("telegram sendMessage failed", { description: result.description, kind: payload.kind });
    this._audit({
      chatId: conn.chatId,
      workspaceId: payload.workspaceId,
      operation: "forwardAlert",
      category: "write",
      method: "POST",
      url: "/sendMessage",
      success: false,
      errorMessage: result.description || "sendMessage returned ok=false",
      resourceType: "alert",
      resourceId: alertId,
      summary: payload.title,
    });
  }
}

export function _buildAlertText(this: TelegramManager, payload: TelegramAlertPayload): string {
  const icon = this._kindIcon(payload.kind);
  const message = truncateAlertMessage(payload.message || "");
  const workspace = payload.workspaceName ? escapeMarkdown(payload.workspaceName) : "";
  const panel = payload.panelTitle ? escapeMarkdown(payload.panelTitle) : "";
  const profile = payload.workspaceProfileName ? escapeMarkdown(payload.workspaceProfileName) : "";
  const title = escapeMarkdown(payload.title);
  const rawDetail = payload.detail ? this._humanizeDetail(payload.detail) : "";

  // Context lines below the title. With one global bot serving multiple
  // profiles, "Profile / Workspace / Panel" is the only way the user can
  // tell at a glance which session the alert came from — and it makes the
  // message useful as a standalone screenshot.
  const lines: string[] = [];
  lines.push(`${icon} *${title}*`);
  // What the agent is asking about / what was approved. Sits directly under
  // the title because it is the most useful line in the message — "Bash:
  // chmod +x deploy.sh" answers the question the alert itself raises.
  if (message) lines.push(escapeMarkdown(message));
  if (profile) lines.push(`🧭 ${profile}`);
  if (workspace || panel) {
    const loc = [workspace, panel].filter(Boolean).join(" › ");
    lines.push(`📍 ${loc}`);
  }
  if (rawDetail) {
    // Long judge verdicts and task results contain code references like
    // `src/foo/bar.ts:42` and `(lines 3-11)` that look terrible wrapped
    // in italic — Telegram tries to render the dashes/dots as Markdown
    // and auto-detects file paths as links. For anything longer than a
    // one-liner, render as a fenced code block (preserves spacing,
    // disables auto-linking, monospace makes paths/code legible). Short
    // detail (like `prompt-returned`) stays as italic for visual hierarchy.
    const oneLiner = !rawDetail.includes("\n") && rawDetail.length <= 120;
    if (oneLiner) {
      lines.push(`_${escapeMarkdown(rawDetail)}_`);
    } else {
      // Code-block content needs only ` and \ escaped (per MarkdownV2 spec
      // for pre/code blocks) — far less noise than full escapeMarkdown.
      const codeEscaped = rawDetail.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
      lines.push("```");
      lines.push(codeEscaped);
      lines.push("```");
    }
  }

  // Action hints
  if (payload.kind === "completed" || payload.kind === "waiting") {
    lines.push("");
    lines.push(`_Reply with a task description to start a new task, or press a button below\\._`);
  } else if (payload.kind === "question") {
    lines.push("");
    lines.push(`_The agent is blocked until you answer in its terminal\\._`);
  } else if (payload.kind === "auto_approved") {
    lines.push("");
    lines.push(`_Approved automatically by strIDEterm — auto\\-approve is on\\._`);
  } else if (payload.kind === "subagent_done") {
    lines.push("");
    lines.push(`_Sub\\-agent finished within the current turn\\._`);
  } else if (payload.kind === "review" || (payload.prKey && payload.provider)) {
    lines.push("");
    lines.push(
      `_Press "Open Review" to open the review workspace, "Auto\\-review" to start an AI\\-assisted review, or reply to dismiss\\._`,
    );
  } else if (payload.kind === "pipeline") {
    lines.push("");
    lines.push(`_Pipeline check completed\\._`);
  }

  return lines.join("\n");
}

export function _buildKeyboard(
  this: TelegramManager,
  payload: TelegramAlertPayload,
): Array<Array<{ text: string; callback_data: string }>> | null {
  // Callback data is just the action code; full context is looked up via
  // contextByMessageId on the message the button is attached to.
  const { kind, prKey, provider } = payload;

  if (kind === "completed" || kind === "waiting") {
    return [
      [
        { text: "🚀 New Task", callback_data: "s" },
        { text: "✓ Dismiss", callback_data: "d" },
      ],
    ];
  }

  if (kind === "question" || kind === "auto_approved") {
    // "New Task" makes no sense for either: a question needs an answer in
    // the terminal it came from, and an auto-approval is already water under
    // the bridge. Dismiss is the only meaningful action.
    return [[{ text: "✓ Dismiss", callback_data: "d" }]];
  }

  if (kind === "subagent_done") {
    // Subagents finish frequently during a complex turn — a verbose
    // keyboard on every one of them would drown the chat. A single
    // dismiss button keeps the UI clean while the full keyboard
    // re-appears on the eventual Stop alert when the whole turn ends.
    return [[{ text: "✓ Dismiss", callback_data: "d" }]];
  }

  if ((kind === "review" || prKey) && provider) {
    return [
      [
        { text: "🔍 Open Review", callback_data: "o" },
        { text: "🤖 Auto-review", callback_data: "ar" },
      ],
      [{ text: "✓ Dismiss", callback_data: "d" }],
    ];
  }

  return null;
}

export function _kindIcon(this: TelegramManager, kind: string): string {
  switch (kind) {
    case "completed":
      return "✅";
    case "waiting":
      return "⏳";
    case "question":
      return "❓";
    case "auto_approved":
      return "🔓";
    case "subagent_done":
      return "🤖";
    case "review":
      return "🔍";
    case "pipeline":
      return "🔧";
    case "automation":
      return "🤖";
    case "error":
      return "❌";
    case "warning":
      return "⚠️";
    case "info":
      return "ℹ️";
    default:
      return "🔔";
  }
}

export function _humanizeDetail(this: TelegramManager, detail: string): string {
  if (detail.startsWith("rate-limited:")) {
    const rest = detail.slice("rate-limited:".length);
    return `Rate limited${rest ? `: ${rest}` : ""}`;
  }
  return detail;
}
