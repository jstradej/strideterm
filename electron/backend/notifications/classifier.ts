import { hookActivity } from "../../shared/hook-activity.js";

/**
 * Pure classifier for agent hook events.
 *
 * Decides whether a hook event should be shown to the user (userFacing)
 * and at what urgency. System-only events are consumed internally (state
 * updates, task runner handoff, metrics) and never raise alerts.
 *
 * See the plan in .private/plan-notifications-reliability.md § 3.2.c for the
 * full classification table.
 *
 * Pure function — no side effects, safe to import anywhere and to unit-test.
 */

export interface Classification {
  userFacing: boolean;
  tier?: 1 | 2 | 3;
  urgency?: "normal" | "urgent";
  /**
   * `question` = the agent is blocked on the user and will not move without an
   * answer (permission prompt, MCP elicitation, a background session asking for
   * input). `waiting` stays reserved for `idle_prompt` — the agent finished
   * talking and nobody typed for ~60 s, which is not a question.
   */
  kind?: "waiting" | "question" | "completed" | "info" | "error" | "subagent_done";
  detail?: string;
  /** Safe, user-facing copy. Never contains raw hook error details. */
  message?: string;
}

const SYSTEM_ONLY: Classification = Object.freeze({ userFacing: false });

export interface ClassifyOptions {
  /**
   * Raise a user-facing alert for SubagentStop (kind "subagent_done"). Off by
   * default — sub-agents finishing mid-turn read as false "done" signals;
   * most users only act on the end-of-turn Stop. Mirrors
   * settings.notifications.subagentCompletion.
   */
  subagentCompletion?: boolean;
  /** Hook payload error enum; only known values are mapped to fixed safe copy. */
  error?: unknown;
}

export const STOP_FAILURE_MESSAGES: Record<string, string> = {
  rate_limit: "Claude hit a rate limit. Wait a little, then try again.",
  authentication_failed: "Claude authentication failed. Sign in again and retry.",
  oauth_org_not_allowed: "This Claude account is not allowed for the selected organization.",
  account_on_hold: "The Claude account is on hold. Check your account status.",
  billing_error: "Claude could not process billing. Check your account and payment details.",
  invalid_request: "Claude rejected the request. Review the prompt or settings and retry.",
  model_not_found: "The selected Claude model is unavailable. Choose another model and retry.",
  server_error: "Claude returned a server error. Try again shortly.",
  max_output_tokens: "Claude reached the output limit. Ask for a shorter response and retry.",
  cloud_credential_error: "Claude could not use its cloud credentials. Check the configured credentials.",
  unknown: "Claude could not finish because of an API error. Try again shortly.",
};

/**
 * @param hook     — hook name (Notification, Stop, SubagentStop, UserPromptSubmit, ...)
 * @param subtype  — for Notification: idle_prompt / permission_prompt / etc.
 * @param options  — user settings that influence classification.
 */
export function classifyHookEvent(hook: unknown, subtype?: unknown, options?: ClassifyOptions): Classification {
  const hookName = String(hook || "").trim();
  const sub = String(subtype || "").trim();

  const detail = hookName === "Notification" ? `hook:Notification:${sub}` : `hook:${hookName}`;
  const activity = hookActivity(detail);
  if (activity)
    return { userFacing: true, tier: 1, urgency: "normal", kind: "info", detail, message: activity.message };

  if (hookName === "Notification") {
    switch (sub) {
      case "permission_prompt":
        // Claude is blocked on an approval dialog (tool use, or a question
        // asked through AskUserQuestion, which Claude renders as a permission
        // dialog too). Nothing moves until the user answers → `question`.
        return {
          userFacing: true,
          tier: 1,
          urgency: "urgent",
          kind: "question",
          detail: "hook:Notification:permission_prompt",
        };
      case "idle_prompt":
        return {
          userFacing: true,
          tier: 1,
          urgency: "normal",
          kind: "waiting",
          detail: "hook:Notification:idle_prompt",
        };
      case "elicitation_dialog":
      case "elicitation_url_dialog":
        // MCP elicitation: a server is asking the user for a value / to visit
        // a URL. Blocking, but not as loud as a permission prompt.
        return {
          userFacing: true,
          tier: 1,
          urgency: "normal",
          kind: "question",
          detail: `hook:Notification:${sub}`,
        };
      case "agent_needs_input":
        // Claude Code >= 2.1.198. A (possibly background) session needs input.
        return {
          userFacing: true,
          tier: 1,
          urgency: "normal",
          kind: "question",
          detail: "hook:Notification:agent_needs_input",
        };
      case "auth_success":
        // Informational only — log is enough, no user alert.
        return SYSTEM_ONLY;
      case "auth_storage_failure":
        return {
          userFacing: true,
          tier: 1,
          urgency: "urgent",
          kind: "error",
          detail: "hook:Notification:auth_storage_failure",
          message:
            "Sign-in succeeded, but Claude Code could not save the credentials. Check credential storage permissions and sign in again.",
        };
      case "quota_auto_resume_stale":
        return {
          userFacing: true,
          tier: 1,
          urgency: "urgent",
          kind: "question",
          detail: "hook:Notification:quota_auto_resume_stale",
          message: "Your usage limit reset while this computer was asleep. Press Enter in the terminal to continue.",
        };
      case "quota_auto_resume_disabled":
        return {
          userFacing: true,
          tier: 1,
          urgency: "urgent",
          kind: "error",
          detail: "hook:Notification:quota_auto_resume_disabled",
          message:
            "Claude stopped waiting for the usage limit to reset and did not continue. Check the limit or resume the task manually.",
        };
      case "elicitation_response":
      case "elicitation_complete":
        return SYSTEM_ONLY;
      case "":
        // Legacy callers that only pass the hook name. Treat as idle_prompt —
        // the most common case when hook name arrives without a subtype.
        return {
          userFacing: true,
          tier: 1,
          urgency: "normal",
          kind: "waiting",
          detail: "hook:Notification",
        };
      default:
        // Unknown subtype — do NOT alert. Prevents noise from new Claude Code
        // notification types we don't yet understand. Dispatcher still logs it.
        return SYSTEM_ONLY;
    }
  }

  if (hookName === "Stop") {
    // Conditional: user-facing only for non-task sessions. The dispatcher
    // still gives task runner first dibs; task workspaces will typically
    // consume Stop via onHookEvent and this user-facing branch won't fire.
    return {
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "completed",
      detail: "hook:Stop",
    };
  }

  if (hookName === "StopFailure") {
    const error = String(options?.error || "unknown").trim();
    return {
      userFacing: true,
      tier: 1,
      urgency: "urgent",
      kind: "error",
      detail: "hook:StopFailure",
      message: Object.hasOwn(STOP_FAILURE_MESSAGES, error)
        ? STOP_FAILURE_MESSAGES[error]
        : STOP_FAILURE_MESSAGES.unknown,
    };
  }

  if (hookName === "CodexPermissionRequest") {
    return {
      userFacing: true,
      tier: 1,
      urgency: "urgent",
      kind: "question",
      detail: "hook:CodexPermissionRequest",
      message: "Codex needs your permission. Review the request in the terminal.",
    };
  }

  if (hookName === "SubagentStop") {
    // Sub-agent finished within a turn (e.g. a Task tool completed). Task
    // runner gets first dibs via onSubagentStop — when it consumes the hook
    // for a task workspace, this branch never fires. User-facing only when
    // the user opted in (settings.notifications.subagentCompletion, default
    // off): one ping per finished sub-agent is noise for most users, who
    // only act on the turn-end Stop. Distinct kind so Telegram forwardKinds
    // can filter subagent pings independently of Stop notifications.
    if (!options?.subagentCompletion) return SYSTEM_ONLY;
    return {
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "subagent_done",
      detail: "hook:SubagentStop",
    };
  }

  if (hookName === "UserPromptSubmit") {
    // Side-effect hook: dispatcher applies signal updates (reset busy,
    // update lastPromptAt). Never alerts the user.
    return SYSTEM_ONLY;
  }

  if (
    [
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PreCompact",
      "Interrupt",
      "SubagentStart",
      "SessionEnd",
      "ElicitationResult",
    ].includes(hookName)
  ) {
    // Tool progress can settle a permission without raising another alert.
    return SYSTEM_ONLY;
  }

  // Unknown hook name — never alert. Dispatcher will log at trace.
  return SYSTEM_ONLY;
}
