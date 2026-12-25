import { describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { ClientRequestError } from "./shared/client-request-error.js";
import { JiraRequestError } from "./jira/jira-manager.js";
import { startRemoteServer } from "./remote-server.js";
import { getFreePort } from "../../test/helpers/remote-server-harness.js";
import { listSourceFamily } from "../../test/helpers/source-family.js";

describe("workspace delete endpoint validation", () => {
  function makeMinimalRuntime(auth: string, port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [{ id: "ws-1", name: "WS1", profileId: "default", panels: [] }],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "ws-1" }],
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
      deleteWorkspace: async () => payload,
    };
  }

  // Uses the slot-aware delete route (requires a client-id to bind a window session).
  const clientHeaders = (auth: string) => ({
    Authorization: `Bearer ${auth}`,
    "Content-Type": "application/json",
    "X-Strideterm-Client-Id": "test-client",
  });

  test("a browser or paired-desktop client reads the sanitized provider usage, scoped to its profile", async () => {
    const port = await getFreePort();
    const auth = "test-token-usage-read";
    const readAgentUsage = vi.fn(async () => [
      {
        provider: "claude",
        checkedAt: 1000,
        account: { label: "active@example.test", key: "host-secret-account-key" },
        windows: [],
        otherAccounts: [{ id: "profile-internal-id", label: "other@example.test", status: "separate-login" }],
      },
    ]);
    const runtime = { ...makeMinimalRuntime(auth, port), readAgentUsage };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const read = (body: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/agent-usage/read`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify(body),
      });
    try {
      const unauthenticated = await fetch(`http://127.0.0.1:${port}/api/agent-usage/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauthenticated.status).toBe(401);

      const ok = await read({});
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      const serialized = JSON.stringify(await ok.json());
      expect(serialized).toContain("other@example.test");
      expect(serialized).not.toContain("host-secret-account-key");
      expect(serialized).not.toContain("profile-internal-id");
      expect(readAgentUsage).toHaveBeenCalledWith(undefined, false);

      expect((await read({ sessionId: "ws-1:panel-1" })).status).toBe(200);
      expect(readAgentUsage).toHaveBeenLastCalledWith("ws-1:panel-1", false);

      readAgentUsage.mockClear();
      const outside = await read({ sessionId: "ws-unknown:panel-1" });
      expect(outside.status).toBe(403);
      expect(await outside.json()).toMatchObject({ reason: "target-outside-profile" });
      expect((await read({ extra: true })).status).toBe(400);
      expect((await read({ sessionId: "" })).status).toBe(400);
      expect(readAgentUsage).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  test("POST /api/git/unmerged-worktrees ignores the body and passes only the viewer to the runtime", async () => {
    const port = await getFreePort();
    const auth = "test-token-unmerged-worktrees";
    const gitUnmergedWorktrees = vi.fn(async () => ({ rows: [], checkedAt: 1, pending: false, failed: 0 }));
    const runtime = { ...makeMinimalRuntime(auth, port), gitUnmergedWorktrees };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/git/unmerged-worktrees`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ profileId: "default" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ rows: [], checkedAt: 1, pending: false, failed: 0 });
      expect(gitUnmergedWorktrees).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^remote:/));
    } finally {
      await server.close();
    }
  });

  test("sidebar notes require a bound viewer and validate requests before calling the runtime", async () => {
    const port = await getFreePort();
    const auth = "test-token-sidebar-notes";
    const listSidebarNotes = vi.fn(() => ({ global: [], workspace: [] }));
    const runtime = { ...makeMinimalRuntime(auth, port), listSidebarNotes };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const scope = { profileId: "default", workspaceId: null };
    const list = (body: unknown, bound = true) =>
      fetch(`http://127.0.0.1:${port}/api/sidebar-notes/list`, {
        method: "POST",
        headers: bound ? clientHeaders(auth) : { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      expect((await list(scope, false)).status).toBe(400);
      expect((await list({ ...scope, workspaceId: 42 })).status).toBe(400);
      expect(listSidebarNotes).not.toHaveBeenCalled();

      const response = await list(scope);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ global: [], workspace: [] });
      expect(listSidebarNotes).toHaveBeenCalledWith(scope, expect.stringMatching(/^remote:/));
    } finally {
      await server.close();
    }
  });

  test("POST /api/sidebar-notes/delete validates the body and passes the viewer's window to the runtime", async () => {
    const port = await getFreePort();
    const auth = "test-token-sidebar-notes-delete";
    const deleteSidebarNote = vi.fn(async () => undefined);
    const runtime = { ...makeMinimalRuntime(auth, port), deleteSidebarNote };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const body = { profileId: "default", workspaceId: null, id: "n", expectedRevision: 2 };
    const remove = (payload: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/sidebar-notes/delete`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify(payload),
      });
    try {
      expect((await remove({ ...body, expectedRevision: 0 })).status).toBe(400);
      expect((await remove({ ...body, extra: true })).status).toBe(400);
      expect(deleteSidebarNote).not.toHaveBeenCalled();
      const ok = await remove(body);
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(deleteSidebarNote).toHaveBeenCalledWith(body, expect.stringMatching(/^remote:/));
    } finally {
      await server.close();
    }
  });

  test("POST /api/sidebar-notes/set-color validates the body, passes the viewer's window and returns the note", async () => {
    const port = await getFreePort();
    const auth = "test-token-sidebar-notes-color";
    const note = { id: "n", text: "t", revision: 1, canUndo: false, color: "red" };
    const setSidebarNoteColor = vi.fn(async () => note);
    const runtime = { ...makeMinimalRuntime(auth, port), setSidebarNoteColor };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const body = { profileId: "default", workspaceId: null, id: "n", color: "red" };
    const send = (payload: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/sidebar-notes/set-color`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify(payload),
      });
    try {
      expect((await send({ ...body, color: "blue" })).status).toBe(400);
      expect((await send({ ...body, expectedRevision: 1 })).status).toBe(400);
      expect(setSidebarNoteColor).not.toHaveBeenCalled();
      const ok = await send(body);
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(await ok.json()).toEqual(note);
      expect(setSidebarNoteColor).toHaveBeenCalledWith(body, expect.stringMatching(/^remote:/));
      expect((await send({ ...body, color: null })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  test("POST /api/workspace/delete with invalid options (wrong type) returns 400", async () => {
    const port = await getFreePort();
    const auth = "test-token-del";
    const runtime = makeMinimalRuntime(auth, port);
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/workspace/delete`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ workspaceId: "ws-1", diskPath: 123 }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toMatch(/IPC validation failed/);
    } finally {
      await server.close();
    }
  });

  test("POST /api/workspace/delete with valid body returns 200", async () => {
    const port = await getFreePort();
    const auth = "test-token-del-ok";
    const runtime = makeMinimalRuntime(auth, port);
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/workspace/delete`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ workspaceId: "ws-1" }),
      });
      expect(res.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  // review-code-quality-2026-07.md finding 1.7: handleApiRequest's inline copy
  // of this route validated with taskUpdateDescriptionSchema (a comment there
  // called out "HTTP path was missing the Zod parse its IPC counterpart
  // uses"), but that inline copy was PROVABLY DEAD — slotAwareRoute always
  // intercepts POST /api/task/update-description first. Deleting the dead
  // inline copy (as part of removing ~60 shadowed handlers) would have
  // silently dropped this validation entirely unless the slot-aware entry
  // gained its own validateIpc call, which it now has.
  test("POST /api/task/update-description with an over-length description returns 400 (validated on the live slot-aware path)", async () => {
    const port = await getFreePort();
    const auth = "test-token-desc-invalid";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      updateTaskDescription: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.updateTaskDescription = async () => ({});
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/task/update-description`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ workspaceId: "ws-1", description: "x".repeat(200_000) }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toMatch(/IPC validation failed/);
    } finally {
      await server.close();
    }
  });

  test("POST /api/task/update-description with a valid body returns 200 and forwards the parsed fields", async () => {
    const port = await getFreePort();
    const auth = "test-token-desc-ok";
    const calls: unknown[] = [];
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      updateTaskDescription: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.updateTaskDescription = async (...args: unknown[]) => {
      calls.push(args);
      return {};
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/task/update-description`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ workspaceId: "ws-1", description: "new brief" }),
      });
      expect(res.status).toBe(200);
      expect(calls[0]).toEqual(["ws-1", "new brief", expect.any(String)]);
    } finally {
      await server.close();
    }
  });

  test("a structured process rejection returns its useful diagnostic as JSON", async () => {
    const port = await getFreePort();
    const auth = "test-token-desc-error";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      updateTaskDescription: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.updateTaskDescription = async () => {
      throw { error: new Error("Command failed"), stdout: "", stderr: "fatal: task workspace is read-only\n" };
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/task/update-description`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ workspaceId: "ws-1", description: "new brief" }),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe("fatal: task workspace is read-only");
      expect(body.error).not.toContain("[object Object]");
    } finally {
      await server.close();
    }
  });

  test("a refused task update keeps its caller error status", async () => {
    const port = await getFreePort();
    const auth = "test-token-desc-refused";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      updateTaskDescription: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.updateTaskDescription = async () => {
      throw new ClientRequestError("Target workspace is not available in this profile", 403);
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/task/update-description`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: JSON.stringify({ workspaceId: "ws-1", description: "new brief" }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Target workspace is not available in this profile" });
    } finally {
      await server.close();
    }
  });

  test("a Jira failure inside task create/start or a Jira read is a 424 with jiraError, never Jira's own 401/403", async () => {
    const port = await getFreePort();
    const auth = "test-token-jira-failure";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & Record<string, unknown>;
    const expired = () => {
      throw new JiraRequestError("auth-expired", "Jira rejected this connection. Sign in again.", undefined, 401);
    };
    runtime.createTaskWorkspace = async () => expired();
    runtime.startTask = async () => {
      throw new JiraRequestError("rate-limited", "Jira rate limit reached.", 4000, 429);
    };
    runtime.jiraRemoteSearchIssues = async () => {
      throw new JiraRequestError("permission-denied", "No permission.", undefined, 403);
    };
    runtime.jiraPreviewComment = async () => {
      throw new JiraRequestError("auth-expired", "Jira rejected this connection. Sign in again.", undefined, 401);
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const post = (route: string, body: unknown) =>
        fetch(`http://127.0.0.1:${port}${route}`, {
          method: "POST",
          headers: clientHeaders(auth),
          body: JSON.stringify(body),
        });
      const created = await post("/api/task/create", { cwd: "/repo", description: "x" });
      expect(created.status).toBe(424);
      expect(await created.json()).toEqual({
        error: "Jira rejected this connection. Sign in again.",
        jiraError: { code: "auth-expired" },
      });
      const started = await post("/api/task/start", { workspaceId: "ws-1" });
      expect(started.status).toBe(424);
      expect(await started.json()).toMatchObject({ jiraError: { code: "rate-limited", retryAfterMs: 4000 } });
      const search = await post("/api/jira/search", { connectionId: "jira-a", jql: "key = OPS-1" });
      expect(search.status).toBe(424);
      expect(await search.json()).toMatchObject({ jiraError: { code: "permission-denied" } });
      const write = await post("/api/jira/write/preview", {
        action: "comment",
        ref: { connectionId: "jira-a", issueId: "1", issueKey: "OPS-1" },
        body: "Hello",
        intent: "User confirmed note",
      });
      expect(write.status).toBe(424);
      expect(await write.json()).toMatchObject({ jiraError: { code: "auth-expired" } });
    } finally {
      await server.close();
    }
  });

  test("a body that breaks the shared create schema is a 400 and never reaches the runtime", async () => {
    const port = await getFreePort();
    const auth = "test-token-task-create";
    const calls: unknown[] = [];
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      createTaskWorkspace: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.createTaskWorkspace = async (...args: unknown[]) => {
      calls.push(args);
      return {};
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const post = (body: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/task/create`, {
          method: "POST",
          headers: clientHeaders(auth),
          body: JSON.stringify(body),
        });
      for (const bad of [
        { description: "no cwd" },
        { cwd: "/repo", maxRounds: 0 },
        { cwd: "/repo", workerProvider: { providerId: "not-a-provider", model: "x" } },
        { cwd: "/repo", description: "x".repeat(200_000) },
      ]) {
        const res = await post(bad);
        expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(400);
        expect(((await res.json()) as { error?: string }).error).toMatch(/IPC validation failed/);
      }
      expect(calls).toEqual([]);

      const ok = await post({ cwd: "/repo", description: "fine", maxRounds: 3 });
      expect(ok.status).toBe(200);
      expect(calls[0]).toEqual([
        expect.objectContaining({ cwd: "/repo", description: "fine", maxRounds: 3 }),
        expect.any(String),
      ]);
    } finally {
      await server.close();
    }
  });
});

// review-code-quality-2026-07.md finding 1.7: ~60 POST routes had a SHADOWED
// inline copy in handleApiRequest that could never actually run (slotAwareRoute
// always intercepts first, unconditionally) but which — per a comment already
// in this file documenting the /api/git/skip family's prior removal — made an
// accidental future drop of the slot-aware entry silently "fail open" onto the
// inline handler, which passes no windowId and so re-opens the cross-profile
// hole slot-aware routing exists to close. The shadowed copies were deleted as
// a mechanical pass: for every key in slotAwareRoute, remove the matching
// `url.pathname === "<key>"` check from handleApiRequest. This is a permanent
// static regression guard against that duplication creeping back in — it reads
// the actual source text (not a mocked HTTP request) so it fails the moment
// ANY of these route names reappears as an inline POST dispatch, regardless of
// how the surrounding code around it is refactored later.
describe("remote-server.ts source shape — no route may have BOTH a slotAwareRoute entry and a shadowed inline handleApiRequest copy", () => {
  test("none of the slot-aware route keys appear as an inline POST dispatch inside handleApiRequest", async () => {
    const family = listSourceFamily("electron/backend/remote-server.ts", "remote-", 16);
    // Each anchor is sliced inside the file that declares it, up to the end anchor or the end of that file.
    const sliceFrom = (anchor: string, endAnchor: string): string => {
      const src = family.find((source) => source.text.includes(anchor))?.text ?? "";
      const start = src.indexOf(anchor);
      expect(start, anchor).toBeGreaterThan(0);
      const end = src.indexOf(endAnchor, start);
      return src.slice(start, end < 0 ? src.length : end);
    };

    const handleApiRequestBody = sliceFrom(
      "async function handleApiRequest(",
      "export async function startRemoteServer(",
    );
    const slotAwareRouteBody = sliceFrom("const slotAwareRoute:", "const slotAwareHandler =");
    const slotKeys = [...slotAwareRouteBody.matchAll(/"(\/api\/[^"]+)":/g)].map((m) => m[1]);
    expect(slotKeys.length).toBeGreaterThan(50); // sanity: the map still has its full route set

    const stillShadowed = slotKeys.filter((key) => handleApiRequestBody.includes(`url.pathname === "${key}"`));
    expect(stillShadowed).toEqual([]);
  });
});

// review-code-quality-2026-07.md finding §5.3: DETAIL_ROUTES and slotAwareRoute
// were object literals (a ~280-line one for slotAwareRoute, ~100 closures)
// rebuilt from scratch inside the per-request HTTP callback even though both
// only close over the constant `runtime` reference. Hoisted to be built once
// at `startRemoteServer`'s top level instead.
describe("DETAIL_ROUTES / slotAwareRoute — built once per server instance, not per request", () => {
  function makeMinimalRuntime(auth: string, port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [{ id: "ws-1", name: "WS1", profileId: "default", panels: [] }],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "ws-1" }],
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    };
  }

  test("route-map references are identical across two separate API requests", async () => {
    const port = await getFreePort();
    const auth = "test-token-routemap-identity";
    const runtime = makeMinimalRuntime(auth, port);
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      expect(server._debugRouteMapsIdentity).toBeTruthy();
      const res1 = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: { Authorization: `Bearer ${auth}` },
      });
      expect(res1.status).toBe(200);
      const snapshot1 = server._debugRouteMapsIdentity!();

      const res2 = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: { Authorization: `Bearer ${auth}` },
      });
      expect(res2.status).toBe(200);
      const snapshot2 = server._debugRouteMapsIdentity!();

      // Same object reference before/after a second request — proves the maps
      // are built once at server start, not reconstructed on every request.
      expect(snapshot1.detailRoutes).toBe(snapshot2.detailRoutes);
      expect(snapshot1.slotAwareRoute).toBe(snapshot2.slotAwareRoute);
    } finally {
      await server.close();
    }
  });
});

// review-code-quality-2026-07.md finding §5.3: handleApiRequest's ~150-block
// if-chain was replaced with an API_ROUTES lookup table (`Record<string,
// (runtime, body) => unknown>`) + a small dispatch wrapper. These tests hit a
// representative sample of the newly-tabled routes end-to-end (status codes,
// response shapes, validation error messages) to confirm the table produces
// identical behavior to the old if-chain for: a plain sync passthrough route,
// a validateIpc-guarded route (both the reject and accept paths), a route
// whose handler unwraps a nested `.payload` before responding, a bracket-
// notation runtime method call, and the 404 fallback for an untabled route.
describe("API_ROUTES table — representative route coverage", () => {
  function makeMinimalRuntime(auth: string, port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [],
        windowSlots: [],
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    };
  }

  const headers = (auth: string) => ({
    Authorization: `Bearer ${auth}`,
    "Content-Type": "application/json",
  });

  test("POST /api/jira/ensure-workspace scopes creation to the authenticated remote profile", async () => {
    const port = await getFreePort();
    const auth = "test-token-jira-workspace";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      jiraRemoteEnsureWorkspace: (profileId: string) => Promise<unknown>;
    };
    let resolvedProfile = "";
    runtime.jiraRemoteEnsureWorkspace = async (profileId) => {
      resolvedProfile = profileId;
      return { id: "jira-inbox", kind: "jira", profileId: profileId || "default" };
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/jira/ensure-workspace`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({ profileId: "attacker-selected-profile" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: "jira-inbox", kind: "jira", profileId: "default" });
      expect(resolvedProfile).toBe("");
    } finally {
      await server.close();
    }
  });

  test("Jira personal query and recent history routes validate inputs and use the authenticated caller", async () => {
    const port = await getFreePort();
    const auth = "test-token-jira-history";
    const calls: Array<{ input: unknown; profileId: string }> = [];
    const record = async (input: unknown, profileId: string) => {
      calls.push({ input, profileId });
      return { ok: true };
    };
    const runtime = Object.assign(makeMinimalRuntime(auth, port), {
      jiraRemoteBuildOwnIssuesQuery: record,
      jiraRemoteVerifyOwnIdentity: record,
      jiraRemoteSetOwnIdentity: record,
      jiraRemoteGetRecentSearches: record,
      jiraRemoteRememberSearch: record,
      jiraRemoteGetRecentIssues: record,
      jiraRemoteRememberIssueViewed: record,
    });
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const ref = { provider: "jira", connectionId: "jira-a", issueId: "1", issueKey: "OPS-1" };
      const requests = [
        [
          "/api/jira/own-issues-query",
          { connectionId: "jira-a", baseJql: "statusCategory != Done", profileId: "forged" },
        ],
        ["/api/jira/own-identity/verify", { connectionId: "jira-a", userId: "alice" }],
        ["/api/jira/own-identity/set", { connectionId: "jira-a", userId: "alice" }],
        ["/api/jira/recent-searches", { connectionId: "jira-a", limit: 10 }],
        ["/api/jira/recent-searches/remember", { connectionId: "jira-a", jql: "key = OPS-1", label: "Last work" }],
        ["/api/jira/recent-issues", { connectionId: "jira-a" }],
        ["/api/jira/recent-issues/viewed", { ref }],
      ] as const;
      for (const [route, body] of requests) {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, {
          method: "POST",
          headers: headers(auth),
          body: JSON.stringify(body),
        });
        expect(response.status, route).toBe(200);
      }
      expect(calls).toHaveLength(7);
      expect(calls.every((call) => call.profileId === "")).toBe(true);
      expect(calls[0].input).toEqual({ connectionId: "jira-a", baseJql: "statusCategory != Done" });
      expect(calls[1].input).toEqual({ connectionId: "jira-a", userId: "alice" });
      expect(calls[6].input).toEqual({ ref });
      for (const body of [
        { connectionId: "jira-a", userId: "alice", profileId: "forged" },
        { connectionId: "jira-a", userId: " " },
      ]) {
        expect(
          (
            await fetch(`http://127.0.0.1:${port}/api/jira/own-identity/verify`, {
              method: "POST",
              headers: headers(auth),
              body: JSON.stringify(body),
            })
          ).status,
        ).toBe(400);
      }
      for (const body of [
        { connectionId: "jira-a", limit: 100 },
        { connectionId: "jira-a", profileId: "forged" },
      ]) {
        const response = await fetch(`http://127.0.0.1:${port}/api/jira/recent-issues`, {
          method: "POST",
          headers: headers(auth),
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
      }
      expect(calls).toHaveLength(7);
    } finally {
      await server.close();
    }
  });

  test("Jira workspace-view routes preserve registry results and reject caller-supplied profile or sync state", async () => {
    const port = await getFreePort();
    const auth = "test-token-jira-views";
    const calls: Array<{ input: unknown; profileId: string }> = [];
    const state = {
      workspaceId: "jira-inbox",
      profileId: "default",
      views: [],
      activeViewId: "issues",
      syncByViewId: {},
    };
    const record = async (input: unknown, profileId: string) => {
      calls.push({ input, profileId });
      return state;
    };
    const runtime = Object.assign(makeMinimalRuntime(auth, port), {
      jiraRemoteGetWorkspaceViews: record,
      jiraRemoteSaveWorkspaceView: record,
      jiraRemoteRenameWorkspaceView: record,
      jiraRemoteReorderWorkspaceViews: record,
      jiraRemoteRemoveWorkspaceView: record,
      jiraRemoteSetWorkspaceActiveView: record,
      jiraRemoteRefreshWorkspaceViews: record,
    });
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const post = (action: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/jira/workspace-views/${action}`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify(body),
      });
    try {
      const view = { kind: "board", connectionId: "jira-a", boardId: 42 };
      for (const [action, body] of [
        ["get", { workspaceId: "jira-inbox" }],
        ["save", { workspaceId: "jira-inbox", view }],
        ["rename", { workspaceId: "jira-inbox", viewId: "board-a", title: "Platform" }],
        ["reorder", { workspaceId: "jira-inbox", viewIds: ["board-a"] }],
        ["active", { workspaceId: "jira-inbox", viewId: "board-a" }],
        ["remove", { workspaceId: "jira-inbox", viewId: "board-a" }],
        ["refresh", { workspaceId: "jira-inbox" }],
      ] as const) {
        const response = await post(action, body);
        expect(response.status, action).toBe(200);
        expect(await response.json()).toEqual(state);
      }
      expect(calls).toHaveLength(7);
      expect(calls.every((call) => call.profileId === "")).toBe(true);
      expect(calls[1].input).toEqual({ workspaceId: "jira-inbox", view });
      expect(calls[2].input).toEqual({ workspaceId: "jira-inbox", viewId: "board-a", title: "Platform" });
      expect(calls[3].input).toEqual({ workspaceId: "jira-inbox", viewIds: ["board-a"] });
      for (const [action, body] of [
        ["get", { workspaceId: "jira-inbox", profileId: "forged" }],
        ["save", { workspaceId: "jira-inbox", view: { ...view, syncByViewId: {} } }],
        ["save", { workspaceId: "jira-inbox", view: { ...view, boardId: -1 } }],
      ] as const) {
        expect((await post(action, body)).status).toBe(400);
      }
      expect(calls).toHaveLength(7);
    } finally {
      await server.close();
    }
  });

  test("Jira project catalog and workspace scope routes use authenticated profile arguments", async () => {
    const port = await getFreePort();
    const auth = "test-token-jira-project-scope";
    const calls: Array<{ name: string; input: unknown; profileId: string }> = [];
    const record = (name: string) => async (input: unknown, profileId: string) => {
      calls.push({ name, input, profileId });
      return name === "projects" ? [{ id: "1", key: "OPS", name: "Operations" }] : null;
    };
    const runtime = Object.assign(makeMinimalRuntime(auth, port), {
      jiraRemoteListProjects: record("projects"),
      jiraRemoteGetWorkspaceProjectScope: record("get"),
      jiraRemoteSetWorkspaceProjectScope: record("set"),
    });
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const requests = [
        ["/api/jira/projects", { connectionId: "jira-a" }],
        ["/api/jira/workspace-project-scope/get", { workspaceId: "jira-ws", connectionId: "jira-a" }],
        ["/api/jira/workspace-project-scope/set", { workspaceId: "jira-ws", connectionId: "jira-a", projectKeys: [] }],
      ] as const;
      for (const [route, body] of requests) {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, {
          method: "POST",
          headers: headers(auth),
          body: JSON.stringify(body),
        });
        expect(response.status, route).toBe(200);
      }
      expect(calls).toEqual([
        { name: "projects", input: "jira-a", profileId: "" },
        { name: "get", input: { workspaceId: "jira-ws", connectionId: "jira-a" }, profileId: "" },
        { name: "set", input: { workspaceId: "jira-ws", connectionId: "jira-a", projectKeys: [] }, profileId: "" },
      ]);
    } finally {
      await server.close();
    }
  });

  test("POST /api/azure/audit-log/query (sync, no validateIpc) returns 200 with the runtime's return value", async () => {
    const port = await getFreePort();
    const auth = "test-token-audit-query";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      queryAzureAuditLog: (body: unknown) => unknown;
    };
    let receivedBody: unknown;
    runtime.queryAzureAuditLog = (body: unknown) => {
      receivedBody = body;
      return { entries: ["a", "b"] };
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/azure/audit-log/query`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({ connectionId: "az1" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ entries: ["a", "b"] });
      expect(receivedBody).toEqual({ connectionId: "az1" });
    } finally {
      await server.close();
    }
  });

  test("POST /api/docker/action with an invalid body (missing containerId) returns 400 with an IPC validation error", async () => {
    const port = await getFreePort();
    const auth = "test-token-docker-action-invalid";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      dockerAction: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.dockerAction = async () => ({ ok: true });
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/docker/action`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({ action: "start" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toMatch(/IPC validation failed/);
    } finally {
      await server.close();
    }
  });

  test("POST /api/docker/action with a valid body returns 200 and forwards the parsed fields", async () => {
    const port = await getFreePort();
    const auth = "test-token-docker-action-ok";
    const calls: unknown[] = [];
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      dockerAction: (...args: unknown[]) => Promise<unknown>;
    };
    runtime.dockerAction = async (...args: unknown[]) => {
      calls.push(args);
      return { ok: true };
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/docker/action`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({ action: "start", containerId: "c1", backendId: "docker" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(calls[0]).toEqual(["start", "c1", "docker", undefined]);
    } finally {
      await server.close();
    }
  });

  test("POST /api/telegram/save-connection returns the unwrapped result.payload, not the wrapping envelope", async () => {
    const port = await getFreePort();
    const auth = "test-token-telegram-save";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      saveTelegramConnection: (connection: unknown) => Promise<unknown>;
    };
    runtime.saveTelegramConnection = async () => ({ ok: true, payload: { marker: "unwrapped" } });
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/telegram/save-connection`, {
        method: "POST",
        headers: { ...headers(auth), "X-Strideterm-Client-Id": "test-client" },
        body: JSON.stringify({ connection: { botToken: "t" } }),
      });
      expect(res.status).toBe(200);
      // The response is result.payload directly — not { ok, payload } — proving
      // the multi-statement table entry (unwrap then return) behaves like the
      // original two-statement if-block.
      expect(await res.json()).toEqual({ marker: "unwrapped" });
    } finally {
      await server.close();
    }
  });

  test("POST /api/ssh/hosts/list (bracket-notation runtime call) returns 200 with the runtime's value", async () => {
    const port = await getFreePort();
    const auth = "test-token-ssh-hosts-list";
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      "ssh:hosts:list": () => Promise<unknown>;
    };
    runtime["ssh:hosts:list"] = async () => [{ id: "host1" }];
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/ssh/hosts/list`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([{ id: "host1" }]);
    } finally {
      await server.close();
    }
  });

  test("POST /api/docker/logs/close validates then returns a static { ok: true } after the void runtime call", async () => {
    const port = await getFreePort();
    const auth = "test-token-docker-logs-close";
    const calls: unknown[] = [];
    const runtime = makeMinimalRuntime(auth, port) as ReturnType<typeof makeMinimalRuntime> & {
      dockerLogsClose: (sessionId: string) => void;
    };
    runtime.dockerLogsClose = (sessionId: string) => {
      calls.push(sessionId);
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/docker/logs/close`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({ sessionId: "s1" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(calls).toEqual(["s1"]);
    } finally {
      await server.close();
    }
  });

  test("POST to an unrecognized /api/ path still 404s (table-miss fallback matches the old if-chain's final else)", async () => {
    const port = await getFreePort();
    const auth = "test-token-404-fallback";
    const runtime = makeMinimalRuntime(auth, port);
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/this-route-does-not-exist`, {
        method: "POST",
        headers: headers(auth),
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe("Not found");
    } finally {
      await server.close();
    }
  });
});

describe("malformed request body handling — must respond, never hang", () => {
  function makeMinimalRuntime(auth: string, port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [{ id: "ws-1", name: "WS1", profileId: "default", panels: [] }],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "ws-1" }],
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
      saveWorkspace: async () => payload,
      activateWorkspaceForRemoteClient: async () => payload,
    };
  }

  const clientHeaders = (auth: string) => ({
    Authorization: `Bearer ${auth}`,
    "Content-Type": "application/json",
    "X-Strideterm-Client-Id": "test-client",
  });

  test("slot-aware route (POST /api/workspace/save) with malformed JSON body returns 400, not a hang", async () => {
    const port = await getFreePort();
    const auth = "test-token-bad-json-slot";
    const runtime = makeMinimalRuntime(auth, port);
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/workspace/save`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: "{not valid json",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  test("remote-client-scoped route (POST /api/remote-client/workspace/activate) with malformed JSON body returns 400, not a hang", async () => {
    const port = await getFreePort();
    const auth = "test-token-bad-json-client";
    const runtime = makeMinimalRuntime(auth, port);
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/remote-client/workspace/activate`, {
        method: "POST",
        headers: clientHeaders(auth),
        body: "{not valid json",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBeTruthy();
    } finally {
      await server.close();
    }
  });
});

describe("sendCoreCatchUp resilience — a rejecting getInitialState() must not crash a WS connection", () => {
  // review-code-quality-2026-07.md finding §2.1 (remote-server.ts:3618,3703 in
  // the review's line numbers): the WS-connect-time catch-up
  // (`await sendCoreCatchUp(...)` with no enclosing try/catch in the
  // handleUpgrade callback) and the state:sync catch-up (`void
  // sendCoreCatchUp(...)`, fire-and-forget) both call runtime.getInitialState(),
  // which can reject (git/docker refreshes). Before the fix that was an
  // unhandled rejection and the client silently never got its catch-up core.
  test("connection-time catch-up: a rejecting getInitialState() is caught inside sendCoreCatchUp, socket stays open", async () => {
    const port = await getFreePort();
    const auth = "test-token-catchup-connect";
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [],
        windowSlots: [],
      },
    };
    const runtime = {
      getPayload: () => payload,
      getInitialState: async () => {
        throw new Error("boom: transient failure");
      },
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      // needsCatchUp is unconditionally true for a socket that doesn't
      // advertise sp=2 (a legacy tab) — connecting one immediately exercises
      // the `await sendCoreCatchUp(ws, wsSessionId)` connection-time path.
      const q = new URLSearchParams({ token: auth, clientId: "catchup-client" });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${q.toString()}`);
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      await new Promise((r) => setTimeout(r, 150));
      // The socket must still be open: a rejection from getInitialState()
      // must be absorbed inside sendCoreCatchUp, never crash/close the
      // connection or escape as an unhandled rejection (which would fail
      // this test file under vitest's unhandled-rejection detection).
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    } finally {
      await server.close();
    }
  });

  test("state:sync catch-up: a rejecting getInitialState() is caught, no unhandled rejection", async () => {
    const port = await getFreePort();
    const auth = "test-token-catchup-sync";
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [],
        windowSlots: [],
      },
    };
    let bootstrapDone = false;
    const runtime = {
      getPayload: () => payload,
      getInitialState: async () => {
        // Let the very first call (the legacy connection-time catch-up)
        // succeed so coreRevision-vs-rev state is established; the
        // state:sync-triggered catch-up below is the one under test.
        if (!bootstrapDone) {
          bootstrapDone = true;
          return payload;
        }
        throw new Error("boom: transient failure");
      },
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    };
    const server = await startRemoteServer({
      runtime: runtime as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      // sp=2 + a bootstrap rev equal to the server's initial coreRevision (0)
      // so the connection-time catch-up is skipped (needsCatchUp=false) and
      // the state:sync path below is the first thing to call getInitialState.
      const q = new URLSearchParams({ token: auth, clientId: "sync-client", profileId: "default", sp: "2", rev: "0" });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${q.toString()}`);
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      await new Promise((r) => setTimeout(r, 80));
      // rev=0 is not < coreRevision (0), so this only exercises the fire-and-forget
      // `void sendCoreCatchUp(...)` branch once coreRevision has moved past what
      // the client reports — simulate that by sending a stale rev.
      ws.send(JSON.stringify({ type: "state:sync", rev: -1 }));
      await new Promise((r) => setTimeout(r, 150));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    } finally {
      await server.close();
    }
  });
});
