import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { agentResumeCommand } from "../shared/agent-conversations.js";
import type { WorkspaceState } from "../shared/types/state.js";
import { createConversationHistory } from "./agent-conversations.js";

const id = "01234567-1234-1234-1234-123456789abc";
const second = "12345678-4321-4321-4321-987654321abc";
let dir: string;
let workspace: WorkspaceState;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "agent-history-"));
  workspace = {
    id: "ws",
    profileId: "p",
    kind: "terminal",
    cwd: dir,
    panels: [{ id: "tab", command: "codex --model original", title: "secret title" }],
  } as WorkspaceState;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("persists two conversations in one folder, deduplicates per provider and never saves input or flags", async () => {
  const store = await createConversationHistory(dir);
  const panel = workspace.panels[0];
  for (const nativeId of [id, second, id]) store.record(workspace, panel, nativeId);
  await store.flush();
  const raw = await readFile(path.join(dir, "agent-conversations.json"), "utf8");
  expect(raw).not.toMatch(/secret title|model|liveViewId/);
  const restored = await createConversationHistory(dir);
  const rows = await restored.list("p", [workspace], () => second);
  expect(rows.map((r) => r.sessionId)).toEqual([id, second]);
  expect(rows.map((r) => r.liveViewId)).toEqual([undefined, "ws:tab"]);
  expect(await restored.list("other", [workspace], () => id)).toEqual([]);
  expect(await restored.list("p", [], () => id)).toEqual([]);
  expect(await restored.list("p", [{ ...workspace, cwd: os.tmpdir() }], () => id)).toEqual([]);
  expect(await restored.list("p", [{ ...workspace, profileId: "other" }], () => id)).toEqual([]);
});

it("skips malformed history, unsafe IDs, hosted, SSH, task and wrapper launches", async () => {
  await writeFile(path.join(dir, "agent-conversations.json"), JSON.stringify([{}, null, { sessionId: id + ";exit" }]));
  const store = await createConversationHistory(dir);
  const panel = workspace.panels[0];
  for (const invalid of ["latest", id + "\n", id + ";exit", null, ["id"]]) store.record(workspace, panel, invalid);
  for (const override of [
    { launch: { kind: "ssh" } },
    { hostedBy: "files:x" },
    { command: "codex && echo text" },
    { command: "sh" },
  ])
    store.record(workspace, { ...panel, ...override }, id);
  store.record({ ...workspace, kind: "task" }, panel, id);
  store.record(workspace, { ...panel, cwd: path.join(dir, "absent") }, second);
  expect(await store.list("p", [workspace], () => undefined)).toEqual([]);
  await store.flush();
});
it("builds only allowlisted, exact CLI invocations", () => {
  for (const provider of ["gemini", "claude", "codex"] as const) {
    expect(agentResumeCommand({ provider, sessionId: id })).toBe(
      provider + (provider === "codex" ? " resume " : " --resume ") + id,
    );
    expect(() => agentResumeCommand({ provider, sessionId: id + ";exit" })).toThrow();
  }
  expect(() => agentResumeCommand({ provider: "sh" as "claude", sessionId: id })).toThrow();
});
