import { describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { ClientRequestError } from "./shared/client-request-error.js";
import {
  type WsClient,
  type FramePayload,
  withServer,
  connectWs,
  waitUntil,
  delay,
  terminalFrames,
  framePayload,
} from "../../test/helpers/remote-server-harness.js";

describe("terminal streaming — subscription routing + backpressure", () => {
  const replaysOf = (c: WsClient) =>
    c.messages
      .filter((m) => m.type === "terminal:replay")
      .map((m) => m.payload as FramePayload & { epoch?: string; delta?: boolean; fromSeq?: number });
  const subscribe = (c: WsClient, sessionIds: string[], extra: Record<string, unknown> = {}) =>
    c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds, ...extra }));

  test("delta replay: only for a client that sends `have`, and full on any mismatch", async () => {
    await withServer("tok-delta", async ({ port, runtime }) => {
      runtime._replayStore.append("ws1:a", "one");
      runtime._setReplay("ws1:a", "one", 1);
      const c = connectWs(port, "tok-delta", "delta-aa", "p1");
      await c.opened;
      subscribe(c, ["ws1:a"], { have: [] });
      expect(await waitUntil(() => replaysOf(c).length === 1)).toBe(true);
      const first = replaysOf(c)[0]!;
      expect(first).toEqual({ sessionId: "ws1:a", data: "one", throughSeq: 1, epoch: expect.any(String) });

      runtime._replayStore.append("ws1:a", "two");
      const resubscribe = async (have: unknown, replay?: string[]) => {
        const count = replaysOf(c).length;
        subscribe(c, []);
        subscribe(c, ["ws1:a"], { have, ...(replay ? { replay } : {}) });
        expect(await waitUntil(() => replaysOf(c).length === count + 1)).toBe(true);
        return replaysOf(c).at(-1)!;
      };
      const claim = { sessionId: "ws1:a", epoch: first.epoch, seq: 1 };
      expect(await resubscribe([claim])).toEqual({
        sessionId: "ws1:a",
        data: "two",
        throughSeq: 2,
        epoch: first.epoch,
        delta: true,
        fromSeq: 1,
      });
      for (const have of [
        [{ ...claim, epoch: "other" }],
        [{ ...claim, seq: 3 }],
        [{ ...claim, sessionId: "ws1:b" }],
        [{ ...claim, seq: -1 }],
        "nonsense",
      ]) {
        const full = await resubscribe(have);
        expect(full.delta).toBeUndefined();
        expect(full.data).toBe("onetwo");
      }
      // A forced replay ignores the claim.
      const before = replaysOf(c).length;
      subscribe(c, ["ws1:a"], { have: [claim], replay: ["ws1:a"] });
      expect(await waitUntil(() => replaysOf(c).length === before + 1)).toBe(true);
      expect(replaysOf(c).at(-1)!.delta).toBeUndefined();
      // Without `have` the frame is exactly the old one.
      expect(await resubscribe(undefined)).toEqual({ sessionId: "ws1:a", data: "one", throughSeq: 1 });
      c.ws.close();
    });
  });

  test("delta replay: a claim never reaches a session outside the profile", async () => {
    await withServer("tok-delta-authz", async ({ port, runtime }) => {
      runtime._replayStore.append("ws2:a", "SECRET");
      const { epoch } = runtime._replayStore.update("ws2:a");
      const c = connectWs(port, "tok-delta-authz", "delta-bb", "p1");
      await c.opened;
      subscribe(c, ["ws2:a"], { have: [{ sessionId: "ws2:a", epoch, seq: 0 }] });
      await delay(80);
      expect(replaysOf(c)).toEqual([]);
      c.ws.close();
    });
  });

  test("trp pushes the selected terminal once, and streams it from there", async () => {
    await withServer("tok-push", async ({ port, runtime }) => {
      runtime._selectSlotSession("ws1:a");
      runtime._replayStore.append("ws1:a", "screen");
      const c = connectWs(port, "tok-push", "push-aaaa", "p1", undefined, { params: { trp: "1" } });
      expect(await waitUntil(() => replaysOf(c).length === 1)).toBe(true);
      expect(replaysOf(c)[0]).toMatchObject({ sessionId: "ws1:a", data: "screen", epoch: expect.any(String) });
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "live", seq: 2 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "live"))).toBe(true);
      subscribe(c, ["ws1:a"], { have: [] });
      await delay(60);
      expect(replaysOf(c)).toHaveLength(1);
      c.ws.close();
    });
  });

  test("trp pushes nothing for a selection that no longer names an accessible panel", async () => {
    await withServer("tok-push-authz", async ({ port, runtime }) => {
      runtime._selectSlotSession("ws1:a");
      runtime._replayStore.append("ws1:a", "SECRET");
      const open = () => connectWs(port, "tok-push-authz", "push-bbbb", "p1", undefined, { params: { trp: "1" } });
      // The client's view is seeded with the selection while it is still valid.
      const first = open();
      expect(await waitUntil(() => replaysOf(first).length === 1)).toBe(true);
      first.ws.close();
      for (const spoil of [
        () => runtime._setWorkspaceProfile("ws1", "p2"),
        () => {
          runtime._setWorkspaceProfile("ws1", "p1");
          runtime._removePanel("ws1", "a");
        },
      ]) {
        spoil();
        const c = open();
        await c.opened;
        await delay(80);
        expect(replaysOf(c)).toEqual([]);
        c.ws.close();
      }
    });
  });

  test("trd holds live frames back until the page has subscribed", async () => {
    await withServer("tok-trd", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-trd", "trd-aaaaa", "p1", undefined, { params: { trd: "1" } });
      const legacy = connectWs(port, "tok-trd", "trd-legacy", "p1");
      await Promise.all([c.opened, legacy.opened]);
      await delay(30);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "early", seq: 1 });
      expect(await waitUntil(() => terminalFrames(legacy).length === 1)).toBe(true);
      expect(terminalFrames(c)).toEqual([]);
      c.ws.close();
      legacy.ws.close();
    });
  });

  test("client:terminal-timing is logged once per socket and breaks nothing", async () => {
    await withServer("tok-timing", async ({ port }) => {
      const c = connectWs(port, "tok-timing", "timing-aa", "p1");
      await c.opened;
      const report = {
        type: "client:terminal-timing",
        reconnect: true,
        delta: true,
        chars: 0,
        pageMs: 1,
        openMs: 2,
        replayMs: 3,
        parsedMs: 4,
      };
      c.ws.send(JSON.stringify(report));
      c.ws.send(JSON.stringify(report));
      c.ws.send(JSON.stringify({ ...report, chars: "x" }));
      await delay(40);
      expect(c.closeCode()).toBeNull();
      c.ws.close();
    });
  });

  test("legacy socket (never subscribes) receives the full terminal broadcast", async () => {
    await withServer("tok-legacy", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-legacy", "legacy-a");
      await c.opened;
      await delay(30);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "hello", seq: 1 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "hello"))).toBe(true);
      c.ws.close();
    });
  });

  test("empty subscription (filtered) receives no terminal frames", async () => {
    await withServer("tok-empty", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-empty", "empty-aa");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [] }));
      await delay(50);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "hidden", seq: 1 });
      await delay(80);
      expect(terminalFrames(c)).toHaveLength(0);
      c.ws.close();
    });
  });

  test("private SSH terminal, state, and authentication events never reach remote clients", async () => {
    await withServer("tok-ssh-test", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-ssh-test", "ssh-test-remote");
      await c.opened;
      const marker = "private-test-marker-89df0";
      const privateIds = [
        "ssh-test:private",
        "ssh-transfer:private",
        "ssh-transfer:private:verify",
        "ssh-tmux:private",
      ];
      for (const sessionId of privateIds) {
        runtime._emit("terminal:data", { sessionId, data: marker, seq: 1 });
        runtime._emit("terminal:exit", { sessionId, exitCode: 0 });
        runtime._emit("ssh:auth-prompt", { sessionId, prompt: marker });
        runtime._emit("ssh:auth-prompt-cancel", { sessionId });
        runtime._emit("ssh:host-key-change", { sessionId, fingerprint: marker });
        runtime._emit("ssh:connection-state", { sessionId, status: "connected" });
      }
      runtime._emit("ssh:key-transfer:state", {
        operationId: "ssh-transfer:private",
        hostId: "h1",
        keyId: "k1",
        status: "uploading",
      });
      await delay(100);
      expect(c.messages.some((message) => privateIds.some((id) => JSON.stringify(message).includes(id)))).toBe(false);
      expect(c.messages.some((message) => JSON.stringify(message).includes(marker))).toBe(false);
      c.ws.close();
    });
  });

  test("remote clients cannot operate key transfers or access private SSH sessions", async () => {
    await withServer("tok-ssh-transfer-private", async ({ port, runtime }) => {
      const transferId = "ssh-transfer:private-http-ws";
      const verifyId = `${transferId}:verify`;
      const c = connectWs(port, "tok-ssh-transfer-private", "transfer-private-remote");
      await c.opened;
      const writes = vi.spyOn(runtime, "writeToSession");
      const resizes = vi.spyOn(runtime, "resizeSession");
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [transferId, verifyId] }));
      c.ws.send(JSON.stringify({ type: "terminal:input", sessionId: transferId, data: "secret\r" }));
      c.ws.send(JSON.stringify({ type: "terminal:resize", sessionId: verifyId, cols: 100, rows: 35 }));
      runtime._emit("terminal:data", { sessionId: transferId, data: "private-output", seq: 1 });
      runtime._emit("terminal:data", { sessionId: verifyId, data: "private-verify-output", seq: 2 });
      await delay(100);
      expect(writes).not.toHaveBeenCalled();
      expect(resizes).not.toHaveBeenCalled();
      expect(c.messages.some((message) => JSON.stringify(message).includes("private-output"))).toBe(false);

      for (const sessionId of [transferId, verifyId, "ssh-tmux:private-http-ws"]) {
        const replay = await fetch(`http://127.0.0.1:${port}/api/terminal/replay`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok-ssh-transfer-private" },
          body: JSON.stringify({ sessionId }),
        });
        expect(replay.status).not.toBe(200);
        const answer = await fetch(`http://127.0.0.1:${port}/api/ssh/auth/answer`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok-ssh-transfer-private" },
          body: JSON.stringify({ sessionId, promptId: "p1", answers: ["never-forward"] }),
        });
        expect(answer.status).not.toBe(200);
        const trust = await fetch(`http://127.0.0.1:${port}/api/ssh/host-key/accept`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok-ssh-transfer-private" },
          body: JSON.stringify({ sessionId, promptId: "p2", mode: "permanent" }),
        });
        expect(trust.status).not.toBe(200);
      }
      for (const [path, body] of [
        ["/api/ssh/keys/transfer/start", { profileId: "default", hostId: "h1", keyId: "k1" }],
        ["/api/ssh/keys/transfer/stop", { operationId: transferId }],
        ["/api/ssh/known-hosts/import", { action: "preview" }],
        ["/api/ssh/hosts/update", { id: "h1", patch: { advanced: { requireHybridKex: false } } }],
      ] as const) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer tok-ssh-transfer-private" },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(403);
      }
      const cancelTmux = await fetch(`http://127.0.0.1:${port}/api/ssh/tmux/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-ssh-transfer-private" },
        body: JSON.stringify({ requestId: "desktop-request" }),
      });
      expect(cancelTmux.status).toBe(404);
      c.ws.close();
    });
  });

  test("an SFTP connection's prompts reach only the remote client that owns it, and only it may answer", async () => {
    await withServer("tok-sftp-prompt", async ({ port, runtime }) => {
      const baseUrl = `http://127.0.0.1:${port}`;
      const bootstrapBrowser = async () => {
        const response = await fetch(`${baseUrl}/?token=tok-sftp-prompt&profileId=p1`, { redirect: "manual" });
        return (response.headers.get("set-cookie") || "").split(";")[0]!;
      };
      const ownerCookie = await bootstrapBrowser();
      const otherCookie = await bootstrapBrowser();
      const ownerSessionId = ownerCookie.split("=")[1]!;
      const owners = new Map<string, string>();
      const answered = {
        answer: vi.fn(async () => ({ ok: true })),
        cancel: vi.fn(async () => ({ ok: true })),
        accept: vi.fn(async () => ({ ok: true })),
        reject: vi.fn(async () => ({ ok: true })),
      };
      Object.assign(runtime, {
        sshFileSessionOwner: (id: unknown) => (typeof id === "string" ? owners.get(id) : undefined),
        "ssh:auth:answer": answered.answer,
        "ssh:auth:cancel": answered.cancel,
        "ssh:host-key:accept": answered.accept,
        "ssh:host-key:reject": answered.reject,
      });
      const remoteOwned = "ssh-file:remote-owned";
      const desktopOwned = "ssh-file:desktop-owned";
      owners.set(remoteOwned, `remote:${ownerSessionId}`);
      owners.set(desktopOwned, "win-1");

      const open = (cookie: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
        const messages: { type: string; payload?: unknown }[] = [];
        ws.on("message", (raw: Buffer) => messages.push(JSON.parse(raw.toString())));
        return { ws, messages, opened: new Promise<void>((resolve) => ws.once("open", () => resolve())) };
      };
      const ownerWs = open(ownerCookie);
      const otherWs = open(otherCookie);
      await Promise.all([ownerWs.opened, otherWs.opened]);

      runtime._emit("ssh:auth-prompt", { sessionId: remoteOwned, promptId: "p1", prompt: "remote-owned-marker" });
      runtime._emit("ssh:host-key-change", { sessionId: remoteOwned, promptId: "p2", fingerprint: "remote-owned-fp" });
      runtime._emit("ssh:auth-prompt-cancel", { sessionId: remoteOwned, promptId: "p1" });
      runtime._emit("ssh:auth-prompt", { sessionId: desktopOwned, promptId: "p3", prompt: "desktop-owned-marker" });
      runtime._emit("ssh:host-key-change", { sessionId: desktopOwned, promptId: "p4", fingerprint: "desktop-fp" });
      expect(
        await waitUntil(() => ownerWs.messages.filter((m) => JSON.stringify(m).includes(remoteOwned)).length === 3),
      ).toBe(true);
      await delay(60);
      expect(otherWs.messages.some((m) => JSON.stringify(m).includes(remoteOwned))).toBe(false);
      for (const client of [ownerWs, otherWs]) {
        expect(client.messages.some((m) => JSON.stringify(m).includes(desktopOwned))).toBe(false);
      }

      const post = (path: string, cookie: string, sessionId: string) =>
        fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ sessionId, promptId: "p1", answers: ["pw"], mode: "once" }),
        });
      const routes = [
        "/api/ssh/auth/answer",
        "/api/ssh/auth/cancel",
        "/api/ssh/host-key/accept",
        "/api/ssh/host-key/reject",
      ];
      for (const path of routes) {
        expect((await post(path, otherCookie, remoteOwned)).status).not.toBe(200);
        expect((await post(path, ownerCookie, desktopOwned)).status).not.toBe(200);
        expect((await post(path, ownerCookie, "ssh-file:gone")).status).not.toBe(200);
      }
      for (const fn of Object.values(answered)) expect(fn).not.toHaveBeenCalled();
      for (const path of routes) expect((await post(path, ownerCookie, remoteOwned)).status).toBe(200);
      for (const fn of Object.values(answered)) expect(fn).toHaveBeenCalledTimes(1);

      ownerWs.ws.close();
      otherWs.ws.close();
    });
  });

  test("review setup replay and PTY control require the exact authenticated browser session", async () => {
    await withServer("tok-review-setup", async ({ port, runtime }) => {
      const sessionId = "review-agent-setup-123e4567-e89b-12d3-a456-426614174000:agent";
      const owners = new Map<string, string>();
      const profiles = new Map<string, string>();
      const stopCalls: Array<{ payload: unknown; owner: string }> = [];
      const reviewWrite = vi.fn();
      const reviewSubmit = vi.fn();
      const reviewResize = vi.fn();
      Object.assign(runtime, {
        isReviewAgentPreparationSessionId: (id: unknown) =>
          typeof id === "string" && id.startsWith("review-agent-setup-") && id.endsWith(":agent"),
        reviewAgentPreparationSessionOwner: (id: string) => owners.get(id),
        reviewAgentPreparationSessionProfile: (id: string) => profiles.get(id),
        getTerminalReplay: (id: string) => ({ sessionId: id, data: "TRUST-PROMPT", throughSeq: 4 }),
        reviewAgentPreparationWrite: reviewWrite,
        reviewAgentPreparationSubmit: reviewSubmit,
        reviewAgentPreparationResize: reviewResize,
        stopReviewAgentPreparation: async (payload: unknown, owner: string) => {
          stopCalls.push({ payload, owner });
          if (owners.get(sessionId) !== owner)
            throw new ClientRequestError("Review setup belongs to another client.", 403);
          owners.delete(sessionId);
          profiles.delete(sessionId);
          return { ok: true };
        },
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      const bootstrapBrowser = async () => {
        const response = await fetch(`${baseUrl}/?token=tok-review-setup&profileId=p1`, { redirect: "manual" });
        const cookie = (response.headers.get("set-cookie") || "").split(";")[0]!;
        expect(cookie).toContain("strideterm_session=");
        return cookie;
      };
      const ownerCookie = await bootstrapBrowser();
      const otherCookie = await bootstrapBrowser();
      const ownerSessionId = ownerCookie.split("=")[1]!;
      owners.set(sessionId, `remote:${ownerSessionId}`);
      profiles.set(sessionId, "p1");

      const replay = (cookie: string, extraHeaders: Record<string, string> = {}) =>
        fetch(`${baseUrl}/api/terminal/replay`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie, ...extraHeaders },
          body: JSON.stringify({ sessionId }),
        });
      expect((await replay(ownerCookie)).status).toBe(200);
      expect((await replay(otherCookie, { "X-Strideterm-Client-Id": ownerSessionId })).status).toBe(403);
      expect((await replay(ownerCookie, { "X-Strideterm-Client-Id": "attacker-client-123" })).status).toBe(200);

      const ownerWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: ownerCookie } });
      const otherWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: otherCookie } });
      const ownerMessages: { type: string; payload?: unknown }[] = [];
      const otherMessages: { type: string; payload?: unknown }[] = [];
      ownerWs.on("message", (raw: Buffer) => ownerMessages.push(JSON.parse(raw.toString())));
      otherWs.on("message", (raw: Buffer) => otherMessages.push(JSON.parse(raw.toString())));
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          ownerWs.once("open", resolve);
          ownerWs.once("error", reject);
        }),
        new Promise<void>((resolve, reject) => {
          otherWs.once("open", resolve);
          otherWs.once("error", reject);
        }),
      ]);
      ownerWs.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [sessionId] }));
      otherWs.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [sessionId] }));
      expect(await waitUntil(() => ownerMessages.some((message) => message.type === "terminal:replay"))).toBe(true);
      await delay(40);
      expect(otherMessages.some((message) => message.type === "terminal:replay")).toBe(false);

      ownerWs.send(JSON.stringify({ type: "terminal:input", sessionId, data: "accept\r" }));
      ownerWs.send(JSON.stringify({ type: "terminal:submit", sessionId, text: "accept" }));
      ownerWs.send(JSON.stringify({ type: "terminal:resize", sessionId, cols: 100, rows: 32 }));
      otherWs.send(JSON.stringify({ type: "terminal:input", sessionId, data: "spoof\r" }));
      otherWs.send(JSON.stringify({ type: "terminal:submit", sessionId, text: "spoof" }));
      otherWs.send(JSON.stringify({ type: "terminal:resize", sessionId, cols: 120, rows: 40 }));
      expect(await waitUntil(() => reviewWrite.mock.calls.length === 1)).toBe(true);
      expect(reviewSubmit.mock.calls).toEqual([[sessionId, "accept", `remote:${ownerSessionId}`]]);
      expect(reviewResize.mock.calls).toEqual([[sessionId, 100, 32, `remote:${ownerSessionId}`]]);
      runtime._emit("terminal:data", { sessionId, data: "OWNER-ONLY", seq: 5 });
      expect(
        await waitUntil(() => ownerMessages.some((message) => JSON.stringify(message).includes("OWNER-ONLY"))),
      ).toBe(true);
      await delay(40);
      expect(JSON.stringify(otherMessages)).not.toContain("OWNER-ONLY");

      const stop = (cookie: string) =>
        fetch(`${baseUrl}/api/review/agent-prepare/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ sessionId }),
        });
      expect((await stop(otherCookie)).status).toBe(403);
      expect((await stop(ownerCookie)).status).toBe(200);
      expect(stopCalls.at(-1)).toEqual({ payload: { sessionId }, owner: `remote:${ownerSessionId}` });
      ownerWs.close();
      otherWs.close();
    });
  });

  test("unowned review-setup prefixes and unbound legacy sockets cannot read or write", async () => {
    await withServer("tok-review-setup-unowned", async ({ port, runtime }) => {
      const arbitraryId = "review-agent-setup-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:agent";
      const reviewWrite = vi.fn();
      Object.assign(runtime, {
        isReviewAgentPreparationSessionId: (id: unknown) =>
          typeof id === "string" && id.startsWith("review-agent-setup-") && id.endsWith(":agent"),
        reviewAgentPreparationSessionOwner: () => undefined,
        reviewAgentPreparationSessionProfile: () => undefined,
        getTerminalReplay: () => ({ data: "MUST-NOT-LEAK", throughSeq: 1 }),
        reviewAgentPreparationWrite: reviewWrite,
      });
      const legacy = new WebSocket(`ws://127.0.0.1:${port}/ws?token=tok-review-setup-unowned`);
      const messages: { type: string; payload?: unknown }[] = [];
      legacy.on("message", (raw: Buffer) => messages.push(JSON.parse(raw.toString())));
      await new Promise<void>((resolve, reject) => {
        legacy.once("open", resolve);
        legacy.once("error", reject);
      });
      legacy.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [arbitraryId] }));
      legacy.send(JSON.stringify({ type: "terminal:input", sessionId: arbitraryId, data: "NO" }));
      runtime._emit("terminal:data", { sessionId: arbitraryId, data: "MUST-NOT-LEAK", seq: 2 });
      await delay(80);
      expect(messages.some((message) => JSON.stringify(message).includes("MUST-NOT-LEAK"))).toBe(false);
      expect(reviewWrite).not.toHaveBeenCalled();
      const replay = await fetch(`http://127.0.0.1:${port}/api/terminal/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-review-setup-unowned" },
        body: JSON.stringify({ sessionId: arbitraryId }),
      });
      expect(replay.status).toBe(403);
      legacy.close();
    });
  });

  test("filtered socket receives only its subscribed sessions", async () => {
    await withServer("tok-filter", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-filter", "filter-a");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(50);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "mine", seq: 1 });
      runtime._emit("terminal:data", { sessionId: "ws1:b", data: "notmine", seq: 1 });
      await delay(80);
      const datas = terminalFrames(c).map((m) => framePayload(m).data);
      expect(datas).toContain("mine");
      expect(datas).not.toContain("notmine");
      c.ws.close();
    });
  });

  test("two filtered sockets each receive only their own session", async () => {
    await withServer("tok-two", async ({ port, runtime }) => {
      const a = connectWs(port, "tok-two", "two-aaaa");
      const b = connectWs(port, "tok-two", "two-bbbb");
      await Promise.all([a.opened, b.opened]);
      a.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      b.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:b"] }));
      await delay(60);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "for-a", seq: 1 });
      runtime._emit("terminal:data", { sessionId: "ws1:b", data: "for-b", seq: 1 });
      await delay(80);
      // Only live data frames here — a fresh subscribe also delivers a (here
      // empty) terminal:replay, which is exercised separately.
      const liveData = (c: WsClient) =>
        c.messages.filter((m) => m.type === "terminal:data").map((m) => framePayload(m).data);
      expect(liveData(a)).toEqual(["for-a"]);
      expect(liveData(b)).toEqual(["for-b"]);
      a.ws.close();
      b.ws.close();
    });
  });

  test("replay is delivered before the live frame that follows a subscribe", async () => {
    await withServer("tok-replay", async ({ port, runtime }) => {
      runtime._setReplay("ws1:a", "REPLAYED", 5);
      const c = connectWs(port, "tok-replay", "replay-a");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      // Wait until the replay frame has actually arrived, THEN emit a live frame.
      expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"))).toBe(true);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "LIVE", seq: 6 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => m.type === "terminal:data"))).toBe(true);
      const frames = terminalFrames(c);
      const replayIdx = frames.findIndex((m) => m.type === "terminal:replay");
      const liveIdx = frames.findIndex((m) => m.type === "terminal:data");
      expect(replayIdx).toBeGreaterThanOrEqual(0);
      expect(liveIdx).toBeGreaterThan(replayIdx);
      expect(framePayload(frames[replayIdx]).data).toBe("REPLAYED");
      expect(framePayload(frames[replayIdx]).throughSeq).toBe(5);
      c.ws.close();
    });
  });

  test.each([
    ["full", {}],
    ["opted-in", { have: [] }],
  ])("a live frame racing the critical section still lands after the %s replay", async (_name, extra) => {
    // Guards the load-bearing invariant: NO `await` between snapshotting replay
    // and adding the session to the live set. The moment the server snapshots
    // ws1:a we schedule a live frame as a microtask. In correct (synchronous)
    // code the handler finishes adding ws1:a to the live set before that
    // microtask runs, so the frame is routed and lands after the replay. If a
    // future `await` slips between snapshot and set-add, the microtask fires
    // while ws1:a is NOT yet subscribed → the live frame is dropped → a gap the
    // seq guard can't heal → this test fails.
    await withServer("tok-order2", async ({ port, runtime }) => {
      runtime._setReplay("ws1:a", "REPLAYED", 5);
      runtime._replayStore.append("ws1:a", "REPLAYED");
      runtime._onSnapshot((sessionId) => {
        if (sessionId === "ws1:a") {
          queueMicrotask(() => runtime._emit("terminal:data", { sessionId: "ws1:a", data: "RACED", seq: 6 }));
        }
      });
      const c = connectWs(port, "tok-order2", "order2-a", "p1");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"], ...extra }));
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "RACED"))).toBe(true);
      const frames = terminalFrames(c);
      const replayIdx = frames.findIndex((m) => m.type === "terminal:replay");
      const liveIdx = frames.findIndex((m) => framePayload(m).data === "RACED");
      expect(replayIdx).toBeGreaterThanOrEqual(0);
      expect(liveIdx).toBeGreaterThan(replayIdx);
      c.ws.close();
    });
  });

  test("repeating the same subscription does not re-send replay", async () => {
    await withServer("tok-idem", async ({ port, runtime }) => {
      runtime._setReplay("ws1:a", "ONCE", 1);
      const c = connectWs(port, "tok-idem", "idem-aaa");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.filter((m) => m.type === "terminal:replay").length === 1)).toBe(true);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(80);
      expect(c.messages.filter((m) => m.type === "terminal:replay")).toHaveLength(1);
      c.ws.close();
    });
  });

  test("unsubscribing (subscribe to []) stops delivery immediately", async () => {
    await withServer("tok-unsub", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-unsub", "unsub-aa");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(50);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [] }));
      await delay(50);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "after-unsub", seq: 2 });
      await delay(80);
      expect(terminalFrames(c).some((m) => framePayload(m).data === "after-unsub")).toBe(false);
      c.ws.close();
    });
  });

  test("a stale id is refused on its own: the rest of the subscription replays and streams", async () => {
    // One panel removed while the client's set was in flight used to reject the WHOLE set, so every
    // other visible terminal of that client got no replay and no frames — and a phone whose readiness
    // waits for that replay sat on "connecting" until its deadline rebuilt the session.
    await withServer("tok-stale", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-stale", "stale-aa", "p1");
      await c.opened;
      runtime._setReplay("ws1:a", "STILL-HERE", 4);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:gone"] }));
      expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"))).toBe(true);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "LIVE-A", seq: 5 });
      runtime._emit("terminal:data", { sessionId: "ws1:gone", data: "GHOST", seq: 1 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "LIVE-A"))).toBe(true);
      await delay(50);
      const replays = c.messages.filter((m) => m.type === "terminal:replay").map((m) => framePayload(m));
      expect(replays).toEqual([{ sessionId: "ws1:a", data: "STILL-HERE", throughSeq: 4 }]);
      expect(terminalFrames(c).some((m) => framePayload(m).data === "GHOST")).toBe(false);
      c.ws.close();
    });
  });

  test("an id outside the caller's profile is refused on its own and leaks nothing", async () => {
    await withServer("tok-mixed", async ({ port, runtime }) => {
      // Bound to p1; ws2 belongs to p2.
      const c = connectWs(port, "tok-mixed", "mixed-aa", "p1");
      await c.opened;
      runtime._setReplay("ws1:a", "MINE", 2);
      runtime._setReplay("ws2:a", "SECRET", 1);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws2:a", "ws1:a"] }));
      expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"))).toBe(true);
      runtime._emit("terminal:data", { sessionId: "ws2:a", data: "SECRET-LIVE", seq: 2 });
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "MINE-LIVE", seq: 3 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "MINE-LIVE"))).toBe(true);
      await delay(50);
      expect(JSON.stringify(c.messages)).not.toContain("SECRET");
      expect(c.messages.filter((m) => m.type === "terminal:replay").map((m) => framePayload(m).sessionId)).toEqual([
        "ws1:a",
      ]);
      c.ws.close();
    });
  });

  test("an explicit replay request re-sends the snapshot of an id the socket already streams", async () => {
    // The renderer asks for this when it lost its proof of having parsed the replay while the socket
    // stayed up (src/remote-terminal-readiness.test.ts holds the transport to sending exactly this
    // message). Without it an already-subscribed id is never replayed again on that socket.
    await withServer("tok-rereplay", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-rereplay", "rereplay", "p1");
      await c.opened;
      runtime._setReplay("ws1:a", "FIRST", 1);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.filter((m) => m.type === "terminal:replay").length === 1)).toBe(true);

      runtime._setReplay("ws1:a", "AGAIN", 9);
      // A replay for an id the same message does not subscribe is ignored.
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"], replay: ["ws1:b"] }));
      await delay(60);
      expect(c.messages.filter((m) => m.type === "terminal:replay")).toHaveLength(1);

      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"], replay: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.filter((m) => m.type === "terminal:replay").length === 2)).toBe(true);
      const replays = c.messages.filter((m) => m.type === "terminal:replay");
      expect(framePayload(replays[1])).toEqual({ sessionId: "ws1:a", data: "AGAIN", throughSeq: 9 });
      // And the session keeps streaming: the routing set did not move.
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "AFTER", seq: 10 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "AFTER"))).toBe(true);
      c.ws.close();
    });
  });

  test("SSH fingerprints and prompts only go to viewers of the matching profile", async () => {
    await withServer("tok-ssh-profiles", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-ssh-profiles", "ssh-profiles");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"))).toBe(true);
      for (const sessionId of ["ws2:a", "ws1:a"]) {
        runtime._emit("ssh:host-key-change", { sessionId, fingerprint: "key" });
        runtime._emit("ssh:connection-state", { sessionId, status: "connected", security: { mode: "ssh2" } });
      }
      const events = () =>
        c.messages.filter((m) => m.type === "ssh:connection-state" || m.type === "ssh:host-key-change");
      expect(await waitUntil(() => events().length >= 2)).toBe(true);
      expect(events().map((m) => framePayload(m).sessionId)).toEqual(["ws1:a", "ws1:a"]);
      c.ws.close();
    });
  });

  test("subscribing to a profile-inaccessible session is refused", async () => {
    await withServer("tok-authz", async ({ port, runtime }) => {
      // Token client with no profileId → bound to the first open desktop profile (p1).
      const c = connectWs(port, "tok-authz", "authz-aa");
      await c.opened;
      // ws2 belongs to p2 → inaccessible, and the only id asked for: the
      // socket stays filtered with an empty set, so no replay and no live frames.
      runtime._setReplay("ws2:a", "SECRET", 1);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws2:a"] }));
      await delay(80);
      expect(c.messages.some((m) => m.type === "terminal:replay")).toBe(false);
      runtime._emit("terminal:data", { sessionId: "ws2:a", data: "SECRET-LIVE", seq: 2 });
      await delay(80);
      expect(terminalFrames(c)).toHaveLength(0);
      c.ws.close();
    });
  });

  test("a removed panel is pruned from an active subscription and needs a fresh replay on recreate", async () => {
    // Review F2: on panel removal the runtime emits terminal:removed. The server
    // must (a) drop the id from any socket already subscribed so live frames stop
    // even though the workspace — and thus the client's profile access — is
    // unchanged, (b) reject a resubscribe to the now-missing panel, and (c) treat
    // a recreated same-id panel as fresh, replaying again instead of skipping it
    // because the id "was already subscribed". Emitting state:updated {} is NOT
    // used to force the drop here: that only worked in the old test because
    // composePayload({}) corrupted the client's profile, masking the real cause.
    await withServer("tok-nopanel", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-nopanel", "nopanel1", "p1");
      await c.opened;
      // Baseline: the panel exists → subscribe replays and the id is live.
      runtime._setReplay("ws1:a", "STILL-HERE", 1);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.some((m) => m.type === "terminal:replay"))).toBe(true);

      // Remove the panel exactly as production does: state loses the panel and the
      // runtime emits terminal:removed. ws1 stays in p1, so profile access is
      // untouched — the ONLY reason a later frame drops is the routing prune.
      runtime._removePanel("ws1", "a");
      runtime._emit("terminal:removed", { sessionId: "ws1:a" });
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "GHOST-LIVE", seq: 2 });

      // Re-requesting the removed id is refused → no new replay.
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(80);
      expect(c.messages.filter((m) => m.type === "terminal:replay")).toHaveLength(1); // only the baseline
      expect(terminalFrames(c).some((m) => framePayload(m).data === "GHOST-LIVE")).toBe(false);

      // Recreate the same panel id → a fresh subscribe must replay again. If the
      // id had lingered in the live set, this subscribe would skip replay.
      runtime._addPanel("ws1", "a");
      runtime._setReplay("ws1:a", "REBORN", 5);
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      expect(await waitUntil(() => c.messages.filter((m) => m.type === "terminal:replay").length === 2)).toBe(true);
      const replays = c.messages.filter((m) => m.type === "terminal:replay");
      expect(framePayload(replays[1]).data).toBe("REBORN");
      c.ws.close();
    });
  });

  test("terminal:removed prune notifies the subscribed socket only (finding 4)", async () => {
    // The server must tell a client that its id was pruned from the live routing
    // set. Otherwise a debounced remove+recreate of the SAME id leaves the
    // client's own subscription memory unchanged and it never re-subscribes — the
    // recreated pane's stream freezes. Only sockets that actually had the id are
    // notified; a socket that never subscribed hears nothing.
    await withServer("tok-rm-notify", async ({ port, runtime }) => {
      const subbed = connectWs(port, "tok-rm-notify", "rmn-sub1", "p1");
      const other = connectWs(port, "tok-rm-notify", "rmn-oth1", "p1");
      await subbed.opened;
      await other.opened;

      // Only `subbed` subscribes to ws1:a; `other` is filtered with an empty set.
      runtime._setReplay("ws1:a", "HELLO", 1);
      subbed.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      other.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [] }));
      await delay(50);

      // Remove the panel exactly as production does.
      runtime._removePanel("ws1", "a");
      runtime._emit("terminal:removed", { sessionId: "ws1:a" });

      expect(
        await waitUntil(() =>
          subbed.messages.some((m) => m.type === "terminal:removed" && framePayload(m).sessionId === "ws1:a"),
        ),
      ).toBe(true);
      await delay(50);
      // The socket that never subscribed to ws1:a is not spammed with the notice.
      expect(other.messages.some((m) => m.type === "terminal:removed")).toBe(false);
      subbed.ws.close();
      other.ws.close();
    });
  });

  test("a subscribe over the id cap is rejected as a whole (never a truncated subset)", async () => {
    await withServer("tok-cap", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-cap", "cap-aaaa", "p1");
      await c.opened;
      runtime._setReplay("ws1:a", "CAPPED", 1);
      const overCap = Array.from({ length: 65 }, (_, i) => `ws1:p${i}`);
      overCap[0] = "ws1:a"; // include a valid id — must STILL be rejected wholesale
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: overCap }));
      await delay(80);
      // Rejected before the replay loop → no replay for the valid id either.
      expect(c.messages.some((m) => m.type === "terminal:replay")).toBe(false);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "AFTER-CAP", seq: 2 });
      await delay(80);
      expect(terminalFrames(c)).toHaveLength(0);
      c.ws.close();
    });
  });

  test("a large one-shot non-terminal frame no longer trips a filtered socket (2.4.11 regression fix)", async () => {
    // The 2.4.11 loop was caused by treating one large frame as proof of
    // congestion: a >2 MiB frame on an otherwise-idle socket tripped a 1013.
    // The bound is now the memory ceiling on the EXISTING backlog plus a
    // time-based stall detector — a one-shot large frame on a draining socket
    // must pass. A single >2 MiB non-terminal message must NOT close the socket.
    await withServer("tok-nonterm", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-nonterm", "nonterm1", "p1");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(50); // socket is now filtered
      runtime._emit("ssh:state", { blob: "x".repeat(2_300_000) }); // >2 MiB, non-terminal
      await delay(120);
      expect(c.closeCode()).toBeNull();
      c.ws.close();
    });
  });

  test("a session that leaves the client's profile stops streaming without a resubscribe", async () => {
    // Review F2: routeTerminalFrame re-validates profile access per frame. When a
    // client's active profile no longer contains a subscribed session, that
    // session must stop immediately even if the renderer's resubscribe is
    // delayed, lost, or rejected — the old subscription is dropped in place.
    await withServer("tok-pswitch", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-pswitch", "pswitch1", "p1");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(50);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "before-switch", seq: 1 });
      expect(await waitUntil(() => terminalFrames(c).some((m) => framePayload(m).data === "before-switch"))).toBe(true);
      // ws1 is reassigned to p2 (the client stays p1) and state broadcasts, which
      // refreshes the per-frame authz cache. ws1:a is now cross-profile.
      runtime._setWorkspaceProfile("ws1", "p2");
      runtime._emit("state:updated", {});
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: "after-switch", seq: 2 });
      await delay(80);
      expect(terminalFrames(c).some((m) => framePayload(m).data === "after-switch")).toBe(false);
      c.ws.close();
    });
  });

  test("a single frame larger than the old watermark is delivered, not dropped", async () => {
    // The mirror of the regression fix: a live frame far larger than the old
    // 2 MiB bound, on an empty/draining socket, must be delivered rather than
    // trigger a 1013. Delivery + no close is the whole point.
    await withServer("tok-bp", async ({ port, runtime }) => {
      const c = connectWs(port, "tok-bp", "bp-aaaaa", "p1");
      await c.opened;
      c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
      await delay(50);
      const huge = "x".repeat(2_300_000);
      runtime._emit("terminal:data", { sessionId: "ws1:a", data: huge, seq: 1 });
      expect(
        await waitUntil(() =>
          terminalFrames(c).some((m) => m.type === "terminal:data" && framePayload(m).data?.length === huge.length),
        ),
      ).toBe(true);
      expect(c.closeCode()).toBeNull();
      c.ws.close();
    });
  });

  // The backlog/stall path can't be exercised over real loopback (the kernel
  // absorbs multi-MB queues, so bufferedAmount never reflects a real backlog),
  // so these two feed an injected buffered-amount reader that reports a
  // persistent 10 MiB backlog. That is above the 2 MiB stall watermark and below
  // the 48 MiB hard ceiling, so only the TIME-BASED stall detector fires — which
  // is exactly the machinery under test (close→terminate handshake + cleanup).
  const STALL_BACKLOG = () => 10 * 1024 * 1024;

  test(
    "a stuck close handshake is force-closed by the terminate() fallback",
    { retry: 2, timeout: 20_000 },
    async () => {
      // The stall sweep marks a non-draining socket congested: a 1013 close plus an
      // armed terminate() timer. If the client never completes the closing
      // handshake (dead/wedged socket), the fallback must forcibly drop it rather
      // than leak it forever. Tiny injected graces so it doesn't wait the real 5s.
      await withServer(
        "tok-term",
        async ({ port, server }) => {
          const c = connectWs(port, "tok-term", "term-aaa", "p1");
          await c.opened;
          c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
          await delay(50); // socket is now filtered
          // Pause the client's raw socket so it never reads the server's 1013 close
          // frame and never replies → the graceful handshake can NEVER complete, so
          // the routing entry can only be released by the terminate() fallback.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (c.ws as any)._socket.pause();
          // The injected backlog + stall grace trip congestion from the sweep.
          // Generous timeouts: the stall sweep is a setInterval that can be starved
          // under parallel-test CPU load, so don't race it on a tight budget.
          expect(await waitUntil(() => server._debugRouting?.()?.[0]?.congested === true, 6000)).toBe(true);
          expect(server._debugRouting?.()).toEqual([{ congested: true, hasCloseTimer: true }]);
          // The socket is dropped ONLY because terminate() fired after the grace —
          // the paused client rules out a graceful close as the cause.
          expect(await waitUntil(() => (server._debugRouting?.() ?? []).length === 0, 6000)).toBe(true);
        },
        {
          congestionCloseGraceMs: 120,
          socketStallGraceMs: 40,
          socketStallSweepMs: 20,
          socketBufferedAmount: STALL_BACKLOG,
        },
      );
    },
  );

  // TODO(de-flake): quarantined. The interval stall-sweep gets starved for
  // >15s under heavy parallel-test CPU load on CI — flaked on both macOS and
  // Ubuntu across all retries even with generous timeouts — so this integration
  // timing test is unstable in CI. The underlying logic is covered by the pure
  // unit tests; re-enable once the sweep is made deterministic (or this file
  // runs isolated from the rest of the backend suite).
  test.skip(
    "a completed close clears the terminate timer and routing/congestion state",
    { retry: 2, timeout: 40_000 },
    async () => {
      // The ws 'close' handler must clearTimeout(closeTimer) and drop the socket
      // from socketRouting, so a disconnected client leaks neither the pending
      // terminate timer nor its subscription/congestion state. A tiny grace lets
      // the test outlast it and prove the timer never fired.
      await withServer(
        "tok-clean",
        async ({ port, server }) => {
          const c = connectWs(port, "tok-clean", "clean-aa", "p1");
          await c.opened;
          c.ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: ["ws1:a"] }));
          await delay(50);
          // Stall sweep trips congestion (injected persistent backlog). Generous
          // timeout — the sweep interval can be starved for several seconds under
          // parallel-test load on slow CI runners (macOS especially), so give it
          // plenty of wall-clock; this asserts eventual congestion, not latency.
          expect(await waitUntil(() => server._debugRouting?.()?.[0]?.congested === true, 15000)).toBe(true);
          // The client (not paused) acks the 1013 and closes → the server's close
          // handler releases the routing entry (and with it the cleared timer).
          expect(await waitUntil(() => (server._debugRouting?.() ?? []).length === 0, 15000)).toBe(true);
          // The graceful close won the race against the 120 ms grace, so the armed
          // terminate() timer must have been cleared. Wait well past the grace and
          // assert it never fired.
          await delay(200);
          expect(server._debugCongestionTerminates?.()).toBe(0);
        },
        {
          congestionCloseGraceMs: 120,
          socketStallGraceMs: 40,
          socketStallSweepMs: 20,
          socketBufferedAmount: STALL_BACKLOG,
        },
      );
    },
  );
});
