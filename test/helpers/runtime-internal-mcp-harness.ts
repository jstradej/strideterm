/**
 * Helpers of the "internal MCP: creating and watching task agents" suite, shared by its test files.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { expect } from "vitest";
import { execFileText } from "../../electron/backend/process-utils.js";
import { createSessionId } from "../../electron/backend/default-state.js";
import { tempPaths, createFixture, fixtures } from "./runtime-harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- the runtime fixtures and broker replies are untyped test data */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileText("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
    cwd,
  });
  return stdout.trim();
}

export async function createRepo(prefix = "internal-mcp-repo-"): Promise<string> {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  tempPaths.push(repo);
  await git(repo, "init", "-b", "main");
  await fs.writeFile(path.join(repo, "README.md"), "hello\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", "initial");
  return repo;
}

export function parentWorkspace(cwd: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "parent",
    name: "Parent",
    kind: "terminal",
    cwd,
    profileId: "default",
    internalMcpEnabled: true,
    activePanelId: "agent",
    panels: [{ id: "agent", title: "Claude", command: "claude" }],
    ...overrides,
  };
}

export async function createMcpFixture({
  workspaces,
  profiles,
  settings,
  dataDir,
  execFileTextImpl,
  taskAgentReadiness = { quietMs: 0, timeoutMs: 0 },
  enableAgentSshMcp = false,
}: {
  workspaces: Array<Record<string, unknown>>;
  profiles?: Array<Record<string, unknown>>;
  settings?: Record<string, unknown>;
  dataDir?: string;
  execFileTextImpl?: unknown;
  taskAgentReadiness?: { quietMs: number; timeoutMs: number };
  enableAgentSshMcp?: boolean;
}) {
  const fixture = await createFixture({
    initialState: { workspaces, ...(profiles ? { profiles } : {}), ...(settings ? { settings } : {}) },
    execFileTextImpl: execFileTextImpl ?? execFileText,
    dataDir,
    dependencies: { enableInternalMcp: true, enableAgentSshMcp, taskAgentReadiness },
  });
  fixtures.push(fixture);
  // The real SessionManager stamps its sessions with the workspace id; the fake only knows projectId.
  const ensureSession = fixture.sessionManager.ensureSession.bind(fixture.sessionManager);
  fixture.sessionManager.ensureSession = async (state: any, sessionId: any) => {
    const session = await ensureSession(state, sessionId);
    const entry = fixture.sessionManager.sessions.get(sessionId);
    if (entry) entry.workspaceId = entry.projectId;
    return session;
  };
  return fixture;
}

/** Launch the panel the way SessionManager would and return the grant it was handed. */
export function launchAgent(
  fixture: Awaited<ReturnType<typeof createMcpFixture>>,
  workspaceId = "parent",
  panelId = "agent",
) {
  const workspace = fixture.store.getState().workspaces.find((item: any) => item.id === workspaceId)!;
  const panel = workspace.panels.find((item: any) => item.id === panelId);
  const sessionId = createSessionId(workspaceId, panelId);
  fixture.sessionManager.sessions.set(sessionId, {
    id: sessionId,
    status: "running",
    workspaceId,
    panelId,
    kind: "terminal",
  });
  const launch = fixture.sessionManager.getSessionLaunch({ workspace, panel, sessionId });
  return { launch, sessionId };
}

export function brokerClient(launch: { env?: Record<string, string> }) {
  const url = launch.env!.STRIDETERM_INTERNAL_MCP_URL;
  const capability = launch.env!.STRIDETERM_INTERNAL_MCP_CAPABILITY;
  return async (operation: string, input: Record<string, unknown>) => {
    // Each fixture owns a short-lived loopback server. Do not pool its sockets
    // across requests, and abort a stalled call before teardown waits on it.
    const signal = AbortSignal.timeout(30_000);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${capability}`, "Content-Type": "application/json", Connection: "close" },
        body: JSON.stringify({ operation, input }),
        signal,
      });
      const body = (await response.json()) as { result?: any; error?: { code: string; message: string } };
      return { status: response.status, ...body };
    } catch (error) {
      throw new Error(`Internal MCP request failed: ${operation}`, { cause: error });
    }
  };
}

export const readyInput = (overrides: Record<string, unknown> = {}) => ({
  assignment: "Add a greeting to README.md",
  worker: { providerId: "claude", model: "sonnet" },
  judge: { providerId: "claude", model: "opus" },
  checkout: { mode: "here" },
  ...overrides,
});

export async function waitForOperation(
  call: ReturnType<typeof brokerClient>,
  operationId: string,
  done = (status: string) => status !== "accepted" && status !== "running",
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { result, error } = await call("operation_get", { operationId });
    if (!result) throw new Error(JSON.stringify(error));
    if (done(result.status)) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("operation did not settle");
}

export async function prepareAndStart(
  call: ReturnType<typeof brokerClient>,
  input: Record<string, unknown>,
  idempotencyKey = "key-0001-abcd",
) {
  const prepared = await call("prepare", input);
  expect(prepared.status).toBe(200);
  expect(prepared.result.status).toBe("ready");
  const started = await call("start", {
    preparationId: prepared.result.preparationId,
    approvedInputHash: prepared.result.inputHash,
    idempotencyKey,
  });
  return { prepared: prepared.result, started };
}

export const taskWorkspaces = (fixture: { store: { getState: () => any } }) =>
  fixture.store.getState().workspaces.filter((w: any) => w.kind === "task");
