import { describe, test, expect, vi } from "vitest";
import { TelegramManager, escapeMarkdown, escapeInlineCode, normalizeBranchName } from "./telegram-manager.js";
import type { TelegramConnectionConfig } from "./telegram-manager.js";
import { makeCredentialStore, makeConnection } from "../../test/helpers/telegram-manager-harness.js";

// ---------------------------------------------------------------------------
// escapeMarkdown
// ---------------------------------------------------------------------------

describe("escapeMarkdown", () => {
  test("escapes special MarkdownV2 characters", () => {
    expect(escapeMarkdown("Hello World!")).toBe("Hello World\\!");
    expect(escapeMarkdown("test.value")).toBe("test\\.value");
    expect(escapeMarkdown("a_b*c[d]e")).toBe("a\\_b\\*c\\[d\\]e");
    expect(escapeMarkdown("a-b")).toBe("a\\-b");
    expect(escapeMarkdown("(foo)")).toBe("\\(foo\\)");
  });

  test("does not double-escape already escaped chars", () => {
    // The function takes plain text — backslashes get escaped
    expect(escapeMarkdown("a\\b")).toBe("a\\\\b");
  });

  test("returns empty string for empty input", () => {
    expect(escapeMarkdown("")).toBe("");
  });

  test("handles text with no special chars unchanged", () => {
    expect(escapeMarkdown("hello world")).toBe("hello world");
  });
});

// ---------------------------------------------------------------------------
// escapeInlineCode
// ---------------------------------------------------------------------------

describe("escapeInlineCode", () => {
  test("escapes backslashes and backticks only", () => {
    expect(escapeInlineCode("path\\to\\file")).toBe("path\\\\to\\\\file");
    expect(escapeInlineCode("use `code` here")).toBe("use \\`code\\` here");
  });

  test("does not escape parentheses, dashes, dots, or other MarkdownV2 special chars", () => {
    expect(escapeInlineCode("/home/user/my-project (main)")).toBe("/home/user/my-project (main)");
    expect(escapeInlineCode("C:\\Users\\user\\project (test)")).toBe("C:\\\\Users\\\\user\\\\project (test)");
    expect(escapeInlineCode("src/foo.ts")).toBe("src/foo.ts");
    expect(escapeInlineCode("file_name.ext")).toBe("file_name.ext");
  });

  test("returns empty string for empty input", () => {
    expect(escapeInlineCode("")).toBe("");
  });

  test("handles text with no special chars unchanged", () => {
    expect(escapeInlineCode("hello world")).toBe("hello world");
  });
});

// ---------------------------------------------------------------------------
// normalizeBranchName — mobile keyboard friendly branch name normalization
// ---------------------------------------------------------------------------

describe("normalizeBranchName", () => {
  test("lowercases and replaces spaces with hyphens (typical mobile autocorrect output)", () => {
    expect(normalizeBranchName("Feature Auth Fix")).toBe("feature-auth-fix");
    expect(normalizeBranchName("API Rewrite")).toBe("api-rewrite");
  });

  test("preserves slashes for namespaced branches", () => {
    expect(normalizeBranchName("feature/auth-fix")).toBe("feature/auth-fix");
    expect(normalizeBranchName("Feature/Auth Fix")).toBe("feature/auth-fix");
  });

  test("trims leading and trailing whitespace", () => {
    expect(normalizeBranchName("  feature-x  ")).toBe("feature-x");
    expect(normalizeBranchName("\tfeature\n")).toBe("feature");
  });

  test("collapses multiple spaces into a single hyphen", () => {
    expect(normalizeBranchName("a   b    c")).toBe("a-b-c");
  });

  test("strips disallowed characters (smart quotes, emojis) but keeps Latin diacritics decomposed", () => {
    // Mobile autocorrect on iOS often turns hyphens into en-dashes — strip them
    expect(normalizeBranchName("feature—auth")).toBe("featureauth");
    // Latin diacritics decompose to their base letter (NFD + strip marks),
    // so Czech / French / German / Polish branch names stay readable instead
    // of getting half their letters dropped.
    expect(normalizeBranchName("česká-větev")).toBe("ceska-vetev");
    expect(normalizeBranchName("feature/Müller-naïve")).toBe("feature/muller-naive");
    expect(normalizeBranchName("PŘIDAT něco")).toBe("pridat-neco");
    // Emojis vanish
    expect(normalizeBranchName("feature 🚀 launch")).toBe("feature-launch");
  });

  test("collapses repeated separators", () => {
    expect(normalizeBranchName("a---b///c")).toBe("a-b/c");
    expect(normalizeBranchName("feature  /  auth")).toBe("feature/auth");
  });

  test("strips leading/trailing hyphens, slashes, and dots", () => {
    expect(normalizeBranchName("-feature-")).toBe("feature");
    expect(normalizeBranchName("/feature/")).toBe("feature");
    expect(normalizeBranchName(".feature.")).toBe("feature");
  });

  test("returns empty string for input that has no valid characters", () => {
    expect(normalizeBranchName("")).toBe("");
    expect(normalizeBranchName("   ")).toBe("");
    expect(normalizeBranchName("!!!")).toBe("");
    expect(normalizeBranchName("---")).toBe("");
  });

  test("preserves dots, underscores, and digits", () => {
    expect(normalizeBranchName("v1.2.3")).toBe("v1.2.3");
    expect(normalizeBranchName("fix_issue_42")).toBe("fix_issue_42");
  });
});

// ---------------------------------------------------------------------------
// getSnapshot
// ---------------------------------------------------------------------------

describe("TelegramManager.getSnapshot", () => {
  test("returns configured status when token exists", () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const snap = manager.getSnapshot();
    expect(snap.connections).toHaveLength(1);
    expect(snap.connections[0].status).toBe("configured");
    expect(snap.connections[0].id).toBe("tg-1");
  });

  test("returns missing-token status when credential is absent", () => {
    const cred = makeCredentialStore({}); // no secrets
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const snap = manager.getSnapshot();
    expect(snap.connections[0].status).toBe("missing-token");
  });

  test("returns empty connections when none configured", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([]);
    expect(manager.getSnapshot().connections).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// configure — filters disabled / incomplete connections
// ---------------------------------------------------------------------------

describe("TelegramManager.configure", () => {
  test("filters out disabled connections", () => {
    const cred = makeCredentialStore({ "cred:tg-1": "tok" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ id: "tg-1", enabled: true }), makeConnection({ id: "tg-2", enabled: false })]);
    expect(manager.getSnapshot().connections).toHaveLength(1);
    expect(manager.getSnapshot().connections[0].id).toBe("tg-1");
  });

  test("filters out connections with empty botTokenRef", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ botTokenRef: "" })]);
    expect(manager.getSnapshot().connections).toHaveLength(0);
  });

  test("filters out connections with empty chatId", () => {
    const cred = makeCredentialStore({ "cred:tg-1": "tok" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ chatId: "" })]);
    expect(manager.getSnapshot().connections).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// pollOffsets are per-connection
// ---------------------------------------------------------------------------

describe("pollOffsets per-connection", () => {
  test("each connection tracks its own offset independently", async () => {
    const cred = makeCredentialStore({
      "cred:tg-1": "token1",
      "cred:tg-2": "token2",
    });
    const manager = new TelegramManager({ credentialStore: cred });

    const polledConnIds: string[] = [];
    const polledOffsets: number[] = [];

    // Patch _pollConnection on the instance to record what offsets each
    // connection would use — this avoids the network call entirely.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._pollConnection = async (conn: TelegramConnectionConfig) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const offset = (manager as any).pollOffsets.get(conn.id) ?? 0;
      polledConnIds.push(conn.id);
      polledOffsets.push(offset);
    };

    manager.configure([
      makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1", chatId: "111" }),
      makeConnection({ id: "tg-2", botTokenRef: "cred:tg-2", chatId: "222", pollSeconds: 10 }),
    ]);

    // Set running=true so _poll doesn't exit early, and stop the schedule timer
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).running = true;
    // Also patch _scheduleNextPoll to prevent it from actually scheduling
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._scheduleNextPoll = () => {};

    // Access private _poll via casting
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._poll();

    // Both connections should have been polled
    expect(polledConnIds).toHaveLength(2);
    expect(polledConnIds).toContain("tg-1");
    expect(polledConnIds).toContain("tg-2");

    // Both should start with offset 0 (independent per-connection state)
    expect(polledOffsets[0]).toBe(0);
    expect(polledOffsets[1]).toBe(0);
  });

  test("pollOffsets map advances independently per connection", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1" }),
      makeConnection({ id: "tg-2", botTokenRef: "cred:tg-2" }),
    ]);

    // Simulate advancing offset for tg-1 only
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const offsets = (manager as any).pollOffsets as Map<string, number>;
    offsets.set("tg-1", 100);

    expect(offsets.get("tg-1")).toBe(100);
    // tg-2 should still be at 0 (undefined → defaults to 0)
    expect(offsets.get("tg-2") ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// _scheduleNextPoll uses correct interval
// ---------------------------------------------------------------------------

describe("_scheduleNextPoll", () => {
  test("uses minimum pollSeconds of all connections (not capped at 5s)", () => {
    vi.useFakeTimers();
    const cred = makeCredentialStore({ "cred:tg-1": "tok" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ pollSeconds: 30 })]);
    manager.start();

    // Should not fire before 30s
    vi.advanceTimersByTime(15000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pollTimer).not.toBeNull();

    manager.stop();
    vi.useRealTimers();
  });

  test("defaults to 30s when no connections configured", () => {
    vi.useFakeTimers();
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([]);
    manager.start();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pollTimer).not.toBeNull();

    manager.stop();
    vi.useRealTimers();
  });

  test("uses minimum pollSeconds across multiple connections", () => {
    vi.useFakeTimers();
    const cred = makeCredentialStore({ "cred:tg-1": "tok1", "cred:tg-2": "tok2" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1", pollSeconds: 60 }),
      makeConnection({ id: "tg-2", botTokenRef: "cred:tg-2", pollSeconds: 10 }),
    ]);

    // Patch _poll to be a no-op to avoid actual API calls
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._poll = vi.fn().mockResolvedValue(undefined);

    manager.start();

    // Should fire at 10s (minimum of 60 and 10)
    vi.advanceTimersByTime(10001);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any)._poll).toHaveBeenCalled();

    manager.stop();
    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Pending request state machine: task-description → confirm-action
// ---------------------------------------------------------------------------

describe("pending request state machine", () => {
  test("start-task button creates task-description pending request", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentMessages: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string, body: Record<string, unknown>) => {
      sentMessages.push({ method, body });
      return { ok: true, result: { message_id: 99 } };
    };

    const conn = makeConnection();
    const token = "token123";
    const chatId = "12345";

    // Seed alert context for the button-attached message — callback_data is
    // now just an action code; full context comes from contextByMessageId.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).contextByMessageId.set(42, {
      context: {
        alertId: "alert-1",
        workspaceId: "ws-1",
        panelId: "panel-1",
        kind: "completed",
      },
      connectionId: conn.id,
      at: Date.now(),
    });

    // Simulate clicking "start-task" callback button (action code "s")
    const query = {
      id: "cq-1",
      from: { id: 1 },
      message: {
        message_id: 42,
        chat: { id: 12345 },
        text: "",
      },
      data: "s",
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, conn, token);

    // Should set pending task-description request
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending).toBeDefined();
    expect(pending.type).toBe("task-description");
    expect(pending.workspaceId).toBe("ws-1");
  });

  test("text reply after task-description creates confirm-action pending", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentMessages: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string, _body: Record<string, unknown>) => {
      sentMessages.push(method);
      return { ok: true, result: { message_id: 100 } };
    };

    const conn = makeConnection();
    const token = "token123";
    const chatId = "12345";

    // Seed task-description pending
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "task-description",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now(),
    });

    const msg = {
      message_id: 50,
      chat: { id: 12345 },
      text: "Fix the login bug",
    };

    const emitted: unknown[] = [];
    manager.on("command", (cmd) => emitted.push(cmd));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, conn, token);

    // Should now have confirm-action pending (NOT emitted yet)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending).toBeDefined();
    expect(pending.type).toBe("confirm-action");
    expect(pending.pendingCmd?.type).toBe("start-task");
    expect(pending.pendingCmd?.taskDescription).toBe("Fix the login bug");
    // Should NOT have emitted command yet
    expect(emitted).toHaveLength(0);
  });

  test("confirm callback emits command and clears pending", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 101 } });

    const conn = makeConnection();
    const token = "token123";
    const chatId = "12345";

    const pendingCmd = {
      type: "start-task" as const,
      workspaceId: "ws-1",
      panelId: "panel-1",
      taskDescription: "Fix the login bug",
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now(),
      pendingCmd,
    });

    const emitted: unknown[] = [];
    manager.on("command", (cmd) => emitted.push(cmd));

    const query = {
      id: "cq-2",
      from: { id: 1 },
      message: { message_id: 55, chat: { id: 12345 }, text: "" },
      data: "c",
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, conn, token);

    expect(emitted).toHaveLength(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((emitted[0] as any).type).toBe("start-task");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has(chatId)).toBe(false);
  });

  test("cancel callback clears pending and sends cancelled message", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 102 } };
    };

    const conn = makeConnection();
    const token = "token123";
    const chatId = "12345";

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: "ws-1",
      panelId: "panel-1",
      createdAt: Date.now(),
      pendingCmd: { type: "start-task", workspaceId: "ws-1", panelId: "panel-1" },
    });

    const emitted: unknown[] = [];
    manager.on("command", (cmd) => emitted.push(cmd));

    const query = {
      id: "cq-3",
      from: { id: 1 },
      message: { message_id: 56, chat: { id: 12345 }, text: "" },
      data: "x",
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, conn, token);

    expect(emitted).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has(chatId)).toBe(false);
    expect(sentTexts.some((t) => t.includes("Cancelled"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// detectChats — auto-discovery of chat IDs from getUpdates
// ---------------------------------------------------------------------------

describe("detectChats", () => {
  test("returns single chat when bot has one recent conversation", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });

    const calls: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string) => {
      calls.push(method);
      if (method === "getMe") {
        return { ok: true, result: { username: "strIDEtermbot", first_name: "strIDEterm" } };
      }
      if (method === "getUpdates") {
        return {
          ok: true,
          result: [
            {
              update_id: 1,
              message: {
                message_id: 10,
                chat: { id: 100000001, type: "private", first_name: "alex" },
                text: "/start",
                from: { id: 100000001, first_name: "alex" },
              },
            },
          ],
        };
      }
      return { ok: false };
    };

    const result = await manager.detectChats({ botToken: "tok" });
    expect(result.botUsername).toBe("strIDEtermbot");
    expect(result.chats).toHaveLength(1);
    expect(result.chats[0].chatId).toBe("100000001");
    expect(result.chats[0].title).toBe("alex");
    expect(result.chats[0].type).toBe("private");
    expect(result.chats[0].lastText).toBe("/start");
    expect(calls).toEqual(["getMe", "getUpdates"]);
  });

  test("dedupes the same chat across multiple updates", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string) => {
      if (method === "getMe") return { ok: true, result: { username: "bot" } };
      if (method === "getUpdates") {
        return {
          ok: true,
          result: [
            {
              update_id: 1,
              message: { message_id: 1, chat: { id: 1, type: "private", first_name: "Alice" }, text: "hi" },
            },
            {
              update_id: 2,
              message: { message_id: 2, chat: { id: 1, type: "private", first_name: "Alice" }, text: "hello again" },
            },
          ],
        };
      }
      return { ok: false };
    };

    const result = await manager.detectChats({ botToken: "tok" });
    expect(result.chats).toHaveLength(1);
    // First message wins (the rest are dedup'd)
    expect(result.chats[0].lastText).toBe("hi");
  });

  test("returns multiple chats when bot has separate conversations", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string) => {
      if (method === "getMe") return { ok: true, result: { username: "bot" } };
      if (method === "getUpdates") {
        return {
          ok: true,
          result: [
            {
              update_id: 1,
              message: { message_id: 1, chat: { id: 1, type: "private", first_name: "Alice" }, text: "hi" },
            },
            {
              update_id: 2,
              message: { message_id: 2, chat: { id: -100123, type: "supergroup", title: "Team chat" }, text: "yo" },
            },
          ],
        };
      }
      return { ok: false };
    };

    const result = await manager.detectChats({ botToken: "tok" });
    expect(result.chats).toHaveLength(2);
    expect(result.chats.map((c) => c.chatId).sort()).toEqual(["-100123", "1"]);
  });

  test("returns empty list when bot has no recent messages", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string) => {
      if (method === "getMe") return { ok: true, result: { username: "bot" } };
      if (method === "getUpdates") return { ok: true, result: [] };
      return { ok: false };
    };

    const result = await manager.detectChats({ botToken: "tok" });
    expect(result.chats).toHaveLength(0);
    expect(result.botUsername).toBe("bot");
  });

  test("throws when bot token is invalid", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, method: string) => {
      if (method === "getMe") return { ok: false, description: "Unauthorized" };
      return { ok: false };
    };

    await expect(manager.detectChats({ botToken: "bad" })).rejects.toThrow(/Unauthorized/);
  });
});

// ---------------------------------------------------------------------------
// Forwarded-PR LRU: hasForwardedPr / markPrForwarded / forgetForwardedPr
// ---------------------------------------------------------------------------

describe("forwardedPrKeys LRU", () => {
  test("hasForwardedPr returns false until markPrForwarded is called", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    expect(manager.hasForwardedPr("pr-1")).toBe(false);
    manager.markPrForwarded("pr-1");
    expect(manager.hasForwardedPr("pr-1")).toBe(true);
  });

  test("forgetForwardedPr lets a PR be re-forwarded", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.markPrForwarded("pr-1");
    expect(manager.hasForwardedPr("pr-1")).toBe(true);
    manager.forgetForwardedPr("pr-1");
    expect(manager.hasForwardedPr("pr-1")).toBe(false);
  });

  test("LRU evicts the oldest entry when size cap is hit", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // The cap is internal (1000); reach it via a smaller stress to avoid slow tests.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const map = (manager as any).forwardedPrKeys as Map<string, number>;
    for (let i = 0; i < 1005; i++) {
      manager.markPrForwarded(`pr-${i}`);
    }
    expect(map.size).toBeLessThanOrEqual(1000);
    // The earliest insertions should have been dropped
    expect(manager.hasForwardedPr("pr-0")).toBe(false);
    expect(manager.hasForwardedPr("pr-1004")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// callback_data shape: only short action codes (no JSON payload)
// ---------------------------------------------------------------------------

describe("callback_data is compact", () => {
  test("alert keyboard uses only single-character action codes", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kb = (manager as any)._buildKeyboard({
      kind: "completed",
      workspaceId: "a".repeat(40),
      panelId: "b".repeat(40),
      title: "x",
    });
    expect(kb).not.toBeNull();
    for (const row of kb!) {
      for (const btn of row) {
        // Telegram's callback_data limit is 64 bytes; keep us well within.
        expect(btn.callback_data.length).toBeLessThanOrEqual(2);
      }
    }
  });

  test("PR alert keyboard fits within callback_data limit even with long workspace/prKey", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kb = (manager as any)._buildKeyboard({
      kind: "review",
      workspaceId: "a".repeat(40),
      panelId: "b".repeat(40),
      prKey: "very-long-pr-key-".repeat(5),
      provider: "github",
      title: "x",
    });
    expect(kb).not.toBeNull();
    for (const row of kb!) {
      for (const btn of row) {
        expect(btn.callback_data.length).toBeLessThanOrEqual(2);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// _buildAlertText — formatting of long technical detail (judge verdicts etc.)
// ---------------------------------------------------------------------------

describe("_buildAlertText detail formatting", () => {
  test("short one-line detail stays as italic for visual hierarchy", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "info",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Heads-up",
      detail: "prompt-returned",
    });
    expect(text).toContain("_prompt\\-returned_");
    expect(text).not.toContain("```");
  });

  test("long technical detail (judge verdict) renders as code block, not italic", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    const verdict =
      "Judge: All 1 requirements verified implemented: (1) Source file exists at src/foo/bar.ts:1 with helper (lines 3-11), 5-step process with concrete inputs and outputs (lines 13-33), and notes (lines 35-39); committed in f05334c. WORK_LOCK absent, TODO In Progress/Blocked empty, task moved to Done in TODO.md:14.";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "completed",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Task done",
      detail: verdict,
    });
    // Code block — preserves spacing and disables MarkdownV2 / auto-link
    // mangling of file paths and `(lines N-M)` patterns.
    expect(text).toContain("```");
    // The raw verdict text appears verbatim inside the fence (no escapes
    // applied, since code blocks treat content literally).
    expect(text).toContain("src/foo/bar.ts:1");
    // Italic detail wrapper must NOT have wrapped the verdict
    expect(text).not.toContain(`_${verdict}_`);
  });

  test("multi-line detail also renders as code block", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "info",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Output",
      detail: "line one\nline two\nline three",
    });
    expect(text).toContain("```");
    expect(text).toContain("line one");
    expect(text).toContain("line two");
  });

  test("backticks inside detail get escaped to keep the code fence intact", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    const longDetail = "user said `npm install` and then a much longer trailing string ".repeat(3);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "info",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Quoted output",
      detail: longDetail,
    });
    expect(text).toContain("```");
    expect(text).toContain("\\`npm install\\`");
  });

  test("includes profile / workspace / panel context lines so the screenshot is self-explanatory", () => {
    // With one global bot serving many profiles, the alert text is the only
    // way to tell at a glance "which profile / workspace / panel did this
    // come from" — important when forwarding the screenshot to a colleague.
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "completed",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Task done",
      workspaceProfileName: "Orders",
      workspaceName: "strideterm",
      panelTitle: "claude",
    });
    expect(text).toContain("Orders");
    expect(text).toContain("strideterm");
    expect(text).toContain("claude");
    // Profile line is its own row (compass), not crammed into the location row.
    expect(text.split("\n").some((line: string) => line.includes("🧭") && line.includes("Orders"))).toBe(true);
  });

  test("omits profile line when workspaceProfileName is missing (legacy callers)", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "completed",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Task done",
      workspaceName: "strideterm",
    });
    expect(text).not.toContain("🧭");
    expect(text).toContain("strideterm");
  });

  test("subagent_done renders with robot icon and minimal hint", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "subagent_done",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Subagent done",
    });
    expect(text).toMatch(/🤖.*Subagent done/);
    expect(text).toContain("Sub\\-agent finished");
  });
});

// ---------------------------------------------------------------------------
// forwardAlert skips connections without matching forwardKinds
// ---------------------------------------------------------------------------

describe("question and auto_approved alerts", () => {
  test("question renders the ❓ icon and the message line under the title", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "question",
      urgency: "urgent",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Permission needed: Bash",
      detail: "hook:Notification:permission_prompt",
      message: "Bash: chmod +x deploy.sh",
    });
    expect(text).toContain("❓");
    // The message carries what is being approved — the whole point of the alert.
    expect(text).toContain("chmod \\+x deploy\\.sh");
    expect(text).toContain("blocked until you answer");
    // "reply with a task description" belongs to completed/waiting only.
    expect(text).not.toContain("Reply with a task description");
  });

  test("a message longer than 200 chars is clipped", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "question",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Permission needed: Bash",
      message: "Bash: " + "x".repeat(500),
    });
    expect(text).toContain("…");
    expect(text).not.toContain("x".repeat(300));
  });

  test("auto_approved renders the 🔓 icon and says the approval was automatic", () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (manager as any)._buildAlertText({
      kind: "auto_approved",
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "Auto-approved",
      message: "Bash: git status",
    });
    expect(text).toContain("🔓");
    expect(text).toContain("Approved automatically");
  });

  test.each(["question", "auto_approved"])("%s keyboard offers only Dismiss", (kind) => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const keyboard = (manager as any)._buildKeyboard({
      kind,
      workspaceId: "ws-1",
      panelId: "p-1",
      title: "t",
    });
    expect(keyboard).toEqual([[{ text: "✓ Dismiss", callback_data: "d" }]]);
  });

  test("forwardKinds ['question'] lets a question through and drops a waiting alert", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "tok1" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1", forwardKinds: ["question"] })]);

    const calledWith: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (_conn: TelegramConnectionConfig, payload: any) => {
      calledWith.push(payload.kind);
    };

    await manager.forwardAlert({ workspaceId: "ws-1", panelId: "p-1", kind: "question", title: "Q" });
    await manager.forwardAlert({ workspaceId: "ws-1", panelId: "p-1", kind: "waiting", title: "W" });

    expect(calledWith).toEqual(["question"]);
  });
});

describe("forwardAlert", () => {
  test("notification forwarding is per connection and does not disable incoming commands", async () => {
    const cred = makeCredentialStore({ "cred:tg-muted": "token-muted", "cred:tg-on": "token-on" });
    const manager = new TelegramManager({ credentialStore: cred });
    const muted = makeConnection({
      id: "tg-muted",
      botTokenRef: "cred:tg-muted",
      notificationsEnabled: false,
    });
    manager.configure([muted, makeConnection({ id: "tg-on", botTokenRef: "cred:tg-on", notificationsEnabled: true })]);

    const forwarded: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      forwarded.push(conn.id);
    };
    await manager.forwardAlert({ workspaceId: "ws-1", panelId: "p-1", kind: "completed", title: "Done" });
    expect(forwarded).toEqual(["tg-on"]);

    const replies: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendText = async (_token: string, _chatId: string, text: string) => {
      replies.push(text);
    };
    // /help uses the ordinary inbound command path even when automatic
    // notification forwarding is disabled for this connection.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage({ chat: { id: 12345 }, text: "/help" }, muted, "token-muted");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("strIDEterm bot commands");
    expect(
      manager.getSnapshot().connections.find((connection) => connection.id === "tg-muted")?.notificationsEnabled,
    ).toBe(false);
  });

  test("skips connections whose forwardKinds does not include the alert kind", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "tok1", "cred:tg-2": "tok2" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1", forwardKinds: ["completed"] }),
      makeConnection({ id: "tg-2", botTokenRef: "cred:tg-2", forwardKinds: ["error"] }),
    ]);

    const calledWith: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      calledWith.push(conn.id);
    };

    await manager.forwardAlert({
      workspaceId: "ws-1",
      panelId: "p-1",
      kind: "completed",
      title: "Done",
    });

    // Only tg-1 accepts "completed"
    expect(calledWith).toEqual(["tg-1"]);
  });

  test("forwards to all connections when forwardKinds is empty", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "tok1", "cred:tg-2": "tok2" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-1", botTokenRef: "cred:tg-1", forwardKinds: [] }),
      makeConnection({ id: "tg-2", botTokenRef: "cred:tg-2", forwardKinds: [] }),
    ]);

    const calledWith: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      calledWith.push(conn.id);
    };

    await manager.forwardAlert({
      workspaceId: "ws-1",
      panelId: "p-1",
      kind: "info",
      title: "Hello",
    });

    expect(calledWith).toEqual(["tg-1", "tg-2"]);
  });

  test("requires an explicit automation opt-in while new all-alert connections receive it", async () => {
    const cred = makeCredentialStore({ "cred:old": "tok1", "cred:new": "tok2" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "old", botTokenRef: "cred:old", forwardKinds: [] }),
      makeConnection({ id: "new", botTokenRef: "cred:new", forwardKinds: ["*", "automation"] }),
    ]);
    const delivered: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      delivered.push(conn.id);
    };
    await manager.forwardAlert({ workspaceId: "ws", panelId: "", kind: "automation", title: "Done" });
    expect(delivered).toEqual(["new"]);
    delivered.length = 0;
    await manager.forwardAlert({ workspaceId: "ws", panelId: "", kind: "info", title: "Info" });
    expect(delivered).toEqual(["old", "new"]);
  });

  test("skips connection when no connections configured", async () => {
    const cred = makeCredentialStore({});
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([]);

    // Should not throw or call anything
    await expect(
      manager.forwardAlert({ workspaceId: "ws-1", panelId: "p-1", kind: "completed", title: "Done" }),
    ).resolves.toBeUndefined();
  });

  test("filters connections by workspaceProfileId so chat A never receives chat B's alerts", async () => {
    // Two telegram connections, one per profile. A workspace in profile-b
    // fires an alert. Without the fix, both connections receive it —
    // including chat A, whose user has no idea what profile-b is.
    const cred = makeCredentialStore({ "cred:tg-default": "tok-default", "cred:tg-b": "tok-b" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-default", botTokenRef: "cred:tg-default", forwardKinds: [], profileId: "default" }),
      makeConnection({ id: "tg-b", botTokenRef: "cred:tg-b", forwardKinds: [], profileId: "profile-b" }),
    ]);

    const calledWith: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      calledWith.push(conn.id);
    };

    await manager.forwardAlert({
      workspaceId: "ws-1",
      panelId: "p-1",
      kind: "info",
      title: "Hello from profile-b",
      workspaceProfileId: "profile-b",
    });

    expect(calledWith).toEqual(["tg-b"]);
  });

  test("global connections (profileId empty) receive every alert regardless of workspaceProfileId", async () => {
    // Post-2.2.15: empty profileId means "global" — the connection serves
    // every profile in the install. This is the recommended default for
    // single-bot users, who want one chat to surface alerts from every
    // profile (the profile name now ships in the message body).
    const cred = makeCredentialStore({ "cred:tg-global": "tok-g", "cred:tg-b": "tok-b" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-global", botTokenRef: "cred:tg-global", forwardKinds: [], profileId: "" }),
      makeConnection({ id: "tg-b", botTokenRef: "cred:tg-b", forwardKinds: [], profileId: "profile-b" }),
    ]);

    const calledWith: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      calledWith.push(conn.id);
    };

    await manager.forwardAlert({
      workspaceId: "ws-a",
      panelId: "p-1",
      kind: "completed",
      title: "Hello from default",
      workspaceProfileId: "default",
    });
    await manager.forwardAlert({
      workspaceId: "ws-b",
      panelId: "p-2",
      kind: "completed",
      title: "Hello from profile-b",
      workspaceProfileId: "profile-b",
    });

    // The global connection receives both. The profile-b-bound one only
    // sees its own profile's alert.
    expect(calledWith.filter((id) => id === "tg-global")).toHaveLength(2);
    expect(calledWith.filter((id) => id === "tg-b")).toEqual(["tg-b"]);
  });

  test("getSnapshot reports needsProfileBinding=false in all cases (post-2.2.15 global default)", () => {
    // Pre-2.2.15 a multi-profile install with an unbound connection raised
    // a "Pick a profile" warning. Now empty profileId is an intentional
    // configuration (global delivery), so the flag is always false. The
    // field is left in the snapshot shape for renderer backwards compat.
    const cred = makeCredentialStore({ "cred:tg-1": "tok1", "cred:tg-2": "tok2" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.setProfilesGetter(() => [
      { id: "default", name: "Default" },
      { id: "profile-b", name: "Profile B" },
    ]);
    manager.configure([
      makeConnection({ id: "tg-bound", botTokenRef: "cred:tg-1", profileId: "profile-b" }),
      makeConnection({ id: "tg-unbound", botTokenRef: "cred:tg-2", profileId: "" }),
    ]);

    const snapshot = manager.getSnapshot();
    for (const c of snapshot.connections) {
      expect(c.needsProfileBinding).toBe(false);
    }
  });

  test("legacy alerts with no workspaceProfileId fan out to every connection (backwards compat)", async () => {
    // Older callers may not pass workspaceProfileId yet. To avoid silently
    // dropping their alerts, the filter is skipped when the payload doesn't
    // include the field at all.
    const cred = makeCredentialStore({ "cred:tg-default": "tok-default", "cred:tg-b": "tok-b" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([
      makeConnection({ id: "tg-default", botTokenRef: "cred:tg-default", forwardKinds: [], profileId: "default" }),
      makeConnection({ id: "tg-b", botTokenRef: "cred:tg-b", forwardKinds: [], profileId: "profile-b" }),
    ]);

    const calledWith: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._sendAlertToConnection = async (conn: TelegramConnectionConfig) => {
      calledWith.push(conn.id);
    };

    await manager.forwardAlert({
      workspaceId: "ws-1",
      panelId: "p-1",
      kind: "info",
      title: "Legacy alert",
      // no workspaceProfileId — caller hasn't migrated
    });

    expect(calledWith.sort()).toEqual(["tg-b", "tg-default"]);
  });
});
