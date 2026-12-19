import { describe, expect, test } from "vitest";
import { classifyHookEvent } from "./classifier.js";

describe("classifyHookEvent — Notification hook", () => {
  test("permission_prompt → user-facing, T1, urgent, question", () => {
    expect(classifyHookEvent("Notification", "permission_prompt")).toEqual({
      userFacing: true,
      tier: 1,
      urgency: "urgent",
      kind: "question",
      detail: "hook:Notification:permission_prompt",
    });
  });

  test("idle_prompt → user-facing, T1, normal, waiting", () => {
    expect(classifyHookEvent("Notification", "idle_prompt")).toEqual({
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "waiting",
      detail: "hook:Notification:idle_prompt",
    });
  });

  test.each(["elicitation_dialog", "elicitation_url_dialog"])("%s → question, normal urgency", (subtype) => {
    expect(classifyHookEvent("Notification", subtype)).toEqual({
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "question",
      detail: `hook:Notification:${subtype}`,
    });
  });

  test("agent_needs_input → question, normal urgency", () => {
    expect(classifyHookEvent("Notification", "agent_needs_input")).toEqual({
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "question",
      detail: "hook:Notification:agent_needs_input",
    });
  });

  test("a blocking question is never classified as plain waiting", () => {
    for (const subtype of ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]) {
      expect(classifyHookEvent("Notification", subtype).kind).toBe("question");
    }
    // idle_prompt is the only "waiting" left: the agent stopped talking, but
    // it is not asking anything.
    expect(classifyHookEvent("Notification", "idle_prompt").kind).toBe("waiting");
  });

  test("auth_success → system-only (log)", () => {
    expect(classifyHookEvent("Notification", "auth_success")).toEqual({ userFacing: false });
  });

  test.each(["elicitation_complete", "elicitation_response"])(
    "%s stays system-only (documented subtype we deliberately don't alert on)",
    (subtype) => {
      expect(classifyHookEvent("Notification", subtype)).toEqual({ userFacing: false });
    },
  );

  test.each(["quota_auto_resume_fired", "agent_completed"])("%s is quiet Activity info", (subtype) => {
    expect(classifyHookEvent("Notification", subtype)).toMatchObject({
      userFacing: true,
      kind: "info",
      detail: `hook:Notification:${subtype}`,
    });
  });

  test("quota wait notifications explain what the user must do", () => {
    expect(classifyHookEvent("Notification", "quota_auto_resume_stale")).toMatchObject({
      userFacing: true,
      kind: "question",
      message: expect.stringContaining("Press Enter"),
    });
    expect(classifyHookEvent("Notification", "quota_auto_resume_disabled")).toMatchObject({
      userFacing: true,
      kind: "error",
      message: expect.stringContaining("did not continue"),
    });
  });

  test("auth_storage_failure is actionable", () => {
    expect(classifyHookEvent("Notification", "auth_storage_failure")).toMatchObject({
      userFacing: true,
      kind: "error",
      urgency: "urgent",
      message: expect.stringContaining("could not save the credentials"),
    });
  });

  test("empty subtype defaults to normal idle waiting", () => {
    expect(classifyHookEvent("Notification", "")).toMatchObject({
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "waiting",
    });
  });

  test("unknown subtype is system-only (prevents noise)", () => {
    expect(classifyHookEvent("Notification", "some_future_type")).toEqual({ userFacing: false });
  });
});

describe("classifyHookEvent — Stop hook", () => {
  test("Stop → user-facing, T1, normal, completed (dispatcher gates task workspaces)", () => {
    expect(classifyHookEvent("Stop")).toMatchObject({
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "completed",
    });
  });
});

describe("classifyHookEvent — StopFailure", () => {
  test("maps documented errors to safe messages and never exposes raw error text", () => {
    expect(classifyHookEvent("StopFailure", "", { error: "rate_limit" })).toMatchObject({
      userFacing: true,
      kind: "error",
      urgency: "urgent",
      message: expect.stringContaining("rate limit"),
    });
    expect(
      classifyHookEvent("StopFailure", "", { error: "unknown", error_details: "SECRET RAW" } as never).message,
    ).not.toContain("SECRET RAW");
  });
});

describe("classifyHookEvent — Codex permissions and lifecycle", () => {
  test("CodexPermissionRequest raises an urgent question", () => {
    expect(classifyHookEvent("CodexPermissionRequest")).toMatchObject({
      userFacing: true,
      kind: "question",
      urgency: "urgent",
      detail: "hook:CodexPermissionRequest",
    });
  });

  test.each(["Interrupt", "SubagentStart", "SessionEnd", "ElicitationResult"])("%s stays lifecycle-only", (hook) => {
    expect(classifyHookEvent(hook)).toEqual({ userFacing: false });
  });
});

describe("classifyHookEvent — SubagentStop", () => {
  test("SubagentStop → system-only by default (sub-agent pings are opt-in)", () => {
    expect(classifyHookEvent("SubagentStop")).toEqual({ userFacing: false });
    expect(classifyHookEvent("SubagentStop", "", {})).toEqual({ userFacing: false });
    expect(classifyHookEvent("SubagentStop", "", { subagentCompletion: false })).toEqual({ userFacing: false });
  });

  test("SubagentStop → user-facing, T1, normal, subagent_done when opted in", () => {
    expect(classifyHookEvent("SubagentStop", "", { subagentCompletion: true })).toMatchObject({
      userFacing: true,
      tier: 1,
      urgency: "normal",
      kind: "subagent_done",
    });
  });

  test("opted-in SubagentStop kind is distinct from completed (so users can filter independently)", () => {
    const sub = classifyHookEvent("SubagentStop", "", { subagentCompletion: true });
    const stop = classifyHookEvent("Stop");
    expect(sub.kind).not.toBe(stop.kind);
  });
});

describe("classifyHookEvent — UserPromptSubmit", () => {
  test("UserPromptSubmit → system-only (side-effect hook)", () => {
    expect(classifyHookEvent("UserPromptSubmit")).toEqual({ userFacing: false });
  });
});

describe("classifyHookEvent — unconfigured volume hooks", () => {
  test.each(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PreCompact"])("%s → system-only", (hook) => {
    expect(classifyHookEvent(hook)).toEqual({ userFacing: false });
  });
});

describe("classifyHookEvent — unknown hook names", () => {
  test("PermissionRequest → system-only (the alert is raised from the later permission_prompt)", () => {
    // Deliberate: another hook of the user's (or our own auto-approve) may
    // resolve the request instantly, and alerting from PermissionRequest would
    // then pop a question nobody ever had to answer.
    expect(classifyHookEvent("PermissionRequest")).toEqual({ userFacing: false });
  });

  test("unknown hook → system-only", () => {
    expect(classifyHookEvent("SomeFutureHook")).toEqual({ userFacing: false });
    expect(classifyHookEvent("")).toEqual({ userFacing: false });
    expect(classifyHookEvent(null)).toEqual({ userFacing: false });
    expect(classifyHookEvent(undefined)).toEqual({ userFacing: false });
  });
});

describe("classifyHookEvent — defensive coercion", () => {
  test("whitespace in hook / subtype is trimmed", () => {
    expect(classifyHookEvent("  Notification  ", "  idle_prompt  ")).toMatchObject({
      userFacing: true,
      urgency: "normal",
    });
  });

  test("non-string args are coerced", () => {
    expect(classifyHookEvent(123)).toEqual({ userFacing: false });
    expect(classifyHookEvent("Notification", { obj: 1 })).toEqual({ userFacing: false });
  });
});
